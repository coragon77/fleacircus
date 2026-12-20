import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { allocateSwarmSeats } from '../src/renderer/src/scene/swarmSeats.js';
import { DEFAULT_SEAT_ORDER, DESK_CAPACITY } from '../src/shared/types.js';
import type { AgentRecord, SwarmWorkerRecord } from '../src/shared/types.js';

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'coord',
    name: 'Coord',
    engine: 'agy',
    cwd: '/tmp',
    seat: 8,
    state: 'working',
    atPrompt: false,
    detached: false,
    pid: 1000,
    createdAt: 1,
    updatedAt: 1,
    stateChangedAt: 1,
    waitingOn: [],
    ...overrides,
  };
}

function makeWorker(overrides: Partial<SwarmWorkerRecord> = {}): SwarmWorkerRecord {
  return {
    id: 'w-1',
    kind: 'swarm',
    engine: 'agy',
    parentAgentId: 'coord',
    name: 'Atlas',
    role: 'implementer',
    model: 'gemini-3-flash',
    conversationId: 'conv-12345678',
    workspaceMode: 'inherit',
    phase: 'running',
    wakeMode: 'auto',
    state: 'working',
    activity: 'editing',
    droneIndex: 0,
    boardSeq: 1,
    hasBoard: true,
    updatedAt: 1,
    ...overrides,
  };
}

