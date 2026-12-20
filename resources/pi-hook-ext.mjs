import * as net from 'node:net';
import {
  DRAIN_HOOK_TIMEOUT_MS,
  extractAssistantText,
  extractToolDetail,
  formatPeerMailBlock,
  sendHookEvent,
  trimPromptPreview,
} from './hook-client.mjs';

const MAX_INLINE_BYTES = 4096;

function fallbackPointer(n) {
  return `You have ${n} unread fleacircus mail${n === 1 ? '' : 's'}. Run \`fleacircus inbox\` to read ${n === 1 ? 'it' : 'them'}.`;
}

function hubRpcOnce(hubSock, op, params, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const sock = net.connect(hubSock);
    sock.unref();
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    sock.once('connect', () => {
      sock.write(`${JSON.stringify({ id: 1, op, params })}\n`);
    });
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        try {
          const parsed = JSON.parse(buf.slice(0, idx));
          finish(parsed?.ok ? parsed.result : null);
        } catch {
          finish(null);
        }
      }
    });
    sock.once('error', () => finish(null));
    sock.once('close', () => finish(null));
  });
}

/**
 * Per-launch Pi extension loaded via `pi -e <path>`.
 * Subscribes to Pi's verified lifecycle events and forwards them to FLEACIRCUS_SOCK.
 * Also subscribes to FLEACIRCUS_HUB_SOCK so idle Pi sessions receive peer mail natively
 * via `pi.sendUserMessage()` with zero PTY writes (D7b).
 *
 * Pi fires `agent_end` BEFORE `agent_settled`, so the D7 mail-delivery loop guard
 * resets ONLY on a real new human `input` event (never on `agent_end`), preventing
 * infinite paid-turn loops if unread mail cannot be drained.
 */
