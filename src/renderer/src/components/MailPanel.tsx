import '../design/mail-panel.css';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FleacircusApi, FloorManifest } from '../../../shared/ipc.js';
import { formatExactSessionTimestamp, formatSessionTime } from '../../../shared/sessionFormat.js';
import type { AgentRecord, MailRecord } from '../../../shared/types.js';

const SEARCH_DEBOUNCE_MS = 80;
const COLLAPSE_MAX_LINES = 6;
const COLLAPSE_MAX_CHARS = 420;

interface MailPanelProps {
  api: FleacircusApi;
  manifest: FloorManifest | null;
  liveAgents: readonly AgentRecord[];
  skinMap: ReadonlyMap<string, number>;
  mailRefreshKey: string;
  onFocusAgent: (agentId: string) => void;
  onClose: () => void;
}

function resolveBustSrc(
  manifest: FloorManifest | null,
  skin: number | undefined,
): string | undefined {
  if (!manifest || manifest.characters.length === 0 || skin === undefined) return undefined;
  const found =
    manifest.characters.find((c) => c.index === skin) ??
    manifest.characters[skin] ??
    manifest.characters[0];
  return found?.bust;
}

function shouldCollapseBody(body: string): boolean {
  if (body.length > COLLAPSE_MAX_CHARS) return true;
  let newlines = 0;
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 10) {
      newlines++;
      if (newlines >= COLLAPSE_MAX_LINES) return true;
    }
  }
  return false;
}

function previewCollapsedBody(body: string): string {
  const lines = body.split(/\r?\n/);
  const clippedLines =
    lines.length > COLLAPSE_MAX_LINES ? lines.slice(0, COLLAPSE_MAX_LINES).join('\n') : body;
  if (clippedLines.length > COLLAPSE_MAX_CHARS) {
    return `${clippedLines.slice(0, COLLAPSE_MAX_CHARS).trimEnd()}…`;
  }
  return lines.length > COLLAPSE_MAX_LINES ? `${clippedLines}…` : clippedLines;
}

