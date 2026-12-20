import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pickTargetDisplay } from '../src/electron/display.js';

describe('DP-5 display targeting', () => {
  it('prefers non-primary 2560x1440 monitor (DP-5) over primary 3440x1440 (DP-4)', () => {
    const picked = pickTargetDisplay([
      {
        id: 1,
        primary: true,
        bounds: { x: 0, y: 0, width: 3440, height: 1440 },
        workArea: { x: 0, y: 27, width: 3440, height: 1413 },
      },
      {
        id: 2,
        primary: false,
        bounds: { x: 3440, y: 0, width: 2560, height: 1440 },
        workArea: { x: 3440, y: 27, width: 2560, height: 1413 },
      },
    ]);
    assert.equal(picked?.id, 2);
    assert.equal(picked?.workArea.x, 3440);
  });

  it('falls back cleanly to primary on single-monitor setups', () => {
    const picked = pickTargetDisplay([
      {
        id: 1,
        primary: true,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 27, width: 1920, height: 1053 },
      },
    ]);
    assert.equal(picked?.id, 1);
    assert.equal(pickTargetDisplay([]), null);
  });
});
