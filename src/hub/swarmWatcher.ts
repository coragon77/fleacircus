import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  SwarmBoardMessage,
  SwarmTranscriptStep,
  SwarmWorkerDetail,
  SwarmWorkerRecord,
  SwarmWorkerState,
} from '../shared/types.js';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{8,}$/;
const DEFAULT_POLL_INTERVAL_MS = 1500;
export const ACTIVITY_TAIL_BYTES = 256 * 1024;
export const DETAIL_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const DEFAULT_BG_TASK_LABEL = 'Running background task';

const BG_TASK_START_RE =
  /^(?:Created At:[^\r\n]*\r?\n)?Tool is running as a background task with task id:\s*([^\r\n]+)/;
const BG_TASK_DESC_RE = /\r?\nTask Description:\s*([^\r\n]+)/;
const BG_TASK_PASSIVE_DESC_RE = /^(?:Cron|Timer):/i;
const BG_TASK_CANCEL_RE =
  /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?Task "([^"\r\n]+)" (?:cancelled|canceled|is not running)\b/;
const BG_TASK_STATUS_RE =
  /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?Task:\s*([^\r\n]+)\r?\nStatus:\s*([A-Z_]+)/;
const BG_TASK_NONE_RE =
  /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?No background tasks are currently running\./;
const BG_TASK_SYS_DONE_RE =
  /\[Message\]\s+[^\r\n]*\bcontent=Task id "([^"\r\n]+)" (?:finished|was canceled|was cancelled|failed|exited|timed out)\b/;
const BG_TASK_SYS_STILL_RE =
  /\[Message\]\s+[^\r\n]*\bsender=([^\s\r\n]+)\b[^\r\n]*\bcontent=Background command is still running after \d+s(?::\s*([^\r\n]+))?/;

export interface ActiveBackgroundTask {
  taskId: string;
  label: string;
}

export interface TranscriptSummary {
  activity: string | null;
  activeBackgroundTask: ActiveBackgroundTask | null;
}
const DETAIL_BOARD_MAX_BYTES = 512 * 1024;
const MAX_ACTIVITY_LEN = 48;
export const MAX_DETAIL_STEPS = 120;
const MAX_STEP_TEXT_LEN = 4000;
const MAX_STEP_CODE_LEN = 500;
export const DRONE_COUNT = 4;

export interface SwarmWatcherAgentRef {
  id: string;
  sessionId?: string | null;
}

export interface SwarmWatcherOptions {
  getActiveAgyAgents: () => SwarmWatcherAgentRef[];
  getUsedDroneIndices?: (parentAgentId: string) => ReadonlySet<number>;
  onChange: (workers: SwarmWorkerRecord[]) => void;
  appDataDir?: string;
  pollIntervalMs?: number;
}

interface RawSwarmMember {
  conversation_id?: unknown;
  role?: unknown;
  desired_state?: unknown;
  desired_model?: unknown;
  applied_model?: unknown;
  model?: unknown;
  workspace_mode?: unknown;
  phase?: unknown;
  wake_mode?: unknown;
  killed?: unknown;
}

export interface ParsedMembersFile {
  title: string;
  members: Array<{ name: string; raw: RawSwarmMember }>;
  mtimeMs: number;
}

interface RawToolCall {
  name?: unknown;
  args?: unknown;
}

interface RawTranscriptEntry {
  step_index?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  content?: unknown;
  thinking?: unknown;
  tool_calls?: unknown;
  exit_code?: unknown;
}

interface CachedEntry<T> {
  key: string;
  value: T;
}

interface WorkerMeta {
  parentSessionId: string;
  swarmDir: string;
  membersPath: string;
  boardPath: string;
}

export function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isSafeId(id: string | null | undefined): id is string {
  return typeof id === 'string' && SAFE_ID_RE.test(id);
}

export function statKey(st: Stats): string {
  return `${st.mtimeMs}:${st.size}:${st.ino}`;
}

