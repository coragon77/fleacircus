import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type CachedSize,
  type StyleTarget,
  applyBoxStyle,
  computeNightLightsKey,
  computeSeatOccupancyKey,
  computeSizeKey,
  computeTetherLayerKey,
  createAppliedBoxStyle,
  getCachedSize,
  measureCachedSize,
} from '../src/renderer/src/scene/floorRenderCache.js';

function makeSizeTarget(textContent: string | null, className: string, w: number, h: number) {
  let reads = 0;
  return {
    el: {
      textContent,
      className,
      get offsetWidth() {
        reads += 1;
        return w;
      },
      get offsetHeight() {
        reads += 1;
        return h;
      },
    },
    getReads: () => reads,
  };
}

function makeStyleTarget(initial: { display?: string; left?: string; top?: string } = {}) {
  const writes: string[] = [];
  const props = new Map<string, string>();
  let display = initial.display ?? '';
  let left = initial.left ?? '';
  let top = initial.top ?? '';
  const style: StyleTarget = {
    get display() {
      return display;
    },
    set display(v: string) {
      writes.push(`display=${v}`);
      display = v;
    },
    get left() {
      return left;
    },
    set left(v: string) {
      writes.push(`left=${v}`);
      left = v;
    },
    get top() {
      return top;
    },
    set top(v: string) {
      writes.push(`top=${v}`);
      top = v;
    },
    setProperty(name: string, value: string) {
      writes.push(`set:${name}=${value}`);
      props.set(name, value);
    },
    removeProperty(name: string) {
      writes.push(`rm:${name}`);
      props.delete(name);
    },
  };
  return { style, writes, props };
}

