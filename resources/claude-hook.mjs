#!/usr/bin/env node
import { dirname, join } from 'node:path';
import {
  DRAIN_HOOK_TIMEOUT_MS,
  extractToolDetail,
  readStdinJson,
  sendHookEvent,
  trimLastText,
  trimPromptPreview,
} from './hook-client.mjs';

const rawEvent = process.argv[2] || '';
if (!process.env.FLEACIRCUS_SOCK || !process.env.FLEACIRCUS_AGENT_ID) {
  process.exit(0);
}

const input = await readStdinJson();

function asNonEmptyString(val) {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed : undefined;
}

function isSafePathSegment(val) {
  if (typeof val !== 'string' || !val) return false;
  if (val === '.' || val === '..') return false;
  if (val.includes('/') || val.includes('\\') || val.includes('..') || val.includes('\0')) {
    return false;
  }
  return true;
}

function teamFromTeammateId(val) {
  const s = asNonEmptyString(val);
  if (!s) return undefined;
  const at = s.lastIndexOf('@');
  if (at <= 0 || at >= s.length - 1) return undefined;
  return asNonEmptyString(s.slice(at + 1));
}

function fallbackPointer(n) {
  return `You have ${n} unread fleacircus mail${n === 1 ? '' : 's'}. Run \`fleacircus inbox\` to read ${n === 1 ? 'it' : 'them'}.`;
}

// Strict subagent discriminator: Claude sets `agent_id` ONLY inside subagents / in-process teammates.
// NEVER check `agent_type` — main-thread `--agent` sessions set `agent_type` without `agent_id`.
const subagentId = asNonEmptyString(input.agent_id);
const sessionId = asNonEmptyString(input.session_id);
const model = asNonEmptyString(input.model);
const agentType = asNonEmptyString(input.agent_type);
const parentTranscriptPath = asNonEmptyString(input.transcript_path);

function deriveSubagentTranscriptPath(targetAgentId, explicitPath) {
  const explicit = asNonEmptyString(explicitPath);
  if (explicit && explicit !== parentTranscriptPath) {
    return explicit;
  }
  if (!parentTranscriptPath || !sessionId || !targetAgentId) return undefined;
  if (!isSafePathSegment(sessionId) || !isSafePathSegment(targetAgentId)) return undefined;
  return join(
    dirname(parentTranscriptPath),
    sessionId,
    'subagents',
    `agent-${targetAgentId}.jsonl`,
  );
}

// --- Isolated subagent & teammate lifecycle hooks (never mutate parent state or print stdout) ---

if (rawEvent === 'SubagentStart') {
  if (!subagentId) process.exit(0);
  await sendHookEvent({
    engine: 'claude',
    event: 'subagent_start',
    subagentId,
    parentSessionId: sessionId,
    transcriptPath: deriveSubagentTranscriptPath(subagentId, input.agent_transcript_path),
    subagentRole: agentType,
    subagentState: 'working',
    model,
  });
  process.exit(0);
}

if (rawEvent === 'SubagentStop') {
  if (!subagentId) process.exit(0);
  await sendHookEvent({
    engine: 'claude',
    event: 'subagent_stop',
    subagentId,
    parentSessionId: sessionId,
    transcriptPath: deriveSubagentTranscriptPath(subagentId, input.agent_transcript_path),
    subagentRole: agentType,
    stopReason: 'normal',
  });
  process.exit(0);
}

if (rawEvent === 'TeammateIdle') {
  if (!subagentId) process.exit(0);
  const teammateName = asNonEmptyString(input.teammate_name);
  const teamName = asNonEmptyString(input.team_name);
  await sendHookEvent({
    engine: 'claude',
    event: 'subagent_activity',
    subagentId,
    parentSessionId: sessionId,
    transcriptPath: deriveSubagentTranscriptPath(subagentId, input.agent_transcript_path),
    subagentState: 'waiting',
    subagentName: teammateName,
    subagentTeam: teamName,
    subagentRole: agentType || 'teammate',
    detail: 'Idle',
  });
  process.exit(0);
}

