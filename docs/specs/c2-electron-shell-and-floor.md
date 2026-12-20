# Spec: C2 — Thin Electron Shell, Exact-3× LimeZu Floor, Spawn Dialog, and Tabbed Workspace

**Chapter:** C2 in [v1-cockpit.md](../goals/v1-cockpit.md)
**Target display:** `2560 × 1440` dedicated second monitor (`DP-5`, Linux GNOME/Wayland, `<scale>1</scale>`)
**Architecture rule:** Zero native addons inside Electron (`node-pty` and `node:sqlite` stay strictly in C1's standalone Node 24 `ptyd` and `hub` daemons). Zero `isGod` special cases anywhere.

---

## 1. Process, Single-Instance & Build Architecture

Electron is a thin Chromium shell speaking exclusively to `<runDir>/hub.sock` and `<runDir>/ptyd.sock` over C1's versioned NDJSON Unix socket protocols:

```text
  ┌─────────────────────────────────────────────────────────────────────┐
  │ Electron Renderer (React 18 + Pixi.js v8 + xterm.js)                │
  │   Left 1504 px: Pixi exact-3x LimeZu floor (1488x1296) + ticker     │
  │   Right 1fr:    Compact AgentBar + full-height tabless Chat         │
  └──────────────────────────▲───────────────────────┬──────────────────┘
                             │ contextBridge IPC     │ window.fleacircus
  ┌──────────────────────────┴───────────────────────▼──────────────────┐
  │ Electron Main (src/electron/) — ZERO native addons, Menu = null     │
  │   ├── HubBridge  ──NDJSON──► <runDir>/hub.sock  (state & mutations) │
  │   └── PtyBridge  ──NDJSON──► <runDir>/ptyd.sock (direct PTY stream) │
  └─────────────────────────────────────────────────────────────────────┘
```

### Dependencies & Build Layout
- **Runtime/renderer deps added:** `react`, `react-dom`, `pixi.js` (`^8`), `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-unicode11`, `@xterm/addon-webgl` (attached to the **visible** terminal only, with automatic fallback to canvas if WebGL context creation fails).
- **Dev/build deps added:** `electron`, `electron-vite`, `vite`, `@vitejs/plugin-react`, `@types/react`, `@types/react-dom`.
- **Zero native rebuilds:** No `electron-rebuild`, no `better-sqlite3`, no `node-pty` loaded in Electron.
- **Single-instance lock:** `app.requestSingleInstanceLock()` in `src/electron/main.ts` so two cockpit windows can never fight over PTY resize dimensions; a second launch focuses the existing window and exits.
- **Linux SUID sandbox guard:** `scripts/ensure-sandbox-perms.cjs` runs in `postinstall` on Linux, verifying `node_modules/electron/dist/chrome-sandbox` is `root:root 4755` (opt-out via `FLEACIRCUS_SKIP_SANDBOX_CHECK=1` for CI). Fails fast at install time with the exact two `sudo` commands instead of a cryptic boot-time abort.
- **Offline fonts:** Bundle `Press Start 2P` and `JetBrains Mono` locally under `src/renderer/assets/fonts/` (no Google Fonts CDN requests).

### Login-Shell Environment, Auto-Boot & Reconnect (D4)
- **Desktop PATH & Node 24 resolution (critical on Linux desktop launch):** A desktop-launched Electron inherits plain `/usr/bin` PATH where `/usr/bin/node` is v22 and `claude`/`pi`/`vibe`/`agy`/`kitty` are absent (verified on the Linux dev workstation). At startup, Electron main captures the user's login-shell environment once (`bash -lc 'env -0'`, cached in memory, fallback to `process.env` with explicit override `FLEACIRCUS_NODE_BIN`) and resolves the Node 24+ binary from that login PATH (verifying `major >= 24` before spawning daemons so `node-pty` always loads under its compiled Node 24 ABI).
- **Daemon auto-boot with log files:** Unless `FLEACIRCUS_AUTO_START=0`, Electron main ensures both daemons are up using the resolved Node 24 binary and login-shell env:
  1. Checks `probeSocketAlive(ptydSock)` — if dead, spawns `node24 dist/src/ptyd/index.js` directly in foreground mode with `{ detached: true, stdio: ['ignore', logFd, logFd], env: { ...loginEnv, FLEACIRCUS_PTYD_DAEMON: '1' } }` + `child.unref()` (logging to `<stateDir>/ptyd.log`, avoiding `--daemon`'s `stdio: 'ignore'` re-exec), and waits up to 3 s for `ptyd.sock`.
  2. Checks `probeSocketAlive(hubSock)` — if dead, spawns `node24 dist/src/hub/index.js` with `{ detached: true, stdio: ['ignore', hubLogFd, hubLogFd], env: loginEnv }` + `child.unref()` (logging to `<stateDir>/hub.log`), and waits up to 3 s for `hub.sock`.
- **Mid-session `hub` recovery:** If `hub` dies while the UI is open, `HubBridge` pushes `hub:disconnected` immediately (header turns `hub:offline` coral + shows a `Restart Hub` button) and attempts reconnect with exponential backoff (1 s → 2 s → 5 s). If `FLEACIRCUS_AUTO_START !== '0'` and `probeSocketAlive(hubSock)` returns dead after 3 consecutive failed reconnects (3 s), Electron main auto-respawns `hub` (rate-limited to at most 3 respawns per 60 s so a broken DB never spin-loops; after that, the operator uses `Restart Hub`).
- **UI exit NEVER kills daemons:** Closing the Electron window destroys only `BrowserWindow` and closes the UI's client sockets — `ptyd`, `hub`, running agents, and detached `kitty` windows keep running untouched.
- **`hub` reconnect:** On every connect/reconnect `HubBridge` sends `subscribe` followed by `snapshot` and pushes a full `hub:snapshot` to the renderer so agents, unread mail, and floor state resynchronize automatically after a `hub` crash/restart.
- **`ptyd` direct streaming (`PtyBridge`):**
  - Keeps **one** control `NdjsonClient` to `ptyd.sock` for `write` and `resize` RPCs (with 1 s auto-reconnect).
  - Opens **one dedicated `NdjsonClient` per attached `ptyId`** so a bursty PTY hitting the 1 MB slow-viewer high-water mark never stalls other terminals or control RPCs.
  - Translates `pty.data` (base64 → UTF-8 string) and `pty.resync` (signals renderer to `term.reset()` and write the fresh 64 KB scrollback tail) cleanly over IPC.
  - Closing the renderer or agent exit destroys that `ptyId`'s attach socket.

### Keyboard Shortcut Ownership & Security
- `Menu.setApplicationMenu(null)` in `src/electron/main.ts` so Electron's default accelerators (`Ctrl+W`, `Ctrl+R`, `Ctrl+Shift+R`, `Ctrl+Q`) **never** intercept terminal keystrokes before `xterm.js` receives them.
- **Navigation & zoom lockdown:**
  - `webContents.setWindowOpenHandler(() => ({ action: 'deny' }))` and `webContents.on('will-navigate', (e) => e.preventDefault())` so untrusted terminal output / xterm links can never navigate or spawn browser windows.
  - `webFrame.setVisualZoomLevelLimits(1, 1)` + ignore `Ctrl+`/`Ctrl-`/`Ctrl+0` zoom keys so Chromium never breaks exact integer pixel scaling.
- Window close stays on the WM titlebar button / `Alt+F4`; DevTools opens only when `FLEACIRCUS_DEVTOOLS=1` or via `F12` (when xterm is not focused).
- Inside `xterm.js` (`attachCustomKeyEventHandler`):
  - `Shift+Enter` writes `\n` (`LF`) to the PTY without submitting (verified live across `claude`, `pi`, `vibe`, `agy` during C2 live check).
  - `Ctrl+C` copies selection and clears it if text is selected; otherwise passes `^C` (`\x03`) to the PTY to interrupt.
  - `Ctrl+Shift+C` copies selection; `Ctrl+Shift+V` pastes via `term.paste(text)` so bracketed paste mode applies cleanly; right-click copies selection or pastes via `term.paste(text)` if empty.
  - `Ctrl+W`, `Ctrl+R`, `Ctrl+T`, `Ctrl+N`, `Ctrl+L`, `Ctrl+D`, `Ctrl+Z`, `Escape` pass straight through to the shell/CLI.

---

## 2. Preload IPC Surface (`src/electron/preload.ts`)

`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. Exposes one typed object `window.fleacircus`:

| Group | Methods |
|---|---|
| **Hub state** | `getSnapshot(): Promise<HubSnapshot>`, `restartHub(): Promise<void>`, `onHubEvent(cb): () => void` |
| **Agents** | `spawnAgent(params: { name?, engine, model?, cwd, seat?, skin?, extraArgs? }): Promise<AgentRecord>`, `setAgentSkin(id, skin, onlyIfUnset?): Promise<AgentRecord>`, `setAgentSeat(id, seat): Promise<AgentRecord>`, `detachAgent(id): Promise<void>`, `reattachAgent(id): Promise<void>`, `killAgent(id): Promise<void>` |
| **PTY I/O** | `ptyAttach(ptyId): Promise<{ detached: boolean }>`, `ptyDetachView(ptyId): void`, `ptyWrite(ptyId, data): Promise<void>`, `ptyResize(ptyId, cols, rows): Promise<void>`, `onPtyEvent(cb): () => void` |
| **OS helpers** | `pickDirectory(defaultPath?): Promise<string \| null>`, `readClipboard(): Promise<string>`, `writeClipboard(text): Promise<void>` |

No raw filesystem, shell, mail-send, or arbitrary IPC channels are exposed to the renderer.

---

## 3. Small C1 Hub/Ptyd Contract Additions Needed by C2

Three small additive C1 improvements (all backward-compatible with `PROTOCOL_VERSION = 1`):

1. **Forward `exitCode` on `agent.exited` (`src/hub/ptydClient.ts`, `src/hub/server.ts`):** Pass `exitCode` and `signal` from `ptyd`'s `pty.exit` through `onPtyExit` into the `agent.exited` hub broadcast so the renderer's read-only exited terminal banner shows the exact exit status (`Exited (code 0)` / `Exited (code 1)`).
2. **Forward `error` on `pty.detached` (`src/hub/ptydClient.ts`, `src/hub/server.ts`):** Forward `d.error` (when `DetachBridge` times out after 10 s or kitty launch fails) through `onPtyDetached` into `agent.updated` / `agent.detach_error` so the Chat tab displays a clear inline notice instead of silently snapping back.
3. **Carry-over hygiene (`scripts/live-smoke.mjs`):** Add an opt-in manual script repeating the 4-engine live hook check (`claude`, `pi`, `vibe`, `agy`) after future CLI upgrades (never invoked by `npm test`).

*(Deferred to C3: `mail.read` hub event and clearing stale `permission` asks on reconcile.)*

---

## 4. Paid LimeZu Asset Pipeline (`scripts/build-assets.py`)

Because `/opt/LimeZu` is commercially licensed and prohibits redistribution:

- **Zero LimeZu binaries are committed to git.** `assets/generated/` is gitignored.
- `scripts/build-assets.py` (invoked via `npm run build:assets`, reading `LIMEZU_DIR` default `/opt/LimeZu`) deterministically builds the locked **Mockup v6.1** floor and sprites directly from `/opt/LimeZu`:
  1. Parses `layer0 + layer1` directly from `Modern_Office_Revamped_v1.2/6_Office_Designs/Office_Design_{1,2}.aseprite` (stdlib `struct` + `zlib` + `PIL`, zero dependency on external pre-extracted files).
  2. Composes the `31 × 27` tile (`496 × 432` native 16 px) **Day Shift** map (`office_day_16px.png`) and **Night Shift** base map (`office_night_16px.png` — starry windows + dark entrance glass + **fixed building lamps only**: Server Room ambient glow, Espresso bar lamp, East & West Café standing lamps). Per-desk quantized 3-step light pools are drawn **dynamically in Pixi** over each `working` agent's desk so Night Shift reflects live floor state!
  3. Extracts LimeZu props into horizontal PNG sprite strips:
     - `prop_coffee_static.png` (static espresso machine at native `314, 283`; animated steam activates in C4 when an agent uses the café)
     - `anim_server.png` (blinking server rack LEDs at native `468, 188` inside the enclosed Server Room; animates when `hub` ok & `ptydConnected`, freezes/dims on frame 0 when offline)
     - `anim_kitty_cat.png` (warm ginger tabby recolor `26 × 16` frames)
     - `anim_door_glass.png` (North Glass Entrance Door centered on the spine at native `232, 3`)
  4. Extracts **18 verified office character sheets** from `moderninteriors-win/2_Characters/Old/Single_Characters_Legacy/16x16` — all 18 verified on disk to contain `idle`, `run` (handling `Rob_run16x16.png`), `sit3`, and `reading`/`read`:
     `Adam`, `Alex`, `Amelia`, `Ash`, `Bob`, `Bruce`, `Conference_man`, `Conference_woman`, `Dan`, `Edward`, `Lucy`, `Molly`, `Old_man_Josh`, `Old_woman_Jenny`, `Pier`, `Rob`, `Roki`, `Samuel`.
     Outputs poses (`front`, `back`, `left`, `right`, `sit_r`, `sit_l`, `read`) + `16 × 16` `bust` portrait.
     **Collision-free skin assignment:** Renderer hashes `agentId` into `0..17`, then linearly probes to the next skin not currently held by any live agent so up to 18 simultaneous agents always look visually distinct.
  5. Extracts UI emotes (`emote_waiting.png` Style A cream bubble + coral `!`, `emote_zzz.png`).
  6. Emits `assets/generated/floor_manifest.json` — single source of truth for world dimensions, all **18 desk seats (`0..17`)**, **Entrance Door**, **Server Rack**, **Espresso Machine**, and **Café idle spots**.

### Seat Allocation Table (`0..17`, Matching C1 `agents.seat`)
| Seats | Wing | Count | Facing / Pose |
|---|---|---|---|
| `0..11` | Open West Hall (4 open rows of 3 low-profile oak/slate desks) | 12 | Back-facing at monitors |
| `12..17` | NE Quiet Room (2 open overflow rows of 3 desks) | 6 | Back-facing at monitors |

The mid-right room is an enclosed **Server Room** behind a closed vertical glass security door (Option 1) with green keycard LED, dark raised perforated floor, 6 server racks (including the live blinking hub-health rack), dual-monitor ops console, and AC vent.

---

## 5. Visual Layout, Pixi Floor & Warm Ink Chrome

### Design Tokens (`src/renderer/src/design/tokens.ts` + mirrored `tokens.css`)
Exact Mockup v6.1 warm ink palette:
- `--bg: #1A1320`, `--surface: #231A2C`, `--surface-2: #2E223A`, `--well: #150F1A`, `--term-bg: #140E19`
- `--border: #3D2E4A`, `--border-strong: #564268`
- `--fg: #FFF8E7`, `--muted: #B4A5C4`
- `--coral: #D96A62` (waiting `!` / error), `--lemon: #DCAB3C` (working / active selection / primary CTA), `--mint: #5CA97A` (ok / idle), `--sky: #4F9FAF` (detached to Kitty `k` badge)
- Three fonts mirrored in `tokens.ts` / `tokens.css`: `Press Start 2P` (logo, badges, counters), `JetBrains Mono` (UI text, plates, bubbles), and `JetBrainsMono Nerd Font` (`--font-term`, `17 px` ≈ kitty's `13 pt`, with `Ctrl+=` / `Ctrl+-` / `Ctrl+0` zoom persisted in `localStorage`) for the embedded xterm terminal.

### Spatial Split & Strict Integer Pixel Scaling (`2560 × 1440`)
- **Top bar (`48 px`):** `FLEACIRCUS` logo + live status pills for **both** daemons (`hub:ok` / `hub:offline` + `ptyd:ok` / `ptyd:offline`, plus `Restart Hub` button when hub is offline · `N agents` · `18 desks`), right side: `Day / Night` shift toggle (persisted in `localStorage`) + `+ Spawn Agent` lemon button.
- **Main split (`grid-template-columns: 1504px 6px minmax(0, 1fr)` on `>= 2000 px` wide viewports; collapses left pane to `58%` below that, with a draggable `6 px` separator):**
  - Left pane defaults to **`1504 px`** wide (`1488 px` exact-3× floor + `16 px` frame = `8 px` margin on each side), giving the right workspace `1050 px` on `2560 × 1440` with **zero fractional scaling**.
  - Dragging the vertical `.split-resizer` handle resizes the floor continuously between `512 px` (`1×`) and `1504 px` (`3×`, gently snapping to exact `1504 px` within `14 px`), persists the custom width in `localStorage` (`fleacircus.floorWidth`), and resets to exact `3×` on double-click (also keyboard-accessible via `ArrowLeft`/`ArrowRight`/`Home`/`End`/`Enter`).
  - **Floor scaling rule:** Snap to exact integer `3×` (`1488 × 1296`) whenever `>= 1488 × 1296` fits (including `DP-5` default), and smoothly `pixelated`-scale the `3×` Pixi canvas down to `1.0×` (`Math.max(1, Math.floor(rawScale * 100) / 100)`) as the pane shrinks (using compact nameplates below `2.1×`). Startup logs a warning (and test asserts) `window.devicePixelRatio === 1`.
  - **Pixi.js v8 settings:** `resolution: 1`, `roundPixels: true`, `antialias: false`, `scaleMode: 'nearest'` on every texture, **`app.ticker.maxFPS = 15`** (calm, low-CPU all-day second-monitor footprint).
  - **C2 Floor Entities (snapped to state; A\* walking & flying envelopes land in C3):**
    - Day/Night floor background sprite (`scale = integerScale`).
    - Dynamic Night Shift quantized 3-step pixel light pools rendered over each `working` agent's desk when `shift === 'night'`.
    - Static espresso machine (`prop_coffee_static.png`) + Server Room live rack (`anim_server.png`, playing iff `hub` ok & `ptydConnected`, frozen/dimmed when offline).
    - Empty desk click hitboxes: clicking an unoccupied desk opens the Spawn Agent dialog with that desk pre-selected.
    - Live agents (`state !== 'exited'`): sprite at assigned desk (or café station), subtle 1 px working bob, crisp cream nameplate (`#FFF8E7`, `#2D2C3F` border, unmasked status pip reflecting real `working`/`waiting`/`idle` state + separate sky `k` badge when detached, lemon outline when selected), sticky Style A `!` emote bubble (`emote_waiting.png`) whenever `state === 'waiting'` (at desk, while walking, and in café).
    - Ginger Kitty cat (`anim_kitty_cat`): renders one ginger cat sprite on the desk edge of each detached agent, or one napping cat on the café rug when zero agents are detached.
  - **Live Telemetry Footer (`38 px`):** Latest real hub event one-liner on left; live `working / waiting / idle / detached` counts on right (zero fake demo buttons).
- **Right (`minmax(0, 1fr)`, full-height tabless Chat workspace):**
  1. **Compact Agent Switchboard Bar (`AgentBar.tsx`):** 9-column container-responsive portrait switchboard grid (Row 1 = `Alt+1..9`, Row 2 = agents `10..18`, collapsing to 6/4/3 columns on narrower windows so all 18 desks remain visible without horizontal scrolling). Two-line compact tiles (`38 px` tall) with `1..9` corner keycap on the pixelated LimeZu bust, unmasked status dot / coral `!` badge (with one-click dismiss when `at_prompt`), full-width name on line 1, live status badges (`peer` bust, sky `k` kitty badge, unread count) or quiet engine tag on line 2, and rectangular hover tooltip showing model, dir, wait duration since `stateChangedAt`, and any wake-blocked reason.
  2. **Chat Workspace (full-height embedded `xterm.js`):**
     - Agent header bar: bust portrait, name, engine pill, seat label, repo folder name, live session title (when set), status dot + `! waiting` / `! blocked` + `in kitty` pills, **`Detach to Kitty` / `Reattach`** sky button, and **`Retire`** button (confirms once before retiring a `working` or blocked `waiting && !atPrompt` agent). Surfaces any detach failure error inline cleanly.
     - **Warm terminal pool (`Map<agentId, TerminalSlot>`):** Creates one `xterm.js` instance per live agent on first selection (using `TOKENS.fontTerm` at `17 px`, `lineHeight: 1.15`, `Ctrl+=`/`-`/`0` zoom) and keeps it mounted/hidden (`display: none`) when switching agents.
       - **Replay query guard:** Drops `term.onData` while a `replay`/`resync` chunk is being parsed (`replayingCount > 0`) so stale startup `OSC 4/10/11` / `DA` / `DSR` queries in the scrollback ring never type replies into a live prompt.
       - **Single WebGL context rule:** Attaches `@xterm/addon-webgl` **only to the currently visible terminal** and disposes/detaches it when switching agents (falling back to canvas if WebGL fails), keeping total Chromium WebGL contexts at `<= 2` (1 Pixi floor + 1 visible xterm) even with 18 live agents!
       - **Clean replay & redraw:** Waits for `document.fonts.ready` before the first `fitAddon.fit()`. On `ptyAttach`, on `reattach`, and on `pty.resync`: calls `term.reset()`, writes the replay/resync tail, computes fitted `(cols, rows)`, and sends `ptyResize` (when dimensions are unchanged on reattach, nudges `(cols - 1, rows)` → `(cols, rows)` so TUIs receive `SIGWINCH` and repaint cleanly).
       - **Exited agent retention:** On `agent.exited`, keeps the terminal mounted **read-only** with a top banner (`Exited (code N)` + `Dismiss` button) so final output and tracebacks stay inspectable until dismissed or the agent ID is respawned.
     - Detached overlay: when `agent.detached === true`, hides the interactive cursor behind a calm detached card with the ginger Kitty icon and **`Reattach to Chat`** button (terminal instance stays warm underneath).
  3. **Spawn Agent Modal:**
     - Name (optional — hub auto-picks an unused office character if left blank; rejects duplicate live ID).
     - Engine (`claude` | `agy` | `pi` | `omp` | `vibe`, remembers last used).
     - Working Directory (`cwd` input + native `Browse…` button + recent directory chips).
     - **Extra CLI flags** (`extraArgs`, remembered per engine in `localStorage`, parsed cleanly into `string[]` respecting quoted args).
     - Desk (`Auto` or explicit free seat `0..17`) and 2×9 portrait picker.
     - On spawn success: closes modal, selects new agent, attaches PTY, and focuses xterm immediately.

---

## 6. C2 Verification Gate

1. **Automated (`npm run format && npm run typecheck && npm run lint && npm test && npm run build`):**
   - `test/floorManifest.test.ts`: verifies `scripts/build-assets.py` output (`496 × 432` Day/Night PNGs, 18 unique desk seats `0..17`, enclosed Server Room, `emote_waiting.png`, 18 verified character sprite packs + busts, zero overlapping seat coords); if `/opt/LimeZu` is absent, **skips loudly** with a clear reason rather than passing vacuously.
   - `test/store.test.ts`: pure renderer state tests covering `snapshot` hydration, live event patching, collision-free skin assignment across 18 agents, `hub` disconnect → reconnect full resync, and exited terminal read-only retention.
   - `test/electronBridge.test.ts`: runs `HubBridge` + `PtyBridge` against real `ptyd` + `hub` child processes — proves login-shell Node 24 resolver, PTY stream + `pty.resync`, `exitCode` & detach `error` forwarding, live `hub` `SIGKILL` + restart resyncing agents & mail while PTY survives, and bridge shutdown leaving `ptyd` and `hub` running.
   - `test/sandboxPerms.test.ts`: verifies `scripts/ensure-sandbox-perms.cjs` `checkStat` logic.
2. **Live Desktop Check (`2560 × 1440` Electron window on the dev workstation):**
   - Zero console errors, zero uncaught page errors, `window.devicePixelRatio === 1`.
   - **Exact-3× pixel check:** Compare a captured Electron screenshot of the floor stage against `office_day_16px.png` upscaled `3×` nearest-neighbor on an empty floor region (confirming zero blur/resampling). Inspect both Day and Night Shift screenshots visually.
   - Interactive xterm verification: typing commands, `Ctrl+W` (word delete in shell, does NOT close window), `Ctrl+R` (reverse search in shell, does NOT reload Electron), `Ctrl+Shift+C/V` bracketed paste, and live `Shift+Enter → LF` check across `claude`, `pi`, `vibe`, and `agy`.
   - Spawn dialog (with `extraArgs`) → live agent at desk → Detach to real `kitty` (ginger cat + sky plate) → Reattach back (clean `SIGWINCH` redraw).
   - Real `hub` `SIGKILL` + restart while Electron stays open → header flips `hub:offline` then `hub:ok`, Kanban and Ask Me stay synchronized, and the live terminal never drops.
