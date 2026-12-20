import { spawn as cpSpawn } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import type * as net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pty from 'node-pty';
import {
  attachLineReader,
  ensureSecureDir,
  probeAndListen,
  writeJsonLine,
} from '../shared/protocol.js';
import { PROTOCOL_VERSION, type PtyInfo } from '../shared/types.js';
import { DetachBridge, discoverKittySocket, findBinary, kittyLaunchPlan } from './detachBridge.js';
import { TerminalModeTracker, normalizeSessionTitle } from './termModes.js';

const SCROLLBACK_LIMIT = 64 * 1024;
const VIEWER_HIGH_WATER = 1024 * 1024;
const VIEWER_STALL_MS = 5000;
const ACTIVITY_IDLE_MS = 4000;
const DEFAULT_SUBMIT_SETTLE_MS = 2000;
const ESC = 0x1b;
const BEL = 0x07;

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isDigitOrSemi(code: number): boolean {
  return isDigit(code) || code === 0x3b;
}

function isRowColPair(body: string): boolean {
  const semi = body.indexOf(';');
  return semi > 0 && semi < body.length - 1 && body.indexOf(';', semi + 1) === -1;
}

function matchCsiReport(chunk: string, start: number): number {
  if (start >= chunk.length) return -1;
  const first = chunk[start];
  // Focus in/out: ESC [ I | ESC [ O
  if (first === 'I' || first === 'O') return start + 1;
  // SGR mouse press/release/wheel/drag: ESC [ < [0-9;]+ [Mm]
  if (first === '<') {
    let j = start + 1;
    const pStart = j;
    while (j < chunk.length && isDigitOrSemi(chunk.charCodeAt(j))) j++;
    return j > pStart && j < chunk.length && (chunk[j] === 'M' || chunk[j] === 'm') ? j + 1 : -1;
  }
  // Legacy X10/VT200 mouse report: ESC [ M <b1><b2><b3> (3 bytes >= 0x20)
  if (first === 'M') {
    if (
      start + 3 < chunk.length &&
      chunk.charCodeAt(start + 1) >= 0x20 &&
      chunk.charCodeAt(start + 2) >= 0x20 &&
      chunk.charCodeAt(start + 3) >= 0x20
    ) {
      return start + 4;
    }
    return -1;
  }
  // Private/secondary CSI reports:
  //   DA1/DA2:              ESC [ ? [0-9;]* c | ESC [ > [0-9;]* c
  //   Kitty keyboard query: ESC [ ? [0-9;]+ u
  //   DECRPM private mode:  ESC [ ? [0-9;]+ $ y
  //   Private DECXCPR:      ESC [ ? [0-9]+ ; [0-9]+ R
  //   Color-scheme DSR:     ESC [ ? 997 ; [12] n
  if (first === '?' || first === '>') {
    let j = start + 1;
    const pStart = j;
    while (j < chunk.length && isDigitOrSemi(chunk.charCodeAt(j))) j++;
    if (j >= chunk.length) return -1;
    if (chunk[j] === 'c') return j + 1;
    if (first === '?' && j > pStart) {
      const body = chunk.slice(pStart, j);
      if (chunk[j] === 'u') return j + 1;
      if (chunk[j] === '$' && chunk[j + 1] === 'y') return j + 2;
      if (chunk[j] === 'R' && isRowColPair(body)) return j + 1;
      if (chunk[j] === 'n' && (body === '997;1' || body === '997;2')) return j + 1;
    }
    return -1;
  }
  // Numeric CSI reports:
  //   Cursor Position Report (CPR): ESC [ [0-9]+ ; [0-9]+ R
  //   Operating Status DSR OK:      ESC [ 0 n
  //   DECRPM ANSI mode:             ESC [ [0-9;]+ $ y
  //   XTWINOPS size reports:        ESC [ (4|6|8) ; [0-9;]+ t
  let j = start;
  const numStart = j;
  while (j < chunk.length && isDigitOrSemi(chunk.charCodeAt(j))) j++;
  if (j === numStart || j >= chunk.length) return -1;
  const body = chunk.slice(numStart, j);
  if (chunk[j] === '$' && chunk[j + 1] === 'y') return j + 2;
  if (chunk[j] === 'n' && body === '0') return j + 1;
  if (
    chunk[j] === 't' &&
    (body.startsWith('4;') || body.startsWith('6;') || body.startsWith('8;'))
  ) {
    return j + 1;
  }
  if (chunk[j] === 'R' && isRowColPair(body)) return j + 1;
  return -1;
}

function matchOscReport(chunk: string, start: number): number {
  let j = start;
  while (j < chunk.length) {
    const code = chunk.charCodeAt(j);
    if (code === BEL) return j + 1;
    if (code === ESC) {
      return j + 1 < chunk.length && chunk[j + 1] === '\\' ? j + 2 : -1;
    }
    j++;
  }
  return -1;
}