export default function fleacircusPiExtension(pi) {
  const agentId = process.env.FLEACIRCUS_AGENT_ID;
  if (!process.env.FLEACIRCUS_SOCK || !agentId) return;

  let mailDeliveredThisTurn = false;
  let busy = false;
  let drainingIdle = false;
  let pendingIdleCheck = false;
  let lastAssistantText;
  const pendingIdleMessages = [];

  const hubSock = process.env.FLEACIRCUS_HUB_SOCK;

  const deliverIdleMail = async () => {
    if (!hubSock || busy || typeof pi.sendUserMessage !== 'function') return;
    if (drainingIdle) {
      pendingIdleCheck = true;
      return;
    }
    drainingIdle = true;
    try {
      const peeked = await hubRpcOnce(hubSock, 'mail.inbox', { agentId, peek: true });
      if (!Array.isArray(peeked) || peeked.length === 0 || busy) return;

      const formatted = formatPeerMailBlock(peeked);
      if (Buffer.byteLength(formatted, 'utf8') <= MAX_INLINE_BYTES) {
        const drained = await hubRpcOnce(hubSock, 'mail.inbox', { agentId, peek: false });
        if (!Array.isArray(drained) || drained.length === 0) return;
        const text = formatPeerMailBlock(drained);
        if (busy) {
          // Bob #10: Mail is already marked read in DB; queue it instead of dropping.
          pendingIdleMessages.push(text);
          return;
        }
        mailDeliveredThisTurn = false;
        busy = true;
        pi.sendUserMessage(text);
      } else {
        if (busy) return;
        mailDeliveredThisTurn = true;
        busy = true;
        pi.sendUserMessage(fallbackPointer(peeked.length));
      }
    } catch {
      /* never crash pi */
    } finally {
      drainingIdle = false;
      if (pendingIdleCheck && !busy) {
        pendingIdleCheck = false;
        void deliverIdleMail();
      }
    }
  };

  if (hubSock) {
    let reconnectTimer = null;
    const connectSub = () => {
      try {
        const sock = net.connect(hubSock);
        sock.unref();
        let buf = '';
        sock.once('connect', () => {
          sock.write('{"id":1,"op":"subscribe"}\n');
        });
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => {
          buf += chunk;
          let idx = buf.indexOf('\n');
          while (idx !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) {
              try {
                const msg = JSON.parse(line);
                if (msg?.id === 1 && msg?.ok && !busy) {
                  void deliverIdleMail();
                } else if (msg?.event === 'mail.sent' && msg.data?.toId === agentId) {
                  void deliverIdleMail();
                }
              } catch {
                /* ignore malformed push line */
              }
            }
            idx = buf.indexOf('\n');
          }
        });
        const scheduleReconnect = () => {
          sock.destroy();
          if (reconnectTimer) return;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectSub();
          }, 2000);
          reconnectTimer.unref?.();
        };
        sock.once('error', scheduleReconnect);
        sock.once('close', scheduleReconnect);
      } catch {
        /* never crash pi */
      }
    };
    connectSub();
  }

  const extractPiSessionId = (ctx) => {
    try {
      const id = ctx?.sessionManager?.getSessionId?.();
      return typeof id === 'string' && id.trim() ? id.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  pi.on('session_start', async (event, ctx) => {
    const reason = typeof event?.reason === 'string' ? event.reason : undefined;
    // Ignore extension reloads so an active turn never gets flipped to idle mid-flight.
    if (reason === 'reload') return;
    const source = reason === 'new' || reason === 'fork' ? 'clear' : reason || 'startup';
    await sendHookEvent({
      engine: 'pi',
      event: 'session_start',
      source,
      sessionId: extractPiSessionId(ctx),
    });
  });

  pi.on('input', (event, ctx) => {
    // Pi also fires `input` for our own `sendUserMessage()` with source === 'extension'.
    // Ignore extension-originated inputs so our mail notice never resets its own loop guard!
    if (event && event.source === 'extension') return;
    mailDeliveredThisTurn = false;
    lastAssistantText = undefined;
    busy = true;
    void sendHookEvent({
      engine: 'pi',
      event: 'prompt_submit',
      sessionId: extractPiSessionId(ctx),
      promptPreview: trimPromptPreview(event?.text ?? event?.prompt),
    });
  });

  pi.on('agent_start', (_event, ctx) => {
    lastAssistantText = undefined;
    busy = true;
    void sendHookEvent({
      engine: 'pi',
      event: 'tool_start',
      sessionId: extractPiSessionId(ctx),
    });
  });

  pi.on('agent_end', (event) => {
    const text = extractAssistantText(event?.messages);
    if (text) lastAssistantText = text;
  });

  pi.on('ui_prompt_start', (event) => {
    void sendHookEvent({
      engine: 'pi',
      event: 'permission_prompt',
      detail: typeof event?.kind === 'string' ? event.kind : 'prompt',
    });
  });

  pi.on('ui_prompt_end', () => {
    void sendHookEvent({
      engine: 'pi',
      event: 'tool_end',
    });
  });

  pi.on('tool_call', (event) => {
    // Verified from @earendil-works/pi-coding-agent extensions/types.d.ts (ToolCallEvent).
    const tool = typeof event?.toolName === 'string' ? event.toolName : undefined;
    const detail = extractToolDetail(event?.input);
    void sendHookEvent({ engine: 'pi', event: 'tool_start', tool, detail });
  });

  pi.on('tool_result', (event) => {
    const tool = typeof event?.toolName === 'string' ? event.toolName : undefined;
    void sendHookEvent({ engine: 'pi', event: 'tool_end', tool });
  });

  pi.on('agent_settled', async (event) => {
    if (pendingIdleMessages.length > 0 && typeof pi.sendUserMessage === 'function') {
      const queued = pendingIdleMessages.shift();
      if (queued) {
        mailDeliveredThisTurn = false;
        lastAssistantText = undefined;
        busy = true;
        pi.sendUserMessage(queued);
        return;
      }
    }
    const finalText = lastAssistantText;
    lastAssistantText = undefined;
    const stopReason = event?.aborted ? 'cancelled' : 'normal';
    const reply = await sendHookEvent(
      {
        engine: 'pi',
        event: 'turn_end',
        stopHookActive: mailDeliveredThisTurn,
        lastText: finalText,
        stopReason,
      },
      DRAIN_HOOK_TIMEOUT_MS,
    );
    if (
      !mailDeliveredThisTurn &&
      (reply.inlineMail || reply.unreadCount > 0) &&
      typeof pi.sendUserMessage === 'function'
    ) {
      mailDeliveredThisTurn = true;
      busy = true;
      const text = reply.inlineMail || fallbackPointer(reply.unreadCount);
      pi.sendUserMessage(text);
      if (reply.inlineMail && reply.deliveryToken) {
        await sendHookEvent(
          { engine: 'pi', event: 'mail_ack', deliveryToken: reply.deliveryToken },
          500,
        );
      }
      return;
    }
    busy = false;
  });
}
