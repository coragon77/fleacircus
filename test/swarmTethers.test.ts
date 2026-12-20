import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type ActiveTetherDrone,
  type TetherFocusInput,
  resolveActiveTethers,
} from '../src/renderer/src/scene/swarmTethers.js';

const DRONES: readonly ActiveTetherDrone[] = [
  { id: 'd-a1', parentAgentId: 'coord-a' },
  { id: 'd-b1', parentAgentId: 'coord-b' },
  { id: 'd-a2', parentAgentId: 'coord-a' },
  { id: 'd-a3', parentAgentId: 'coord-a' },
  { id: 'd-b2', parentAgentId: 'coord-b' },
];

function makeInput(overrides: Partial<TetherFocusInput> = {}): TetherFocusInput {
  return {
    drones: DRONES,
    hoveredFloorDroneId: null,
    hoveredBarDroneId: null,
    hoveredFloorAgentId: null,
    hoveredBarAgentId: null,
    selectedDroneId: null,
    selectedAgentId: null,
    ...overrides,
  };
}

describe('resolveActiveTethers', () => {
  it('fans out all drones of the selected coordinator and excludes other coordinators', () => {
    const result = resolveActiveTethers(makeInput({ selectedAgentId: 'coord-a' }));
    assert.deepEqual(result, [
      { workerId: 'd-a1', parentAgentId: 'coord-a', emphasis: 'fanout' },
      { workerId: 'd-a2', parentAgentId: 'coord-a', emphasis: 'fanout' },
      { workerId: 'd-a3', parentAgentId: 'coord-a', emphasis: 'fanout' },
    ]);
  });

  it('gives hovered floor drone highest priority with siblings dimmed and primary last', () => {
    const result = resolveActiveTethers(
      makeInput({
        hoveredFloorDroneId: 'd-a2',
        hoveredBarDroneId: 'd-b1',
        hoveredFloorAgentId: 'coord-b',
        hoveredBarAgentId: 'coord-b',
        selectedDroneId: 'd-b2',
        selectedAgentId: 'coord-b',
      }),
    );
    assert.deepEqual(result, [
      { workerId: 'd-a1', parentAgentId: 'coord-a', emphasis: 'dim' },
      { workerId: 'd-a3', parentAgentId: 'coord-a', emphasis: 'dim' },
      { workerId: 'd-a2', parentAgentId: 'coord-a', emphasis: 'primary' },
    ]);
  });

  it('gives hovered bar drone priority over hovered coordinator and selected drone/coordinator', () => {
    const result = resolveActiveTethers(
      makeInput({
        hoveredBarDroneId: 'd-b1',
        hoveredFloorAgentId: 'coord-a',
        hoveredBarAgentId: 'coord-a',
        selectedDroneId: 'd-a1',
        selectedAgentId: 'coord-a',
      }),
    );
    assert.deepEqual(result, [
      { workerId: 'd-b2', parentAgentId: 'coord-b', emphasis: 'dim' },
      { workerId: 'd-b1', parentAgentId: 'coord-b', emphasis: 'primary' },
    ]);
  });

  it('fans out hovered floor coordinator over selected drone/coordinator', () => {
    const result = resolveActiveTethers(
      makeInput({
        hoveredFloorAgentId: 'coord-b',
        selectedDroneId: 'd-a1',
        selectedAgentId: 'coord-a',
      }),
    );
    assert.deepEqual(result, [
      { workerId: 'd-b1', parentAgentId: 'coord-b', emphasis: 'fanout' },
      { workerId: 'd-b2', parentAgentId: 'coord-b', emphasis: 'fanout' },
    ]);
  });

  it('fans out hovered bar coordinator over selected drone/coordinator', () => {
    const result = resolveActiveTethers(
      makeInput({
        hoveredBarAgentId: 'coord-b',
        selectedDroneId: 'd-a1',
        selectedAgentId: 'coord-a',
      }),
    );
    assert.deepEqual(result, [
      { workerId: 'd-b1', parentAgentId: 'coord-b', emphasis: 'fanout' },
      { workerId: 'd-b2', parentAgentId: 'coord-b', emphasis: 'fanout' },
    ]);
  });

  it('falls through when hovering an agent with zero active drones so selected swarm does not flicker', () => {
    const fromSelectedDrone = resolveActiveTethers(
      makeInput({
        hoveredFloorAgentId: 'solo-agent',
        hoveredBarAgentId: 'other-solo',
        selectedDroneId: 'd-a1',
        selectedAgentId: 'coord-b',
      }),
    );
    assert.deepEqual(fromSelectedDrone, [
      { workerId: 'd-a2', parentAgentId: 'coord-a', emphasis: 'dim' },
      { workerId: 'd-a3', parentAgentId: 'coord-a', emphasis: 'dim' },
      { workerId: 'd-a1', parentAgentId: 'coord-a', emphasis: 'primary' },
    ]);

    const fromSelectedCoord = resolveActiveTethers(
      makeInput({
        hoveredFloorAgentId: 'solo-agent',
        selectedAgentId: 'coord-b',
      }),
    );
    assert.deepEqual(fromSelectedCoord, [
      { workerId: 'd-b1', parentAgentId: 'coord-b', emphasis: 'fanout' },
      { workerId: 'd-b2', parentAgentId: 'coord-b', emphasis: 'fanout' },
    ]);
  });

  it('highlights selected drone over selected coordinator with siblings dimmed and primary last', () => {
    const result = resolveActiveTethers(
      makeInput({
        selectedDroneId: 'd-a1',
        selectedAgentId: 'coord-b',
      }),
    );
    assert.deepEqual(result, [
      { workerId: 'd-a2', parentAgentId: 'coord-a', emphasis: 'dim' },
      { workerId: 'd-a3', parentAgentId: 'coord-a', emphasis: 'dim' },
      { workerId: 'd-a1', parentAgentId: 'coord-a', emphasis: 'primary' },
    ]);
  });

  it('ignores stale or exiting drone IDs and falls through to the next rule', () => {
    const floorFallsToBar = resolveActiveTethers(
      makeInput({
        hoveredFloorDroneId: 'gone-1',
        hoveredBarDroneId: 'd-b2',
        selectedAgentId: 'coord-a',
      }),
    );
    assert.deepEqual(floorFallsToBar, [
      { workerId: 'd-b1', parentAgentId: 'coord-b', emphasis: 'dim' },
      { workerId: 'd-b2', parentAgentId: 'coord-b', emphasis: 'primary' },
    ]);

    const hoveredFallsToSelectedCoord = resolveActiveTethers(
      makeInput({
        hoveredFloorDroneId: 'gone-1',
        hoveredBarDroneId: 'gone-2',
        selectedDroneId: 'gone-3',
        selectedAgentId: 'coord-a',
      }),
    );
    assert.deepEqual(hoveredFallsToSelectedCoord, [
      { workerId: 'd-a1', parentAgentId: 'coord-a', emphasis: 'fanout' },
      { workerId: 'd-a2', parentAgentId: 'coord-a', emphasis: 'fanout' },
      { workerId: 'd-a3', parentAgentId: 'coord-a', emphasis: 'fanout' },
    ]);
  });

  it('returns empty array for empty drones or no matching focus', () => {
    assert.deepEqual(
      resolveActiveTethers(
        makeInput({
          drones: [],
          hoveredFloorDroneId: 'd-a1',
          selectedAgentId: 'coord-a',
        }),
      ),
      [],
    );
    assert.deepEqual(resolveActiveTethers(makeInput()), []);
    assert.deepEqual(
      resolveActiveTethers(
        makeInput({
          hoveredFloorAgentId: 'solo',
          selectedAgentId: 'solo',
        }),
      ),
      [],
    );
  });
});
