# Spec: C3 — Floor Pathfinding and State-Bound Animations

**Chapter:** C3 in [v1-cockpit.md](../goals/v1-cockpit.md)
**Rule:** Every movement and animation on the floor is driven strictly by real `hub` / `ptyd` events — zero fake buttons, zero `isGod` branches, zero text bubbles on flying mail.

---

## 1. Hub Additions (Backward-Compatible v1)

1. **`mail.read` hub broadcast (`src/hub/server.ts`):** Emit `mail.read` (`{ agentId, count }`) when `mail.inbox` drains unread rows so the UI unread counters stay synchronized immediately without polling.
2. **Reconnect reconciliation (`src/hub/ptydClient.ts`, `src/hub/db.ts`):** When `hub` reconciles live PTYs after a restart, existing `waiting` rows stay untouched (preserving `!` across hub restarts), and a `working` PTY silent for > 90 s falls back to `waiting` (`atPrompt = false`).

---

## 2. NavGrid & Walk Animation Assets (`scripts/build-assets.py`)

- **Walkable NavGrid (`floor_manifest.json` → `navGrid: string[]`):** 27 rows × 31 columns (`16 px` tiles = `496 × 432` native) marking `.` walkable floor/corridor/doorway tiles and `#` walls/blocked exteriors. The open West Hall connects seamlessly to the central spine and Café (both the East Café archway and the wide south West Café passage); the NE Quiet Room opens onto the spine at `ty=3..5`; the mid-right **Server Room** is enclosed behind its west wall and closed glass security door (`tx=17, ty=13..15` blocked).
- **18 Character Walk Strips:** Copy/emit `chars/char_XX_walk.png` (`384 × 32` = 4 directions × 6 frames: right `0..5`, up `6..11`, left `12..17`, down `18..23`, handling `Rob_run16x16.png`).
- **Animated Props for C3/C4:**
  - `anim_door_glass.png` (already built): plays open → close when an agent spawns in or exits out the North Glass Entrance Door.
  - `anim_coffee.png` (horizontal strip from `animated_coffee.gif`): stays on frame 0 in C3 and plays steam animation in C4 only while an idle agent uses the espresso bar.
  - `prop_fridge_open.png` (cropped `24 × 42` from `12_Kitchen_16x16.png` at native `470, 266`): shown in C4 only while an idle agent peeks into the fridge.

---

## 3. Pure A\* Pathfinder & Floor Simulation Engine

### `src/renderer/src/scene/pathfinding.ts` (Pure TS, Unit-Tested)
- `findPath(navGrid, startPx, endPx, tileSize = 16): Array<{ x: number; y: number }>`
  - Converts pixel coordinates to `(tx, ty)`, snapping start/goal to the nearest walkable `.` tile via BFS if seated slightly inside a desk/chair footprint.
  - Runs 4-neighbor A\* with Manhattan heuristic + mild turn penalty (`0.15`) so agents walk cleanly along corridors instead of stair-stepping.
  - Simplifies collinear interior waypoints and appends exact `(endPx.x, endPx.y)`.

### `src/renderer/src/scene/floorSim.ts` (Pure TS, Unit-Tested)
Drives all C3 state-bound animations deterministically from `(state, dtMs)`:
1. **Spawn Walk-In:** When a new live agent arrives after the initial snapshot, places them at the North Glass Entrance Door (`spawnX, spawnY`), triggers `doorTimerMs = 900` (glass door swings open & closes), and paths them via A\* to their assigned `seat` (`0..17`).
2. **Exit Walk-Out:** When `agent.exited` arrives for an agent currently on the floor, creates a departing actor that walks via A\* from their current position to the North Glass Entrance Door, opens the door briefly, and disappears cleanly upon arrival.
3. **Sticky `waiting` (`!`) Emote:**
   - `state === 'waiting'`: displays the Style A cream+coral `!` emote bubble (`emote_waiting.png`) continuously — at desk, while walking, and during café visits (suppressing `Zzz`).
   - Detached `waiting` agents stay at their desk with the ginger cat + `!` + sky `k` badge.
   - Attached `waiting` agents follow normal café cool-off and hot-desk back to the closest free desk when work resumes.
4. **Ginger Kitty Cat Parabolic Hop:** Each detached agent gets a ginger Kitty cat on their desk edge (`catX, catY`). On detach/reattach transitions, the cat hops along a 650 ms eased parabolic arc from the café nap rug to the desk edge (or back to the café nap rug when the last detached agent reattaches).
5. **Minimalistic Pixel Flying Envelopes (`mail.sent`, `messageEnvelope.ts` + `envelopeMotion.ts`):**
   - Crisp `12 × 8` native pixel envelope (`36 × 24` screen px at `3×`) in its own Pixi `Container` with inset dark `#1A1320` ink outline and centered V-flap (zero text bubbles, trailing dots, or ground clutter), tinted with high-contrast warm-ink tokens (`mail` = `#FFF8E7` cream, `fyi` = `#5CA97A` mint), capped at 16 simultaneous envelopes and ignoring self-mail.
   - Flies from sender's current floor position (`16 px` above feet, or the right-edge midpoint human anchor for `'human'`) to recipient's live floor position along a lofted quadratic ease-in-out arc (`26 px` lift, `115 px/s` clamped to `800–2000 ms`, `140 ms` fade-in, `220 ms` fade-out) with a gentle `±7°` paper flutter (`Math.sin(t * 6) * 0.12`), ending in a crisp `2 px` lemon (`#DCAB3C`) expanding arrival ring (`340 ms`). Pixi temporarily uncaps `maxFPS` (`0` = native vsync) only while envelopes are in flight (back to `15` when idle), and `prefers-reduced-motion` drops arc lift and wobble while keeping travel and the arrival ring legible.
   - Café-return walks are held while an in-flight envelope addressed to that agent is still travelling so the recipient catches the envelope before walking back to their desk.
6. **Live Hook-Driven Activity Speech Bubbles (`OfficeFloor.tsx` + `bubbles.css`):**
   - Crisp DOM-overlay speech bubbles above active `working` agents driven strictly by real hook events (`thinking…`, concise tool+target labels on `claude`/`pi`/`omp`/`vibe`, `working…` on `agy`), with bottom-to-top overlap avoidance. On `turn_end`, the speech bubble clears and the persistent `!` emote takes over.
7. **Server Room Hub Health:** Enclosed mid-right Server Room behind a vertical glass security door (Option 1) with raised floor, 6 server racks, dual-monitor ops console, and AC vent; all three LED server racks (`(292, 188)`, `(432, 188)`, `(468, 188)`) play distinct desynced animated LED strips (`5`, `7`, and `3` frames with varied cadences) iff `hubConnected && health.ptydConnected` and freeze dimmed on frame 0 when offline.

---

## 4. C3 Verification Gate

- `test/pathfinding.test.ts`: verifies A\* paths exist with zero wall crossings from Entrance Door → all 18 desks and all Café stations (and that the enclosed Server Room stays blocked).
- `test/floorSim.test.ts`: deterministic unit tests for spawn walk-in + door open, sticky `!` waiting + café visits (suppressing `Zzz`), detached `waiting` desk stay, exit walk-out, Kitty cat hop arc, and minimal flying envelope lifecycle + café-return catch hold.
- Live sandboxed Electron desktop verification confirming zero console errors, smooth 15 fps walking sprites, and flying envelopes on real CLI `fleacircus mail`.
