import '../design/agent-bar.css';

import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FloorManifest } from '../../../shared/ipc.js';
import type { AgentRecord, SwarmWorkerRecord } from '../../../shared/types.js';
import { resolveVisibleSwarmParentId } from '../state/store.js';

export type AgentBarStatus = 'waiting' | 'working' | 'background' | 'idle';

export interface AgentBarProps {
  agents: readonly AgentRecord[];
  manifest: FloorManifest | null;
  skinMap: ReadonlyMap<string, number>;
  selectedAgentId: string | null;
  unreadByAgent: Readonly<Record<string, number>>;
  onSelectAgent: (agentId: string) => void;
  onDismissWaiting?: (agentId: string) => void;
  onHoverAgent?: (agentId: string | null) => void;
  swarmWorkers?: readonly SwarmWorkerRecord[];
  selectedSwarmWorkerId?: string | null;
  overflowByParent?: Readonly<Record<string, number>>;
  onSelectSwarmWorker?: (workerId: string) => void;
  onHoverSwarmWorker?: (workerId: string | null) => void;
}

const TOOLTIP_ID = 'agent-bar-tooltip';
const TOOLTIP_DEFAULT_WIDTH = 320;
const TOOLTIP_DEFAULT_HEIGHT = 152;
const TOOLTIP_GAP = 6;
const VIEWPORT_MARGIN = 10;

interface AnchorRect {
  left: number;
  top: number;
  bottom: number;
  width: number;
}

interface TooltipCoords {
  left: number;
  top: number;
}

interface HoveredTooltipState {
  agentId: string;
  anchor: AnchorRect;
  coords: TooltipCoords;
}

/**
 * Stable spawn-ordered active agent list shared between AgentBar and Alt+1..9 shortcuts.
 * Uses `createdAt` (not `seat`) so hot-desking never shuffles operator hotkeys.
 */