function matchDcsReport(chunk: string, start: number): number {
  let j = start;
  while (j < chunk.length) {
    if (chunk.charCodeAt(j) === ESC) {
      return j + 1 < chunk.length && chunk[j + 1] === '\\' ? j + 2 : -1;
    }
    j++;
  }
  return -1;
}

/**
 * Return true only when `chunk` is non-empty and consists exclusively of passive
 * terminal/mouse reports (focus, SGR mouse clicks/scrolls, DA1/DA2, DECRPM, Kitty
 * keyboard query replies, CPR, window-size reports, OSC, and DCS/XTVERSION).
 * Fails closed to false on any human keystroke, control key, or partial/unknown sequence.
 */
export function isTerminalReportOnly(chunk: string): boolean {
  if (chunk.length === 0) return false;
  let i = 0;
  while (i < chunk.length) {
    if (chunk.charCodeAt(i) !== ESC || i + 1 >= chunk.length) return false;
    const next = chunk[i + 1];
    if (next === '[') {
      const after = matchCsiReport(chunk, i + 2);
      if (after === -1) return false;
      i = after;
    } else if (next === ']') {
      const after = matchOscReport(chunk, i + 2);
      if (after === -1) return false;
      i = after;
    } else if (next === 'P') {
      const after = matchDcsReport(chunk, i + 2);
      if (after === -1) return false;
      i = after;
    } else {
      return false;
    }
  }
  return true;
}

const STRIPPED_PTY_ENV_KEYS = new Set([
  'VTE_VERSION',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TMUX',
  'TMUX_PANE',
  'STY',
  'WINDOW',
  'WINDOWID',
  'TERMCAP',
  'COLUMNS',
  'LINES',
  'FLEACIRCUS_PTYD_DAEMON',
]);

const STRIPPED_PTY_ENV_PREFIXES = ['KITTY_', 'GNOME_TERMINAL_'];

/** Strip host terminal identity and geometry vars from a PTY env before applying overrides. */
export function sanitizePtyEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides?: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (STRIPPED_PTY_ENV_KEYS.has(k)) continue;
    if (STRIPPED_PTY_ENV_PREFIXES.some((prefix) => k.startsWith(prefix))) continue;
    result[k] = v;
  }
  if (overrides) {
    Object.assign(result, overrides);
  }
  return result;
}

interface ViewerStream {
  socket: net.Socket;
  dropped: boolean;
  stallTimer: ReturnType<typeof setTimeout> | null;
}

interface DraftToken {
  isSpace: boolean;
  len: number;
}

interface ManagedPty {
  ptyId: string;
  proc: pty.IPty;
  cols: number;
  rows: number;
  ring: string;
  evictedModes: TerminalModeTracker;
  liveModes: TerminalModeTracker;
  sessionTitle: string | null;
  lastActivityAt: number;
  active: boolean;
  dirtyInput: boolean;
  wakeLatched: boolean;
  bytesSinceLastSubmit: number;
  draftTokens: DraftToken[];
  hasMultilineDraft: boolean;
  draftBeganWithSlash: boolean;
  lastSubmitEligibleForSettle: boolean;
  lastSubmitAt: number;
  lastCharWasBackslash: boolean;
  lastDirtyShape: string;
  lastDirtyClass: string;
  lastDirtySource: 'write' | 'detach' | 'none';
  lastDirtyAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  detachTap: ((data: string) => void) | null;
  viewers: Set<ViewerStream>;
}

/**
 * Produce a safe, non-PII category for why input marked a PTY dirty (never includes user text).
 * Only escape-sequence framing (prefix + final command byte, zero params/payload) or generic
 * `text`/`ctrl` tags are returned so unknown terminal replies can be diagnosed in hub.log.
 */
function classifyDirtyShape(data: string): string {
  const firstCode = data.charCodeAt(0);
  if (firstCode === ESC) {
    if (data.length === 1) return 'esc:bare';
    const second = data[1] ?? '';
    if (second === '[') {
      const prefix =
        data[2] === '?' || data[2] === '>' || data[2] === '<' || data[2] === '=' ? data[2] : '';
      let finalByte = '';
      for (let i = 2 + prefix.length; i < data.length; i++) {
        const c = data.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) {
          finalByte = data[i] ?? '';
          break;
        }
      }
      return `esc:CSI${prefix}${finalByte || '?'}`;
    }
    if (second === ']') return 'esc:OSC';
    if (second === 'P') return 'esc:DCS';
    return 'esc:other';
  }
  if (firstCode < 0x20 || firstCode === 0x7f) return 'ctrl';
  return 'text';
}

/** Non-PII character class of the leading byte of dirty input (never logs user text). */
function classifyDirtyCharClass(data: string): string {
  const firstCode = data.charCodeAt(0);
  if (firstCode === ESC) return 'esc';
  if (firstCode < 0x20 || firstCode === 0x7f) return 'ctrl';
  const ch = data[0] ?? '';
  if (ch === ' ' || ch === '\t') return 'space';
  if (firstCode >= 0x30 && firstCode <= 0x39) return 'digit';
  if (/\p{L}/u.test(ch)) return 'alpha';
  if (firstCode >= 0x80) return 'nonascii';
  return 'punct';
}

