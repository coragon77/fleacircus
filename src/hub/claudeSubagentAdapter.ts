import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { SwarmTranscriptStep, SwarmWorkerState } from '../shared/types.js';
import { formatToolActivity } from './hooks.js';
import type {
  SubagentActivityResult,
  SubagentEngineAdapter,
  SubagentMetadata,
  SubagentTranscriptResult,
  TrackedSubagentEntry,
} from './subagentTracker.js';
import {
  asNonEmptyString,
  clipBody,
  parseJsonLines,
  readFileTail,
  safeStat,
  statKey,
  truncateText,
} from './swarmWatcher.js';

const META_MAX_BYTES = 64 * 1024;
const TEAM_CONFIG_MAX_BYTES = 256 * 1024;
const REVERSE_SCAN_CHUNK_BYTES = 256 * 1024;
const TRANSCRIPT_MAX_SCAN_BYTES = 16 * 1024 * 1024;
const ACTIVITY_MAX_SCAN_BYTES = 4 * 1024 * 1024;
const HEAD_PROMPT_MAX_BYTES = 64 * 1024;
const MAX_SUBAGENT_SUBDIRS = 16;
const DEFAULT_TEAM_STARTUP_GRACE_MS = 15_000;
const MAX_SUBAGENT_NAME_LEN = 40;
const MAX_STEP_TEXT_LEN = 4000;
const MAX_STEP_CODE_LEN = 500;
const SAFE_TEAM_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const RESUMABLE_AGENT_ID_RE = /^a(.+)-[0-9a-f]{16}$/i;
const NOISE_TYPE_RE = /"type"\s*:\s*"(?:api-request(?:-[a-z]+)?|attachment|data-flow-records)"/;
const IS_META_RE = /"isMeta"\s*:\s*true\b/;
const DISPLAY_TYPE_RE = /"type"\s*:\s*"(?:user|assistant)"/;

const SKIP_ENTRY_TYPES = new Set([
  'attachment',
  'api-request',
  'api-request-blob',
  'api-request-shape',
  'data-flow-records',
]);

interface CachedEntry<T> {
  key: string;
  value: T;
}

interface CachedHeadPrompt {
  ino: number;
  minSize: number;
  step: SwarmTranscriptStep | null;
}

interface ReadMetaResult {
  raw: RawMetaJson | null;
  mtimeMs: number;
}

type TeamConfigReadResult =
  | { status: 'ok'; config: ParsedTeamConfig; mtimeMs: number }
  | { status: 'missing' }
  | { status: 'unreadable'; lastGood: ParsedTeamConfig | null };

interface CachedTeamConfigEntry {
  key: string;
  result: TeamConfigReadResult;
  lastGood: ParsedTeamConfig | null;
}

interface RawMetaJson {
  name?: unknown;
  teamName?: unknown;
  taskKind?: unknown;
  agentType?: unknown;
  spawnedAgentType?: unknown;
  description?: unknown;
  model?: unknown;
  pickedEffortModel?: unknown;
  requestShape?: unknown;
  worktreePath?: unknown;
  spawnedWithWorktree?: unknown;
  worktreeBranch?: unknown;
  isolation?: unknown;
  workspaceMode?: unknown;
  finished?: unknown;
}

interface RawTeamMember {
  agentId?: unknown;
  name?: unknown;
  agentType?: unknown;
  model?: unknown;
  isActive?: unknown;
}

interface ParsedTeamMember {
  agentId: string | null;
  name: string | null;
  agentType: string | null;
  model: string | null;
  isActive: boolean | null;
}

interface ParsedTeamConfig {
  name: string | null;
  members: ParsedTeamMember[];
}

export interface ParsedClaudeTranscript {
  steps: SwarmTranscriptStep[];
  activity: string | null;
  model: string | null;
}

export interface ClaudeSubagentAdapterOptions {
  /** Override `~/.claude` directory (used by isolated tests for `teams/<team>/config.json`). */
  claudeHomeDir?: string;
  /** Grace period from `entry.startedAt` before a missing team config/member is treated as finished. */
  teamStartupGraceMs?: number;
  /** Clock override for deterministic unit tests. */
  now?: () => number;
}

function normalizeClaudeModel(raw: unknown): string | null {
  const s = asNonEmptyString(raw);
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === 'auto' || lower === 'inherit' || lower === 'default') return null;
  return s;
}

function isSafePathSyntax(rawPath: string | null | undefined): rawPath is string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  if (rawPath.includes('\0')) return false;
  if (!isAbsolute(rawPath)) return false;
  const segments = rawPath.split(/[\\/]/);
  return !segments.some((seg) => seg === '..');
}

function isSafeTeamName(name: string | null | undefined): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    SAFE_TEAM_SEGMENT_RE.test(name)
  );
}

function splitTeammateId(subagentId: string): { memberName: string; teamName: string } | null {
  const atIdx = subagentId.lastIndexOf('@');
  if (atIdx <= 0 || atIdx >= subagentId.length - 1) return null;
  const memberName = subagentId.slice(0, atIdx).trim();
  const teamName = subagentId.slice(atIdx + 1).trim();
  if (!memberName || !isSafeTeamName(teamName)) return null;
  return { memberName, teamName };
}

