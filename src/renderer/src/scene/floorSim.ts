import type { CafeStationSpec, FloorDeskSpec, FloorManifest } from '../../../shared/ipc.js';
import type { AgentRecord, AgentState, MailKind } from '../../../shared/types.js';
import { type Point, findPath, pathLength } from './pathfinding.js';

export type WalkDirection = 'right' | 'up' | 'left' | 'down';

export interface FloorActor {
  id: string;
  name: string;
  seat: number;
  skin: number | null;
  state: AgentState;
  detached: boolean;
  x: number;
  y: number;
  facing: WalkDirection;
  pose: FloorDeskSpec['pose'];
  walking: boolean;
  walkFrame: number;
  walkAccumMs: number;
  path: Point[];
  targetKey: string;
  departing: boolean;
  idleSinceMs: number | null;
  cafeStationId: string | null;
  cafeStayMs: number;
  showZzz: boolean;
  showWaiting: boolean;
  showBackground: boolean;
  waitingOnPeerId: string | null;
  waitingOnExtraCount: number;
}

export interface CatActor {
  key: string; // agentId when perched on a detached desk, or 'nap' when napping in café
  x: number;
  y: number;
  startX: number;
  startY: number;
  targetX: number;
  targetY: number;
  elapsedMs: number;
  durationMs: number;
}

export type EnvelopeVariant = 'envelope' | 'hub_packet';

export interface FlyingEnvelope {
  id: number;
  variant: EnvelopeVariant;
  toId: string;
  kind: MailKind;
  color: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  elapsedMs: number;
  flightMs: number;
  sparkleMs: number;
}

export interface FloorSimConfig {
  walkSpeedPxPerSec: number;
  idleCooloffMs: number;
  espressoDurationMs: number;
  fridgeDurationMs: number;
  deepIdleZzzMs: number;
  doorOpenMs: number;
  catHopMs: number;
  mailSpeedPxPerSec: number;
  mailMinFlightMs: number;
  mailMaxFlightMs: number;
  mailSparkleMs: number;
  hubPacketSpeedPxPerSec: number;
  hubPacketMinFlightMs: number;
  hubPacketMaxFlightMs: number;
}

export const MAX_ENVELOPES = 16;
export const ENVELOPE_FLY_HEIGHT = 16;
export const HUB_PACKET_COLOR = 0x6ab8c8; // TOKENS.skyPlate — infrastructure/signal color

/**
 * Resolve the sprite skin index for a floor actor without falling back to skin 0
 * when a departing actor is removed from the live `skinMap`.
 */
export function resolveActorSkinIndex(
  actor: Pick<FloorActor, 'id' | 'skin'>,
  skinMap: ReadonlyMap<string, number>,
  previousSkinIdx?: number,
): number {
  const mapped = skinMap.get(actor.id);
  if (mapped !== undefined) return mapped;
  if (previousSkinIdx !== undefined) return previousSkinIdx;
  if (typeof actor.skin === 'number' && Number.isInteger(actor.skin)) return actor.skin;
  return 0;
}

const DEFAULT_CONFIG: FloorSimConfig = {
  walkSpeedPxPerSec: 54,
  idleCooloffMs: 60_000, // 60s cool-off at desk so agents don't wander off while you type
  espressoDurationMs: 14_000,
  fridgeDurationMs: 8_000,
  deepIdleZzzMs: 900_000, // 15 minutes idle before Zzz appears on café seat
  doorOpenMs: 900,
  catHopMs: 650,
  mailSpeedPxPerSec: 115, // matches munder-difflin's 230 px/s on 32px tiles -> 115 px/s on 16px tiles
  mailMinFlightMs: 800,
  mailMaxFlightMs: 2000,
  mailSparkleMs: 340,
  hubPacketSpeedPxPerSec: 220,
  hubPacketMinFlightMs: 450,
  hubPacketMaxFlightMs: 1300,
};

const MAIL_COLORS: Record<MailKind, number> = {
  mail: 0xfff8e7, // TOKENS.fg warm cream (high contrast on Day & Night carpet)
  fyi: 0x5ca97a, // TOKENS.mint
};

