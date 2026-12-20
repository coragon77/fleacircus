import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LS_HARNESS_SETTINGS,
  type StorageLike,
  loadHarnessSettings,
  resolveSwarmDeskLabel,
  saveHarnessSettings,
} from '../src/renderer/src/state/settings.js';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe('harness settings persistence', () => {
  it('defaults fullSwarmViz to false when storage is missing, empty, or malformed', () => {
    assert.deepEqual(loadHarnessSettings(null), { fullSwarmViz: false });
    assert.deepEqual(loadHarnessSettings(createMemoryStorage()), { fullSwarmViz: false });
    assert.deepEqual(loadHarnessSettings(createMemoryStorage({ [LS_HARNESS_SETTINGS]: '{bad' })), {
      fullSwarmViz: false,
    });
    assert.deepEqual(loadHarnessSettings(createMemoryStorage({ [LS_HARNESS_SETTINGS]: '[]' })), {
      fullSwarmViz: false,
    });
    assert.deepEqual(loadHarnessSettings(createMemoryStorage({ [LS_HARNESS_SETTINGS]: '{}' })), {
      fullSwarmViz: false,
    });
    assert.deepEqual(
      loadHarnessSettings(createMemoryStorage({ [LS_HARNESS_SETTINGS]: '{"fullSwarmViz":"yes"}' })),
      { fullSwarmViz: false },
    );
  });

  it('round-trips true and false through storage', () => {
    const storage = createMemoryStorage();
    saveHarnessSettings({ fullSwarmViz: true }, storage);
    assert.deepEqual(loadHarnessSettings(storage), { fullSwarmViz: true });

    saveHarnessSettings({ fullSwarmViz: false }, storage);
    assert.deepEqual(loadHarnessSettings(storage), { fullSwarmViz: false });
  });

  it('never throws when storage getItem or setItem throws', () => {
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      },
    };
    assert.deepEqual(loadHarnessSettings(throwing), { fullSwarmViz: false });
    assert.doesNotThrow(() => saveHarnessSettings({ fullSwarmViz: true }, throwing));
  });
});

describe('resolveSwarmDeskLabel', () => {
  const desks = [
    { seat: 0, label: 'West Hall · Desk 1' },
    { seat: 4, label: 'West Hall · Desk 5' },
  ];

  it('returns Floor hidden when fullSwarmViz is false', () => {
    assert.equal(resolveSwarmDeskLabel(false, 4, desks), 'Floor hidden');
    assert.equal(resolveSwarmDeskLabel(false, undefined, desks), 'Floor hidden');
  });

  it('returns desk label, seat fallback, or Unseated overflow when fullSwarmViz is true', () => {
    assert.equal(resolveSwarmDeskLabel(true, 4, desks), 'West Hall · Desk 5');
    assert.equal(resolveSwarmDeskLabel(true, 9, desks), 'Seat 9');
    assert.equal(resolveSwarmDeskLabel(true, undefined, desks), 'Unseated overflow');
  });
});
