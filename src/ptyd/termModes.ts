const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;
const MAX_PARTIAL_CSI = 256;
const MAX_PARTIAL_OSC = 1024;
const MAX_WINDOW_TITLE = 512;
const KITTY_STACK_MAX = 16;

// Action / transient DEC private modes that must never be persisted and replayed:
// - 3: DECCOLM (80/132-column clear/resize action)
// - 6: DECOM (origin mode cursor-home action)
// - 1048: save/restore cursor action
// - 2026: synchronized output frame bracket
const SKIPPED_DEC_MODES = new Set([3, 6, 1048, 2026]);

type AltScreenMode = 47 | 1047 | 1049;
type ScannerState = 'ground' | 'esc' | 'csi' | 'osc' | 'osc_esc';

/** Strip C0/DEL/C1 control characters and cap length for safe OSC 2 title replay. */
export function sanitizeOscTitle(raw: string): string | null {
  let out = '';
  let count = 0;
  for (const ch of raw) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) continue;
    out += ch;
    count++;
    if (count >= MAX_WINDOW_TITLE) break;
  }
  return out.length > 0 ? out : null;
}

const LEADING_TITLE_GLYPH_RE = /^[\u2800-\u28ff✳✦●○◆◇•·⏳🔄✓✔]+\s+/u;
const ONLY_TITLE_GLYPH_RE = /^[\u2800-\u28ff✳✦●○◆◇•·⏳🔄✓✔]+$/u;

/**
 * Normalize a raw OSC 0/2 window title into a stable display session name by stripping
 * leading CLI spinner / status glyphs (e.g. Claude braille spinners, `✳ `, `✦ `).
 * Keeps identical session names equal across spinner animation frames to avoid broadcast churn.
 */
export function normalizeSessionTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const sanitized = sanitizeOscTitle(raw);
  if (!sanitized) return null;
  const trimmed = sanitized.trim();
  if (!trimmed || ONLY_TITLE_GLYPH_RE.test(trimmed)) return null;
  const cleaned = trimmed.replace(LEADING_TITLE_GLYPH_RE, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function isAltScreenMode(mode: number): mode is AltScreenMode {
  return mode === 47 || mode === 1047 || mode === 1049;
}

function parseNonNegInt(raw: string): number | null {
  if (raw.length === 0) return null;
  let val = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return null;
    val = val * 10 + (c - 0x30);
  }
  return val;
}

/**
 * Pure terminal-mode tracker designed to ingest bytes evicted from the front of
 * a bounded PTY scrollback ring (`S0`).
 *
 * Because `S0` reflects the exact terminal state immediately before `ring[0]` and
 * `partial` holds any unfinished `ESC` / `CSI` prefix straddling the eviction cut,
 * `snapshot(ring) = render() + partial + ring` is exact by construction and remains
 * byte-identical to `ring` until the first ring wrap.
 */
export class TerminalModeTracker {
  private _altScreen: AltScreenMode | null = null;
  private _windowTitle: string | null = null;
  private mainKittyStack: number[] = [];
  private altKittyStack: number[] = [];
  private decPrivateModes = new Map<number, boolean>();
  private state: ScannerState = 'ground';
  private _partial = '';
  private warnedBit8 = false;

  constructor(private readonly onBit8Warning?: (flags: number) => void) {}

  get altScreen(): AltScreenMode | null {
    return this._altScreen;
  }

  /** Latest sanitized OSC 0 / OSC 2 window title emitted by the child, or `null` if unset/cleared. */
  get windowTitle(): string | null {
    return this._windowTitle;
  }

  /** True when the child currently has DEC private mode 2004 (bracketed paste) enabled. */
  get bracketedPaste(): boolean {
    return this.decPrivateModes.get(2004) === true;
  }

  /** Unfinished `ESC`, `CSI`, or `OSC` prefix buffered across chunk/eviction boundaries. */
  get partial(): string {
    return this._partial;
  }

  /** Feed raw PTY output bytes into the mode tracker. */
  feed(chunk: string): this {
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i);
      const ch = chunk[i] as string;