export interface FloorSimCallbacks {
  /** Fired when a hot-desking agent claims a closer free desk than its hub-stored seat. */
  onSeatRequested?: (agentId: string, seat: number) => void;
}

const PENDING_SEAT_TTL_MS = 3_000;

/**
 * Pure, Pixi-free simulation engine for C3 pathfinding/animations and C4 autonomous
 * idle café errands. Driven strictly by real hub events and elapsed time.
 */
export class FloorSimulation {
  readonly actors = new Map<string, FloorActor>();
  readonly cats = new Map<string, CatActor>();
  readonly envelopes: FlyingEnvelope[] = [];
  doorTimerMs = 0;

  private readonly cfg: FloorSimConfig;
  private readonly callbacks: FloorSimCallbacks;
  private readonly pendingSeats = new Map<string, { seat: number; expiresAt: number }>();
  /** Desk-return walks held until an in-flight mail envelope lands on the recipient. */
  private readonly deferredWalks = new Map<
    string,
    { dest: Point; key: string; pose: FloorActor['pose'] }
  >();
  private hydrated = false;
  private nextEnvId = 1;
  private cafeRoundRobin = 0;

  constructor(
    private readonly manifest: FloorManifest,
    overrides: Partial<FloorSimConfig> = {},
    callbacks: FloorSimCallbacks = {},
  ) {
    this.cfg = { ...DEFAULT_CONFIG, ...overrides };
    this.callbacks = callbacks;
    this.ensureNapCat();
  }

  /** True iff at least one arrived idle agent is currently brewing at the espresso bar. */
  get coffeeBrewing(): boolean {
    for (const a of this.actors.values()) {
      if (a.walking || a.departing || !a.cafeStationId) continue;
      const st = this.findStation(a.cafeStationId);
      if (st?.kind === 'coffee') return true;
    }
    return false;
  }

  /** True iff at least one arrived idle agent is currently peeking inside the fridge. */
  get fridgeOpen(): boolean {
    for (const a of this.actors.values()) {
      if (a.walking || a.departing || !a.cafeStationId) continue;
      const st = this.findStation(a.cafeStationId);
      if (st?.kind === 'fridge') return true;
    }
    return false;
  }