export function safeStat(filePath: string): Stats | null {
  try {
    const st = statSync(filePath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

export function readFileTail(
  filePath: string,
  maxBytes: number,
  knownStat?: Stats,
): { text: string; truncated: boolean; stat: Stats } | null {
  const stat = knownStat ?? safeStat(filePath);
  if (!stat) return null;
  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;
  if (length <= 0) {
    return { text: '', truncated: start > 0, stat };
  }
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const bytesRead = readSync(fd, buf, offset, length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    let text = buf.subarray(0, offset).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    return { text, truncated: start > 0, stat };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function parseJsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      /* tolerate torn trailing or malformed lines */
    }
  }
  return out;
}

function collapseText(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code < 32 || code === 127 ? ' ' : raw[i];
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function truncateText(raw: string, maxLen: number): string {
  const clean = collapseText(raw);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function clipBody(raw: string, maxLen: number): string {
  if (raw.length <= maxLen) return raw;
  return `${raw.slice(0, maxLen - 1)}…`;
}

export function unquoteJsonString(val: unknown): string {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

export function normalizeToolName(raw: string): string {
  return raw.replace(/^default_api:/i, '').trim();
}

function labelToolCall(call: RawToolCall): string | null {
  const rawName = asNonEmptyString(call.name);
  if (!rawName) return null;
  const name = normalizeToolName(rawName);
  const lower = name.toLowerCase();

  if (lower === 'swarm_wait') return 'Waiting for posts';
  if (lower === 'post_message') return 'Posting to board';
  if (lower === 'read_board') return 'Reading board';

  const args =
    call.args && typeof call.args === 'object' ? (call.args as Record<string, unknown>) : null;
  if (args) {
    const summary = unquoteJsonString(args.toolSummary ?? args.toolAction);
    if (summary) return truncateText(summary, MAX_ACTIVITY_LEN);

    const fileVerb =
      lower === 'read_file'
        ? 'Read'
        : lower === 'write_file'
          ? 'Write'
          : lower === 'edit_file'
            ? 'Edit'
            : null;
    if (fileVerb) {
      const rawPath = unquoteJsonString(args.Path ?? args.path);
      const base = rawPath ? basename(rawPath) : '';
      return truncateText(base ? `${fileVerb} ${base}` : fileVerb, MAX_ACTIVITY_LEN);
    }
  }

  return truncateText(name, MAX_ACTIVITY_LEN);
}

function extractLastBoldHeading(thinking: string): string | null {
  const re = /\*\*([^*\n]{2,80})\*\*/g;
  let last: string | null = null;
  let match = re.exec(thinking);
  while (match !== null) {
    const candidate = match[1]?.trim();
    if (candidate) last = candidate;
    match = re.exec(thinking);
  }
  return last ? truncateText(last, MAX_ACTIVITY_LEN) : null;
}

function extractActivityFromEntries(entries: unknown[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const raw = entries[i];
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as RawTranscriptEntry;
    if (entry.type === 'USER_INPUT') {
      return null;
    }
    if (entry.type !== 'PLANNER_RESPONSE') {
      continue;
    }
    if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
      for (let j = entry.tool_calls.length - 1; j >= 0; j--) {
        const call = entry.tool_calls[j];
        if (!call || typeof call !== 'object') continue;
        const label = labelToolCall(call as RawToolCall);
        if (label) return label;
      }
    }
    if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
      const heading = extractLastBoldHeading(entry.thinking);
      if (heading) return heading;
    }
    return null;
  }
  return null;
}

export function extractActiveBackgroundTaskFromEntries(
  entries: unknown[],
): ActiveBackgroundTask | null {
  const openTasks = new Map<string, string>();
  const excludedTasks = new Set<string>();
  let lastPlanner: { stepIndex: number; calls: RawToolCall[] } | null = null;
  let genericOffset = 0;

  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as RawTranscriptEntry;

    if (entry.type === 'PLANNER_RESPONSE') {
      const stepIndex =
        typeof entry.step_index === 'number' && Number.isFinite(entry.step_index)
          ? entry.step_index
          : -1;
      const calls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls.filter((c): c is RawToolCall => Boolean(c) && typeof c === 'object')
        : [];
      lastPlanner = { stepIndex, calls };
      genericOffset = 0;
      continue;
    }

    if (typeof entry.content !== 'string') continue;
    const content = entry.content;

    if (entry.type === 'GENERIC') {
      const callIdx =
        typeof entry.step_index === 'number' &&
        Number.isFinite(entry.step_index) &&
        lastPlanner &&
        lastPlanner.stepIndex >= 0
          ? entry.step_index - lastPlanner.stepIndex - 1
          : genericOffset;
      genericOffset++;

      const startMatch = BG_TASK_START_RE.exec(content);
      if (startMatch) {
        const taskId = startMatch[1]?.trim() ?? '';
        if (!taskId) continue;
        const desc = BG_TASK_DESC_RE.exec(content)?.[1]?.trim() ?? '';
        const call =
          lastPlanner && callIdx >= 0 && callIdx < lastPlanner.calls.length
            ? lastPlanner.calls[callIdx]
            : null;
        const toolName = call
          ? normalizeToolName(asNonEmptyString(call.name) ?? '').toLowerCase()
          : '';
        const args =
          call?.args && typeof call.args === 'object'
            ? (call.args as Record<string, unknown>)
            : null;
        const isDaemon =
          args !== null &&
          (args.IsDaemon === true || unquoteJsonString(args.IsDaemon).toLowerCase() === 'true');

        if (BG_TASK_PASSIVE_DESC_RE.test(desc) || toolName === 'schedule' || isDaemon) {
          excludedTasks.add(taskId);
          openTasks.delete(taskId);
          continue;
        }

        const callLabel = call ? labelToolCall(call) : null;
        const label =
          callLabel && callLabel.toLowerCase() !== toolName
            ? callLabel
            : desc
              ? truncateText(desc, MAX_ACTIVITY_LEN)
              : DEFAULT_BG_TASK_LABEL;
        openTasks.delete(taskId);
        openTasks.set(taskId, label);
        continue;
      }

      const cancelMatch = BG_TASK_CANCEL_RE.exec(content);
      if (cancelMatch) {
        const taskId = cancelMatch[1]?.trim() ?? '';
        if (taskId) openTasks.delete(taskId);
        continue;
      }

      const statusMatch = BG_TASK_STATUS_RE.exec(content);
      if (statusMatch) {
        const taskId = statusMatch[1]?.trim() ?? '';
        const status = statusMatch[2] ?? '';
        if (!taskId) continue;
        if (status === 'RUNNING') {
          if (!excludedTasks.has(taskId) && !openTasks.has(taskId)) {
            openTasks.set(taskId, DEFAULT_BG_TASK_LABEL);
          }
        } else {
          openTasks.delete(taskId);
        }
        continue;
      }

      if (BG_TASK_NONE_RE.test(content)) {
        openTasks.clear();
      }
      continue;
    }

    if (entry.type === 'SYSTEM_MESSAGE') {
      const doneMatch = BG_TASK_SYS_DONE_RE.exec(content);
      if (doneMatch) {
        const taskId = doneMatch[1]?.trim() ?? '';
        if (taskId) openTasks.delete(taskId);
        continue;
      }

      const stillMatch = BG_TASK_SYS_STILL_RE.exec(content);
      if (stillMatch) {
        const taskId = stillMatch[1]?.trim() ?? '';
        if (!taskId || excludedTasks.has(taskId) || openTasks.has(taskId)) continue;
        const desc = stillMatch[2]?.trim() ?? '';
        openTasks.set(taskId, desc ? truncateText(desc, MAX_ACTIVITY_LEN) : DEFAULT_BG_TASK_LABEL);
      }
    }
  }

  let latest: ActiveBackgroundTask | null = null;
  for (const [taskId, label] of openTasks) {
    latest = { taskId, label };
  }
  return latest;
}

export function extractTranscriptSummary(text: string): TranscriptSummary {
  const entries = parseJsonLines(text);
  return {
    activity: extractActivityFromEntries(entries),
    activeBackgroundTask: extractActiveBackgroundTaskFromEntries(entries),
  };
}

export function extractActivityFromTranscriptText(text: string): string | null {
  return extractActivityFromEntries(parseJsonLines(text));
}

export function parseMembersJson(text: string, mtimeMs: number): ParsedMembersFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { title?: unknown; members?: unknown };
  const title = typeof obj.title === 'string' ? obj.title : '';
  const membersObj =
    obj.members && typeof obj.members === 'object' && !Array.isArray(obj.members)
      ? (obj.members as Record<string, unknown>)
      : null;
  if (!membersObj) {
    return { title, members: [], mtimeMs };
  }
  const members: Array<{ name: string; raw: RawSwarmMember }> = [];
  for (const [name, value] of Object.entries(membersObj)) {
    if (!name.trim() || !value || typeof value !== 'object') continue;
    members.push({ name, raw: value as RawSwarmMember });
  }
  return { title, members, mtimeMs };
}

function isExcludedMember(raw: RawSwarmMember): boolean {
  if (raw.role === 'coordinator') return true;
  if (raw.killed === true) return true;
  if (raw.phase === 'KILLED') return true;
  if (raw.desired_state === 'KILLED') return true;
  return false;
}

function parseBoardMessages(text: string): SwarmBoardMessage[] {
  const entries = parseJsonLines(text);
  const messages: SwarmBoardMessage[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const seq = typeof row.seq === 'number' && Number.isFinite(row.seq) ? row.seq : null;
    if (seq === null) continue;
    const agent = typeof row.agent === 'string' ? row.agent : '';
    const msgText = typeof row.text === 'string' ? row.text : '';
    const time = typeof row.time === 'string' ? row.time : '';
    const kind = asNonEmptyString(row.kind);
    const channel = asNonEmptyString(row.channel);
    const msg: SwarmBoardMessage = { seq, agent, text: msgText, time };
    if (kind) msg.kind = kind;
    if (channel) msg.channel = channel;
    messages.push(msg);
  }
  return messages;
}

function extractMaxBoardSeq(text: string): number {
  let maxSeq = 0;
  for (const msg of parseBoardMessages(text)) {
    if (msg.seq > maxSeq) maxSeq = msg.seq;
  }
  return maxSeq;
}

function extractToolCode(calls: RawToolCall[]): string | null {
  for (const call of calls) {
    const args =
      call.args && typeof call.args === 'object' ? (call.args as Record<string, unknown>) : null;
    if (!args) continue;
    const cmd = unquoteJsonString(args.CommandLine ?? args.command);
    if (cmd) return clipBody(cmd, MAX_STEP_CODE_LEN);
    const path = unquoteJsonString(args.Path ?? args.path);
    if (path) return clipBody(path, MAX_STEP_CODE_LEN);
  }
  return null;
}

export function toTranscriptStep(raw: unknown, fallbackIndex: number): SwarmTranscriptStep | null {
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as RawTranscriptEntry;
  const stepIndex =
    typeof entry.step_index === 'number' && Number.isFinite(entry.step_index)
      ? entry.step_index
      : fallbackIndex;
  const timestamp = asNonEmptyString(entry.created_at);
  const type = typeof entry.type === 'string' ? entry.type : '';
  const status = typeof entry.status === 'string' ? entry.status : '';
  const content = typeof entry.content === 'string' ? entry.content : '';
  const thinking = typeof entry.thinking === 'string' ? entry.thinking : '';

  if (type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') {
    return {
      stepIndex,
      kind: 'system',
      label: type === 'USER_INPUT' ? 'Prompt' : 'System',
      text: clipBody(content, MAX_STEP_TEXT_LEN),
      timestamp,
    };
  }

  if (type === 'PLANNER_RESPONSE') {
    if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
      const calls = entry.tool_calls.filter(
        (c): c is RawToolCall => Boolean(c) && typeof c === 'object',
      );
      const names = calls.map((c) => normalizeToolName(String(c.name ?? 'tool')));
      const lowers = names.map((n) => n.toLowerCase());
      const hasWait = lowers.includes('swarm_wait');
      const hasBoard = lowers.some((n) => n === 'post_message' || n === 'read_board');
      const kind: SwarmTranscriptStep['kind'] = hasWait ? 'wait' : hasBoard ? 'board' : 'tool';
      const labels = calls.map((c) => labelToolCall(c)).filter((s): s is string => Boolean(s));
      const summaryText = [content.trim(), labels.join(' · ')].filter(Boolean).join('\n');
      return {
        stepIndex,
        kind,
        label: names.join(', ') || 'tool',
        text: clipBody(summaryText || names.join(', '), MAX_STEP_TEXT_LEN),
        code: extractToolCode(calls),
        timestamp,
      };
    }
    return {
      stepIndex,
      kind: 'reply',
      label: 'Reply',
      text: clipBody(content || thinking, MAX_STEP_TEXT_LEN),
      timestamp,
    };
  }

  const exitCode = typeof entry.exit_code === 'number' ? entry.exit_code : null;
  if (status === 'ERROR' || type === 'ERROR' || (exitCode !== null && exitCode !== 0)) {
    return {
      stepIndex,
      kind: 'error',
      label: exitCode !== null && exitCode !== 0 ? `Exit ${exitCode}` : 'Error',
      text: clipBody(content, MAX_STEP_TEXT_LEN),
      timestamp,
    };
  }

  if (content.startsWith('Waiting for a message')) {
    return {
      stepIndex,
      kind: 'wait',
      label: 'Waiting',
      text: clipBody(content, MAX_STEP_TEXT_LEN),
      timestamp,
    };
  }
  if (content.includes('"status":"posted"')) {
    return {
      stepIndex,
      kind: 'board',
      label: 'Posted',
      text: clipBody(content, MAX_STEP_TEXT_LEN),
      timestamp,
    };
  }
  return {
    stepIndex,
    kind: 'result',
    label: 'Result',
    text: clipBody(content, MAX_STEP_TEXT_LEN),
    timestamp,
  };
}