      if (this.state === 'ground') {
        if (code === ESC) {
          this.state = 'esc';
          this._partial = '\x1b';
        }
        continue;
      }

      if (this.state === 'esc') {
        if (ch === '[') {
          this.state = 'csi';
          this._partial = '\x1b[';
        } else if (ch === ']') {
          this.state = 'osc';
          this._partial = '\x1b]';
        } else if (ch === 'c') {
          this.resetAll();
          this.state = 'ground';
          this._partial = '';
        } else if (code === ESC) {
          this._partial = '\x1b';
        } else {
          this.state = 'ground';
          this._partial = '';
        }
        continue;
      }

      if (this.state === 'osc') {
        if (code === BEL) {
          const body = this._partial.slice(2);
          this.state = 'ground';
          this._partial = '';
          this.handleOsc(body);
          continue;
        }
        if (code === ESC) {
          this.state = 'osc_esc';
          this._partial += '\x1b';
          continue;
        }
        if (code === CAN || code === SUB) {
          this.state = 'ground';
          this._partial = '';
          continue;
        }
        if (this._partial.length >= MAX_PARTIAL_OSC) {
          this.state = 'ground';
          this._partial = '';
        } else {
          this._partial += ch;
        }
        continue;
      }

      if (this.state === 'osc_esc') {
        if (ch === '\\') {
          const body = this._partial.slice(2, -1);
          this.state = 'ground';
          this._partial = '';
          this.handleOsc(body);
        } else if (ch === '[') {
          this.state = 'csi';
          this._partial = '\x1b[';
        } else if (ch === ']') {
          this.state = 'osc';
          this._partial = '\x1b]';
        } else if (ch === 'c') {
          this.resetAll();
          this.state = 'ground';
          this._partial = '';
        } else if (code === ESC) {
          this.state = 'esc';
          this._partial = '\x1b';
        } else {
          this.state = 'ground';
          this._partial = '';
        }
        continue;
      }

      // state === 'csi'
      if (code === ESC) {
        // New ESC aborts the incomplete CSI (also cleanly exits OSC/DCS strings terminated by ST).
        this.state = 'esc';
        this._partial = '\x1b';
        continue;
      }

      if (code >= 0x40 && code <= 0x7e) {
        // Final byte completes CSI sequence: _partial is `\x1b[<body...>`
        const body = this._partial.slice(2);
        this.state = 'ground';
        this._partial = '';
        this.handleCsi(body, ch);
        continue;
      }

      if (code >= 0x20 && code <= 0x3f) {
        if (this._partial.length >= MAX_PARTIAL_CSI) {
          this.state = 'ground';
          this._partial = '';
        } else {
          this._partial += ch;
        }
        continue;
      }

