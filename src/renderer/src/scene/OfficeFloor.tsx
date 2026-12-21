import 'pixi.js/unsafe-eval';
import {
  AnimatedSprite,
  Application,
  Assets,
  Container,
  Graphics,
  Rectangle,
  Sprite,
  Text,
  Texture,
} from 'pixi.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DroneSpec, FloorDeskSpec, FloorManifest } from '../../../shared/ipc.js';
import type { AgentRecord, SwarmWorkerRecord } from '../../../shared/types.js';
import { getDronePlateTag } from '../components/droneLabels.js';
import { TOKENS } from '../design/tokens.js';
import '../design/bubbles.css';
import type { MailVisualEvent, ShiftMode } from '../state/store.js';
import {
  type AppliedBoxStyle,
  type CachedSize,
  type NightLightEntry,
  type TetherAnchorKeyEntry,
  type TetherKeyEntry,
  applyBoxStyle,
  computeNightLightsKey,
  computeSeatOccupancyKey,
  computeTetherLayerKey,
  createAppliedBoxStyle,
  getCachedSize,
  measureCachedSize,
} from './floorRenderCache.js';
import { FloorSimulation, type WalkDirection, resolveActorSkinIndex } from './floorSim.js';
import { EnvelopeRenderNode } from './messageEnvelope.js';
import {
  type ActiveTetherDrone,
  type TetherEmphasis,
  resolveActiveTethers,
} from './swarmTethers.js';

interface OfficeFloorProps {
  manifest: FloorManifest;
  agents: AgentRecord[];
  skinMap: Map<string, number>;
  selectedAgentId: string | null;
  hoveredAgentId?: string | null;
  hoveredSwarmWorkerId?: string | null;
  shift: ShiftMode;
  hubOk: boolean;
  hubHydrated: boolean;
  lastMailEvent: MailVisualEvent | null;
  recentMailEvents?: readonly MailVisualEvent[];
  onSelectAgent: (agentId: string) => void;
  onClickEmptyDesk: (seat: number) => void;
  onClickServerRoom?: () => void;
  onRequestSeat?: (agentId: string, seat: number) => void;
  swarmWorkers?: readonly SwarmWorkerRecord[];
  swarmSeatMap?: ReadonlyMap<string, number>;
  selectedSwarmWorkerId?: string | null;
  onSelectSwarmWorker?: (workerId: string) => void;
}

const POSE_INDEX: Record<FloorDeskSpec['pose'], number> = {
  right: 0,
  back: 1,
  left: 2,
  front: 3,
  sit_r: 4,
  sit_l: 5,
  read: 6,
};

const WALK_DIR_OFFSET: Record<WalkDirection, number> = {
  right: 0,
  up: 6,
  left: 12,
  down: 18,
};

function sliceStripFrames(base: Texture, frameW: number, frameH: number, count: number): Texture[] {
  base.source.scaleMode = 'nearest';
  const frames: Texture[] = [];
  for (let i = 0; i < count; i++) {
    const t = new Texture({
      source: base.source,
      frame: new Rectangle(i * frameW, 0, frameW, frameH),
    });
    t.source.scaleMode = 'nearest';
    frames.push(t);
  }
  return frames;
}

interface DroneRenderNode {
  id: string;
  parentAgentId: string;
  droneIndex: number;
  root: Container;
  pad: Graphics;
  sprite: Sprite;
  x: number;
  y: number;
  startX: number;
  startY: number;
  targetX: number;
  targetY: number;
  flightElapsedMs: number;
  flightDurationMs: number;
  flying: boolean;
  launching: boolean;
  exiting: boolean;
  seat: number;
  state: SwarmWorkerRecord['state'];
  padMode: 'hover' | 'landed' | null;
}

const DRONE_FLY_SPEED_PX_PER_MS = 180 / 1000;
const EMPTY_SWARM_WORKERS: readonly SwarmWorkerRecord[] = [];
const EMPTY_SWARM_SEAT_MAP: ReadonlyMap<string, number> = new Map<string, number>();

function getOrCreateStyleState(
  styles: WeakMap<HTMLElement, AppliedBoxStyle>,
  el: HTMLElement,
): AppliedBoxStyle {
  let state = styles.get(el);
  if (!state) {
    state = createAppliedBoxStyle();
    styles.set(el, state);
  }
  return state;
}

function easeOutCubic(t: number): number {
  const inv = 1 - Math.max(0, Math.min(1, t));
  return 1 - inv * inv * inv;
}

function startDroneFlight(node: DroneRenderNode, targetX: number, targetY: number): void {
  const dist = Math.hypot(targetX - node.x, targetY - node.y);
  node.startX = node.x;
  node.startY = node.y;
  node.targetX = targetX;
  node.targetY = targetY;
  node.flightElapsedMs = 0;
  if (dist < 1) {
    node.x = targetX;
    node.y = targetY;
    node.flightDurationMs = 0;
    node.flying = false;
  } else {
    node.flightDurationMs = Math.max(320, dist / DRONE_FLY_SPEED_PX_PER_MS);
    node.flying = true;
  }
}

function traceDashedArc(g: Graphics, sx: number, sy: number, ex: number, ey: number): boolean {
  const dist = Math.hypot(ex - sx, ey - sy);
  if (dist < 2) return false;
  const mx = (sx + ex) / 2;
  const my = (sy + ey) / 2 - Math.min(28, Math.max(10, dist * 0.22));
  const samples = Math.max(16, Math.ceil(dist * 1.4));
  const dashLen = 4;
  const gapLen = 3;
  const cycle = dashLen + gapLen;

  g.beginPath();
  let prevX = sx;
  let prevY = sy;
  let arcLen = 0;
  let drawing = false;
  for (let i = 1; i <= samples; i++) {
    const t = i / samples;
    const inv = 1 - t;
    const px = inv * inv * sx + 2 * inv * t * mx + t * t * ex;
    const py = inv * inv * sy + 2 * inv * t * my + t * t * ey;
    arcLen += Math.hypot(px - prevX, py - prevY);
    const inDash = arcLen % cycle < dashLen;
    if (inDash) {
      if (!drawing) {
        g.moveTo(prevX, prevY);
        drawing = true;
      }
      g.lineTo(px, py);
    } else {
      drawing = false;
    }
    prevX = px;
    prevY = py;
  }
  return true;
}

function drawDashedTether(
  g: Graphics,
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  emphasis: TetherEmphasis,
): void {
  if (emphasis === 'primary') {
    if (traceDashedArc(g, sx, sy, ex, ey)) {
      g.stroke({ color: TOKENS.ink, width: 2, alpha: 0.45 });
    }
    if (traceDashedArc(g, sx, sy, ex, ey)) {
      g.stroke({ color: TOKENS.skyPlate, width: 1, alpha: 0.95 });
    }
    g.circle(ex, ey, 2.6).fill({ color: TOKENS.ink, alpha: 0.45 });
    g.circle(ex, ey, 2).fill({ color: TOKENS.skyPlate, alpha: 0.95 });
  } else if (emphasis === 'fanout') {
    if (traceDashedArc(g, sx, sy, ex, ey)) {
      g.stroke({ color: TOKENS.ink, width: 2, alpha: 0.24 });
    }
    if (traceDashedArc(g, sx, sy, ex, ey)) {
      g.stroke({ color: TOKENS.skyPlate, width: 1, alpha: 0.68 });
    }
    g.circle(ex, ey, 1.6).fill({ color: TOKENS.skyPlate, alpha: 0.8 });
  } else {
    if (traceDashedArc(g, sx, sy, ex, ey)) {
      g.stroke({ color: TOKENS.skyPlate, width: 1, alpha: 0.26 });
    }
    g.circle(ex, ey, 1.2).fill({ color: TOKENS.skyPlate, alpha: 0.38 });
  }
}

interface ActorRenderNode {
  root: Container;
  sprite: Sprite;
  skinIdx: number;
  waitingEmote: Sprite;
  bgEmote: Sprite;
  peerBubble: Container;
  peerBust: Sprite;
  peerPlusBg: Graphics;
  peerPlusText: Text;
  zzzEmote: Sprite;
}