export function sortAgentsForBar(agents: readonly AgentRecord[]): AgentRecord[] {
  return [...agents].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

function getAgentStatus(agent: AgentRecord): AgentBarStatus {
  if (agent.state === 'waiting') return 'waiting';
  if (agent.state === 'working') return 'working';
  if (agent.state === 'idle' && agent.backgroundActive) return 'background';
  return 'idle';
}

function HourglassIcon() {
  return (
    <svg
      width="9"
      height="10"
      viewBox="0 0 9 10"
      fill="none"
      aria-hidden="true"
      className="agent-chip-bg-svg"
    >
      <rect x="1" y="0" width="7" height="1.5" fill="currentColor" />
      <rect x="1" y="8.5" width="7" height="1.5" fill="currentColor" />
      <path
        d="M2 1.5h5v1.5L5.2 5 7 7v1.5H2V7l1.8-2L2 3V1.5z"
        stroke="currentColor"
        strokeWidth="1.2"
        fill="none"
      />
      <rect x="3" y="2.2" width="3" height="1.2" fill="currentColor" />
      <rect x="3" y="6.8" width="3" height="1.2" fill="currentColor" />
    </svg>
  );
}

function formatWaitDuration(updatedAt: number, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

function formatStatusLabel(agent: AgentRecord, waitingOnNames: readonly string[]): string {
  if (agent.state === 'waiting') {
    const reason = agent.atPrompt ? 'needs reply' : 'blocked or stalled';
    const waitSince = agent.stateChangedAt || agent.updatedAt;
    return `waiting (${reason} · ${formatWaitDuration(waitSince)})`;
  }
  if (agent.state === 'idle' && agent.backgroundActive) {
    const bgSince = agent.stateChangedAt || agent.updatedAt;
    const base = `running in background · ${formatWaitDuration(bgSince)}`;
    return waitingOnNames.length > 0 ? `${base} · waiting on ${waitingOnNames.join(', ')}` : base;
  }
  if (agent.state === 'idle' && waitingOnNames.length > 0) {
    return `waiting on ${waitingOnNames.join(', ')}`;
  }
  return agent.state;
}

function resolveDeskLabel(manifest: FloorManifest | null, seat: number): string {
  return (
    manifest?.desks.find((desk) => desk.seat === seat)?.label ??
    manifest?.desks[seat]?.label ??
    `Seat ${seat}`
  );
}

function resolveBustSrc(manifest: FloorManifest | null, skinIdx: number): string | undefined {
  const charEntry =
    manifest?.characters.find((c) => c.index === skinIdx) ?? manifest?.characters[skinIdx];
  return charEntry?.bust;
}

function resolveDroneIcon(manifest: FloorManifest | null, droneIndex: number): string | undefined {
  const entry =
    manifest?.drones?.find((d) => d.index === droneIndex) ?? manifest?.drones?.[droneIndex];
  return entry?.icon;
}

function sortSwarmWorkers(workers: readonly SwarmWorkerRecord[]): SwarmWorkerRecord[] {
  return [...workers].sort((a, b) => {
    const rankA = a.state === 'working' ? 0 : 1;
    const rankB = b.state === 'working' ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.id.localeCompare(b.id);
  });
}

function computeTooltipPosition(
  anchor: AnchorRect,
  tooltipWidth: number,
  tooltipHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): TooltipCoords {
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - tooltipWidth - VIEWPORT_MARGIN);
  const left = Math.round(Math.min(Math.max(VIEWPORT_MARGIN, anchor.left), maxLeft));

  const belowTop = anchor.bottom + TOOLTIP_GAP;
  const fitsBelow = belowTop + tooltipHeight <= viewportHeight - VIEWPORT_MARGIN;
  const rawTop = fitsBelow
    ? belowTop
    : Math.max(VIEWPORT_MARGIN, anchor.top - tooltipHeight - TOOLTIP_GAP);
  const top = Math.round(rawTop);

  return { left, top };
}

export function AgentBar(props: AgentBarProps) {
  const {
    agents,
    manifest,
    skinMap,
    selectedAgentId,
    unreadByAgent,
    onSelectAgent,
    onDismissWaiting,
    onHoverAgent,
    swarmWorkers = [],
    selectedSwarmWorkerId = null,
    overflowByParent,
    onSelectSwarmWorker,
    onHoverSwarmWorker,
  } = props;
  const chipRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const onHoverAgentRef = useRef(onHoverAgent);
  onHoverAgentRef.current = onHoverAgent;
  const onHoverSwarmWorkerRef = useRef(onHoverSwarmWorker);
  onHoverSwarmWorkerRef.current = onHoverSwarmWorker;
  const visibleSwarmParentId = resolveVisibleSwarmParentId(
    selectedAgentId,
    selectedSwarmWorkerId,
    swarmWorkers,
  );
  const prevVisibleSwarmParentIdRef = useRef<string | null>(visibleSwarmParentId);
  const [hovered, setHovered] = useState<HoveredTooltipState | null>(null);
  const [collapsedSwarms, setCollapsedSwarms] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (prevVisibleSwarmParentIdRef.current !== visibleSwarmParentId) {
      prevVisibleSwarmParentIdRef.current = visibleSwarmParentId;
      onHoverSwarmWorkerRef.current?.(null);
    }
  }, [visibleSwarmParentId]);

  useEffect(() => {
    return () => {
      onHoverAgentRef.current?.(null);
      onHoverSwarmWorkerRef.current?.(null);
    };
  }, []);

  const toggleSwarmCollapsed = useCallback(
    (parentAgentId: string) => {
      if (!collapsedSwarms.has(parentAgentId)) {
        onHoverSwarmWorkerRef.current?.(null);
      }
      setCollapsedSwarms((prev) => {
        const next = new Set(prev);
        if (next.has(parentAgentId)) next.delete(parentAgentId);
        else next.add(parentAgentId);
        return next;
      });
    },
    [collapsedSwarms],
  );

  const dismissTooltip = useCallback(() => {
    setHovered(null);
    onHoverAgentRef.current?.(null);
  }, []);

  const closeTooltipFor = useCallback((agentId: string) => {
    setHovered((prev) => (prev?.agentId === agentId ? null : prev));
  }, []);

  const openTooltip = useCallback((agentId: string, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    const anchor: AnchorRect = {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
    };
    const estWidth = Math.min(TOOLTIP_DEFAULT_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
    const coords = computeTooltipPosition(
      anchor,
      estWidth,
      TOOLTIP_DEFAULT_HEIGHT,
      window.innerWidth,
      window.innerHeight,
    );
    setHovered({ agentId, anchor, coords });
  }, []);

  // Keep the selected agent chip scrolled into view when selection changes via floor or Alt+1..9
  useEffect(() => {
    if (!selectedAgentId) return;
    const chip = chipRefs.current.get(selectedAgentId);
    chip?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  }, [selectedAgentId]);

  const hoveredIndex = hovered ? agents.findIndex((a) => a.id === hovered.agentId) : -1;
  const hoveredAgent = hoveredIndex >= 0 ? agents[hoveredIndex] : null;
  const hoveredUnread = hoveredAgent ? (unreadByAgent[hoveredAgent.id] ?? 0) : 0;

  // Clear tooltip state if the hovered agent exits or is removed
  useEffect(() => {
    if (hovered && !hoveredAgent) {
      setHovered(null);
    }
  }, [hovered, hoveredAgent]);

  // Dismiss tooltip on window resize or blur so fixed coordinates never go stale
  useEffect(() => {
    if (!hovered) return;
    window.addEventListener('resize', dismissTooltip);
    window.addEventListener('blur', dismissTooltip);
    return () => {
      window.removeEventListener('resize', dismissTooltip);
      window.removeEventListener('blur', dismissTooltip);
    };
  }, [hovered, dismissTooltip]);

  // Measure rendered tooltip box and clamp cleanly inside viewport margins
  useLayoutEffect(() => {
    if (!hovered || !hoveredAgent) return;
    const tipEl = tooltipRef.current;
    if (!tipEl) return;
    const tipRect = tipEl.getBoundingClientRect();
    const next = computeTooltipPosition(
      hovered.anchor,
      tipRect.width,
      tipRect.height,
      window.innerWidth,
      window.innerHeight,
    );
    if (next.left !== hovered.coords.left || next.top !== hovered.coords.top) {
      setHovered((prev) =>
        prev && prev.agentId === hovered.agentId ? { ...prev, coords: next } : prev,
      );
    }
  }, [hovered, hoveredAgent]);

  if (agents.length === 0) return null;

  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const swarmByParent = new Map<string, SwarmWorkerRecord[]>();
  for (const w of swarmWorkers) {
    const bucket = swarmByParent.get(w.parentAgentId);
    if (bucket) bucket.push(w);
    else swarmByParent.set(w.parentAgentId, [w]);
  }
  const visibleSwarmWorkers =
    visibleSwarmParentId !== null
      ? sortSwarmWorkers(swarmByParent.get(visibleSwarmParentId) ?? [])
      : [];
  let tooltipNode: ReactNode = null;
  if (hovered && hoveredAgent) {
    const status = getAgentStatus(hoveredAgent);
    const hoveredWaitingOnNames = (hoveredAgent.waitingOn ?? [])
      .filter((id) => id !== hoveredAgent.id && agentsById.has(id))
      .map((id) => agentsById.get(id)?.name ?? id);
    const skinIdx = skinMap.get(hoveredAgent.id) ?? 0;
    const bustSrc = resolveBustSrc(manifest, skinIdx);
    const deskLabel = resolveDeskLabel(manifest, hoveredAgent.seat);
    const modelLabel = hoveredAgent.model?.trim() || null;
    const activityLabel = hoveredAgent.activity?.trim() || null;
    const sessionLabel = hoveredAgent.sessionTitle?.trim() || null;
    const shortcutNum = hoveredIndex < 9 ? hoveredIndex + 1 : null;

    tooltipNode = (
      <div
        ref={tooltipRef}
        id={TOOLTIP_ID}
        role="tooltip"
        className="agent-tooltip"
        style={{ left: hovered.coords.left, top: hovered.coords.top }}
      >
        <div className="agent-tooltip-header">
          <span className="agent-tooltip-avatar">
            {bustSrc ? (
              <img className="agent-tooltip-bust px" src={bustSrc} alt="" />
            ) : (
              <span className="agent-tooltip-fallback" aria-hidden="true">
                {hoveredAgent.name.slice(0, 1)}
              </span>
            )}
          </span>
          <div className="agent-tooltip-identity">
            <div className="agent-tooltip-name">{hoveredAgent.name}</div>
            <div className="agent-tooltip-badges">
              <span className="agent-tooltip-engine">{hoveredAgent.engine}</span>
              <span className={`agent-tooltip-model${modelLabel ? '' : ' is-default'}`}>
                {modelLabel ?? 'default'}
              </span>
            </div>
          </div>
        </div>

        <div className="agent-tooltip-body">
          <div className="agent-tooltip-status-row">
            <span className={`agent-tooltip-status-dot is-${status}`} aria-hidden="true" />
            <span className="agent-tooltip-status-text">
              <span className={`agent-tooltip-state is-${status}`}>
                {formatStatusLabel(hoveredAgent, hoveredWaitingOnNames)}
              </span>
              {hoveredAgent.detached && (
                <>
                  <span className="agent-tooltip-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="agent-tooltip-kitty">kitty</span>
                </>
              )}
              {activityLabel && (
                <>
                  <span className="agent-tooltip-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="agent-tooltip-activity">{activityLabel}</span>
                </>
              )}
            </span>
            {hoveredUnread > 0 && (
              <span className="agent-tooltip-unread">
                {hoveredUnread > 99 ? '99+' : hoveredUnread} unread
                {hoveredAgent.wakeBlockedReason
                  ? ` · wake blocked: ${hoveredAgent.wakeBlockedReason}`
                  : ''}
              </span>
            )}
          </div>

          {sessionLabel && (
            <div className="agent-tooltip-meta-row is-session">
              <span className="agent-tooltip-label">Session</span>
              <span className="agent-tooltip-value agent-tooltip-session">{sessionLabel}</span>
            </div>
          )}

          <div className="agent-tooltip-meta-row">
            <span className="agent-tooltip-label">Desk</span>
            <span className="agent-tooltip-value">{deskLabel}</span>
          </div>

          <div className="agent-tooltip-meta-row is-cwd">
            <span className="agent-tooltip-label">Dir</span>
            <span className="agent-tooltip-value agent-tooltip-cwd">{hoveredAgent.cwd}</span>
          </div>
        </div>

        {shortcutNum !== null && (
          <div className="agent-tooltip-footer">
            <span>Jump to chat</span>
            <kbd className="agent-tooltip-kbd">Alt+{shortcutNum}</kbd>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="agent-bar-shell">
        <nav className="agent-bar" aria-label="Active agents" onScroll={dismissTooltip}>
          {agents.map((agent, idx) => {
            const isSelected = agent.id === selectedAgentId;
            const isHovered = hovered?.agentId === agent.id;
            const status = getAgentStatus(agent);
            const unread = unreadByAgent[agent.id] ?? 0;
            const skinIdx = skinMap.get(agent.id) ?? 0;
            const bustSrc = resolveBustSrc(manifest, skinIdx);
            const shortcutNum = idx < 9 ? idx + 1 : null;

            const liveWaitingOn = (agent.waitingOn ?? []).filter(
              (id) => id !== agent.id && agentsById.has(id),
            );
            const primaryPeerId =
              status === 'idle' || status === 'background' ? (liveWaitingOn[0] ?? null) : null;
            const primaryPeerName = primaryPeerId
              ? (agentsById.get(primaryPeerId)?.name ?? primaryPeerId)
              : null;
            const primaryPeerBustSrc = primaryPeerId
              ? resolveBustSrc(manifest, skinMap.get(primaryPeerId) ?? 0)
              : undefined;
            const extraPeerCount = Math.max(0, liveWaitingOn.length - 1);
            const canDismissWaiting =
              status === 'waiting' && agent.atPrompt && Boolean(onDismissWaiting);
            const chipClass = [
              'agent-chip',
              isSelected ? 'is-selected' : '',
              status === 'waiting' ? 'is-waiting' : '',
              agent.detached ? 'is-detached' : '',
              canDismissWaiting ? 'has-dismiss' : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <div key={agent.id} className="agent-chip-group">
                <button
                  ref={(el) => {
                    if (el) chipRefs.current.set(agent.id, el);
                    else chipRefs.current.delete(agent.id);
                  }}
                  type="button"
                  className={chipClass}
                  aria-pressed={isSelected}
                  aria-describedby={isHovered ? TOOLTIP_ID : undefined}
                  onMouseEnter={(ev) => {
                    openTooltip(agent.id, ev.currentTarget);
                    onHoverAgent?.(agent.id);
                  }}
                  onMouseLeave={() => {
                    closeTooltipFor(agent.id);
                    onHoverAgent?.(null);
                  }}
                  onFocus={(ev) => openTooltip(agent.id, ev.currentTarget)}
                  onBlur={() => closeTooltipFor(agent.id)}
                  onKeyDown={(ev) => {
                    if (ev.key === 'Escape') dismissTooltip();
                  }}
                  onClick={() => {
                    dismissTooltip();
                    onSelectAgent(agent.id);
                  }}
                >
                  <span className="agent-chip-avatar">
                    {shortcutNum !== null && <kbd className="agent-chip-key">{shortcutNum}</kbd>}
                    {bustSrc ? (
                      <img className="agent-chip-bust px" src={bustSrc} alt="" />
                    ) : (
                      <span className="agent-chip-fallback" aria-hidden="true">
                        {agent.name.slice(0, 1)}
                      </span>
                    )}
                    <span className={`agent-chip-dot is-${status}`} aria-hidden="true">
                      {status === 'waiting' ? '!' : null}
                    </span>
                  </span>
                  <span className="agent-chip-info">
                    <span className="agent-chip-name">{agent.name}</span>
                    <span className="agent-chip-meta">
                      <span className="agent-chip-engine">{agent.engine}</span>
                      {status === 'background' && (
                        <span
                          className="agent-chip-bg"
                          title="Running in background"
                          aria-label="Running in background"
                        >
                          <HourglassIcon />
                        </span>
                      )}
                      {primaryPeerId && primaryPeerName && (
                        <span
                          className="agent-chip-peer"
                          title={`Waiting on ${liveWaitingOn.map((id) => agentsById.get(id)?.name ?? id).join(', ')}`}
                        >
                          {primaryPeerBustSrc ? (
                            <img
                              className="agent-chip-peer-bust px"
                              src={primaryPeerBustSrc}
                              alt=""
                            />
                          ) : (
                            <span>{primaryPeerName.slice(0, 1)}</span>
                          )}
                          {extraPeerCount > 0 && (
                            <span className="agent-chip-peer-extra">+{extraPeerCount}</span>
                          )}
                        </span>
                      )}
                      {agent.detached && (
                        <span className="agent-chip-kitty" title="Detached in kitty">
                          k
                        </span>
                      )}
                      {(() => {
                        const swarmCount = swarmByParent.get(agent.id)?.length ?? 0;
                        if (swarmCount === 0) return null;
                        const overflow = overflowByParent?.[agent.id] ?? 0;
                        const swarmTitle = `${swarmCount} swarm worker${swarmCount === 1 ? '' : 's'}${overflow > 0 ? ` (+${overflow} unseated)` : ''}`;
                        return (
                          <span className="agent-chip-swarm-count" title={swarmTitle}>
                            {swarmCount} swarm
                          </span>
                        );
                      })()}
                      {unread > 0 && (
                        <span className="agent-chip-unread" aria-label={`${unread} unread mail`}>
                          {unread > 99 ? '99+' : unread}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                {canDismissWaiting && (
                  <button
                    type="button"
                    className="agent-chip-dismiss"
                    title="Mark done (dismiss !)"
                    aria-label={`Dismiss waiting mark for ${agent.name}`}
                    onClick={() => {
                      dismissTooltip();
                      onDismissWaiting?.(agent.id);
                    }}
                  >
                    !
                  </button>
                )}
              </div>
            );
          })}
        </nav>
        {visibleSwarmParentId !== null &&
          visibleSwarmWorkers.length > 0 &&
          (() => {
            const parentId = visibleSwarmParentId;
            const workers = visibleSwarmWorkers;
            const parentAgent = agentsById.get(parentId);
            const parentName = parentAgent?.name ?? parentId;
            const overflow = overflowByParent?.[parentId] ?? 0;
            const isCollapsed = collapsedSwarms.has(parentId);
            return (
              <div key={parentId} className="swarm-strip" aria-label={`${parentName}'s swarm`}>
                <div className="swarm-strip-header">
                  <span className="swarm-strip-label">
                    <span className="swarm-strip-glyph" aria-hidden="true">
                      ◇
                    </span>
                    <span>
                      {parentName}&apos;s swarm · {workers.length} worker
                      {workers.length === 1 ? '' : 's'} · read-only
                      {overflow > 0 ? ` · +${overflow} overflow` : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="swarm-strip-toggle"
                    aria-expanded={!isCollapsed}
                    aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${parentName}'s swarm`}
                    onClick={() => toggleSwarmCollapsed(parentId)}
                  >
                    {isCollapsed ? 'Show ▸' : 'Hide ▾'}
                  </button>
                </div>
                {!isCollapsed && (
                  <div className="swarm-strip-pills">
                    {workers.map((w) => {
                      const isSelected = w.id === selectedSwarmWorkerId;
                      const droneIcon = resolveDroneIcon(manifest, w.droneIndex);
                      const flightTag = w.state === 'working' ? 'hover' : 'landed';
                      const pillTitle = [
                        `${w.name} (${w.role})`,
                        `${w.phase} · ${flightTag}`,
                        w.activity ?? undefined,
                      ]
                        .filter(Boolean)
                        .join(' · ');
                      return (
                        <button
                          key={w.id}
                          type="button"
                          className={`swarm-strip-pill${isSelected ? ' is-selected' : ''}`}
                          aria-pressed={isSelected}
                          title={pillTitle}
                          onMouseEnter={() => onHoverSwarmWorker?.(w.id)}
                          onMouseLeave={() => onHoverSwarmWorker?.(null)}
                          onFocus={() => onHoverSwarmWorker?.(w.id)}
                          onBlur={() => onHoverSwarmWorker?.(null)}
                          onClick={() => {
                            dismissTooltip();
                            onSelectSwarmWorker?.(w.id);
                          }}
                        >
                          {droneIcon ? (
                            <img className="swarm-strip-icon px" src={droneIcon} alt="" />
                          ) : (
                            <span className="swarm-strip-icon-fallback" aria-hidden="true">
                              ◇
                            </span>
                          )}
                          <span className={`swarm-strip-pip is-${w.state}`} aria-hidden="true" />
                          <span className="swarm-strip-name">{w.name}</span>
                          <span className={`swarm-strip-tag is-${w.state}`}>{flightTag}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}
      </div>
      {tooltipNode && typeof document !== 'undefined'
        ? createPortal(tooltipNode, document.body)
        : null}
    </>
  );
}
