# AGENTS.md

Read-me-first for any coding agent or human working in this repository. Keep this file short and authoritative — push details into the linked docs.

## What this is

Lean local meta-harness and visual work cockpit for one solo developer on a dedicated `2560 × 1440` second monitor (`DP-5`, GNOME on Wayland). A thin zero-native-addon Electron shell renders an exact-`3×` 18-desk LimeZu office floor alongside a tabless full-height **Chat** workspace (compact `AgentBar` + embedded `xterm.js`), backed by two standalone Node 24 daemons (`ptyd` + `hub`) supervising unmodified vendor CLIs (`claude`, `agy`, `pi`, `omp`, `vibe`) with live bidirectional `kitty` detach/reattach.

## Commands & Verification Gate

Run the full gate before claiming work done:

```bash
npm run format && npm run typecheck && npm run lint && npm test && npm run build
```

Other key scripts (see `package.json` for the full list):

- `npm run build:assets` — rebuild gitignored `assets/generated/` PNGs + `floor_manifest.json` from `$LIMEZU_DIR` (default `/opt/LimeZu`) (required on fresh clone or after editing `scripts/build-assets.py`).
- `npm run cockpit` — launch `ptyd`, `hub`, and the Electron cockpit (`scripts/launch-fleacircus.sh`).
- `npm run cockpit:restart` — restart `hub` + Electron (keeps live `ptyd` and agent PTYs); `npm run cockpit:restart:all` bounces `ptyd` + `hub` + Electron and auto-resumes every non-exited agent at its exact seat with its native session ID (D9).
- `npm run setup:agy` — install or verify the `~/.gemini/config/hooks.json` 1ms `sh`-guard for `agy`.
- `npm run setup:kitty` — install or verify the scoped `var:fleacircus` `Shift+Enter` legacy fallback in `~/.config/kitty/kitty.conf`.

**Linux SUID sandbox trap:** `npm install` / `npm ci` recreates `node_modules/` and strips `root:root 4755` from `node_modules/electron/dist/chrome-sandbox`. `scripts/ensure-sandbox-perms.cjs` catches this at postinstall and prints the exact two `sudo` commands; ask the operator to run them when it fires.

## Hard Invariants

- **Two-process isolation:** `ptyd` (`src/ptyd/`) owns live `node-pty` processes and `detachBridge`; `hub` (`src/hub/`) owns the four-table `node:sqlite` DB (`agents`, `events`, `mail`, `sessions`), hook ingestion, and UI IPC. Closing Electron or restarting `hub` keeps live PTYs and detached `kitty` windows alive.
- **Zero `isGod` special cases:** Every agent (including any coordinator) is an ordinary agent record using the same 4-verb CLI (`bin/fleacircus`: `agent`, `mail`, `inbox`, `status`). `test/db.test.ts` enforces zero `isGod` occurrences in `src/`.
- **Official hooks + guarded idle wake (D7b) + `at_prompt` guard:** `claude` (`--settings`), `pi`/`omp` (`--extension`), and `vibe` (`$VIBE_HOME/hooks.toml`) use per-launch isolated configs; `agy` uses one global `~/.gemini/config/hooks.json` `sh`-guard gated on `FLEACIRCUS_SOCK`. Busy agents receive unread mail (≤ 4 KB inline, > 4 KB pointer) via `Stop` hooks; idle or waiting agents with `at_prompt = true` (after boot readiness for promptless/resumed agents, or ≥ 1 completed turn when spawned with `--prompt`/`--prompt-file`; zero unsubmitted human input in `ptyd` — both embedded and detached in `kitty`) receive one constant lowercase wake line through `ptyd`'s PTY master so the prompt hook injects peer-labeled context (`pi`/`omp` use native `sendUserMessage`; `FLEACIRCUS_IDLE_WAKE=0` disables PTY wakes). Permission prompts, blocking operator tools, and 90 s PTY silence fallback set `state = 'waiting'` with `at_prompt = false` so idle wake never types into a dialog. No ACP wrappers and no `kitty @ send-text`.
- **Paid LimeZu license:** Source art stays on disk at `$LIMEZU_DIR` (default `/opt/LimeZu`). `assets/generated/` stays gitignored — commit scripts, never PNGs or Aseprite exports.
- **Visual contract:** Exact `3×` pixel scaling (`496 × 432` → `1488 × 1296`) whenever it fits with continuous `pixelated` fit scaling below `3×` on smaller/windowed viewports, warm ink tokens in `src/renderer/src/design/tokens.ts` and `tokens.css` (keep both mirrored), tabless Chat workspace topped by the compact `AgentBar` portrait strip (`Alt+1..9`, unmasked status dot + coral `!` badge with one-click dismiss when `at_prompt = true` + peer bust badge when waiting on a peer + sky `k` badge for detached `kitty` agents), transient **History** panel over `.tab-body` below `AgentBar` (`Alt+0`, top-bar `History` button, or clicking the borderless Server Room), bubble precedence `activity > ! > peer face > Z` (with `turn_end` classified into `idle` vs `!` via `src/hub/turnClassifier.ts` and one-directional `waitingOn` peer tracking), enclosed Server Room with live hub-health rack, and every room/prop animation and live activity bubble driven strictly by real runtime events.
- **Live runtime isolation:** Live sockets live at `$XDG_RUNTIME_DIR/fleacircus/{ptyd,hub,hooks}.sock` and live DB at `~/.local/state/fleacircus/fleacircus.db`. Keep all tests pointed at isolated temp directories and never kill live daemons unprompted. Note: hook scripts in `resources/` are executed live from the working tree on every turn, so edit hook scripts carefully and verify before saving broken JSON output.
- **GitHub push rule:** Remote `coragon77/fleacircus`. Keep repo-local `user.email` set to `18487213+coragon77@users.noreply.github.com` (GitHub GH007 rejects commits carrying a private email).

