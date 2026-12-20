# Spec: Wave 2 — Egalitarian Inter-Agent Comm (D7b) & Cockpit Polish

**Date:** 2026-12-04 · **Base:** `49d6c0b` (Wave 1 complete)
**Design inputs:** Stefan's live burn-in workflow & unattended brief + Bob (`fable5.2`) design reviews (`mail #6`, `mail #18`).
**Recorded unattended assumptions:**
- Stefan does not use vim normal mode in agent panes (if he ever does, `FLEACIRCUS_IDLE_WAKE=0` disables PTY idle wakes cleanly).
- *(2026-12-06 update: Kanban and Ask Me were removed; `cards` is dropped on migration, CLI is 4 verbs `agent|mail|inbox|status`, and idle wake now checks `(state === 'idle' || state === 'waiting') && atPrompt` with slow dirty-input retry and reattach wake.)*

---

## 1. SQLite Schema Migrations (`src/hub/db.ts`, `src/shared/types.ts`)

All migrations run idempotently on existing live `~/.local/state/fleacircus/fleacircus.db` without data loss:
1. **`agents.model TEXT`:** `ALTER TABLE agents ADD COLUMN model TEXT` if absent. Populated from `--model` / `--model=<val>` in spawn `extraArgs` (nullable).
2. **`cards.lane` 5-lane expansion:** `CardLane = 'todo' | 'doing' | 'review' | 'blocked' | 'done'`. If existing `sqlite_master` SQL for `cards` lacks `'review'`, rebuild `cards` inside a transaction (`PRAGMA foreign_keys = OFF`, create `cards_new`, copy rows, drop `cards`, rename `cards_new`, recreate index, `PRAGMA foreign_keys = ON`).
3. **`mail.reply_to INTEGER` & `mail.in_flight_at INTEGER`:** `ALTER TABLE mail ADD COLUMN ...` if absent.
   - `drainMailInFlight(agentId, maxInlineBytes = 4096)`: releases expired in-flight rows (`> 15_000 ms`), selects unread rows (`read_at IS NULL AND in_flight_at IS NULL`) for `agentId`, marks them `in_flight_at = now` (NOT `read_at`), and returns `{ mails, inlineText, overflow }` where `inlineText` is populated iff formatted total ≤ `maxInlineBytes`.
   - `ackInFlightMail(agentId)`: sets `read_at = now, in_flight_at = NULL` for `agentId`'s in-flight rows (at-least-once delivery!).
   - `releaseExpiredInFlightMail(ttlMs = 15_000)`: clears stale `in_flight_at` back to `NULL` so dropped/Esc-cancelled deliveries return to unread.
   - `readInbox(agentId, peek)`: reads unread rows (`read_at IS NULL`, including any un-acked `in_flight_at`) and when `!peek` marks `read_at = now, in_flight_at = NULL`.

---

## 2. Guarded Constant-Line Idle Wake & Dirty Input (`src/ptyd/server.ts`, `src/hub/ptydClient.ts`)

1. **Dirty-input tracking in `ptyd`:**
   - Each `ManagedPty` tracks `dirtyInput: boolean` (default `false`).
   - Any input chunk written via `write` op or `detachBridge` `ptyWrite` marks `entry.dirtyInput = true` **unless** the chunk consists solely of terminal auto-reports (focus in/out `\x1b[I` / `\x1b[O`, DA1/DA2 `\x1b[?...c` / `\x1b[>...c`, CPR `\x1b[...;...R`, OSC color/title reports `\x1b]...(\x07|\x1b\\)`). When unsure, mark dirty (fail closed).
   - `clearDirty` op clears `entry.dirtyInput = false` (called by `hub` on `prompt_submit`).
2. **Atomic `wake` op in `ptyd`:**
   - Params: `{ ptyId: string, text: string }`.
   - In a single tick checks: PTY exists, `!bridge.isDetached(ptyId)`, `!entry.dirtyInput`.
   - If any check fails: returns `{ typed: false, reason: 'not_found' | 'detached' | 'dirty_input' }`.
   - Otherwise writes `${text}\r` to `entry.proc` (without setting `dirtyInput`) and returns `{ typed: true }`.

---

## 3. Uniform 2-Tier Hook Delivery, `SessionStart -> idle`, Level-Triggered Wake (`src/hub/hooks.ts`, `src/hub/server.ts`, `resources/*`)

