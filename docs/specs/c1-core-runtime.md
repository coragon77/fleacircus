# Spec: C1 — Core Runtime (`ptyd`, `hub`, 4-Engine Hooks, CLI)

**Chapter:** C1 in [v1-cockpit.md](../goals/v1-cockpit.md)
**Runtime:** Node 24.15+ (`node:sqlite`, `node:net`, `node:test`), TypeScript (strict ESM), `node-pty` (only native dep, isolated inside `ptyd`).
**Target footprint:** Lean, cohesive modules (~1,800–2,400 LOC total for C1 excluding tests). Zero `isGod` special cases anywhere.

---

## 1. Process Architecture (D4 Split)

Two standalone Node 24 processes share a runtime directory (`FLEACIRCUS_HOME`, default `$XDG_STATE_HOME/fleacircus` or `~/.local/state/fleacircus`; sockets in `$XDG_RUNTIME_DIR/fleacircus` or `/tmp/fleacircus-$UID`, mode `0700`):

```text
  [Electron UI / CLI] ──Unix NDJSON──► fleacircus-hub (restartable)
         │                                   │   ▲
         │                                   │   │ lifecycle hooks + Stop mail query
         │                                   │   │
         └──Unix NDJSON──► fleacircus-ptyd ◄─┘   ├── claude (--settings)
                          (rarely restarts)      ├── pi (--extension)
                                 │               ├── agy (~/.gemini/config/hooks.json sh-guarded)
                           node-pty +            └── vibe ($VIBE_HOME/hooks.toml)
                          detachBridge
                                 │
                          kitty window (raw client)
```

### Single-Instance Socket Guard & Lifecycle
- **`ptyd` (`src/ptyd/`)** owns ONLY PTYs, 64 KB scrollback rings, and `detachBridge`. It launches in its own session (`setsid` / detached) so Hub or UI restarts never kill running agents or detached `kitty` windows.
- **Probe-before-unlink:** Before listening on `ptyd.sock` or `hub.sock`, the server attempts `net.connect(sockPath)` with a 300 ms timeout. If a live process answers, startup refuses with a clear `already running` error instead of unlinking and orphaning live PTYs. Only `ECONNREFUSED` / `ENOENT` permits unlinking a stale socket file.
- **Process-group teardown:** `ptyd.kill` sends `SIGTERM` to `-pid` (falling back to `pid` if `ESRCH`), escalating to `SIGKILL` after 2 s, so child tool subprocesses never leak.
- **Hub Restart Reconciliation:** On boot, `hub` connects to `ptyd.sock`:
  1. Checks `protocolVersion` (additive-only v1 contract; refuses incompatible major version).
  2. Sends `subscribe` **before** calling `list` (so no PTY exit/detach event is missed between `list` and live streaming).
  3. Reconciles SQLite `agents` against `ptyd.list`:
     - Any non-exited DB row absent from `ptyd.list` is auto-restored if `ptyd` restarted (D9) or marked `state = 'exited'`, `at_prompt = 0`, `detached = 0` if `ptyd` is the same process.
     - Any live PTY present in `ptyd.list` syncs its `detached` flag and `pid`; existing `waiting` rows stay untouched, and a `working` PTY silent for > 90 s falls back to `waiting` (`at_prompt = 0`). Active `working` agents arm a silence check timer for their remaining 90 s window. If a DB row was mistakenly marked `exited` while `ptyd` still has a live PTY for it, reconciliation revives the row (`state = 'working'` or `'waiting'`, `at_prompt = 0`).
     - `agent.kill` refuses while `ptyd` is disconnected so `hub` never frees a seat for an orphaned still-running process.

### Socket & File Layout