function buildSignature(workers: SwarmWorkerRecord[]): string {
  return JSON.stringify(
    workers.map((w) => ({
      id: w.id,
      parentAgentId: w.parentAgentId,
      name: w.name,
      role: w.role,
      model: w.model,
      conversationId: w.conversationId,
      workspaceMode: w.workspaceMode,
      phase: w.phase,
      wakeMode: w.wakeMode,
      state: w.state,
      activity: w.activity,
      droneIndex: w.droneIndex,
      boardSeq: w.boardSeq,
      hasBoard: w.hasBoard,
    })),
  );
}

export function chooseFreeDroneIndex(used: Iterable<number>, startIdx: number): number {
  const usedSet = used instanceof Set ? used : new Set(used);
  let chosen = startIdx % DRONE_COUNT;
  if (usedSet.size < DRONE_COUNT) {
    for (let offset = 0; offset < DRONE_COUNT; offset++) {
      const candidate = (startIdx + offset) % DRONE_COUNT;
      if (!usedSet.has(candidate)) {
        chosen = candidate;
        break;
      }
    }
  }
  return chosen;
}

/**
 * Strictly read-only watcher over antigravity swarm state (`members.json`, `board.jsonl`,
 * and per-worker `transcript.jsonl` tails) for active `agy` agents with known `sessionId`.
 */