function resetPendingDraft(entry: ManagedPty, settleEligible = true): void {
  entry.bytesSinceLastSubmit = 0;
  entry.draftTokens = [];
  entry.hasMultilineDraft = false;
  entry.draftBeganWithSlash = false;
  entry.lastSubmitEligibleForSettle = settleEligible;
  entry.lastSubmitAt = Date.now();
  entry.lastCharWasBackslash = false;
}

function pushDraftChar(entry: ManagedPty, isSpace: boolean, firstCharIsSlash = false): void {
  if (entry.bytesSinceLastSubmit === 0) {
    entry.draftBeganWithSlash = firstCharIsSlash;
    entry.lastSubmitEligibleForSettle = false;
  }
  const last = entry.draftTokens[entry.draftTokens.length - 1];
  if (last && last.isSpace === isSpace) {
    last.len += 1;
  } else {
    entry.draftTokens.push({ isSpace, len: 1 });
  }
  entry.bytesSinceLastSubmit += 1;
}

function handleEnterSubmit(entry: ManagedPty): void {
  if (!entry.lastCharWasBackslash) {
    // Only an empty Enter or a single-line slash command (`/model`, `/compact`) may auto-settle
    // after submitSettleMs without a `prompt_submit` hook; non-slash drafts (`@file` autocomplete,
    // `:wq` in an external editor) stay dirty until `clearDirty` confirms submission.
    const allowSettle =
      entry.bytesSinceLastSubmit === 0 || (entry.draftBeganWithSlash && !entry.hasMultilineDraft);
    resetPendingDraft(entry, allowSettle);
  } else {
    entry.hasMultilineDraft = true;
    entry.lastCharWasBackslash = false;
    pushDraftChar(entry, true);
  }
}

export interface ParsedKittyCsiU {
  /** Exclusive end index in `data`. */
  end: number;
  /** Primary Unicode key code (e.g. 99='c', 117='u', 13=Enter, 27=Esc, 127=Backspace). */
  code: number;
  /** Base-layout key code when alternate keys (flag 4) are reported, else `code`. */
  baseCode: number;
  /** Effective modifier bitmask with CapsLock (0x40) and NumLock (0x80) masked off. */
  mods: number;
  /** True when the sequence is a Kitty key-release event (`:3`, flag 2). */
  isRelease: boolean;
}

const KITTY_CSI_U_BODY_RE = /^(\d+(?::\d*)*)(?:;(\d+)(?::(\d+))?)?(?:;[\d:]*)?u/;
const KITTY_LOCK_MODS_MASK = 0x40 | 0x80; // CapsLock | NumLock

/** Parse a Kitty keyboard protocol CSI-u sequence starting at `data[start]`, or return null. */
export function parseKittyCsiU(data: string, start: number): ParsedKittyCsiU | null {
  if (data.charCodeAt(start) !== ESC || data[start + 1] !== '[') return null;
  const m = KITTY_CSI_U_BODY_RE.exec(data.slice(start + 2));
  if (!m) return null;
  const codeParts = (m[1] ?? '').split(':');
  const code = Number(codeParts[0] ?? '0');
  const baseCode = codeParts[2] ? Number(codeParts[2]) : code;
  const rawMods = m[2] ? Math.max(0, Number(m[2]) - 1) : 0;
  const eventType = m[3] ? Number(m[3]) : 1;
  return {
    end: start + 2 + m[0].length,
    code,
    baseCode,
    mods: rawMods & ~KITTY_LOCK_MODS_MASK,
    isRelease: eventType === 3,
  };
}

function isReleaseOnlyChunk(data: string): boolean {
  let i = 0;
  let sawRelease = false;
  while (i < data.length) {
    const parsed = parseKittyCsiU(data, i);
    if (!parsed || !parsed.isRelease) return false;
    sawRelease = true;
    i = parsed.end;
  }
  return sawRelease;
}

function deleteDraftCharBackward(entry: ManagedPty): void {
  entry.lastCharWasBackslash = false;
  if (entry.bytesSinceLastSubmit === 0) {
    entry.lastSubmitEligibleForSettle = true;
    entry.lastSubmitAt = Date.now();
    return;
  }
  entry.bytesSinceLastSubmit -= 1;
  const last = entry.draftTokens[entry.draftTokens.length - 1];
  if (last) {
    last.len -= 1;
    if (last.len <= 0) entry.draftTokens.pop();
  }
  if (entry.bytesSinceLastSubmit === 0) {
    resetPendingDraft(entry, true);
  }
}