| Path | Owner | Purpose |
|---|---|---|
| `<runDir>/ptyd.sock` | `ptyd` | Versioned NDJSON RPC + PTY streaming (`ping`, `spawn`, `list`, `subscribe`, `attach`, `write`, `resize`, `detach`, `reattach`, `kill`) |
| `<runDir>/detach/<id>.{data,ctl}.sock` | `ptyd` | Per-agent raw kitty bridge sockets (`detachBridge.ts` + `resources/detach-client.cjs`) |
| `<runDir>/hub.sock` | `hub` | NDJSON RPC + pub/sub event stream for UI & CLI |
| `<runDir>/hooks.sock` | `hub` | NDJSON hook ingest socket (exported to child agents as `FLEACIRCUS_SOCK`); supports request/reply for `Stop`-hook unread mail check (D7) |
| `<stateDir>/fleacircus.db` | `hub` | SQLite database (3 tables: `agents`, `mail`, `events`) |
| `<runDir>/launch/<id>/` | `hub` | Ephemeral per-launch config dir (`claude-settings.json` or symlinked `vibe-home/hooks.toml`, cleaned on exit) |

---

## 2. SQLite Schema (`fleacircus.db`, 3 Tables)

WAL mode + `busy_timeout = 5000` + `foreign_keys = ON`.

```sql
CREATE TABLE IF NOT EXISTS agents (
  id                  TEXT PRIMARY KEY,              -- slug e.g. 'dwight'; respawning an exited id revives the row
  name                TEXT NOT NULL,
  engine              TEXT NOT NULL CHECK (engine IN ('claude','agy','pi','omp','vibe')),
  model               TEXT,
  cwd                 TEXT NOT NULL,
  seat                INTEGER NOT NULL CHECK (seat BETWEEN 0 AND 17),
  skin                INTEGER,
  state               TEXT NOT NULL CHECK (state IN ('spawning','working','waiting','idle','exited')),
  at_prompt           INTEGER NOT NULL DEFAULT 0,    -- 1 iff CLI is sitting at its normal input prompt (wake-eligible)
  detached            INTEGER NOT NULL DEFAULT 0,    -- 0=embedded, 1=kitty (ginger cat on desk)
  pid                 INTEGER,
  session_id          TEXT,
  extra_args_json     TEXT,
  ptyd_pid            INTEGER,
  orientation_pending INTEGER NOT NULL DEFAULT 0,    -- legacy unused column retained for zero-rebuild schema compat
  oriented_sessions_json TEXT,                       -- bounded JSON array of agy conversationIds already oriented for this agent
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  state_changed_at    INTEGER NOT NULL               -- bumped only on state transitions (used for wait duration)
);

-- Atomic race-free uniqueness across live agents only!
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_live_seat
  ON agents(seat) WHERE state != 'exited';

CREATE TABLE IF NOT EXISTS mail (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id      TEXT NOT NULL,                 -- agent id or 'human'
  to_id        TEXT NOT NULL,                 -- agent id (mail --to human is rejected)
  kind         TEXT NOT NULL CHECK (kind IN ('mail','fyi')),
  card_id      TEXT,                          -- legacy nullable column retained for schema compatibility
  reply_to     INTEGER,
  in_flight_at INTEGER,
  body         TEXT NOT NULL,
  read_at      INTEGER,                       -- NULL until drained via inbox or acked via hook
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  kind        TEXT NOT NULL,                 -- state-changing events only (never raw high-frequency tool ticks)
  agent_id    TEXT,
  payload     TEXT NOT NULL
);
```

