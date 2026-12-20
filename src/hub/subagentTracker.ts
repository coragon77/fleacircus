import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentRecord,
  Engine,
  HookPayload,
  SwarmTranscriptStep,
  SwarmWorkerDetail,
  SwarmWorkerRecord,
  SwarmWorkerState,
} from '../shared/types.js';
import { formatToolActivity, truncateActivity } from './hooks.js';
import {
  ACTIVITY_TAIL_BYTES,
  DETAIL_TRANSCRIPT_TAIL_BYTES,
  DRONE_COUNT,
  MAX_DETAIL_STEPS,
  asNonEmptyString,
  chooseFreeDroneIndex,
  extractActivityFromTranscriptText,
  isSafeId,
  normalizeToolName,
  parseJsonLines,
  parseMembersJson,
  readFileTail,
  safeStat,
  statKey,
  toTranscriptStep,
  truncateText,
  unquoteJsonString,
} from './swarmWatcher.js';

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_SHOW_DELAY_MS = 1_500;
const DEFAULT_ORPHAN_TTL_MS = 5 * 60_000;
const DEFAULT_PARENT_STOP_GRACE_MS = 10_000;
const DEFAULT_MAX_ENTRIES = 64;
const PARENT_CORRELATION_TAIL_BYTES = 2 * 1024 * 1024;
const MEMBERS_MAX_BYTES = 512 * 1024;
const MAX_SUBAGENT_NAME_LEN = 40;
const TRACKED_ID_RE = /^[A-Za-z0-9._:@-]+$/;
const IMPLICIT_SESSION_TEAM_RE = /^session-[0-9a-f]{8}$/i;
const CREATED_SUBAGENT_JSON_RE = /Created the following subagent:\s*(\{[\s\S]*?\})/;
const CREATED_CONVERSATION_ID_RE = /"conversationId"\s*:\s*"([^"]+)"/;

export interface SubagentMetadata {
  name?: string | null;
  role?: string | null;
  model?: string | null;
  workspaceMode?: string | null;
  teamName?: string | null;
  isTeammate?: boolean;
  finished?: boolean;
}

export interface SubagentActivityResult {
  activity: string | null;
  model?: string | null;
  state?: SwarmWorkerState;
  finished?: boolean;
  mtimeMs: number;
}

export interface SubagentTranscriptResult {
  steps: SwarmTranscriptStep[];
  truncated: boolean;
}

export interface TrackedSubagentEntry {
  id: string;
  engine: Engine;
  parentAgentId: string;
  parentSessionId: string | null;
  subagentId: string;
  transcriptPath: string | null;
  name: string;
  role: string;
  model: string | null;
  workspaceMode: string | null;
  teamName: string | null;
  isTeammate: boolean;
  state: SwarmWorkerState;
  activity: string | null;
  hookActivity: string | null;
  hookActivityAt: number;
  droneIndex: number | null;
  visible: boolean;
  startedAt: number;
  lastHookAt: number;
  lastActivityMtimeMs: number;
  updatedAt: number;
  metadataResolved: boolean;
}

export interface SubagentEngineAdapter {
  readonly engine: Engine;
  /** Return true to exclude (e.g. agy skips known/historical swarm members from members.json). */
  isExternalWorker?(entry: TrackedSubagentEntry): boolean;
  /** Stat-cached live activity label (+ optional resolved model/state) from disk/transcript. */
  readActivity(entry: TrackedSubagentEntry): SubagentActivityResult;
  /** Optional parent-side enrichment (e.g. agy invoke_subagent Role/TypeName/Model/Workspace). */
  resolveMetadata?(entry: TrackedSubagentEntry): SubagentMetadata | null;
  /** Transcript steps for the read-only `swarm.detail` viewer panel. */
  readTranscript(entry: TrackedSubagentEntry, maxSteps: number): SubagentTranscriptResult;
  /** Optional cache pruning hook called on tracker refreshes. */
  pruneCaches?(entries: readonly TrackedSubagentEntry[]): void;
}