  /** Synchronize live hub agents with animated floor actors (spawn walk-in, exit walk-out, café errands, Kitty hops). */
  syncAgents(agents: readonly AgentRecord[], nowMs: number, forceSnap = false): void {
    const isInitial = !this.hydrated || forceSnap;
    this.hydrated = true;

    const liveById = new Map(agents.map((a) => [a.id, a]));
    const door = this.manifest.props.entranceDoor;

    // 1. Agents that disappeared -> departing walk-out to the North Glass Entrance Door
    for (const actor of this.actors.values()) {
      if (!liveById.has(actor.id) && !actor.departing) {
        this.pendingSeats.delete(actor.id);
        this.deferredWalks.delete(actor.id);
        actor.departing = true;
        actor.state = 'exited';
        actor.detached = false;
        actor.showWaiting = false;
        actor.showBackground = false;
        actor.showZzz = false;
        actor.waitingOnPeerId = null;
        actor.waitingOnExtraCount = 0;
        actor.cafeStationId = null;
        actor.idleSinceMs = null;
        this.assignWalk(actor, { x: door.spawnX, y: door.spawnY }, 'exit-door', 'front');
      }
    }

    // Reconcile pending optimistic hot-desk claims and track live desk occupancy
    for (const [id, pending] of this.pendingSeats) {
      const rec = liveById.get(id);
      if (!rec || rec.seat === pending.seat || nowMs >= pending.expiresAt) {
        this.pendingSeats.delete(id);
      }
    }
    const occupiedSeats = new Map<number, string>();
    for (const rec of agents) {
      const seat = this.pendingSeats.get(rec.id)?.seat ?? rec.seat;
      occupiedSeats.set(seat, rec.id);
    }

    // 2. Upsert live agents
    for (const rec of agents) {
      let actor = this.actors.get(rec.id);
      const isNew = !actor || actor.departing;
      const canUseCafe = (rec.state === 'idle' || rec.state === 'waiting') && !rec.detached;
      const showBackground = rec.state === 'idle' && Boolean(rec.backgroundActive);
      const liveWaitingOn = (rec.waitingOn ?? []).filter((id) => id !== rec.id && liveById.has(id));
      const waitingOnPeerId = liveWaitingOn[0] ?? null;
      const waitingOnExtraCount = Math.max(0, liveWaitingOn.length - 1);

      if (isNew) {
        const desk = this.manifest.desks[rec.seat] ?? this.manifest.desks[0];
        if (!desk) continue;
        const rest = this.restingTarget(desk);
        const startPos = isInitial ? rest.pos : { x: door.spawnX, y: door.spawnY };
        actor = {
          id: rec.id,
          name: rec.name,
          seat: rec.seat,
          skin: typeof rec.skin === 'number' && Number.isInteger(rec.skin) ? rec.skin : null,
          state: rec.state,
          detached: rec.detached,
          x: startPos.x,
          y: startPos.y,
          facing: 'down',
          pose: rest.pose,
          walking: false,
          walkFrame: 0,
          walkAccumMs: 0,
          path: [],
          targetKey: isInitial ? rest.key : 'spawn-door',
          departing: false,
          idleSinceMs: canUseCafe ? nowMs : null,
          cafeStationId: null,
          cafeStayMs: 0,
          showZzz: false,
          showWaiting: rec.state === 'waiting',
          showBackground,
          waitingOnPeerId,
          waitingOnExtraCount,
        };
        this.actors.set(rec.id, actor);
        if (!isInitial) {
          this.doorTimerMs = this.cfg.doorOpenMs;
          this.assignWalk(actor, rest.pos, rest.key, rest.pose);
        }
      } else if (actor) {
        const wasInCafe = Boolean(actor.cafeStationId);
        const pending = this.pendingSeats.get(rec.id);
        let effectiveSeat = pending ? pending.seat : rec.seat;

        const stayingInCafe = canUseCafe && wasInCafe;

        // Option B true hot-desking: when returning from the café to a desk, claim the
        // closest free desk by A* walking distance from the sprite's current spot.
        if (wasInCafe && !stayingInCafe) {
          const otherOccupied = new Set<number>();
          for (const [seatNum, ownerId] of occupiedSeats) {
            if (ownerId !== rec.id) otherOccupied.add(seatNum);
          }
          const closest = this.pickClosestFreeDesk(actor, effectiveSeat, otherOccupied);
          if (closest && closest.seat !== effectiveSeat) {
            if (occupiedSeats.get(effectiveSeat) === rec.id) {
              occupiedSeats.delete(effectiveSeat);
            }
            occupiedSeats.set(closest.seat, rec.id);
            effectiveSeat = closest.seat;
            this.pendingSeats.set(rec.id, {
              seat: effectiveSeat,
              expiresAt: nowMs + PENDING_SEAT_TTL_MS,
            });
            this.callbacks.onSeatRequested?.(rec.id, effectiveSeat);
          }
        }

        const desk = this.manifest.desks[effectiveSeat] ?? this.manifest.desks[0];
        if (!desk) continue;

        actor.name = rec.name;
        actor.seat = effectiveSeat;
        if (typeof rec.skin === 'number' && Number.isInteger(rec.skin)) {
          actor.skin = rec.skin;
        }
        actor.state = rec.state;
        actor.detached = rec.detached;
        actor.showWaiting = rec.state === 'waiting';
        actor.showBackground = showBackground;
        actor.waitingOnPeerId = waitingOnPeerId;
        actor.waitingOnExtraCount = waitingOnExtraCount;
        if (actor.showWaiting || actor.showBackground || waitingOnPeerId !== null) {
          actor.showZzz = false;
        }

        if (canUseCafe) {
          this.deferredWalks.delete(rec.id);
          if (actor.idleSinceMs === null) actor.idleSinceMs = nowMs;
          // If already on a café errand, stay in the café (keeping `!` if waiting);
          // otherwise ensure we're at desk during cool-off.
          if (!actor.cafeStationId) {
            const rest = this.restingTarget(desk);
            if (actor.targetKey !== rest.key) {
              this.assignWalk(actor, rest.pos, rest.key, rest.pose);
            }
          }
        } else {
          // Work / detached immediately cancels any café errand & returns agent cleanly!
          actor.idleSinceMs = null;
          actor.cafeStationId = null;
          actor.cafeStayMs = 0;
          actor.showZzz = false;
          const rest = this.restingTarget(desk);
          if (
            (wasInCafe || this.deferredWalks.has(rec.id)) &&
            !rec.detached &&
            this.hasInFlightEnvelopeTo(rec.id)
          ) {
            // Wait for the incoming mail envelope to land before walking back from the café.
            actor.walking = false;
            actor.walkFrame = 0;
            actor.path = [];
            this.deferredWalks.set(rec.id, { dest: rest.pos, key: rest.key, pose: rest.pose });
          } else if (actor.targetKey !== rest.key) {
            this.deferredWalks.delete(rec.id);
            this.assignWalk(actor, rest.pos, rest.key, rest.pose);
          }
        }
      }
    }

    // 3. Synchronize ginger Kitty cats (one per detached agent, or one napping in café)
    this.syncCats(agents, isInitial);
  }