      // Invalid/control byte inside CSI aborts partial and returns to ground.
      this.state = 'ground';
      this._partial = '';
    }
    return this;
  }

  /** Deep-copy tracker state (including in-flight partial sequence) for on-demand "now" projection. */
  clone(): TerminalModeTracker {
    const copy = new TerminalModeTracker(this.onBit8Warning);
    copy._altScreen = this._altScreen;
    copy._windowTitle = this._windowTitle;
    copy.mainKittyStack = [...this.mainKittyStack];
    copy.altKittyStack = [...this.altKittyStack];
    copy.decPrivateModes = new Map(this.decPrivateModes);
    copy.state = this.state;
    copy._partial = this._partial;
    copy.warnedBit8 = this.warnedBit8;
    return copy;
  }

  /**
   * Render active modes for a pristine terminal receiver (`term.reset()` or fresh Kitty pane).
   * Order: main Kitty stack -> alt screen enter + alt Kitty stack -> DEC private modes.
   */
  render(): string {
    let out = '';
    for (const flags of this.mainKittyStack) {
      out += `\x1b[>${flags}u`;
    }
    if (this._altScreen !== null) {
      out += `\x1b[?${this._altScreen}h`;
      for (const flags of this.altKittyStack) {
        out += `\x1b[>${flags}u`;
      }
    }
    if (this.decPrivateModes.size > 0) {
      const sorted = [...this.decPrivateModes.entries()].sort((a, b) => a[0] - b[0]);
      for (const [mode, enabled] of sorted) {
        out += `\x1b[?${mode}${enabled ? 'h' : 'l'}`;
      }
    }
    return out;
  }

  /** Produce the exact replay stream for a scrollback ring whose evicted prefix was fed to this tracker. */
  snapshot(ring: string): string {
    const header = this.render();
    if (!header && !this._partial) return ring;
    return `${header}${this._partial}${ring}`;
  }

  private activeKittyStack(): number[] {
    return this._altScreen !== null ? this.altKittyStack : this.mainKittyStack;
  }

  private resetAll(): void {
    this._altScreen = null;
    this._windowTitle = null;
    this.mainKittyStack = [];
    this.altKittyStack = [];
    this.decPrivateModes.clear();
  }

  private handleOsc(body: string): void {
    const semi = body.indexOf(';');
    if (semi === -1) return;
    const code = body.slice(0, semi);
    if (code !== '0' && code !== '2') return;
    this._windowTitle = sanitizeOscTitle(body.slice(semi + 1));
  }

  private maybeWarnBit8(flags: number): void {
    if ((flags & 8) !== 0 && !this.warnedBit8) {
      this.warnedBit8 = true;
      this.onBit8Warning?.(flags);
    }
  }

  private handleCsi(body: string, final: string): void {
    // DECSTR soft terminal reset: CSI ! p
    // Clears DEC private modes while keeping altScreen and Kitty stacks (matches xterm.js softReset).
    if (final === 'p' && body === '!') {
      this.decPrivateModes.clear();
      return;
    }

    // DEC private modes: CSI ? p1;p2;... h | l
    if ((final === 'h' || final === 'l') && body.startsWith('?')) {
      const enabled = final === 'h';
      const parts = body.slice(1).split(';');
      for (const part of parts) {
        const mode = parseNonNegInt(part);
        if (mode === null || SKIPPED_DEC_MODES.has(mode)) continue;
        if (isAltScreenMode(mode)) {
          if (enabled) {
            this._altScreen = mode;
          } else {
            this._altScreen = null;
          }
          continue;
        }
        this.decPrivateModes.set(mode, enabled);
      }
      return;
    }

    // Kitty keyboard protocol:
    //   CSI > [flags] u        push flags onto active screen's stack
    //   CSI < [count] u        pop count (default 1) entries from active screen's stack
    //   CSI = flags [; mode] u set/OR/AND top of active screen's stack (or base when empty)
    if (final === 'u' && body.length > 0) {
      const prefix = body[0];
      const rest = body.slice(1);
      const stack = this.activeKittyStack();

      if (prefix === '>') {
        const flags = rest.length === 0 ? 0 : parseNonNegInt(rest);
        if (flags === null) return;
        this.maybeWarnBit8(flags);
        stack.push(flags);
        if (stack.length > KITTY_STACK_MAX) {
          stack.shift();
        }
        return;
      }

      if (prefix === '<') {
        const parsed = rest.length === 0 ? 1 : parseNonNegInt(rest);
        if (parsed === null) return;
        const count = Math.max(1, parsed);
        for (let i = 0; i < count && stack.length > 0; i++) {
          stack.pop();
        }
        return;
      }

      if (prefix === '=') {
        const parts = rest.split(';');
        if (parts.length > 2) return;
        const flags = parseNonNegInt(parts[0] ?? '');
        const mode = parts.length === 2 && parts[1] !== '' ? parseNonNegInt(parts[1] ?? '') : 1;
        if (flags === null || mode === null) return;
        const cur = stack.length > 0 ? (stack[stack.length - 1] ?? 0) : 0;
        let next: number;
        if (mode === 1) next = flags;
        else if (mode === 2) next = cur | flags;
        else if (mode === 3) next = cur & ~flags;
        else return;
        this.maybeWarnBit8(next);
        if (stack.length === 0) {
          if (next !== 0) stack.push(next);
        } else {
          stack[stack.length - 1] = next;
        }
      }
    }
  }
}
