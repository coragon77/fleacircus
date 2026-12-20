import type { SwarmWorkerKind, SwarmWorkerRecord } from '../../../shared/types.js';

export type DroneGroupKind = 'swarm' | 'subagent' | 'mixed';
export type ViewerTab = 'transcript' | 'board';

export interface DroneCounts {
  total: number;
  swarm: number;
  subagent: number;
  group: DroneGroupKind | null;
}

export interface DroneChipBadge {
  label: string;
  title: string;
}

export interface DroneStripHeader {
  ariaLabel: string;
  headerLabel: string;
  group: DroneGroupKind;
}

export interface DroneViewerMeta {
  isSubagent: boolean;
  kindBadge: 'SUBAGENT' | 'SWARM';
  ribbonText: string;
  phaseBadge: string;
  subLineText: string;
  canCopyAgyResume: boolean;
  resumeCommand: string | null;
  panelAriaLabel: string;
  closeAriaLabel: string;
  tabsAriaLabel: string;
  loadingLabel: string;
  unavailableError: string;
}

export function getDroneCounts(workers: readonly Pick<SwarmWorkerRecord, 'kind'>[]): DroneCounts {
  let swarm = 0;
  let subagent = 0;
  for (const w of workers) {
    if (w.kind === 'subagent') subagent += 1;
    else swarm += 1;
  }
  const total = swarm + subagent;
  const group: DroneGroupKind | null =
    total === 0 ? null : subagent === 0 ? 'swarm' : swarm === 0 ? 'subagent' : 'mixed';
  return { total, swarm, subagent, group };
}

export function classifyDroneGroup(
  workers: readonly Pick<SwarmWorkerRecord, 'kind'>[],
): DroneGroupKind | null {
  return getDroneCounts(workers).group;
}

export function getDronePlateTag(kind: SwarmWorkerKind): 'SUB' | 'SWARM' {
  return kind === 'subagent' ? 'SUB' : 'SWARM';
}

export function formatDroneSummaryCount(
  workers: readonly Pick<SwarmWorkerRecord, 'kind'>[],
): string | null {
  const { total, group } = getDroneCounts(workers);
  if (group === null) return null;
  if (group === 'subagent') return `+ ${total} sub`;
  if (group === 'swarm') return `+ ${total} swarm`;
  return `+ ${total} drones`;
}

export function formatDroneChipBadge(
  workers: readonly Pick<SwarmWorkerRecord, 'kind'>[],
  overflow = 0,
): DroneChipBadge | null {
  const { total, swarm, subagent, group } = getDroneCounts(workers);
  if (group === null) return null;
  const overflowSuffix = overflow > 0 ? ` (+${overflow} unseated)` : '';
  if (group === 'subagent') {
    return {
      label: `${total} sub`,
      title: `${total} subagent${total === 1 ? '' : 's'}${overflowSuffix}`,
    };
  }
  if (group === 'swarm') {
    return {
      label: `${total} swarm`,
      title: `${total} swarm worker${total === 1 ? '' : 's'}${overflowSuffix}`,
    };
  }
  return {
    label: `${total} drones`,
    title: `${swarm} swarm, ${subagent} subagent${subagent === 1 ? '' : 's'}${overflowSuffix}`,
  };
}

export function formatDroneStripHeader(
  parentName: string,
  workers: readonly Pick<SwarmWorkerRecord, 'kind'>[],
  overflow = 0,
): DroneStripHeader | null {
  const { total, swarm, subagent, group } = getDroneCounts(workers);
  if (group === null) return null;
  const overflowSuffix = overflow > 0 ? ` · +${overflow} overflow` : '';
  if (group === 'subagent') {
    const ariaLabel = `${parentName}'s subagents`;
    return {
      ariaLabel,
      headerLabel: `${ariaLabel} · ${total} worker${total === 1 ? '' : 's'} · read-only${overflowSuffix}`,
      group,
    };
  }
  if (group === 'swarm') {
    const ariaLabel = `${parentName}'s swarm`;
    return {
      ariaLabel,
      headerLabel: `${ariaLabel} · ${total} worker${total === 1 ? '' : 's'} · read-only${overflowSuffix}`,
      group,
    };
  }
  const ariaLabel = `${parentName}'s drones`;
  return {
    ariaLabel,
    headerLabel: `${ariaLabel} · ${swarm} swarm, ${subagent} sub · read-only${overflowSuffix}`,
    group,
  };
}