  /**
   * Trigger a minimal pixel flying envelope (or sky signal packet for `fromId === 'hub'`)
   * on a real `mail.sent` hub event (zero text bubbles).
   * Only `'human'` anchors to `humanAnchor()` and only `'hub'` anchors to the Hub server rack;
   * unknown/exited non-human participants are skipped instead of falling back to the east edge.
   */
  onMailSent(mail: { fromId: string; toId: string; kind: MailKind }): void {
    if (mail.fromId === mail.toId) return;
    if (this.envelopes.length >= MAX_ENVELOPES) return;
    const isHub = mail.fromId === 'hub';
    const isHumanFrom = mail.fromId === 'human';
    const isHumanTo = mail.toId === 'human';

    const fromActor = !isHub && !isHumanFrom ? this.actors.get(mail.fromId) : undefined;
    const toActor = !isHumanTo ? this.actors.get(mail.toId) : undefined;
    if (!isHub && !isHumanFrom && !fromActor) return;
    if (!isHumanTo && !toActor) return;

    const startPos = isHub
      ? this.hubAnchor()
      : isHumanFrom
        ? this.humanAnchor()
        : { x: (fromActor as FloorActor).x, y: (fromActor as FloorActor).y - ENVELOPE_FLY_HEIGHT };
    const endPos = isHumanTo
      ? this.humanAnchor()
      : { x: (toActor as FloorActor).x, y: (toActor as FloorActor).y - ENVELOPE_FLY_HEIGHT };

    const variant: EnvelopeVariant = isHub ? 'hub_packet' : 'envelope';
    const dist = Math.hypot(endPos.x - startPos.x, endPos.y - startPos.y);
    const speed = isHub ? this.cfg.hubPacketSpeedPxPerSec : this.cfg.mailSpeedPxPerSec;
    const minMs = isHub ? this.cfg.hubPacketMinFlightMs : this.cfg.mailMinFlightMs;
    const maxMs = isHub ? this.cfg.hubPacketMaxFlightMs : this.cfg.mailMaxFlightMs;
    const rawFlightMs = speed > 0 ? Math.round((dist / speed) * 1000) : minMs;
    const flightMs = Math.min(maxMs, Math.max(minMs, rawFlightMs));
    const color = isHub ? HUB_PACKET_COLOR : (MAIL_COLORS[mail.kind] ?? MAIL_COLORS.mail);
    this.envelopes.push({
      id: this.nextEnvId++,
      variant,
      toId: mail.toId,
      kind: mail.kind,
      color,
      startX: startPos.x,
      startY: startPos.y,
      endX: endPos.x,
      endY: endPos.y,
      elapsedMs: 0,
      flightMs,
      sparkleMs: this.cfg.mailSparkleMs,
    });
  }

