import '../design/history-panel.css';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FleacircusApi, FloorManifest } from '../../../shared/ipc.js';
import {
  formatExactSessionTimestamp,
  formatSessionDateGroup,
  formatSessionTime,
  formatShortCwd,
} from '../../../shared/sessionFormat.js';
import type { AgentRecord, Engine, SessionRecord } from '../../../shared/types.js';

const SEARCH_DEBOUNCE_MS = 80;

interface HistoryPanelProps {
  api: FleacircusApi;
  manifest: FloorManifest | null;
  liveAgents: readonly AgentRecord[];
  ptydOk: boolean;
  onFocusAgent: (agentId: string) => void;
  onResumedAgent: (agent: AgentRecord) => void;
  onClose: () => void;
}

interface ToastState {
  message: string;
  undo?: { engine: Engine; sessionId: string };
}

function resolveBustSrc(manifest: FloorManifest | null, skin: number | null): string | undefined {
  if (!manifest || manifest.characters.length === 0) return undefined;
  const idx = typeof skin === 'number' && Number.isInteger(skin) && skin >= 0 ? skin : 0;
  const found =
    manifest.characters.find((c) => c.index === idx) ??
    manifest.characters[idx] ??
    manifest.characters[0];
  return found?.bust;
}

export function HistoryPanel(props: HistoryPanelProps) {
  const { api, manifest, liveAgents, ptydOk, onFocusAgent, onResumedAgent, onClose } = props;

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [showLive, setShowLive] = useState(false);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [activeIdx, setActiveIdx] = useState(0);
  const [resumingKey, setResumingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const searchRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((next: ToastState) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(next);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 4500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Autofocus search input on open (mounts freshly on open so `showLive` starts false)
  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  // Debounce search text slightly so rapid typing issues one RPC
  useEffect(() => {
    if (!query.trim()) {
      setDebouncedQuery('');
      return;
    }
    const t = setTimeout(() => setDebouncedQuery(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  // Refresh trigger when live agents enter/exit or change session
  const liveSignature = liveAgents.map((a) => `${a.id}:${a.state}:${a.sessionId ?? ''}`).join('|');

  const fetchSessions = useCallback(async () => {
    try {
      const res = await api.listSessions({
        query: debouncedQuery || undefined,
        includeLive: showLive,
        limit: 200,
      });
      setSessions(res.sessions);
      setTotal(res.total);
      setActiveIdx((prev) =>
        prev >= res.sessions.length ? Math.max(0, res.sessions.length - 1) : prev,
      );
      setError(null);
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setLoading(false);
    }
  }, [api, debouncedQuery, showLive]);

  useEffect(() => {
    void liveSignature;
    void fetchSessions();
  }, [fetchSessions, liveSignature]);

  const handleResume = useCallback(
    async (session: SessionRecord) => {
      if (session.missingCwd || session.nameConflictAgentId || !ptydOk) return;
      if (session.liveAgentId) {
        onFocusAgent(session.liveAgentId);
        return;
      }
      const key = `${session.engine}:${session.sessionId}`;
      setResumingKey(key);
      setError(null);
      try {
        const agent = await api.resumeSession({
          engine: session.engine,
          sessionId: session.sessionId,
        });
        onResumedAgent(agent);
      } catch (ex) {
        setError(ex instanceof Error ? ex.message : String(ex));
      } finally {
        setResumingKey(null);
      }
    },
    [api, onFocusAgent, onResumedAgent, ptydOk],
  );

  const handleCopyId = useCallback(
    async (session: SessionRecord) => {
      try {
        await api.writeClipboard(session.sessionId);
        showToast({
          message: `Copied session ID ${session.sessionId.slice(0, 8)}… (${session.agentName})`,
        });
      } catch (ex) {
        setError(ex instanceof Error ? ex.message : String(ex));
      }
    },
    [api, showToast],
  );

  const handleForget = useCallback(
    async (session: SessionRecord) => {
      try {
        await api.forgetSession({ engine: session.engine, sessionId: session.sessionId });
        setSessions((prev) =>
          prev.filter((s) => !(s.engine === session.engine && s.sessionId === session.sessionId)),
        );
        setTotal((prev) => Math.max(0, prev - 1));
        showToast({
          message: `Hid "${session.title || session.agentName}" from history`,
          undo: { engine: session.engine, sessionId: session.sessionId },
        });
      } catch (ex) {
        setError(ex instanceof Error ? ex.message : String(ex));
      }
    },
    [api, showToast],
  );

  const handleUndoForget = useCallback(
    async (target: { engine: Engine; sessionId: string }) => {
      setToast(null);
      try {
        await api.unforgetSession(target);
        await fetchSessions();
      } catch (ex) {
        setError(ex instanceof Error ? ex.message : String(ex));
      }
    },
    [api, fetchSessions],
  );

  // Keyboard navigation inside History panel (Esc, ArrowUp, ArrowDown, Enter)
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
        return;
      }
      if (sessions.length === 0) return;
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        setActiveIdx((prev) => {
          const next = (prev + 1) % sessions.length;
          rowRefs.current.get(next)?.scrollIntoView({ block: 'nearest' });
          return next;
        });
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        setActiveIdx((prev) => {
          const next = (prev - 1 + sessions.length) % sessions.length;
          rowRefs.current.get(next)?.scrollIntoView({ block: 'nearest' });
          return next;
        });
      } else if (ev.key === 'Enter') {
        const target = sessions[activeIdx];
        if (!target) return;
        // Let explicitly focused buttons handle their own Enter click
        const activeTag = document.activeElement?.tagName;
        if (activeTag === 'BUTTON' || activeTag === 'A') return;
        ev.preventDefault();
        if (target.liveAgentId) {
          onFocusAgent(target.liveAgentId);
        } else if (!target.missingCwd && !target.nameConflictAgentId && ptydOk) {
          void handleResume(target);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIdx, handleResume, onClose, onFocusAgent, ptydOk, sessions]);

  const now = Date.now();
  const searching = debouncedQuery.trim().length > 0;
  let lastGroup: string | null = null;

  return (
    <section className="history-panel" aria-label="Session History">
      <div className="history-header">
        <div className="history-title-group">
          <h2 className="history-title">SERVER ROOM · HISTORY</h2>
          <span className="history-subtitle">
            {total} {searching ? 'matched' : showLive ? 'total' : 'closed'} · {liveAgents.length}{' '}
            live
          </span>
        </div>
        <div className="history-header-right">
          <label
            className="history-live-toggle"
            title="Include currently running agents (search always matches both)"
          >
            <input
              type="checkbox"
              checked={showLive}
              onChange={(ev) => {
                setShowLive(ev.target.checked);
                setActiveIdx(0);
              }}
            />
            <span>Show live ({liveAgents.length})</span>
          </label>
          <button type="button" className="mini-btn" onClick={onClose}>
            ESC
          </button>
        </div>
      </div>

      <div className="history-search-bar">
        <div className="history-search-wrap">
          <span className="history-search-icon" aria-hidden="true">
            ⌕
          </span>
          <input
            ref={searchRef}
            id="history-search"
            type="text"
            className="history-search-input"
            placeholder="Search agent name, session title, prompt, folder, engine, or id…"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(ev) => {
              setQuery(ev.target.value);
              setActiveIdx(0);
            }}
          />
          {query.length > 0 && (
            <button
              type="button"
              className="history-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery('');
                setDebouncedQuery('');
                setActiveIdx(0);
                searchRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="inline-banner err">
          <span>{error}</span>
          <button type="button" className="mini-btn" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="history-list">
        {loading && sessions.length === 0 ? (
          <div className="history-empty">Loading session history…</div>
        ) : sessions.length === 0 ? (
          <div className="history-empty">
            {searching ? (
              <>
                No sessions match <strong>&ldquo;{debouncedQuery}&rdquo;</strong>.
                <br />
                Try searching by agent name, folder, engine (<code>agy</code>, <code>claude</code>,{' '}
                <code>pi</code>, <code>omp</code>, <code>vibe</code>), or prompt text.
              </>
            ) : (
              <>
                No closed sessions recorded yet.
                <br />
                Sessions appear here automatically as soon as an agent completes a turn.
              </>
            )}
          </div>
        ) : (
          sessions.map((s, idx) => {
            const grp = formatSessionDateGroup(s.lastActiveAt, now);
            const showGroupHeader = grp !== lastGroup;
            if (showGroupHeader) lastGroup = grp;

            const key = `${s.engine}:${s.sessionId}`;
            const isSelected = idx === activeIdx;
            const isLive = Boolean(s.liveAgentId);
            const isConflict = Boolean(!isLive && s.nameConflictAgentId);
            const isMissing = Boolean(s.missingCwd);
            const isBusy = resumingKey === key;
            const bustSrc = resolveBustSrc(manifest, s.skin);
            const hasTitle = Boolean(s.title?.trim());
            const line1Text = hasTitle
              ? (s.title as string)
              : s.firstPrompt ||
                `${formatShortCwd(s.cwd)} · ${formatExactSessionTimestamp(s.lastActiveAt)}`;
            const turnsLabel = `${s.turns} turn${s.turns === 1 ? '' : 's'}`;
            const rowTooltip = `${s.cwd}\n${formatExactSessionTimestamp(s.lastActiveAt)} · session ${s.sessionId}`;

            return (
              <div key={key}>
                {showGroupHeader && <div className="history-date-header">{grp}</div>}
                {/* biome-ignore lint/a11y/useKeyWithClickEvents: Keyboard ArrowUp/ArrowDown/Enter is handled centrally while HistoryPanel is open */}
                <div
                  ref={(el) => {
                    if (el) rowRefs.current.set(idx, el);
                    else rowRefs.current.delete(idx);
                  }}
                  data-selected={isSelected || undefined}
                  className={`history-row${isSelected ? ' is-active-row' : ''}${isLive ? ' is-live-row' : ''}${isMissing ? ' is-missing' : ''}`}
                  title={rowTooltip}
                  onMouseEnter={() => {
                    if (activeIdx !== idx) setActiveIdx(idx);
                  }}
                  onClick={() => {
                    if (isLive && s.liveAgentId) {
                      onFocusAgent(s.liveAgentId);
                    } else if (!isMissing && !isConflict && ptydOk) {
                      void handleResume(s);
                    }
                  }}
                >
                  <div className="history-avatar">
                    {bustSrc && <img className="px" src={bustSrc} alt={s.agentName} />}
                    {isLive && (
                      <span
                        className={`history-live-dot ${s.liveAgentState ?? 'idle'}`}
                        title={`Currently live (${s.liveAgentState ?? 'idle'})`}
                      />
                    )}
                  </div>

                  <div className="history-main">
                    <div className="history-line1">
                      <span className="history-agent-name">{s.agentName}</span>
                      {isLive && <span className="history-live-badge">● live</span>}
                      {isConflict && s.nameConflictAgentId && (
                        <button
                          type="button"
                          className="history-collision-pill"
                          title={`Jump to live ${s.agentName}`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            if (s.nameConflictAgentId) onFocusAgent(s.nameConflictAgentId);
                          }}
                        >
                          {s.agentName} is live
                        </button>
                      )}
                      <span
                        className={`history-session-title${hasTitle ? '' : ' is-prompt-fallback'}`}
                      >
                        {line1Text}
                      </span>
                      <span className={`history-engine-badge eng-${s.engine}`}>{s.engine}</span>
                      <span
                        className="history-time"
                        title={formatExactSessionTimestamp(s.lastActiveAt)}
                      >
                        {formatSessionTime(s.lastActiveAt, now)}
                      </span>
                    </div>

                    <div className="history-line2">
                      <span className="history-cwd" title={s.cwd}>
                        {formatShortCwd(s.cwd)}
                      </span>
                      <span className="history-sep">·</span>
                      <span className="history-turns">{turnsLabel}</span>
                      {hasTitle && s.firstPrompt && (
                        <>
                          <span className="history-sep">·</span>
                          <span className="history-prompt">&ldquo;{s.firstPrompt}&rdquo;</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="history-actions">
                    <button
                      type="button"
                      className="history-copy-btn"
                      title={`Copy session ID (${s.sessionId})`}
                      aria-label={`Copy session ID for ${s.agentName}`}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        void handleCopyId(s);
                      }}
                    >
                      ID
                    </button>

                    {isMissing ? (
                      <span className="history-missing-pill">folder missing</span>
                    ) : isLive && s.liveAgentId ? (
                      <button
                        type="button"
                        className="btn-sky"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (s.liveAgentId) onFocusAgent(s.liveAgentId);
                        }}
                      >
                        Focus
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="history-resume-btn"
                        disabled={isConflict || !ptydOk || isBusy}
                        title={
                          isConflict
                            ? `${s.agentName} is currently live — close ${s.agentName} first or copy ID`
                            : !ptydOk
                              ? 'ptyd offline'
                              : `Resume ${s.agentName} (${s.engine})`
                        }
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void handleResume(s);
                        }}
                      >
                        {isBusy ? 'Resuming…' : 'Resume'}
                      </button>
                    )}

                    {!isLive && (
                      <button
                        type="button"
                        className="history-forget-btn"
                        title="Forget session from history (keeps CLI files on disk)"
                        aria-label={`Forget ${s.agentName} session`}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void handleForget(s);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {toast && (
        <output className="history-toast">
          <span>{toast.message}</span>
          {toast.undo && (
            <button
              type="button"
              className="mini-btn active"
              onClick={() => {
                if (toast.undo) void handleUndoForget(toast.undo);
              }}
            >
              Undo
            </button>
          )}
        </output>
      )}

      <div className="history-footer">
        <span>
          {total > sessions.length
            ? `Showing ${sessions.length} of ${total}, refine the search`
            : searching
              ? `${sessions.length} match${sessions.length === 1 ? '' : 'es'} across closed & live sessions`
              : showLive
                ? `Showing ${sessions.length} sessions`
                : `Showing ${sessions.length} closed session${sessions.length === 1 ? '' : 's'} · Search also matches live agents`}
        </span>
        <span>
          <span className="history-kbd">↑↓</span> select ·{' '}
          <span className="history-kbd">Enter</span> resume ·{' '}
          <span className="history-kbd">Alt+0</span> toggle ·{' '}
          <span className="history-kbd">Esc</span> close
        </span>
      </div>
    </section>
  );
}