export interface SubagentTrackerOptions {
  onChange: (workers: SwarmWorkerRecord[]) => void;
  getSwarmConversationIds?: () => ReadonlySet<string>;
  getUsedDroneIndices?: (parentAgentId: string) => ReadonlySet<number>;
  isParentActive?: (parentAgentId: string) => boolean;
  adapters?: readonly SubagentEngineAdapter[];
  pollIntervalMs?: number;
  showDelayMs?: number;
  orphanTtlMs?: number;
  parentStopGraceMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface CachedEntry<T> {
  key: string;
  value: T;
}

interface RawTranscriptLine {
  step_index?: unknown;
  type?: unknown;
  model?: unknown;
  content?: unknown;
  tool_calls?: unknown;
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function normalizeModel(raw: unknown): string | null {
  const s = asNonEmptyString(raw);
  if (!s || s === 'auto' || s === 'inherit') return null;
  return s;
}

function extractCreatedConversationId(content: unknown): string | null {
  if (typeof content !== 'string' || !content.includes('Created the following subagent:')) {
    return null;
  }
  const blockMatch = CREATED_SUBAGENT_JSON_RE.exec(content);
  if (blockMatch?.[1]) {
    try {
      const parsed: unknown = JSON.parse(blockMatch[1]);
      if (parsed && typeof parsed === 'object') {
        const cid = asNonEmptyString((parsed as Record<string, unknown>).conversationId);
        if (cid) return cid;
      }
    } catch {
      /* fall through to regex */
    }
  }
  const idMatch = CREATED_CONVERSATION_ID_RE.exec(content);
  return asNonEmptyString(idMatch?.[1]);
}

function extractModelFromTranscriptText(text: string): string | null {
  const entries = parseJsonLines(text);
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as RawTranscriptLine;
    if (entry.type !== 'PLANNER_RESPONSE') continue;
    const model = normalizeModel(entry.model);
    if (model) return model;
  }
  return null;
}

/**
 * Correlate `invoke_subagent` tool calls in a parent agy `transcript.jsonl` with their
 * positional `GENERIC` response steps (`Created the following subagent: { conversationId }`).
 */
export function parseAgySubagentCorrelations(text: string): Map<string, SubagentMetadata> {
  const map = new Map<string, SubagentMetadata>();
  const rawEntries = parseJsonLines(text);
  const byStepIndex = new Map<number, RawTranscriptLine>();
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as RawTranscriptLine;
    if (typeof entry.step_index === 'number' && Number.isInteger(entry.step_index)) {
      byStepIndex.set(entry.step_index, entry);
    }
  }