  /** Advance walking, autonomous idle café errands, cat hops, envelopes, and door timer. */
  step(dtMs: number, nowMs: number): void {
    if (dtMs <= 0) return;

    if (this.doorTimerMs > 0) {
      this.doorTimerMs = Math.max(0, this.doorTimerMs - dtMs);
    }

    // 1. Advance ginger Kitty cat parabolic hops
    for (const cat of this.cats.values()) {
      if (cat.elapsedMs >= cat.durationMs) continue;
      cat.elapsedMs = Math.min(cat.durationMs, cat.elapsedMs + dtMs);
      const t = cat.durationMs > 0 ? cat.elapsedMs / cat.durationMs : 1;
      const ease = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      const lift = Math.sin(t * Math.PI) * 14;
      cat.x = cat.startX + (cat.targetX - cat.startX) * ease;
      cat.y = cat.startY + (cat.targetY - cat.startY) * ease - lift;
    }

    // 2. Advance flying pixel envelopes & release any café-return walk once the envelope lands
    for (let i = this.envelopes.length - 1; i >= 0; i--) {
      const env = this.envelopes[i];
      if (!env) continue;
      env.elapsedMs += dtMs;
      if (env.elapsedMs >= env.flightMs + env.sparkleMs) {
        this.envelopes.splice(i, 1);
      }
    }
    for (const [id, pending] of this.deferredWalks) {
      if (this.hasInFlightEnvelopeTo(id)) continue;
      this.deferredWalks.delete(id);
      const actor = this.actors.get(id);
      if (actor && !actor.departing) {
        this.assignWalk(actor, pending.dest, pending.key, pending.pose);
      }
    }

    // 3. Advance walking & autonomous C4 idle café errands
    const maxStepPx = (this.cfg.walkSpeedPxPerSec * dtMs) / 1000;
    const toRemove: string[] = [];

    for (const actor of this.actors.values()) {
      if (actor.walking && actor.path.length > 0) {
        let remaining = maxStepPx;
        while (remaining > 0 && actor.path.length > 0) {
          const wp = actor.path[0];
          if (!wp) break;
          const dx = wp.x - actor.x;
          const dy = wp.y - actor.y;
          const dist = Math.hypot(dx, dy);
          if (dist > 0.01) {
            actor.facing =
              Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : dy >= 0 ? 'down' : 'up';
          }
          if (dist <= remaining) {
            actor.x = wp.x;
            actor.y = wp.y;
            remaining -= dist;
            actor.path.shift();
          } else {
            actor.x += (dx / dist) * remaining;
            actor.y += (dy / dist) * remaining;
            remaining = 0;
          }
        }
        actor.walkAccumMs += dtMs;
        if (actor.walkAccumMs >= 110) {
          actor.walkAccumMs %= 110;
          actor.walkFrame = (actor.walkFrame + 1) % 6;
        }
        if (actor.path.length === 0) {
          actor.walking = false;
          actor.walkFrame = 0;
        }
      }

      // Departing actors already at the entrance door (e.g. CLI exited at spawn before moving)
      // or just finished walking out are removed cleanly after opening the glass door.
      if (actor.departing && !actor.walking) {
        this.doorTimerMs = this.cfg.doorOpenMs;
        toRemove.push(actor.id);
        continue;
      }

      if (
        !actor.walking &&
        !actor.departing &&
        (actor.state === 'idle' || actor.state === 'waiting') &&
        !actor.detached
      ) {
        this.stepIdleCafe(actor, dtMs, nowMs);
      }
    }

    for (const id of toRemove) {
      this.actors.delete(id);
    }

    // 4. Refresh live recipient endpoints after actor movement (zero 1-frame lag)
    for (const env of this.envelopes) {
      if (env.toId !== 'human') {
        const toActor = this.actors.get(env.toId);
        if (toActor) {
          env.endX = toActor.x;
          env.endY = toActor.y - ENVELOPE_FLY_HEIGHT;
        }
      }
    }
  }

  private hasInFlightEnvelopeTo(agentId: string): boolean {
    return this.envelopes.some((env) => env.toId === agentId && env.elapsedMs < env.flightMs);
  }

