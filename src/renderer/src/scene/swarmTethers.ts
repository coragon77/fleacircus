export type TetherEmphasis = 'primary' | 'fanout' | 'dim';

export interface ActiveTetherDrone {
  id: string;
  parentAgentId: string;
}

export interface TetherFocusInput {
  drones: readonly ActiveTetherDrone[];
  hoveredFloorDroneId: string | null;
  hoveredBarDroneId: string | null;
  hoveredFloorAgentId: string | null;
  hoveredBarAgentId: string | null;
  selectedDroneId: string | null;
  selectedAgentId: string | null;
}

export interface ActiveTether {
  workerId: string;
  parentAgentId: string;
  emphasis: TetherEmphasis;
}

function buildDroneHighlight(
  drones: readonly ActiveTetherDrone[],
  primary: ActiveTetherDrone,
): ActiveTether[] {
  const result: ActiveTether[] = [];
  for (const drone of drones) {
    if (drone.parentAgentId === primary.parentAgentId && drone.id !== primary.id) {
      result.push({
        workerId: drone.id,
        parentAgentId: drone.parentAgentId,
        emphasis: 'dim',
      });
    }
  }
  result.push({
    workerId: primary.id,
    parentAgentId: primary.parentAgentId,
    emphasis: 'primary',
  });
  return result;
}

function buildParentFanout(
  drones: readonly ActiveTetherDrone[],
  parentAgentId: string,
): ActiveTether[] {
  const result: ActiveTether[] = [];
  for (const drone of drones) {
    if (drone.parentAgentId === parentAgentId) {
      result.push({
        workerId: drone.id,
        parentAgentId,
        emphasis: 'fanout',
      });
    }
  }
  return result;
}

/**
 * Resolve which swarm tether arcs should be drawn and at what emphasis level.
 *
 * Priority order (ignoring any drone ID not present in `input.drones`):
 * 1. Hovered drone (floor, else AgentBar): siblings `'dim'`, hovered drone last `'primary'`.
 * 2. Hovered coordinator (floor, else AgentBar): all its drones `'fanout'`; falls through if 0 drones.
 * 3. Selected drone: siblings `'dim'`, selected drone last `'primary'`.
 * 4. Selected coordinator: all its drones `'fanout'`.
 * 5. Otherwise `[]`.
 */
export function resolveActiveTethers(input: TetherFocusInput): ActiveTether[] {
  const { drones } = input;
  if (drones.length === 0) return [];

  const droneById = new Map<string, ActiveTetherDrone>();
  for (const drone of drones) {
    droneById.set(drone.id, drone);
  }

  const hoveredDrone =
    (input.hoveredFloorDroneId ? droneById.get(input.hoveredFloorDroneId) : undefined) ??
    (input.hoveredBarDroneId ? droneById.get(input.hoveredBarDroneId) : undefined);
  if (hoveredDrone) {
    return buildDroneHighlight(drones, hoveredDrone);
  }

  if (input.hoveredFloorAgentId) {
    const fanout = buildParentFanout(drones, input.hoveredFloorAgentId);
    if (fanout.length > 0) return fanout;
  }
  if (input.hoveredBarAgentId) {
    const fanout = buildParentFanout(drones, input.hoveredBarAgentId);
    if (fanout.length > 0) return fanout;
  }

  const selectedDrone = input.selectedDroneId ? droneById.get(input.selectedDroneId) : undefined;
  if (selectedDrone) {
    return buildDroneHighlight(drones, selectedDrone);
  }

  if (input.selectedAgentId) {
    const fanout = buildParentFanout(drones, input.selectedAgentId);
    if (fanout.length > 0) return fanout;
  }

  return [];
}