/** Build the crisp native-pixel cream bubble frame holding a 16x16 peer bust (zero coral). */
function createPeerBubble(): {
  peerBubble: Container;
  peerBust: Sprite;
  peerPlusBg: Graphics;
  peerPlusText: Text;
} {
  const peerBubble = new Container();
  const bg = new Graphics();
  // Outer dark ink frame (20x19) + cream fill (18x17) + subtle bottom bevel + centered 3px tail
  bg.rect(-10, -21, 20, 19).fill(0x1a1320);
  bg.rect(-9, -20, 18, 17).fill(0xfff8e7);
  bg.rect(-9, -4, 18, 1).fill(0xe8dec8);
  // Pointer tail
  bg.rect(-3, -2, 6, 1).fill(0x1a1320);
  bg.rect(-2, -1, 4, 1).fill(0x1a1320);
  bg.rect(-1, 0, 2, 1).fill(0x1a1320);
  bg.rect(-2, -3, 4, 2).fill(0xfff8e7);
  bg.rect(-1, -1, 2, 1).fill(0xfff8e7);

  const peerBust = new Sprite();
  peerBust.position.set(-8, -19);

  const peerPlusBg = new Graphics();
  peerPlusBg.rect(4, -24, 10, 7).fill(0x1a1320);
  peerPlusBg.visible = false;

  const peerPlusText = new Text({
    text: '+1',
    style: {
      fontFamily: TOKENS.fontMono,
      fontSize: 15,
      fontWeight: '700',
      fill: 0xfff8e7,
    },
  });
  peerPlusText.scale.set(1 / 3);
  peerPlusText.position.set(5, -23.5);
  peerPlusText.visible = false;

  peerBubble.addChild(bg, peerBust, peerPlusBg, peerPlusText);
  peerBubble.visible = false;
  return { peerBubble, peerBust, peerPlusBg, peerPlusText };
}

/**
 * Pixi.js v8 LimeZu 18-desk floor rendered internally at exact integer 3x and fitted cleanly
 * to the stage pane (exact 3x whenever it fits, continuous pixelated fit scaling below 3x),
 * driven by FloorSimulation (A* walking, sticky `!` waiting bubbles, ginger Kitty hops, minimal
 * pixel flying envelopes, blinking server rack, and autonomous café).
 */
