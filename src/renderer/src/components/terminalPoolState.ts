export const MAX_WEBGL_CONTEXTS = 6;
export const PENDING_BUFFER_MAX_BYTES = 256 * 1024;

export interface FlushedPendingBuffer {
  reset: boolean;
  /**
   * True when hidden output overflowed `maxBytes` and truncated leading bytes (which may have
   * dropped mode-setup sequences like `?1049h`/`?1002h`/`?1006h`/`?2004h`/`>5u` or split an
   * escape sequence). Live slots must re-attach/resync from `ptyd` (`evictedModes.snapshot(ring)`)
   * instead of calling `term.reset()` with a raw mode-stripped tail.
   */
  needsResync: boolean;
  text: string;
}

export interface FrameScheduler {
  request(cb: () => void): number;
  cancel(handle: number): void;
}

/**
 * Bounded LRU tracker for persistent xterm WebglAddon instances.
 * Entries are ordered from least-recently-used (oldest) to most-recently-used (newest).
 */
export class WebglLruTracker {
  private readonly entries = new Set<string>();
  private readonly maxContexts: number;

  constructor(maxContexts = MAX_WEBGL_CONTEXTS) {
    this.maxContexts = Math.max(1, maxContexts);
  }

  get size(): number {
    return this.entries.size;
  }

  has(agentId: string): boolean {
    return this.entries.has(agentId);
  }

  /** Returns tracked IDs ordered least-recently-used first, most-recently-used last. */
  order(): string[] {
    return [...this.entries];
  }

  /** Promotes an already-attached slot to most-recently-used. */
  touch(agentId: string): void {
    if (!this.entries.has(agentId)) return;
    this.entries.delete(agentId);
    this.entries.add(agentId);
  }

  /**
   * Returns LRU hidden slot IDs that must be evicted before attaching `agentId`
   * so total live contexts stay within `maxContexts`. Never evicts `agentId` or `protectedId`.
   */
  evictionsForAttach(agentId: string, protectedId: string | null = null): string[] {
    const projectedSize = this.entries.has(agentId) ? this.entries.size : this.entries.size + 1;
    let overflow = projectedSize - this.maxContexts;
    if (overflow <= 0) return [];

    const evicted: string[] = [];
    for (const candidate of this.entries) {
      if (overflow <= 0) break;
      if (candidate === agentId || candidate === protectedId) continue;
      evicted.push(candidate);
      overflow -= 1;
    }
    return evicted;
  }

  /** Records `agentId` as attached (MRU) and evicts LRU hidden slots above the cap. */
  attach(agentId: string, protectedId: string | null = null): string[] {
    const evicted = this.evictionsForAttach(agentId, protectedId);
    for (const id of evicted) {
      this.entries.delete(id);
    }
    this.entries.delete(agentId);
    this.entries.add(agentId);
    return evicted;
  }

  /** Removes a slot from tracking (on Kitty detach, dispose, or context loss). */
  remove(agentId: string): boolean {
    return this.entries.delete(agentId);
  }
}

function sliceTailSafe(text: string, dropChars: number): string {
  let start = Math.max(0, dropChars);
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    // Avoid leaving an orphaned UTF-16 low surrogate at the front of the tail.
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
    }
  }
  return text.slice(start);
}

/**
 * Bounded per-slot pending output buffer used while a terminal slot is hidden.
 * Replay/resync events replace the buffer with `{ reset: true, needsResync: false, text }`
 * (preserving `ptyd`'s mode header); streaming data that overflows the cap marks
 * `needsResync: true` so live slots pull an authoritative mode-preserving snapshot from `ptyd`
 * while still keeping the latest tail as a read-only fallback if the process exits while hidden.
 */
export class PendingOutputBuffer {
  private chunks: string[] = [];
  private totalLength = 0;
  private needsReset = false;
  private overflowed = false;

  constructor(private readonly maxBytes = PENDING_BUFFER_MAX_BYTES) {}

  get isEmpty(): boolean {
    return !this.needsReset && this.totalLength === 0;
  }

  get length(): number {
    return this.totalLength;
  }

  get hasReset(): boolean {
    return this.needsReset;
  }

  get needsResync(): boolean {
    return this.overflowed;
  }

  appendData(text: string): void {
    if (text.length === 0) return;
    this.chunks.push(text);
    this.totalLength += text.length;
    if (this.totalLength > this.maxBytes) {
      this.needsReset = true;
      this.overflowed = true;
      this.trimToTail();
    }
  }

  replaceWithReset(text: string): void {
    this.needsReset = true;
    this.overflowed = false;
    this.chunks = text.length > 0 ? [text] : [];
    this.totalLength = text.length;
  }

  flush(): FlushedPendingBuffer | null {
    if (this.isEmpty) return null;
    const text = this.chunks.length === 1 ? (this.chunks[0] ?? '') : this.chunks.join('');
    const result: FlushedPendingBuffer = {
      reset: this.needsReset,
      needsResync: this.overflowed,
      text,
    };
    this.clear();
    return result;
  }

  clear(): void {
    this.chunks = [];
    this.totalLength = 0;
    this.needsReset = false;
    this.overflowed = false;
  }

  private trimToTail(): void {
    while (this.chunks.length > 1) {
      const head = this.chunks[0];
      if (head === undefined) break;
      if (this.totalLength - head.length >= this.maxBytes) {
        this.chunks.shift();
        this.totalLength -= head.length;
      } else {
        break;
      }
    }
    if (this.totalLength > this.maxBytes && this.chunks.length > 0) {
      const head = this.chunks[0] ?? '';
      const overflow = this.totalLength - this.maxBytes;
      const tail = sliceTailSafe(head, overflow);
      this.totalLength -= head.length - tail.length;
      this.chunks[0] = tail;
    }
  }
}

/**
 * Coalesces rapid non-replay visible data chunks into a single flush per animation frame.
 * Call `flush()` synchronously before replay/resync or visibility switches to preserve order.
 */
export class VisibleWriteQueue {
  private chunks: string[] = [];
  private rafId: number | null = null;

  constructor(
    private readonly scheduler: FrameScheduler,
    private readonly onFlush: (text: string) => void,
  ) {}

  get hasPending(): boolean {
    return this.chunks.length > 0 || this.rafId !== null;
  }

  enqueue(text: string): void {
    if (text.length === 0) return;
    this.chunks.push(text);
    if (this.rafId === null) {
      this.rafId = this.scheduler.request(() => {
        this.rafId = null;
        this.drain();
      });
    }
  }

  flush(): void {
    if (this.rafId !== null) {
      this.scheduler.cancel(this.rafId);
      this.rafId = null;
    }
    this.drain();
  }

  clear(): void {
    if (this.rafId !== null) {
      this.scheduler.cancel(this.rafId);
      this.rafId = null;
    }
    this.chunks = [];
  }

  private drain(): void {
    if (this.chunks.length === 0) return;
    const text = this.chunks.length === 1 ? (this.chunks[0] ?? '') : this.chunks.join('');
    this.chunks = [];
    this.onFlush(text);
  }
}