export function MailPanel(props: MailPanelProps) {
  const { api, manifest, liveAgents, skinMap, mailRefreshKey, onFocusAgent, onClose } = props;

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [mails, setMails] = useState<MailRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const searchRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    searchRef.current?.focus();
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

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
    if (!query.trim()) {
      setDebouncedQuery('');
      return;
    }
    const t = setTimeout(() => setDebouncedQuery(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  const liveById = useMemo(() => {
    const map = new Map<string, AgentRecord>();
    for (const a of liveAgents) map.set(a.id, a);
    return map;
  }, [liveAgents]);

  const filterOptions = useMemo(() => {
    return [...liveAgents].sort((a, b) => a.name.localeCompare(b.name));
  }, [liveAgents]);

  const fetchMail = useCallback(async () => {
    try {
      const res = await api.listMail({
        agentId: agentFilter || undefined,
        query: debouncedQuery || undefined,
        limit: 200,
      });
      setMails(res.mails);
      setTotal(res.total);
      setError(null);
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setLoading(false);
    }
  }, [api, agentFilter, debouncedQuery]);

  useEffect(() => {
    void mailRefreshKey;
    void fetchMail();
  }, [fetchMail, mailRefreshKey]);

  const toggleExpanded = useCallback((id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleCopy = useCallback(
    async (mail: MailRecord) => {
      try {
        await api.writeClipboard(mail.body);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        setCopiedId(mail.id);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedId(null);
        }, 1600);
      } catch (ex) {
        setError(ex instanceof Error ? ex.message : String(ex));
      }
    },
    [api],
  );

  const renderParticipant = (id: string) => {
    const live = liveById.get(id);
    if (live) {
      const bust = resolveBustSrc(manifest, skinMap.get(id));
      return (
        <button
          type="button"
          className="mail-participant is-live"
          title={`Jump to ${live.name} (${live.id})`}
          onClick={() => onFocusAgent(live.id)}
        >
          {bust && <img className="mail-bust px" src={bust} alt="" />}
          <span>{live.name}</span>
        </button>
      );
    }
    if (id === 'hub') {
      return <span className="mail-participant is-hub">hub</span>;
    }
    const bust = resolveBustSrc(manifest, skinMap.get(id));
    return (
      <span className="mail-participant is-muted" title={id === 'human' ? 'Operator' : 'Exited'}>
        {bust && <img className="mail-bust px" src={bust} alt="" />}
        <span>{id}</span>
      </span>
    );
  };

  return (
    <section className="mail-panel" aria-label="Inter-agent mail log">
      <header className="mail-header">
        <div className="mail-title-group">
          <h2 className="mail-title">COMMS</h2>
          <span className="mail-subtitle">
            {total > mails.length
              ? `showing ${mails.length} of ${total} messages`
              : `${total} message${total === 1 ? '' : 's'}`}
          </span>
        </div>
        <div className="mail-header-right">
          <button type="button" className="mail-close-btn" onClick={onClose}>
            Esc · Close
          </button>
        </div>
      </header>

      <div className="mail-filter-bar">
        <div className="mail-search-wrap">
          <span className="mail-search-icon" aria-hidden="true">
            ⌕
          </span>
          <input
            ref={searchRef}
            type="text"
            className="mail-search-input"
            placeholder="Search mail body or participant…"
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
          />
          {query && (
            <button
              type="button"
              className="mail-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
        </div>

        <select
          className="mail-agent-select"
          aria-label="Filter by participant"
          value={agentFilter}
          onChange={(ev) => setAgentFilter(ev.target.value)}
        >
          <option value="">All agents</option>
          {filterOptions.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} ({a.id})
            </option>
          ))}
          <option value="hub">hub</option>
          <option value="human">human</option>
        </select>
      </div>

      {error && <div className="mail-error">{error}</div>}

      <div className="mail-list">
        {loading ? (
          <div className="mail-empty">Loading mail log…</div>
        ) : mails.length === 0 ? (
          <div className="mail-empty">
            {debouncedQuery || agentFilter
              ? 'No messages match the current filter.'
              : 'No inter-agent mail yet.'}
          </div>
        ) : (
          mails.map((mail) => {
            const isHubNotice = mail.fromId === 'hub';
            const isUnread = mail.readAt === null;
            const collapsible = shouldCollapseBody(mail.body);
            const expanded = expandedIds.has(mail.id);
            const displayBody =
              collapsible && !expanded ? previewCollapsedBody(mail.body) : mail.body;
            return (
              <article
                key={mail.id}
                className={`mail-row${isHubNotice ? ' is-hub-notice' : ''}${isUnread ? ' is-unread' : ''}`}
              >
                <div className="mail-row-header">
                  <div className="mail-route">
                    {renderParticipant(mail.fromId)}
                    <span className="mail-arrow" aria-hidden="true">
                      →
                    </span>
                    {renderParticipant(mail.toId)}
                    <span className="mail-id">#{mail.id}</span>
                  </div>
                  <div className="mail-meta">
                    {isHubNotice ? (
                      <span className="mail-badge is-notice">hub notice</span>
                    ) : (
                      <span className={`mail-badge is-${mail.kind}`}>{mail.kind}</span>
                    )}
                    {mail.replyTo ? (
                      <span className="mail-badge is-reply">re #{mail.replyTo}</span>
                    ) : null}
                    <span className={`mail-badge ${isUnread ? 'is-unread' : 'is-reply'}`}>
                      {isUnread ? 'unread' : 'read'}
                    </span>
                    <span className="mail-time" title={formatExactSessionTimestamp(mail.createdAt)}>
                      {formatSessionTime(mail.createdAt)}
                    </span>
                    <button
                      type="button"
                      className={`mail-copy-btn${copiedId === mail.id ? ' is-copied' : ''}`}
                      onClick={() => void handleCopy(mail)}
                    >
                      {copiedId === mail.id ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
                <pre className="mail-body">{displayBody}</pre>
                {collapsible && (
                  <button
                    type="button"
                    className="mail-expand-btn"
                    onClick={() => toggleExpanded(mail.id)}
                  >
                    {expanded ? 'Show less' : 'Show more'}
                  </button>
                )}
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
