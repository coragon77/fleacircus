import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type FrameScheduler,
  MAX_WEBGL_CONTEXTS,
  PENDING_BUFFER_MAX_BYTES,
  PendingOutputBuffer,
  VisibleWriteQueue,
  WebglLruTracker,
} from '../src/renderer/src/components/terminalPoolState.js';

function createManualScheduler(): {
  scheduler: FrameScheduler;
  pendingCount: () => number;
  cancelledCount: () => number;
  runNext: () => void;
} {
  let nextId = 1;
  let cancelled = 0;
  const tasks = new Map<number, () => void>();
  return {
    scheduler: {
      request(cb) {
        const id = nextId++;
        tasks.set(id, cb);
        return id;
      },
      cancel(handle) {
        if (tasks.delete(handle)) cancelled += 1;
      },
    },
    pendingCount: () => tasks.size,
    cancelledCount: () => cancelled,
    runNext: () => {
      const first = tasks.entries().next();
      if (first.done) throw new Error('No scheduled frame callback');
      const [id, cb] = first.value;
      tasks.delete(id);
      cb();
    },
  };
}

describe('WebglLruTracker', () => {
  it('keeps up to MAX_WEBGL_CONTEXTS (6) warm slots without eviction and evicts oldest hidden above the cap', () => {
    assert.equal(MAX_WEBGL_CONTEXTS, 6);
    const lru = new WebglLruTracker();

    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
      assert.deepEqual(lru.attach(id, id), []);
    }
    assert.equal(lru.size, 6);
    assert.deepEqual(lru.order(), ['a', 'b', 'c', 'd', 'e', 'f']);

    // Touching 'a' promotes it to MRU so 'b' becomes the LRU eviction candidate
    lru.touch('a');
    assert.deepEqual(lru.order(), ['b', 'c', 'd', 'e', 'f', 'a']);

    // Attaching 'g' evicts 'b' (oldest hidden)
    assert.deepEqual(lru.evictionsForAttach('g', 'a'), ['b']);
    assert.deepEqual(lru.attach('g', 'a'), ['b']);
    assert.equal(lru.has('b'), false);
    assert.deepEqual(lru.order(), ['c', 'd', 'e', 'f', 'a', 'g']);
  });

  it('never evicts the protected visible slot even if it is the oldest entry', () => {
    const lru = new WebglLruTracker(3);
    assert.deepEqual(lru.attach('visible', 'visible'), []);
    assert.deepEqual(lru.attach('hidden-1', 'hidden-1'), []);
    assert.deepEqual(lru.attach('hidden-2', 'hidden-2'), []);
    assert.deepEqual(lru.order(), ['visible', 'hidden-1', 'hidden-2']);

    // 'visible' is oldest, but protected -> must evict 'hidden-1' instead
    assert.deepEqual(lru.evictionsForAttach('incoming', 'visible'), ['hidden-1']);
    assert.deepEqual(lru.attach('incoming', 'visible'), ['hidden-1']);
    assert.deepEqual(lru.order(), ['visible', 'hidden-2', 'incoming']);
  });

  it('re-attaching an already tracked slot promotes it without evicting anything', () => {
    const lru = new WebglLruTracker(3);
    lru.attach('a');
    lru.attach('b');
    lru.attach('c');

    assert.deepEqual(lru.evictionsForAttach('a', 'c'), []);
    assert.deepEqual(lru.attach('a', 'c'), []);
    assert.deepEqual(lru.order(), ['b', 'c', 'a']);
  });

  it('supports removing slots on detach, dispose, or context loss', () => {
    const lru = new WebglLruTracker(3);
    lru.attach('a');
    lru.attach('b');
    lru.attach('c');

    assert.equal(lru.remove('a'), true);
    assert.equal(lru.remove('missing'), false);
    assert.equal(lru.size, 2);
    // With a free slot, attaching 'd' causes zero evictions
    assert.deepEqual(lru.attach('d', 'd'), []);
    assert.deepEqual(lru.order(), ['b', 'c', 'd']);
  });
});

