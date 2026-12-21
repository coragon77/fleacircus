import { useCallback, useEffect, useState } from 'react';
import type { AgentExitedRecord, FloorManifest } from '../../../shared/ipc.js';
import type { AgentRecord } from '../../../shared/types.js';
import type { TerminalPool } from './TerminalPool.js';

interface ChatTabProps {
  visible: boolean;
  manifest: FloorManifest | null;
  agent: AgentRecord | null;
  exitedAgent: AgentExitedRecord | null;
  waitingOnNames?: readonly string[];
  skinIdx: number;
  detachError: string | null;
  pool: TerminalPool;
  onDetach: (id: string) => void;
  onReattach: (id: string) => void;
  onKill: (id: string) => void;
  onDismissWaiting?: (id: string) => void;
  onDismissExited: (id: string) => void;
  onClearDetachError: (id: string) => void;
  onOpenSpawn: () => void;
}

function basename(p: string): string {
  const parts = p.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || p;
}

export function ChatTab(props: ChatTabProps) {
  const {
    visible,
    manifest,
    agent,
    exitedAgent,
    waitingOnNames = [],
    skinIdx,
    detachError,
    pool,
    onDetach,
    onReattach,
    onKill,
    onDismissWaiting,
    onDismissExited,
    onClearDetachError,
    onOpenSpawn,
  } = props;

  const [hostEl, setHostElState] = useState<HTMLDivElement | null>(null);
  const [confirmKillId, setConfirmKillId] = useState<string | null>(null);
  const active = agent ?? exitedAgent;
  const activeId = active?.id ?? null;
  const isDetached = Boolean(agent?.detached);
  const isExited = !agent && Boolean(exitedAgent);

  // Callback ref guarantees TerminalPool + ResizeObserver re-attach whenever the host div mounts
  const setHostEl = useCallback(
    (el: HTMLDivElement | null) => {
      setHostElState(el);
      pool.mountHost(el);
    },
    [pool],
  );

  // Keep active slot synced + visibility toggled (bounded LRU WebGL pool)
  useEffect(() => {
    if (!visible || !activeId || !hostEl) {
      pool.setVisible(null);
      return;
    }
    pool.ensureSlot(activeId, {
      detachedToKitty: isDetached,
      exited: isExited,
    });
    pool.setVisible(activeId);
    if (!isExited && !isDetached) {
      pool.focusVisible();
    }
  }, [visible, activeId, isDetached, isExited, pool, hostEl]);

  // Debounced ResizeObserver for crisp xterm fit + PTY resize
  useEffect(() => {
    if (!hostEl) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        pool.fitVisible(false);
      }, 50);
    });
    ro.observe(hostEl);
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
    };
  }, [pool, hostEl]);

  if (!active) {
    return (
      <div className="chat-wrap" style={{ display: visible ? 'flex' : 'none' }}>
        <div className="empty-state">
          <div>No agents running on the floor yet.</div>
          <button type="button" className="btn-accent" onClick={onOpenSpawn}>
            + Hire Agent
          </button>
        </div>
      </div>
    );
  }

  const deskLabel = manifest?.desks[active.seat]?.label ?? `Seat ${active.seat}`;
  const bustSrc = manifest?.characters[skinIdx]?.bust;
  const sessionLabel = active.sessionTitle?.trim() || null;

  return (
    <div className="chat-wrap" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="agent-header">
        <div className="agent-header-meta">
          {bustSrc && <img className="agent-bust px" src={bustSrc} alt={active.name} />}
          <div className="agent-header-text">
            <div className="agent-title-line">
              <span>{active.name}</span>
              <span className="engine-badge">{active.engine}</span>
              {!isExited &&
                agent?.state === 'waiting' &&
                (agent.atPrompt && onDismissWaiting ? (
                  <button
                    type="button"
                    className="chat-status-pill is-waiting is-dismissible"
                    title="Click to dismiss waiting mark (mark idle)"
                    onClick={() => onDismissWaiting(agent.id)}
                  >
                    ! waiting ×
                  </button>
                ) : (
                  <span className="chat-status-pill is-waiting">
                    ! {agent.atPrompt ? 'waiting' : 'blocked'}
                  </span>
                ))}
              {!isExited && agent?.state === 'idle' && agent.backgroundActive && (
                <span className="chat-status-pill is-background">running in background</span>
              )}
              {!isExited && agent?.state === 'idle' && waitingOnNames.length > 0 && (
                <span className="chat-status-pill is-peer">
                  waiting on {waitingOnNames[0]}
                  {waitingOnNames.length > 1 ? ` +${waitingOnNames.length - 1}` : ''}
                </span>
              )}
              {!isExited && agent?.detached && (
                <span className="chat-status-pill is-kitty">in kitty</span>
              )}
            </div>
            <div className="agent-sub-line">
              {deskLabel} · {basename(active.cwd)}
              {sessionLabel && (
                <>
                  {' · '}
                  <span className="agent-session-title" title={sessionLabel}>
                    {sessionLabel}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
        {!isExited && agent && (
          <div className="agent-actions">
            {agent.detached ? (
              <button type="button" className="btn-sky" onClick={() => onReattach(agent.id)}>
                Reattach
              </button>
            ) : (
              <button type="button" className="btn-sky" onClick={() => onDetach(agent.id)}>
                Detach to Kitty ↗
              </button>
            )}
            {confirmKillId === agent.id ? (
              <button
                type="button"
                className="btn-coral"
                onClick={() => {
                  setConfirmKillId(null);
                  onKill(agent.id);
                }}
              >
                Confirm Retire
              </button>
            ) : (
              <button
                type="button"
                className="btn-sec"
                onClick={() => {
                  if (
                    agent.state === 'working' ||
                    (agent.state === 'waiting' && !agent.atPrompt) ||
                    Boolean(agent.backgroundActive)
                  ) {
                    setConfirmKillId(agent.id);
                  } else {
                    onKill(agent.id);
                  }
                }}
              >
                Retire
              </button>
            )}
          </div>
        )}
      </div>

      {detachError && (
        <div className="inline-banner err">
          <span>Kitty detach failed: {detachError}</span>
          <button type="button" className="mini-btn" onClick={() => onClearDetachError(active.id)}>
            Dismiss
          </button>
        </div>
      )}

      {isExited && exitedAgent && (
        <div className="inline-banner exited">
          <span>
            Session exited (
            {exitedAgent.exitCode !== null ? `code ${exitedAgent.exitCode}` : 'terminated'}) —
            output preserved read-only
          </span>
          <button
            type="button"
            className="mini-btn"
            onClick={() => onDismissExited(exitedAgent.id)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="term-host-wrap">
        <div ref={setHostEl} style={{ width: '100%', height: '100%' }} />
        {!isExited && agent?.detached && (
          <div className="detached-overlay">
            {manifest && (
              <img
                className="px"
                src={manifest.props.kittyCat.src}
                alt="Kitty"
                style={{
                  width: manifest.props.kittyCat.frameW * 3,
                  height: manifest.props.kittyCat.frameH * 3,
                  objectFit: 'cover',
                  objectPosition: '0 0',
                }}
              />
            )}
            <h3>{agent.name} is live in Kitty</h3>
            <p>
              Keyboard input and resize are owned by your external Kitty window so both terminals
              never fight. Reattach any time without restarting the session.
            </p>
            <button type="button" className="btn-sky" onClick={() => onReattach(agent.id)}>
              Reattach to Chat
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
