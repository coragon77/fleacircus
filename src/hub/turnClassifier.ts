import type { StopReason } from '../shared/types.js';

const MAX_TAIL_CHARS = 600;

/**
 * Request phrases that indicate the agent is waiting for an operator decision/approval
 * even when the sentence ends with a period rather than `?`.
 * Intentionally excludes courtesy closers such as "Let me know if you need anything else."
 */
const REQUEST_PHRASE_RE =
  /\b(?:your call|say so|say if|say yes if|tell me (?:which|if|whether)|let me know (?:which|what|whether|how|when|if you want|if you(?:'d| would) like|if that)|need your|waiting (?:for|on) your|(?:sag|gib)(?:\s+mir)?\s+bescheid|deine entscheidung|deine freigabe)\b/i;

/** Sentence-ending `?` (ignores URL query params like `https://x?foo=1`). */
const SENTENCE_QUESTION_RE = /\?(?:["'“”»«)\]*_]*)(?:\s|$)/;

function stripCode(text: string): string {
  let s = text;
  // If a 2 KB tail cut split an earlier fenced code block in half, an odd fence count means
  // everything up to and including the first closing fence was code, not prose.
  for (const fence of ['```', '~~~']) {
    const escaped = fence.replace(/~/g, '\\~');
    const matches = s.match(new RegExp(escaped, 'g'));
    if (matches && matches.length % 2 === 1) {
      const firstIdx = s.indexOf(fence);
      if (firstIdx !== -1) {
        s = ` ${s.slice(firstIdx + fence.length)}`;
      }
    }
  }
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
}

function extractTail(text: string): string {
  const cleaned = stripCode(text).trim();
  if (!cleaned) return '';
  // Collapse blank lines between consecutive loose list items so a question followed by a
  // loose bullet/numbered list stays within the last two blocks.
  const compacted = cleaned.replace(/\r?\n[ \t]*\r?\n(?=[ \t]*(?:[-*+]|\d+[.)])[ \t]+)/g, '\n');
  const blocks = compacted
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  const lastTwo = blocks.slice(-2).join('\n\n');
  return lastTwo.length > MAX_TAIL_CHARS ? lastTwo.slice(-MAX_TAIL_CHARS) : lastTwo;
}

/**
 * Pure turn-end classifier deciding whether an agent that finished its turn should
 * settle to `idle` (done) or `waiting` (`!`, needs operator input).
 *
 * First match wins (`atPrompt` stays `true` in all cases so D7b idle wake is untouched):
 *  1. Operator cancel (`cancelled`) -> `idle`
 *  2. Abnormal stop (`error` / limit) -> `waiting`
 *  3. Missing final text with `backgroundActive` -> `idle` (silent wait turn, e.g. swarm_wait); otherwise -> `waiting` (fail-loud if an engine extractor breaks)
 *  4. Tail (last 2 non-empty paragraphs, code stripped, <= 600 chars) asks -> `waiting`
 *  5. Otherwise -> `idle`
 */
export function classifyTurnEnd(input: {
  lastText?: string | null;
  stopReason?: StopReason;
  backgroundActive?: boolean;
}): 'idle' | 'waiting' {
  if (input.stopReason === 'cancelled') return 'idle';
  if (input.stopReason === 'error') return 'waiting';
  if (typeof input.lastText !== 'string' || !input.lastText.trim()) {
    return input.backgroundActive ? 'idle' : 'waiting';
  }
  const tail = extractTail(input.lastText);
  if (!tail) return 'idle';
  if (SENTENCE_QUESTION_RE.test(tail) || REQUEST_PHRASE_RE.test(tail)) {
    return 'waiting';
  }
  return 'idle';
}
