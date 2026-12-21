import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeEnvelopeFrame,
  computeHubPacketFrame,
  easeInOutQuad,
  easeOutQuad,
} from '../src/renderer/src/scene/envelopeMotion.js';
import {
  FloorSimulation,
  HUB_PACKET_COLOR,
  resolveActorSkinIndex,
} from '../src/renderer/src/scene/floorSim.js';
import type { FloorManifest } from '../src/shared/ipc.js';
import type { AgentRecord } from '../src/shared/types.js';

function makeMiniManifest(): FloorManifest {
  return {
    tileSize: 16,
    widthTiles: 10,
    heightTiles: 8,
    nativeWidth: 160,
    nativeHeight: 128,
    navGrid: [
      '##########',
      '#........#',
      '#........#',
      '#........#',
      '#........#',
      '#........#',
      '#........#',
      '##########',
    ],
    maps: { day: 'd.png', night: 'n.png' },
    props: {
      coffeeStatic: { src: 'c.png', x: 100, y: 80, w: 16, h: 32 },
      coffeeAnim: {
        src: 'ca.png',
        x: 100,
        y: 80,
        frameW: 16,
        frameH: 32,
        frames: 4,
        durationMs: 120,
      },
      fridgeOpen: { src: 'f.png', x: 130, y: 80, w: 24, h: 42 },
      serverRack: {
        src: 's.png',
        x: 140,
        y: 20,
        frameW: 16,
        frameH: 48,
        frames: 4,
        durationMs: 120,
      },
      kittyCat: {
        src: 'k.png',
        frameW: 26,
        frameH: 16,
        frames: 4,
        durationMs: 140,
        napX: 120,
        napY: 104,
      },
      entranceDoor: {
        src: 'dr.png',
        x: 64,
        y: 0,
        frameW: 32,
        frameH: 30,
        frames: 4,
        durationMs: 120,
        spawnX: 80,
        spawnY: 24,
      },
    },
    emotes: { waiting: 'waiting.png', zzz: 'zzz.png' },
    desks: Array.from({ length: 5 }, (_, i) => ({
      seat: i,
      wing: 'Bullpen',
      label: `Desk ${i}`,
      x: 24 + i * 24,
      y: 40,
      pose: 'back' as const,
      plateTop: 33,
      plateLeft: 0,
      catX: 30 + i * 24,
      catY: 32,
      lightX: 24 + i * 24,
      lightY: 36,
    })),
    cafeSpots: [
      { id: 'espresso', kind: 'coffee', x: 104, y: 104, pose: 'back' },
      { id: 'fridge', kind: 'fridge', x: 136, y: 104, pose: 'back' },
      { id: 'sofa-1', kind: 'sofa', x: 40, y: 104, pose: 'read' },
      { id: 'table-1', kind: 'table', x: 72, y: 104, pose: 'sit_r' },
    ],
    characters: [],
  };
}

function makeAgent(overrides: Partial<AgentRecord>): AgentRecord {
  return {
    id: 'dwight',
    name: 'Dwight',
    engine: 'claude',
    cwd: '/tmp',
    seat: 0,
    state: 'working',
    atPrompt: false,
    detached: false,
    pid: 100,
    createdAt: 1,
    updatedAt: 1,
    stateChangedAt: 1,
    waitingOn: [],
    ...overrides,
  };
}

function advance(sim: FloorSimulation, totalMs: number, startNow: number, stepMs = 100): number {
  let now = startNow;
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    now += stepMs;
    sim.step(stepMs, now);
  }
  return now;
}