function extractNameFromResumableId(subagentId: string): string | null {
  const match = RESUMABLE_AGENT_ID_RE.exec(subagentId);
  return match?.[1] ? asNonEmptyString(match[1]) : null;
}

function deriveMetaPath(transcriptPath: string | null): string | null {
  if (!isSafePathSyntax(transcriptPath)) return null;
  if (!transcriptPath.endsWith('.jsonl')) return null;
  return `${transcriptPath.slice(0, -'.jsonl'.length)}.meta.json`;
}

/**
 * Cheap pre-JSON.parse filter that discards 220 KB `api-request-*`, `attachment`,
 * `data-flow-records`, and `isMeta: true` rows without parsing or losing legitimate
 * `user`/`assistant` rows whose content mentions those strings.
 */
function isLikelyNoiseJsonlLine(line: string): boolean {
  const len = line.length;
  if (len < 2 || line[0] !== '{') return true;
  const probe = len <= 4096 ? line : `${line.slice(0, 2048)}\n${line.slice(-2048)}`;
  const hasDisplayInProbe = DISPLAY_TYPE_RE.test(probe);
  if (NOISE_TYPE_RE.test(probe) && !hasDisplayInProbe) {
    return true;
  }
  if (IS_META_RE.test(probe) && !probe.includes('"tool_result"')) {
    return true;
  }
  if (!hasDisplayInProbe) {
    if (len <= 4096) return true;
    if (
      line.indexOf('"type":"user"') === -1 &&
      line.indexOf('"type":"assistant"') === -1 &&
      line.indexOf('"type": "user"') === -1 &&
      line.indexOf('"type": "assistant"') === -1
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Read a JSONL file backwards in bounded Buffer chunks (splitting on 0x0a before UTF-8 decoding
 * so multibyte characters and >256 KB lines are never torn). Stops as soon as `onLine` returns true.
 */
function scanFileLinesBackward(
  filePath: string,
  stat: Stats,
  maxScanBytes: number,
  onLine: (line: string) => boolean,
): { reachedStart: boolean } {
  if (stat.size <= 0) return { reachedStart: true };
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    let pos = stat.size;
    let scannedBytes = 0;
    let stoppedEarly = false;
    const tailChunks: Buffer[] = [];

    const emitBuf = (lineBuf: Buffer): boolean => {
      let end = lineBuf.length;
      if (end > 0 && lineBuf[end - 1] === 0x0d) end -= 1;
      if (end <= 0) return false;
      const str = (end === lineBuf.length ? lineBuf : lineBuf.subarray(0, end)).toString('utf8');
      const trimmed = str.trim();
      if (!trimmed) return false;
      return onLine(trimmed);
    };

    while (pos > 0 && scannedBytes < maxScanBytes) {
      const remainingBudget = maxScanBytes - scannedBytes;
      const readLen = Math.min(pos, REVERSE_SCAN_CHUNK_BYTES, remainingBudget);
      const readStart = pos - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      let offset = 0;
      while (offset < readLen) {
        const bytesRead = readSync(fd, buf, offset, readLen - offset, readStart + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      if (offset <= 0) break;
      pos = readStart;
      scannedBytes += offset;

      let lineEnd = offset;
      while (lineEnd > 0) {
        const nlIdx = buf.lastIndexOf(0x0a, lineEnd - 1);
        if (nlIdx === -1) {
          tailChunks.push(buf.subarray(0, lineEnd));
          break;
        }
        const slice = buf.subarray(nlIdx + 1, lineEnd);
        let fullBuf: Buffer;
        if (tailChunks.length === 0) {
          fullBuf = slice;
        } else {
          tailChunks.reverse();
          fullBuf =
            slice.length > 0 ? Buffer.concat([slice, ...tailChunks]) : Buffer.concat(tailChunks);
          tailChunks.length = 0;
        }
        if (emitBuf(fullBuf)) {
          stoppedEarly = true;
          break;
        }
        lineEnd = nlIdx;
      }

      if (stoppedEarly) break;
    }

    if (!stoppedEarly && pos === 0 && tailChunks.length > 0) {
      tailChunks.reverse();
      const firstLineBuf = tailChunks.length === 1 ? tailChunks[0] : Buffer.concat(tailChunks);
      if (firstLineBuf) emitBuf(firstLineBuf);
    }

    return { reachedStart: pos === 0 && !stoppedEarly };
  } catch {
    return { reachedStart: false };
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

function readFileHead(filePath: string, maxBytes: number, stat: Stats): string | null {
  const length = Math.min(stat.size, maxBytes);
  if (length <= 0) return '';
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const bytesRead = readSync(fd, buf, offset, length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    let slice = buf.subarray(0, offset);
    if (stat.size > offset) {
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        slice = slice.subarray(0, lastNl);
      }
    }
    return slice.toString('utf8');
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

function extractClaudeToolDetail(input: Record<string, unknown> | null): string | undefined {
  if (!input) return undefined;

  const pathVal = input.file_path ?? input.filePath ?? input.path ?? input.target_file;
  if (typeof pathVal === 'string' && pathVal.trim()) {
    const cleaned = pathVal.trim().replace(/[\\/]+$/, '');
    const base = cleaned.split(/[\\/]/).pop() ?? '';
    if (base) return base.startsWith('.env') ? '.env' : base.slice(0, 24);
  }

  const cmdVal = input.command ?? input.cmd;
  if (typeof cmdVal === 'string' && cmdVal.trim()) {
    for (const tok of cmdVal.trim().split(/\s+/)) {
      if (!tok || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === 'env' || tok === 'sudo') {
        continue;
      }
      const bin = tok.split(/[\\/]/).pop() ?? tok;
      const safe = bin.replace(/[^A-Za-z0-9._:@-]/g, '');
      if (safe) return safe.slice(0, 24);
      break;
    }
  }

  const patVal = input.pattern ?? input.glob;
  if (typeof patVal === 'string' && patVal.trim()) {
    const single = patVal.trim().split(/\r?\n/)[0] ?? '';
    if (single && !/[=:]/.test(single) && single.length <= 24) {
      return single;
    }
  }
  return undefined;
}

function extractClaudeToolCode(input: Record<string, unknown> | null): string | null {
  if (!input) return null;
  const cmd = asNonEmptyString(input.command ?? input.cmd);
  if (cmd) return clipBody(cmd, MAX_STEP_CODE_LEN);
  const filePath = asNonEmptyString(
    input.file_path ?? input.filePath ?? input.path ?? input.target_file,
  );
  const pattern = asNonEmptyString(input.pattern ?? input.glob);
  if (pattern && filePath) return clipBody(`${pattern} (${filePath})`, MAX_STEP_CODE_LEN);
  if (filePath) return clipBody(filePath, MAX_STEP_CODE_LEN);
  if (pattern) return clipBody(pattern, MAX_STEP_CODE_LEN);
  const url = asNonEmptyString(input.url);
  if (url) return clipBody(url, MAX_STEP_CODE_LEN);
  const query = asNonEmptyString(input.query);
  if (query) return clipBody(query, MAX_STEP_CODE_LEN);
  const description = asNonEmptyString(input.description);
  if (description) return clipBody(description, MAX_STEP_CODE_LEN);
  return null;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) parts.push(block.trim());
    } else if (block && typeof block === 'object') {
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        parts.push(b.text.trim());
      }
    }
  }
  return parts.join('\n').trim();
}

function rowContainsToolResult(row: Record<string, unknown>): boolean {
  if (row.type !== 'user' || row.isMeta === true) return false;
  const msg =
    row.message && typeof row.message === 'object'
      ? (row.message as Record<string, unknown>)
      : null;
  if (!Array.isArray(msg?.content)) return false;
  return msg.content.some(
    (item) =>
      item && typeof item === 'object' && (item as Record<string, unknown>).type === 'tool_result',
  );
}

function countRowDisplaySteps(row: Record<string, unknown>): number {
  const type = typeof row.type === 'string' ? row.type : '';
  if (!type || SKIP_ENTRY_TYPES.has(type)) return 0;
  const msg =
    row.message && typeof row.message === 'object'
      ? (row.message as Record<string, unknown>)
      : null;

  if (type === 'user') {
    if (row.isMeta === true) return 0;
    const content = msg?.content;
    if (typeof content === 'string') return content.trim() ? 1 : 0;
    if (!Array.isArray(content)) return 0;
    let n = 0;
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const block = item as Record<string, unknown>;
      if (block.type === 'tool_result') n += 1;
      else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) n += 1;
    }
    return n;
  }

  if (type === 'assistant') {
    if (row.isApiErrorMessage === true) return 1;
    const content = msg?.content;
    if (typeof content === 'string') return content.trim() ? 1 : 0;
    if (!Array.isArray(content)) return 0;
    let n = 0;
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const block = item as Record<string, unknown>;
      if (block.type === 'tool_use') n += 1;
      else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) n += 1;
    }
    return n;
  }

  return 0;
}