### Invariants
- **Zero `isGod` columns or branches.**
- **Atomic seat reservation on spawn:** Inside a transaction, `hub` allocates the closest-to-café unused seat in `0..17` (or validates explicit seat) and `INSERT`s / revives the row as `state = 'spawning'` **before** awaiting `ptyd.spawn`. If `ptyd.spawn` fails, `hub` flips the row back to `state = 'exited'`. Partial unique index `idx_agents_live_seat` guarantees two concurrent spawns can never grab one desk.
- **Respawning an exited `id`:** Allowed; revives the existing `agents` row cleanly with fresh `seat`, `engine`, `cwd`, `state = 'spawning'`, `at_prompt = 0`, `detached = 0`.
- **Orthogonal `waiting` + `at_prompt`:** `state = 'waiting'` covers both normal turn completion (`at_prompt = 1`, wake-eligible) and blocking dialogs / 90 s PTY silence (`at_prompt = 0`, never wake-eligible so idle wake can never type into a permission prompt).
- **WAL-consistent migration backup:** Before running any destructive legacy migration (`cards` table present, legacy `agents` schema, or `'ask'` in `mail`), `HubDb.migrate()` takes a `VACUUM INTO` snapshot to `<dbPath>.pre-waiting.bak`.
- **PTY exit is the sole authority for `exited`:** Hook `session_end` (e.g. Claude `/clear`) does **not** mark the agent exited or free its seat; only `ptyd`'s `pty.exit` event transitions an agent to `state = 'exited'`.

---

## 3. `ptyd` Protocol (`ptyd.sock`, Versioned Additive NDJSON)

Protocol version: `PROTOCOL_VERSION = 1`. Rule: all future `ptyd` protocol updates are additive-only (optional fields, new `op` names); `hub` checks `major` version in `ping` on connect.

### Operations (`{ id, op, ... }` → `{ id, ok, result?, error? }`)
- `ping` → `{ protocolVersion: 1, pid, ptyCount }`
- `spawn` `{ ptyId, file, args, cwd, env, cols, rows, title }` → spawns `node-pty` with merged login PATH, keeps 64 KB ring buffer, returns `{ pid }`.
- `list` → `[{ ptyId, pid, cols, rows, detached, alive, lastActivityAt, title?, bracketedPaste? }]`
- `subscribe` → pushes `{ event: 'pty.exit' | 'pty.detached' | 'pty.activity', ... }`
- `attach` `{ ptyId }` → replays ring (`replay: true`) then streams `{ event: 'pty.data', ptyId, b64 }`.
  - **Backpressure rule:** If `socket.writableLength > 1_048_576` (1 MB) on an `attach` viewer socket, `ptyd` drops live writes for that viewer, emits `{ event: 'pty.resync', ptyId, b64: ringTail }` once drained (or closes the stalled viewer socket if still backed up after 5 s) so a slow viewer never grows `ptyd` RAM unboundedly.
- `write` `{ ptyId, b64 }` → writes bytes to PTY **only while not detached** (`{ ok: false, error: 'detached' }` when detached).
- `wake` `{ ptyId, text, requireBracketedPaste? }` → writes one single-line wake (`${text}\r`) through `ptyd`'s PTY master for both embedded and detached `kitty` sessions whenever `dirtyInput` is clear (parsing Kitty CSI-u chords generically with CapsLock/NumLock masked and `:3` releases ignored, auto-settling Enter only for empty or single-line `/` slash drafts while non-slash Enter waits for `clearDirty`) and — when `requireBracketedPaste` is set — DEC private mode `2004` (`?2004h`) is active on the PTY.
- `resize` `{ ptyId, cols, rows }` → resizes PTY **only while not detached**.
- `detach` `{ ptyId, title?, kittySocket? }` → discovers kitty socket (`kittySocket` param → `KITTY_LISTEN_ON` → newest `/run/user/$UID/kitty.sock*`), runs transplanted `DetachBridge`, opens `<runDir>/detach/<ptyId>.{data,ctl}.sock`, launches `kitty` with plain `process.execPath` (`node`) + `resources/detach-client.cjs`. `DetachBridge` handles `ctl` and `data` connecting in either order: input forwarding starts immediately on `data`, while output waits for `hello` on `ctl` (or a 150 ms fallback for data-only clients). On equal size (or fallback), it replays the 64 KB scrollback tail and installs the live output tap in the same tick; on changed `(cols, rows)`, it resizes the PTY and installs the live tap without replaying the stale wrong-width ring so `SIGWINCH` repaints cleanly at kitty's dimensions.
- `reattach` `{ ptyId }` → sends `{"t":"bye"}` on `ctlSock`, closes bridge sockets, emits `pty.detached (false)`.
- `kill` `{ ptyId }` → tears down detach bridge if active, kills process group (`-pid`, `SIGTERM` → 2 s → `SIGKILL`).