if (rawEvent === 'StopFailure' && subagentId) {
  await sendHookEvent({
    engine: 'claude',
    event: 'subagent_stop',
    subagentId,
    parentSessionId: sessionId,
    transcriptPath: deriveSubagentTranscriptPath(subagentId, input.agent_transcript_path),
    subagentRole: agentType,
    stopReason: 'error',
    detail: asNonEmptyString(input.error) || asNonEmptyString(input.error_details),
  });
  process.exit(0);
}

if (
  subagentId &&
  (rawEvent === 'PreToolUse' || rawEvent === 'PostToolUse' || rawEvent === 'PostToolUseFailure')
) {
  const toolName = asNonEmptyString(input.tool_name);
  const toolDetail =
    toolName === 'SubagentHandback' ? 'Handing back' : extractToolDetail(input.tool_input);
  await sendHookEvent({
    engine: 'claude',
    event: 'subagent_activity',
    subagentId,
    parentSessionId: sessionId,
    transcriptPath: deriveSubagentTranscriptPath(subagentId, input.agent_transcript_path),
    subagentRole: agentType,
    subagentState: 'working',
    model,
    tool: toolName,
    detail: toolDetail,
  });
  process.exit(0);
}

// Ignore any other hook event firing inside a subagent context so parent state stays isolated.
if (subagentId) {
  process.exit(0);
}

// --- Parent main-thread hook handling ---

let normalized = null;
let detail;
let source;
let stopHookActive = false;
let lastText;
let stopReason;
let backgroundActive;
let activeSubagentIds;
let promptPreview;
let spawnedSubagentPayload = null;

switch (rawEvent) {
  case 'SessionStart':
    normalized = 'session_start';
    source = typeof input.source === 'string' ? input.source : undefined;
    break;
  case 'SessionEnd':
    normalized = 'session_end';
    break;
  case 'UserPromptSubmit': {
    normalized = 'prompt_submit';
    const rawPrompt = typeof input.prompt === 'string' ? input.prompt.trimStart() : '';
    const isSyntheticWakeup =
      rawPrompt.startsWith('<agent-message ') || rawPrompt.startsWith('<task-notification>');
    promptPreview = isSyntheticWakeup ? undefined : trimPromptPreview(input.prompt);
    break;
  }
  case 'PreToolUse':
    normalized = 'tool_start';
    detail = extractToolDetail(input.tool_input);
    break;
  case 'PostToolUse': {
    normalized = 'tool_end';
    const toolResp =
      input.tool_response && typeof input.tool_response === 'object' ? input.tool_response : null;
    const toolIn =
      input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : null;
    const status = toolResp && typeof toolResp.status === 'string' ? toolResp.status : '';
    if (
      input.tool_name === 'Agent' &&
      (status === 'teammate_spawned' || status === 'async_launched')
    ) {
      // In Claude Code 2.1.334, in-process teammates run under resumableAgentId (`agent_id` / `agentId`:
      // `a<name>-<16hex>`), while `teammate_id` is `name@team`. Prefer `agent_id`/`agentId` and fall back
      // to `teammate_id` only if neither is present (e.g. split-pane or legacy payloads).
      const spawnedId =
        asNonEmptyString(toolResp.agent_id) ||
        asNonEmptyString(toolResp.agentId) ||
        asNonEmptyString(toolResp.teammate_id);
      if (spawnedId) {
        spawnedSubagentPayload = {
          engine: 'claude',
          event: status === 'teammate_spawned' ? 'subagent_start' : 'subagent_activity',
          subagentId: spawnedId,
          parentSessionId: sessionId,
          transcriptPath: deriveSubagentTranscriptPath(spawnedId, toolResp.agent_transcript_path),
          subagentName:
            asNonEmptyString(toolResp.name) ||
            asNonEmptyString(toolIn?.name) ||
            asNonEmptyString(toolResp.description) ||
            asNonEmptyString(toolIn?.description),
          subagentTeam:
            asNonEmptyString(toolResp.team_name) ||
            asNonEmptyString(toolIn?.team_name) ||
            teamFromTeammateId(toolResp.teammate_id),
          subagentRole:
            asNonEmptyString(toolResp.agent_type) ||
            asNonEmptyString(toolResp.agentType) ||
            asNonEmptyString(toolIn?.subagent_type) ||
            (status === 'teammate_spawned' ? 'teammate' : undefined),
          model:
            asNonEmptyString(toolResp.resolvedModel) ||
            asNonEmptyString(toolResp.model) ||
            asNonEmptyString(toolIn?.model),
          subagentWorkspaceMode: asNonEmptyString(toolIn?.isolation),
          subagentState: 'working',
        };
      }
    }
    break;
  }
  case 'PostToolUseFailure':
    normalized = 'tool_end';
    break;
  case 'Notification': {
    const ntype = String(input.notification_type || input.type || '');
    if (ntype === 'permission_prompt' || ntype === 'elicitation_dialog') {
      normalized = 'permission_prompt';
      detail = String(input.message || ntype);
    } else if (ntype === 'idle_prompt') {
      normalized = 'idle_prompt';
    }
    break;
  }
  case 'Stop':
    normalized = 'turn_end';
    stopHookActive = Boolean(input.stop_hook_active);
    lastText = trimLastText(input.last_assistant_message);
    stopReason = 'normal';
    backgroundActive = Array.isArray(input.background_tasks) && input.background_tasks.length > 0;
    if (Array.isArray(input.background_tasks)) {
      activeSubagentIds = input.background_tasks
        .filter(
          (t) =>
            t &&
            typeof t === 'object' &&
            t.type === 'subagent' &&
            t.status === 'running' &&
            typeof t.id === 'string' &&
            t.id.trim().length > 0,
        )
        .map((t) => t.id.trim());
    }
    break;
  case 'StopFailure':
    normalized = 'turn_end';
    stopHookActive = true;
    stopReason = 'error';
    break;
}

