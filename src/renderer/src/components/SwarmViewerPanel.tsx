import '../design/swarm-viewer.css';

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FleacircusApi, FloorManifest } from '../../../shared/ipc.js';
import type {
  AgentRecord,
  SwarmBoardMessage,
  SwarmWorkerDetail,
  SwarmWorkerRecord,
} from '../../../shared/types.js';
import {
  type ViewerTab,
  getDroneViewerMeta,
  getSiblingsAriaLabel,
  resolveEffectiveViewerTab,
} from './droneLabels.js';

const POLL_INTERVAL_MS = 1500;
const COPY_FEEDBACK_MS = 1600;
const MENTION_REGEX = /(@[a-zA-Z0-9_-]+)/g;

export interface SwarmViewerPanelProps {
  api: FleacircusApi;
  manifest: FloorManifest | null;
  worker: SwarmWorkerRecord;
  siblings: readonly SwarmWorkerRecord[];
  parentAgent: AgentRecord | null;
  deskLabel: string;
  onSelectWorker: (workerId: string) => void;
  onJumpToParent: (parentAgentId: string) => void;
  onClose: () => void;
}

function resolveDroneIcon(manifest: FloorManifest | null, droneIndex: number): string | undefined {
  const entry =
    manifest?.drones?.find((d) => d.index === droneIndex) ?? manifest?.drones?.[droneIndex];
  return entry?.icon;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isBoardMessageScopedToWorker(msg: SwarmBoardMessage, workerName: string): boolean {
  const lowerName = workerName.trim().toLowerCase();
  if (!lowerName) return true;
  if (msg.agent.trim().toLowerCase() === lowerName) return true;
  const textLower = msg.text.toLowerCase();
  if (/\B@(all|everyone)\b/.test(textLower)) return true;
  const mentionRe = new RegExp(`\\B@${escapeRegExp(lowerName)}(?![a-zA-Z0-9_-])`, 'i');
  return mentionRe.test(msg.text);
}

function renderWithMentions(text: string): ReactNode {
  const parts = text.split(MENTION_REGEX);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) => {
    if (part.startsWith('@') && part.length > 1) {
      return (
        <mark key={`${idx}-${part}`} className="swarm-mention">
          {part}
        </mark>
      );
    }
    return part;
  });
}