  for (let i = 0; i < rawEntries.length; i++) {
    const raw = rawEntries[i];
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as RawTranscriptLine;
    if (entry.type !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;

    const planStepIndex =
      typeof entry.step_index === 'number' && Number.isInteger(entry.step_index)
        ? entry.step_index
        : null;

    for (let j = 0; j < entry.tool_calls.length; j++) {
      const rawCall = entry.tool_calls[j];
      if (!rawCall || typeof rawCall !== 'object') continue;
      const call = rawCall as { name?: unknown; args?: unknown };
      const rawName = asNonEmptyString(call.name);
      if (!rawName || normalizeToolName(rawName).toLowerCase() !== 'invoke_subagent') continue;

      const respEntry =
        planStepIndex !== null
          ? byStepIndex.get(planStepIndex + 1 + j)
          : (rawEntries[i + 1 + j] as RawTranscriptLine | undefined);
      if (!respEntry || respEntry.type !== 'GENERIC') continue;

      const childConvId = extractCreatedConversationId(respEntry.content);
      if (!childConvId) continue;

      const args =
        call.args && typeof call.args === 'object' ? (call.args as Record<string, unknown>) : null;
      const role = args ? unquoteJsonString(args.Role) : '';
      const typeName = args ? unquoteJsonString(args.TypeName) : '';
      const model = args ? normalizeModel(unquoteJsonString(args.Model)) : null;
      const workspace = args ? unquoteJsonString(args.Workspace) : '';

      map.set(childConvId, {
        name: role ? truncateText(role, MAX_SUBAGENT_NAME_LEN) : null,
        role: typeName || null,
        model,
        workspaceMode: workspace || null,
      });
    }
  }
  return map;
}

export interface AgySubagentAdapterOptions {
  appDataDir?: string;
}

/**
 * Read-only Antigravity (`agy`) subagent adapter:
 * - excludes all known/historical swarm members (incl. coordinator/killed) via `members.json`,
 * - correlates `invoke_subagent` `Role`/`TypeName`/`Model`/`Workspace` from parent transcript,
 * - tails child `transcript.jsonl` for activity labels, resolved model, and viewer steps.
 */
export function createAgySubagentAdapter(
  opts: AgySubagentAdapterOptions = {},
): SubagentEngineAdapter {
  const appDataDir =
    opts.appDataDir ||
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity-cli');

  const membersCache = new Map<string, CachedEntry<Set<string> | null>>();
  const correlationCache = new Map<string, CachedEntry<Map<string, SubagentMetadata>>>();
  const activityCache = new Map<string, CachedEntry<SubagentActivityResult>>();

  function resolveChildTranscriptPath(entry: TrackedSubagentEntry): string | null {
    if (entry.transcriptPath && safeStat(entry.transcriptPath)) {
      return entry.transcriptPath;
    }
    if (isSafeId(entry.subagentId)) {
      const candidate = join(
        appDataDir,
        'brain',
        entry.subagentId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      if (safeStat(candidate)) return candidate;
    }
    return null;
  }

  function readSwarmMemberIdsCached(membersPath: string): Set<string> | null {
    const stat = safeStat(membersPath);
    if (!stat) {
      membersCache.delete(membersPath);
      return null;
    }
    const key = statKey(stat);
    const cached = membersCache.get(membersPath);
    if (cached && cached.key === key) {
      return cached.value;
    }
    const read = readFileTail(membersPath, MEMBERS_MAX_BYTES, stat);
    const parsed = read ? parseMembersJson(read.text, stat.mtimeMs) : null;
    let ids: Set<string> | null = null;
    if (parsed) {
      ids = new Set<string>();
      for (const { raw } of parsed.members) {
        const cid = asNonEmptyString(raw.conversation_id);
        if (cid) ids.add(cid);
      }
    }
    membersCache.set(membersPath, { key, value: ids });
    return ids;
  }

  function readCorrelationsCached(parentTranscriptPath: string): Map<string, SubagentMetadata> {
    const stat = safeStat(parentTranscriptPath);
    if (!stat) {
      correlationCache.delete(parentTranscriptPath);
      return new Map();
    }
    const key = statKey(stat);
    const cached = correlationCache.get(parentTranscriptPath);
    if (cached && cached.key === key) {
      return cached.value;
    }
    const read = readFileTail(parentTranscriptPath, PARENT_CORRELATION_TAIL_BYTES, stat);
    const parsed = read
      ? parseAgySubagentCorrelations(read.text)
      : new Map<string, SubagentMetadata>();
    correlationCache.set(parentTranscriptPath, { key, value: parsed });
    return parsed;
  }

  function pruneMap<T>(cache: Map<string, CachedEntry<T>>, keep: Set<string>): void {
    for (const k of [...cache.keys()]) {
      if (!keep.has(k)) cache.delete(k);
    }
  }

  return {
    engine: 'agy',

    isExternalWorker(entry) {
      if (!isSafeId(entry.parentSessionId)) return false;
      const membersPath = join(
        appDataDir,
        'brain',
        entry.parentSessionId,
        '.system_generated',
        'swarm',
        'members.json',
      );
      const ids = readSwarmMemberIdsCached(membersPath);
      return Boolean(ids?.has(entry.subagentId));
    },

    resolveMetadata(entry) {
      if (!isSafeId(entry.parentSessionId)) return null;
      const parentTranscriptPath = join(
        appDataDir,
        'brain',
        entry.parentSessionId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      const map = readCorrelationsCached(parentTranscriptPath);
      return map.get(entry.subagentId) ?? null;
    },

    readActivity(entry) {
      const transcriptPath = resolveChildTranscriptPath(entry);
      if (!transcriptPath) {
        return { activity: null, model: null, state: 'working', mtimeMs: 0 };
      }
      const stat = safeStat(transcriptPath);
      if (!stat) {
        activityCache.delete(transcriptPath);
        return { activity: null, model: null, state: 'working', mtimeMs: 0 };
      }
      const key = statKey(stat);
      const cached = activityCache.get(transcriptPath);
      if (cached && cached.key === key) {
        return cached.value;
      }
      const read = readFileTail(transcriptPath, ACTIVITY_TAIL_BYTES, stat);
      const result: SubagentActivityResult = {
        activity: read ? extractActivityFromTranscriptText(read.text) : null,
        model: read ? extractModelFromTranscriptText(read.text) : null,
        state: 'working',
        mtimeMs: stat.mtimeMs,
      };
      activityCache.set(transcriptPath, { key, value: result });
      return result;
    },

    readTranscript(entry, maxSteps) {
      const transcriptPath = resolveChildTranscriptPath(entry);
      if (!transcriptPath) {
        return { steps: [], truncated: false };
      }
      const tail = readFileTail(transcriptPath, DETAIL_TRANSCRIPT_TAIL_BYTES);
      if (!tail) {
        return { steps: [], truncated: false };
      }
      const parsedLines = parseJsonLines(tail.text);
      const allSteps: SwarmTranscriptStep[] = [];
      for (let i = 0; i < parsedLines.length; i++) {
        const step = toTranscriptStep(parsedLines[i], i);
        if (step) allSteps.push(step);
      }
      const truncated = tail.truncated || allSteps.length > maxSteps;
      const steps =
        allSteps.length > maxSteps ? allSteps.slice(allSteps.length - maxSteps) : allSteps;
      return { steps, truncated };
    },

    pruneCaches(entries) {
      const keepMembers = new Set<string>();
      const keepParents = new Set<string>();
      const keepChildren = new Set<string>();
      for (const entry of entries) {
        if (entry.engine !== 'agy') continue;
        if (isSafeId(entry.parentSessionId)) {
          keepMembers.add(
            join(
              appDataDir,
              'brain',
              entry.parentSessionId,
              '.system_generated',
              'swarm',
              'members.json',
            ),
          );
          keepParents.add(
            join(
              appDataDir,
              'brain',
              entry.parentSessionId,
              '.system_generated',
              'logs',
              'transcript.jsonl',
            ),
          );
        }
        const childPath = resolveChildTranscriptPath(entry);
        if (childPath) keepChildren.add(childPath);
      }
      pruneMap(membersCache, keepMembers);
      pruneMap(correlationCache, keepParents);
      pruneMap(activityCache, keepChildren);
    },
  };
}

function buildWorkerRecord(entry: TrackedSubagentEntry): SwarmWorkerRecord {
  return {
    id: entry.id,
    kind: 'subagent',
    engine: entry.engine,
    parentAgentId: entry.parentAgentId,
    name: entry.name,
    role: entry.role,
    model: entry.model,
    conversationId: entry.subagentId,
    workspaceMode: entry.workspaceMode,
    phase: entry.state === 'waiting' ? 'IDLE' : 'RUNNING',
    wakeMode: entry.state === 'waiting' ? 'waiting' : 'working',
    state: entry.state,
    activity: entry.activity,
    droneIndex: entry.droneIndex ?? 0,
    boardSeq: 0,
    hasBoard: false,
    updatedAt: Math.floor(entry.updatedAt),
  };
}

function buildSignature(workers: SwarmWorkerRecord[]): string {
  return JSON.stringify(
    workers.map((w) => ({
      id: w.id,
      engine: w.engine,
      parentAgentId: w.parentAgentId,
      name: w.name,
      role: w.role,
      model: w.model,
      conversationId: w.conversationId,
      workspaceMode: w.workspaceMode,
      phase: w.phase,
      state: w.state,
      activity: w.activity,
      droneIndex: w.droneIndex,
    })),
  );
}

/**
 * Pluggable tracker for non-PTY subagents reported via strictly isolated `subagent_*` hooks.
 * Debounces short-lived probes, dedupes against SwarmWatcher/adapter external workers, refreshes
 * live transcript activity on a stat-cached poll, and expires orphaned entries cleanly.
 */
export class SubagentTracker {
  private readonly adapters = new Map<Engine, SubagentEngineAdapter>();
  private readonly entries = new Map<string, TrackedSubagentEntry>();
  private readonly appearTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly droneNextIdx = new Map<string, number>();
  private readonly pollIntervalMs: number;
  private readonly showDelayMs: number;
  private readonly orphanTtlMs: number;
  private readonly parentStopGraceMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastSignature = '[]';

  constructor(private readonly opts: SubagentTrackerOptions) {
    for (const adapter of opts.adapters ?? []) {
      this.adapters.set(adapter.engine, adapter);
    }
    this.pollIntervalMs =
      opts.pollIntervalMs !== undefined ? opts.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
    this.showDelayMs = opts.showDelayMs !== undefined ? opts.showDelayMs : DEFAULT_SHOW_DELAY_MS;
    this.orphanTtlMs = opts.orphanTtlMs !== undefined ? opts.orphanTtlMs : DEFAULT_ORPHAN_TTL_MS;
    this.parentStopGraceMs =
      opts.parentStopGraceMs !== undefined ? opts.parentStopGraceMs : DEFAULT_PARENT_STOP_GRACE_MS;
    this.maxEntries = opts.maxEntries !== undefined ? opts.maxEntries : DEFAULT_MAX_ENTRIES;
    this.now = opts.now ?? Date.now;
  }

  registerAdapter(adapter: SubagentEngineAdapter): void {
    this.adapters.set(adapter.engine, adapter);
  }

  start(): void {
    if (this.timer || this.pollIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.refreshNow();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const t of this.appearTimers.values()) {
      clearTimeout(t);
    }
    this.appearTimers.clear();
  }

  listWorkers(): SwarmWorkerRecord[] {
    const out: SwarmWorkerRecord[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.visible) continue;
      out.push(buildWorkerRecord(entry));
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  /** Return drone indices currently occupied by visible subagents for `parentAgentId`. */
  getUsedDroneIndices(parentAgentId: string): Set<number> {
    const out = new Set<number>();
    for (const entry of this.entries.values()) {
      if (entry.visible && entry.parentAgentId === parentAgentId && entry.droneIndex !== null) {
        out.add(entry.droneIndex);
      }
    }
    return out;
  }

  handleHookEvent(parentAgent: AgentRecord, payload: HookPayload): void {
    const subagentId = asNonEmptyString(payload.subagentId);
    if (!subagentId || !TRACKED_ID_RE.test(subagentId)) return;

    const id = `subagent:${parentAgent.id}:${subagentId}`;
    const adapter = this.adapters.get(parentAgent.engine);

    if (payload.event === 'subagent_stop') {
      const existing = this.entries.get(id);
      if (!existing) return;
      if (payload.stopReason === 'error') {
        this.deleteEntry(id, true);
        return;
      }
      const stopTranscriptPath = asNonEmptyString(payload.transcriptPath);
      if (stopTranscriptPath) existing.transcriptPath = stopTranscriptPath;
      const meta = adapter?.resolveMetadata?.(existing);
      this.applyMetadata(existing, meta);
      const isTeammate = existing.isTeammate || Boolean(existing.teamName);
      if (isTeammate && meta?.finished !== true) {
        const nowMs = this.now();
        existing.isTeammate = true;
        existing.state = 'waiting';
        existing.activity = 'Idle';
        existing.hookActivity = 'Idle';
        existing.hookActivityAt = nowMs;
        existing.lastHookAt = nowMs;
        existing.updatedAt = Math.max(existing.updatedAt, nowMs);
        if (existing.visible) {
          this.emitIfChanged();
        }
        return;
      }
      this.deleteEntry(id, true);
      return;
    }

    if (payload.event !== 'subagent_start' && payload.event !== 'subagent_activity') {
      return;
    }

    const swarmIds = this.opts.getSwarmConversationIds?.();
    if (swarmIds?.has(subagentId)) {
      this.deleteEntry(id, true);
      return;
    }

    const nowMs = this.now();
    const parentSessionId =
      asNonEmptyString(payload.parentSessionId) ?? asNonEmptyString(parentAgent.sessionId);
    const transcriptPath = asNonEmptyString(payload.transcriptPath);
    const hookModel = normalizeModel(payload.model);
    const hookRole = asNonEmptyString(payload.subagentRole);
    const hookName = asNonEmptyString(payload.subagentName);
    const hookWorkspaceMode = asNonEmptyString(payload.subagentWorkspaceMode);
    const hookTeam = asNonEmptyString(payload.subagentTeam);
    const hookState: SwarmWorkerState | null =
      payload.subagentState === 'working' || payload.subagentState === 'waiting'
        ? payload.subagentState
        : null;

    let entry = this.entries.get(id);
    if (!entry) {
      entry = {
        id,
        engine: parentAgent.engine,
        parentAgentId: parentAgent.id,
        parentSessionId,
        subagentId,
        transcriptPath,
        name: hookName ? truncateText(hookName, MAX_SUBAGENT_NAME_LEN) : shortId(subagentId),
        role: hookRole ?? 'subagent',
        model: hookModel,
        workspaceMode: hookWorkspaceMode,
        teamName: hookTeam,
        isTeammate: Boolean(hookTeam) || hookState === 'waiting',
        state: hookState ?? 'working',
        activity: null,
        hookActivity: null,
        hookActivityAt: 0,
        droneIndex: null,
        visible: false,
        startedAt: nowMs,
        lastHookAt: nowMs,
        lastActivityMtimeMs: 0,
        updatedAt: nowMs,
        metadataResolved: Boolean(hookName),
      };

      if (adapter?.isExternalWorker?.(entry)) {
        return;
      }

      this.entries.set(id, entry);
      if (this.enforceMaxEntries()) {
        this.emitIfChanged();
      }
    } else {
      entry.lastHookAt = nowMs;
      entry.updatedAt = Math.max(entry.updatedAt, nowMs);
      if (parentSessionId && !entry.parentSessionId) entry.parentSessionId = parentSessionId;
      if (transcriptPath) entry.transcriptPath = transcriptPath;
      if (hookModel) entry.model = hookModel;
      if (hookName) {
        entry.name = truncateText(hookName, MAX_SUBAGENT_NAME_LEN);
        entry.metadataResolved = true;
      }
      if (hookRole && (hookRole !== 'teammate' || entry.role === 'subagent')) {
        entry.role = hookRole;
      }
      if (hookWorkspaceMode) entry.workspaceMode = hookWorkspaceMode;
      if (hookTeam) {
        entry.teamName = hookTeam;
        entry.isTeammate = true;
      }
      if (hookState) {
        entry.state = hookState;
        if (hookState === 'waiting') {
          entry.isTeammate = true;
        } else if (hookState === 'working' && entry.hookActivity === 'Idle') {
          entry.hookActivity = null;
        }
      }

      if (adapter?.isExternalWorker?.(entry)) {
        this.deleteEntry(id, true);
        return;
      }
    }

    if (payload.event === 'subagent_activity') {
      const toolName = asNonEmptyString(payload.tool);
      const detailText = asNonEmptyString(payload.detail);
      if (toolName) {
        const fastLabel = formatToolActivity(toolName, detailText ?? undefined);
        entry.hookActivity = fastLabel;
        entry.hookActivityAt = nowMs;
        entry.activity = fastLabel;
        entry.updatedAt = nowMs;
      } else if (detailText) {
        const fastLabel = truncateActivity(detailText);
        entry.hookActivity = fastLabel;
        entry.hookActivityAt = nowMs;
        entry.activity = fastLabel;
        entry.updatedAt = nowMs;
      }
    }

    if (entry.visible) {
      const { finished } = this.applyAdapterRefresh(entry, adapter);
      if (finished) {
        this.deleteEntry(id, true);
        return;
      }
      this.emitIfChanged();
      return;
    }

    if (!this.appearTimers.has(id)) {
      if (this.showDelayMs <= 0) {
        this.promoteEntry(id);
      } else {
        const timer = setTimeout(() => {
          this.appearTimers.delete(id);
          this.promoteEntry(id);
        }, this.showDelayMs);
        timer.unref?.();
        this.appearTimers.set(id, timer);
      }
    }
  }

  /** Drop all pending and visible subagents owned by `parentAgentId`. */
  removeParent(parentAgentId: string, notify = true): boolean {
    let removedAny = false;
    for (const [id, entry] of [...this.entries.entries()]) {
      if (entry.parentAgentId === parentAgentId) {
        if (this.deleteEntry(id, false)) removedAny = true;
      }
    }
    this.droneNextIdx.delete(parentAgentId);
    if (removedAny && notify) {
      this.emitIfChanged();
    }
    return removedAny;
  }

  /** Drop any tracked subagent whose conversationId matches an external swarm worker. */
  pruneExternal(swarmIds?: ReadonlySet<string>, notify = true): boolean {
    const activeSwarm = swarmIds ?? this.opts.getSwarmConversationIds?.();
    let removedAny = false;
    for (const [id, entry] of [...this.entries.entries()]) {
      const adapter = this.adapters.get(entry.engine);
      if (activeSwarm?.has(entry.subagentId) || adapter?.isExternalWorker?.(entry)) {
        if (this.deleteEntry(id, false)) removedAny = true;
      }
    }
    if (removedAny && notify) {
      this.emitIfChanged();
    }
    return removedAny;
  }

  /**
   * Reconcile tracked subagents when a parent reports its active background subagent IDs
   * on `Stop`. Reaps orphaned non-teammate subagents confirmed `finished: true` via metadata
   * or stale past the grace window, while preserving active background subagents and parked teammates.
   */
  reconcileParentStop(parentAgentId: string, activeSubagentIds: readonly string[]): boolean {
    const activeSet = new Set(activeSubagentIds);
    const nowMs = this.now();
    let removedVisible = false;

    for (const [id, entry] of [...this.entries.entries()]) {
      if (entry.parentAgentId !== parentAgentId) continue;
      if (activeSet.has(entry.subagentId)) continue;

      const adapter = this.adapters.get(entry.engine);
      const meta = adapter?.resolveMetadata?.(entry);
      this.applyMetadata(entry, meta);
      const act = adapter?.readActivity(entry);
      if (act && act.mtimeMs > entry.lastActivityMtimeMs) {
        entry.lastActivityMtimeMs = act.mtimeMs;
      }
      if (act?.state) {
        entry.state = act.state;
        if (entry.isTeammate && entry.state === 'waiting') {
          entry.activity = 'Idle';
        }
      }

      if (meta?.finished === true || act?.finished === true) {
        if (this.deleteEntry(id, false)) removedVisible = true;
        continue;
      }

      // Teammates never appear in Stop.background_tasks activeSubagentIds (type === 'teammate'
      // uses a random task id), so exempt them from the non-teammate grace reap.
      if (entry.isTeammate || Boolean(entry.teamName)) {
        continue;
      }

      const lastSeen = Math.max(entry.lastHookAt, entry.lastActivityMtimeMs);
      if (nowMs - lastSeen >= this.parentStopGraceMs) {
        if (this.deleteEntry(id, false)) removedVisible = true;
      }
    }

    this.emitIfChanged();
    return removedVisible;
  }

  refreshNow(): SwarmWorkerRecord[] {
    const nowMs = this.now();
    const swarmIds = this.opts.getSwarmConversationIds?.();

    for (const [id, entry] of [...this.entries.entries()]) {
      if (this.opts.isParentActive && !this.opts.isParentActive(entry.parentAgentId)) {
        this.deleteEntry(id, false);
        continue;
      }
      const adapter = this.adapters.get(entry.engine);
      if (swarmIds?.has(entry.subagentId) || adapter?.isExternalWorker?.(entry)) {
        this.deleteEntry(id, false);
        continue;
      }

      const { finished } = this.applyAdapterRefresh(entry, adapter);
      if (finished) {
        this.deleteEntry(id, false);
        continue;
      }

      const isParkedTeammate =
        entry.state === 'waiting' && (entry.isTeammate || Boolean(entry.teamName));
      const lastSeen = Math.max(entry.lastHookAt, entry.lastActivityMtimeMs);
      if (!isParkedTeammate && nowMs - lastSeen > this.orphanTtlMs) {
        this.deleteEntry(id, false);
      }
    }

    const activeParents = new Set<string>();
    for (const entry of this.entries.values()) activeParents.add(entry.parentAgentId);
    for (const parentId of [...this.droneNextIdx.keys()]) {
      if (!activeParents.has(parentId)) this.droneNextIdx.delete(parentId);
    }

    const allEntries = [...this.entries.values()];
    for (const adapter of this.adapters.values()) {
      adapter.pruneCaches?.(allEntries);
    }

    this.emitIfChanged();
    return this.listWorkers();
  }

  getWorkerDetail(workerId: string): SwarmWorkerDetail | null {
    const entry = this.entries.get(workerId);
    if (!entry || !entry.visible) return null;
    const adapter = this.adapters.get(entry.engine);
    const transcript = adapter
      ? adapter.readTranscript(entry, MAX_DETAIL_STEPS)
      : { steps: [], truncated: false };
    const swarmTitle =
      entry.teamName && !IMPLICIT_SESSION_TEAM_RE.test(entry.teamName)
        ? `Team ${entry.teamName}`
        : '';
    return {
      worker: buildWorkerRecord(entry),
      swarmTitle,
      steps: transcript.steps,
      board: [],
      truncatedTranscript: transcript.truncated,
    };
  }

  private promoteEntry(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.visible) return;
    if (this.opts.isParentActive && !this.opts.isParentActive(entry.parentAgentId)) {
      this.deleteEntry(id, false);
      return;
    }
    const swarmIds = this.opts.getSwarmConversationIds?.();
    const adapter = this.adapters.get(entry.engine);
    if (swarmIds?.has(entry.subagentId) || adapter?.isExternalWorker?.(entry)) {
      this.deleteEntry(id, false);
      return;
    }
    const { finished } = this.applyAdapterRefresh(entry, adapter);
    if (finished) {
      this.deleteEntry(id, false);
      return;
    }
    entry.droneIndex = this.assignDroneIndex(entry.parentAgentId);
    entry.visible = true;
    this.emitIfChanged();
  }

  private assignDroneIndex(parentAgentId: string): number {
    const used = this.getUsedDroneIndices(parentAgentId);
    const externalUsed = this.opts.getUsedDroneIndices?.(parentAgentId);
    if (externalUsed) {
      for (const idx of externalUsed) used.add(idx);
    }
    const startIdx = this.droneNextIdx.get(parentAgentId) ?? 0;
    const chosen = chooseFreeDroneIndex(used, startIdx);
    this.droneNextIdx.set(parentAgentId, (chosen + 1) % DRONE_COUNT);
    return chosen;
  }

  private applyMetadata(
    entry: TrackedSubagentEntry,
    meta: SubagentMetadata | null | undefined,
  ): void {
    if (!meta) return;
    if (meta.name && (!entry.metadataResolved || entry.name === shortId(entry.subagentId))) {
      entry.name = truncateText(meta.name, MAX_SUBAGENT_NAME_LEN);
      entry.metadataResolved = true;
    }
    if (
      meta.role &&
      (!entry.metadataResolved || entry.role === 'subagent' || entry.role === 'teammate')
    ) {
      entry.role = meta.role;
    }
    if (!entry.model && meta.model) {
      entry.model = meta.model;
    }
    if (meta.workspaceMode && !entry.workspaceMode) {
      entry.workspaceMode = meta.workspaceMode;
    }
    if (meta.teamName && !entry.teamName) {
      entry.teamName = meta.teamName;
    }
    if (meta.isTeammate || meta.teamName) {
      entry.isTeammate = true;
    }
  }

  private applyAdapterRefresh(
    entry: TrackedSubagentEntry,
    adapter: SubagentEngineAdapter | undefined,
  ): { finished: boolean } {
    if (!adapter) return { finished: false };
    const meta = adapter.resolveMetadata?.(entry);
    this.applyMetadata(entry, meta);
    const act = adapter.readActivity(entry);
    if (act.mtimeMs > entry.lastActivityMtimeMs) {
      entry.lastActivityMtimeMs = act.mtimeMs;
    }
    if (!entry.model && act.model) {
      entry.model = act.model;
    }
    if (act.state) {
      entry.state = act.state;
    }
    if (entry.isTeammate && entry.state === 'waiting') {
      entry.activity = 'Idle';
    } else if (entry.hookActivity && entry.hookActivityAt >= act.mtimeMs) {
      entry.activity = entry.hookActivity;
    } else if (act.activity) {
      entry.activity = act.activity;
    } else if (entry.hookActivity) {
      entry.activity = entry.hookActivity;
    } else {
      entry.activity = null;
    }
    entry.updatedAt = Math.max(entry.updatedAt, entry.lastHookAt, entry.lastActivityMtimeMs);
    return { finished: meta?.finished === true || act.finished === true };
  }

  private deleteEntry(id: string, notify: boolean): boolean {
    const timer = this.appearTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.appearTimers.delete(id);
    }
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    if (notify && entry.visible) {
      this.emitIfChanged();
    }
    return entry.visible;
  }

  private enforceMaxEntries(): boolean {
    let evictedVisible = false;
    while (this.entries.size > this.maxEntries) {
      let oldestId: string | null = null;
      let oldestStartedAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of this.entries) {
        if (entry.startedAt < oldestStartedAt) {
          oldestStartedAt = entry.startedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      if (this.deleteEntry(oldestId, false)) {
        evictedVisible = true;
      }
    }
    return evictedVisible;
  }

  private emitIfChanged(): void {
    const workers = this.listWorkers();
    const sig = buildSignature(workers);
    if (sig !== this.lastSignature) {
      this.lastSignature = sig;
      this.opts.onChange(workers);
    }
  }
}
