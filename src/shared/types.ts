export const PROTOCOL_VERSION = 1;
export const DESK_CAPACITY = 18;

/**
 * Unified default auto-spawn seat order ranked by A* walking distance from the Café Archway
 * (248, 272) across the Option A floor (Open West Hall 0..11 + NE Quiet Room 12..17).
 * Matching spawn order to hot-desk café-return order keeps 2-8 agents clustered in the same
 * contiguous West Hall zone instead of spawning at the top and migrating south after one break.
 */
export const DEFAULT_SEAT_ORDER: readonly number[] = [
  8, 11, 7, 10, 5, 6, 4, 9, 2, 12, 1, 3, 13, 15, 0, 14, 16, 17,
] as const;

export type Engine = 'claude' | 'agy' | 'pi' | 'omp' | 'vibe';
export const ENGINES: readonly Engine[] = ['claude', 'agy', 'pi', 'omp', 'vibe'] as const;

/** Built-in default approval/trust CLI flags per engine (overridable via `~/.config/fleacircus/config.json`). */
export const BUILTIN_DEFAULT_ARGS: Readonly<Record<Engine, readonly string[]>> = {
  claude: ['--dangerously-skip-permissions'],
  agy: ['--dangerously-skip-permissions'],
  vibe: ['--smart-approve'],
  pi: ['--approve'],
  omp: ['--approval-mode=yolo'],
};

export type AgentState = 'spawning' | 'working' | 'waiting' | 'idle' | 'exited';
export type MailKind = 'mail' | 'fyi';

export interface AgentRecord {
  id: string;
  name: string;
  engine: Engine;
  model?: string | null;
  cwd: string;
  seat: number;
  skin?: number | null;
  state: AgentState;
  atPrompt: boolean;
  detached: boolean;
  pid: number | null;
  sessionId?: string | null;
  extraArgs?: string[];
  ptydPid?: number | null;
  createdAt: number;
  updatedAt: number;
  /** Timestamp of the most recent `state` transition (never bumped by detach/seat/model updates). */
  stateChangedAt: number;
  /** Oldest-first list of live peer agent IDs this agent is currently waiting on. */
  waitingOn: string[];
  /** Ephemeral live hook-driven activity label (in-memory in hub, not persisted to SQLite). */
  activity?: string | null;
  /** Ephemeral flag set when the last `turn_end` stopped with background tasks/subagents active. */
  backgroundActive?: boolean;
  /** Ephemeral reason idle wake was most recently skipped (in-memory in hub, not persisted). */
  wakeBlockedReason?: string | null;
  /** Ephemeral live session/window title from PTY OSC 0/2 (in-memory in hub, not persisted). */
  sessionTitle?: string | null;
}

export interface MailRecord {
  id: number;
  fromId: string;
  toId: string;
  kind: MailKind;
  replyTo?: number | null;
  body: string;
  readAt: number | null;
  createdAt: number;
}

export interface MailListResult {
  mails: MailRecord[];
  total: number;
}

export interface EventRecord {
  id: number;
  ts: number;
  kind: string;
  agentId: string | null;
  payload: Record<string, unknown>;
}

export interface SessionRecord {
  engine: Engine;
  sessionId: string;
  agentId: string;
  agentName: string;
  skin: number | null;
  cwd: string;
  extraArgs: string[];
  title: string | null;
  firstPrompt: string | null;
  turns: number;
  startedAt: number;
  lastActiveAt: number;
  hiddenAt: number | null;
  /** Derived at list time: true when `cwd` no longer exists on disk. */
  missingCwd?: boolean;
  /** Derived at list time: currently live agent ID running this exact session, if any. */
  liveAgentId?: string | null;
  /** Derived at list time: live agent state when `liveAgentId` is set. */
  liveAgentState?: AgentState | null;
  /** Derived at list time: live agent ID holding `agentId` with a different session, if any. */
  nameConflictAgentId?: string | null;
}

export interface SessionListResult {
  sessions: SessionRecord[];
  total: number;
}

export interface PtyInfo {
  ptyId: string;
  pid: number;
  cols: number;
  rows: number;
  detached: boolean;
  alive: boolean;
  lastActivityAt: number;
  /** Latest normalized OSC 0/2 terminal title emitted by the child, or null if unset. */
  title?: string | null;
  /** True when the child currently has DEC private mode 2004 (bracketed paste) enabled. */
  bracketedPaste?: boolean;
}