export class SwarmWatcher {
  private readonly appDataDir: string;
  private readonly pollIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing = false;
  private workers: SwarmWorkerRecord[] = [];
  private lastSignature = '[]';
  private readonly workerMeta = new Map<string, WorkerMeta>();

  private readonly membersCache = new Map<string, CachedEntry<ParsedMembersFile | null>>();
  private readonly boardCache = new Map<string, CachedEntry<{ maxSeq: number; mtimeMs: number }>>();
  private readonly activityCache = new Map<
    string,
    CachedEntry<{
      activity: string | null;
      activeBackgroundTask: ActiveBackgroundTask | null;
      mtimeMs: number;
    }>
  >();

  private readonly droneAssignments = new Map<string, Map<string, number>>();
  private readonly droneNextIdx = new Map<string, number>();

  constructor(private readonly opts: SwarmWatcherOptions) {
    this.appDataDir =
      opts.appDataDir ||
      process.env.ANTIGRAVITY_APP_DATA_DIR ||
      join(homedir(), '.gemini', 'antigravity-cli');
    this.pollIntervalMs =
      opts.pollIntervalMs !== undefined ? opts.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
  }

  start(): void {
    this.refreshNow();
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
  }

  listWorkers(): SwarmWorkerRecord[] {
    return this.workers.map((w) => ({ ...w }));
  }

