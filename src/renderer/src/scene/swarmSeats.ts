import { DEFAULT_SEAT_ORDER, DESK_CAPACITY } from '../../../shared/types.js';
import type { AgentRecord, SwarmWorkerRecord } from '../../../shared/types.js';

export interface SwarmSeatAllocation {
  seatByWorkerId: Map<string, number>;
  overflowWorkerIds: Set<string>;
  overflowByParent: Record<string, number>;
}

function isValidSeat(seat: number | undefined): seat is number {
  return seat !== undefined && Number.isInteger(seat) && seat >= 0 && seat < DESK_CAPACITY;
}

function compareWorkersForSeating(a: SwarmWorkerRecord, b: SwarmWorkerRecord): number {
  const stateRankA = a.state === 'working' ? 0 : 1;
  const stateRankB = b.state === 'working' ? 0 : 1;
  if (stateRankA !== stateRankB) return stateRankA - stateRankB;
  const byParent = a.parentAgentId.localeCompare(b.parentAgentId);
  if (byParent !== 0) return byParent;
  const byName = a.name.localeCompare(b.name);
  if (byName !== 0) return byName;
  return a.id.localeCompare(b.id);
}

/**
 * Allocate floor desks to active swarm workers around live PTY agents.
 *
 * - Real non-exited agents always own their desks.
 * - Swarm workers are prioritized `working` ahead of `waiting`, then by parent and name.
 * - Among the workers that fit within remaining desk capacity, sticky previous seats
 *   are preserved whenever valid and free; any remaining seated workers claim the first
 *   free desk in `DEFAULT_SEAT_ORDER`.
 * - Workers beyond capacity go into `overflowWorkerIds` and `overflowByParent`.
 */
export function allocateSwarmSeats(
  agents: readonly AgentRecord[],
  swarmWorkers: readonly SwarmWorkerRecord[],
  previousSeats?: ReadonlyMap<string, number>,
): SwarmSeatAllocation {
  const seatByWorkerId = new Map<string, number>();
  const overflowWorkerIds = new Set<string>();
  const overflowByParent: Record<string, number> = {};

  const occupiedByReal = new Set<number>();
  for (const agent of agents) {
    if (agent.state === 'exited') continue;
    if (isValidSeat(agent.seat)) {
      occupiedByReal.add(agent.seat);
    }
  }

  const claimed = new Set<number>(occupiedByReal);
  const availableCapacity = Math.max(0, DESK_CAPACITY - occupiedByReal.size);
  const sorted = [...swarmWorkers].sort(compareWorkersForSeating);

  const seatedWorkers = sorted.slice(0, availableCapacity);
  const overflowWorkers = sorted.slice(availableCapacity);

  for (const worker of overflowWorkers) {
    overflowWorkerIds.add(worker.id);
    overflowByParent[worker.parentAgentId] = (overflowByParent[worker.parentAgentId] ?? 0) + 1;
  }

  const unseated: SwarmWorkerRecord[] = [];
  for (const worker of seatedWorkers) {
    const prevSeat = previousSeats?.get(worker.id);
    if (isValidSeat(prevSeat) && !claimed.has(prevSeat)) {
      seatByWorkerId.set(worker.id, prevSeat);
      claimed.add(prevSeat);
    } else {
      unseated.push(worker);
    }
  }

  for (const worker of unseated) {
    const freeSeat = DEFAULT_SEAT_ORDER.find((seat) => isValidSeat(seat) && !claimed.has(seat));
    if (freeSeat !== undefined) {
      seatByWorkerId.set(worker.id, freeSeat);
      claimed.add(freeSeat);
    } else {
      overflowWorkerIds.add(worker.id);
      overflowByParent[worker.parentAgentId] = (overflowByParent[worker.parentAgentId] ?? 0) + 1;
    }
  }

  return { seatByWorkerId, overflowWorkerIds, overflowByParent };
}