function extractRowActivityAndModel(row: Record<string, unknown>): {
  activity: string | null;
  model: string | null;
} {
  if (row.type !== 'assistant') return { activity: null, model: null };
  const msg =
    row.message && typeof row.message === 'object'
      ? (row.message as Record<string, unknown>)
      : null;
  const model = normalizeClaudeModel(msg?.model);
  let activity: string | null = null;
  const content = msg?.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const block = item as Record<string, unknown>;
      if (block.type !== 'tool_use') continue;
      const toolName = asNonEmptyString(block.name) ?? 'tool';
      const toolInput =
        block.input && typeof block.input === 'object'
          ? (block.input as Record<string, unknown>)
          : null;
      if (toolName === 'SubagentHandback') {
        activity = 'Handing back';
      } else {
        const detail = extractClaudeToolDetail(toolInput);
        activity = formatToolActivity(toolName, detail);
      }
    }
  }
  return { activity, model };
}

function parseClaudeTranscriptRows(rawLines: readonly unknown[]): ParsedClaudeTranscript {
  const steps: SwarmTranscriptStep[] = [];
  const toolNameByUseId = new Map<string, string>();
  let activity: string | null = null;
  let model: string | null = null;

  for (const raw of rawLines) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const type = typeof row.type === 'string' ? row.type : '';
    if (!type || SKIP_ENTRY_TYPES.has(type)) continue;

    const timestamp = asNonEmptyString(row.timestamp);
    const msg =
      row.message && typeof row.message === 'object'
        ? (row.message as Record<string, unknown>)
        : null;

    if (type === 'user') {
      if (row.isMeta === true) continue;
      const content = msg?.content;

      if (typeof content === 'string') {
        const trimmed = content.trim();
        if (trimmed) {
          steps.push({
            stepIndex: steps.length,
            kind: 'system',
            label: 'Prompt',
            text: clipBody(trimmed, MAX_STEP_TEXT_LEN),
            timestamp,
          });
        }
        continue;
      }

      if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== 'object') continue;
          const block = item as Record<string, unknown>;
          if (block.type === 'tool_result') {
            const toolUseId = asNonEmptyString(block.tool_use_id);
            const correlatedTool = toolUseId ? toolNameByUseId.get(toolUseId) : undefined;
            const isError = block.is_error === true;
            const extracted =
              extractTextFromContent(block.content) ||
              (typeof row.toolUseResult === 'string' ? row.toolUseResult.trim() : '');
            const label = correlatedTool
              ? isError
                ? `${correlatedTool} error`
                : correlatedTool
              : isError
                ? 'Error'
                : 'Result';
            steps.push({
              stepIndex: steps.length,
              kind: isError ? 'error' : 'result',
              label,
              text: clipBody(extracted || (isError ? 'Tool error' : '(empty)'), MAX_STEP_TEXT_LEN),
              timestamp,
            });
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            steps.push({
              stepIndex: steps.length,
              kind: 'system',
              label: 'Prompt',
              text: clipBody(block.text.trim(), MAX_STEP_TEXT_LEN),
              timestamp,
            });
          }
        }
      }
      continue;
    }

    if (type === 'assistant') {
      const msgModel = normalizeClaudeModel(msg?.model);
      if (msgModel) model = msgModel;

      if (row.isApiErrorMessage === true) {
        const errCode = asNonEmptyString(row.error);
        const body = extractTextFromContent(msg?.content) || errCode || 'API error';
        steps.push({
          stepIndex: steps.length,
          kind: 'error',
          label: errCode ? `API error (${errCode})` : 'API error',
          text: clipBody(body, MAX_STEP_TEXT_LEN),
          timestamp,
        });
        continue;
      }

      const content = msg?.content;
      if (typeof content === 'string') {
        const trimmed = content.trim();
        if (trimmed) {
          steps.push({
            stepIndex: steps.length,
            kind: 'reply',
            label: 'Reply',
            text: clipBody(trimmed, MAX_STEP_TEXT_LEN),
            timestamp,
          });
        }
        continue;
      }

      if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== 'object') continue;
          const block = item as Record<string, unknown>;
          const blockType = typeof block.type === 'string' ? block.type : '';

          if (blockType === 'thinking') {
            // Skip redacted/empty thinking blocks and avoid noisy reasoning dumps in steps.
            continue;
          }

          if (blockType === 'tool_use') {
            const toolUseId = asNonEmptyString(block.id);
            const toolName = asNonEmptyString(block.name) ?? 'tool';
            const toolInput =
              block.input && typeof block.input === 'object'
                ? (block.input as Record<string, unknown>)
                : null;
            if (toolUseId) {
              toolNameByUseId.set(toolUseId, toolName);
            }

            if (toolName === 'SubagentHandback') {
              const handbackMsg = asNonEmptyString(toolInput?.message) ?? '';
              activity = 'Handing back';
              steps.push({
                stepIndex: steps.length,
                kind: 'reply',
                label: 'Handback',
                text: clipBody(handbackMsg || '(handback)', MAX_STEP_TEXT_LEN),
                timestamp,
              });
            } else {
              const detail = extractClaudeToolDetail(toolInput);
              const summary = formatToolActivity(toolName, detail);
              activity = summary;
              steps.push({
                stepIndex: steps.length,
                kind: 'tool',
                label: toolName,
                text: summary,
                code: extractClaudeToolCode(toolInput),
                timestamp,
              });
            }
            continue;
          }

          if (blockType === 'text' && typeof block.text === 'string') {
            const trimmed = block.text.trim();
            if (trimmed) {
              steps.push({
                stepIndex: steps.length,
                kind: 'reply',
                label: 'Reply',
                text: clipBody(trimmed, MAX_STEP_TEXT_LEN),
                timestamp,
              });
            }
          }
        }
      }
    }
  }

  return { steps, activity, model };
}

