#!/usr/bin/env node
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import {
  DRAIN_HOOK_TIMEOUT_MS,
  readStdinJson,
  sendHookEvent,
  trimLastText,
  trimPromptPreview,
} from './hook-client.mjs';

const TRANSCRIPT_TAIL_BYTES = 65536;
const SUBAGENT_HEAD_BYTES = 2048;
const FIRST_PROMPT_HEAD_BYTES = 8192;
const SUBAGENT_SENDER_RE = /\[Message\]\s+timestamp=[^\r\n]*?\bsender=[0-9a-f-]{36}\b/;

/**
 * Read the first user-prompt line from step 0 of an agy transcript (bounded 8 KB read).
 * Returns undefined on subagent/system transcripts or malformed/missing files.
 */
function readFirstAgyUserPrompt(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return undefined;
  let fd;
  try {
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return undefined;
    const len = Math.min(st.size, FIRST_PROMPT_HEAD_BYTES);
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(transcriptPath, 'r');
    const bytesRead = readSync(fd, buf, 0, len, 0);
    const firstLine = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/, 1)[0] ?? '';
    if (!firstLine.includes('"USER_INPUT"')) return undefined;
    try {
      const parsed = JSON.parse(firstLine);
      if (parsed?.type === 'USER_INPUT') {
        const text =
          typeof parsed.content === 'string'
            ? parsed.content
            : typeof parsed.text === 'string'
              ? parsed.text
              : typeof parsed.message === 'string'
                ? parsed.message
                : undefined;
        return trimPromptPreview(text);
      }
    } catch {
      const m = firstLine.match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (m?.[1]) {
        try {
          return trimPromptPreview(JSON.parse(`"${m[1]}"`));
        } catch {
          return trimPromptPreview(m[1]);
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Return true iff `transcriptPath` belongs to an internal agy subagent conversation.
 * Across agy transcripts, root conversations start at step 0 with `source: "USER_EXPLICIT"` /
 * `type: "USER_INPUT"`, whereas subagents start with `source: "SYSTEM"` / `type: "SYSTEM_MESSAGE"`
 * carrying `[Message] timestamp=... sender=<parentUuid>`. Reading only the first 2 KB of line 1
 * handles multi-KB subagent briefs without parsing the whole line and fails open if unreadable.
 */
function isAgySubagentTranscript(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return false;
  let fd;
  try {
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return false;
    const len = Math.min(st.size, SUBAGENT_HEAD_BYTES);
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(transcriptPath, 'r');
    const bytesRead = readSync(fd, buf, 0, len, 0);
    const firstLine = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/, 1)[0] ?? '';
    return (
      /"step_index"\s*:\s*0\b/.test(firstLine) &&
      /"source"\s*:\s*"SYSTEM"/.test(firstLine) &&
      /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(firstLine) &&
      SUBAGENT_SENDER_RE.test(firstLine)
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Return true iff a hook payload belongs to an internal agy subagent conversation.
 * Prefers native HookArgsCommon fields (`parentConversationId` / `rootConversationId !== conversationId`)
 * with zero disk I/O or start-race, falling back to step-0 transcript sniffing if absent.
 */
function isAgySubagentPayload(input) {
  const parentId =
    typeof input.parentConversationId === 'string' ? input.parentConversationId.trim() : '';
  if (parentId) return true;
  const rootId =
    typeof input.rootConversationId === 'string' ? input.rootConversationId.trim() : '';
  const convId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  if (rootId && convId && rootId !== convId) return true;
  return isAgySubagentTranscript(input.transcriptPath);
}

/** Read the last non-empty JSONL line of an agy transcript and return its text iff it is a final PLANNER_RESPONSE. */
function readLastAgyPlannerText(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return undefined;
  let fd;
  try {
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return undefined;
    const len = Math.min(st.size, TRANSCRIPT_TAIL_BYTES);
    const start = st.size - len;
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(transcriptPath, 'r');
    const bytesRead = readSync(fd, buf, 0, len, start);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const lines = chunk.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return undefined;
      }
      if (parsed?.type !== 'PLANNER_RESPONSE') return undefined;
      if (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) return undefined;
      return trimLastText(parsed.content);
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Scan the tail of an agy transcript for the latest compaction `CHECKPOINT` step and return its
 * `step_index` (or `undefined` when no checkpoint appears in the tail). Because agy compacts
 * in-place under the same `conversationId`, a new checkpoint drops earlier `PreInvocation`-injected
 * orientation steps from model context.
 */
function readLastAgyCheckpointStep(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return undefined;
  let fd;
  try {
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return undefined;
    const len = Math.min(st.size, TRANSCRIPT_TAIL_BYTES);
    const start = st.size - len;
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(transcriptPath, 'r');
    const bytesRead = readSync(fd, buf, 0, len, start);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const lines = chunk.split(/\r?\n/);
    const minIdx = start > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= minIdx; i--) {
      const line = lines[i]?.trim();
      if (!line || !line.includes('"CHECKPOINT"')) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        parsed?.type === 'CHECKPOINT' &&
        typeof parsed.step_index === 'number' &&
        Number.isInteger(parsed.step_index) &&
        parsed.step_index >= 0
      ) {
        return parsed.step_index;
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function mapAgyStopReason(raw) {
  if (raw === 'USER_CANCELED') return 'cancelled';
  if (
    raw === 'ERROR' ||
    raw === 'MAX_INVOCATIONS' ||
    raw === 'MAX_FORCED_INVOCATIONS' ||
    raw === 'MAX_TOKEN_BUDGET_EXCEEDED'
  ) {
    return 'error';
  }
  return 'normal';
}

const rawEvent = process.argv[2] || '';
if (!process.env.FLEACIRCUS_SOCK || !process.env.FLEACIRCUS_AGENT_ID) {
  process.stdout.write('{}\n');
  process.exit(0);
}

const input = await readStdinJson();

// Internal agy subagents inherit FLEACIRCUS_* env vars from their parent PTY; ignore their
// hooks so they never consume parent orientation/mail, flap parent state, or clobber sessionId.
if (rawEvent !== 'StateUpdate' && isAgySubagentPayload(input)) {
  process.stdout.write('{}\n');
  process.exit(0);
}

function fallbackPointer(n) {
  return `You have ${n} unread fleacircus mail${n === 1 ? '' : 's'}. Run \`fleacircus inbox\` to read ${n === 1 ? 'it' : 'them'}.`;
}

let normalized = null;
let detail;
let stopHookActive = false;
let lastText;
let stopReason;
let backgroundActive;
let confirmationPending;
let title;
let promptPreview;

switch (rawEvent) {
  case 'SessionStart':
    normalized = 'session_start';
    break;
  case 'PreInvocation':
    // PreInvocation fires before every model call in a turn, not only on new user input;
    // map to tool_start with detail 'pre_invocation' so it does NOT clear an open 'question' ask,
    // keeps bubble text "working…", and allows 2-tier mail + orientation injection via injectSteps.
    normalized = 'tool_start';
    detail = 'pre_invocation';
    promptPreview = readFirstAgyUserPrompt(input.transcriptPath);
    break;
  case 'PostToolUse':
    normalized = 'tool_end';
    break;
  case 'PostInvocation':
    normalized = 'tool_start';
    break;
  case 'Stop':
    normalized = 'turn_end';
    stopHookActive = Boolean(input.continuationActive);
    stopReason = mapAgyStopReason(input.terminationReason);
    backgroundActive = input.fullyIdle === false;
    if (stopReason === 'normal') {
      lastText =
        trimLastText(input.finalModelOutput) ?? readLastAgyPlannerText(input.transcriptPath);
    }
    break;
  case 'StateUpdate':
    normalized = 'state_update';
    detail =
      typeof input.agent_state === 'string' && input.agent_state.trim()
        ? input.agent_state.trim().toLowerCase()
        : undefined;
    confirmationPending = Boolean(input.tool_confirmation_pending);
    title =
      typeof input.conversation_title === 'string' && input.conversation_title.trim()
        ? input.conversation_title.trim()
        : undefined;
    break;
}

if (!normalized) {
  if (rawEvent !== 'StateUpdate') process.stdout.write('{}\n');
  process.exit(0);
}

// Note: PreToolUse is intentionally omitted for agy in engines.ts so we never gate permissions,
// and PreInvocation only carries invocationNum/initialNumSteps (no toolCall). Therefore agy
// bubbles display "working…" during invocations/tools and transition to sticky `!` waiting on Stop.
const timeoutMs =
  rawEvent === 'Stop' || rawEvent === 'PreInvocation' ? DRAIN_HOOK_TIMEOUT_MS : undefined;

const sessionId =
  (typeof input.conversationId === 'string' && input.conversationId.trim()) ||
  (typeof input.conversation_id === 'string' && input.conversation_id.trim()) ||
  (typeof input.session_id === 'string' && input.session_id.trim()) ||
  (typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string' &&
    process.env.ANTIGRAVITY_CONVERSATION_ID.trim()) ||
  undefined;
const rawModel =
  (typeof input.modelName === 'string' && input.modelName.trim()) ||
  (typeof input.model === 'string' && input.model.trim()) ||
  (input.model && typeof input.model === 'object' && typeof input.model.id === 'string'
    ? input.model.id.trim()
    : '');
const model = rawModel && rawModel !== 'auto' ? rawModel : undefined;

const checkpointStep =
  rawEvent === 'PreInvocation' ? readLastAgyCheckpointStep(input.transcriptPath) : undefined;
const orientationKey =
  sessionId && checkpointStep !== undefined ? `${sessionId}#cp:${checkpointStep}` : sessionId;

const reply = await sendHookEvent(
  {
    engine: 'agy',
    event: normalized,
    detail,
    model,
    sessionId,
    orientationKey,
    stopHookActive,
    lastText,
    stopReason,
    backgroundActive,
    confirmationPending,
    title,
    promptPreview,
  },
  timeoutMs,
);

if (rawEvent === 'StateUpdate') {
  process.exit(reply.ok ? 0 : 1);
}

// D7/D7b: Official Antigravity Stop hook continuation contract (guarded by continuationActive).
if (rawEvent === 'Stop' && !stopHookActive && (reply.inlineMail || reply.unreadCount > 0)) {
  const text = reply.inlineMail || fallbackPointer(reply.unreadCount);
  process.stdout.write(`${JSON.stringify({ decision: 'continue', reason: text })}\n`);
  if (reply.inlineMail && reply.deliveryToken) {
    await sendHookEvent(
      { engine: 'agy', event: 'mail_ack', deliveryToken: reply.deliveryToken },
      500,
    );
  }
  process.exit(0);
}

if (rawEvent === 'PreInvocation') {
  const injectSteps = [];
  const hasOrientation = typeof reply.orientation === 'string' && reply.orientation.length > 0;
  const hasMail = Boolean(reply.inlineMail || reply.unreadCount > 0);
  if (hasOrientation) {
    injectSteps.push({ systemMessage: { systemMessage: reply.orientation } });
  }
  if (hasMail) {
    const text = reply.inlineMail || fallbackPointer(reply.unreadCount);
    injectSteps.push({ systemMessage: { systemMessage: text } });
  }
  if (injectSteps.length > 0) {
    process.stdout.write(`${JSON.stringify({ injectSteps })}\n`);
    if (hasOrientation) {
      await sendHookEvent(
        { engine: 'agy', event: 'orientation_ack', sessionId, orientationKey },
        500,
      );
    }
    if (reply.inlineMail && reply.deliveryToken) {
      await sendHookEvent(
        { engine: 'agy', event: 'mail_ack', deliveryToken: reply.deliveryToken },
        500,
      );
    }
    process.exit(0);
  }
}

// Antigravity requires every hook command to print a valid JSON object on stdout.
process.stdout.write('{}\n');
