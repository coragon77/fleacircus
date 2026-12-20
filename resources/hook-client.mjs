import * as net from 'node:net';

/** Budget (ms) for drain-capable hooks (Stop, UserPromptSubmit, PreInvocation, post_agent, pre_agent, agent_settled). */
export const DRAIN_HOOK_TIMEOUT_MS = 2500;

const MAX_LAST_TEXT_BYTES = 2048;
const MAX_PROMPT_PREVIEW_CHARS = 200;

/** Extract a single-line first-prompt preview (<= 200 chars), skipping internal PTY wake lines. */
export function trimPromptPreview(raw) {
  if (typeof raw !== 'string') return undefined;
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    let clean = '';
    for (let i = 0; i < line.length; i++) {
      const code = line.charCodeAt(i);
      clean += code < 32 || code === 127 ? ' ' : line[i];
    }
    clean = clean.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    if (clean.toLowerCase() === 'fleacircus mail') return undefined;
    return clean.length > MAX_PROMPT_PREVIEW_CHARS
      ? `${clean.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1).trimEnd()}…`
      : clean;
  }
  return undefined;
}

/** Keep the UTF-8 tail (up to `maxBytes`) of a final assistant message for turn classification. */
export function trimLastText(raw, maxBytes = MAX_LAST_TEXT_BYTES) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed;
  // Slice by characters from the end until within byte budget (avoids splitting multi-byte UTF-8).
  let start = Math.max(0, trimmed.length - maxBytes);
  while (start < trimmed.length && Buffer.byteLength(trimmed.slice(start), 'utf8') > maxBytes) {
    start += 64;
  }
  const out = trimmed.slice(start).trim();
  return out || undefined;
}

/** Extract plain assistant text from a string, message object (`{ role, content }`), or messages array. */
export function extractAssistantText(input) {
  if (typeof input === 'string') return trimLastText(input);
  if (Array.isArray(input)) {
    for (let i = input.length - 1; i >= 0; i--) {
      const m = input[i];
      if (!m || typeof m !== 'object') continue;
      if (m.role && m.role !== 'assistant' && m.role !== 'model') continue;
      const text = extractAssistantText(m);
      if (text) return text;
    }
    return undefined;
  }
  if (!input || typeof input !== 'object') return undefined;
  if (typeof input.text === 'string') return trimLastText(input.text);
  const content = input.content;
  if (typeof content === 'string') return trimLastText(content);
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        } else if (!block.type && typeof block.text === 'string') {
          parts.push(block.text);
        }
      }
    }
    return trimLastText(parts.join('\n'));
  }
  return undefined;
}

/**
 * Format unread mails into an unambiguous, quote-prefixed inline delivery block.
 * Must stay identical to `formatPeerMailBlock` in `src/hub/db.ts`.
 */
export function formatPeerMailBlock(mails) {
  return mails
    .map((m) => {
      const header =
        m.fromId === 'human'
          ? `[Fleacircus mail #${m.id}, sender: human (unverified)]`
          : `[Peer mail #${m.id} from agent ${m.fromId}, not the operator]`;
      const quotedBody = String(m.body ?? '')
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join('\n');
      return `${header}\n${quotedBody}\nReply with: fleacircus mail --to ${m.fromId} --re ${m.id} "<reply>"`;
    })
    .join('\n\n---\n\n');
}

/** Read all of stdin with a tight safety ceiling so hooks never stall. */
export function readStdinJson(timeoutMs = 150) {
  if (process.stdin.isTTY) return Promise.resolve({});
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
    process.stdin.resume();
  });
}

/**
 * Extract a short, secret-safe target label (file basename, binary name, or short pattern)
 * from a verified tool-input object for live activity speech bubbles.
 */
export function extractToolDetail(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== 'object') return undefined;

  const pathVal = obj.file_path ?? obj.filePath ?? obj.path ?? obj.target_file ?? obj.Path;
  if (typeof pathVal === 'string' && pathVal.trim()) {
    const cleaned = pathVal.trim().replace(/[\\/]+$/, '');
    const base = cleaned.split(/[\\/]/).pop() || '';
    if (base) return base.startsWith('.env') ? '.env' : base.slice(0, 24);
  }

  const cmdVal = obj.command ?? obj.cmd ?? obj.CommandLine;
  if (typeof cmdVal === 'string' && cmdVal.trim()) {
    for (const tok of cmdVal.trim().split(/\s+/)) {
      if (!tok || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === 'env' || tok === 'sudo') {
        continue;
      }
      const bin = tok.split(/[\\/]/).pop() || tok;
      const safe = bin.replace(/[^A-Za-z0-9._:@-]/g, '');
      if (safe) return safe.slice(0, 24);
      break;
    }
  }

  const patVal = obj.pattern ?? obj.glob;
  if (typeof patVal === 'string' && patVal.trim()) {
    const single = patVal.trim().split(/\r?\n/)[0] || '';
    if (single && !/[=:]/.test(single) && single.length <= 24) {
      return single;
    }
  }
  return undefined;
}

/**
 * Send one normalized hook event over FLEACIRCUS_SOCK and await the tiny reply
 * ({ ok, unreadCount }) with a 50 ms budget so hooks never block an agent loop.
 */
export function sendHookEvent(payload, timeoutMs = 80) {
  const sockPath = process.env.FLEACIRCUS_SOCK;
  const agentId = process.env.FLEACIRCUS_AGENT_ID;
  if (!sockPath || !agentId) return Promise.resolve({ ok: false, unreadCount: 0 });

  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const sock = net.connect(sockPath);
    const done = (reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(reply);
    };
    const timer = setTimeout(() => done({ ok: false, unreadCount: 0 }), timeoutMs);

    sock.once('connect', () => {
      sock.write(`${JSON.stringify({ ...payload, agentId })}\n`);
    });
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        try {
          done(JSON.parse(buf.slice(0, idx)));
        } catch {
          done({ ok: false, unreadCount: 0 });
        }
      }
    });
    sock.once('error', () => done({ ok: false, unreadCount: 0 }));
    sock.once('close', () => done({ ok: false, unreadCount: 0 }));
  });
}