describe('PendingOutputBuffer', () => {
  it('returns null on flush when empty and preserves ordered streaming data without reset or resync', () => {
    const buf = new PendingOutputBuffer();
    assert.equal(PENDING_BUFFER_MAX_BYTES, 256 * 1024);
    assert.equal(buf.flush(), null);

    buf.appendData('');
    assert.equal(buf.isEmpty, true);
    assert.equal(buf.flush(), null);

    buf.appendData('hello ');
    buf.appendData('world');
    assert.equal(buf.hasReset, false);
    assert.equal(buf.needsResync, false);
    assert.equal(buf.length, 11);
    assert.deepEqual(buf.flush(), { reset: false, needsResync: false, text: 'hello world' });
    assert.equal(buf.isEmpty, true);
    assert.equal(buf.flush(), null);
  });

  it('preserves authoritative ptyd replay mode headers (>64 KB) plus live tail without triggering resync', () => {
    const buf = new PendingOutputBuffer();
    const modeHeader = '\x1b[?1049h\x1b[>5u\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?2004h';
    const replayPayload = `${modeHeader}${'R'.repeat(65_536)}`;
    buf.appendData('stale-before-replay');
    buf.replaceWithReset(replayPayload);
    buf.appendData('+tail');

    assert.equal(buf.hasReset, true);
    assert.equal(buf.needsResync, false);
    const flushed = buf.flush();
    assert.ok(flushed !== null);
    assert.equal(flushed.reset, true);
    assert.equal(flushed.needsResync, false);
    assert.ok(flushed.text.startsWith(modeHeader));
    assert.ok(flushed.text.endsWith('+tail'));
  });

  it('flushes empty replay/resync so term.reset and redraw still run when revealed', () => {
    const buf = new PendingOutputBuffer();
    buf.appendData('old');
    buf.replaceWithReset('');

    assert.equal(buf.isEmpty, false);
    assert.deepEqual(buf.flush(), { reset: true, needsResync: false, text: '' });
    assert.equal(buf.flush(), null);
  });

  it('caps streaming overflow to the latest tail and flags needsResync so live slots resync modes from ptyd', () => {
    const buf = new PendingOutputBuffer();
    buf.appendData('A'.repeat(160_000));
    buf.appendData('B'.repeat(120_000));

    assert.equal(buf.hasReset, true);
    assert.equal(buf.needsResync, true);
    assert.equal(buf.length, PENDING_BUFFER_MAX_BYTES);

    const flushed = buf.flush();
    assert.ok(flushed !== null);
    assert.equal(flushed.reset, true);
    assert.equal(flushed.needsResync, true);
    assert.equal(flushed.text.length, PENDING_BUFFER_MAX_BYTES);
    assert.equal(
      flushed.text,
      `${'A'.repeat(PENDING_BUFFER_MAX_BYTES - 120_000)}${'B'.repeat(120_000)}`,
    );
    assert.equal(buf.needsResync, false);
  });

  it('clears needsResync when a fresh authoritative replay replaces an overflowed buffer', () => {
    const buf = new PendingOutputBuffer(10);
    buf.appendData('123456789012345');
    assert.equal(buf.needsResync, true);

    buf.replaceWithReset('\x1b[?1049hfresh');
    assert.equal(buf.hasReset, true);
    assert.equal(buf.needsResync, false);
    assert.deepEqual(buf.flush(), { reset: true, needsResync: false, text: '\x1b[?1049hfresh' });
  });

  it('drops whole leading chunks on multi-chunk overflow and preserves latest exact tail', () => {
    const buf = new PendingOutputBuffer(10);
    buf.appendData('11111');
    buf.appendData('222222');
    assert.deepEqual(buf.flush(), { reset: true, needsResync: true, text: '1111222222' });

    buf.appendData('aaaaa');
    buf.appendData('bbbb');
    buf.appendData('ccccccc');
    assert.deepEqual(buf.flush(), { reset: true, needsResync: true, text: 'bbbccccccc' });
  });

  it('does not leave an orphaned UTF-16 low surrogate when truncating a single chunk', () => {
    const buf = new PendingOutputBuffer(10);
    buf.appendData(`😀${'x'.repeat(9)}`);
    const flushed = buf.flush();
    assert.deepEqual(flushed, { reset: true, needsResync: true, text: 'xxxxxxxxx' });
  });

  it('clear() discards pending data, reset, and resync state', () => {
    const buf = new PendingOutputBuffer(10);
    buf.appendData('overflow-buffer-data');
    assert.equal(buf.needsResync, true);
    buf.clear();
    assert.equal(buf.isEmpty, true);
    assert.equal(buf.hasReset, false);
    assert.equal(buf.needsResync, false);
    assert.equal(buf.flush(), null);
  });
});

describe('VisibleWriteQueue', () => {
  it('coalesces rapid non-replay chunks into a single write per animation frame', () => {
    const { scheduler, pendingCount, runNext } = createManualScheduler();
    const writes: string[] = [];
    const queue = new VisibleWriteQueue(scheduler, (text) => writes.push(text));

    queue.enqueue('');
    assert.equal(pendingCount(), 0);

    queue.enqueue('chunk-1|');
    queue.enqueue('chunk-2|');
    queue.enqueue('chunk-3');
    assert.equal(pendingCount(), 1);
    assert.deepEqual(writes, []);

    runNext();
    assert.equal(pendingCount(), 0);
    assert.deepEqual(writes, ['chunk-1|chunk-2|chunk-3']);
  });

  it('flushes synchronously before replay/resync or visibility switch to preserve order', () => {
    const { scheduler, pendingCount, cancelledCount } = createManualScheduler();
    const events: string[] = [];
    const queue = new VisibleWriteQueue(scheduler, (text) => events.push(`write:${text}`));

    queue.enqueue('a');
    queue.enqueue('b');
    assert.equal(pendingCount(), 1);

    queue.flush();
    events.push('reset:replay');

    assert.equal(pendingCount(), 0);
    assert.equal(cancelledCount(), 1);
    assert.deepEqual(events, ['write:ab', 'reset:replay']);
  });

  it('clear() cancels pending frame and drops queued chunks on detach or dispose', () => {
    const { scheduler, pendingCount, cancelledCount } = createManualScheduler();
    const writes: string[] = [];
    const queue = new VisibleWriteQueue(scheduler, (text) => writes.push(text));

    queue.enqueue('stale');
    queue.clear();

    assert.equal(pendingCount(), 0);
    assert.equal(cancelledCount(), 1);
    assert.deepEqual(writes, []);
  });
});