  /** Return conversationIds of all currently active swarm workers (used to dedupe subagents). */
  listConversationIds(): Set<string> {
    const out = new Set<string>();
    for (const w of this.workers) {
      if (w.conversationId) out.add(w.conversationId);
    }
    return out;
  }

  /** Return drone indices currently occupied by active swarm workers for `parentAgentId`. */
  getUsedDroneIndices(parentAgentId: string): Set<number> {
    const out = new Set<number>();
    for (const w of this.workers) {
      if (w.parentAgentId === parentAgentId) out.add(w.droneIndex);
    }
    return out;
  }

  refreshNow(): SwarmWorkerRecord[] {
    if (this.refreshing) {
      return this.listWorkers();
    }
    this.refreshing = true;
    try {
      const nextWorkers: SwarmWorkerRecord[] = [];
      const nextMeta = new Map<string, WorkerMeta>();
      const seenParents = new Set<string>();
      const seenMembersPaths = new Set<string>();
      const seenBoardPaths = new Set<string>();
      const seenActivityPaths = new Set<string>();

      for (const agent of this.opts.getActiveAgyAgents()) {
        const sessionId = agent.sessionId?.trim();
        if (!isSafeId(sessionId)) continue;
        seenParents.add(agent.id);

        const swarmDir = join(this.appDataDir, 'brain', sessionId, '.system_generated', 'swarm');
        const membersPath = join(swarmDir, 'members.json');
        const boardPath = join(swarmDir, 'board.jsonl');
        seenMembersPaths.add(membersPath);

        const parsed = this.readMembersCached(membersPath);
        if (!parsed) {
          this.droneAssignments.delete(agent.id);
          this.droneNextIdx.delete(agent.id);
          continue;
        }

        const active = parsed.members
          .filter((m) => !isExcludedMember(m.raw))
          .sort((a, b) => a.name.localeCompare(b.name));

        if (active.length === 0) {
          this.droneAssignments.delete(agent.id);
          this.droneNextIdx.delete(agent.id);
          continue;
        }

        seenBoardPaths.add(boardPath);
        const boardInfo = this.readBoardSeqCached(boardPath);
        const droneMap = this.assignDrones(
          agent.id,
          active.map((m) => m.name),
        );

        for (const { name, raw } of active) {
          const conversationId = asNonEmptyString(raw.conversation_id) ?? '';
          let activity: string | null = null;
          let activeBackgroundTask: ActiveBackgroundTask | null = null;
          let activityMtimeMs = 0;

          if (isSafeId(conversationId)) {
            const transcriptPath = join(
              this.appDataDir,
              'brain',
              conversationId,
              '.system_generated',
              'logs',
              'transcript.jsonl',
            );
            seenActivityPaths.add(transcriptPath);
            const actInfo = this.readActivityCached(transcriptPath);
            activity = actInfo.activity;
            activeBackgroundTask = actInfo.activeBackgroundTask;
            activityMtimeMs = actInfo.mtimeMs;
          }

          const phase = asNonEmptyString(raw.phase) ?? 'RUNNING';
          const wakeMode = asNonEmptyString(raw.wake_mode) ?? 'working';
          const isParkedOnBoard = wakeMode === 'mentions' || wakeMode === 'all';
          const bgTask = phase.toUpperCase() === 'RUNNING' ? activeBackgroundTask : null;
          const state: SwarmWorkerState =
            isParkedOnBoard && bgTask === null ? 'waiting' : 'working';
          if (bgTask !== null && (!activity || activity === 'Waiting for posts')) {
            activity = bgTask.label;
          }
          const role = asNonEmptyString(raw.role) ?? 'worker';
          const model =
            asNonEmptyString(raw.applied_model) ??
            asNonEmptyString(raw.model) ??
            asNonEmptyString(raw.desired_model);
          const workspaceMode = asNonEmptyString(raw.workspace_mode);
          const id = `swarm:${agent.id}:${name}`;
          const updatedAt = Math.floor(
            Math.max(parsed.mtimeMs, boardInfo.mtimeMs, activityMtimeMs),
          );

          nextWorkers.push({
            id,
            kind: 'swarm',
            engine: 'agy',
            parentAgentId: agent.id,
            name,
            role,
            model,
            conversationId,
            workspaceMode,
            phase,
            wakeMode,
            state,
            activity,
            droneIndex: droneMap.get(name) ?? 0,
            boardSeq: boardInfo.maxSeq,
            hasBoard: true,
            updatedAt,
          });
          nextMeta.set(id, {
            parentSessionId: sessionId,
            swarmDir,
            membersPath,
            boardPath,
          });
        }
      }

      // Prune stale caches and drone assignments for inactive agents/files
      for (const parentId of [...this.droneAssignments.keys()]) {
        if (!seenParents.has(parentId)) {
          this.droneAssignments.delete(parentId);
          this.droneNextIdx.delete(parentId);
        }
      }
      this.pruneCache(this.membersCache, seenMembersPaths);
      this.pruneCache(this.boardCache, seenBoardPaths);
      this.pruneCache(this.activityCache, seenActivityPaths);

      this.workers = nextWorkers;
      this.workerMeta.clear();
      for (const [k, v] of nextMeta) this.workerMeta.set(k, v);

      const sig = buildSignature(nextWorkers);
      if (sig !== this.lastSignature) {
        this.lastSignature = sig;
        this.opts.onChange(this.listWorkers());
      }
      return this.listWorkers();
    } finally {
      this.refreshing = false;
    }
  }