/**
 * Parse a Claude Code 2.1.334 subagent JSONL slice into display steps, latest tool activity,
 * and resolved model name. Tolerates torn leading/trailing lines and skips non-display noise.
 */
export function parseClaudeSubagentTranscript(text: string): ParsedClaudeTranscript {
  return parseClaudeTranscriptRows(parseJsonLines(text));
}

function matchTeamMember(
  members: readonly ParsedTeamMember[],
  teamName: string,
  entry: TrackedSubagentEntry,
  metaName: string | null,
  parsedId: { memberName: string; teamName: string } | null,
  resumableName: string | null,
): ParsedTeamMember | null {
  const byExactId = members.find((m) => m.agentId === entry.subagentId);
  if (byExactId) return byExactId;

  const candidateNames = [metaName, parsedId?.memberName ?? null, entry.name, resumableName];
  for (const candidate of candidateNames) {
    if (!candidate) continue;
    const expectedAgentId = `${candidate}@${teamName}`;
    const hit = members.find((m) => m.name === candidate || m.agentId === expectedAgentId);
    if (hit) return hit;
  }
  return null;
}

/**
 * Read-only Claude Code (`claude`) subagent & Agent Teams adapter:
 * - validates `transcriptPath` safely and discovers `subagents/<subdir>/agent-<id>.jsonl`
 *   (e.g. `subagents/workflows/`) via a bounded 1-level scan,
 * - enriches names/roles/models/teamName/worktree/finished from sibling `agent-<id>.meta.json`
 *   and stat-cached `~/.claude/teams/<team>/config.json` (treating `isActive: false` as parked
 *   `waiting`, skipping reap on unreadable/torn config reads, and reaping only on missing config
 *   or absent member after observation or startup grace),
 * - reverse-scans multi-MB 2.1.334 subagent JSONLs in 256 KB chunks while skipping 220 KB
 *   `api-request-*` noise rows before `JSON.parse` and recovering the initial `Prompt` from head.
 */