export type HookEventKind =
  | 'session_start'
  | 'session_end'
  | 'prompt_submit'
  | 'tool_start'
  | 'tool_end'
  | 'permission_prompt'
  | 'idle_prompt'
  | 'turn_end'
  | 'state_update'
  | 'mail_ack'
  | 'orientation_ack'
  | 'subagent_start'
  | 'subagent_activity'
  | 'subagent_stop';

export type StopReason = 'normal' | 'cancelled' | 'error';

export interface HookPayload {
  agentId: string;
  engine: Engine;
  event: HookEventKind;
  tool?: string;
  detail?: string;
  source?: string;
  model?: string;
  sessionId?: string;
  /** Optional orientation dedupe key (e.g. `${sessionId}#cp:${step}` after agy compaction); falls back to `sessionId`. */
  orientationKey?: string;
  stopHookActive?: boolean;
  deliveryToken?: string;
  /** Tail (<= 2 KB) of the final assistant message on `turn_end` for idle-vs-waiting classification. */
  lastText?: string;
  /** Normalized reason a turn ended (`normal`, `cancelled`, or `error`). */
  stopReason?: StopReason;
  /** True when `turn_end` stopped while background tasks/subagents are still running. */
  backgroundActive?: boolean;
  /** True when an engine state feed reports an active tool/permission confirmation dialog. */
  confirmationPending?: boolean;
  /** Optional structured conversation title reported directly by an engine hook (e.g. agy). */
  title?: string;
  /** Optional first-line user prompt preview (<= 200 chars) captured on turn start. */
  promptPreview?: string;
  /** Child conversation/agent ID for `subagent_*` events (distinct from parent's `sessionId`). */
  subagentId?: string;
  /** Parent session/conversation ID owning this subagent (e.g. `rootConversationId` or `sender=<uuid>`). */
  parentSessionId?: string;
  /** Optional child transcript path on disk for activity/role/detail reading. */
  transcriptPath?: string;
  /** Optional display role/type hint reported directly by an engine hook (e.g. Claude `agent_type`). */
  subagentRole?: string;
  /** Optional display name hint reported directly by an engine hook. */
  subagentName?: string;
  /** Optional worker state hint for `subagent_*` events (e.g. `TeammateIdle` -> `'waiting'`, `PreToolUse` -> `'working'`). */
  subagentState?: SwarmWorkerState;
  /** Optional workspace isolation mode for `subagent_*` events (e.g. `'worktree'`). */
  subagentWorkspaceMode?: string;
  /** Optional team name for `subagent_*` events (e.g. Claude Agent Teams `team_name`). */
  subagentTeam?: string;
  /** Active running subagent IDs reported on parent `turn_end` (e.g. Claude `Stop.background_tasks`). */
  activeSubagentIds?: string[];
}

export interface HookReply {
  ok: boolean;
  unreadCount: number;
  inlineMail?: string;
  mailCount?: number;
  deliveryToken?: string;
  orientation?: string;
}

export interface HubHealth {
  ok: boolean;
  pid: number;
  ptydConnected: boolean;
  ptydVersion: number | null;
  agentCount: number;
  deskCapacity: number;
}

export type SwarmWorkerKind = 'swarm' | 'subagent';
export type SwarmWorkerState = 'working' | 'waiting';

export interface SwarmWorkerRecord {
  id: string;
  kind: SwarmWorkerKind;
  engine: Engine;
  parentAgentId: string;
  name: string;
  role: string;
  model: string | null;
  conversationId: string;
  workspaceMode: string | null;
  phase: string;
  wakeMode: string;
  state: SwarmWorkerState;
  activity: string | null;
  droneIndex: number;
  boardSeq: number;
  hasBoard: boolean;
  updatedAt: number;
}

export interface SwarmTranscriptStep {
  stepIndex: number;
  kind: 'system' | 'tool' | 'result' | 'reply' | 'board' | 'wait' | 'error';
  label: string;
  text: string;
  code?: string | null;
  timestamp?: string | null;
}

export interface SwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  kind?: string;
  channel?: string;
}

export interface SwarmWorkerDetail {
  worker: SwarmWorkerRecord;
  swarmTitle: string;
  steps: SwarmTranscriptStep[];
  board: SwarmBoardMessage[];
  truncatedTranscript: boolean;
}

export interface HubSnapshot {
  agents: AgentRecord[];
  unreadByAgent: Record<string, number>;
  health: HubHealth;
  swarmWorkers?: SwarmWorkerRecord[];
  /** Active per-engine default CLI flags (built-ins overlaid with `~/.config/fleacircus/config.json`). */
  defaultArgs?: Partial<Record<Engine, string[]>>;
}