export function getSiblingsAriaLabel(workers: readonly Pick<SwarmWorkerRecord, 'kind'>[]): string {
  const group = classifyDroneGroup(workers);
  if (group === 'subagent') return 'Sibling subagents';
  if (group === 'mixed') return 'Sibling drones';
  return 'Sibling swarm workers';
}

export function resolveEffectiveViewerTab(activeTab: ViewerTab, hasBoard: boolean): ViewerTab {
  return activeTab === 'board' && hasBoard ? 'board' : 'transcript';
}

const CLAUDE_RESUMABLE_ID_RE = /^a.+-([0-9a-f]{16})$/i;

export function getDroneViewerMeta(
  worker: Pick<
    SwarmWorkerRecord,
    'kind' | 'engine' | 'name' | 'conversationId' | 'phase' | 'wakeMode' | 'workspaceMode'
  > &
    Partial<Pick<SwarmWorkerRecord, 'state'>>,
  parentName: string,
  deskLabel: string,
): DroneViewerMeta {
  const isSubagent = worker.kind === 'subagent';
  const trimmedConvId = worker.conversationId.trim();
  const trimmedWakeMode = worker.wakeMode.trim();
  const trimmedPhase = worker.phase.trim();
  const phaseLabel =
    trimmedPhase.length > 0 ? trimmedPhase : worker.state === 'waiting' ? 'IDLE' : 'RUNNING';
  const canCopyAgyResume = worker.engine === 'agy' && trimmedConvId.length > 0;
  const kindNounLower = isSubagent ? 'subagent' : 'swarm worker';
  const kindNounTitle = isSubagent ? 'Subagent' : 'Swarm worker';

  const subLineParts: string[] = [];
  if (deskLabel.trim().length > 0) subLineParts.push(deskLabel.trim());
  const ws = worker.workspaceMode?.trim();
  if (!isSubagent) {
    subLineParts.push(`workspace: ${ws && ws.length > 0 ? ws : 'inherit'}`);
  } else if (ws && ws.length > 0) {
    subLineParts.push(`workspace: ${ws}`);
  }
  if (trimmedConvId.length > 0) {
    const isClaudeSubagent = isSubagent && worker.engine === 'claude';
    const resumableMatch = isClaudeSubagent ? CLAUDE_RESUMABLE_ID_RE.exec(trimmedConvId) : null;
    const shortId = resumableMatch?.[1]
      ? resumableMatch[1].slice(0, 8)
      : trimmedConvId.length > 8
        ? `${trimmedConvId.slice(0, 8)}…`
        : trimmedConvId;
    const idPrefix = isClaudeSubagent ? 'agent' : 'conv';
    subLineParts.push(`${idPrefix} ${shortId}`);
  }

  return {
    isSubagent,
    kindBadge: isSubagent ? 'SUBAGENT' : 'SWARM',
    ribbonText: isSubagent
      ? `SUBAGENT · READ-ONLY · NO PTY · Spawned by ${parentName} (${worker.engine} subagent)`
      : `SWARM WORKER · READ-ONLY · NO PTY · Managed by ${parentName} (${worker.engine} swarm)`,
    phaseBadge:
      !isSubagent && trimmedWakeMode.length > 0
        ? `${phaseLabel} · wake:${trimmedWakeMode}`
        : phaseLabel,
    subLineText: subLineParts.join(' · '),
    canCopyAgyResume,
    resumeCommand: canCopyAgyResume ? `agy --resume ${trimmedConvId}` : null,
    panelAriaLabel: `Read-only ${kindNounLower} viewer for ${worker.name}`,
    closeAriaLabel: `Close ${kindNounLower} viewer`,
    tabsAriaLabel: `${kindNounTitle} views`,
    loadingLabel: `Loading ${kindNounLower} transcript…`,
    unavailableError: `${kindNounTitle} detail is currently unavailable.`,
  };
}