  private stepIdleCafe(actor: FloorActor, dtMs: number, nowMs: number): void {
    if (actor.idleSinceMs === null) return;
    const idleElapsed = nowMs - actor.idleSinceMs;

    // Cool-off at desk before wandering into the café
    if (idleElapsed < this.cfg.idleCooloffMs) return;

    // Enter the café if not already assigned a station
    if (!actor.cafeStationId) {
      const station = this.pickFreeCafeStation(
        actor,
        ['coffee', 'fridge', 'sofa', 'table'],
        'roundRobin',
      );
      if (!station) return;
      this.sendToCafeStation(actor, station);
      return;
    }

    // Track time spent at espresso / fridge stations, then sit at the closest free sofa or table
    const curStation = this.findStation(actor.cafeStationId);
    if (curStation && (curStation.kind === 'coffee' || curStation.kind === 'fridge')) {
      actor.cafeStayMs += dtMs;
      const limit =
        curStation.kind === 'coffee' ? this.cfg.espressoDurationMs : this.cfg.fridgeDurationMs;
      if (actor.cafeStayMs >= limit) {
        const seat = this.pickFreeCafeStation(actor, ['sofa', 'table'], 'closest');
        if (seat) {
          this.sendToCafeStation(actor, seat);
        }
      }
    }

    // Deep idle Zzz appears ONLY on a café sofa/table seat after 15 minutes idle (suppressed while `!`, background-active, or peer-waiting)!
    const onSeat = curStation?.kind === 'sofa' || curStation?.kind === 'table';
    actor.showZzz = Boolean(
      onSeat &&
        !actor.showWaiting &&
        !actor.showBackground &&
        actor.waitingOnPeerId === null &&
        idleElapsed >= this.cfg.deepIdleZzzMs,
    );
  }

  private sendToCafeStation(actor: FloorActor, station: CafeStationSpec): void {
    actor.cafeStationId = station.id;
    actor.cafeStayMs = 0;
    actor.showZzz = false;
    this.assignWalk(actor, { x: station.x, y: station.y }, `cafe:${station.id}`, station.pose);
  }