describe('floorRenderCache', () => {
  it('caches DOM size reads by textContent + className and re-measures on change', () => {
    const cache = new Map<string, CachedSize>();
    const first = makeSizeTarget('Reading file', 'activity-bubble', 120, 26);

    assert.equal(getCachedSize(cache, 'a1', first.el), null);
    assert.deepEqual(measureCachedSize(cache, 'a1', first.el, 96, 24), { w: 120, h: 26 });
    assert.equal(first.getReads(), 2);

    assert.deepEqual(getCachedSize(cache, 'a1', first.el), { w: 120, h: 26 });
    assert.deepEqual(measureCachedSize(cache, 'a1', first.el, 96, 24), { w: 120, h: 26 });
    assert.equal(first.getReads(), 2);

    const changedText = makeSizeTarget('Running tests', 'activity-bubble', 142, 26);
    assert.equal(getCachedSize(cache, 'a1', changedText.el), null);
    assert.deepEqual(measureCachedSize(cache, 'a1', changedText.el, 96, 24), { w: 142, h: 26 });
    assert.equal(changedText.getReads(), 2);

    const changedClass = makeSizeTarget('Running tests', 'activity-bubble is-swarm', 150, 28);
    assert.equal(computeSizeKey(changedClass.el), 'Running tests|activity-bubble is-swarm');
    assert.deepEqual(measureCachedSize(cache, 'a1', changedClass.el, 96, 24), { w: 150, h: 28 });
    assert.equal(changedClass.getReads(), 2);
  });

  it('does not poison size cache when element measures zero', () => {
    const cache = new Map<string, CachedSize>();
    const hidden = makeSizeTarget('Thinking', 'activity-bubble', 0, 0);

    assert.deepEqual(measureCachedSize(cache, 'a1', hidden.el, 96, 24), { w: 96, h: 24 });
    assert.equal(cache.has('a1'), false);

    const visible = makeSizeTarget('Thinking', 'activity-bubble', 88, 22);
    assert.deepEqual(measureCachedSize(cache, 'a1', visible.el, 96, 24), { w: 88, h: 22 });
    assert.deepEqual(cache.get('a1'), { key: 'Thinking|activity-bubble', w: 88, h: 22 });
  });

  it('skips unchanged style writes and clears --tail-offset only when previously set', () => {
    const { style, writes, props } = makeStyleTarget({ display: '', left: '100px', top: '40px' });
    const prev = createAppliedBoxStyle();

    const changed1 = applyBoxStyle(style, prev, {
      display: '',
      left: '100px',
      top: '40px',
      tailOffset: '',
    });
    assert.equal(changed1, false);
    assert.deepEqual(writes, []);

    const changed2 = applyBoxStyle(style, prev, {
      left: '108px',
      top: '40px',
      tailOffset: '-12px',
    });
    assert.equal(changed2, true);
    assert.deepEqual(writes, ['left=108px', 'set:--tail-offset=-12px']);
    assert.equal(props.get('--tail-offset'), '-12px');

    const changed3 = applyBoxStyle(style, prev, {
      left: '108px',
      top: '40px',
      tailOffset: '-12px',
    });
    assert.equal(changed3, false);
    assert.deepEqual(writes, ['left=108px', 'set:--tail-offset=-12px']);

    const changed4 = applyBoxStyle(style, prev, { tailOffset: '' });
    assert.equal(changed4, true);
    assert.deepEqual(writes, ['left=108px', 'set:--tail-offset=-12px', 'rm:--tail-offset']);
    assert.equal(props.has('--tail-offset'), false);

    // If React re-writes inline left behind our cache, next tick detects and restores it.
    style.left = '90px';
    writes.length = 0;
    const changed5 = applyBoxStyle(style, prev, { left: '108px' });
    assert.equal(changed5, true);
    assert.deepEqual(writes, ['left=108px']);
  });

  it('computes stable nightLights keys for day, empty night, and active desks', () => {
    assert.equal(computeNightLightsKey(false, [{ x: 10, y: 20, kind: 'work' }]), '');
    assert.equal(computeNightLightsKey(true, []), '');

    const k1 = computeNightLightsKey(true, [
      { x: 10, y: 20, kind: 'work' },
      { x: 40, y: 60, kind: 'bg' },
    ]);
    const k2 = computeNightLightsKey(true, [
      { x: 10, y: 20, kind: 'work' },
      { x: 40, y: 60, kind: 'bg' },
    ]);
    const k3 = computeNightLightsKey(true, [
      { x: 10, y: 20, kind: 'bg' },
      { x: 40, y: 60, kind: 'bg' },
    ]);
    assert.equal(k1, '10,20,work;40,60,bg');
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
  });

  it('computes stable tetherLayer keys covering empty, coordinates, emphasis, and anchors', () => {
    assert.equal(computeTetherLayerKey([], []), '');

    const base = computeTetherLayerKey(
      [{ sx: 10, sy: 20, ex: 50, ey: 60, emphasis: 'primary' }],
      [{ x: 10, y: 20, hasPrimary: true }],
    );
    assert.equal(base, '10,20,50,60,primary|10,20,1');

    assert.notEqual(
      base,
      computeTetherLayerKey(
        [{ sx: 10, sy: 20, ex: 50, ey: 60, emphasis: 'fanout' }],
        [{ x: 10, y: 20, hasPrimary: false }],
      ),
    );
    assert.notEqual(
      base,
      computeTetherLayerKey(
        [{ sx: 11, sy: 20, ex: 50, ey: 60, emphasis: 'primary' }],
        [{ x: 11, y: 20, hasPrimary: true }],
      ),
    );
  });

  it('computes seat occupancy keys independent of state/order and ignoring exited/shadowed seats', () => {
    const k1 = computeSeatOccupancyKey(
      [
        { id: 'b', seat: 4, state: 'working' },
        { id: 'a', seat: 1, state: 'idle' },
        { id: 'gone', seat: 2, state: 'exited' },
      ],
      new Map([
        ['w1', 2],
        ['w2', 4],
      ]),
    );
    const k2 = computeSeatOccupancyKey(
      [
        { id: 'a', seat: 1, state: 'waiting' },
        { id: 'b', seat: 4, state: 'idle' },
      ],
      new Map([
        ['w1', 2],
        ['w2', 4],
      ]),
    );
    assert.equal(k1, '1:a:a|2:s:w1|4:a:b');
    assert.equal(k1, k2);

    const k3 = computeSeatOccupancyKey(
      [
        { id: 'a', seat: 1, state: 'waiting' },
        { id: 'b', seat: 5, state: 'idle' },
      ],
      new Map([['w1', 2]]),
    );
    assert.notEqual(k1, k3);
    assert.equal(k3, '1:a:a|2:s:w1|5:a:b');
  });
});
