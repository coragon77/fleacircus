import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import type { FleacircusApi, PtyPushMessage } from '../../../shared/ipc.js';
import { TOKENS } from '../design/tokens.js';
import {
  type FrameScheduler,
  MAX_WEBGL_CONTEXTS,
  PendingOutputBuffer,
  VisibleWriteQueue,
  WebglLruTracker,
} from './terminalPoolState.js';

interface TerminalSlot {
  agentId: string;
  el: HTMLDivElement;
  term: Terminal;
  fit: FitAddon;
  webgl: WebglAddon | null;
  pending: PendingOutputBuffer;
  visibleQueue: VisibleWriteQueue;
  attached: boolean;
  detachedToKitty: boolean;
  exited: boolean;
  disposed: boolean;
  replayingCount: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
  lastCols: number;
  lastRows: number;
}

const BROWSER_FRAME_SCHEDULER: FrameScheduler = {
  request: (cb) => window.requestAnimationFrame(cb),
  cancel: (handle) => window.cancelAnimationFrame(handle),
};

const ATTACH_RETRY_BACKOFF_MS = [500, 1000, 2000, 5000] as const;

// Match kitty's font (font_family/font_size in ~/.config/kitty/kitty.conf): 13pt ≈ 17px at 96dpi.
const TERM_FONT_FAMILY = TOKENS.fontTerm;
const TERM_FONT_SIZE_DEFAULT = 17;
const TERM_FONT_SIZE_MIN = 10;
const TERM_FONT_SIZE_MAX = 28;
const TERM_FONT_SIZE_KEY = 'fleacircus.termFontSize';

function clampFontSize(size: number): number {
  return Math.min(TERM_FONT_SIZE_MAX, Math.max(TERM_FONT_SIZE_MIN, Math.round(size)));
}

function loadTermFontSize(): number {
  const raw = window.localStorage.getItem(TERM_FONT_SIZE_KEY);
  if (raw === null) return TERM_FONT_SIZE_DEFAULT;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? clampFontSize(parsed) : TERM_FONT_SIZE_DEFAULT;
}

/**
 * Warm per-agent xterm.js pool with a bounded LRU WebGL pool (up to 6 persistent contexts),
 * bounded hidden-slot output buffering (256 KB, resyncing from ptyd on overflow to preserve
 * DEC private modes and Kitty keyboard state), rAF-coalesced visible writes, font-ready
 * fitting, SIGWINCH redraw nudges on reattach/resync, bracketed paste, and read-only exited
 * retention.
 */
export class TerminalPool {
  private readonly slots = new Map<string, TerminalSlot>();
  private readonly webglLru = new WebglLruTracker(MAX_WEBGL_CONTEXTS);
  private host: HTMLDivElement | null = null;
  private visibleId: string | null = null;
  private fontsReady = false;
  private termFontSize = loadTermFontSize();

  constructor(private readonly api: FleacircusApi) {
    void document.fonts.ready.then(() => {
      this.fontsReady = true;
      if (this.visibleId) this.fitVisible(false);
    });
  }

  mountHost(host: HTMLDivElement | null): void {
    this.host = host;
    if (!host) return;
    let moved = false;
    for (const slot of this.slots.values()) {
      if (slot.el.parentElement !== host) {
        host.appendChild(slot.el);
        moved = true;
      }
    }
    this.syncVisibility(moved);
  }