describe('allocateSwarmSeats', () => {
  it('reserves seats for non-exited real agents and ignores exited agents', () => {
    const agents = [
      makeAgent({ id: 'live-1', seat: 8, state: 'working' }),
      makeAgent({ id: 'live-2', seat: 11, state: 'idle' }),
      makeAgent({ id: 'gone', seat: 7, state: 'exited' }),
    ];
    const workers = [
      makeWorker({ id: 'w-a', name: 'Alpha' }),
      makeWorker({ id: 'w-b', name: 'Beta' }),
    ];

    const alloc = allocateSwarmSeats(agents, workers);
    // DEFAULT_SEAT_ORDER starts [8, 11, 7, 10, ...] -> 8 and 11 are occupied, 7 is free (gone exited)
    assert.equal(alloc.seatByWorkerId.get('w-a'), 7);
    assert.equal(alloc.seatByWorkerId.get('w-b'), 10);
    assert.equal(alloc.overflowWorkerIds.size, 0);
    assert.deepEqual(alloc.overflowByParent, {});
  });

  it('keeps sticky previous seats across updates when still free and valid', () => {
    const agents = [makeAgent({ id: 'coord', seat: 8 })];
    const workers = [
      makeWorker({ id: 'w-new', name: 'Aardvark', state: 'working' }),
      makeWorker({ id: 'w-old', name: 'Zebra', state: 'waiting' }),
    ];
    const previousSeats = new Map<string, number>([
      ['w-old', 11],
      ['w-bad', -1],
    ]);

    const alloc = allocateSwarmSeats(agents, workers, previousSeats);
    // w-old keeps seat 11 even though w-new is working and sorts before w-old
    assert.equal(alloc.seatByWorkerId.get('w-old'), 11);
    // w-new gets the first free seat after real agent seat 8 and sticky seat 11 -> seat 7
    assert.equal(alloc.seatByWorkerId.get('w-new'), 7);
    assert.equal(alloc.overflowWorkerIds.size, 0);
  });

  it('evicts a worker when a real agent claims its previous desk', () => {
    const agents = [
      makeAgent({ id: 'coord', seat: 8 }),
      makeAgent({ id: 'new-real', seat: 11, state: 'spawning' }),
    ];
    const workers = [
      makeWorker({ id: 'w-evicted', name: 'Evicted' }),
      makeWorker({ id: 'w-stay', name: 'Steady' }),
    ];
    const previousSeats = new Map<string, number>([
      ['w-evicted', 11],
      ['w-stay', 7],
    ]);

    const alloc = allocateSwarmSeats(agents, workers, previousSeats);
    assert.equal(alloc.seatByWorkerId.get('w-stay'), 7);
    assert.equal(alloc.seatByWorkerId.get('w-evicted'), 10);
    assert.equal(alloc.overflowWorkerIds.size, 0);
  });

  it('handles >18 overflow by prioritizing working ahead of waiting and counting overflowByParent', () => {
    const agents = [
      makeAgent({ id: 'p1', seat: DEFAULT_SEAT_ORDER[0] ?? 8 }),
      makeAgent({ id: 'p2', seat: DEFAULT_SEAT_ORDER[1] ?? 11 }),
    ];
    // 16 desks left for swarm workers. Create 16 working + 3 waiting = 19 workers.
    const workers: SwarmWorkerRecord[] = [];
    for (let i = 0; i < 16; i++) {
      workers.push(
        makeWorker({
          id: `work-${i}`,
          parentAgentId: i < 10 ? 'p1' : 'p2',
          name: `W-${String(i).padStart(2, '0')}`,
          state: 'working',
        }),
      );
    }
    workers.push(
      makeWorker({ id: 'wait-p1-a', parentAgentId: 'p1', name: 'WaitA', state: 'waiting' }),
      makeWorker({ id: 'wait-p1-b', parentAgentId: 'p1', name: 'WaitB', state: 'waiting' }),
      makeWorker({ id: 'wait-p2-a', parentAgentId: 'p2', name: 'WaitC', state: 'waiting' }),
    );

    // Give a waiting worker a previous seat to verify new working workers still take priority
    const previousSeats = new Map<string, number>([['wait-p1-a', 5]]);

    const alloc = allocateSwarmSeats(agents, workers, previousSeats);
    assert.equal(alloc.seatByWorkerId.size, DESK_CAPACITY - 2);
    assert.equal(alloc.overflowWorkerIds.size, 3);

    // All 16 working workers are seated; all 3 waiting workers overflow
    for (let i = 0; i < 16; i++) {
      assert.ok(alloc.seatByWorkerId.has(`work-${i}`), `expected work-${i} seated`);
    }
    assert.ok(alloc.overflowWorkerIds.has('wait-p1-a'));
    assert.ok(alloc.overflowWorkerIds.has('wait-p1-b'));
    assert.ok(alloc.overflowWorkerIds.has('wait-p2-a'));
    assert.deepEqual(alloc.overflowByParent, { p1: 2, p2: 1 });
  });

  it('ignores out-of-range and colliding previousSeats entries', () => {
    const workers = [
      makeWorker({ id: 'w-1', name: 'Alpha', state: 'working' }),
      makeWorker({ id: 'w-2', name: 'Beta', state: 'working' }),
      makeWorker({ id: 'w-3', name: 'Gamma', state: 'working' }),
    ];
    const previousSeats = new Map<string, number>([
      ['w-1', 3],
      ['w-2', 3],
      ['w-3', DESK_CAPACITY],
    ]);

    const alloc = allocateSwarmSeats([], workers, previousSeats);
    assert.equal(alloc.seatByWorkerId.get('w-1'), 3);
    assert.equal(alloc.seatByWorkerId.get('w-2'), DEFAULT_SEAT_ORDER[0]);
    assert.equal(alloc.seatByWorkerId.get('w-3'), DEFAULT_SEAT_ORDER[1]);
    assert.equal(new Set(alloc.seatByWorkerId.values()).size, 3);
  });

  it('seats subagent drones alongside swarm workers while preserving real-agent desk priority', () => {
    const agents = [makeAgent({ id: 'parent', seat: 8 }), makeAgent({ id: 'real', seat: 11 })];
    const workers = [
      makeWorker({ id: 'sw-1', kind: 'swarm', parentAgentId: 'parent', name: 'Atlas' }),
      makeWorker({
        id: 'sub-1',
        kind: 'subagent',
        parentAgentId: 'parent',
        name: 'Scout',
        hasBoard: false,
        workspaceMode: null,
        wakeMode: '',
      }),
    ];

    const alloc = allocateSwarmSeats(agents, workers);
    assert.equal(alloc.seatByWorkerId.get('sw-1'), 7);
    assert.equal(alloc.seatByWorkerId.get('sub-1'), 10);
    assert.equal(alloc.overflowWorkerIds.size, 0);
  });
});