describe('FloorSimulation (C3 pathfinding & animations + C4 autonomous idle café)', () => {
  it('walks newly spawned agents from Entrance Door to desk, shows sticky ! on waiting (including in café without Zzz), and walks out on exit', () => {
    const manifest = makeMiniManifest();
    const sim = new FloorSimulation(manifest, {
      walkSpeedPxPerSec: 120,
      idleCooloffMs: 500,
      espressoDurationMs: 400,
      fridgeDurationMs: 400,
      deepIdleZzzMs: 1200,
    });

    // Initial hydration snaps cleanly without opening the entrance door
    let now = 1000;
    const dwight = makeAgent({ id: 'dwight', seat: 0 });
    sim.syncAgents([dwight], now);
    assert.equal(sim.doorTimerMs, 0);
    assert.equal(sim.actors.get('dwight')?.x, 24);
    assert.equal(sim.actors.get('dwight')?.walking, false);

    // Spawning Angela after hydration enters via North Glass Entrance Door and walks to seat 1
    const angela = makeAgent({ id: 'angela', name: 'Angela', seat: 1 });
    sim.syncAgents([dwight, angela], now);
    assert.ok(sim.doorTimerMs > 0, 'entrance door should open on spawn');
    assert.equal(sim.actors.get('angela')?.x, 80);
    assert.equal(sim.actors.get('angela')?.walking, true);
    now = advance(sim, 1500, now);
    assert.equal(sim.actors.get('angela')?.walking, false);
    assert.equal(sim.actors.get('angela')?.x, 48);
    assert.equal(sim.actors.get('angela')?.y, 40);

    // Waiting agents stay at their desk initially with `!`; attached waiting agents wander to café and KEEP `!` (no Zzz)
    const angelaWaiting = makeAgent({
      id: 'angela',
      name: 'Angela',
      seat: 1,
      state: 'waiting',
      atPrompt: true,
    });
    const dwightDetachedWaiting = makeAgent({
      id: 'dwight',
      seat: 0,
      state: 'waiting',
      atPrompt: true,
      detached: true,
    });
    sim.syncAgents([dwightDetachedWaiting, angelaWaiting], now);
    assert.equal(sim.actors.get('angela')?.showWaiting, true);
    assert.equal(sim.actors.get('dwight')?.showWaiting, true);
    assert.equal(sim.actors.get('angela')?.walking, false);

    // After cool-off + café stay + deep-idle threshold: Angela is in the café keeping `!` and suppressing Zzz,
    // while detached Dwight stays at his desk with `!`.
    now = advance(sim, 3000, now);
    assert.ok(sim.actors.get('angela')?.cafeStationId, 'attached waiting agent visits café');
    assert.equal(sim.actors.get('angela')?.showWaiting, true);
    assert.equal(sim.actors.get('angela')?.showZzz, false);
    assert.equal(sim.actors.get('dwight')?.cafeStationId, null);
    assert.equal(sim.actors.get('dwight')?.x, 24);
    assert.equal(sim.actors.get('dwight')?.showWaiting, true);

    // Exiting Angela walks her to Entrance Door, opens door briefly, then removes actor
    sim.syncAgents([dwight], now);
    assert.equal(sim.actors.get('angela')?.departing, true);
    let sawExitDoorOpen = false;
    for (let i = 0; i < 20; i++) {
      now += 100;
      sim.step(100, now);
      if (sim.doorTimerMs > 0) sawExitDoorOpen = true;
    }
    assert.equal(sim.actors.has('angela'), false);
    assert.equal(sawExitDoorOpen, true, 'entrance door opens when departing agent exits');
    assert.equal(sim.doorTimerMs, 0, 'entrance door closes cleanly after exit');

    // Failed spawn: agent spawned at Entrance Door and immediately exits before moving a single pixel
    // MUST be removed cleanly on the next tick (zero ghost actor stuck at door!)
    const doomed = makeAgent({ id: 'doomed', name: 'Doomed', seat: 2 });
    sim.syncAgents([dwight, doomed], now);
    assert.equal(sim.actors.get('doomed')?.x, 80);
    sim.syncAgents([dwight], now);
    now += 100;
    sim.step(100, now);
    assert.equal(
      sim.actors.has('doomed'),
      false,
      'failed spawn at entrance door must not leave a ghost',
    );
  });

  it('hops ginger Kitty cat onto detached desk and flies minimal pixel envelopes', () => {
    const manifest = makeMiniManifest();
    const sim = new FloorSimulation(manifest, {
      catHopMs: 400,
      mailSpeedPxPerSec: 0,
      mailMinFlightMs: 500,
      mailMaxFlightMs: 500,
      mailSparkleMs: 200,
    });
    let now = 1000;
    const dwight = makeAgent({ id: 'dwight', seat: 0 });
    const marge = makeAgent({ id: 'marge', name: 'Marge', seat: 2 });
    sim.syncAgents([dwight, marge], now);
    assert.ok(sim.cats.has('nap'));

    // Detach Marge -> cat hops from café nap rug to Marge's desk edge (78, 32)
    sim.syncAgents([dwight, { ...marge, detached: true }], now);
    assert.ok(sim.cats.has('marge'));
    const midHop = sim.cats.get('marge');
    assert.ok(midHop);
    now += 200;
    sim.step(200, now);
    // Mid-hop parabolic lift raises y above linear interpolation
    assert.ok(midHop.y < (midHop.startY + midHop.targetY) / 2);
    now = advance(sim, 300, now);
    assert.equal(Math.round(midHop.x), 78);
    assert.equal(Math.round(midHop.y), 32);

    // Reattach Marge -> cat hops back to nap rug
    sim.syncAgents([dwight, marge], now);
    assert.ok(sim.cats.has('nap'));
    now = advance(sim, 500, now);
    assert.equal(Math.round(sim.cats.get('nap')?.x ?? 0), 120);

    // Minimal pixel flying envelope
    sim.onMailSent({ fromId: 'dwight', toId: 'marge', kind: 'mail' });
    assert.equal(sim.envelopes.length, 1);
    assert.equal(sim.envelopes[0]?.color, 0xfff8e7);

    now = advance(sim, 800, now);
    assert.equal(sim.envelopes.length, 0);
  });

  it('autonomously moves idle agents through espresso steam, fridge peek, sofa reading + 15-min Zzz, and returns immediately on work', () => {
    const manifest = makeMiniManifest();
    const sim = new FloorSimulation(manifest, {
      walkSpeedPxPerSec: 200,
      idleCooloffMs: 1000,
      espressoDurationMs: 1500,
      fridgeDurationMs: 1000,
      deepIdleZzzMs: 5000,
    });
    let now = 10_000;
    const oscar = makeAgent({ id: 'oscar', name: 'Oscar', seat: 0, state: 'idle' });
    const kevin = makeAgent({ id: 'kevin', name: 'Kevin', seat: 1, state: 'idle' });
    sim.syncAgents([oscar, kevin], now);

    // During cool-off (< 1000ms), neither agent has left their desk and espresso/fridge stay off
    now = advance(sim, 500, now);
    assert.equal(sim.coffeeBrewing, false);
    assert.equal(sim.fridgeOpen, false);
    assert.equal(sim.actors.get('oscar')?.cafeStationId, null);

    // After cool-off, Oscar walks to Espresso Bar and Kevin walks to Fridge
    now = advance(sim, 1600, now);
    assert.equal(sim.actors.get('oscar')?.cafeStationId, 'espresso');
    assert.equal(sim.actors.get('kevin')?.cafeStationId, 'fridge');
    assert.equal(sim.coffeeBrewing, true, 'espresso steam activates while Oscar brews');
    assert.equal(sim.fridgeOpen, true, 'fridge opens while Kevin peeks');
    assert.equal(sim.actors.get('oscar')?.showZzz, false);

    // After espresso & fridge timers expire, both move to closest free café seats -> props turn off!
    // Kevin finishes fridge (136,104) first -> closest seat is table-1 (72,104); Oscar finishes
    // espresso (104,104) second -> takes remaining sofa-1 (40,104).
    now = advance(sim, 2200, now);
    assert.equal(sim.coffeeBrewing, false);
    assert.equal(sim.fridgeOpen, false);
    assert.equal(sim.actors.get('kevin')?.cafeStationId, 'table-1');
    assert.equal(sim.actors.get('oscar')?.cafeStationId, 'sofa-1');

    // After deepIdleZzzMs (5000ms in test config; 15 min in production), Zzz appears on café seat
    now = advance(sim, 1500, now);
    assert.equal(sim.actors.get('oscar')?.showZzz, true);

    // New work arrives -> Oscar wakes from sofa-1 (40,104); closest free desk is seat 0 (24,40)
    sim.syncAgents([{ ...oscar, state: 'working' }, kevin], now);
    assert.equal(sim.actors.get('oscar')?.cafeStationId, null);
    assert.equal(sim.actors.get('oscar')?.showZzz, false);
    assert.equal(sim.actors.get('oscar')?.walking, true);
    now = advance(sim, 1500, now);
    assert.equal(sim.actors.get('oscar')?.walking, false);
    assert.equal(sim.actors.get('oscar')?.x, 24);
    assert.equal(sim.actors.get('oscar')?.y, 40);
  });

  it('hot-desks waking café agents to the closest free desk without double-booking', () => {
    const manifest = makeMiniManifest();
    const seatRequests: Array<{ agentId: string; seat: number }> = [];
    const sim = new FloorSimulation(
      manifest,
      {
        walkSpeedPxPerSec: 200,
        idleCooloffMs: 500,
        espressoDurationMs: 500,
        fridgeDurationMs: 500,
      },
      {
        onSeatRequested: (agentId, seat) => seatRequests.push({ agentId, seat }),
      },
    );
    let now = 20_000;
    const amelia = makeAgent({ id: 'amelia', name: 'Amelia', seat: 0, state: 'idle' });
    const bob = makeAgent({ id: 'bob', name: 'Bob', seat: 1, state: 'idle' });
    sim.syncAgents([amelia, bob], now);

    // Both enter café: Amelia -> espresso (104,104), Bob -> fridge (136,104)
    now = advance(sim, 1300, now);
    assert.equal(sim.actors.get('amelia')?.cafeStationId, 'espresso');
    assert.equal(sim.actors.get('bob')?.cafeStationId, 'fridge');

    // Both wake up simultaneously while standing on the east side of the café:
    // Amelia (104,104) is closest to desk 3 (96,40); Bob (136,104) is closest to desk 4 (120,40)!
    sim.syncAgents(
      [
        { ...amelia, state: 'working' },
        { ...bob, state: 'working' },
      ],
      now,
    );
    assert.deepEqual(seatRequests, [
      { agentId: 'amelia', seat: 3 },
      { agentId: 'bob', seat: 4 },
    ]);
    assert.equal(sim.actors.get('amelia')?.seat, 3);
    assert.equal(sim.actors.get('bob')?.seat, 4);

    // Stale pre-RPC snapshot (still carrying old seat 0/1) must NOT yank them back!
    now += 100;
    sim.syncAgents(
      [
        { ...amelia, state: 'working', seat: 0 },
        { ...bob, state: 'working', seat: 1 },
      ],
      now,
    );
    assert.equal(sim.actors.get('amelia')?.seat, 3);
    assert.equal(sim.actors.get('bob')?.seat, 4);

    // Confirming snapshot arrives and both land cleanly at their closer desks (96,40) and (120,40)
    sim.syncAgents(
      [
        { ...amelia, state: 'working', seat: 3 },
        { ...bob, state: 'working', seat: 4 },
      ],
      now,
    );
    now = advance(sim, 1000, now);
    assert.equal(sim.actors.get('amelia')?.x, 96);
    assert.equal(sim.actors.get('amelia')?.y, 40);
    assert.equal(sim.actors.get('bob')?.x, 120);
    assert.equal(sim.actors.get('bob')?.y, 40);
  });

  it('anchors human envelopes at the right-edge midpoint and tracks moving recipients through flight and sparkle', () => {
    const manifest = makeMiniManifest();
    // Default config: walkSpeedPxPerSec = 54, mailSpeedPxPerSec = 115 (clamped 800..2000 ms), mailSparkleMs = 340.
    // Mini manifest: nativeWidth = 160, nativeHeight = 128 -> humanAnchor = (154, 64).
    const sim = new FloorSimulation(manifest);
    let now = 5_000;
    const angela = makeAgent({ id: 'angela', name: 'Angela', seat: 0 });
    sim.syncAgents([angela], now);

    // Walk Angela straight right along y = 40 from desk 0 (24, 40) to desk 4 (120, 40)
    sim.syncAgents([{ ...angela, seat: 4 }], now);
    assert.equal(sim.actors.get('angela')?.walking, true);

    // Envelope from human starts at right-edge midpoint (154, 64)
    sim.onMailSent({ fromId: 'human', toId: 'angela', kind: 'mail' });
    const replyEnv = sim.envelopes[0];
    assert.ok(replyEnv);
    assert.equal(replyEnv.toId, 'angela');
    assert.equal(replyEnv.startX, 154);
    assert.equal(replyEnv.startY, 64);
    assert.equal(replyEnv.endX, 24);
    assert.equal(replyEnv.endY, 24);

    // After 750 ms at 54 px/s: Angela moves +40.5 px (24 -> 64.5); envelope endX tracks with zero lag
    now += 750;
    sim.step(750, now);
    assert.equal(sim.actors.get('angela')?.x, 64.5);
    assert.equal(replyEnv.endX, 64.5);
    assert.equal(replyEnv.endY, 24);
    // Distance-scaled flight (hypot(130, 40) / 115 px/s ≈ 1183 ms) is clamped inside 800..2000 ms
    assert.equal(replyEnv.flightMs, 1183);

    // Advance into arrival burst (after flightMs, before flightMs + sparkleMs): still tracked
    const intoSparkleMs = replyEnv.flightMs - 750 + 150;
    now += intoSparkleMs;
    sim.step(intoSparkleMs, now);
    const expectedAngelaX = Math.min(120, 64.5 + (54 * intoSparkleMs) / 1000);
    assert.ok(Math.abs((sim.actors.get('angela')?.x ?? 0) - expectedAngelaX) < 1e-6);
    assert.ok(Math.abs(replyEnv.endX - expectedAngelaX) < 1e-6);
    assert.equal(replyEnv.endY, 24);

    // Departing recipient that walks away before removal preserves its last tracked position
    const bob = makeAgent({ id: 'bob', name: 'Bob', seat: 2 });
    sim.syncAgents([{ ...angela, seat: 4 }, bob], now);
    // Walk Bob away from the entrance door (80, 24) toward seat 2 (96, 40) first
    now += 400;
    sim.step(400, now);
    const bobMid = sim.actors.get('bob');
    assert.ok(bobMid);
    assert.ok(bobMid.y > 24, `expected Bob to walk away from door, got y=${bobMid.y}`);

    sim.onMailSent({ fromId: 'angela', toId: 'bob', kind: 'mail' });
    const bobEnv = sim.envelopes.find((e) => e.toId === 'bob');
    assert.ok(bobEnv);
    const sendY = bobEnv.endY;

    // Remove Bob -> he walks back toward the entrance door (80, 24) and disappears mid-flight
    sim.syncAgents([{ ...angela, seat: 4 }], now);
    now += 500;
    sim.step(500, now);
    const trackedX = bobEnv.endX;
    const trackedY = bobEnv.endY;
    assert.notEqual(trackedY, sendY);

    now += 200;
    sim.step(200, now);
    assert.equal(sim.actors.has('bob'), false);
    // Envelope held Bob's last tracked position after removal and stays pinned on further ticks
    assert.equal(bobEnv.endX, trackedX);
    assert.equal(bobEnv.endY, trackedY);
    now += 100;
    sim.step(100, now);
    assert.equal(bobEnv.endX, trackedX);
    assert.equal(bobEnv.endY, trackedY);

    // Self-mail is ignored and simultaneous in-flight envelopes are capped at 16
    const capSim = new FloorSimulation(manifest);
    capSim.syncAgents([angela], now);
    capSim.onMailSent({ fromId: 'angela', toId: 'angela', kind: 'mail' });
    assert.equal(capSim.envelopes.length, 0);
    for (let i = 0; i < 21; i++) {
      capSim.onMailSent({ fromId: 'human', toId: 'angela', kind: 'mail' });
    }
    assert.equal(capSim.envelopes.length, 16);
  });

  it('computes munder-difflin quadratic arc, paper wobble, lemon burst, and reduced-motion envelope frames', () => {
    assert.equal(easeInOutQuad(0), 0);
    assert.equal(easeInOutQuad(0.5), 0.5);
    assert.equal(easeInOutQuad(1), 1);

    const baseEnv = {
      startX: 0,
      startY: 50,
      endX: 100,
      endY: 50,
      flightMs: 1000,
      sparkleMs: 340,
    };

    // Mid-flight: lifted by full 26px arc (50 - 26 = 24), full alpha, non-zero gentle paper wobble
    const mid = computeEnvelopeFrame({ ...baseEnv, elapsedMs: 500 }, false);
    assert.equal(mid.phase, 'flight');
    assert.equal(mid.x, 50);
    assert.equal(mid.y, 24);
    assert.equal(mid.alpha, 1);
    assert.ok(Math.abs(mid.rotation) > 0 && Math.abs(mid.rotation) <= 0.12);

    // Fade-in near takeoff and fade-out near landing
    const start = computeEnvelopeFrame({ ...baseEnv, elapsedMs: 70 }, false);
    assert.equal(start.alpha, 0.5);
    const nearEnd = computeEnvelopeFrame({ ...baseEnv, elapsedMs: 890 }, false);
    assert.equal(nearEnd.alpha, 0.5);

    // Reduced motion removes arc lift and wobble while keeping horizontal travel + fade
    const midReduced = computeEnvelopeFrame({ ...baseEnv, elapsedMs: 500 }, true);
    assert.equal(midReduced.phase, 'flight');
    assert.equal(midReduced.x, 50);
    assert.equal(midReduced.y, 50);
    assert.equal(midReduced.rotation, 0);

    // Halfway through 340ms arrival burst: ring expands from 2.5 to 11.5 (midpoint = 7.0)
    const burst = computeEnvelopeFrame({ ...baseEnv, elapsedMs: 1170 }, false);
    assert.equal(burst.phase, 'burst');
    assert.equal(burst.x, 100);
    assert.equal(burst.y, 50);
    assert.equal(burst.alpha, 0.5);
    assert.equal(burst.burstRadius, 7);
  });

  it('holds café-return walk until an in-flight mail envelope lands on the recipient', () => {
    const manifest = makeMiniManifest();
    const sim = new FloorSimulation(manifest, {
      walkSpeedPxPerSec: 200,
      idleCooloffMs: 500,
      espressoDurationMs: 5000,
      mailSpeedPxPerSec: 0,
      mailMinFlightMs: 600,
      mailMaxFlightMs: 600,
      mailSparkleMs: 200,
    });
    let now = 5000;
    const amelia = makeAgent({ id: 'amelia', name: 'Amelia', seat: 0, state: 'working' });
    const adam = makeAgent({ id: 'adam', name: 'Adam', seat: 1, state: 'idle' });
    sim.syncAgents([amelia, adam], now);

    // Let Adam walk into the café and settle there
    now = advance(sim, 2500, now);
    const cafePos = { x: sim.actors.get('adam')?.x ?? 0, y: sim.actors.get('adam')?.y ?? 0 };
    assert.ok(sim.actors.get('adam')?.cafeStationId, 'adam should be at a café station');

    // Amelia sends mail to Adam, then 100 ms later Adam flips to working (and gets an activity update)
    sim.onMailSent({ fromId: 'amelia', toId: 'adam', kind: 'mail' });
    now = advance(sim, 100, now);
    sim.syncAgents([amelia, makeAgent({ ...adam, state: 'working', activity: 'thinking…' })], now);
    now = advance(sim, 100, now);
    sim.syncAgents([amelia, makeAgent({ ...adam, state: 'working', activity: 'reading…' })], now);

    // Envelope is still in flight (200 / 600 ms): Adam must hold position in the café!
    assert.equal(sim.actors.get('adam')?.walking, false);
    assert.equal(sim.actors.get('adam')?.x, cafePos.x);
    assert.equal(sim.actors.get('adam')?.y, cafePos.y);

    // Advance past flightMs (400 ms more -> 600 ms total): Adam catches the envelope and starts walking
    // to the closest hot-desk seat (seat 3 in makeMiniManifest)!
    now = advance(sim, 420, now);
    assert.equal(sim.actors.get('adam')?.walking, true);
    now = advance(sim, 2000, now);
    assert.equal(sim.actors.get('adam')?.walking, false);
    assert.equal(sim.actors.get('adam')?.seat, 3);
    assert.equal(sim.actors.get('adam')?.targetKey, 'desk:3');
  });

  it('tracks oldest waitingOnPeerId + extraCount and suppresses deep-idle Zzz while waiting on a peer in the café', () => {
    const manifest = makeMiniManifest();
    const sim = new FloorSimulation(manifest, {
      walkSpeedPxPerSec: 200,
      idleCooloffMs: 500,
      espressoDurationMs: 400,
      fridgeDurationMs: 400,
      deepIdleZzzMs: 3000,
    });
    let now = 10_000;
    const amelia = makeAgent({
      id: 'amelia',
      name: 'Amelia',
      seat: 0,
      state: 'idle',
      waitingOn: ['adam', 'bruce'],
    });
    const adam = makeAgent({ id: 'adam', name: 'Adam', seat: 1, state: 'working' });
    const bruce = makeAgent({ id: 'bruce', name: 'Bruce', seat: 2, state: 'working' });
    sim.syncAgents([amelia, adam, bruce], now);

    // Advance past deepIdleZzzMs so Amelia is seated in the café
    now = advance(sim, 5000, now);
    const actor = sim.actors.get('amelia');
    assert.ok(actor?.cafeStationId, 'waiting-on-peer idle agent still visits the café');
    assert.equal(actor?.waitingOnPeerId, 'adam');
    assert.equal(actor?.waitingOnExtraCount, 1);
    assert.equal(actor?.showZzz, false, 'Zzz must be suppressed while showing a peer face bubble');

    // Once peers finish (waitingOn becomes empty), Zzz can appear after deep idle threshold
    sim.syncAgents([makeAgent({ ...amelia, waitingOn: [] }), adam, bruce], now);
    now = advance(sim, 500, now);
    assert.equal(sim.actors.get('amelia')?.waitingOnPeerId, null);
    assert.equal(sim.actors.get('amelia')?.waitingOnExtraCount, 0);
    assert.equal(sim.actors.get('amelia')?.showZzz, true);
  });

  it('keeps backgroundActive hourglass visible in the café and suppresses deep-idle Zzz', () => {
    const manifest = makeMiniManifest();
    const sim = new FloorSimulation(manifest, {
      walkSpeedPxPerSec: 200,
      idleCooloffMs: 500,
      espressoDurationMs: 400,
      fridgeDurationMs: 400,
      deepIdleZzzMs: 3000,
    });
    let now = 10_000;
    const alex = makeAgent({
      id: 'alex',
      name: 'Alex',
      seat: 0,
      state: 'idle',
      backgroundActive: true,
    });
    sim.syncAgents([alex], now);
    assert.equal(sim.actors.get('alex')?.showBackground, true);

    // Advance past deepIdleZzzMs: Alex visits the café carrying the hourglass, without Zzz
    now = advance(sim, 5000, now);
    const inCafe = sim.actors.get('alex');
    assert.ok(inCafe?.cafeStationId, 'background-active idle agent still visits the café');
    assert.equal(inCafe?.showBackground, true);
    assert.equal(inCafe?.showZzz, false, 'Zzz must be suppressed while background work is active');

    // Once background work finishes (backgroundActive=false), hourglass clears and Zzz can appear
    sim.syncAgents([makeAgent({ ...alex, backgroundActive: false })], now);
    now = advance(sim, 500, now);
    assert.equal(sim.actors.get('alex')?.showBackground, false);
    assert.equal(sim.actors.get('alex')?.showZzz, true);
  });

  it('preserves departing actor skin after removal from live agents and skinMap', () => {
    const manifest = makeMiniManifest();
    const sim = new FloorSimulation(manifest, { walkSpeedPxPerSec: 60 });
    let now = 1_000;
    const bruce = makeAgent({ id: 'bruce', name: 'Bruce', seat: 2, skin: 5, state: 'idle' });
    sim.syncAgents([bruce], now);

    const liveActor = sim.actors.get('bruce');
    assert.ok(liveActor);
    assert.equal(liveActor.skin, 5);
    assert.equal(resolveActorSkinIndex(liveActor, new Map([['bruce', 5]])), 5);

    // Retire Bruce: removed from live agents and skinMap while walking out to the entrance door
    now += 100;
    sim.syncAgents([], now);
    const departing = sim.actors.get('bruce');
    assert.ok(departing);
    assert.equal(departing.departing, true);
    assert.equal(departing.skin, 5);

    const emptySkinMap = new Map<string, number>();
    // With cached node skin (covers both persisted skins and legacy skin=null agents)
    assert.equal(resolveActorSkinIndex(departing, emptySkinMap, 5), 5);
    assert.equal(resolveActorSkinIndex({ id: 'legacy', skin: null }, emptySkinMap, 11), 11);
    // Even without a previously created node, actor.skin prevents falling back to skin 0
    assert.equal(resolveActorSkinIndex(departing, emptySkinMap), 5);
    // If respawned with a different skin while departing, the live skinMap wins immediately
    assert.equal(resolveActorSkinIndex(departing, new Map([['bruce', 12]]), 5), 12);
  });

  it('launches hub notices as sky signal packets from the Hub server rack and skips unknown/exited non-human participants', () => {
    const manifest = makeMiniManifest();
    manifest.props.serverRacks = [
      { src: 's0.png', x: 100, y: 20, frameW: 16, frameH: 48, frames: 5, durationMs: 620 },
      { src: 's1.png', x: 120, y: 20, frameW: 16, frameH: 48, frames: 7, durationMs: 430 },
      { src: 's2.png', x: 140, y: 20, frameW: 16, frameH: 48, frames: 3, durationMs: 500 },
    ];
    const sim = new FloorSimulation(manifest);
    const now = 5_000;
    const molly = makeAgent({ id: 'molly', name: 'Molly', seat: 0, state: 'idle' });
    sim.syncAgents([molly], now);

    // Hub notice spawns a skyPlate hub_packet anchored at Hub rack LED panel center (140+8=148, 20+30=50)
    sim.onMailSent({ fromId: 'hub', toId: 'molly', kind: 'mail' });
    assert.equal(sim.envelopes.length, 1);
    const pkt = sim.envelopes[0];
    assert.ok(pkt);
    assert.equal(pkt.variant, 'hub_packet');
    assert.equal(pkt.color, HUB_PACKET_COLOR);
    assert.equal(pkt.startX, 148);
    assert.equal(pkt.startY, 50);
    assert.equal(pkt.endX, 24);
    assert.equal(pkt.endY, 24);
    // Distance = hypot(124, 26) ≈ 126.7 -> 126.7 / 220 * 1000 ≈ 576 ms (inside 450..1300 ms)
    assert.equal(pkt.flightMs, 576);

    // Unknown/exited non-human sender or recipient must be skipped (never fall back to humanAnchor!)
    sim.onMailSent({ fromId: 'ghost', toId: 'molly', kind: 'mail' });
    sim.onMailSent({ fromId: 'molly', toId: 'exited-peer', kind: 'mail' });
    sim.onMailSent({ fromId: 'hub', toId: 'exited-peer', kind: 'mail' });
    assert.equal(sim.envelopes.length, 1);
  });

  it('computes quadratic ease-out hub packet flight, closing 3-dot trail, square bookend rings, and reduced-motion frame', () => {
    assert.equal(easeOutQuad(0), 0);
    assert.equal(easeOutQuad(0.5), 0.75);
    assert.equal(easeOutQuad(1), 1);

    const basePkt = {
      startX: 400,
      startY: 200,
      endX: 0,
      endY: 200,
      flightMs: 1000,
      sparkleMs: 340,
    };

    // At 200 ms: t=0.2 -> easeOutQuad(0.2)=0.36 -> d=144 -> x=256, y=200; launch ring expanding (halfSize=7)
    const inFlight = computeHubPacketFrame({ ...basePkt, elapsedMs: 200 }, false);
    assert.equal(inFlight.phase, 'flight');
    assert.equal(inFlight.x, 256);
    assert.equal(inFlight.y, 200);
    assert.equal(inFlight.alpha, 1);
    assert.deepEqual(inFlight.launchRing, { halfSize: 7, alpha: 1 - 200 / 340 });
    assert.equal(inFlight.landingRing, null);
    assert.equal(inFlight.tail.length, 3);
    assert.deepEqual(
      inFlight.tail.map((d) => d.x),
      [261, 266, 271],
    );
    assert.deepEqual(
      inFlight.tail.map((d) => d.alpha),
      [0.7, 0.45, 0.2],
    );

    // Near landing (970 ms): packet has slowed so lagged trail closes up into the block
    const settling = computeHubPacketFrame({ ...basePkt, elapsedMs: 970 }, false);
    assert.equal(settling.phase, 'flight');
    assert.ok(settling.tail.length < 3, 'trail dots should collapse into the block as it slows');

    // Reduced motion drops the trail while keeping straight travel and launch ring
    const reduced = computeHubPacketFrame({ ...basePkt, elapsedMs: 200 }, true);
    assert.equal(reduced.phase, 'flight');
    assert.equal(reduced.x, 256);
    assert.equal(reduced.y, 200);
    assert.deepEqual(reduced.tail, []);
    assert.deepEqual(reduced.launchRing, { halfSize: 7, alpha: 1 - 200 / 340 });

    // Halfway through 340 ms landing burst (elapsed = 1170 ms): square ring halfSize 3->10 -> 7, alpha 0.5
    const burst = computeHubPacketFrame({ ...basePkt, elapsedMs: 1170 }, false);
    assert.equal(burst.phase, 'burst');
    assert.equal(burst.x, 0);
    assert.equal(burst.y, 200);
    assert.equal(burst.launchRing, null);
    assert.deepEqual(burst.landingRing, { halfSize: 7, alpha: 0.5 });
    assert.deepEqual(burst.tail, []);
  });
});