  ensureSlot(agentId: string, opts: { detachedToKitty: boolean; exited: boolean }): TerminalSlot {
    const existing = this.slots.get(agentId);
    if (existing) {
      const wasDetached = existing.detachedToKitty;
      const wasExited = existing.exited;
      existing.detachedToKitty = opts.detachedToKitty;
      existing.exited = opts.exited;
      if (!wasDetached && opts.detachedToKitty) {
        // Kitty owns winsize while detached; detach Electron's PTY view so wide Kitty ANSI
        // frames never stream into our narrower xterm buffer or bleed behind the overlay.
        this.clearRetry(existing);
        existing.visibleQueue.clear();
        existing.pending.clear();
        if (existing.attached) {
          existing.attached = false;
          this.api.ptyDetachView(agentId);
        }
        this.detachWebgl(existing);
        existing.el.style.display = 'none';
        existing.term.reset();
        return existing;
      }
      if ((wasDetached && !opts.detachedToKitty && !opts.exited) || (wasExited && !opts.exited)) {
        // Reattached from Kitty OR respawned via CLI while read-only exited slot was retained:
        // reset buffer, clear old geometry, and attach fresh stream with SIGWINCH redraw!
        existing.visibleQueue.clear();
        existing.pending.clear();
        existing.lastCols = 0;
        existing.lastRows = 0;
        this.clearRetry(existing);
        void this.attachStream(existing, true);
      }
      return existing;
    }

    const el = document.createElement('div');
    el.className = 'term-slot';
    el.style.display = 'none';

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: TERM_FONT_FAMILY,
      fontSize: this.termFontSize,
      lineHeight: 1.15,
      scrollback: 5000,
      theme: {
        background: TOKENS.termBg,
        foreground: TOKENS.fg,
        cursor: TOKENS.lemon,
        selectionBackground: 'rgba(220, 171, 60, 0.30)',
        black: '#1A1320',
        red: '#D96A62',
        green: '#5CA97A',
        yellow: '#DCAB3C',
        blue: '#4F9FAF',
        magenta: '#B48EAD',
        cyan: '#6AB8C8',
        white: '#FFF8E7',
        brightBlack: '#6A5B7A',
        brightRed: '#EC827A',
        brightGreen: '#78C796',
        brightYellow: '#F0C258',
        brightBlue: '#6AB8C8',
        brightMagenta: '#D2A8CC',
        brightCyan: '#8FE0EE',
        brightWhite: '#FFFFFF',
      },
    });
    const fit = new FitAddon();
    const uni = new Unicode11Addon();
    term.loadAddon(fit);
    term.loadAddon(uni);
    term.unicode.activeVersion = '11';
    // Swallow OSC 8 hyperlinks: xterm.js hardcodes UnderlineStyle.DASHED whenever
    // urlId !== 0, overriding SGR 4 solid underlines into fragmented dashes (unlike
    // kitty). Electron already denies window.open/navigation and has no linkHandler.
    term.parser.registerOscHandler(8, () => true);

    const slot: TerminalSlot = {
      agentId,
      el,
      term,
      fit,
      webgl: null,
      pending: new PendingOutputBuffer(),
      visibleQueue: new VisibleWriteQueue(BROWSER_FRAME_SCHEDULER, (text) => {
        if (!slot.disposed && !slot.detachedToKitty) {
          slot.term.write(text);
        }
      }),
      attached: false,
      detachedToKitty: opts.detachedToKitty,
      exited: opts.exited,
      disposed: false,
      replayingCount: 0,
      retryTimer: null,
      retryAttempt: 0,
      lastCols: 0,
      lastRows: 0,
    };

    const copySelection = (): boolean => {
      const sel = term.getSelection();
      if (!sel) return false;
      void this.api.writeClipboard(sel);
      return true;
    };

    const pasteClipboard = (): void => {
      if (slot.exited || slot.detachedToKitty) return;
      void this.api.readClipboard().then((txt) => {
        if (txt) term.paste(txt);
      });
    };

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      // Shift+Enter inserts LF newline without submitting in claude/pi
      if (
        ev.key === 'Enter' &&
        ev.shiftKey &&
        !(ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing)
      ) {
        if (!slot.exited && !slot.detachedToKitty) {
          void this.api.ptyWrite(agentId, '\n');
        }
        ev.preventDefault();
        return false;
      }
      if (!(ev.ctrlKey || ev.metaKey)) return true;
      const key = ev.key.toLowerCase();
      if (key === 'c' && (ev.shiftKey || term.hasSelection())) {
        if (copySelection() && !ev.shiftKey) term.clearSelection();
        ev.preventDefault();
        return false;
      }
      if (key === 'v' && ev.shiftKey) {
        pasteClipboard();
        ev.preventDefault();
        return false;
      }
      // Kitty-style font zoom: ctrl+= / ctrl++ zoom in, ctrl+- zooms out, ctrl+0 resets.
      if (key === '=' || key === '+') {
        this.applyFontSize(this.termFontSize + 2);
        ev.preventDefault();
        return false;
      }
      if (key === '-') {
        this.applyFontSize(this.termFontSize - 2);
        ev.preventDefault();
        return false;
      }
      if (key === '0') {
        this.applyFontSize(TERM_FONT_SIZE_DEFAULT);
        ev.preventDefault();
        return false;
      }
      return true;
    });

    el.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      if (copySelection()) {
        term.clearSelection();
        return;
      }
      pasteClipboard();
    });

    term.onData((data) => {
      // Never forward xterm.js terminal-query replies (OSC 4/10/11, DA, DSR) generated
      // while replaying stale scrollback/resync bytes into an already-running prompt.
      if (slot.exited || slot.detachedToKitty || slot.replayingCount > 0) return;
      void this.api.ptyWrite(agentId, data);
    });

    this.slots.set(agentId, slot);
    if (this.host) {
      this.host.appendChild(el);
    }
    term.open(el);

    if (!opts.exited && !opts.detachedToKitty) {
      void this.attachStream(slot, false);
    }
    return slot;
  }

  private applyFontSize(size: number): void {
    this.termFontSize = clampFontSize(size);
    window.localStorage.setItem(TERM_FONT_SIZE_KEY, String(this.termFontSize));
    for (const slot of this.slots.values()) {
      slot.term.options.fontSize = this.termFontSize;
    }
    this.fitVisible(false);
  }

  private clearRetry(slot: TerminalSlot): void {
    if (slot.retryTimer) {
      clearTimeout(slot.retryTimer);
      slot.retryTimer = null;
    }
  }

  private scheduleAttachRetry(slot: TerminalSlot): void {
    if (slot.disposed || slot.exited || slot.retryTimer) return;
    const delay =
      ATTACH_RETRY_BACKOFF_MS[Math.min(slot.retryAttempt, ATTACH_RETRY_BACKOFF_MS.length - 1)] ??
      5000;
    slot.retryAttempt += 1;
    slot.retryTimer = setTimeout(() => {
      slot.retryTimer = null;
      if (!slot.disposed && !slot.exited && !slot.attached) {
        void this.attachStream(slot, true);
      }
    }, delay);
  }

  private async attachStream(slot: TerminalSlot, forceRedraw: boolean): Promise<void> {
    if (slot.disposed || slot.exited || slot.detachedToKitty) return;
    this.clearRetry(slot);
    try {
      // Do NOT clear the buffer before attach succeeds (keeps output visible if ptyd is briefly down);
      // `handlePtyEvent` calls `term.reset()` when the fresh replay/resync arrives.
      const res = await this.api.ptyAttach(slot.agentId);
      if (slot.disposed || slot.exited || slot.detachedToKitty || res.detached) {
        if (res.detached) slot.detachedToKitty = true;
        slot.attached = false;
        this.api.ptyDetachView(slot.agentId);
        return;
      }
      slot.attached = true;
      slot.retryAttempt = 0;
      slot.detachedToKitty = false;
      if (this.visibleId === slot.agentId) {
        this.fitSlot(slot, forceRedraw);
      }
    } catch {
      slot.attached = false;
      this.scheduleAttachRetry(slot);
    }
  }

  private writeResetReplay(slot: TerminalSlot, text: string): void {
    slot.term.reset();
    if (text.length === 0) return;
    slot.replayingCount += 1;
    slot.term.write(text, () => {
      slot.replayingCount = Math.max(0, slot.replayingCount - 1);
    });
  }

  handlePtyEvent(msg: PtyPushMessage): void {
    const slot = this.slots.get(msg.ptyId);
    if (!slot || slot.detachedToKitty) return;
    const isHidden = slot.agentId !== this.visibleId;
    if (msg.type === 'data') {
      if (isHidden) {
        if (msg.replay) {
          slot.pending.replaceWithReset(msg.text);
        } else {
          slot.pending.appendData(msg.text);
        }
        return;
      }
      if (msg.replay) {
        // Flush any rAF-coalesced visible chunks before reset/replay so ordering is preserved.
        slot.visibleQueue.flush();
        this.writeResetReplay(slot, msg.text);
        this.fitSlot(slot, true);
      } else {
        slot.visibleQueue.enqueue(msg.text);
      }
    } else if (msg.type === 'resync') {
      if (isHidden) {
        slot.pending.replaceWithReset(msg.text);
        return;
      }
      slot.visibleQueue.flush();
      this.writeResetReplay(slot, msg.text);
      this.fitSlot(slot, true);
    } else if (msg.type === 'closed') {
      slot.visibleQueue.flush();
      slot.attached = false;
      if (!slot.exited && !slot.disposed) {
        this.scheduleAttachRetry(slot);
      }
    }
  }

  setVisible(agentId: string | null): void {
    if (this.visibleId === agentId) {
      this.syncVisibility(false);
      return;
    }
    // Flush any rAF-coalesced visible write on the previous slot before hiding it;
    // keep its WebGL context warm in the bounded LRU pool.
    if (this.visibleId) {
      const prev = this.slots.get(this.visibleId);
      if (prev) {
        prev.visibleQueue.flush();
        prev.el.style.display = 'none';
      }
    }
    this.visibleId = agentId;
    this.syncVisibility(true);
  }

  private syncVisibility(forceActiveSync: boolean): void {
    const active = this.visibleId ? this.slots.get(this.visibleId) : undefined;
    if (!forceActiveSync) {
      if (!active) return;
      const expectedDisplay = active.detachedToKitty ? 'none' : 'block';
      if (active.el.style.display === expectedDisplay) {
        return;
      }
    }
    if (!active || active.detachedToKitty) {
      if (active) active.el.style.display = 'none';
      return;
    }
    active.el.style.display = 'block';
    this.attachWebgl(active);
    const flushed = active.pending.flush();
    if (flushed) {
      if (flushed.needsResync && !active.exited) {
        // Hidden output overflowed the client buffer: never call `term.reset()` with a raw
        // mode-stripped tail (which wipes alt-screen, SGR mouse tracking, bracketed paste, and
        // Kitty keyboard state). Pull an authoritative mode-preserving snapshot from ptyd instead.
        void this.attachStream(active, true);
      } else {
        if (flushed.reset) {
          this.writeResetReplay(active, flushed.text);
        } else if (flushed.text.length > 0) {
          active.term.write(flushed.text);
        }
        this.fitSlot(active, flushed.reset);
      }
    } else {
      this.fitSlot(active, false);
    }
    if (!active.exited) {
      active.term.focus();
    }
  }

  private attachWebgl(slot: TerminalSlot): void {
    if (slot.webgl) {
      this.webglLru.touch(slot.agentId);
      return;
    }
    // Evict least-recently-used hidden slots before constructing a new context so live
    // WebGL contexts never exceed MAX_WEBGL_CONTEXTS even transiently.
    for (const evictId of this.webglLru.evictionsForAttach(slot.agentId, this.visibleId)) {
      const victim = this.slots.get(evictId);
      if (victim) {
        this.detachWebgl(victim);
      } else {
        this.webglLru.remove(evictId);
      }
    }
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        if (slot.webgl === addon) {
          this.detachWebgl(slot);
        }
      });
      slot.term.loadAddon(addon);
      slot.webgl = addon;
      this.webglLru.attach(slot.agentId, this.visibleId);
    } catch {
      this.webglLru.remove(slot.agentId);
      /* gracefully fall back to xterm default canvas renderer */
    }
  }

  private detachWebgl(slot: TerminalSlot): void {
    this.webglLru.remove(slot.agentId);
    if (!slot.webgl) return;
    try {
      slot.webgl.dispose();
    } catch {
      /* ignore */
    }
    slot.webgl = null;
  }

  fitVisible(forceRedraw = false): void {
    if (!this.visibleId) return;
    const slot = this.slots.get(this.visibleId);
    if (slot) this.fitSlot(slot, forceRedraw);
  }

  private fitSlot(slot: TerminalSlot, forceRedraw: boolean): void {
    if (!this.fontsReady || slot.el.style.display === 'none') return;
    if (slot.el.clientWidth < 40 || slot.el.clientHeight < 40) return;
    try {
      slot.fit.fit();
    } catch {
      return;
    }
    const cols = slot.term.cols;
    const rows = slot.term.rows;
    if (cols < 10 || rows < 4 || slot.detachedToKitty || slot.exited) return;

    if (forceRedraw && cols === slot.lastCols && rows === slot.lastRows && cols > 12) {
      // Nudge SIGWINCH when dimensions didn't change so TUIs repaint cleanly after reattach/resync!
      void this.api.ptyResize(slot.agentId, cols - 1, rows).then(() => {
        void this.api.ptyResize(slot.agentId, cols, rows);
      });
    } else if (cols !== slot.lastCols || rows !== slot.lastRows || forceRedraw) {
      slot.lastCols = cols;
      slot.lastRows = rows;
      void this.api.ptyResize(slot.agentId, cols, rows);
    }
  }

  focusVisible(): void {
    if (!this.visibleId) return;
    const slot = this.slots.get(this.visibleId);
    if (slot && !slot.detachedToKitty && !slot.exited) {
      slot.term.focus();
    }
  }

  markDetachedToKitty(agentId: string): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.detachedToKitty) return;
    slot.detachedToKitty = true;
    this.clearRetry(slot);
    slot.visibleQueue.clear();
    slot.pending.clear();
    if (slot.attached) {
      slot.attached = false;
      this.api.ptyDetachView(agentId);
    }
    this.detachWebgl(slot);
    slot.el.style.display = 'none';
    slot.term.reset();
  }

  markExited(agentId: string): void {
    const slot = this.slots.get(agentId);
    if (!slot) return;
    slot.exited = true;
    slot.attached = false;
    this.clearRetry(slot);
    this.api.ptyDetachView(agentId);
  }

  disposeSlot(agentId: string): void {
    const slot = this.slots.get(agentId);
    if (!slot) return;
    slot.disposed = true;
    this.clearRetry(slot);
    slot.visibleQueue.clear();
    slot.pending.clear();
    this.detachWebgl(slot);
    this.api.ptyDetachView(agentId);
    slot.term.dispose();
    slot.el.remove();
    this.slots.delete(agentId);
    if (this.visibleId === agentId) this.visibleId = null;
  }

  disposeAll(): void {
    for (const id of [...this.slots.keys()]) {
      this.disposeSlot(id);
    }
  }
}
