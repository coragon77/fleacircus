import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import type { FleacircusApi, PtyPushMessage } from '../../../shared/ipc.js';
import { TOKENS } from '../design/tokens.js';

interface TerminalSlot {
  agentId: string;
  el: HTMLDivElement;
  term: Terminal;
  fit: FitAddon;
  webgl: WebglAddon | null;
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
 * Warm per-agent xterm.js pool enforcing the single-visible-WebGL-context rule
 * (keeps Chromium WebGL contexts <= 2 even with 18 live agents), font-ready fitting,
 * SIGWINCH redraw nudges on reattach/resync, bracketed paste, and read-only exited retention.
 */
export class TerminalPool {
  private readonly slots = new Map<string, TerminalSlot>();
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
    for (const slot of this.slots.values()) {
      if (slot.el.parentElement !== host) {
        host.appendChild(slot.el);
      }
    }
    this.syncVisibility();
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

  handlePtyEvent(msg: PtyPushMessage): void {
    const slot = this.slots.get(msg.ptyId);
    if (!slot || slot.detachedToKitty) return;
    if (msg.type === 'data') {
      if (msg.replay) {
        slot.term.reset();
        slot.replayingCount += 1;
        slot.term.write(msg.text, () => {
          slot.replayingCount = Math.max(0, slot.replayingCount - 1);
        });
      } else {
        slot.term.write(msg.text);
      }
      if (msg.replay && this.visibleId === slot.agentId && !slot.detachedToKitty) {
        this.fitSlot(slot, true);
      }
    } else if (msg.type === 'resync') {
      slot.term.reset();
      slot.replayingCount += 1;
      slot.term.write(msg.text, () => {
        slot.replayingCount = Math.max(0, slot.replayingCount - 1);
      });
      if (this.visibleId === slot.agentId && !slot.detachedToKitty) {
        this.fitSlot(slot, true);
      }
    } else if (msg.type === 'closed') {
      slot.attached = false;
      if (!slot.exited && !slot.disposed) {
        this.scheduleAttachRetry(slot);
      }
    }
  }

  setVisible(agentId: string | null): void {
    if (this.visibleId === agentId) {
      this.syncVisibility();
      return;
    }
    // Detach WebGL addon from previous visible terminal so Chromium stays <= 2 WebGL contexts!
    if (this.visibleId) {
      const prev = this.slots.get(this.visibleId);
      if (prev) {
        this.detachWebgl(prev);
        prev.el.style.display = 'none';
      }
    }
    this.visibleId = agentId;
    this.syncVisibility();
  }

  private syncVisibility(): void {
    for (const [id, slot] of this.slots) {
      const showCanvas = id === this.visibleId && !slot.detachedToKitty;
      slot.el.style.display = showCanvas ? 'block' : 'none';
      if (showCanvas) {
        this.attachWebgl(slot);
        this.fitSlot(slot, false);
        if (!slot.exited) {
          slot.term.focus();
        }
      } else {
        this.detachWebgl(slot);
      }
    }
  }

  private attachWebgl(slot: TerminalSlot): void {
    if (slot.webgl) return;
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        this.detachWebgl(slot);
      });
      slot.term.loadAddon(addon);
      slot.webgl = addon;
    } catch {
      /* gracefully fall back to xterm default canvas renderer */
    }
  }

  private detachWebgl(slot: TerminalSlot): void {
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