## Context Pointers

Read the matching doc before changing that area:

- **Before proposing features, new UI zones, or scope changes:** read `PRODUCT.md` (product principles, display split, out-of-scope rules).
- **Before revisiting architecture, engine choices, or settled decisions (`D1`–`D8`):** read `docs/goals/v1-cockpit.md` (v1 milestones, verified machine facts, decisions with verbatim operator attribution, open post-v1 questions).
- **When picking up work in a fresh session:** read `docs/handoffs/2026-12-04-v1-handover.md` (current status, machine setup, what has been live-tested vs still needs workday burn-in, next-step candidates).
- **When editing `ptyd`, `hub`, SQLite, hooks, `kitty` detach, or CLI:** read `docs/specs/c1-core-runtime.md`.
- **When editing Electron main/preload, IPC, xterm `TerminalPool`, `SpawnModal`, or `ChatTab`/`AgentBar`:** read `docs/specs/c2-electron-shell-and-floor.md`.
- **When editing floor pathfinding, cat/envelopes/server room, café errands, or Wayland `DP-5` launch:** read `docs/specs/c3-pathfinding-and-animations.md` and `docs/specs/c4-cafe-and-launcher.md`.

## Non-Obvious Gotchas

- **Preload `outDir` isolation:** `tsconfig.preload.json` compiles `src/electron/preload.cts` (CommonJS) into `dist/preload/`. Keep `outDir` separate from `dist/` so CommonJS build artifacts never overwrite ESM `dist/src/shared/*.js`.
- **Pixi v8 + strict CSP:** `src/renderer/src/scene/OfficeFloor.tsx` imports `pixi.js/unsafe-eval` and `src/renderer/index.html` allows `worker-src 'self' blob:; connect-src 'self' data: blob:;`. Removing either breaks Pixi v8 boot.
- **Bounded LRU WebGL pool:** `src/renderer/src/components/TerminalPool.ts` (with state helpers in `src/renderer/src/components/terminalPoolState.ts`) keeps up to 6 persistent `@xterm/addon-webgl` contexts in an LRU pool—evicting only the least-recently-used hidden slot above the cap (and detaching on Kitty detach, dispose, or context loss)—buffers hidden-slot output up to 256 KB (resyncing from `ptyd` on overflow so DEC private modes and Kitty keyboard state are never wiped by a raw client reset), coalesces visible non-replay writes per `requestAnimationFrame`, and defers `term.reset()` until replay data arrives to avoid blanking live panes or churning Chromium WebGL contexts.
- **Desktop `PATH` for nvm CLIs:** `withNodeBinOnPath` in `src/electron/env.ts` pins `resolveNode24Binary` to major `24` and prepends its `bin/` dir to `PATH` so desktop-launched `ptyd`/`hub` find `claude` and other nvm-hosted CLIs.
- **Manifest-first skin assignment:** `src/renderer/src/App.tsx` returns an empty `skinMap` until `floor_manifest.json` finishes loading so `prevSkinsRef` is never seeded with gender-unaware fallback indices.
- **Hook-script loop guards:** `resources/pi-hook-ext.mjs` and `resources/omp-hook-ext.mjs` ignore `input` events with `event.source === 'extension'`; `resources/vibe-hook.mjs` tracks `$VIBE_HOME/.mail-delivered` with `decision: "deny"`.
- **Spawning agents & model overrides:** Every spawned agent receives the compact inline cheat-sheet (`buildOrientationPrompt` in `src/hub/engines.ts`); run `fleacircus help spawn` (single source in `resources/agent-guide.md`) for full flags and recipes. Per-engine default launch flags (approval/trust flags) are loaded live from `~/.config/fleacircus/config.json` (`defaultArgs.<engine>`) on every `agent.spawn`; pass `--no-defaults` for a vanilla/prompted session.