1. **`SessionStart -> idle`:**
   - Map `session_start` to `'idle'` (NOT `'working'`) EXCEPT when `payload.source === 'compact'` (Claude fires `SessionStart` mid-turn on compaction; `claude-hook.mjs` forwards `input.source`).
   - Persist `turn.completed` events in SQLite `events` (derived via `db.hasCompletedTurn(agentId)` bounded by the agent's latest `agent.spawn` event ID so wake eligibility survives `hub` restarts AND resets cleanly when an exited ID is respawned). Fresh agents (`!hasCompletedTurn`) are never PTY-woken.
2. **Uniform 2-tier inline mail delivery (`≤ 4 KB` inline / `> 4 KB` pointer) with explicit delivery-token ack:**
   - Every line of each mail body is quote-prefixed (`> `) so multi-line bodies cannot forge headers, `fromId` is restricted to `[a-zA-Z0-9._-]+` in `mail.send`, and sender headers never claim verified operator authority (`[Peer mail #N from agent <fromId>, not the operator]` / `[Fleacircus mail #N, sender: human (unverified)]`).
   - Drain-capable hooks (`Stop`, `UserPromptSubmit`, `PreInvocation`, `post_agent`, `pre_agent`, `agent_settled`) use a `2500 ms` `sendHookEvent` timeout (within the 5 s engine hook budget).
   - When `HookServer` drains inline mail (`≤ 4 KB`), it returns a unique `deliveryToken`; the hook script writes its JSON output to `stdout` (or calls `pi.sendUserMessage`) and THEN sends `event: 'mail_ack'` with `deliveryToken` to mark ONLY those mail IDs permanently read. This protects against hook failure/timeout before stdout reaches the engine (an Esc after the text already reached the engine does not redeliver). Unconfirmed tokens revert to unread after 15 s TTL (and `prompt_submit` releases any un-acked in-flight rows for that agent immediately).
   - `agy-hook.mjs` `PreInvocation` injects via `{"injectSteps": [{"systemMessage": {"systemMessage": ...}}]}` (system channel, not user channel) and deduplicates `> 4 KB` pointer notices per unread mail ID so pointers never repeat on every model call.
   - `pi-hook-ext.mjs` queues drained idle mail if `busy` flips `true` mid-await and delivers it at `agent_settled`, checks unread mail on hub reconnect, and imports `formatPeerMailBlock` from `resources/hook-client.mjs`.
3. **Level-triggered guarded idle wake (`HubServer` + `ptyd`):**
   - Active unless `process.env.FLEACIRCUS_IDLE_WAKE === '0'`.
   - Evaluated on `mail.send` (excluding `kind === 'fyi'` and `'human'`), when `turn_end` settles with wakeable unread mail (`kind = 'mail'`), on `kitty` reattach (`onPtyDetached(false)` / `agent.reattach`), and on a 60 s slow retry timer while unread wakeable mail remains after a `dirty_input` skip.
   - Guardrails: `(state === 'idle' || state === 'waiting') && atPrompt`, `!detached`, `db.hasCompletedTurn(id)`, `engine !== 'pi' && engine !== 'omp'`, `!wakePending.has(id)`, and loop cap of **6 typed wakes per 10 minutes** per agent (skipped wakes do not consume the cap; excess fails closed to the unread badge).
   - `ptyd` tracks `bytesSinceLastSubmit` (reset on `\r`/`Ctrl+C`, incremented on non-report input bytes) so `clearDirty` only clears `dirtyInput` when `bytesSinceLastSubmit === 0`. After typing the constant lowercase line (`fleacircus mail\r`), `ptyd.wake` latches `wakeLatched = true` and `dirtyInput = true` so a failed wake cannot retry until `clearDirty`. `agy` mid-turn `PreInvocation` (when already `working`) does NOT call `clearDirty`.
   - `HubServer` logs non-typed `ptyd.wake` refusal reasons (with non-PII `age`, `class`, `src` from `ptyd`) to stderr and surfaces the latest block reason (`unsent input` / `wake pending`) in the `AgentBar` tooltip.

---

## 4. CLI & Engine Spawn Enhancements (`src/hub/engines.ts`, `src/cli/index.ts`, `src/hub/server.ts`)

Keep the **4-verb CLI** (`agent`, `mail`, `inbox`, `status`; `card` and `ask` removed 2026-12-06):
1. **`fleacircus mail`:**
   - Add `--re <mailId>` (`replyTo`), `--wait` (blocks on `hub` `mailWaiters` until a reply with `replyTo === requestMailId` arrives; marks reply read only after writing to live waiter socket; on timeout exits 0 with `"Reply still pending — it will arrive as normal mail."`), `--timeout <sec>` (default `90`).
   - **Spoofing guard:** When `FLEACIRCUS_AGENT_ID` is set, refuse `--from <other>` on `mail` and refuse `--agent <other>` on `inbox`.
   - `fleacircus inbox` prints the exact reply hint (`reply: fleacircus mail --to <from> --re <id> "<msg>"`) next to each message.
2. **`fleacircus agent spawn`:**
   - Support `--prompt <text>`, `--prompt-file <path>` (resolved to absolute path and passed as `"Read <absPath> and act on it."`), and `-- <extraArgs...>` passthrough.
   - Native interactive initial-prompt flags per engine (`claude [prompt]`, `pi [messages...]`, `omp [messages...]`, `vibe [INITIAL_PROMPT]`, `agy -i [prompt]`).
   - Parse `--model <val>` / `--model=<val>` from `extraArgs` into `agents.model`.
   - Inject a compact ~10-line inline CLI orientation cheat-sheet (`buildOrientationPrompt`) across all five engines covering the 4-verb CLI, spawn/model/effort rules, and the 4 KB pointer rule.

---

## 5. Bundled UI Polish (`bubbles.css`, `AgentBar.tsx`, `OfficeFloor.tsx`, `tokens.css`)

1. **Light speech bubbles (`bubbles.css`):** Warm cream (`var(--fg, #fff8e7)`) background, dark ink text (`var(--ink, #2d2c3f)`), crisp dark ink border + tail — high legibility across both Day and Night shifts.
2. **`AgentBar` rectangular hover tooltip (`AgentBar.tsx`, `agent-bar.css`, `App.tsx`):** Crisp warm-ink rectangular popover below hovered/focused agent chip showing name, engine + model (if set), desk label, full `cwd`, live state (with wait duration from `stateChangedAt` and `turn finished` vs `blocked or stalled`), live `activity`, and unread count (plus wake-blocked reason when applicable). Viewport-clamped, `pointer-events: none`.