function deleteDraftWordBackward(entry: ManagedPty): void {
  entry.lastCharWasBackslash = false;
  if (entry.bytesSinceLastSubmit === 0) {
    entry.lastSubmitEligibleForSettle = true;
    entry.lastSubmitAt = Date.now();
    return;
  }
  while (entry.draftTokens.length > 0 && entry.draftTokens[entry.draftTokens.length - 1]?.isSpace) {
    const popped = entry.draftTokens.pop();
    if (popped) entry.bytesSinceLastSubmit = Math.max(0, entry.bytesSinceLastSubmit - popped.len);
  }
  if (entry.draftTokens.length > 0 && !entry.draftTokens[entry.draftTokens.length - 1]?.isSpace) {
    const popped = entry.draftTokens.pop();
    if (popped) entry.bytesSinceLastSubmit = Math.max(0, entry.bytesSinceLastSubmit - popped.len);
  }
  if (entry.bytesSinceLastSubmit === 0) {
    resetPendingDraft(entry, true);
  }
}

function markNonDraftControl(entry: ManagedPty): void {
  entry.lastCharWasBackslash = false;
  if (entry.bytesSinceLastSubmit === 0) {
    entry.lastSubmitEligibleForSettle = true;
    entry.lastSubmitAt = Date.now();
  }
}

function recordHumanInput(entry: ManagedPty, data: string, source: 'write' | 'detach'): void {
  if (data.length === 0 || isTerminalReportOnly(data) || isReleaseOnlyChunk(data)) return;
  entry.dirtyInput = true;
  entry.lastDirtyShape = classifyDirtyShape(data);
  entry.lastDirtyClass = classifyDirtyCharClass(data);
  entry.lastDirtySource = source;
  entry.lastDirtyAt = Date.now();

  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    if (code === ESC) {
      // Bracketed paste framing carries no draft characters of its own.
      if (data.startsWith('\x1b[200~', i) || data.startsWith('\x1b[201~', i)) {
        i += 5;
        continue;
      }
      // Generic Kitty keyboard protocol CSI-u parser (masks CapsLock/NumLock, ignores `:3` releases).
      const kitty = parseKittyCsiU(data, i);
      if (kitty) {
        if (!kitty.isRelease) {
          const k = kitty.code;
          const m = kitty.mods;
          if (k === 99 && m === 4) {
            // Ctrl+C clears composer / aborts draft.
            resetPendingDraft(entry, true);
          } else if (k === 13 && m === 0) {
            // Enter submits (or continues `\` + Enter multiline).
            handleEnterSubmit(entry);
          } else if ((k === 13 && m === 1) || (k === 106 && m === 4)) {
            // Shift+Enter or Ctrl+J inserts a multiline newline.
            entry.hasMultilineDraft = true;
            entry.lastCharWasBackslash = false;
            pushDraftChar(entry, true);
          } else if (k === 127 && m === 0) {
            // Backspace deletes previous character backward.
            deleteDraftCharBackward(entry);
          } else if ((k === 127 && m === 2) || (k === 119 && m === 4)) {
            // Alt+Backspace or Ctrl+W deletes previous word backward.
            deleteDraftWordBackward(entry);
          } else if (k === 117 && m === 4) {
            // Ctrl+U clears single-line draft (fail-closed on multiline).
            if (!entry.hasMultilineDraft) {
              resetPendingDraft(entry, true);
            } else {
              entry.lastCharWasBackslash = false;
            }
          } else if ((k === 108 && m === 4) || (k === 27 && m === 0)) {
            // Ctrl+L or Esc: non-draft control when composer is empty.
            markNonDraftControl(entry);
          } else {
            // Any other CSI-u chord fails closed as 1 opaque token.
            entry.lastCharWasBackslash = false;
            pushDraftChar(entry, false);
          }
        }
        i = kitty.end - 1;
        continue;
      }
      // Alt+Backspace deletes previous word.
      if (i + 1 < data.length && (data[i + 1] === '\x7f' || data[i + 1] === '\x08')) {
        deleteDraftWordBackward(entry);
        i += 1;
        continue;
      }
      // Bare Esc at end of chunk: non-draft control when composer is empty (e.g. dismissing a toast).
      if (i === data.length - 1) {
        markNonDraftControl(entry);
        continue;
      }
      // Other CSI keystroke (e.g. Up/Down arrow recalling history): fail-closed as 1 opaque token.
      if (data[i + 1] === '[') {
        let j = i + 2;
        while (j < data.length) {
          const c = data.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) break;
          j++;
        }
        entry.lastCharWasBackslash = false;
        pushDraftChar(entry, false);
        i = Math.min(j, data.length - 1);
        continue;
      }
      entry.lastCharWasBackslash = false;
      pushDraftChar(entry, false);
      continue;
    }

    const ch = data[i];
    if (ch === '\r') {
      handleEnterSubmit(entry);
    } else if (ch === '\n') {
      // LF (Shift+Enter / Ctrl+J) continues a multiline draft.
      entry.hasMultilineDraft = true;
      entry.lastCharWasBackslash = false;
      pushDraftChar(entry, true);
    } else if (ch === '\x03') {
      // Ctrl+C clears composer / cancels draft; settles after submitSettleMs (never races double Ctrl+C).
      resetPendingDraft(entry, true);
    } else if (ch === '\x15') {
      // Ctrl+U clears a single-line draft; fail-closed on multiline drafts.
      if (!entry.hasMultilineDraft) {
        resetPendingDraft(entry, true);
      } else {
        entry.lastCharWasBackslash = false;
      }
    } else if (ch === '\x17') {
      // Ctrl+W deletes previous word backward.
      deleteDraftWordBackward(entry);
    } else if (ch === '\x7f' || ch === '\x08') {
      // Backspace deletes previous character backward.
      deleteDraftCharBackward(entry);
    } else if (ch === '\x0c') {
      // Ctrl+L redraws screen without adding draft bytes.
      markNonDraftControl(entry);
    } else {
      pushDraftChar(entry, ch === ' ' || ch === '\t', ch === '/');
      entry.lastCharWasBackslash = ch === '\\';
    }
  }
}

