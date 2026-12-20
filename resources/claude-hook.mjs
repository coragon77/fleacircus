#!/usr/bin/env node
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

function fallbackPointer(n) {
  return `You have ${n} unread fleacircus mail${n === 1 ? '' : 's'}. Run \`fleacircus inbox\` to read ${n === 1 ? 'it' : 'them'}.`;
}

let normalized = null;
let detail;
let source;
let stopHookActive = false;
let lastText;
let stopReason;
let backgroundActive;
let promptPreview;

switch (rawEvent) {
  case 'SessionStart':
    normalized = 'session_start';
    source = typeof input.source === 'string' ? input.source : undefined;
    break;
  case 'UserPromptSubmit':
    normalized = 'prompt_submit';
    promptPreview = trimPromptPreview(input.prompt);
    break;
  case 'PreToolUse':
    normalized = 'tool_start';
    detail = extractToolDetail(input.tool_input);
    break;
  case 'PostToolUse':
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

const reply = await sendHookEvent(
  {
    engine: 'claude',
    event: normalized,
    tool: typeof input.tool_name === 'string' ? input.tool_name : undefined,
    detail,
    source,
    model: typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined,
    sessionId:
      typeof input.session_id === 'string' && input.session_id.trim()
        ? input.session_id.trim()
        : undefined,
    stopHookActive,
    lastText,
    stopReason,
    backgroundActive,
    promptPreview,
  },
  timeoutMs,
);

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
