# Fleacircus

Local meta-harness and visual work cockpit for one solo developer running parallel CLI coding agents on a dedicated second monitor. A thin, zero-native-addon Electron shell pairs an animated 18-desk LimeZu office floor (Pixi.js) with a full-height embedded `xterm.js` chat workspace, backed by two standalone Node 24 daemons (`ptyd` and `hub`) supervising unmodified vendor CLIs (`claude`, `agy`, `pi`, `omp`, `vibe`) with live bidirectional `kitty` detach and reattach.

![Fleacircus cockpit](docs/images/cockpit.jpg)

## Features

- **Office floor:** 18 desks arranged in three egalitarian 6-desk pods (`496 × 432` base canvas, exact `3×` pixel scaling when it fits, continuous pixelated fit scaling below `3×`, draggable split with double-click reset). Supports Day / Night Shift, hook-driven live activity bubbles, sticky `!` bubbles when an agent needs operator input, hourglass indicators for background or swarm work, peer-face bubbles when waiting on another agent (`waitingOn`), flying mail envelopes, Café breaks, a ginger cat on detached agent desks, and an enclosed Server Room with three animated LED racks reflecting live hub health.
- **Swarm visualisation:** Antigravity `/swarm` workers are tracked by `SwarmWatcher` with a read-only viewer pane and a contextual `AgentBar` swarm strip that only renders when a coordinator or one of its workers is selected (so parallel swarms stay uncluttered). Toggle `Settings → Full swarm/team visualisation` to show or hide swarm robots and hover/selection fan-out tether lines on the office floor.
- **Chat workspace & `kitty` mobility:** Full-height embedded `xterm.js` terminal (`JetBrainsMono Nerd Font`, `17px`) topped by a compact 9-column `AgentBar` portrait strip (`Alt+1..9`, hover tooltips with model, session title, `cwd`, and status/wait duration, one-click `!` dismiss when at prompt, peer bust badge, sky `k` badge for detached agents, `N swarm` badge, and unread mail count). Any session detaches live into a native `kitty` window and reattaches without restarting the agent.
- **Supported engines:** Unmodified official CLIs wired strictly through official lifecycle hooks:
  - `claude` (`--settings`)
  - `pi` and `omp` (`--extension`)
  - `vibe` (`$VIBE_HOME/hooks.toml`)
  - `agy` (one global `~/.gemini/config/hooks.json` `sh`-guard gated on `FLEACIRCUS_SOCK`, leaving standalone `agy` runs untouched)
- **Peer mail & guarded idle wake:** Egalitarian agent pool with zero `isGod` special cases. Agents coordinate through the 4-verb `fleacircus` CLI (`agent`, `mail`, `inbox`, `status`, plus `help`). Busy agents receive unread mail inline (≤ 4 KB; pointer above 4 KB) via `Stop` hooks. Idle or waiting agents at prompt (embedded or detached in `kitty`) receive a guarded wake without typing into permission prompts or unsubmitted human input (`FLEACIRCUS_IDLE_WAKE=0` disables PTY wakes).
- **Drawers:**
  - **History** (`Alt+0`, top-bar `History` button, or clicking the Server Room): browse and resume archived sessions under their original names.
  - **Mail**: inspect live inter-agent mail.
  - **Settings**: toggle local harness preferences (saved in `localStorage`).

## Architecture & Runtime Paths

Two-process isolation keeps live agent sessions safe across UI and hub restarts:

- `ptyd` (`src/ptyd/`): owns live `node-pty` processes and `detachBridge`. Closing Electron or restarting `hub` keeps live PTYs and detached `kitty` windows running.
- `hub` (`src/hub/`): owns the four-table `node:sqlite` DB (`agents`, `events`, `mail`, `sessions`), hook ingestion, `SwarmWatcher`, and UI IPC.
- Electron shell (`src/electron/`, `src/renderer/`): thin UI client and embedded `xterm.js` host.

Default paths:

- Runtime sockets: `$XDG_RUNTIME_DIR/fleacircus/{ptyd,hub,hooks}.sock`
- SQLite DB: `~/.local/state/fleacircus/fleacircus.db`
- Optional config: `~/.config/fleacircus/config.json` (reloaded on every `agent.spawn`)

Example `~/.config/fleacircus/config.json`:

```json
{
  "defaultArgs": {
    "claude": ["--dangerously-skip-permissions"],
    "agy": ["--dangerously-skip-permissions"],
    "vibe": ["--smart-approve"]
  }
}
```

Pass `--no-defaults` before `--` on `fleacircus agent spawn` for a vanilla, prompted session.

## Setup & Launch

### Prerequisites

- Linux desktop (GNOME on Wayland; tuned for a dedicated `2560 × 1440` second monitor, scales smoothly to smaller viewports)
- Node.js `>= 24` (`node:sqlite`, via `nvm` or system package) plus a C/C++ build toolchain (`build-essential` / `gcc` + `make`) for `node-pty`
- Python 3 + Pillow (`sudo apt install python3-pil` or `pip install pillow`) for generating LimeZu sprite sheets, floor maps, and the app icon
- Local paid LimeZu asset library at `/opt/LimeZu` (or set `LIMEZU_DIR=/path/to/LimeZu`)
- `kitty` with `allow_remote_control socket-only` in `~/.config/kitty/kitty.conf` (for live detach/reattach)
- At least one supported CLI on `PATH` (`claude`, `agy`, `pi`, `omp`, `vibe`)

### Quick setup from a fresh clone

```bash
npm run setup        # or: ./scripts/setup.sh
```

The setup script is idempotent and runs these steps in order:

1. Preflight checks for Node 24, Python 3 + Pillow, and `$LIMEZU_DIR` (default `/opt/LimeZu`).
2. `npm install` (with `FLEACIRCUS_SKIP_SANDBOX_CHECK=1` so the remaining steps finish before the `sudo` sandbox check).
3. `npm run build:assets` and `npm run build:icon` (generates gitignored `assets/generated/` sprites, `floor_manifest.json`, and `icon.png`).
4. `npm run build` (compiles TypeScript, preload, and the Vite renderer).
5. `npm run setup:agy` and `npm run setup:kitty` (installs the `sh`-guarded `agy` hook and scoped `Shift+Enter` mapping).
6. `npm run setup:desktop` (Linux only; installs the GNOME `.desktop` entry and hicolor icons).
7. Verifies Electron's `chrome-sandbox` SUID permissions (`root:root 4755`) and warns if `kitty.conf` lacks `allow_remote_control` or `bin/` is not yet on your shell `PATH`.

Flags:

- `--check` — read-only verification of prerequisites, generated assets, build, host hooks, and sandbox permissions (`./scripts/setup.sh --check`).
- `--skip-install` — skip `npm install` (keeps existing `node_modules/` and `chrome-sandbox` permissions).
- `--no-desktop` — skip installing the GNOME `.desktop` launcher and icons.

> **Linux SUID sandbox:** `npm install` / `npm ci` recreates `node_modules/` and strips `root:root 4755` from `node_modules/electron/dist/chrome-sandbox`. `scripts/ensure-sandbox-perms.cjs` detects this and prints the exact two commands to run:
>
> ```bash
> sudo chown root:root node_modules/electron/dist/chrome-sandbox
> sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
> ```

### Manual step-by-step install / individual rebuilds

Use these when setting up manually or refreshing one part after pulling changes:

1. **Install dependencies & fix Electron SUID sandbox:**
   ```bash
   npm install
   node scripts/ensure-sandbox-perms.cjs   # prints the two sudo commands if needed
   ```
2. **Rebuild gitignored LimeZu assets & icon:**
   Because of the paid LimeZu license, `assets/generated/` is gitignored — a fresh clone has no floor map, sprites, manifest, or app icon until generated. Re-run after editing `scripts/build-assets.py` or `scripts/swarm_robots.py` (set `LIMEZU_DIR` if your packs live elsewhere):
   ```bash
   npm run build:assets
   npm run build:icon
   ```
3. **Build TypeScript, preload, and Vite renderer:**
   ```bash
   npm run build
   ```
4. **Install host integrations:**
   ```bash
   npm run setup:agy       # ~/.gemini/config/hooks.json sh-guard for agy
   npm run setup:kitty     # scoped var:fleacircus Shift+Enter fallback in kitty.conf (reload with Ctrl+Shift+F5)
   npm run setup:desktop   # optional GNOME .desktop entry and hicolor icons
   ```
5. **Optional shell `PATH` & config:**
   Add `<repo>/bin` to your shell `PATH` if you want to invoke `fleacircus` manually (agents spawned by Fleacircus always get it on `PATH` automatically), and optionally create `~/.config/fleacircus/config.json` for per-engine `defaultArgs`.

`npm run cockpit` (`scripts/launch-fleacircus.sh`) also auto-builds missing `assets/generated/` or `dist/` files on launch and supports `scripts/launch-fleacircus.sh --check`.

### Daily usage

```bash
npm run cockpit              # launch ptyd, hub, and Electron
npm run cockpit:restart      # restart hub + Electron (keeps live ptyd and agent PTYs)
npm run cockpit:restart:all  # bounce ptyd + hub + Electron and auto-resume non-exited agents
```

### Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+1..9` | Switch to agent 1–9 in Chat |
| `Alt+0` | Toggle Session History drawer |
| `Esc` | Close active drawer or modal |
| Double-click split resizer | Reset floor width to exact `3×` |

## CLI Reference

```text
fleacircus agent spawn [name] [--engine claude|agy|pi|omp|vibe] [--model <name>] [--cwd <dir>] [--seat <n>] [--skin <0..17>] [--id <id>] [--prompt <text>|--prompt-file <path>] [--no-defaults] [-- <extraArgs...>]
fleacircus agent resume <name|session-prefix> [--seat <n>]
fleacircus agent list [--all]
fleacircus agent detach <id>
fleacircus agent reattach <id>
fleacircus agent kill <id>
fleacircus mail --to <id[,id...]> [--cc <id[,id...]>] [--from <id>] [--re <mailId>] [--wait] [--timeout <sec>] [--kind mail|fyi] [--file <path> | <message>]
fleacircus inbox [--peek] [--agent <id>] [--json]
fleacircus status [--json]
fleacircus help [topic]
```

## Development

Run the full verification gate before committing:

```bash
npm run format && npm run typecheck && npm run lint && npm test && npm run build
```

Other scripts:

- `npm run build:icon` — regenerate the app icon.
- `npm run smoke:live` — run the live smoke script against the runtime.

## Documentation & Licensing

- [PRODUCT.md](PRODUCT.md) — product principles, spatial split, and out-of-scope rules
- [AGENTS.md](AGENTS.md) — architecture invariants and contributor gotchas
- [docs/goals/v1-cockpit.md](docs/goals/v1-cockpit.md) — v1 milestones and settled decisions
- [docs/specs/](docs/specs/) — component specs (`c1`–`c5`)

Source artwork comes from the commercially licensed LimeZu packs stored locally at `$LIMEZU_DIR` (default `/opt/LimeZu`) and may not be redistributed; generated sprites under `assets/generated/` remain gitignored.
