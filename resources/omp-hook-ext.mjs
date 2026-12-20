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
 * Per-launch Oh-My-Pi (omp) extension loaded via `omp -e <path>`.
 * Verified against `@oh-my-pi/pi-coding-agent` v19.2.1 `ExtensionAPI`:
 * - Uses native `session_stop` (`{ continue: true, additionalContext }`) for turn-end mail delivery.
 * - Subscribes to `FLEACIRCUS_HUB_SOCK` for native idle mail delivery via `pi.sendUserMessage()`.
 * - Surfaces `tool_approval_requested` / `tool_approval_resolved` as `waiting` (`atPrompt=false`) / `working`.
 */
export default function fleacircusOmpExtension(pi) {
  const agentId = process.env.FLEACIRCUS_AGENT_ID;
  if (!process.env.FLEACIRCUS_SOCK || !agentId) return;

  let busy = false;
  let drainingIdle = false;
  let pendingIdleCheck = false;
  let disposed = false;
  const pendingIdleMessages = [];

  const hubSock = process.env.FLEACIRCUS_HUB_SOCK;
  let activeSubSock = null;
  let reconnectTimer = null;

  const extractSessionId = (ctx, event) => {
    try {
      if (typeof event?.session_id === 'string' && event.session_id.trim()) {
        return event.session_id.trim();
      }
      if (typeof event?.sessionId === 'string' && event.sessionId.trim()) {
        return event.sessionId.trim();
      }
      const id = ctx?.sessionManager?.getSessionId?.();
      return typeof id === 'string' && id.trim() ? id.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  const extractModel = (ctx) => {
    try {
      const m = ctx?.model?.id;
      return typeof m === 'string' && m.trim() ? m.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  const sendIdleUserMessage = (text) => {
    if (typeof pi.sendUserMessage !== 'function') return;
    busy = true;
    try {
      const res = pi.sendUserMessage(text);
      if (res && typeof res.catch === 'function') {
        res.catch(() => {
          busy = false;
        });
      }
    } catch {
      busy = false;
    }
  };

  const deliverIdleMail = async () => {
    if (disposed || !hubSock || busy || typeof pi.sendUserMessage !== 'function') return;
    if (drainingIdle) {
      pendingIdleCheck = true;
      return;
    }
    drainingIdle = true;
    try {
      const peeked = await hubRpcOnce(hubSock, 'mail.inbox', { agentId, peek: true });
      if (!Array.isArray(peeked) || peeked.length === 0 || busy || disposed) return;

      const formatted = formatPeerMailBlock(peeked);
      if (Buffer.byteLength(formatted, 'utf8') <= MAX_INLINE_BYTES) {
        const drained = await hubRpcOnce(hubSock, 'mail.inbox', { agentId, peek: false });
        if (!Array.isArray(drained) || drained.length === 0) return;
        const text = formatPeerMailBlock(drained);
        if (busy || disposed) {
          pendingIdleMessages.push(text);
          return;
        }
        sendIdleUserMessage(text);
      } else {
        if (busy || disposed) return;
        sendIdleUserMessage(fallbackPointer(peeked.length));
      }
    } catch {
      /* never crash omp */
    } finally {
      drainingIdle = false;
      if (pendingIdleCheck && !busy && !disposed) {
        pendingIdleCheck = false;
        void deliverIdleMail();
      }
    }
  };

  if (hubSock) {
    const connectSub = () => {
      if (disposed) return;
      try {
        const sock = net.connect(hubSock);
        activeSubSock = sock;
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
          if (activeSubSock === sock) activeSubSock = null;
          sock.destroy();
          if (disposed || reconnectTimer) return;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectSub();
          }, 2000);
          reconnectTimer.unref?.();
        };
        sock.once('error', scheduleReconnect);
        sock.once('close', scheduleReconnect);
      } catch {
        /* never crash omp */
      }
    };
    connectSub();
  }

  pi.on('session_start', (event, ctx) => {
    busy = false;
    void sendHookEvent({
      engine: 'omp',
      event: 'session_start',
      sessionId: extractSessionId(ctx, event),
      model: extractModel(ctx),
    });
    void deliverIdleMail();
  });

  pi.on('input', (event, ctx) => {
    // Ignore extension-originated sendUserMessage inputs so we never double-report prompts.
    if (event && event.source === 'extension') return;
    busy = true;
    void sendHookEvent({
      engine: 'omp',
      event: 'prompt_submit',
      sessionId: extractSessionId(ctx, event),
      model: extractModel(ctx),
      promptPreview: trimPromptPreview(event?.text ?? event?.prompt),
    });
  });

  pi.on('agent_start', (event, ctx) => {
    busy = true;
    void sendHookEvent({
      engine: 'omp',
      event: 'tool_start',
      sessionId: extractSessionId(ctx, event),
      model: extractModel(ctx),
    });
  });

  pi.on('tool_call', (event) => {
    const tool = typeof event?.toolName === 'string' ? event.toolName : undefined;
    const detail = extractToolDetail(event?.input);
    void sendHookEvent({ engine: 'omp', event: 'tool_start', tool, detail });
  });

  pi.on('tool_result', (event) => {
    const tool = typeof event?.toolName === 'string' ? event.toolName : undefined;
    void sendHookEvent({ engine: 'omp', event: 'tool_end', tool });
  });

  pi.on('tool_approval_requested', (event, ctx) => {
    const tool = typeof event?.toolName === 'string' ? event.toolName : undefined;
    const detail =
      (typeof event?.reason === 'string' && event.reason.trim()) ||
      (tool ? `Approve ${tool}` : 'Waiting for tool approval.');
    void sendHookEvent({
      engine: 'omp',
      event: 'permission_prompt',
      tool,
      detail,
      sessionId: extractSessionId(ctx, event),
    });
  });

  pi.on('tool_approval_resolved', (event, ctx) => {
    const tool = typeof event?.toolName === 'string' ? event.toolName : undefined;
    void sendHookEvent({
      engine: 'omp',
      event: 'tool_start',
      tool,
      sessionId: extractSessionId(ctx, event),
    });
  });

  pi.on('session_stop', async (event, ctx) => {
    const stopHookActive = Boolean(event?.stop_hook_active);
    const sessionId = extractSessionId(ctx, event);
    const model = extractModel(ctx);

    if (pendingIdleMessages.length > 0 && !stopHookActive) {
      const queued = pendingIdleMessages.shift();
      if (queued) {
        busy = true;
        return { continue: true, additionalContext: queued };
      }
    }

    const lastText =
      extractAssistantText(event?.last_assistant_message) ?? extractAssistantText(event?.messages);
    const stopReason = event?.signal?.aborted ? 'cancelled' : 'normal';
    const reply = await sendHookEvent(
      {
        engine: 'omp',
        event: 'turn_end',
        stopHookActive,
        sessionId,
        model,
        lastText,
        stopReason,
      },
      DRAIN_HOOK_TIMEOUT_MS,
    );

    if (!stopHookActive && (reply.inlineMail || reply.unreadCount > 0)) {
      busy = true;
      const text = reply.inlineMail || fallbackPointer(reply.unreadCount);
      if (reply.inlineMail && reply.deliveryToken) {
        await sendHookEvent(
          { engine: 'omp', event: 'mail_ack', deliveryToken: reply.deliveryToken },
          500,
        );
      }
      return { continue: true, additionalContext: text };
    }

    busy = false;
    if (pendingIdleCheck && !disposed) {
      pendingIdleCheck = false;
      const t = setTimeout(() => void deliverIdleMail(), 0);
      t.unref?.();
    }
    return undefined;
  });

  pi.on('session_shutdown', () => {
    disposed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeSubSock) {
      activeSubSock.destroy();
      activeSubSock = null;
    }
  });
}
