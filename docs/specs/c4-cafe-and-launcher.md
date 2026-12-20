# Spec: C4 — Autonomous Idle Café Behavior and `DP-5` Desktop Launch Polish

**Chapter:** C4 in [v1-cockpit.md](../goals/v1-cockpit.md)
**Rule:** Idle café behavior runs strictly from real `state === 'idle'` duration — zero manual café trigger buttons. One command launches `ptyd`, `hub`, and Electron cleanly at exact `3×` on `DP-5`.

---

## 1. Autonomous Idle Café Behavior (`src/renderer/src/scene/floorSim.ts`)

Driven solely by real `idle` or `waiting` elapsed time on non-detached agents (`(state === 'idle' || state === 'waiting') && !detached`):

| Phase | Elapsed Idle Time (Defaults, Configurable for Tests) | Behavior |
|---|---|---|
| **Cool-off** | `0 .. 20 s` | Agent stays at their desk briefly so short pauses between prompts never trigger jittery sprints. |
| **Café Errand** | `>= 20 s` | Agent picks an unoccupied Café station and walks via A\* into the L-shaped Café: **Espresso Bar** (activates `anim_coffee.png` steam while standing there 12–18 s, then moves to a seat), **Fridge** (shows `prop_fridge_open.png` while peeking 6–10 s, then closes and moves to a seat), **Dining/Bistro tables** (6 seats, `sit_r`/`sit_l`), or **East/West Break Sofas** (4 seats, `read` pose). `waiting` agents keep their `!` emote throughout the visit. |
| **Deep Idle (`Zzz`)** | `>= 15 min` (`900_000 ms`) | Seated café `idle` agent displays the crisp pixel `Zzz` emote bubble (`emote_zzz.png`). Suppressed whenever `state === 'waiting'` (`!` takes precedence), never shown on an active working desk or before 15 minutes idle. |
| **Return to Work** | On `working` / `detached` | Releases any café station (closing fridge / stopping espresso steam if nobody else is brewing), hot-desks to the closest free desk, and walks briskly via A\* back to desk (holding briefly if a flying mail envelope addressed to the agent is still mid-air so they catch it first). |

---

## 2. `DP-5` Monitor Targeting, Guaranteed Exact-`3×` Chrome & One-Command Launcher

- **Guaranteed exact-`3×` fit on decorated `2560 × 1440` `DP-5`:**
  - Tighten app topbar to `40 px` and floor ticker to `30 px` (`70 px` chrome + `1296 px` exact-3× floor = `1366 px`), leaving `74 px` on a `1440 px` display for GNOME's top bar (~27 px) + window titlebar (~37 px) — exact `3×` fits even in a normal decorated maximized window!
- **Smart `DP-5` display selection (`src/electron/main.ts`):**
  - When `FLEACIRCUS_WIDTH`/`FLEACIRCUS_HEIGHT` are not explicitly forced (e.g. normal desktop launch), inspects `screen.getAllDisplays()` and prefers the non-primary `2560 × 1440` display (`DP-5` at `+3440+0`), opening positioned to `workArea` (`x, y, width, height`, maximized; optional `FLEACIRCUS_FULLSCREEN=1`).
- **One-command launcher (`scripts/launch-fleacircus.sh` + `npm run cockpit`):**
  - Ensures `assets/generated/floor_manifest.json` and `dist/` exist (builds if absent).
  - Verifies `chrome-sandbox` SUID perms via `scripts/ensure-sandbox-perms.cjs`.
  - Resolves Node 24.x on PATH, ensures `ptyd` and `hub` are running cleanly (detached, surviving UI exit), and launches Electron targeted at `DP-5`.

---

## 3. C4 Verification Gate

- `test/floorSim.test.ts`: deterministic tests for idle cool-off → autonomous espresso steam activation → fridge open/close → sofa reading → 15-minute `Zzz` threshold → immediate return-to-desk cleanup when `working` arrives.
- `test/displaySelect.test.ts`: unit test for `pickTargetDisplay(displays)` preferring non-primary `2560 × 1440` (`DP-5`) over primary `3440 × 1440` (`DP-4`), with safe single-monitor fallback.
- Live sandboxed Electron check verifying C3 + C4 animations (`0` console errors, exact `3×`, walking + flying mail + café props) and `scripts/launch-fleacircus.sh --check` dry check.