---

## 4. `hub` Protocol (`hub.sock`) & Hook Protocol (`hooks.sock`)

### `hub.sock` RPC Operations
- `health` → `{ ok: true, pid, ptydConnected, ptydVersion, agentCount, deskCapacity: 18 }`
- `snapshot` → `{ agents, unreadByAgent, health }`
- `subscribe` → live pub/sub stream (`agent.updated`, `agent.exited`, `mail.sent`, `mail.read`, `hub.health`)
- `agent.spawn` / `agent.setSkin` / `agent.setSeat` / `agent.detach` / `agent.reattach` / `agent.kill` / `agent.list`
- `mail.send` `{ fromId, toId, kind, body, replyTo?, wait? }` → inserts `mail` (rejecting `toId === 'human'`), appends `mail.sent` event (floor envelope trigger), and evaluates D7b idle wake.
- `mail.inbox` `{ agentId, peek? }` → returns unread rows (`kind IN ('mail','fyi')`), sets `read_at = now` unless `peek: true`.

### `hooks.sock` Request/Reply Contract (D7/D7b Stop-Hook Mail Delivery)
Each hook connection writes one NDJSON line and receives one tiny NDJSON reply line (`{ ok: true, unreadCount: number, inlineMail?, deliveryToken?, orientation? }`) before closing (50 ms socket timeout on fire-and-forget hooks, 2500 ms on mail-draining hooks so hooks never hang an agent even if `hub` is restarting!):

```json
{ "agentId": "dwight", "engine": "claude", "event": "turn_end", "stopHookActive": false }
```
Reply:
```json
{ "ok": true, "unreadCount": 2 }
```

State + `at_prompt` transitions on `hooks.sock`:
- `session_start`: `source === 'compact'` leaves state & `at_prompt` untouched; `source === 'clear'` sets `idle` (`at_prompt = true`); `startup`/`resume` preserve `waiting` (setting `at_prompt = true`) and move `spawning`/`working` → `idle` (`at_prompt = true`).
- `prompt_submit`: `state = 'working'`, `at_prompt = false` (resets silence timer, releases un-acked in-flight mail, calls `clearDirty`).
- `tool_start`: blocking operator tools (`AskUserQuestion`, `ExitPlanMode`, `ask_question`) set `state = 'waiting'`, `at_prompt = false`; all other tools set `state = 'working'`, `at_prompt = false` and reset the silence timer.
- `tool_end`: `state = 'working'`, `at_prompt = false` (resets silence timer).
- `permission_prompt`: `state = 'waiting'`, `at_prompt = false`.
- `idle_prompt` (Claude 60 s prompt notification): acts only when currently `working` → `state = 'waiting'`, `at_prompt = true` (backstop for Esc-interrupted turns without overwriting earlier `permission_prompt` waits).
- `turn_end`: if `unreadCount > 0 && !stopHookActive`, drains unread mail into the continuation hook and keeps `state = 'working'`, `at_prompt = false`; otherwise sets `state = 'waiting'`, `at_prompt = true` and records `turn.completed`.
- **90 s PTY silence fallback (`HubServer`):** While `working`, a timer re-checks live `lastActivityAt` from `ptyd.list()`; if genuinely silent for ≥ 90 s, transitions `working` → `waiting` with `at_prompt = false` (never wake-eligible).

---

## 5. Four-Engine Launchers & Native Hook Bridges (`src/hub/engines.ts`)

All child processes receive `FLEACIRCUS_SOCK=<hooks.sock>`, `FLEACIRCUS_HUB_SOCK=<hub.sock>`, `FLEACIRCUS_AGENT_ID=<id>`, and `bin/` prepended to `PATH`.

