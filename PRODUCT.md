# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

TypeScript + React + Pixi.js + xterm.js inside a thin zero-native-addon Electron shell, backed by two tiny standalone Node 24 processes: a rarely-restarted **PTY Holder** (`fleacircus-ptyd`: `node-pty` + `detachBridge`) and a restartable **Hub** (`fleacircus-hub`: `node:sqlite`, hook Unix socket, state machine, UI IPC). Target runtime: Linux desktop (GNOME on Wayland) with `kitty` remote control enabled.

## Users

A single solo operator (software developer) managing up to 16 parallel CLI coding agents across customer installations and personal repositories during an active workday.

## Product Purpose

`fleacircus` is a local meta-harness and visual work cockpit for one present operator. It reduces the cognitive cost of supervising many parallel CLI agents by packing live operational state onto a dedicated second monitor: an animated 2D office floor showing who is working, waiting for human input (`!`), idling in the café, or sending mail, paired with a full-height embedded terminal pane for quick interactions. Any pane can detach live into a native `kitty` window and reattach back without restarting the agent or interrupting floor visibility.

## Positioning

Unlike autonomous 24/7 multi-agent swarms (OpenClaw/Hermes-style orchestrators) or plain text terminal multiplexers, `fleacircus` is a playful, glanceable visual cockpit built around unmodified vendor CLIs (`claude`, `agy`, `pi`, `omp`, `vibe`) wired strictly through official lifecycle hooks and a live PTY detach/reattach bridge to `kitty`.

## Operating Context

- **Display:** Runs continuously on a dedicated second monitor (`2560 × 1440`, right of the `3440 × 1440` primary monitor holding `kitty`, editor, and browser). The operator glances sideways to read floor state in under a second without parsing logs.
- **Spatial split:** Left ~58.8% is the full-height crafted 18-desk LimeZu office floor (`31×27` 16px tiles, exact `3×` = `1488 × 1296` whenever it fits and smooth pixelated fit scaling on smaller windows, Day / Night Shift toggle, hook-driven live activity bubbles above active agents, sticky `!` bubbles when waiting on the operator, and peer-face bubbles when waiting on another agent); right ~41.2% is a tabless full-height **Chat** workspace (embedded xterm.js terminal matching kitty's `JetBrainsMono Nerd Font` `17px`, first-class working surface usable without detaching) topped by a compact **Agent Portrait Bar** (`Alt+1..9` quick-switch strip + hover details tooltip, unmasked status dot + coral `!` badge with one-click dismiss + peer bust badge + separate sky `k` badge for detached `kitty` agents) in warm ink chrome (`#1A1320` / `#3D2E4A` / `#FFF8E7`).
- **Every zone has a job:** 18 clean desks across 3 symmetric egalitarian 6-desk pods (Pod A `0..5`, Pod B `6..11`, Pod C `12..17`; zero boss suite or private VIP offices), enclosed mid-right **Server Room** behind a glass security door holding the server racks (including the live blinking hub-health rack) and ops console — clickable to open Session History (`Alt+0` or top-bar `History` button) and resume past sessions under their original names, North Glass Entrance Door centered on the spine for spawn/exit, L-shaped Café (~12 seats where idle and attached waiting agents take breaks while waiting agents keep `!`), and Ginger Kitty cat on detached agent desks (+ sky `k` badge).
- **Sessions:** Harness-launched sessions only. Global CLI configs stay untouched for `claude`, `pi`, `omp`, and `vibe`; `agy` uses one tiny global `~/.gemini/config/hooks.json` no-op shim gated on `FLEACIRCUS_SOCK` so standalone `agy` runs stay untouched. Agents and detached `kitty` windows survive Hub and UI restarts because PTYs live in the separate, rarely-restarted PTY Holder.
- **Engines & TOS boundary:** Runs unmodified official binaries (`claude`, `agy`, `pi`, `omp`, `vibe`) via official lifecycle hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, etc.) — no ACP wrapper for interactive panes, no third-party OAuth proxying.
- **Coordination:** Egalitarian agent pool with zero `isGod` special cases in code. The operator talks to whichever agent they select, and any agent can use the same 4-verb CLI (`agent`, `mail`, `inbox`, `status`) to spawn/despawn helpers, exchange mail, and query floor state on the operator's instruction. Task tracking lives in external tools (Redmine, goals docs) rather than an in-cockpit board.

## Capabilities and Constraints

- **Must-have v1 core:**
  - Animated 2D office floor driven strictly by hook/daemon facts (working, sticky `!` waiting for operator, café breaks, flying mail, detached ginger cat, live server-room hub health).
  - Quick embedded interactive terminal pane per agent, with live detach to `kitty` and live reattach back.
  - Small daemon-backed SQLite store (`agents`, `events`, `mail`, `sessions`) and one real-file CLI (4 verbs: `agent`, `mail`, `inbox`, `status`).
- **Explicitly out of scope:** In-cockpit Kanban / task boards (task tracking stays in Redmine or goals docs), bespoke Ask Me forms/queues, helper autoschedulers, per-engine skill-scoping matrices, credential/integration brokers, legacy mail staging/folding, multi-window floors, and special-case god-agent code paths.
- **Licensing constraint:** Source artwork uses commercially licensed paid LimeZu sprite/tileset packs stored locally (`/opt/LimeZu`) that prohibit public redistribution (`assets/generated/` stays gitignored).
- **Undecided:** Exact v1 secondary telemetry (e.g., whether live context % or cost burn appears on the screen in v1 or waits until real daily use).

## Brand Commitments

- **Name:** `fleacircus` — intentionally playful, unpretentious, and candid about herding parallel coding agents.
- **Art foundation:** Uses the operator's full paid LimeZu pixel-art library (`$LIMEZU_DIR`, default `/opt/LimeZu`: `Modern_Office_Revamped_v1.2`, `moderninteriors-win`, `modernexteriors-win`, `Character Generator 2.0`, animated objects, and `UI_thinking_emotes_animation` sheets).

## Evidence on Hand

- Paid LimeZu asset library on disk at `$LIMEZU_DIR` (default `/opt/LimeZu`) (95,783 PNGs across 16×16, 32×32, 48×48 tilesets, animated character states including walk/sit/phone/reading, animated objects, and UI emote sheets).
- Generic Pixi.js/Tiled/pathfinding/camera engine and Electron-free PTY detach bridge (`src/ptyd/detachBridge.ts` + `resources/detach-client.cjs`).
- Verified live binaries on this machine: `claude`, `pi`, `vibe`, `agy`, `kitty` (with `allow_remote_control socket-only`), Node 24.15 (`node:sqlite`).

## Product Principles

1. **Glance before text:** The dedicated second screen should communicate who is working, idling, stuck, or asking for human input visually in under a second.
2. **Cockpit, not autonomous OS:** Optimize for one present operator directing capable frontier CLIs, never for unattended 24/7 autonomy or complex governance machinery.
3. **Seamless kitty mobility:** Quick interactions happen inline; deep work detaches live into `kitty` and reattaches cleanly without killing the session.
4. **Thin harness, real CLIs:** State lives in four SQLite tables and one 4-verb CLI; unmodified official CLIs and hooks do the rest.
5. **Earn every feature in live use:** Nothing enters the codebase until a real workday feels its absence.