  getWorkerDetail(workerId: string): SwarmWorkerDetail | null {
    const worker = this.workers.find((w) => w.id === workerId);
    const meta = this.workerMeta.get(workerId);
    if (!worker || !meta) return null;

    const parsedMembers = this.readMembersCached(meta.membersPath);
    const swarmTitle = parsedMembers?.title ?? '';

    const boardTail = readFileTail(meta.boardPath, DETAIL_BOARD_MAX_BYTES);
    const board = boardTail ? parseBoardMessages(boardTail.text) : [];

    let steps: SwarmTranscriptStep[] = [];
    let truncatedTranscript = false;
    if (isSafeId(worker.conversationId)) {
      const transcriptPath = join(
        this.appDataDir,
        'brain',
        worker.conversationId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      const tail = readFileTail(transcriptPath, DETAIL_TRANSCRIPT_TAIL_BYTES);
      if (tail) {
        const parsedLines = parseJsonLines(tail.text);
        const allSteps: SwarmTranscriptStep[] = [];
        for (let i = 0; i < parsedLines.length; i++) {
          const step = toTranscriptStep(parsedLines[i], i);
          if (step) allSteps.push(step);
        }
        truncatedTranscript = tail.truncated || allSteps.length > MAX_DETAIL_STEPS;
        steps =
          allSteps.length > MAX_DETAIL_STEPS
            ? allSteps.slice(allSteps.length - MAX_DETAIL_STEPS)
            : allSteps;
      }
    }

    return {
      worker: { ...worker },
      swarmTitle,
      steps,
      board,
      truncatedTranscript,
    };
  }

  private assignDrones(parentId: string, sortedNames: string[]): Map<string, number> {
    let assigned = this.droneAssignments.get(parentId);
    if (!assigned) {
      assigned = new Map<string, number>();
      this.droneAssignments.set(parentId, assigned);
    }
    const activeSet = new Set(sortedNames);
    for (const name of [...assigned.keys()]) {
      if (!activeSet.has(name)) assigned.delete(name);
    }
    const used = new Set<number>(assigned.values());
    const externalUsed = this.opts.getUsedDroneIndices?.(parentId);
    if (externalUsed) {
      for (const idx of externalUsed) used.add(idx);
    }
    let nextIdx = this.droneNextIdx.get(parentId) ?? 0;

    for (const name of sortedNames) {
      if (assigned.has(name)) continue;
      const chosen = chooseFreeDroneIndex(used, nextIdx);
      assigned.set(name, chosen);
      used.add(chosen);
      nextIdx = (chosen + 1) % DRONE_COUNT;
    }

    this.droneNextIdx.set(parentId, nextIdx);
    return assigned;
  }

  private readMembersCached(filePath: string): ParsedMembersFile | null {
    const stat = safeStat(filePath);
    if (!stat) {
      this.membersCache.delete(filePath);
      return null;
    }
    const key = statKey(stat);
    const cached = this.membersCache.get(filePath);
    if (cached && cached.key === key) {
      return cached.value;
    }
    const read = readFileTail(filePath, DETAIL_BOARD_MAX_BYTES, stat);
    const parsed = read ? parseMembersJson(read.text, stat.mtimeMs) : null;
    this.membersCache.set(filePath, { key, value: parsed });
    return parsed;
  }

  private readBoardSeqCached(filePath: string): { maxSeq: number; mtimeMs: number } {
    const stat = safeStat(filePath);
    if (!stat) {
      this.boardCache.delete(filePath);
      return { maxSeq: 0, mtimeMs: 0 };
    }
    const key = statKey(stat);
    const cached = this.boardCache.get(filePath);
    if (cached && cached.key === key) {
      return cached.value;
    }
    const read = readFileTail(filePath, DETAIL_BOARD_MAX_BYTES, stat);
    const value = {
      maxSeq: read ? extractMaxBoardSeq(read.text) : 0,
      mtimeMs: stat.mtimeMs,
    };
    this.boardCache.set(filePath, { key, value });
    return value;
  }

  private readActivityCached(filePath: string): {
    activity: string | null;
    activeBackgroundTask: ActiveBackgroundTask | null;
    mtimeMs: number;
  } {
    const stat = safeStat(filePath);
    if (!stat) {
      this.activityCache.delete(filePath);
      return { activity: null, activeBackgroundTask: null, mtimeMs: 0 };
    }
    const key = statKey(stat);
    const cached = this.activityCache.get(filePath);
    if (cached && cached.key === key) {
      return cached.value;
    }
    const read = readFileTail(filePath, ACTIVITY_TAIL_BYTES, stat);
    const summary = read
      ? extractTranscriptSummary(read.text)
      : { activity: null, activeBackgroundTask: null };
    const value = {
      activity: summary.activity,
      activeBackgroundTask: summary.activeBackgroundTask,
      mtimeMs: stat.mtimeMs,
    };
    this.activityCache.set(filePath, { key, value });
    return value;
  }

  private pruneCache<T>(cache: Map<string, CachedEntry<T>>, keep: Set<string>): void {
    for (const key of [...cache.keys()]) {
      if (!keep.has(key)) cache.delete(key);
    }
  }
}
