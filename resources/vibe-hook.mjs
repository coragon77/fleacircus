#!/usr/bin/env node
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DRAIN_HOOK_TIMEOUT_MS,
  extractToolDetail,
  readStdinJson,
  sendHookEvent,
  trimLastText,
  trimPromptPreview,
} from './hook-client.mjs';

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

function readVibeSessionModel(sessionId) {
  if (!process.env.VIBE_HOME || !isSafePathSegment(sessionId)) return undefined;
  try {
    const metaPath = join(
      process.env.VIBE_HOME,
      'logs',
      'session',
      'unified',
      sessionId,
      'meta.json',
    );
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    return (
      asNonEmptyString(meta?.config?.active_model) ?? asNonEmptyString(meta?.config?.model_name)
    );
  } catch {
    return undefined;
  }
}

function fallbackPointer(n) {
  return `You have ${n} unread fleacircus mail${n === 1 ? '' : 's'}. Run \`fleacircus inbox\` to read ${n === 1 ? 'it' : 'them'}.`;
}

// Note: `pre_agent` is a strict hook in Vibe 3.1.5+ — on ANY error or when there is nothing to
// inject, we must exit 0 with completely empty stdout.
try {
  const rawEvent = process.argv[2] || '';
  if (!process.env.FLEACIRCUS_SOCK || !process.env.FLEACIRCUS_AGENT_ID) {
    process.exit(0);
  }

  const input = await readStdinJson();
  // Subagent hooks inherit the parent's hook config in Vibe 3.2.3; ignore them so they never
  // mutate parent state, sessionId, model, or drain parent mail.
  if (asNonEmptyString(input.parent_session_id)) {
    process.exit(0);
  }

  const markerPath = process.env.VIBE_HOME ? join(process.env.VIBE_HOME, '.mail-delivered') : null;

  let normalized = null;
  let detail;
  let source;
  let stopHookActive = Boolean(input.stop_hook_active || input.continuation_active);
  let lastText;
  let stopReason;
  let promptPreview;

  switch (rawEvent) {
    case 'session_start':
      normalized = 'session_start';
      source = asNonEmptyString(input.source);
      break;
    case 'pre_agent':
      normalized = 'prompt_submit';
      promptPreview = trimPromptPreview(input.prompt ?? input.user_message ?? input.message);
      if (markerPath) {
        try {
          rmSync(markerPath, { force: true });
        } catch {
          /* ignore */
        }
      }
      break;
    case 'pre_tool':
      normalized = 'tool_start';
      // Verified from Vibe 3.1.5 pre_tool hook wire protocol (`tool_input`).
      detail = extractToolDetail(input.tool_input);
      break;
    case 'post_tool':
      normalized = 'tool_end';
      break;
    case 'notification': {
      const ntype = String(input.notification_type || input.type || '').toLowerCase();
      // Only open a wait for approval/permission/elicitation/question notifications (ignore info toasts).
      if (
        ntype.includes('permission') ||
        ntype.includes('approval') ||
        ntype.includes('elicitation') ||
        ntype.includes('question')
      ) {
        normalized = 'permission_prompt';
        detail = String(input.message || input.detail || ntype);
      }
      break;
    }
    case 'post_agent':
      normalized = 'turn_end';
      lastText = trimLastText(input.response_text);
      stopReason = 'normal';
      if (markerPath && existsSync(markerPath)) {
        stopHookActive = true;
      }
      break;
  }

  if (!normalized) process.exit(0);

  const timeoutMs =
    rawEvent === 'post_agent' || rawEvent === 'pre_agent' ? DRAIN_HOOK_TIMEOUT_MS : undefined;

  const sessionId =
    asNonEmptyString(input.session_id) || asNonEmptyString(input.sessionId) || undefined;
  let model = asNonEmptyString(input.model);
  if (!model && sessionId && (rawEvent === 'pre_agent' || rawEvent === 'post_agent')) {
    model = readVibeSessionModel(sessionId);
  }

  const reply = await sendHookEvent(
    {
      engine: 'vibe',
      event: normalized,
      tool: typeof input.tool_name === 'string' ? input.tool_name : undefined,
      detail,
      source,
      model,
      sessionId,
      stopHookActive,
      lastText,
      stopReason,
      promptPreview,
    },
    timeoutMs,
  );

  // Vibe post_agent continuation uses {"decision":"deny","reason":...} (verified live on Vibe 3.1.5).
  if (rawEvent === 'post_agent' && !stopHookActive && (reply.inlineMail || reply.unreadCount > 0)) {
    if (markerPath) {
      try {
        writeFileSync(markerPath, '1', 'utf8');
      } catch {
        /* ignore */
      }
    }
    const text = reply.inlineMail || fallbackPointer(reply.unreadCount);
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason: text })}\n`);
    if (reply.inlineMail && reply.deliveryToken) {
      await sendHookEvent(
        { engine: 'vibe', event: 'mail_ack', deliveryToken: reply.deliveryToken },
        500,
      );
    }
  } else if (rawEvent === 'pre_agent' && (reply.inlineMail || reply.unreadCount > 0)) {
    const text = reply.inlineMail || fallbackPointer(reply.unreadCount);
    process.stdout.write(
      `${JSON.stringify({
        hook_specific_output: {
          additional_context: text,
        },
      })}\n`,
    );
    if (reply.inlineMail && reply.deliveryToken) {
      await sendHookEvent(
        { engine: 'vibe', event: 'mail_ack', deliveryToken: reply.deliveryToken },
        500,
      );
    }
  }
} catch {
  process.exit(0);
}