export function OfficeFloor(props: OfficeFloorProps) {
  const {
    manifest,
    agents,
    skinMap,
    selectedAgentId,
    hoveredAgentId = null,
    hoveredSwarmWorkerId = null,
    shift,
    hubOk,
    hubHydrated,
    lastMailEvent,
    recentMailEvents,
    onSelectAgent,
    onClickEmptyDesk,
    onClickServerRoom,
    onRequestSeat,
    swarmWorkers = EMPTY_SWARM_WORKERS,
    swarmSeatMap = EMPTY_SWARM_SEAT_MAP,
    selectedSwarmWorkerId = null,
    onSelectSwarmWorker,
  } = props;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const plateElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const plateSizesRef = useRef<Map<string, CachedSize>>(new Map());
  const bubbleElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const bubbleSizesRef = useRef<Map<string, CachedSize>>(new Map());
  const swarmPlateElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const swarmPlateSizesRef = useRef<Map<string, CachedSize>>(new Map());
  const swarmBubbleElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const swarmBubbleSizesRef = useRef<Map<string, CachedSize>>(new Map());
  const appliedStylesRef = useRef<WeakMap<HTMLElement, AppliedBoxStyle>>(new WeakMap());
  const hoveredDroneIdRef = useRef<string | null>(null);
  const hoveredAgentIdRef = useRef<string | null>(null);
  const [scale, setScale] = useState<number>(3);
  const [ready, setReady] = useState(false);
  const stageW = Math.round(manifest.nativeWidth * scale);
  const stageH = Math.round(manifest.nativeHeight * scale);
  const scaleX = stageW / manifest.nativeWidth;
  const scaleY = stageH / manifest.nativeHeight;

  const liveRefs = useRef({
    agents,
    skinMap,
    selectedAgentId,
    hoveredAgentId,
    hoveredSwarmWorkerId,
    shift,
    hubOk,
    scaleX,
    scaleY,
    onSelectAgent,
    onClickEmptyDesk,
    onClickServerRoom,
    onRequestSeat,
    swarmWorkers,
    swarmSeatMap,
    selectedSwarmWorkerId,
    onSelectSwarmWorker,
  });
  liveRefs.current = {
    agents,
    skinMap,
    selectedAgentId,
    hoveredAgentId,
    hoveredSwarmWorkerId,
    shift,
    hubOk,
    scaleX,
    scaleY,
    onSelectAgent,
    onClickEmptyDesk,
    onClickServerRoom,
    onRequestSeat,
    swarmWorkers,
    swarmSeatMap,
    selectedSwarmWorkerId,
    onSelectSwarmWorker,
  };

  const simRef = useRef<FloorSimulation | null>(null);
  if (!simRef.current) {
    simRef.current = new FloorSimulation(
      manifest,
      {},
      {
        onSeatRequested: (agentId, seat) => liveRefs.current.onRequestSeat?.(agentId, seat),
      },
    );
  }

  const sceneRef = useRef<{
    app: Application;
    bgDay: Texture;
    bgNight: Texture;
    bgSprite: Sprite;
    occupiedDeskLayer: Container;
    deskKitTextures: Map<string, { day: Texture; night: Texture }>;
    occupiedDeskSprites: Map<number, { sprite: Sprite; kit: string }>;
    nightLights: Graphics;
    coffeeSprite: AnimatedSprite;
    fridgeOpenSprite: Sprite;
    doorSprite: Sprite;
    doorFrames: Texture[];
    serverSprites: AnimatedSprite[];
    deskHitLayer: Container;
    agentLayer: Container;
    tetherLayer: Graphics;
    droneLayer: Container;
    catLayer: Container;
    envelopeLayer: Container;
    catFrames: Texture[];
    emoteWaiting: Texture;
    emoteZzz: Texture;
    bgFrames: Texture[];
    bgFrameDurationMs: number;
    charPoses: Map<number, Texture[]>;
    charWalks: Map<number, Texture[]>;
    charBusts: Map<number, Texture>;
    droneFrames: Map<number, { spec: DroneSpec; frames: Texture[] }>;
    actorNodes: Map<string, ActorRenderNode>;
    droneNodes: Map<string, DroneRenderNode>;
    catSprites: Map<string, AnimatedSprite>;
    envelopeNodes: Map<number, EnvelopeRenderNode>;
    worldRoot: Container;
  } | null>(null);

  // Snap to exact integer 3x when viewport fits (1488x1296); otherwise continuous fit scaling.
  useEffect(() => {
    if (window.devicePixelRatio !== 1) {
      console.warn(
        `[fleacircus] expected devicePixelRatio === 1 for exact 3x pixel floor, got ${window.devicePixelRatio}`,
      );
    }
    const updateScale = () => {
      const el = wrapRef.current;
      if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
      const rawScale = Math.min(
        el.clientWidth / manifest.nativeWidth,
        el.clientHeight / manifest.nativeHeight,
      );
      const nextScale = rawScale >= 3 ? 3 : Math.max(1, Math.floor(rawScale * 100) / 100);
      setScale(nextScale);
    };
    updateScale();
    const ro = new ResizeObserver(updateScale);
    if (wrapRef.current) ro.observe(wrapRef.current);
    return () => ro.disconnect();
  }, [manifest.nativeWidth, manifest.nativeHeight]);

  const lastMailSeqRef = useRef(0);

  // Feed live hub agents + mail events into FloorSimulation (wait for first real snapshot
  // so existing agents snap to their desks instead of walking in from the door on startup!)
  useEffect(() => {
    if (!hubHydrated) return;
    simRef.current?.syncAgents(agents, Date.now());
  }, [agents, hubHydrated]);

  useEffect(() => {
    if (!hubHydrated) return;
    const sim = simRef.current;
    if (!sim) return;
    if (recentMailEvents && recentMailEvents.length > 0) {
      for (const ev of recentMailEvents) {
        if (ev.seq <= lastMailSeqRef.current) continue;
        lastMailSeqRef.current = ev.seq;
        sim.onMailSent(ev);
      }
      return;
    }
    if (lastMailEvent && lastMailEvent.seq > lastMailSeqRef.current) {
      lastMailSeqRef.current = lastMailEvent.seq;
      sim.onMailSent(lastMailEvent);
    }
  }, [recentMailEvents, lastMailEvent, hubHydrated]);

  // Boot Pixi v8 Application once and load all generated LimeZu textures.
  useEffect(() => {
    let destroyed = false;
    const host = canvasHostRef.current;
    if (!host) return;

    const reducedMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let reducedMotion = Boolean(reducedMotionQuery?.matches);
    const onReducedMotionChange = (ev: MediaQueryListEvent) => {
      reducedMotion = ev.matches;
    };
    reducedMotionQuery?.addEventListener('change', onReducedMotionChange);

    const app = new Application();
    void (async () => {
      await app.init({
        width: manifest.nativeWidth * 3,
        height: manifest.nativeHeight * 3,
        resolution: 1,
        autoDensity: false,
        antialias: false,
        roundPixels: true,
        backgroundColor: 0x1a1320,
      });
      if (destroyed) {
        app.destroy(true);
        return;
      }
      app.ticker.maxFPS = 15;
      host.innerHTML = '';
      host.appendChild(app.canvas);

      const loadNearest = async (url: string): Promise<Texture> => {
        const tex = (await Assets.load(url)) as Texture;
        tex.source.scaleMode = 'nearest';
        return tex;
      };

      const serverRackSpecs =
        manifest.props.serverRacks && manifest.props.serverRacks.length > 0
          ? manifest.props.serverRacks
          : [manifest.props.serverRack];

      const [
        bgDay,
        bgNight,
        coffeeAnimTex,
        fridgeOpenTex,
        doorTex,
        serverTextures,
        catTex,
        emoteWaiting,
        emoteZzz,
        emoteBgTex,
      ] = await Promise.all([
        loadNearest(manifest.maps.day),
        loadNearest(manifest.maps.night),
        loadNearest(manifest.props.coffeeAnim.src),
        loadNearest(manifest.props.fridgeOpen.src),
        loadNearest(manifest.props.entranceDoor.src),
        Promise.all(serverRackSpecs.map((spec) => loadNearest(spec.src))),
        loadNearest(manifest.props.kittyCat.src),
        loadNearest(manifest.emotes.waiting),
        loadNearest(manifest.emotes.zzz),
        manifest.emotes.background
          ? loadNearest(manifest.emotes.background.src)
          : Promise.resolve(null),
      ]);
      const bgFrames =
        emoteBgTex && manifest.emotes.background
          ? sliceStripFrames(
              emoteBgTex,
              manifest.emotes.background.frameW,
              manifest.emotes.background.frameH,
              manifest.emotes.background.frames,
            )
          : [];
      const bgFrameDurationMs = manifest.emotes.background?.durationMs ?? 550;

      const charPoses = new Map<number, Texture[]>();
      const charWalks = new Map<number, Texture[]>();
      const charBusts = new Map<number, Texture>();
      const deskKitTextures = new Map<string, { day: Texture; night: Texture }>();
      const droneFrames = new Map<number, { spec: DroneSpec; frames: Texture[] }>();
      await Promise.all([
        ...manifest.characters.map(async (ch) => {
          const [poseStrip, walkStrip, bustTex] = await Promise.all([
            loadNearest(ch.poses),
            loadNearest(ch.walk),
            loadNearest(ch.bust),
          ]);
          charPoses.set(ch.index, sliceStripFrames(poseStrip, 16, 32, 7));
          charWalks.set(ch.index, sliceStripFrames(walkStrip, 16, 32, 24));
          charBusts.set(ch.index, bustTex);
        }),
        ...(manifest.drones ?? []).map(async (d) => {
          const stripTex = await loadNearest(d.strip);
          droneFrames.set(d.index, {
            spec: d,
            frames: sliceStripFrames(stripTex, d.frameW, d.frameH, d.frames),
          });
        }),
        ...Object.entries(manifest.props.deskKits ?? {}).map(async ([kitKey, spec]) => {
          const [dayTex, nightTex] = await Promise.all([
            loadNearest(spec.day),
            loadNearest(spec.night),
          ]);
          deskKitTextures.set(kitKey, { day: dayTex, night: nightTex });
        }),
      ]);
      if (destroyed) {
        app.destroy(true);
        return;
      }

      const worldRoot = new Container();
      worldRoot.scale.set(3);
      app.stage.addChild(worldRoot);

      const bgSprite = new Sprite(bgDay);
      worldRoot.addChild(bgSprite);

      // Runtime occupied desk workstation overlays (stays visible while agent is away in Café)
      const occupiedDeskLayer = new Container();
      worldRoot.addChild(occupiedDeskLayer);

      // Dynamic Night Shift quantized desk light pools layer
      const nightLights = new Graphics();
      worldRoot.addChild(nightLights);

      // North Glass Entrance Door (opens briefly on agent spawn / exit)
      const doorFrames = sliceStripFrames(
        doorTex,
        manifest.props.entranceDoor.frameW,
        manifest.props.entranceDoor.frameH,
        manifest.props.entranceDoor.frames,
      );
      const doorSprite = new Sprite(doorFrames[0]);
      doorSprite.position.set(manifest.props.entranceDoor.x, manifest.props.entranceDoor.y);
      worldRoot.addChild(doorSprite);

      // Espresso machine (static frame 0 normally; steams only while an idle agent brews in C4!)
      const coffeeFrames = sliceStripFrames(
        coffeeAnimTex,
        manifest.props.coffeeAnim.frameW,
        manifest.props.coffeeAnim.frameH,
        manifest.props.coffeeAnim.frames,
      );
      const coffeeSprite = new AnimatedSprite(coffeeFrames);
      coffeeSprite.position.set(manifest.props.coffeeAnim.x, manifest.props.coffeeAnim.y);
      coffeeSprite.animationSpeed = 0.12;
      coffeeSprite.gotoAndStop(0);
      worldRoot.addChild(coffeeSprite);

      // Open fridge overlay (visible only while an idle agent peeks in C4!)
      const fridgeOpenSprite = new Sprite(fridgeOpenTex);
      fridgeOpenSprite.position.set(manifest.props.fridgeOpen.x, manifest.props.fridgeOpen.y);
      fridgeOpenSprite.visible = false;
      worldRoot.addChild(fridgeOpenSprite);

      // Blinking Server Racks bound to hub + ptyd health (distinct strips & speeds stay out of sync)
      const serverSprites: AnimatedSprite[] = [];
      for (let idx = 0; idx < serverRackSpecs.length; idx += 1) {
        const spec = serverRackSpecs[idx];
        const tex = serverTextures[idx];
        if (!spec || !tex) continue;
        const srvFrames = sliceStripFrames(tex, spec.frameW, spec.frameH, spec.frames);
        const sprite = new AnimatedSprite(srvFrames);
        sprite.position.set(spec.x, spec.y);
        sprite.animationSpeed = 0.08 * (500 / Math.max(100, spec.durationMs));
        sprite.gotoAndPlay(idx % srvFrames.length);
        worldRoot.addChild(sprite);
        serverSprites.push(sprite);
      }

      // Clickable Server Room zone (x=272..491, y=180..258 native): pointer-only, zero border/popup.
      const serverRoomHit = new Graphics();
      serverRoomHit.rect(272, 180, 219, 78).fill({ color: 0xffffff, alpha: 0.001 });
      serverRoomHit.eventMode = 'static';
      serverRoomHit.cursor = 'pointer';
      serverRoomHit.on('pointertap', () => liveRefs.current.onClickServerRoom?.());
      worldRoot.addChild(serverRoomHit);

      const deskHitLayer = new Container();
      const agentLayer = new Container();
      agentLayer.sortableChildren = true;
      const tetherLayer = new Graphics();
      const droneLayer = new Container();
      droneLayer.sortableChildren = true;
      const catLayer = new Container();
      const envelopeLayer = new Container();
      worldRoot.addChild(
        deskHitLayer,
        agentLayer,
        tetherLayer,
        droneLayer,
        catLayer,
        envelopeLayer,
      );

      const catFrames = sliceStripFrames(
        catTex,
        manifest.props.kittyCat.frameW,
        manifest.props.kittyCat.frameH,
        manifest.props.kittyCat.frames,
      );

      const actorNodes = new Map<string, ActorRenderNode>();
      const droneNodes = new Map<string, DroneRenderNode>();
      const occupiedDeskSprites = new Map<number, { sprite: Sprite; kit: string }>();
      const catSprites = new Map<string, AnimatedSprite>();
      const envelopeNodes = new Map<number, EnvelopeRenderNode>();

      sceneRef.current = {
        app,
        bgDay,
        bgNight,
        bgSprite,
        occupiedDeskLayer,
        deskKitTextures,
        occupiedDeskSprites,
        nightLights,
        coffeeSprite,
        fridgeOpenSprite,
        doorSprite,
        doorFrames,
        serverSprites,
        deskHitLayer,
        agentLayer,
        tetherLayer,
        droneLayer,
        catLayer,
        envelopeLayer,
        catFrames,
        emoteWaiting,
        emoteZzz,
        bgFrames,
        bgFrameDurationMs,
        charPoses,
        charWalks,
        charBusts,
        droneFrames,
        actorNodes,
        droneNodes,
        catSprites,
        envelopeNodes,
        worldRoot,
      };

      let elapsed = 0;
      let lastNightLightsKey = '';
      let lastTetherKey = '';
      app.ticker.add((ticker) => {
        const s = sceneRef.current;
        const sim = simRef.current;
        if (!s || !sim) return;

        elapsed += ticker.deltaMS;
        sim.step(ticker.deltaMS, Date.now());
        const cur = liveRefs.current;

        // 1. State-bound props: Entrance Door, Espresso Steam, Fridge Open, Server Rack
        if (sim.doorTimerMs > 0) {
          const openIdx = Math.min(s.doorFrames.length - 1, Math.floor(s.doorFrames.length / 2));
          s.doorSprite.texture = s.doorFrames[openIdx] ?? s.doorFrames[0] ?? s.doorSprite.texture;
        } else {
          s.doorSprite.texture = s.doorFrames[0] ?? s.doorSprite.texture;
        }

        if (sim.coffeeBrewing) {
          if (!s.coffeeSprite.playing) s.coffeeSprite.play();
        } else {
          s.coffeeSprite.gotoAndStop(0);
        }
        s.fridgeOpenSprite.visible = sim.fridgeOpen;

        s.serverSprites.forEach((srv, idx) => {
          if (cur.hubOk) {
            srv.tint = 0xffffff;
            if (!srv.playing) srv.gotoAndPlay(idx % srv.totalFrames);
          } else {
            srv.gotoAndStop(0);
            srv.tint = 0x7a6578;
          }
        });

        // 2. Dynamic Night Shift desk light pools for working (and at-desk background-active) agents
        const isNight = cur.shift === 'night';
        const nextBg = isNight ? s.bgNight : s.bgDay;
        if (s.bgSprite.texture !== nextBg) s.bgSprite.texture = nextBg;
        for (const entry of s.occupiedDeskSprites.values()) {
          const kitTex = s.deskKitTextures.get(entry.kit);
          if (!kitTex) continue;
          const targetTex = isNight ? kitTex.night : kitTex.day;
          if (entry.sprite.texture !== targetTex) entry.sprite.texture = targetTex;
        }
        const nightLightEntries: NightLightEntry[] = [];
        if (isNight) {
          for (const a of cur.agents) {
            const desk = manifest.desks[a.seat];
            if (!desk) continue;
            if (a.state === 'working') {
              nightLightEntries.push({ x: desk.lightX, y: desk.lightY, kind: 'work' });
            } else if (a.state === 'idle' && a.backgroundActive) {
              const actor = sim.actors.get(a.id);
              if (actor && (actor.cafeStationId || actor.walking)) continue;
              nightLightEntries.push({ x: desk.lightX, y: desk.lightY, kind: 'bg' });
            }
          }
        }
        const nextNightLightsKey = computeNightLightsKey(isNight, nightLightEntries);
        if (nextNightLightsKey !== lastNightLightsKey) {
          lastNightLightsKey = nextNightLightsKey;
          s.nightLights.clear();
          for (const entry of nightLightEntries) {
            const { x: lx, y: ly, kind } = entry;
            if (kind === 'work') {
              s.nightLights.circle(lx, ly, 24).fill({ color: 0xffe4a0, alpha: 0.08 });
              s.nightLights.circle(lx, ly, 16).fill({ color: 0xffeba8, alpha: 0.12 });
              s.nightLights.circle(lx, ly, 10).fill({ color: 0xfff4c8, alpha: 0.16 });
            } else {
              s.nightLights.circle(lx, ly, 20).fill({ color: 0xdcab3c, alpha: 0.055 });
              s.nightLights.circle(lx, ly, 11).fill({ color: 0xffeba8, alpha: 0.09 });
            }
          }
        }

        // 3. Sync animated agent sprites and queue DOM nameplate updates (zero React re-renders!)
        const curStageW = Math.round(manifest.nativeWidth * cur.scaleX);
        const curStageH = Math.round(manifest.nativeHeight * cur.scaleY);
        const agentsById = new Map(cur.agents.map((a) => [a.id, a]));
        const domPlateWrites: Array<{ el: HTMLButtonElement; left: string; top: string }> = [];
        const domPlateShows: Array<{
          id: string;
          el: HTMLButtonElement;
          rx: number;
          ry: number;
          plateLeft: number;
          plateTop: number;
          isSwarm: boolean;
        }> = [];
        const domPlateHides: HTMLButtonElement[] = [];

        for (const [id, node] of s.actorNodes) {
          if (!sim.actors.has(id)) {
            if (hoveredAgentIdRef.current === id) hoveredAgentIdRef.current = null;
            s.agentLayer.removeChild(node.root);
            node.root.destroy({ children: true, context: true });
            s.actorNodes.delete(id);
            plateSizesRef.current.delete(id);
            bubbleSizesRef.current.delete(id);
          }
        }
        for (const actor of sim.actors.values()) {
          let node = s.actorNodes.get(actor.id);
          if (!node) {
            const root = new Container();
            const sprite = new Sprite();
            sprite.anchor.set(0.5, 0.72);
            sprite.eventMode = 'static';
            sprite.cursor = 'pointer';
            sprite.on('pointertap', () => liveRefs.current.onSelectAgent(actor.id));
            sprite.on('pointerover', () => {
              hoveredAgentIdRef.current = actor.id;
            });
            sprite.on('pointerout', () => {
              if (hoveredAgentIdRef.current === actor.id) hoveredAgentIdRef.current = null;
            });
            const waitingEmote = new Sprite(s.emoteWaiting);
            waitingEmote.anchor.set(0.5, 1);
            waitingEmote.scale.set(1.25);
            const bgEmote = new Sprite(s.bgFrames[0]);
            bgEmote.anchor.set(0.5, 1);
            bgEmote.visible = false;
            const { peerBubble, peerBust, peerPlusBg, peerPlusText } = createPeerBubble();
            const zzzEmote = new Sprite(s.emoteZzz);
            zzzEmote.anchor.set(0.5, 1);
            zzzEmote.scale.set(0.85);
            root.addChild(sprite, waitingEmote, bgEmote, peerBubble, zzzEmote);
            s.agentLayer.addChild(root);
            node = {
              root,
              sprite,
              skinIdx: resolveActorSkinIndex(actor, cur.skinMap),
              waitingEmote,
              bgEmote,
              peerBubble,
              peerBust,
              peerPlusBg,
              peerPlusText,
              zzzEmote,
            };
            s.actorNodes.set(actor.id, node);
          }

          const skinIdx = resolveActorSkinIndex(actor, cur.skinMap, node.skinIdx);
          node.skinIdx = skinIdx;
          const poses = s.charPoses.get(skinIdx) ?? s.charPoses.get(0);
          const walks = s.charWalks.get(skinIdx) ?? s.charWalks.get(0);
          if (actor.walking && walks) {
            const fIdx = WALK_DIR_OFFSET[actor.facing] + actor.walkFrame;
            node.sprite.texture = walks[fIdx] ?? walks[0] ?? node.sprite.texture;
          } else if (poses) {
            node.sprite.texture = poses[POSE_INDEX[actor.pose]] ?? poses[3] ?? node.sprite.texture;
          }

          const bob =
            !actor.walking &&
            actor.state === 'working' &&
            Math.sin(elapsed * 0.004 + actor.seat * 1.3) > 0.35
              ? -1
              : 0;
          const rx = Math.round(actor.x);
          const ry = Math.round(actor.y);
          node.root.position.set(rx, ry);
          node.root.zIndex = ry;
          node.sprite.position.set(0, bob);

          // Bubble precedence: activity (working) > ! (waiting on operator) > hourglass (background) > peer face > Zzz
          node.waitingEmote.visible = actor.showWaiting;
          node.waitingEmote.position.set(0, -16 + (Math.sin(elapsed * 0.008) > 0 ? -1 : 0));

          const showBg =
            !actor.showWaiting &&
            actor.state !== 'working' &&
            actor.showBackground &&
            s.bgFrames.length > 0;
          node.bgEmote.visible = showBg;
          if (showBg) {
            const fIdx = reducedMotion
              ? Math.min(1, s.bgFrames.length - 1)
              : Math.floor(elapsed / s.bgFrameDurationMs) % s.bgFrames.length;
            const bgTex = s.bgFrames[fIdx] ?? s.bgFrames[0];
            if (bgTex) node.bgEmote.texture = bgTex;
            node.bgEmote.position.set(
              0,
              -17 +
                (!reducedMotion && Math.sin(elapsed * 0.0025 + actor.seat * 1.1) > 0.65 ? -1 : 0),
            );
          }

          const showPeerFace =
            !actor.showWaiting &&
            !showBg &&
            actor.state !== 'working' &&
            actor.waitingOnPeerId !== null;
          node.peerBubble.visible = showPeerFace;
          if (showPeerFace && actor.waitingOnPeerId) {
            const peerSkin = cur.skinMap.get(actor.waitingOnPeerId) ?? 0;
            const bustTex = s.charBusts.get(peerSkin) ?? s.charBusts.get(0);
            if (bustTex) node.peerBust.texture = bustTex;
            node.peerBubble.position.set(
              0,
              -15 + (Math.sin(elapsed * 0.003 + actor.seat * 1.1) > 0.5 ? -1 : 0),
            );
            const hasExtra = actor.waitingOnExtraCount > 0;
            node.peerPlusBg.visible = hasExtra;
            node.peerPlusText.visible = hasExtra;
            if (hasExtra) {
              const label = `+${Math.min(9, actor.waitingOnExtraCount)}`;
              if (node.peerPlusText.text !== label) node.peerPlusText.text = label;
            }
          }

          node.zzzEmote.visible =
            actor.showZzz && !actor.showWaiting && !showBg && !showPeerFace && !actor.walking;
          node.zzzEmote.position.set(6, -16);

          // Measure DOM nameplate during read phase before any style writes in this tick.
          const plateEl = plateElsRef.current.get(actor.id);
          if (plateEl) {
            const desk = manifest.desks[actor.seat];
            const plateTop =
              actor.walking || actor.cafeStationId ? 12 : (desk?.plateTop ?? 33) - 22;
            const plateLeft = actor.walking || actor.cafeStationId ? 0 : (desk?.plateLeft ?? 0);
            const cached = measureCachedSize(plateSizesRef.current, actor.id, plateEl, 80, 26);
            const halfW = Math.max(32, Math.ceil(cached.w / 2));
            const plateH = cached.h;
            const rawLeft = Math.round((rx + plateLeft) * cur.scaleX);
            const rawTop = Math.round((ry + plateTop) * cur.scaleY);
            const clampedLeft = Math.min(curStageW - halfW - 4, Math.max(halfW + 4, rawLeft));
            const clampedTop = Math.min(curStageH - plateH - 4, Math.max(4, rawTop));
            domPlateWrites.push({
              el: plateEl,
              left: `${clampedLeft}px`,
              top: `${clampedTop}px`,
            });
          }
        }

        // 4a. Sync live swarm drones (launch from parent agent, hover/land animation, return to parent on exit, tether)
        const swarmById = new Map<string, SwarmWorkerRecord>();
        for (const w of cur.swarmWorkers) {
          const seat = cur.swarmSeatMap.get(w.id);
          if (seat !== undefined) swarmById.set(w.id, w);
        }

        const doorSpawnX = manifest.props.entranceDoor.spawnX;
        const doorSpawnY = manifest.props.entranceDoor.spawnY;

        const resolveParentOrigin = (parentAgentId: string): { x: number; y: number } => {
          const actor = sim.actors.get(parentAgentId);
          if (actor) return { x: actor.x, y: actor.y - 6 };
          const parentAgent = cur.agents.find((a) => a.id === parentAgentId);
          if (parentAgent) {
            const pDesk =
              manifest.desks.find((d) => d.seat === parentAgent.seat) ??
              manifest.desks[parentAgent.seat];
            if (pDesk) return { x: pDesk.x, y: pDesk.y - 6 };
          }
          return { x: doorSpawnX, y: doorSpawnY };
        };

        for (const [workerId, worker] of swarmById) {
          const seat = cur.swarmSeatMap.get(workerId);
          if (seat === undefined) continue;
          const desk = manifest.desks.find((d) => d.seat === seat) ?? manifest.desks[seat];
          if (!desk) continue;
          let node = s.droneNodes.get(workerId);
          if (!node) {
            const origin = resolveParentOrigin(worker.parentAgentId);
            const root = new Container();
            root.alpha = 0.35;
            root.scale.set(0.45);
            const pad = new Graphics();
            const sprite = new Sprite();
            sprite.anchor.set(0.5, 0.72);
            sprite.eventMode = 'static';
            sprite.cursor = 'pointer';
            sprite.on('pointertap', () => liveRefs.current.onSelectSwarmWorker?.(workerId));
            sprite.on('pointerover', () => {
              hoveredDroneIdRef.current = workerId;
            });
            sprite.on('pointerout', () => {
              if (hoveredDroneIdRef.current === workerId) hoveredDroneIdRef.current = null;
            });
            root.addChild(pad, sprite);
            s.droneLayer.addChild(root);
            node = {
              id: workerId,
              parentAgentId: worker.parentAgentId,
              droneIndex: worker.droneIndex,
              root,
              pad,
              sprite,
              x: origin.x,
              y: origin.y,
              startX: origin.x,
              startY: origin.y,
              targetX: desk.x,
              targetY: desk.y,
              flightElapsedMs: 0,
              flightDurationMs: 0,
              flying: false,
              launching: true,
              exiting: false,
              seat,
              state: worker.state,
              padMode: null,
            };
            startDroneFlight(node, desk.x, desk.y);
            if (!node.flying) {
              node.launching = false;
              node.root.alpha = 1;
              node.root.scale.set(1);
            }
            s.droneNodes.set(workerId, node);
          } else {
            node.parentAgentId = worker.parentAgentId;
            node.droneIndex = worker.droneIndex;
            node.state = worker.state;
            if (node.exiting) {
              node.exiting = false;
              node.launching = false;
              node.root.alpha = 1;
              node.root.scale.set(1);
              node.seat = seat;
              startDroneFlight(node, desk.x, desk.y);
            } else if (node.seat !== seat) {
              node.seat = seat;
              startDroneFlight(node, desk.x, desk.y);
            }
          }
        }

        for (const [workerId, node] of s.droneNodes) {
          if (!swarmById.has(workerId)) {
            if (!node.exiting) {
              node.exiting = true;
              node.launching = false;
              if (hoveredDroneIdRef.current === workerId) hoveredDroneIdRef.current = null;
              const dest = resolveParentOrigin(node.parentAgentId);
              startDroneFlight(node, dest.x, dest.y);
              const exitingPlate = swarmPlateElsRef.current.get(workerId);
              if (exitingPlate) domPlateHides.push(exitingPlate);
            }
          }

          let removeNode = false;
          let arcOffset = 0;
          if (node.flying) {
            if (node.exiting) {
              const parentActor = sim.actors.get(node.parentAgentId);
              if (parentActor) {
                node.targetX = parentActor.x;
                node.targetY = parentActor.y - 6;
              }
            }
            node.flightElapsedMs += ticker.deltaMS;
            const rawT =
              node.flightDurationMs > 0
                ? Math.min(1, node.flightElapsedMs / node.flightDurationMs)
                : 1;
            const eased = easeOutCubic(rawT);
            node.x = node.startX + (node.targetX - node.startX) * eased;
            node.y = node.startY + (node.targetY - node.startY) * eased;
            arcOffset = reducedMotion ? 0 : Math.sin(rawT * Math.PI) * 14;
            if (node.launching) {
              const tIn = Math.min(1, rawT / 0.35);
              node.root.scale.set(0.45 + 0.55 * tIn);
              node.root.alpha = 0.35 + 0.65 * tIn;
            } else if (node.exiting) {
              const tOut = rawT <= 0.65 ? 0 : (rawT - 0.65) / 0.35;
              node.root.scale.set(1 - 0.6 * tOut);
              node.root.alpha = Math.max(0, 1 - tOut);
            }
            if (rawT >= 1) {
              node.flying = false;
              node.launching = false;
              if (node.exiting) {
                removeNode = true;
              } else {
                node.root.scale.set(1);
                node.root.alpha = 1;
              }
            }
          } else if (node.exiting) {
            removeNode = true;
          }

          if (removeNode) {
            s.droneLayer.removeChild(node.root);
            node.root.destroy({ children: true, context: true });
            s.droneNodes.delete(workerId);
            swarmPlateSizesRef.current.delete(workerId);
            swarmBubbleSizesRef.current.delete(workerId);
            if (hoveredDroneIdRef.current === workerId) hoveredDroneIdRef.current = null;
            continue;
          }

          const rx = Math.round(node.x);
          const ry = Math.round(node.y);
          node.root.position.set(rx, Math.round(node.y - arcOffset));
          node.root.zIndex = ry;

          const droneAsset =
            s.droneFrames.get(node.droneIndex) ?? s.droneFrames.values().next().value;
          const isTravelling = node.flying || node.exiting;
          const isAnimating = isTravelling || node.state === 'working';
          // Grounded robots (clockwork, not thrust) play their working loop standing at the desk.
          const isHovering = isTravelling || (isAnimating && droneAsset?.spec.grounded !== true);
          if (droneAsset && droneAsset.frames.length > 0) {
            const { spec, frames } = droneAsset;
            if (isAnimating) {
              const hoverList = spec.hoverFrames.length > 0 ? spec.hoverFrames : [1];
              const frameIdx = reducedMotion
                ? (hoverList[0] ?? spec.landedFrame)
                : (hoverList[
                    Math.floor(elapsed / Math.max(60, spec.durationMs)) % hoverList.length
                  ] ??
                  hoverList[0] ??
                  0);
              const tex = frames[frameIdx] ?? frames[0];
              if (tex) node.sprite.texture = tex;
            } else {
              const tex = frames[spec.landedFrame] ?? frames[0];
              if (tex) node.sprite.texture = tex;
            }
          }

          if (isHovering) {
            const bobY =
              !node.flying && !node.exiting && !reducedMotion
                ? Math.round(Math.sin(elapsed * 0.0055 + node.seat * 1.4) * 2) - 4
                : node.flying || node.exiting
                  ? -4
                  : -2;
            node.sprite.position.set(0, bobY);
            if (node.padMode !== 'hover') {
              node.pad.clear();
              node.pad.ellipse(0, 2, 10, 4).fill({ color: TOKENS.skyPlate, alpha: 0.22 });
              node.pad.ellipse(0, 2, 6, 2.5).fill({ color: TOKENS.skyPlate, alpha: 0.28 });
              node.padMode = 'hover';
            }
          } else {
            node.sprite.position.set(0, 0);
            if (node.padMode !== 'landed') {
              node.pad.clear();
              node.pad.ellipse(0, 2, 9, 3.5).fill({ color: TOKENS.well, alpha: 0.48 });
              node.padMode = 'landed';
            }
          }

          // Measure seated live swarm drone nameplate during read phase (defer hidden reveals).
          const swarmPlateEl = swarmPlateElsRef.current.get(workerId);
          if (swarmPlateEl) {
            if (node.exiting) {
              domPlateHides.push(swarmPlateEl);
            } else {
              const desk =
                manifest.desks.find((d) => d.seat === node.seat) ?? manifest.desks[node.seat];
              const plateTop = node.flying ? 12 : (desk?.plateTop ?? 33) - 22;
              const plateLeft = node.flying ? 0 : (desk?.plateLeft ?? 0);
              if (swarmPlateEl.style.display === 'none') {
                domPlateShows.push({
                  id: workerId,
                  el: swarmPlateEl,
                  rx,
                  ry,
                  plateLeft,
                  plateTop,
                  isSwarm: true,
                });
              } else {
                const cached = measureCachedSize(
                  swarmPlateSizesRef.current,
                  workerId,
                  swarmPlateEl,
                  84,
                  22,
                );
                const halfW = Math.max(32, Math.ceil(cached.w / 2));
                const plateH = cached.h;
                const rawLeft = Math.round((rx + plateLeft) * cur.scaleX);
                const rawTop = Math.round((ry + plateTop) * cur.scaleY);
                const clampedLeft = Math.min(curStageW - halfW - 4, Math.max(halfW + 4, rawLeft));
                const clampedTop = Math.min(curStageH - plateH - 4, Math.max(4, rawTop));
                domPlateWrites.push({
                  el: swarmPlateEl,
                  left: `${clampedLeft}px`,
                  top: `${clampedTop}px`,
                });
              }
            }
          }
        }

        // Draw dashed sky tether arcs for hovered/selected drone or coordinator swarm fan-out
        const activeTetherDrones: ActiveTetherDrone[] = [];
        for (const w of cur.swarmWorkers) {
          const droneNode = s.droneNodes.get(w.id);
          if (droneNode && !droneNode.exiting) {
            activeTetherDrones.push({ id: w.id, parentAgentId: droneNode.parentAgentId });
          }
        }
        const activeTethers = resolveActiveTethers({
          drones: activeTetherDrones,
          hoveredFloorDroneId: hoveredDroneIdRef.current,
          hoveredBarDroneId: cur.hoveredSwarmWorkerId,
          hoveredFloorAgentId: hoveredAgentIdRef.current,
          hoveredBarAgentId: cur.hoveredAgentId,
          selectedDroneId: cur.selectedSwarmWorkerId,
          selectedAgentId: cur.selectedAgentId,
        });
        const tetherEntries: TetherKeyEntry[] = [];
        const parentAnchors = new Map<string, TetherAnchorKeyEntry>();
        for (const tether of activeTethers) {
          const droneNode = s.droneNodes.get(tether.workerId);
          if (!droneNode || droneNode.exiting) continue;
          const parentActor = sim.actors.get(tether.parentAgentId);
          if (!parentActor) continue;
          const sx = Math.round(parentActor.x);
          const sy = Math.round(parentActor.y - 10);
          const ex = Math.round(droneNode.x);
          const ey = Math.round(droneNode.y - 10);
          tetherEntries.push({ sx, sy, ex, ey, emphasis: tether.emphasis });
          const existingAnchor = parentAnchors.get(tether.parentAgentId);
          if (existingAnchor) {
            existingAnchor.hasPrimary = existingAnchor.hasPrimary || tether.emphasis === 'primary';
          } else {
            parentAnchors.set(tether.parentAgentId, {
              x: sx,
              y: sy,
              hasPrimary: tether.emphasis === 'primary',
            });
          }
        }
        const anchorEntries = Array.from(parentAnchors.values());
        const nextTetherKey = computeTetherLayerKey(tetherEntries, anchorEntries);
        if (nextTetherKey !== lastTetherKey) {
          lastTetherKey = nextTetherKey;
          s.tetherLayer.clear();
          for (const t of tetherEntries) {
            drawDashedTether(s.tetherLayer, t.sx, t.sy, t.ex, t.ey, t.emphasis);
          }
          for (const anchor of anchorEntries) {
            const r = anchor.hasPrimary ? 2.2 : 2;
            const alpha = anchor.hasPrimary ? 0.95 : 0.85;
            s.tetherLayer
              .circle(anchor.x, anchor.y, r + 0.6)
              .fill({ color: TOKENS.ink, alpha: 0.35 });
            s.tetherLayer.circle(anchor.x, anchor.y, r).fill({ color: TOKENS.lemon, alpha });
          }
        }

        // 4b. Measure-before-write sync for DOM speech bubbles & nameplates (zero interleaved reflows)
        interface PendingBubbleItem {
          id: string;
          el: HTMLDivElement;
          anchorX: number;
          anchorY: number;
          cache: Map<string, CachedSize>;
          size: { w: number; h: number } | null;
        }
        const visibleBubbleInputs: PendingBubbleItem[] = [];
        const bubblesToReveal: PendingBubbleItem[] = [];
        const bubblesToHide: HTMLDivElement[] = [];

        for (const actor of sim.actors.values()) {
          const bubbleEl = bubbleElsRef.current.get(actor.id);
          if (!bubbleEl) continue;
          const agent = agentsById.get(actor.id);
          const show =
            Boolean(agent?.activity) &&
            agent?.state !== 'waiting' &&
            agent?.state !== 'exited' &&
            !actor.showWaiting &&
            !actor.showZzz &&
            !actor.departing;
          if (!show) {
            bubblesToHide.push(bubbleEl);
            continue;
          }
          const item: PendingBubbleItem = {
            id: actor.id,
            el: bubbleEl,
            anchorX: Math.round(Math.round(actor.x) * cur.scaleX),
            anchorY: Math.round((Math.round(actor.y) - 20) * cur.scaleY),
            cache: bubbleSizesRef.current,
            size: null,
          };
          if (bubbleEl.style.display === 'none') {
            item.size = getCachedSize(item.cache, item.id, bubbleEl);
            bubblesToReveal.push(item);
          } else {
            item.size = measureCachedSize(item.cache, item.id, bubbleEl, 96, 24);
          }
          visibleBubbleInputs.push(item);
        }
        for (const [workerId, worker] of swarmById) {
          const bubbleEl = swarmBubbleElsRef.current.get(workerId);
          if (!bubbleEl) continue;
          const droneNode = s.droneNodes.get(workerId);
          const show =
            Boolean(worker.activity) &&
            worker.state === 'working' &&
            droneNode !== undefined &&
            !droneNode.flying &&
            !droneNode.exiting;
          if (!show || !droneNode) {
            bubblesToHide.push(bubbleEl);
            continue;
          }
          const item: PendingBubbleItem = {
            id: workerId,
            el: bubbleEl,
            anchorX: Math.round(Math.round(droneNode.x) * cur.scaleX),
            anchorY: Math.round((Math.round(droneNode.y) - 20) * cur.scaleY),
            cache: swarmBubbleSizesRef.current,
            size: null,
          };
          if (bubbleEl.style.display === 'none') {
            item.size = getCachedSize(item.cache, item.id, bubbleEl);
            bubblesToReveal.push(item);
          } else {
            item.size = measureCachedSize(item.cache, item.id, bubbleEl, 96, 24);
          }
          visibleBubbleInputs.push(item);
        }

        // Batch-reveal any previously hidden plates/bubbles before measuring cache misses.
        if (domPlateShows.length > 0 || bubblesToReveal.length > 0) {
          for (const p of domPlateShows) {
            applyBoxStyle(p.el.style, getOrCreateStyleState(appliedStylesRef.current, p.el), {
              display: '',
            });
          }
          for (const b of bubblesToReveal) {
            applyBoxStyle(b.el.style, getOrCreateStyleState(appliedStylesRef.current, b.el), {
              display: '',
            });
          }
          for (const p of domPlateShows) {
            const cached = measureCachedSize(
              p.isSwarm ? swarmPlateSizesRef.current : plateSizesRef.current,
              p.id,
              p.el,
              p.isSwarm ? 84 : 80,
              p.isSwarm ? 22 : 26,
            );
            const halfW = Math.max(32, Math.ceil(cached.w / 2));
            const plateH = cached.h;
            const rawLeft = Math.round((p.rx + p.plateLeft) * cur.scaleX);
            const rawTop = Math.round((p.ry + p.plateTop) * cur.scaleY);
            const clampedLeft = Math.min(curStageW - halfW - 4, Math.max(halfW + 4, rawLeft));
            const clampedTop = Math.min(curStageH - plateH - 4, Math.max(4, rawTop));
            domPlateWrites.push({
              el: p.el,
              left: `${clampedLeft}px`,
              top: `${clampedTop}px`,
            });
          }
          for (const b of bubblesToReveal) {
            if (!b.size) {
              b.size = measureCachedSize(b.cache, b.id, b.el, 96, 24);
            }
          }
        }

        // Write phase: apply only changed DOM styles.
        for (const el of domPlateHides) {
          applyBoxStyle(el.style, getOrCreateStyleState(appliedStylesRef.current, el), {
            display: 'none',
          });
        }
        for (const p of domPlateWrites) {
          applyBoxStyle(p.el.style, getOrCreateStyleState(appliedStylesRef.current, p.el), {
            left: p.left,
            top: p.top,
          });
        }
        for (const el of bubblesToHide) {
          applyBoxStyle(el.style, getOrCreateStyleState(appliedStylesRef.current, el), {
            display: 'none',
          });
        }

        const visibleBubbles = visibleBubbleInputs.map((b) => {
          const w = b.size?.w ?? 96;
          const h = b.size?.h ?? 24;
          const halfW = w / 2;
          const minCenter = halfW + 6;
          const maxCenter = Math.max(minCenter, curStageW - halfW - 6);
          const centerX = Math.max(minCenter, Math.min(maxCenter, b.anchorX));
          const maxTail = Math.max(0, halfW - 10);
          const tailOffset = Math.max(-maxTail, Math.min(maxTail, Math.round(b.anchorX - centerX)));
          const bottom = Math.max(h + 4, b.anchorY - 5);
          return {
            el: b.el,
            anchorX: b.anchorX,
            anchorY: b.anchorY,
            centerX,
            tailOffset,
            w,
            h,
            left: centerX - halfW,
            right: centerX + halfW,
            bottom,
          };
        });
        // Sort bottom-to-top (ties left-to-right) so lower desks stay anchored and upper overlaps nudge up
        visibleBubbles.sort((a, b) => b.anchorY - a.anchorY || a.anchorX - b.anchorX);
        const placedBubbles: Array<{ left: number; right: number; top: number; bottom: number }> =
          [];
        const padX = 4;
        const padY = 6;
        for (const item of visibleBubbles) {
          let top = item.bottom - item.h;
          for (let pass = 0; pass <= placedBubbles.length; pass++) {
            let blockerTop: number | null = null;
            for (const p of placedBubbles) {
              if (
                item.left < p.right + padX &&
                item.right > p.left - padX &&
                top < p.bottom + padY &&
                top + item.h > p.top - padY
              ) {
                if (blockerTop === null || p.top < blockerTop) {
                  blockerTop = p.top;
                }
              }
            }
            if (blockerTop === null) break;
            top = Math.max(4, blockerTop - padY - item.h);
            if (top === 4) break;
          }
          placedBubbles.push({
            left: item.left,
            right: item.right,
            top,
            bottom: top + item.h,
          });
          applyBoxStyle(item.el.style, getOrCreateStyleState(appliedStylesRef.current, item.el), {
            left: `${Math.round(item.centerX)}px`,
            top: `${Math.round(top)}px`,
            tailOffset: item.tailOffset !== 0 ? `${item.tailOffset}px` : '',
          });
        }

        // 5. Sync ginger Kitty cat sprites along parabolic hops
        for (const [k, sp] of s.catSprites) {
          if (!sim.cats.has(k)) {
            s.catLayer.removeChild(sp);
            sp.destroy();
            s.catSprites.delete(k);
          }
        }
        for (const cat of sim.cats.values()) {
          let sp = s.catSprites.get(cat.key);
          if (!sp) {
            sp = new AnimatedSprite(s.catFrames);
            sp.anchor.set(0.5, 0.5);
            sp.animationSpeed = 0.08;
            sp.play();
            s.catLayer.addChild(sp);
            s.catSprites.set(cat.key, sp);
          }
          sp.position.set(Math.round(cat.x), Math.round(cat.y));
        }

        // 6. munder-difflin-style flying pixel envelopes (12x8 crisp container with gentle ±7°
        // wobble, lofted arc, clean fade, and 2px lemon arrival burst; uncapped vsync while active
        // to avoid 60fps-on-144Hz cadence judder, back to 15fps when idle)
        let anyDroneFlying = false;
        for (const node of s.droneNodes.values()) {
          if (node.flying) {
            anyDroneFlying = true;
            break;
          }
        }
        const targetMaxFps = sim.envelopes.length > 0 || anyDroneFlying ? 0 : 15;
        if (s.app.ticker.maxFPS !== targetMaxFps) {
          s.app.ticker.maxFPS = targetMaxFps;
        }
        const activeEnvelopeIds = new Set<number>();
        for (const env of sim.envelopes) {
          activeEnvelopeIds.add(env.id);
          let node = s.envelopeNodes.get(env.id);
          if (!node) {
            node = new EnvelopeRenderNode(env.color, env.variant);
            s.envelopeLayer.addChild(node.container);
            s.envelopeNodes.set(env.id, node);
          }
          node.sync(env, reducedMotion);
        }
        for (const [id, node] of s.envelopeNodes) {
          if (!activeEnvelopeIds.has(id)) {
            s.envelopeLayer.removeChild(node.container);
            node.destroy();
            s.envelopeNodes.delete(id);
          }
        }
      });

      setReady(true);
    })();

    return () => {
      destroyed = true;
      reducedMotionQuery?.removeEventListener('change', onReducedMotionChange);
      sceneRef.current = null;
      setReady(false);
      try {
        app.destroy(true);
      } catch {
        /* ignore double-destroy */
      }
    };
  }, [manifest]);

  const seatOccupancyKey = useMemo(
    () => computeSeatOccupancyKey(agents, swarmSeatMap),
    [agents, swarmSeatMap],
  );

  // Rebuild desk click hitboxes (pointer-only, no border) and occupied workstation overlays
  // whenever seat occupancy changes. Free desks open Spawn; occupied desks select their agent or swarm worker.
  useEffect(() => {
    void seatOccupancyKey; // Re-run only when seat occupancy signature changes.
    const s = sceneRef.current;
    if (!s || !ready) return;
    for (const c of s.deskHitLayer.removeChildren()) c.destroy();
    for (const c of s.occupiedDeskLayer.removeChildren()) c.destroy();
    s.occupiedDeskSprites.clear();

    const { agents: curAgents, swarmSeatMap: curSwarmSeatMap, shift: curShift } = liveRefs.current;
    const occupantBySeat = new Map<number, AgentRecord>();
    for (const a of curAgents) {
      if (a.state !== 'exited') occupantBySeat.set(a.seat, a);
    }
    const swarmWorkerBySeat = new Map<number, string>();
    if (curSwarmSeatMap) {
      for (const [workerId, seat] of curSwarmSeatMap) {
        if (!occupantBySeat.has(seat)) swarmWorkerBySeat.set(seat, workerId);
      }
    }

    const isNight = curShift === 'night';
    for (const desk of manifest.desks) {
      const occupant = occupantBySeat.get(desk.seat);
      const swarmWorkerId = !occupant ? swarmWorkerBySeat.get(desk.seat) : undefined;
      const hit = new Graphics();
      hit.rect(desk.x - 22, desk.y - 36, 44, 44).fill({ color: 0xffffff, alpha: 0.001 });
      hit.eventMode = 'static';
      hit.cursor = 'pointer';
      if (occupant) {
        hit.on('pointertap', () => liveRefs.current.onSelectAgent(occupant.id));
      } else if (swarmWorkerId) {
        hit.on('pointertap', () => liveRefs.current.onSelectSwarmWorker?.(swarmWorkerId));
      } else {
        hit.on('pointertap', () => liveRefs.current.onClickEmptyDesk(desk.seat));
      }
      s.deskHitLayer.addChild(hit);

      if (occupant && desk.kit && desk.kitX !== undefined && desk.kitY !== undefined) {
        const kitTex = s.deskKitTextures.get(desk.kit);
        if (kitTex) {
          const sprite = new Sprite(isNight ? kitTex.night : kitTex.day);
          sprite.position.set(desk.kitX, desk.kitY);
          s.occupiedDeskLayer.addChild(sprite);
          s.occupiedDeskSprites.set(desk.seat, { sprite, kit: desk.kit });
        }
      }
    }
  }, [seatOccupancyKey, ready, manifest]);

  return (
    <div
      className="floor-stage-wrap"
      ref={wrapRef}
      data-floor-scale={scale}
      data-floor-compact={scale < 2.1 ? 'true' : undefined}
    >
      <div
        className="floor-stage-box"
        style={{
          width: stageW,
          height: stageH,
          background: TOKENS.bg,
        }}
      >
        <div className="floor-canvas-host" ref={canvasHostRef} />
        <div className="plate-layer">
          {agents.map((a) => {
            const desk = manifest.desks[a.seat] ?? manifest.desks[0];
            const actor = simRef.current?.actors.get(a.id);
            const initX = actor
              ? actor.x
              : simRef.current && simRef.current.actors.size > 0
                ? manifest.props.entranceDoor.spawnX
                : (desk?.x ?? 0);
            const initY = actor
              ? actor.y
              : simRef.current && simRef.current.actors.size > 0
                ? manifest.props.entranceDoor.spawnY
                : (desk?.y ?? 0);
            const initTop =
              actor?.walking || actor?.cafeStationId ? 12 : (desk?.plateTop ?? 33) - 22;
            const initLeft = actor?.walking || actor?.cafeStationId ? 0 : (desk?.plateLeft ?? 0);
            const pipClass =
              a.state === 'waiting'
                ? 'waiting'
                : a.state === 'idle'
                  ? a.backgroundActive
                    ? 'background'
                    : 'idle'
                  : a.state === 'spawning'
                    ? 'spawning'
                    : 'working';
            return (
              <button
                key={a.id}
                ref={(el) => {
                  if (el) plateElsRef.current.set(a.id, el);
                  else {
                    plateElsRef.current.delete(a.id);
                    plateSizesRef.current.delete(a.id);
                  }
                }}
                type="button"
                className={`agent-plate${a.id === selectedAgentId ? ' is-selected' : ''}${a.state === 'waiting' ? ' is-waiting' : ''}${a.detached ? ' is-detached' : ''}`}
                style={{
                  left: Math.round((initX + initLeft) * scaleX),
                  top: Math.round((initY + initTop) * scaleY),
                }}
                onMouseEnter={() => {
                  hoveredAgentIdRef.current = a.id;
                }}
                onMouseLeave={() => {
                  if (hoveredAgentIdRef.current === a.id) hoveredAgentIdRef.current = null;
                }}
                onClick={() => onSelectAgent(a.id)}
              >
                <span className={`plate-pip ${pipClass}`} />
                <span>{a.name}</span>
                {a.detached && (
                  <span className="plate-kitty" title="Detached in kitty">
                    k
                  </span>
                )}
              </button>
            );
          })}
          {swarmWorkers.map((w) => {
            const seat = swarmSeatMap.get(w.id);
            if (seat === undefined) return null;
            const desk = manifest.desks.find((d) => d.seat === seat) ?? manifest.desks[seat];
            const node = sceneRef.current?.droneNodes.get(w.id);
            const parentActor = simRef.current?.actors.get(w.parentAgentId);
            const parentAgent = agents.find((a) => a.id === w.parentAgentId);
            const parentDesk = parentAgent
              ? (manifest.desks.find((d) => d.seat === parentAgent.seat) ??
                manifest.desks[parentAgent.seat])
              : undefined;
            const initX = node
              ? node.x
              : parentActor
                ? parentActor.x
                : (parentDesk?.x ?? manifest.props.entranceDoor.spawnX);
            const initY = node
              ? node.y
              : parentActor
                ? parentActor.y - 6
                : parentDesk
                  ? parentDesk.y - 6
                  : manifest.props.entranceDoor.spawnY;
            const initTop = node && !node.flying ? (desk?.plateTop ?? 33) - 22 : 12;
            const initLeft = node && !node.flying ? (desk?.plateLeft ?? 0) : 0;
            const parentSkin = skinMap.get(w.parentAgentId);
            const parentBust =
              parentSkin !== undefined
                ? (
                    manifest.characters.find((c) => c.index === parentSkin) ??
                    manifest.characters[parentSkin]
                  )?.bust
                : undefined;
            const pipClass = w.state === 'working' ? 'working' : 'swarm-waiting';
            const isSelected = w.id === selectedSwarmWorkerId;
            return (
              <button
                key={`swarm:${w.id}`}
                ref={(el) => {
                  if (el) swarmPlateElsRef.current.set(w.id, el);
                  else {
                    swarmPlateElsRef.current.delete(w.id);
                    swarmPlateSizesRef.current.delete(w.id);
                  }
                }}
                type="button"
                className={`agent-plate is-swarm${isSelected ? ' is-selected' : ''}`}
                style={{
                  left: Math.round((initX + initLeft) * scaleX),
                  top: Math.round((initY + initTop) * scaleY),
                }}
                onMouseEnter={() => {
                  hoveredDroneIdRef.current = w.id;
                }}
                onMouseLeave={() => {
                  if (hoveredDroneIdRef.current === w.id) hoveredDroneIdRef.current = null;
                }}
                onClick={() => onSelectSwarmWorker?.(w.id)}
              >
                {parentBust && <img className="plate-lead-bust px" src={parentBust} alt="" />}
                <span className={`plate-pip ${pipClass}`} />
                <span>{w.name}</span>
                <span className="plate-swarm-tag">{getDronePlateTag(w.kind)}</span>
              </button>
            );
          })}
        </div>
        <div className="bubble-layer">
          {agents.map((a) => {
            if (!a.activity || a.state === 'waiting' || a.state === 'exited') return null;
            const desk = manifest.desks[a.seat] ?? manifest.desks[0];
            const actor = simRef.current?.actors.get(a.id);
            const initX = actor ? actor.x : (desk?.x ?? 0);
            const initY = actor ? actor.y : (desk?.y ?? 0);
            return (
              <div
                key={a.id}
                ref={(el) => {
                  if (el) {
                    bubbleElsRef.current.set(a.id, el);
                    if (!el.style.left) {
                      const cached = measureCachedSize(bubbleSizesRef.current, a.id, el, 100, 24);
                      const rawLeft = Math.round(initX * scaleX);
                      const initHalfW = Math.max(48, Math.ceil(cached.w / 2));
                      const clampedLeft = Math.min(
                        stageW - initHalfW - 6,
                        Math.max(initHalfW + 6, rawLeft),
                      );
                      applyBoxStyle(el.style, getOrCreateStyleState(appliedStylesRef.current, el), {
                        left: `${clampedLeft}px`,
                        top: `${Math.max(4, Math.round((initY - 20) * scaleY) - 29)}px`,
                      });
                    }
                  } else {
                    bubbleElsRef.current.delete(a.id);
                    bubbleSizesRef.current.delete(a.id);
                  }
                }}
                className="activity-bubble"
              >
                <span className="activity-bubble-dot" aria-hidden="true" />
                <span className="activity-bubble-text">{a.activity}</span>
              </div>
            );
          })}
          {swarmWorkers.map((w) => {
            const seat = swarmSeatMap.get(w.id);
            if (seat === undefined || w.state !== 'working' || !w.activity) return null;
            const desk = manifest.desks.find((d) => d.seat === seat) ?? manifest.desks[seat];
            const node = sceneRef.current?.droneNodes.get(w.id);
            const initX = node ? node.x : (desk?.x ?? 0);
            const initY = node ? node.y : (desk?.y ?? 0);
            const startHidden = !node || node.flying || node.exiting;
            return (
              <div
                key={`swarm:${w.id}`}
                ref={(el) => {
                  if (el) {
                    swarmBubbleElsRef.current.set(w.id, el);
                    if (!el.style.left) {
                      const cached = startHidden
                        ? { w: 100, h: 24 }
                        : measureCachedSize(swarmBubbleSizesRef.current, w.id, el, 100, 24);
                      const rawLeft = Math.round(initX * scaleX);
                      const initHalfW = Math.max(48, Math.ceil(cached.w / 2));
                      const clampedLeft = Math.min(
                        stageW - initHalfW - 6,
                        Math.max(initHalfW + 6, rawLeft),
                      );
                      applyBoxStyle(el.style, getOrCreateStyleState(appliedStylesRef.current, el), {
                        left: `${clampedLeft}px`,
                        top: `${Math.max(4, Math.round((initY - 20) * scaleY) - 29)}px`,
                      });
                    }
                  } else {
                    swarmBubbleElsRef.current.delete(w.id);
                    swarmBubbleSizesRef.current.delete(w.id);
                  }
                }}
                className="activity-bubble is-swarm"
                style={startHidden ? { display: 'none' } : undefined}
              >
                <span className="activity-bubble-dot" aria-hidden="true" />
                <span className="activity-bubble-text">{w.activity}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
