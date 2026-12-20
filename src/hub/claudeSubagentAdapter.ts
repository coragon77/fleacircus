import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { SwarmTranscriptStep } from '../shared/types.js';
import { formatToolActivity } from './hooks.js';
import type {
  SubagentActivityResult,
  SubagentEngineAdapter,
  SubagentMetadata,
  SubagentTranscriptResult,
  TrackedSubagentEntry,
} from './subagentTracker.js';
import {
  DETAIL_TRANSCRIPT_TAIL_BYTES,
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
const CLAUDE_TRANSCRIPT_TAIL_BYTES = DETAIL_TRANSCRIPT_TAIL_BYTES; // 512 KB
const MAX_SUBAGENT_NAME_LEN = 40;
const MAX_STEP_TEXT_LEN = 4000;
const MAX_STEP_CODE_LEN = 500;
const SAFE_TEAM_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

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

interface RawMetaJson {
  agentType?: unknown;
  description?: unknown;
  model?: unknown;
  pickedEffortModel?: unknown;
  requestShape?: unknown;
  isolation?: unknown;
  workspaceMode?: unknown;
  finished?: unknown;
}

interface RawTeamMember {
  agentId?: unknown;
  name?: unknown;
  agentType?: unknown;
  model?: unknown;
}

interface ParsedTeamConfig {
  name: string | null;
  members: Array<{
    agentId: string | null;
    name: string | null;
    agentType: string | null;
    model: string | null;
  }>;
}

export interface ParsedClaudeTranscript {
  steps: SwarmTranscriptStep[];
  activity: string | null;
  model: string | null;
}

export interface ClaudeSubagentAdapterOptions {
  /** Override `~/.claude` directory (used by isolated tests for `teams/<team>/config.json`). */
  claudeHomeDir?: string;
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

function deriveMetaPath(transcriptPath: string | null): string | null {
  if (!isSafePathSyntax(transcriptPath)) return null;
  if (!transcriptPath.endsWith('.jsonl')) return null;
  return `${transcriptPath.slice(0, -'.jsonl'.length)}.meta.json`;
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

/**
 * Parse a Claude Code 2.1.334 subagent JSONL tail into display steps, latest tool activity,
 * and resolved model name. Tolerates torn leading/trailing lines and skips non-display noise.
 */
export function parseClaudeSubagentTranscript(text: string): ParsedClaudeTranscript {
  const rawLines = parseJsonLines(text);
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
 * Read-only Claude Code (`claude`) subagent & Agent Teams adapter:
 * - validates `transcriptPath` safely before touching disk,
 * - enriches names/roles/models/finished from sibling `agent-<id>.meta.json` and optional
 *   `~/.claude/teams/<team>/config.json`,
 * - tails noisy 2.1.334 subagent JSONLs (512 KB bounded) for live activity and viewer steps.
 */
export function createClaudeSubagentAdapter(
  opts: ClaudeSubagentAdapterOptions = {},
): SubagentEngineAdapter {
  const claudeHomeDir =
    opts.claudeHomeDir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');

  const metaCache = new Map<string, CachedEntry<RawMetaJson | null>>();
  const teamCache = new Map<string, CachedEntry<ParsedTeamConfig | null>>();
  const activityCache = new Map<string, CachedEntry<SubagentActivityResult>>();

  function resolveValidatedTranscriptPath(entry: TrackedSubagentEntry): string | null {
    if (!isSafePathSyntax(entry.transcriptPath)) return null;
    return safeStat(entry.transcriptPath) ? entry.transcriptPath : null;
  }

  function readMetaCached(metaPath: string): RawMetaJson | null {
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
    metaCache.set(metaPath, { key, value: parsed });
    return parsed;
  }

  function readTeamConfigCached(teamName: string): ParsedTeamConfig | null {
    if (!isSafeTeamName(teamName)) return null;
    const configPath = join(claudeHomeDir, 'teams', teamName, 'config.json');
    const stat = safeStat(configPath);
    if (!stat) {
      teamCache.delete(configPath);
      return null;
    }
    const key = statKey(stat);
    const cached = teamCache.get(configPath);
    if (cached && cached.key === key) {
      return cached.value;
    }
    const read = readFileTail(configPath, TEAM_CONFIG_MAX_BYTES, stat);
    let parsed: ParsedTeamConfig | null = null;
    if (read && !read.truncated) {
      try {
        const obj: unknown = JSON.parse(read.text);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const rec = obj as { name?: unknown; members?: unknown };
          const members: ParsedTeamConfig['members'] = [];
          if (Array.isArray(rec.members)) {
            for (const m of rec.members) {
              if (!m || typeof m !== 'object') continue;
              const rawMember = m as RawTeamMember;
              members.push({
                agentId: asNonEmptyString(rawMember.agentId),
                name: asNonEmptyString(rawMember.name),
                agentType: asNonEmptyString(rawMember.agentType),
                model: normalizeClaudeModel(rawMember.model),
              });
            }
          }
          parsed = {
            name: asNonEmptyString(rec.name),
            members,
          };
        }
      } catch {
        parsed = null;
      }
    }
    teamCache.set(configPath, { key, value: parsed });
    return parsed;
  }

  function pruneMap<T>(cache: Map<string, CachedEntry<T>>, keep: Set<string>): void {
    for (const k of [...cache.keys()]) {
      if (!keep.has(k)) cache.delete(k);
    }
  }

  return {
    engine: 'claude',

    resolveMetadata(entry) {
      const metaPath = deriveMetaPath(entry.transcriptPath);
      const rawMeta = metaPath ? readMetaCached(metaPath) : null;

      const parsedId = splitTeammateId(entry.subagentId);
      const candidateTeam = isSafeTeamName(entry.teamName)
        ? entry.teamName
        : (parsedId?.teamName ?? null);
      const teamConfig = candidateTeam ? readTeamConfigCached(candidateTeam) : null;

      let matchedMember: ParsedTeamConfig['members'][number] | null = null;
      if (teamConfig) {
        matchedMember =
          teamConfig.members.find((m) => m.agentId === entry.subagentId) ??
          (parsedId ? teamConfig.members.find((m) => m.name === parsedId.memberName) : undefined) ??
          teamConfig.members.find((m) => m.name === entry.name) ??
          null;
      }

      if (!rawMeta && !matchedMember && !parsedId) {
        return null;
      }

      const metaName = asNonEmptyString(rawMeta?.description);
      const metaRole = asNonEmptyString(rawMeta?.agentType);
      const metaModel =
        normalizeClaudeModel(rawMeta?.pickedEffortModel) ?? normalizeClaudeModel(rawMeta?.model);
      const metaWorkspace =
        asNonEmptyString(rawMeta?.isolation) ?? asNonEmptyString(rawMeta?.workspaceMode);
      const finished = typeof rawMeta?.finished === 'boolean' ? rawMeta.finished : undefined;

      // Prefer concise teammate name over a long prompt description when this is a team member.
      const bestRawName = matchedMember?.name ?? parsedId?.memberName ?? metaName;
      const name = bestRawName ? truncateText(bestRawName, MAX_SUBAGENT_NAME_LEN) : null;
      const role = matchedMember?.agentType ?? metaRole ?? (parsedId ? 'teammate' : null);
      const model = matchedMember?.model ?? metaModel ?? null;
      const teamName = teamConfig?.name ?? candidateTeam ?? null;

      const result: SubagentMetadata = {
        name,
        role,
        model,
        workspaceMode: metaWorkspace,
        teamName,
      };
      if (finished !== undefined) {
        result.finished = finished;
      }
      return result;
    },

    readActivity(entry) {
      const metaPath = deriveMetaPath(entry.transcriptPath);
      const rawMeta = metaPath ? readMetaCached(metaPath) : null;
      const finished = typeof rawMeta?.finished === 'boolean' ? rawMeta.finished : undefined;

      const transcriptPath = resolveValidatedTranscriptPath(entry);
      if (!transcriptPath) {
        return { activity: null, model: null, finished, mtimeMs: 0 };
      }

      const stat = safeStat(transcriptPath);
      if (!stat) {
        activityCache.delete(transcriptPath);
        return { activity: null, model: null, finished, mtimeMs: 0 };
      }

      const key = statKey(stat);
      const cached = activityCache.get(transcriptPath);
      if (cached && cached.key === key) {
        return finished !== undefined ? { ...cached.value, finished } : cached.value;
      }

      const read = readFileTail(transcriptPath, CLAUDE_TRANSCRIPT_TAIL_BYTES, stat);
      const parsed = read ? parseClaudeSubagentTranscript(read.text) : null;
      const baseResult: SubagentActivityResult = {
        activity: parsed?.activity ?? null,
        model: parsed?.model ?? null,
        mtimeMs: stat.mtimeMs,
      };
      activityCache.set(transcriptPath, { key, value: baseResult });
      return finished !== undefined ? { ...baseResult, finished } : baseResult;
    },

    readTranscript(entry, maxSteps): SubagentTranscriptResult {
      const transcriptPath = resolveValidatedTranscriptPath(entry);
      if (!transcriptPath) {
        return { steps: [], truncated: false };
      }
      const tail = readFileTail(transcriptPath, CLAUDE_TRANSCRIPT_TAIL_BYTES);
      if (!tail) {
        return { steps: [], truncated: false };
      }
      const parsed = parseClaudeSubagentTranscript(tail.text);
      const truncated = tail.truncated || parsed.steps.length > maxSteps;
      const steps =
        parsed.steps.length > maxSteps
          ? parsed.steps.slice(parsed.steps.length - maxSteps)
          : parsed.steps;
      return { steps, truncated };
    },

    pruneCaches(entries) {
      const keepMeta = new Set<string>();
      const keepTeams = new Set<string>();
      const keepTranscripts = new Set<string>();

      for (const entry of entries) {
        if (entry.engine !== 'claude') continue;
        const metaPath = deriveMetaPath(entry.transcriptPath);
        if (metaPath) keepMeta.add(metaPath);

        const parsedId = splitTeammateId(entry.subagentId);
        const team = isSafeTeamName(entry.teamName) ? entry.teamName : (parsedId?.teamName ?? null);
        if (team) {
          keepTeams.add(join(claudeHomeDir, 'teams', team, 'config.json'));
        }

        if (isSafePathSyntax(entry.transcriptPath)) {
          keepTranscripts.add(entry.transcriptPath);
        }
      }

      pruneMap(metaCache, keepMeta);
      pruneMap(teamCache, keepTeams);
      pruneMap(activityCache, keepTranscripts);
    },
  };
}