if (!normalized) process.exit(0);

const timeoutMs =
  rawEvent === 'Stop' || rawEvent === 'UserPromptSubmit' ? DRAIN_HOOK_TIMEOUT_MS : undefined;

const parentPayload = {
  engine: 'claude',
  event: normalized,
  tool: typeof input.tool_name === 'string' ? input.tool_name : undefined,
  detail,
  source,
  model,
  sessionId,
  stopHookActive,
  lastText,
  stopReason,
  backgroundActive,
  activeSubagentIds,
  promptPreview,
};

const reply = spawnedSubagentPayload
  ? (
      await Promise.all([
        sendHookEvent(parentPayload, timeoutMs),
        sendHookEvent(spawnedSubagentPayload),
      ])
    )[0]
  : await sendHookEvent(parentPayload, timeoutMs);

// D7/D7b: Turn-end unread mail delivery via official Claude Stop hook (guarded by stop_hook_active).
if (rawEvent === 'Stop' && !stopHookActive && (reply.inlineMail || reply.unreadCount > 0)) {
  const text = reply.inlineMail || fallbackPointer(reply.unreadCount);
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason: text })}\n`);
  if (reply.inlineMail && reply.deliveryToken) {
    await sendHookEvent(
      { engine: 'claude', event: 'mail_ack', deliveryToken: reply.deliveryToken },
      500,
    );
  }
} else if (rawEvent === 'UserPromptSubmit' && (reply.inlineMail || reply.unreadCount > 0)) {
  const text = reply.inlineMail || fallbackPointer(reply.unreadCount);
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: text,
      },
    })}\n`,
  );
  if (reply.inlineMail && reply.deliveryToken) {
    await sendHookEvent(
      { engine: 'claude', event: 'mail_ack', deliveryToken: reply.deliveryToken },
      500,
    );
  }
}