export interface PtydOptions {
  ptydSock: string;
  detachDir: string;
  clientScript?: string;
  kittyBin?: string | null;
  submitSettleMs?: number;
  scrollbackLimit?: number;
  launchKittyOverride?: (o: {
    dataSock: string;
    ctlSock: string;
    title: string;
    kittySocket?: string;
  }) => { ok: boolean; error?: string };
}

/** Long-lived PTY daemon owning node-pty children, 64 KB scrollback rings, and kitty detach bridges. */
export class PtydServer {
  private server: net.Server | null = null;
  private shuttingDown = false;
  private readonly ptys = new Map<string, ManagedPty>();
  private readonly subscribers = new Set<net.Socket>();
  private readonly bridge: DetachBridge;
  private readonly clientScript: string;

  constructor(private readonly opts: PtydOptions) {
    const here = dirname(fileURLToPath(import.meta.url));
    this.clientScript =
      opts.clientScript ?? join(here, '..', '..', '..', 'resources', 'detach-client.cjs');

    this.bridge = new DetachBridge({
      socketDir: opts.detachDir,
      ptyExists: (id) => this.ptys.has(id),
      ptySize: (id) => {
        const entry = this.ptys.get(id);
        return entry ? { cols: entry.cols, rows: entry.rows } : null;
      },
      ptyWrite: (id, data) => {
        const entry = this.ptys.get(id);
        if (!entry) return;
        recordHumanInput(entry, data, 'detach');
        entry.proc.write(data);
      },
      ptyResize: (id, cols, rows) => {
        const entry = this.ptys.get(id);
        if (!entry) return;
        entry.cols = cols;
        entry.rows = rows;
        try {
          entry.proc.resize(cols, rows);
        } catch {
          /* ignore invalid resize */
        }
      },
      ptyOutputTail: (id) => {
        const entry = this.ptys.get(id);
        return entry ? this.ringSnapshot(entry) : '';
      },
      ptyModeState: (id) => {
        const entry = this.ptys.get(id);
        return entry
          ? this.currentModeState(entry)
          : { altScreen: false, modeHeader: '', title: null };
      },
      tapOutput: (id, fn) => {
        const entry = this.ptys.get(id);
        if (entry) entry.detachTap = fn;
      },
      launchKitty: (launchOpts) => {
        if (opts.launchKittyOverride) return opts.launchKittyOverride(launchOpts);
        const kittyBin = opts.kittyBin !== undefined ? opts.kittyBin : findBinary('kitty');
        const kittySocket = discoverKittySocket(launchOpts.kittySocket);
        const plan = kittyLaunchPlan({
          kittySocketExists: kittySocket !== null,
          kittySocket,
          kittyBin,
          nodeExecPath: process.execPath,
          clientScript: this.clientScript,
          dataSock: launchOpts.dataSock,
          ctlSock: launchOpts.ctlSock,
        });
        if (!plan.ok) return { ok: false, error: plan.error };
        try {
          const child = cpSpawn(plan.file, plan.args, {
            detached: true,
            stdio: 'ignore',
            env: { ...process.env, ...plan.env },
          });
          child.on('error', (err) => {
            process.stderr.write(`[ptyd] kitty launch error: ${err.message}\n`);
          });
          child.unref();
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      notify: (ev) => {
        this.broadcast('pty.detached', { ptyId: ev.id, detached: ev.detached, error: ev.error });
      },
      log: (msg) => {
        process.stderr.write(`[ptyd] ${msg}\n`);
      },
    });
  }

  async start(): Promise<void> {
    ensureSecureDir(dirname(this.opts.ptydSock));
    ensureSecureDir(this.opts.detachDir);
    this.server = await probeAndListen(this.opts.ptydSock, (sock) => this.onClient(sock));
  }

  async stop(): Promise<void> {
    this.shuttingDown = true;
    for (const s of this.subscribers) {
      s.destroy();
    }
    this.subscribers.clear();
    this.bridge.disposeAll();
    for (const id of [...this.ptys.keys()]) {
      this.killPty(id);
    }
    if (this.server) {
      await new Promise<void>((resolve) => this.server?.close(() => resolve()));
      this.server = null;
    }
    try {
      if (existsSync(this.opts.ptydSock)) unlinkSync(this.opts.ptydSock);
    } catch {
      /* ignore */
    }
  }

  private onClient(socket: net.Socket): void {
    const attachedViewers: Array<{ ptyId: string; viewer: ViewerStream }> = [];

    socket.on('close', () => {
      this.subscribers.delete(socket);
      for (const item of attachedViewers) {
        const entry = this.ptys.get(item.ptyId);
        if (entry) entry.viewers.delete(item.viewer);
        if (item.viewer.stallTimer) clearTimeout(item.viewer.stallTimer);
      }
    });
    socket.on('error', () => {
      /* cleaned up in close */
    });

    attachLineReader(socket, (line) => {
      void this.handleMessage(socket, attachedViewers, line);
    });
  }

  private async handleMessage(
    socket: net.Socket,
    attachedViewers: Array<{ ptyId: string; viewer: ViewerStream }>,
    line: string,
  ): Promise<void> {
    let req: { id?: number; op?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(line) as { id?: number; op?: string; params?: Record<string, unknown> };
    } catch {
      return;
    }
    const id = req.id;
    if (typeof id !== 'number' || typeof req.op !== 'string') return;
    const p = req.params ?? {};

    const replyOk = (result: unknown) => writeJsonLine(socket, { id, ok: true, result });
    const replyErr = (error: string) => writeJsonLine(socket, { id, ok: false, error });

    try {
      switch (req.op) {
        case 'ping':
          replyOk({
            protocolVersion: PROTOCOL_VERSION,
            pid: process.pid,
            ptyCount: this.ptys.size,
          });
          return;

        case 'subscribe':
          this.subscribers.add(socket);
          replyOk({ subscribed: true });
          return;

        case 'list':
          replyOk(this.listPtys());
          return;

        case 'spawn': {
          const ptyId = String(p.ptyId ?? '');
          const file = String(p.file ?? '');
          const args = Array.isArray(p.args) ? p.args.map(String) : [];
          const cwd = String(p.cwd ?? process.cwd());
          const env =
            p.env && typeof p.env === 'object' ? (p.env as Record<string, string>) : undefined;
          const cols = typeof p.cols === 'number' && p.cols > 0 ? Math.floor(p.cols) : 120;
          const rows = typeof p.rows === 'number' && p.rows > 0 ? Math.floor(p.rows) : 36;
          if (!ptyId || !file) {
            replyErr('ptyId and file are required');
            return;
          }
          if (this.ptys.has(ptyId)) {
            replyErr(`pty already exists: ${ptyId}`);
            return;
          }
          const info = this.spawnPty({ ptyId, file, args, cwd, env, cols, rows });
          replyOk(info);
          return;
        }

        case 'attach': {
          const ptyId = String(p.ptyId ?? '');
          const entry = this.ptys.get(ptyId);
          if (!entry) {
            replyErr(`pty not found: ${ptyId}`);
            return;
          }
          const viewer: ViewerStream = { socket, dropped: false, stallTimer: null };
          entry.viewers.add(viewer);
          attachedViewers.push({ ptyId, viewer });
          replyOk({ attached: true, detached: this.bridge.isDetached(ptyId) });
          const snapshot = this.ringSnapshot(entry);
          if (snapshot.length > 0) {
            writeJsonLine(socket, {
              event: 'pty.data',
              data: {
                ptyId,
                b64: Buffer.from(snapshot, 'utf8').toString('base64'),
                replay: true,
              },
            });
          }
          return;
        }

        case 'write': {
          const ptyId = String(p.ptyId ?? '');
          const b64 = String(p.b64 ?? '');
          const entry = this.ptys.get(ptyId);
          if (!entry) {
            replyErr(`pty not found: ${ptyId}`);
            return;
          }
          if (this.bridge.isDetached(ptyId)) {
            replyErr('detached');
            return;
          }
          const data = Buffer.from(b64, 'base64').toString('utf8');
          recordHumanInput(entry, data, 'write');
          entry.proc.write(data);
          replyOk({ written: true });
          return;
        }

        case 'clearDirty': {
          const ptyId = String(p.ptyId ?? '');
          const entry = this.ptys.get(ptyId);
          if (!entry) {
            replyOk({ cleared: false });
            return;
          }
          entry.wakeLatched = false;
          if (entry.bytesSinceLastSubmit > 0) {
            replyOk({ cleared: false, reason: 'pending_input' });
            return;
          }
          entry.dirtyInput = false;
          replyOk({ cleared: true });
          return;
        }

        case 'wake': {
          const ptyId = String(p.ptyId ?? '');
          const text = typeof p.text === 'string' ? p.text : '';
          if (text.trim().length === 0 || text.includes('\r') || text.includes('\n')) {
            replyOk({ typed: false, reason: 'invalid_text' });
            return;
          }
          const entry = this.ptys.get(ptyId);
          if (!entry) {
            replyOk({ typed: false, reason: 'not_found' });
            return;
          }
          if (p.requireBracketedPaste === true && !entry.liveModes.bracketedPaste) {
            replyOk({ typed: false, reason: 'not_ready', detail: 'no_bracketed_paste' });
            return;
          }
          if (entry.wakeLatched) {
            replyOk({ typed: false, reason: 'dirty_input', detail: 'wake_latched' });
            return;
          }
          if (entry.dirtyInput) {
            const settleMs = this.opts.submitSettleMs ?? DEFAULT_SUBMIT_SETTLE_MS;
            const settledSubmit =
              entry.bytesSinceLastSubmit === 0 &&
              entry.lastSubmitEligibleForSettle &&
              entry.lastSubmitAt > 0 &&
              Date.now() - entry.lastSubmitAt >= settleMs;
            if (!settledSubmit) {
              const ageMs = entry.lastDirtyAt > 0 ? Math.max(0, Date.now() - entry.lastDirtyAt) : 0;
              const detail =
                entry.bytesSinceLastSubmit > 0
                  ? `pending_${entry.lastDirtyShape}(bytes=${entry.bytesSinceLastSubmit},age=${ageMs}ms,class=${entry.lastDirtyClass},src=${entry.lastDirtySource})`
                  : entry.lastSubmitEligibleForSettle
                    ? 'submit_settling'
                    : `pending_enter(bytes=0,age=${ageMs}ms,class=ctrl,src=${entry.lastDirtySource})`;
              replyOk({ typed: false, reason: 'dirty_input', detail });
              return;
            }
            entry.dirtyInput = false;
          }
          entry.proc.write(`${text}\r`);
          entry.wakeLatched = true;
          entry.dirtyInput = true;
          entry.bytesSinceLastSubmit = 0;
          entry.draftBeganWithSlash = false;
          entry.lastSubmitEligibleForSettle = false;
          replyOk({ typed: true });
          return;
        }

        case 'resize': {
          const ptyId = String(p.ptyId ?? '');
          const cols = Number(p.cols);
          const rows = Number(p.rows);
          const entry = this.ptys.get(ptyId);
          if (!entry) {
            replyErr(`pty not found: ${ptyId}`);
            return;
          }
          if (this.bridge.isDetached(ptyId)) {
            replyErr('detached');
            return;
          }
          if (cols > 0 && rows > 0) {
            entry.cols = Math.floor(cols);
            entry.rows = Math.floor(rows);
            entry.proc.resize(entry.cols, entry.rows);
          }
          replyOk({ cols: entry.cols, rows: entry.rows });
          return;
        }

        case 'detach': {
          const ptyId = String(p.ptyId ?? '');
          const title = typeof p.title === 'string' ? p.title : undefined;
          const kittySocket = typeof p.kittySocket === 'string' ? p.kittySocket : undefined;
          const res = await this.bridge.detach(ptyId, title, kittySocket);
          if (res.ok) replyOk({ detached: true });
          else replyErr(res.error ?? 'detach failed');
          return;
        }

        case 'reattach': {
          const ptyId = String(p.ptyId ?? '');
          this.bridge.reattach(ptyId);
          replyOk({ detached: false });
          return;
        }

        case 'kill': {
          const ptyId = String(p.ptyId ?? '');
          const killed = this.killPty(ptyId);
          replyOk({ killed });
          return;
        }

        default:
          replyErr(`unknown op: ${req.op}`);
      }
    } catch (err) {
      replyErr(err instanceof Error ? err.message : String(err));
    }
  }

  private spawnPty(o: {
    ptyId: string;
    file: string;
    args: string[];
    cwd: string;
    env?: Record<string, string>;
    cols: number;
    rows: number;
  }): PtyInfo {
    const mergedEnv = sanitizePtyEnv(process.env, o.env);
    mergedEnv.TERM = mergedEnv.TERM || 'xterm-256color';

    const proc = pty.spawn(o.file, o.args, {
      name: 'xterm-256color',
      cols: o.cols,
      rows: o.rows,
      cwd: o.cwd,
      env: mergedEnv,
    });

    const entry: ManagedPty = {
      ptyId: o.ptyId,
      proc,
      cols: o.cols,
      rows: o.rows,
      ring: '',
      evictedModes: new TerminalModeTracker((flags) => {
        process.stderr.write(
          `[ptyd] warning: ${o.ptyId} enabled Kitty keyboard bit 8 (flags=${flags}); Enter may not reset dirtyInput\n`,
        );
      }),
      liveModes: new TerminalModeTracker(),
      sessionTitle: null,
      lastActivityAt: Date.now(),
      active: false,
      dirtyInput: false,
      wakeLatched: false,
      bytesSinceLastSubmit: 0,
      draftTokens: [],
      hasMultilineDraft: false,
      draftBeganWithSlash: false,
      lastSubmitEligibleForSettle: false,
      lastSubmitAt: 0,
      lastCharWasBackslash: false,
      lastDirtyShape: 'none',
      lastDirtyClass: 'none',
      lastDirtySource: 'none',
      lastDirtyAt: 0,
      idleTimer: null,
      detachTap: null,
      viewers: new Set(),
    };
    this.ptys.set(o.ptyId, entry);

    const scrollbackLimit = this.opts.scrollbackLimit ?? SCROLLBACK_LIMIT;
    proc.onData((chunk: string) => {
      entry.lastActivityAt = Date.now();
      entry.liveModes.feed(chunk);
      const nextTitle = normalizeSessionTitle(entry.liveModes.windowTitle);
      if (nextTitle !== entry.sessionTitle) {
        entry.sessionTitle = nextTitle;
        this.broadcast('pty.title', { ptyId: o.ptyId, title: nextTitle });
      }
      entry.ring += chunk;
      if (entry.ring.length > scrollbackLimit) {
        const cut = entry.ring.length - scrollbackLimit;
        entry.evictedModes.feed(entry.ring.slice(0, cut));
        entry.ring = entry.ring.slice(cut);
      }

      if (!entry.active) {
        entry.active = true;
        this.broadcast('pty.activity', {
          ptyId: o.ptyId,
          active: true,
          lastActivityAt: entry.lastActivityAt,
        });
      }
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.idleTimer = setTimeout(() => {
        entry.active = false;
        this.broadcast('pty.activity', {
          ptyId: o.ptyId,
          active: false,
          lastActivityAt: entry.lastActivityAt,
        });
      }, ACTIVITY_IDLE_MS);

      if (entry.detachTap) {
        entry.detachTap(chunk);
      }
      this.pushToViewers(entry, chunk);
    });

    proc.onExit(({ exitCode, signal }) => {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      for (const v of entry.viewers) {
        if (v.stallTimer) clearTimeout(v.stallTimer);
      }
      entry.viewers.clear();
      this.ptys.delete(o.ptyId);
      this.bridge.onPtyExit(o.ptyId);
      if (!this.shuttingDown) {
        this.broadcast('pty.exit', { ptyId: o.ptyId, exitCode, signal });
      }
    });

    return {
      ptyId: o.ptyId,
      pid: proc.pid,
      cols: entry.cols,
      rows: entry.rows,
      detached: false,
      alive: true,
      lastActivityAt: entry.lastActivityAt,
      title: entry.sessionTitle,
      bracketedPaste: entry.liveModes.bracketedPaste,
    };
  }

  private pushToViewers(entry: ManagedPty, chunk: string): void {
    if (entry.viewers.size === 0) return;
    const b64 = Buffer.from(chunk, 'utf8').toString('base64');
    for (const v of entry.viewers) {
      if (v.socket.destroyed) continue;
      if (v.socket.writableLength > VIEWER_HIGH_WATER) {
        if (!v.dropped) {
          v.dropped = true;
          v.stallTimer = setTimeout(() => {
            if (v.dropped && !v.socket.destroyed) v.socket.destroy();
          }, VIEWER_STALL_MS);
          v.socket.once('drain', () => {
            if (v.stallTimer) {
              clearTimeout(v.stallTimer);
              v.stallTimer = null;
            }
            if (!v.socket.destroyed && this.ptys.has(entry.ptyId)) {
              v.dropped = false;
              writeJsonLine(v.socket, {
                event: 'pty.resync',
                data: {
                  ptyId: entry.ptyId,
                  b64: Buffer.from(this.ringSnapshot(entry), 'utf8').toString('base64'),
                },
              });
            }
          });
        }
        continue;
      }
      if (!v.dropped) {
        writeJsonLine(v.socket, { event: 'pty.data', data: { ptyId: entry.ptyId, b64 } });
      }
    }
  }

  private ringSnapshot(entry: ManagedPty): string {
    return entry.evictedModes.snapshot(entry.ring);
  }

  private currentModeState(entry: ManagedPty): {
    altScreen: boolean;
    modeHeader: string;
    title: string | null;
  } {
    return {
      altScreen: entry.liveModes.altScreen !== null,
      modeHeader: entry.liveModes.render(),
      title: entry.liveModes.windowTitle,
    };
  }

  private killPty(ptyId: string): boolean {
    const entry = this.ptys.get(ptyId);
    if (!entry) return false;
    this.bridge.onPtyExit(ptyId);
    const pid = entry.proc.pid;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        entry.proc.kill('SIGTERM');
      } catch {
        /* already exited */
      }
    }
    const killer = setTimeout(() => {
      if (!this.ptys.has(ptyId)) return;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          entry.proc.kill('SIGKILL');
        } catch {
          /* already exited */
        }
      }
    }, 2000);
    killer.unref();
    return true;
  }

  private listPtys(): PtyInfo[] {
    return [...this.ptys.values()].map((e) => ({
      ptyId: e.ptyId,
      pid: e.proc.pid,
      cols: e.cols,
      rows: e.rows,
      detached: this.bridge.isDetached(e.ptyId),
      alive: true,
      lastActivityAt: e.lastActivityAt,
      title: e.sessionTitle,
      bracketedPaste: e.liveModes.bracketedPaste,
    }));
  }

  private broadcast(event: string, data: unknown): void {
    for (const sock of this.subscribers) {
      writeJsonLine(sock, { event, data });
    }
  }
}
