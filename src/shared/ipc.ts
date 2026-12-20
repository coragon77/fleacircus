import type {
  AgentRecord,
  Engine,
  HubHealth,
  HubSnapshot,
  MailListResult,
  MailRecord,
  SessionListResult,
  SwarmWorkerDetail,
  SwarmWorkerRecord,
} from './types.js';

export interface AgentExitedRecord extends AgentRecord {
  exitCode: number | null;
  signal: number | null;
}

export interface DetachErrorPayload {
  agentId: string;
  error: string;
}

export type HubPushMessage =
  | { type: 'snapshot'; snapshot: HubSnapshot }
  | { type: 'disconnected'; reason?: string }
  | { type: 'agent.updated'; agent: AgentRecord }
  | { type: 'agent.exited'; agent: AgentExitedRecord }
  | { type: 'agent.detach_error'; payload: DetachErrorPayload }
  | { type: 'mail.sent'; mail: MailRecord }
  | { type: 'mail.read'; payload: { agentId: string; count: number } }
  | { type: 'hub.health'; health: HubHealth }
  | { type: 'swarm.updated'; workers: SwarmWorkerRecord[] };

export type PtyPushMessage =
  | { type: 'data'; ptyId: string; text: string; replay?: boolean }
  | { type: 'resync'; ptyId: string; text: string }
  | { type: 'closed'; ptyId: string };

export interface FloorDeskSpec {
  seat: number;
  wing: string;
  label: string;
  x: number;
  y: number;
  pose: 'right' | 'back' | 'left' | 'front' | 'sit_r' | 'sit_l' | 'read';
  plateTop: number;
  plateLeft: number;
  catX: number;
  catY: number;
  lightX: number;
  lightY: number;
  kit?: string;
  kitX?: number;
  kitY?: number;
}

export interface DeskKitSpec {
  day: string;
  night: string;
  w: number;
  h: number;
}

export interface CafeStationSpec {
  id: string;
  kind: 'coffee' | 'fridge' | 'table' | 'sofa';
  x: number;
  y: number;
  pose: FloorDeskSpec['pose'];
}

export interface ServerRackSpec {
  src: string;
  x: number;
  y: number;
  frameW: number;
  frameH: number;
  frames: number;
  durationMs: number;
}

export interface DroneSpec {
  index: number;
  id: string;
  strip: string;
  icon: string;
  frameW: number;
  frameH: number;
  frames: number;
  landedFrame: number;
  hoverFrames: number[];
  durationMs: number;
  /** Works standing on the floor: the working loop plays without hover bob or hover pad while seated. */
  grounded?: boolean;
}

export interface FloorManifest {
  tileSize: number;
  widthTiles: number;
  heightTiles: number;
  nativeWidth: number;
  nativeHeight: number;
  navGrid: string[];
  maps: { day: string; night: string };
  props: {
    coffeeStatic: { src: string; x: number; y: number; w: number; h: number };
    coffeeAnim: {
      src: string;
      x: number;
      y: number;
      frameW: number;
      frameH: number;
      frames: number;
      durationMs: number;
    };
    fridgeOpen: { src: string; x: number; y: number; w: number; h: number };
    serverRack: ServerRackSpec;
    serverRacks?: ServerRackSpec[];
    kittyCat: {
      src: string;
      frameW: number;
      frameH: number;
      frames: number;
      durationMs: number;
      napX: number;
      napY: number;
    };
    entranceDoor: {
      src: string;
      x: number;
      y: number;
      frameW: number;
      frameH: number;
      frames: number;
      durationMs: number;
      spawnX: number;
      spawnY: number;
    };
    deskKits?: Record<string, DeskKitSpec>;
  };
  emotes: {
    waiting: string;
    zzz: string;
    background?: {
      src: string;
      frameW: number;
      frameH: number;
      frames: number;
      durationMs: number;
    };
  };
  desks: FloorDeskSpec[];
  cafeSpots: CafeStationSpec[];
  characters: Array<{
    index: number;
    name: string;
    gender: 'm' | 'f';
    poses: string;
    walk: string;
    bust: string;
  }>;
  drones?: DroneSpec[];
}

export interface SpawnAgentParams {
  name: string;
  engine: Engine;
  cwd: string;
  seat?: number;
  skin?: number;
  model?: string;
  extraArgs?: string[];
  noDefaults?: boolean;
}

export interface FleacircusApi {
  getSnapshot(): Promise<HubSnapshot>;
  restartHub(): Promise<void>;
  onHubEvent(cb: (msg: HubPushMessage) => void): () => void;
  spawnAgent(params: SpawnAgentParams): Promise<AgentRecord>;
  setAgentSkin(id: string, skin: number, onlyIfUnset?: boolean): Promise<AgentRecord | null>;
  setAgentSeat(id: string, seat: number): Promise<AgentRecord | null>;
  dismissWaiting(id: string): Promise<AgentRecord | null>;
  detachAgent(id: string): Promise<void>;
  reattachAgent(id: string): Promise<void>;
  killAgent(id: string): Promise<void>;
  listSessions(params?: {
    query?: string;
    includeLive?: boolean;
    limit?: number;
  }): Promise<SessionListResult>;
  resumeSession(params: {
    engine: Engine;
    sessionId: string;
    seat?: number;
  }): Promise<AgentRecord>;
  forgetSession(params: { engine: Engine; sessionId: string }): Promise<{ ok: boolean }>;
  unforgetSession(params: { engine: Engine; sessionId: string }): Promise<{ ok: boolean }>;
  listMail(params?: {
    agentId?: string;
    query?: string;
    limit?: number;
  }): Promise<MailListResult>;
  getSwarmWorkerDetail(workerId: string): Promise<SwarmWorkerDetail | null>;
  ptyAttach(ptyId: string): Promise<{ detached: boolean }>;
  ptyDetachView(ptyId: string): void;
  ptyWrite(ptyId: string, data: string): Promise<void>;
  ptyResize(ptyId: string, cols: number, rows: number): Promise<void>;
  onPtyEvent(cb: (msg: PtyPushMessage) => void): () => void;
  pickDirectory(defaultPath?: string): Promise<string | null>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
}