| Engine | Launch Mechanism | Native Hook Events Wired (Verified on Disk) | D7 Turn-End Mail Delivery |
|---|---|---|---|
| `claude` | `claude --settings <runDir>/launch/<id>/claude-settings.json` (zero global config touch) | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification` (`permission_prompt`/`elicitation_dialog`/`idle_prompt`), `Stop` → `resources/claude-hook.mjs` | On `Stop`, if `!input.stop_hook_active && unreadCount > 0`, blocks with inline mail (≤ 4 KB) or `fleacircus inbox` pointer (> 4 KB) |
| `pi` | `pi -e <repo>/resources/pi-hook-ext.mjs` (zero global config touch) | `session_start` (ignoring `reload`), `input`, `agent_start`, `tool_call`, `tool_result`, `agent_settled` | On `agent_settled`, queries `hooks.sock`; if `unreadCount > 0`, injects one-shot user follow-up message via `pi.sendUserMessage(...)` (guarded once per burst); idle mail delivered natively via `pi.sendUserMessage(...)` |
| `omp` | `omp -e <repo>/resources/omp-hook-ext.mjs --append-system-prompt <orientation>` (zero global config touch) | `session_start`, `input`, `agent_start`, `tool_call`, `tool_result`, `tool_approval_requested`, `tool_approval_resolved`, `session_stop`, `session_shutdown` | On `session_stop`, if `!event.stop_hook_active && unreadCount > 0`, returns `{ continue: true, additionalContext }` + `mail_ack`; idle mail delivered natively via `pi.sendUserMessage(...)` |
| `agy` | `agy --settings <runDir>/launch/<id>/agy-settings.json` (chains operator `title.command` through `resources/agy-title-shim.sh`) + global `~/.gemini/config/hooks.json` installed via `scripts/install-agy-hook.mjs` (D3) | Real `agy` events: `SessionStart`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop` (**skips `PreToolUse`** so we never gate tool permissions!) plus `StateUpdate` forwarded on transition by `agy-title-shim.sh` (zero Node startup on unchanged ticks, resolving boot/restore `at_prompt = true` on `agent_state = idle` and `waiting`/`at_prompt = false` on `tool_confirmation_pending = true`). Hook command starts with **`sh` 1 ms guard**: `[ -z "$FLEACIRCUS_SOCK" ] && printf '{}\n' && exit 0; exec node <repo>/resources/agy-hook.mjs <event>`. Always prints valid JSON `{}`! | On `Stop`, if `!input.continuationActive && unreadCount > 0`, prints `{"decision":"continue","reason":...}` |
| `vibe` | `VIBE_HOME=<runDir>/launch/<id>/vibe-home vibe` (symlinks auth/config/skills/trusted_folders from `~/.vibe`, writes ephemeral `hooks.toml` + real `AGENTS.md` — zero global config touch!) | Real Vibe 3.1.5 `hooks.toml` events: `session_start`, `pre_agent`, `pre_tool`, `post_tool`, `post_agent`, `notification` (filtered to permission/approval/elicitation only) → `resources/vibe-hook.mjs` | On `post_agent`, if `unreadCount > 0` (guarded once per turn), prints `{"decision":"deny","reason":...}` |

### Agent Orientation Delivery (All Five Engines)

Every spawned or auto-resumed agent receives a compact ~10-line inline orientation cheat-sheet (`buildOrientationPrompt`) naming its identity, cwd, the 4-verb CLI (`agent`, `mail`, `inbox`, `status`), spawn/model/effort rules, the 4 KB pointer rule, and optional `fleacircus help [topic]` (single-source command table in `src/shared/cliSpec.ts` plus `resources/agent-guide.md`):