export function SwarmViewerPanel(props: SwarmViewerPanelProps) {
  const {
    api,
    manifest,
    worker,
    siblings,
    parentAgent,
    deskLabel,
    onSelectWorker,
    onJumpToParent,
    onClose,
  } = props;

  const [activeTab, setActiveTab] = useState<ViewerTab>('transcript');
  const [boardScoped, setBoardScoped] = useState(true);
  const [detail, setDetail] = useState<SwarmWorkerDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedWorkerId, setCopiedWorkerId] = useState<string | null>(null);
  const copiedResume = copiedWorkerId === worker.id;

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const parentName = parentAgent?.name ?? worker.parentAgentId;
  const effectiveTab: ViewerTab = resolveEffectiveViewerTab(activeTab, worker.hasBoard);
  const viewerMeta = getDroneViewerMeta(worker, parentName, deskLabel);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!worker.hasBoard && activeTab === 'board') {
      setActiveTab('transcript');
    }
  }, [worker.hasBoard, activeTab]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    setDetail(null);
    setLoading(true);
    setError(null);

    const load = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await api.getSwarmWorkerDetail(worker.id);
        if (cancelled) return;
        setDetail(res);
        setError(res === null ? viewerMeta.unavailableError : null);
      } catch (ex) {
        if (cancelled) return;
        setError(ex instanceof Error ? ex.message : String(ex));
      } finally {
        inFlight = false;
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    const timer = setInterval(() => {
      void load();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [api, worker.id, viewerMeta.unavailableError]);

  const handleCopyResume = useCallback(async () => {
    if (!viewerMeta.resumeCommand) return;
    try {
      await api.writeClipboard(viewerMeta.resumeCommand);
      const targetId = worker.id;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      setCopiedWorkerId(targetId);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedWorkerId((prev) => (prev === targetId ? null : prev));
      }, COPY_FEEDBACK_MS);
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : String(ex));
    }
  }, [api, viewerMeta.resumeCommand, worker.id]);

  const droneIcon = resolveDroneIcon(manifest, worker.droneIndex);
  const steps = detail?.steps ?? [];
  const allBoardMessages = detail?.board ?? [];

  const visibleBoardMessages = useMemo(() => {
    if (!boardScoped) return allBoardMessages;
    return allBoardMessages.filter((msg) => isBoardMessageScopedToWorker(msg, worker.name));
  }, [allBoardMessages, boardScoped, worker.name]);

  const sortedSiblings = useMemo(() => {
    return [...siblings].sort((a, b) => {
      const rankA = a.state === 'working' ? 0 : 1;
      const rankB = b.state === 'working' ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      const byName = a.name.localeCompare(b.name);
      if (byName !== 0) return byName;
      return a.id.localeCompare(b.id);
    });
  }, [siblings]);

  const siblingsAriaLabel = useMemo(() => getSiblingsAriaLabel(sortedSiblings), [sortedSiblings]);

  return (
    <section className="swarm-viewer-panel" aria-label={viewerMeta.panelAriaLabel}>
      <div className="swarm-ro-ribbon">
        <div className="swarm-ro-ribbon-text">
          <span className="swarm-ro-glyph" aria-hidden="true">
            ◇
          </span>
          <span>{viewerMeta.ribbonText}</span>
        </div>
        <div className="swarm-ro-actions">
          {viewerMeta.canCopyAgyResume && viewerMeta.resumeCommand && (
            <button
              type="button"
              className={`swarm-ribbon-btn${copiedResume ? ' is-copied' : ''}`}
              onClick={() => void handleCopyResume()}
              title={`Copy: ${viewerMeta.resumeCommand}`}
            >
              {copiedResume ? 'Copied!' : 'Copy agy --resume'}
            </button>
          )}
          <button
            type="button"
            className="swarm-ribbon-btn is-jump"
            onClick={() => onJumpToParent(worker.parentAgentId)}
          >
            Jump to {parentName} →
          </button>
          <button
            type="button"
            className="swarm-ribbon-btn is-close"
            onClick={onClose}
            aria-label={viewerMeta.closeAriaLabel}
          >
            Esc · Close
          </button>
        </div>
      </div>

      <header className="swarm-viewer-header">
        <div className="swarm-viewer-identity">
          <span className="swarm-viewer-avatar">
            {droneIcon ? (
              <img className="swarm-viewer-icon px" src={droneIcon} alt="" />
            ) : (
              <span className="swarm-viewer-icon-fallback" aria-hidden="true">
                ◇
              </span>
            )}
            <span className={`swarm-viewer-dot is-${worker.state}`} aria-hidden="true" />
          </span>
          <div className="swarm-viewer-meta">
            <div className="swarm-viewer-title-line">
              <h2 className="swarm-viewer-name">{worker.name}</h2>
              <span className="swarm-badge is-kind">{viewerMeta.kindBadge}</span>
              <span className="swarm-badge is-model">{worker.model ?? 'default'}</span>
              <span className={`swarm-badge is-phase is-${worker.state}`}>
                {viewerMeta.phaseBadge}
              </span>
            </div>
            <div className="swarm-viewer-sub-line">
              <span>{viewerMeta.subLineText}</span>
              {detail?.swarmTitle && (
                <>
                  <span className="swarm-sub-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="swarm-sub-title">{detail.swarmTitle}</span>
                </>
              )}
            </div>
          </div>
        </div>

        {sortedSiblings.length > 1 && (
          <div className="swarm-siblings" aria-label={siblingsAriaLabel}>
            {sortedSiblings.map((sib) => {
              const sibIcon = resolveDroneIcon(manifest, sib.droneIndex);
              const isCurrent = sib.id === worker.id;
              return (
                <button
                  key={sib.id}
                  type="button"
                  className={`swarm-sibling-pill${isCurrent ? ' is-selected' : ''}`}
                  aria-pressed={isCurrent}
                  onClick={() => onSelectWorker(sib.id)}
                >
                  {sibIcon ? (
                    <img className="swarm-sibling-icon px" src={sibIcon} alt="" />
                  ) : (
                    <span className="swarm-sibling-icon-fallback" aria-hidden="true">
                      ◇
                    </span>
                  )}
                  <span className={`swarm-sibling-pip is-${sib.state}`} aria-hidden="true" />
                  <span>{sib.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </header>

      <div className="swarm-viewer-tabs" role="tablist" aria-label={viewerMeta.tabsAriaLabel}>
        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === 'transcript'}
          className={`swarm-tab-btn${effectiveTab === 'transcript' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('transcript')}
        >
          Transcript ({steps.length})
        </button>
        {worker.hasBoard && (
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === 'board'}
            className={`swarm-tab-btn${effectiveTab === 'board' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('board')}
          >
            Board ({allBoardMessages.length})
          </button>
        )}
        <div className="swarm-tab-spacer" />
        {effectiveTab === 'board' && worker.hasBoard && (
          <button
            type="button"
            className={`swarm-scope-btn${boardScoped ? ' is-scoped' : ''}`}
            aria-pressed={boardScoped}
            onClick={() => setBoardScoped((prev) => !prev)}
          >
            {boardScoped ? `Scoped: @${worker.name}` : 'Full Board'}
          </button>
        )}
        <span className="swarm-live-note" title="Polls every 1.5s while open">
          {worker.state === 'working' ? 'live · working' : 'live · waiting'}
        </span>
      </div>

      {error && <div className="swarm-viewer-error">{error}</div>}

      <div className="swarm-viewer-body">
        {loading && !detail ? (
          <div className="swarm-viewer-empty">{viewerMeta.loadingLabel}</div>
        ) : effectiveTab === 'transcript' ? (
          steps.length === 0 ? (
            <div className="swarm-viewer-empty">
              {error
                ? 'No transcript steps available yet.'
                : 'No transcript steps recorded for this worker yet.'}
            </div>
          ) : (
            <div className="swarm-transcript-list">
              {detail?.truncatedTranscript && (
                <div className="swarm-truncated-note">
                  Showing most recent transcript steps (earlier steps truncated).
                </div>
              )}
              {steps.map((step) => (
                <article
                  key={`${step.stepIndex}-${step.kind}`}
                  className={`swarm-step is-${step.kind}`}
                >
                  <div className="swarm-step-header">
                    <span className={`swarm-step-kind is-${step.kind}`}>{step.kind}</span>
                    <span className="swarm-step-label">{step.label}</span>
                    <span className="swarm-step-meta">
                      <span className="swarm-step-index">#{step.stepIndex}</span>
                      {step.timestamp ? (
                        <span className="swarm-step-time">{step.timestamp}</span>
                      ) : null}
                    </span>
                  </div>
                  {step.text && <pre className="swarm-step-text">{step.text}</pre>}
                  {step.code && <pre className="swarm-step-code">{step.code}</pre>}
                </article>
              ))}
            </div>
          )
        ) : allBoardMessages.length === 0 ? (
          <div className="swarm-viewer-empty">No board messages posted yet.</div>
        ) : visibleBoardMessages.length === 0 ? (
          <div className="swarm-viewer-empty">
            No board messages match @{worker.name}. Switch to Full Board to view all{' '}
            {allBoardMessages.length} post{allBoardMessages.length === 1 ? '' : 's'}.
          </div>
        ) : (
          <div className="swarm-board-list">
            {visibleBoardMessages.map((msg) => {
              const isSelf = msg.agent.trim().toLowerCase() === worker.name.trim().toLowerCase();
              return (
                <article key={msg.seq} className={`swarm-board-msg${isSelf ? ' is-self' : ''}`}>
                  <div className="swarm-board-header">
                    <span className="swarm-board-agent">{msg.agent}</span>
                    {msg.channel && <span className="swarm-board-chip">#{msg.channel}</span>}
                    {msg.kind && <span className="swarm-board-chip is-kind">{msg.kind}</span>}
                    <span className="swarm-board-meta">
                      <span className="swarm-board-seq">#{msg.seq}</span>
                      <span className="swarm-board-time">{msg.time}</span>
                    </span>
                  </div>
                  <div className="swarm-board-text">{renderWithMentions(msg.text)}</div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