export function createClaudeSubagentAdapter(
  opts: ClaudeSubagentAdapterOptions = {},
): SubagentEngineAdapter {
  const claudeHomeDir =
    opts.claudeHomeDir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const teamStartupGraceMs =
    opts.teamStartupGraceMs !== undefined ? opts.teamStartupGraceMs : DEFAULT_TEAM_STARTUP_GRACE_MS;
  const now = opts.now ?? Date.now;

  const metaCache = new Map<string, CachedEntry<ReadMetaResult>>();
  const teamCache = new Map<string, CachedTeamConfigEntry>();
  const activityCache = new Map<string, CachedEntry<SubagentActivityResult>>();
  const headPromptCache = new Map<string, CachedHeadPrompt>();
  const discoveredPathCache = new Map<string, string>();
  const observedTeamEntries = new Set<string>();

  function resolveEffectiveTranscriptPath(entry: TrackedSubagentEntry): string | null {
    if (!isSafePathSyntax(entry.transcriptPath)) return null;
    if (safeStat(entry.transcriptPath)) {
      discoveredPathCache.delete(entry.transcriptPath);
      return entry.transcriptPath;
    }

    const cached = discoveredPathCache.get(entry.transcriptPath);
    if (cached) {
      const cachedMeta = deriveMetaPath(cached);
      if (safeStat(cached) || (cachedMeta && safeStat(cachedMeta))) {
        return cached;
      }
      discoveredPathCache.delete(entry.transcriptPath);
    }

    const parentDir = dirname(entry.transcriptPath);
    if (basename(parentDir) !== 'subagents') {
      return null;
    }
    const fileName = basename(entry.transcriptPath);
    const metaFileName = fileName.endsWith('.jsonl')
      ? `${fileName.slice(0, -'.jsonl'.length)}.meta.json`
      : null;

    let scannedSubdirs = 0;
    try {
      const dirents = readdirSync(parentDir, { withFileTypes: true });
      for (const dirent of dirents) {
        if (!dirent.isDirectory()) continue;
        if (scannedSubdirs >= MAX_SUBAGENT_SUBDIRS) break;
        scannedSubdirs += 1;
        const candidate = join(parentDir, dirent.name, fileName);
        if (safeStat(candidate)) {
          discoveredPathCache.set(entry.transcriptPath, candidate);
          return candidate;
        }
        if (metaFileName && safeStat(join(parentDir, dirent.name, metaFileName))) {
          discoveredPathCache.set(entry.transcriptPath, candidate);
          return candidate;
        }
      }
    } catch {
      /* subagents dir may not exist yet */
    }
    return null;
  }

  function resolveMetaPath(entry: TrackedSubagentEntry): string | null {
    const effectiveTranscript = resolveEffectiveTranscriptPath(entry);
    if (effectiveTranscript) {
      return deriveMetaPath(effectiveTranscript);
    }
    return deriveMetaPath(entry.transcriptPath);
  }

  function readMetaCached(metaPath: string): ReadMetaResult | null {
    const stat = safeStat(metaPath);
    if (!stat) {
      metaCache.delete(metaPath);
      return null;
    }
    const key = statKey(stat);
    const cached = metaCache.get(metaPath);
    if (cached && cached.key === key) {
      return cached.value;
    }
    const read = readFileTail(metaPath, META_MAX_BYTES, stat);
    let parsed: RawMetaJson | null = null;
    if (read && !read.truncated) {
      try {
        const obj: unknown = JSON.parse(read.text);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj as RawMetaJson;
        }
      } catch {
        parsed = null;
      }
    }
    const value: ReadMetaResult = { raw: parsed, mtimeMs: stat.mtimeMs };
    metaCache.set(metaPath, { key, value });
    return value;
  }

  function readTeamConfigCached(teamName: string): TeamConfigReadResult {
    if (!isSafeTeamName(teamName)) {
      return { status: 'unreadable', lastGood: null };
    }
    const configPath = join(claudeHomeDir, 'teams', teamName, 'config.json');
    const cached = teamCache.get(configPath);
    const prevGood = cached?.lastGood ?? null;

    let stat: Stats;
    try {
      stat = statSync(configPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        teamCache.delete(configPath);
        return { status: 'missing' };
      }
      return { status: 'unreadable', lastGood: prevGood };
    }

    if (!stat.isFile()) {
      return { status: 'unreadable', lastGood: prevGood };
    }

    const key = statKey(stat);
    if (cached && cached.key === key) {
      return cached.result;
    }

    const read = readFileTail(configPath, TEAM_CONFIG_MAX_BYTES, stat);
    if (!read) {
      return { status: 'unreadable', lastGood: prevGood };
    }
    if (read.truncated) {
      const result: TeamConfigReadResult = { status: 'unreadable', lastGood: prevGood };
      teamCache.set(configPath, { key, result, lastGood: prevGood });
      return result;
    }

    try {
      const obj: unknown = JSON.parse(read.text);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rec = obj as { name?: unknown; members?: unknown };
        if (Array.isArray(rec.members)) {
          const members: ParsedTeamMember[] = [];
          for (const m of rec.members) {
            if (!m || typeof m !== 'object') continue;
            const rawMember = m as RawTeamMember;
            members.push({
              agentId: asNonEmptyString(rawMember.agentId),
              name: asNonEmptyString(rawMember.name),
              agentType: asNonEmptyString(rawMember.agentType),
              model: normalizeClaudeModel(rawMember.model),
              isActive: typeof rawMember.isActive === 'boolean' ? rawMember.isActive : null,
            });
          }
          const config: ParsedTeamConfig = {
            name: asNonEmptyString(rec.name),
            members,
          };
          const result: TeamConfigReadResult = { status: 'ok', config, mtimeMs: stat.mtimeMs };
          teamCache.set(configPath, { key, result, lastGood: config });
          return result;
        }
      }
    } catch {
      /* torn/corrupt JSON write -> fall through to unreadable */
    }

    const result: TeamConfigReadResult = { status: 'unreadable', lastGood: prevGood };
    teamCache.set(configPath, { key, result, lastGood: prevGood });
    return result;
  }

  function readHeadPromptCached(filePath: string, stat: Stats): SwarmTranscriptStep | null {
    const cached = headPromptCache.get(filePath);
    if (
      cached &&
      cached.ino === stat.ino &&
      stat.size >= cached.minSize &&
      (cached.step !== null || stat.size === cached.minSize)
    ) {
      return cached.step;
    }
    const headText = readFileHead(filePath, HEAD_PROMPT_MAX_BYTES, stat);
    let step: SwarmTranscriptStep | null = null;
    if (headText) {
      const lines = headText.split(/\r?\n/);
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || isLikelyNoiseJsonlLine(trimmed)) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const one = parseClaudeTranscriptRows([parsed]);
        const promptStep = one.steps.find((s) => s.kind === 'system' && s.label === 'Prompt');
        if (promptStep) {
          step = promptStep;
          break;
        }
      }
    }
    headPromptCache.set(filePath, {
      ino: stat.ino,
      minSize: Math.min(stat.size, HEAD_PROMPT_MAX_BYTES),
      step,
    });
    return step;
  }

  function inspectMetaAndTeam(entry: TrackedSubagentEntry): {
    meta: SubagentMetadata | null;
    state: SwarmWorkerState | undefined;
    finished: boolean | undefined;
  } {
    const metaPath = resolveMetaPath(entry);
    const metaRead = metaPath ? readMetaCached(metaPath) : null;
    const rawMeta = metaRead?.raw ?? null;
    const metaMtimeMs = metaRead?.mtimeMs ?? 0;

    const metaName = asNonEmptyString(rawMeta?.name);
    const metaDescription = asNonEmptyString(rawMeta?.description);
    const metaTeamRaw = asNonEmptyString(rawMeta?.teamName);
    const metaTeam = isSafeTeamName(metaTeamRaw) ? metaTeamRaw : null;
    const metaTaskKind = asNonEmptyString(rawMeta?.taskKind);
    const parsedId = splitTeammateId(entry.subagentId);
    const resumableName = extractNameFromResumableId(entry.subagentId);

    const entryTeam = isSafeTeamName(entry.teamName) ? entry.teamName : null;
    const candidateTeam = entryTeam ?? metaTeam ?? parsedId?.teamName ?? null;
    const teamResult = candidateTeam ? readTeamConfigCached(candidateTeam) : null;
    const effectiveTeamConfig =
      teamResult?.status === 'ok'
        ? teamResult.config
        : teamResult?.status === 'unreadable'
          ? teamResult.lastGood
          : null;

    const matchedMember =
      effectiveTeamConfig && candidateTeam
        ? matchTeamMember(
            effectiveTeamConfig.members,
            candidateTeam,
            entry,
            metaName,
            parsedId,
            resumableName,
          )
        : null;

    let teamFinished = false;
    let teamState: SwarmWorkerState | undefined;
    if (candidateTeam && teamResult) {
      if (teamResult.status === 'ok') {
        if (matchedMember) {
          observedTeamEntries.add(entry.id);
          if (matchedMember.isActive === false && teamResult.mtimeMs >= entry.lastHookAt) {
            teamState = 'waiting';
          }
        } else {
          const pastGrace = now() - entry.startedAt >= teamStartupGraceMs;
          if (observedTeamEntries.has(entry.id) || pastGrace) {
            teamFinished = true;
          }
        }
      } else if (teamResult.status === 'missing') {
        const pastGrace = now() - entry.startedAt >= teamStartupGraceMs;
        if (observedTeamEntries.has(entry.id) || pastGrace) {
          teamFinished = true;
        }
      }
      // status === 'unreadable': skip reap decision completely and keep lastGood metadata.
    }

    const metaFinished =
      rawMeta?.finished === true
        ? metaMtimeMs >= entry.lastHookAt
          ? true
          : undefined
        : rawMeta?.finished === false
          ? false
          : undefined;
    const finished =
      metaFinished === true || teamFinished ? true : metaFinished === false ? false : undefined;

    if (!rawMeta && !matchedMember && !parsedId && finished === undefined) {
      return { meta: null, state: teamState, finished: undefined };
    }

    const isTeammate =
      metaTaskKind === 'in_process_teammate' ||
      Boolean(metaTeam) ||
      Boolean(matchedMember) ||
      Boolean(parsedId);

    const metaRole =
      asNonEmptyString(rawMeta?.agentType) ?? asNonEmptyString(rawMeta?.spawnedAgentType);
    const metaModel =
      normalizeClaudeModel(rawMeta?.pickedEffortModel) ?? normalizeClaudeModel(rawMeta?.model);
    const hasWorktree =
      Boolean(asNonEmptyString(rawMeta?.worktreePath)) ||
      rawMeta?.spawnedWithWorktree === true ||
      Boolean(asNonEmptyString(rawMeta?.worktreeBranch));
    const metaWorkspace = hasWorktree
      ? 'worktree'
      : (asNonEmptyString(rawMeta?.isolation) ?? asNonEmptyString(rawMeta?.workspaceMode));

    // Prefer explicit concise name (`config.json` member name or `.meta.json` `name`) over `description`.
    const bestRawName = matchedMember?.name ?? metaName ?? parsedId?.memberName ?? metaDescription;
    const name = bestRawName ? truncateText(bestRawName, MAX_SUBAGENT_NAME_LEN) : null;
    const role = matchedMember?.agentType ?? metaRole ?? (isTeammate ? 'teammate' : null);
    const model = matchedMember?.model ?? metaModel ?? null;
    const teamName = effectiveTeamConfig?.name ?? candidateTeam ?? null;

    const result: SubagentMetadata = {
      name,
      role,
      model,
      workspaceMode: metaWorkspace,
      teamName,
    };
    if (isTeammate) {
      result.isTeammate = true;
    }
    if (finished !== undefined) {
      result.finished = finished;
    }
    return { meta: result, state: teamState, finished };
  }

  function pruneMap<T>(cache: Map<string, T>, keep: Set<string>): void {
    for (const k of [...cache.keys()]) {
      if (!keep.has(k)) cache.delete(k);
    }
  }

  return {
    engine: 'claude',

    resolveMetadata(entry) {
      return inspectMetaAndTeam(entry).meta;
    },

    readActivity(entry) {
      const { state, finished } = inspectMetaAndTeam(entry);
      const overlay = (base: SubagentActivityResult): SubagentActivityResult => {
        if (state === undefined && finished === undefined) return base;
        const out: SubagentActivityResult = { ...base };
        if (state !== undefined) out.state = state;
        if (finished !== undefined) out.finished = finished;
        return out;
      };

      const transcriptPath = resolveEffectiveTranscriptPath(entry);
      if (!transcriptPath) {
        return overlay({ activity: null, model: null, mtimeMs: 0 });
      }

      const stat = safeStat(transcriptPath);
      if (!stat) {
        activityCache.delete(transcriptPath);
        return overlay({ activity: null, model: null, mtimeMs: 0 });
      }

      const key = statKey(stat);
      const cached = activityCache.get(transcriptPath);
      if (cached && cached.key === key) {
        return overlay(cached.value);
      }

      let activity: string | null = null;
      let model: string | null = null;
      scanFileLinesBackward(transcriptPath, stat, ACTIVITY_MAX_SCAN_BYTES, (line) => {
        if (isLikelyNoiseJsonlLine(line)) return false;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return false;
        }
        if (!parsed || typeof parsed !== 'object') return false;
        const row = parsed as Record<string, unknown>;
        const extracted = extractRowActivityAndModel(row);
        if (activity === null && extracted.activity !== null) {
          activity = extracted.activity;
        }
        if (model === null && extracted.model !== null) {
          model = extracted.model;
        }
        return activity !== null && model !== null;
      });

      const baseResult: SubagentActivityResult = {
        activity,
        model,
        mtimeMs: stat.mtimeMs,
      };
      activityCache.set(transcriptPath, { key, value: baseResult });
      return overlay(baseResult);
    },

    readTranscript(entry, maxSteps): SubagentTranscriptResult {
      const transcriptPath = resolveEffectiveTranscriptPath(entry);
      if (!transcriptPath) {
        return { steps: [], truncated: false };
      }
      const stat = safeStat(transcriptPath);
      if (!stat) {
        return { steps: [], truncated: false };
      }

      const reversedRows: Record<string, unknown>[] = [];
      let collectedSteps = 0;
      let extraToolUseSearch = 0;

      const { reachedStart } = scanFileLinesBackward(
        transcriptPath,
        stat,
        TRANSCRIPT_MAX_SCAN_BYTES,
        (line) => {
          if (isLikelyNoiseJsonlLine(line)) return false;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            return false;
          }
          if (!parsed || typeof parsed !== 'object') return false;
          const row = parsed as Record<string, unknown>;
          const stepCount = countRowDisplaySteps(row);
          if (stepCount <= 0) return false;

          reversedRows.push(row);
          collectedSteps += stepCount;

          if (collectedSteps >= maxSteps) {
            // If the oldest collected row is a tool_result, scan up to 1 extra row so its
            // preceding assistant tool_use can correlate the tool name.
            if (extraToolUseSearch === 0 && rowContainsToolResult(row)) {
              extraToolUseSearch = 1;
              return false;
            }
            return true;
          }
          return false;
        },
      );

      reversedRows.reverse();
      const parsed = parseClaudeTranscriptRows(reversedRows);
      const rawSteps = parsed.steps;
      const truncated = !reachedStart || rawSteps.length > maxSteps;

      let steps: SwarmTranscriptStep[];
      if (!reachedStart && maxSteps > 1) {
        const headPrompt = readHeadPromptCached(transcriptPath, stat);
        const tailLimit = headPrompt ? maxSteps - 1 : maxSteps;
        const tailSteps =
          rawSteps.length > tailLimit ? rawSteps.slice(rawSteps.length - tailLimit) : rawSteps;
        const alreadyHasPrompt =
          headPrompt !== null &&
          tailSteps.some(
            (s) =>
              s.kind === 'system' &&
              s.label === 'Prompt' &&
              s.text === headPrompt.text &&
              s.timestamp === headPrompt.timestamp,
          );
        steps = headPrompt && !alreadyHasPrompt ? [headPrompt, ...tailSteps] : tailSteps;
      } else {
        steps = rawSteps.length > maxSteps ? rawSteps.slice(rawSteps.length - maxSteps) : rawSteps;
      }

      const reindexed = steps.map((s, idx) => ({ ...s, stepIndex: idx }));
      return { steps: reindexed, truncated };
    },

    pruneCaches(entries) {
      const keepMeta = new Set<string>();
      const keepTeams = new Set<string>();
      const keepTranscripts = new Set<string>();
      const keepDiscovered = new Set<string>();
      const keepObserved = new Set<string>();

      for (const entry of entries) {
        if (entry.engine !== 'claude') continue;
        keepObserved.add(entry.id);

        if (isSafePathSyntax(entry.transcriptPath)) {
          keepDiscovered.add(entry.transcriptPath);
          keepTranscripts.add(entry.transcriptPath);
          const directMeta = deriveMetaPath(entry.transcriptPath);
          if (directMeta) keepMeta.add(directMeta);

          const discovered = discoveredPathCache.get(entry.transcriptPath);
          if (discovered) {
            keepTranscripts.add(discovered);
            const discMeta = deriveMetaPath(discovered);
            if (discMeta) keepMeta.add(discMeta);
          }
        }

        const parsedId = splitTeammateId(entry.subagentId);
        const team = isSafeTeamName(entry.teamName) ? entry.teamName : (parsedId?.teamName ?? null);
        if (team) {
          keepTeams.add(join(claudeHomeDir, 'teams', team, 'config.json'));
        }
      }

      pruneMap(metaCache, keepMeta);
      pruneMap(teamCache, keepTeams);
      pruneMap(activityCache, keepTranscripts);
      pruneMap(headPromptCache, keepTranscripts);
      pruneMap(discoveredPathCache, keepDiscovered);
      for (const id of [...observedTeamEntries]) {
        if (!keepObserved.has(id)) observedTeamEntries.delete(id);
      }
    },
  };
}