  private pickClosestFreeDesk(
    actor: FloorActor,
    currentSeat: number,
    occupiedSeats: ReadonlySet<number>,
  ): FloorDeskSpec | null {
    const start: Point = { x: actor.x, y: actor.y };
    let best: FloorDeskSpec | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const desk of this.manifest.desks) {
      if (occupiedSeats.has(desk.seat)) continue;
      const path = findPath(
        this.manifest.navGrid,
        start,
        { x: desk.x, y: desk.y },
        this.manifest.tileSize,
      );
      const dist = pathLength(start, path);
      const isCloser = dist + 1 < bestDist;
      const isTiePreferCurrent =
        Math.abs(dist - bestDist) <= 1 &&
        best !== null &&
        desk.seat === currentSeat &&
        best.seat !== currentSeat;
      if (isCloser || isTiePreferCurrent) {
        best = desk;
        bestDist = dist;
      }
    }
    return best;
  }

  private pickFreeCafeStation(
    actor: FloorActor,
    preferredKinds: ReadonlyArray<CafeStationSpec['kind']>,
    strategy: 'roundRobin' | 'closest' = 'roundRobin',
  ): CafeStationSpec | null {
    const occupied = new Set<string>();
    for (const a of this.actors.values()) {
      if (a.cafeStationId) occupied.add(a.cafeStationId);
    }
    const all = this.manifest.cafeSpots;
    if (all.length === 0) return null;
    if (strategy === 'closest') {
      const start: Point = { x: actor.x, y: actor.y };
      let best: CafeStationSpec | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const cand of all) {
        if (!preferredKinds.includes(cand.kind) || occupied.has(cand.id)) continue;
        const path = findPath(
          this.manifest.navGrid,
          start,
          { x: cand.x, y: cand.y },
          this.manifest.tileSize,
        );
        const dist = pathLength(start, path);
        if (dist < bestDist) {
          best = cand;
          bestDist = dist;
        }
      }
      return best;
    }
    for (let probe = 0; probe < all.length; probe++) {
      const idx = (this.cafeRoundRobin + probe) % all.length;
      const cand = all[idx];
      if (cand && preferredKinds.includes(cand.kind) && !occupied.has(cand.id)) {
        this.cafeRoundRobin = (idx + 1) % all.length;
        return cand;
      }
    }
    return null;
  }

  private findStation(id: string): CafeStationSpec | undefined {
    return this.manifest.cafeSpots.find((s) => s.id === id);
  }

  private restingTarget(desk: FloorDeskSpec): {
    pos: Point;
    key: string;
    pose: FloorDeskSpec['pose'];
  } {
    return { pos: { x: desk.x, y: desk.y }, key: `desk:${desk.seat}`, pose: desk.pose };
  }

  private assignWalk(
    actor: FloorActor,
    dest: Point,
    targetKey: string,
    endPose: FloorDeskSpec['pose'],
  ): void {
    actor.targetKey = targetKey;
    actor.pose = endPose;
    const dist = Math.hypot(dest.x - actor.x, dest.y - actor.y);
    if (dist < 1.5) {
      actor.x = dest.x;
      actor.y = dest.y;
      actor.path = [];
      actor.walking = false;
      return;
    }
    actor.path = findPath(
      this.manifest.navGrid,
      { x: actor.x, y: actor.y },
      dest,
      this.manifest.tileSize,
    );
    actor.walking = actor.path.length > 0;
  }

  private humanAnchor(): Point {
    return {
      x: this.manifest.nativeWidth - 6,
      y: Math.round(this.manifest.nativeHeight / 2),
    };
  }

  /** LED panel center of the Hub server rack (`serverRacks[last]` / `serverRack`). */
  private hubAnchor(): Point {
    const racks = this.manifest.props.serverRacks;
    const hubRack =
      racks && racks.length > 0
        ? (racks[racks.length - 1] ?? this.manifest.props.serverRack)
        : this.manifest.props.serverRack;
    return {
      x: Math.round(hubRack.x + hubRack.frameW / 2),
      y: Math.round(hubRack.y + Math.min(30, hubRack.frameH * 0.625)),
    };
  }

  private ensureNapCat(): void {
    if (this.cats.size > 0) return;
    const { napX, napY } = this.manifest.props.kittyCat;
    this.cats.set('nap', {
      key: 'nap',
      x: napX,
      y: napY,
      startX: napX,
      startY: napY,
      targetX: napX,
      targetY: napY,
      elapsedMs: this.cfg.catHopMs,
      durationMs: this.cfg.catHopMs,
    });
  }

  private syncCats(agents: readonly AgentRecord[], snap: boolean): void {
    const detached = agents.filter((a) => a.detached);
    const { napX, napY } = this.manifest.props.kittyCat;

    if (detached.length === 0) {
      // Hop back to café nap rug from wherever the last detached cat sat
      const existingNap = this.cats.get('nap');
      if (existingNap && this.cats.size === 1) return;
      const firstPrev = [...this.cats.values()][0];
      const sx = firstPrev ? firstPrev.x : napX;
      const sy = firstPrev ? firstPrev.y : napY;
      this.cats.clear();
      this.cats.set('nap', {
        key: 'nap',
        x: snap ? napX : sx,
        y: snap ? napY : sy,
        startX: sx,
        startY: sy,
        targetX: napX,
        targetY: napY,
        elapsedMs: snap ? this.cfg.catHopMs : 0,
        durationMs: this.cfg.catHopMs,
      });
      return;
    }

    const napOrigin = this.cats.get('nap');
    const detachedIds = new Set(detached.map((a) => a.id));
    for (const k of [...this.cats.keys()]) {
      if (!detachedIds.has(k)) this.cats.delete(k);
    }

    for (const a of detached) {
      const effectiveSeat = this.actors.get(a.id)?.seat ?? a.seat;
      const desk = this.manifest.desks[effectiveSeat];
      if (!desk) continue;
      const existing = this.cats.get(a.id);
      if (existing && existing.targetX === desk.catX && existing.targetY === desk.catY) continue;
      const sx = existing ? existing.x : napOrigin ? napOrigin.x : napX;
      const sy = existing ? existing.y : napOrigin ? napOrigin.y : napY;
      this.cats.set(a.id, {
        key: a.id,
        x: snap ? desk.catX : sx,
        y: snap ? desk.catY : sy,
        startX: sx,
        startY: sy,
        targetX: desk.catX,
        targetY: desk.catY,
        elapsedMs: snap ? this.cfg.catHopMs : 0,
        durationMs: this.cfg.catHopMs,
      });
    }
  }
}