- **`claude`, `pi`, & `omp`**: passed via `--append-system-prompt` on every launch and resume.
- **`vibe`**: `prepareVibeHome` unlinks any pre-existing `$VIBE_HOME/AGENTS.md` symlink and writes a real per-launch `AGENTS.md` combining the operator's global `~/.vibe/AGENTS.md` content with the orientation cheat-sheet (rendered into Vibe's system prompt without mutating the source file).
- **`agy`**: `oriented_sessions_json` starts `NULL` on spawn/respawn and persists up to 32 oriented keys per agent (no restore re-arm, avoiding duplicate injections on D9 resume). On `PreInvocation` (`engine='agy' && detail='pre_invocation'`), `resources/agy-hook.mjs` scans the 64 KB tail of `transcriptPath` for a compaction `CHECKPOINT` step (`type === 'CHECKPOINT'`) and derives `orientationKey` (`${sessionId}#cp:${stepIndex}` when present, else `sessionId`). `HookServer` attaches `reply.orientation` whenever `orientationKey` is not yet in `oriented_sessions_json` (keeping `agents.session_id` as the raw UUID); `resources/agy-hook.mjs` emits a single `injectSteps` array (orientation first, peer mail second if any) and sends `orientation_ack` (with `sessionId` and `orientationKey`) to record/refresh both the base `sessionId` and the checkpoint key so a checkpoint later scrolling out of the tail never re-triggers orientation. `HookServer` also rejects hooks whose `payload.engine` mismatches `agents.engine`, and `resources/agy-hook.mjs` ignores internal `agy` subagents via native `parentConversationId` / `rootConversationId !== conversationId` fields (falling back to step-0 transcript sniffing) so subagents never consume parent orientation/mail, flap parent state, or clobber `session_id`.

---

## 6. CLI Surface (`bin/fleacircus.mjs`, 4 Verbs)

Single unified verb list everywhere (CLI, spec, goals doc):

1. `fleacircus agent <spawn|list|detach|reattach|kill> ...`
2. `fleacircus mail --to <id> [--re <mailId>] [--wait] [--timeout <sec>] [--kind mail|fyi] [--file <path> | <message>]`
3. `fleacircus inbox [--peek] [--agent <id>] [--json]`
4. `fleacircus status [--json]`

*(One-time `agy` global shim setup lives at `npm run setup:agy` → `scripts/install-agy-hook.mjs`, keeping the agent/operator CLI strictly 4 verbs.)*

---

## 7. C1 Verification Gate

`npm run format && npm run typecheck && npm run lint && npm test && npm run build` (strictly testing real behavior, never echoing implementation):

1. **`test/db.test.ts`:** 18-desk cap + concurrent spawn race safety (`idx_agents_live_seat`), respawn reviving exited `id`, orthogonal `waiting` + `at_prompt` + `state_changed_at` stability, `VACUUM INTO` migration backup + `hasCompletedTurn`-scoped `idle -> waiting` upgrade, zero `isGod` grep guard.
2. **`test/detachBridge.test.ts`:** Real Unix sockets + real `resources/detach-client.cjs` child process + real PTY: hello-gated equal-size scrollback replay vs changed-size clean repaint, bidirectional keystrokes, winsize ownership while detached, clean reattach (`bye`), PTY survival, slow-viewer backpressure, dirty-input non-PII diagnostics (`age`, `class`, `src`), and `sanitizePtyEnv`.
3. **`test/engines.test.ts`:** All 5 launch builders (`claude`, `pi`, `omp`, `agy`, `vibe`), `buildOrientationPrompt` drift-guard against `CLI_COMMAND_SPECS` and `ENGINES`, `sh`-guard <10 ms no-op timing on `agy`, `Stop` continuation JSON + loop guards, Vibe `VIBE_HOME` symlink isolation + `hooks.toml` validation, `pi` `session_start` (`startup` vs `reload`).
4. **`test/integration.test.ts`:** Live `ptyd` + live `hub` + real shell PTY + probe-connect second-`ptyd` refusal + live detach + **kill & restart `hub`** reconciling live PTY & `detached=1` + D7 `Stop`-hook unread mail delivery + all 4 CLI verbs end-to-end.
5. **Live smoke check:** Verify `agy` hook JSON parsing, `vibe` `hooks.toml` validation via `vibe.core.hooks.config.load_hooks_file`, `claude` settings JSON validity, and `pi` extension loadability against the real installed binaries.
