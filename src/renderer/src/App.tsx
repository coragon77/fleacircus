import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { FleacircusApi, FloorManifest, SpawnAgentParams } from '../../shared/ipc.js';
import type { AgentRecord, SwarmWorkerRecord } from '../../shared/types.js';
import { AgentBar, sortAgentsForBar } from './components/AgentBar.js';
import { ChatTab } from './components/ChatTab.js';
import { HistoryPanel } from './components/HistoryPanel.js';
import { MailPanel } from './components/MailPanel.js';
import { SettingsPanel } from './components/SettingsPanel.js';
import { SpawnModal } from './components/SpawnModal.js';
import { SwarmViewerPanel } from './components/SwarmViewerPanel.js';
import { TerminalPool } from './components/TerminalPool.js';
import { formatDroneSummaryCount } from './components/droneLabels.js';
import { OfficeFloor } from './scene/OfficeFloor.js';
import { allocateSwarmSeats } from './scene/swarmSeats.js';
import {
  type HarnessSettings,
  loadHarnessSettings,
  resolveSwarmDeskLabel,
  saveHarnessSettings,
} from './state/settings.js';
import {
  type ShiftMode,
  assignSkinIndices,
  createInitialState,
  reduceCockpit,
} from './state/store.js';

declare global {
  interface Window {
    fleacircus: FleacircusApi;
  }
}

const LS_SHIFT = 'fleacircus.shift';
const LS_SKIN_PREFS = 'fleacircus.skinPrefs';
const LS_FLOOR_WIDTH = 'fleacircus.floorWidth';
const DEFAULT_FLOOR_WIDTH = 1504;
const MIN_FLOOR_WIDTH = 512;
const MIN_RIGHT_WIDTH = 420;
const RESIZER_WIDTH = 6;
const SNAP_3X_THRESHOLD = 14;
const EMPTY_SWARM_WORKERS: readonly SwarmWorkerRecord[] = [];
const EMPTY_SWARM_SEAT_MAP = new Map<string, number>();
const EMPTY_SWARM_OVERFLOW: Readonly<Record<string, number>> = {};

function loadFloorWidth(): number | null {
  try {
    const raw = localStorage.getItem(LS_FLOOR_WIDTH);
    if (!raw) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < MIN_FLOOR_WIDTH) return null;
    return Math.round(n);
  } catch {
    return null;
  }
}

function saveFloorWidth(width: number | null): void {
  try {
    if (width === null) localStorage.removeItem(LS_FLOOR_WIDTH);
    else localStorage.setItem(LS_FLOOR_WIDTH, String(Math.round(width)));
  } catch {
    /* ignore */
  }
}

function loadSkinPrefs(): Record<string, number> {
  try {
    const raw = localStorage.getItem(LS_SKIN_PREFS);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveSkinPrefs(prefs: Record<string, number>): void {
  try {
    localStorage.setItem(LS_SKIN_PREFS, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

export function App() {
  const api = window.fleacircus;
  const savedShift =
    (localStorage.getItem(LS_SHIFT) as ShiftMode | null) === 'night' ? 'night' : 'day';
  const [state, dispatch] = useReducer(reduceCockpit, savedShift, createInitialState);
  const [manifest, setManifest] = useState<FloorManifest | null>(null);
  const [spawnSeat, setSpawnSeat] = useState<number | null | false>(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<HarnessSettings>(() => loadHarnessSettings());
  const [hoveredAgentId, setHoveredAgentId] = useState<string | null>(null);
  const [hoveredSwarmWorkerId, setHoveredSwarmWorkerId] = useState<string | null>(null);
  const [skinPrefs, setSkinPrefs] = useState<Record<string, number>>(() => loadSkinPrefs());
  const [floorWidth, setFloorWidth] = useState<number | null>(() => loadFloorWidth());
  const [isResizing, setIsResizing] = useState(false);
  const [splitWidth, setSplitWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 2560,
  );
  const splitRef = useRef<HTMLElement | null>(null);
  const floorWidthRef = useRef<number | null>(floorWidth);
  floorWidthRef.current = floorWidth;

  useEffect(() => {
    const el = splitRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0) setSplitWidth(el.clientWidth);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const maxFloorWidth = Math.max(
    MIN_FLOOR_WIDTH,
    Math.min(DEFAULT_FLOOR_WIDTH, splitWidth - MIN_RIGHT_WIDTH - RESIZER_WIDTH),
  );
  const effectiveFloorWidth =
    floorWidth === null ? null : Math.min(maxFloorWidth, Math.max(MIN_FLOOR_WIDTH, floorWidth));

  const clampAndSnapFloorWidth = useCallback(
    (rawWidth: number): number => {
      const clamped = Math.min(maxFloorWidth, Math.max(MIN_FLOOR_WIDTH, Math.round(rawWidth)));
      if (
        maxFloorWidth >= DEFAULT_FLOOR_WIDTH &&
        Math.abs(clamped - DEFAULT_FLOOR_WIDTH) <= SNAP_3X_THRESHOLD
      ) {
        return DEFAULT_FLOOR_WIDTH;
      }
      return clamped;
    },
    [maxFloorWidth],
  );

  const handleResizerPointerDown = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    setIsResizing(true);
  }, []);

  const handleResizerPointerMove = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      if (!isResizing || !splitRef.current) return;
      const rect = splitRef.current.getBoundingClientRect();
      const next = clampAndSnapFloorWidth(ev.clientX - rect.left - RESIZER_WIDTH / 2);
      setFloorWidth(next);
    },
    [isResizing, clampAndSnapFloorWidth],
  );

  const finishResize = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      if (!isResizing) return;
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
      setIsResizing(false);
      const finalW = floorWidthRef.current;
      if (finalW === DEFAULT_FLOOR_WIDTH) {
        setFloorWidth(null);
        saveFloorWidth(null);
      } else {
        saveFloorWidth(finalW);
      }
    },
    [isResizing],
  );

  const resetFloorWidth = useCallback(() => {
    setFloorWidth(null);
    saveFloorWidth(null);
  }, []);

  const handleResizerKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLDivElement>) => {
      const current =
        effectiveFloorWidth ??
        Math.min(
          maxFloorWidth,
          splitWidth >= 2000 ? DEFAULT_FLOOR_WIDTH : Math.round(splitWidth * 0.58),
        );
      const step = ev.shiftKey ? 80 : 24;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        const next = clampAndSnapFloorWidth(current - step);
        setFloorWidth(next);
        saveFloorWidth(next);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        const next = clampAndSnapFloorWidth(current + step);
        setFloorWidth(next === DEFAULT_FLOOR_WIDTH ? null : next);
        saveFloorWidth(next === DEFAULT_FLOOR_WIDTH ? null : next);
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        setFloorWidth(MIN_FLOOR_WIDTH);
        saveFloorWidth(MIN_FLOOR_WIDTH);
      } else if (ev.key === 'End' || ev.key === 'Enter' || ev.key === '0') {
        ev.preventDefault();
        resetFloorWidth();
      }
    },
    [effectiveFloorWidth, maxFloorWidth, splitWidth, clampAndSnapFloorWidth, resetFloorWidth],
  );

  const poolRef = useRef<TerminalPool | null>(null);
  if (!poolRef.current) {
    poolRef.current = new TerminalPool(api);
  }
  const pool = poolRef.current;

  // Load generated LimeZu floor_manifest.json once
  useEffect(() => {
    void fetch('./floor_manifest.json')
      .then((r) => r.json() as Promise<FloorManifest>)
      .then(setManifest)
      .catch((err) => console.error('[fleacircus] failed to load floor_manifest.json:', err));
  }, []);

  // Wire hub & PTY IPC subscriptions
  useEffect(() => {
    const offHub = api.onHubEvent((msg) => {
      if (msg.type === 'agent.exited') {
        if (retiringRef.current.delete(msg.agent.id)) {
          pool.disposeSlot(msg.agent.id);
        } else {
          pool.markExited(msg.agent.id);
        }
      } else if (msg.type === 'agent.updated' && msg.agent.detached) {
        pool.markDetachedToKitty(msg.agent.id);
      }
      dispatch({ type: 'hub', msg });
    });
    const offPty = api.onPtyEvent((msg) => {
      pool.handlePtyEvent(msg);
    });
    void api
      .getSnapshot()
      .then((snapshot) => dispatch({ type: 'hub', msg: { type: 'snapshot', snapshot } }))
      .catch(() => dispatch({ type: 'hub', msg: { type: 'disconnected' } }));
    return () => {
      offHub();
      offPty();
      pool.disposeAll();
    };
  }, [api, pool]);

  const sortedAgents = useMemo(() => sortAgentsForBar(state.agents), [state.agents]);

  // ESC closes SpawnModal cleanly
  useEffect(() => {
    if (spawnSeat === false) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setSpawnSeat(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [spawnSeat]);

  const toggleHistory = useCallback(() => {
    setHistoryOpen((prev) => {
      const next = !prev;
      if (next) {
        setMailOpen(false);
        setSettingsOpen(false);
        dispatch({ type: 'selectSwarmWorker', workerId: null });
      }
      return next;
    });
  }, []);

  const toggleMail = useCallback(() => {
    setMailOpen((prev) => {
      const next = !prev;
      if (next) {
        setHistoryOpen(false);
        setSettingsOpen(false);
        dispatch({ type: 'selectSwarmWorker', workerId: null });
      }
      return next;
    });
  }, []);

  const toggleSettings = useCallback(() => {
    setSettingsOpen((prev) => {
      const next = !prev;
      if (next) {
        setHistoryOpen(false);
        setMailOpen(false);
        dispatch({ type: 'selectSwarmWorker', workerId: null });
      }
      return next;
    });
  }, []);

  const updateSettings = useCallback((patch: Partial<HarnessSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveHarnessSettings(next);
      return next;
    });
  }, []);

  // Alt+0 toggles Session History; Alt+1..Alt+9 quick-switches to agent 1..9 in Chat (ignored while SpawnModal is open)
  useEffect(() => {
    if (spawnSeat !== false) return;
    const onKey = (ev: KeyboardEvent) => {
      if (
        !ev.altKey ||
        ev.ctrlKey ||
        ev.metaKey ||
        ev.shiftKey ||
        ev.isComposing ||
        ev.getModifierState('AltGraph')
      ) {
        return;
      }
      if (ev.key === '0') {
        ev.preventDefault();
        ev.stopPropagation();
        toggleHistory();
        return;
      }
      if (!/^[1-9]$/.test(ev.key)) return;
      const target = sortedAgents[Number(ev.key) - 1];
      if (!target) return;
      ev.preventDefault();
      ev.stopPropagation();
      setHistoryOpen(false);
      setMailOpen(false);
      setSettingsOpen(false);
      dispatch({ type: 'selectAgent', agentId: target.id });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [spawnSeat, sortedAgents, toggleHistory]);

  const prevSkinsRef = useRef<Map<string, number>>(new Map());
  const prevSwarmSeatsRef = useRef<Map<string, number>>(new Map());
  const syncedSkinsRef = useRef<Set<string>>(new Set());
  const retiringRef = useRef<Set<string>>(new Set());
  const pinnedSkins = useMemo(() => {
    const out: Record<string, number> = {};
    for (const a of state.agents) {
      if (typeof a.skin === 'number' && Number.isInteger(a.skin)) out[a.id] = a.skin;
    }
    for (const a of Object.values(state.exitedAgents)) {
      if (!(a.id in out) && typeof a.skin === 'number' && Number.isInteger(a.skin)) {
        out[a.id] = a.skin;
      }
    }
    return out;
  }, [state.agents, state.exitedAgents]);

  const skinMap = useMemo(() => {
    if (!manifest) return new Map<string, number>();
    const ids = [...state.agents.map((a) => a.id), ...Object.keys(state.exitedAgents)];
    const next = assignSkinIndices(
      ids,
      manifest.characters,
      prevSkinsRef.current,
      skinPrefs,
      pinnedSkins,
    );
    prevSkinsRef.current = next;
    return next;
  }, [state.agents, state.exitedAgents, manifest, skinPrefs, pinnedSkins]);

  // One-time backfill for legacy pre-migration rows (skin === null in SQLite): persist the
  // resolved face (including any prior localStorage pick) to hub so it survives all restarts.
  useEffect(() => {
    if (!manifest || !state.hubConnected) return;
    for (const ag of state.agents) {
      if (typeof ag.skin === 'number' && Number.isInteger(ag.skin)) {
        syncedSkinsRef.current.add(ag.id);
        continue;
      }
      if (syncedSkinsRef.current.has(ag.id)) continue;
      const resolved = skinMap.get(ag.id);
      if (resolved === undefined) continue;
      syncedSkinsRef.current.add(ag.id);
      void api.setAgentSkin(ag.id, resolved, true).catch(() => {
        syncedSkinsRef.current.delete(ag.id);
      });
    }
  }, [api, manifest, state.hubConnected, state.agents, skinMap]);

  const swarmAllocation = useMemo(
    () =>
      settings.fullSwarmViz
        ? allocateSwarmSeats(state.agents, state.swarmWorkers, prevSwarmSeatsRef.current)
        : { seatByWorkerId: EMPTY_SWARM_SEAT_MAP, overflowByParent: EMPTY_SWARM_OVERFLOW },
    [settings.fullSwarmViz, state.agents, state.swarmWorkers],
  );
  useEffect(() => {
    if (settings.fullSwarmViz) {
      prevSwarmSeatsRef.current = swarmAllocation.seatByWorkerId;
    }
  }, [settings.fullSwarmViz, swarmAllocation.seatByWorkerId]);

  const selectedSwarmWorker = state.selectedSwarmWorkerId
    ? (state.swarmWorkers.find((w) => w.id === state.selectedSwarmWorkerId) ?? null)
    : null;
  const selectedSwarmSeat = selectedSwarmWorker
    ? swarmAllocation.seatByWorkerId.get(selectedSwarmWorker.id)
    : undefined;
  const selectedSwarmDeskLabel = resolveSwarmDeskLabel(
    settings.fullSwarmViz,
    selectedSwarmSeat,
    manifest?.desks,
  );

  const selectedLive = state.agents.find((a) => a.id === state.selectedAgentId) ?? null;
  const selectedExited =
    !selectedLive && state.selectedAgentId
      ? (state.exitedAgents[state.selectedAgentId] ?? null)
      : null;

  const ptydOk = Boolean(state.hubConnected && state.health?.ptydConnected);

  const workingCount = state.agents.filter((a) => a.state === 'working').length;
  const bgCount = state.agents.filter((a) => a.state === 'idle' && a.backgroundActive).length;
  const waitingCount = state.agents.filter((a) => a.state === 'waiting').length;
  const idleCount = state.agents.filter((a) => a.state === 'idle' && !a.backgroundActive).length;
  const detachedCount = state.agents.filter((a) => a.detached).length;
  const droneSummaryCount = formatDroneSummaryCount(state.swarmWorkers);
  const totalUnread = useMemo(() => {
    let sum = 0;
    for (const a of state.agents) sum += state.unreadByAgent[a.id] ?? 0;
    return sum;
  }, [state.agents, state.unreadByAgent]);
  const mailRefreshKey = useMemo(
    () => `${state.lastMailEvent?.seq ?? 0}:${JSON.stringify(state.unreadByAgent)}`,
    [state.lastMailEvent?.seq, state.unreadByAgent],
  );

  const toggleShift = () => {
    const next: ShiftMode = state.shift === 'day' ? 'night' : 'day';
    localStorage.setItem(LS_SHIFT, next);
    dispatch({ type: 'setShift', shift: next });
  };

  const handleSpawn = async (params: SpawnAgentParams, skinIndex?: number) => {
    const agent = await api.spawnAgent(
      skinIndex !== undefined && params.skin === undefined
        ? { ...params, skin: skinIndex }
        : params,
    );
    const chosenSkin = typeof agent.skin === 'number' ? agent.skin : skinIndex;
    if (chosenSkin !== undefined) {
      setSkinPrefs((prev) => {
        const next = { ...prev, [agent.id]: chosenSkin };
        saveSkinPrefs(next);
        return next;
      });
    }
    // Dispose any stale read-only exited slot for the same id before switching to live PTY
    pool.disposeSlot(agent.id);
    setHistoryOpen(false);
    setMailOpen(false);
    setSettingsOpen(false);
    dispatch({ type: 'hub', msg: { type: 'agent.updated', agent } });
    dispatch({ type: 'selectAgent', agentId: agent.id });
  };

  const handleResumedAgent = useCallback(
    (agent: AgentRecord) => {
      if (typeof agent.skin === 'number') {
        setSkinPrefs((prev) => {
          const next = { ...prev, [agent.id]: agent.skin as number };
          saveSkinPrefs(next);
          return next;
        });
      }
      pool.disposeSlot(agent.id);
      setHistoryOpen(false);
      setMailOpen(false);
      setSettingsOpen(false);
      dispatch({ type: 'hub', msg: { type: 'agent.updated', agent } });
      dispatch({ type: 'selectAgent', agentId: agent.id });
    },
    [pool],
  );

  const handleDetach = async (id: string) => {
    dispatch({ type: 'clearDetachError', agentId: id });
    try {
      await api.detachAgent(id);
    } catch (ex) {
      dispatch({
        type: 'setDetachError',
        agentId: id,
        error: ex instanceof Error ? ex.message : String(ex),
      });
    }
  };

  const handleReattach = async (id: string) => {
    try {
      await api.reattachAgent(id);
    } catch (ex) {
      dispatch({
        type: 'setDetachError',
        agentId: id,
        error: ex instanceof Error ? ex.message : String(ex),
      });
    }
  };

  const handleKill = async (id: string) => {
    retiringRef.current.add(id);
    dispatch({ type: 'markRetiring', agentId: id });
    try {
      await api.killAgent(id);
    } catch (ex) {
      retiringRef.current.delete(id);
      dispatch({ type: 'clearRetiring', agentId: id });
      dispatch({
        type: 'setDetachError',
        agentId: id,
        error: ex instanceof Error ? ex.message : String(ex),
      });
    }
  };

  const displayedFloorWidth =
    effectiveFloorWidth ??
    Math.min(
      maxFloorWidth,
      splitWidth >= 2000 ? DEFAULT_FLOOR_WIDTH : Math.round(splitWidth * 0.58),
    );

  return (
    <div className={`app${isResizing ? ' is-resizing' : ''}`}>
      <header className="topbar">
        <div className="brand-group">
          <div className="logo">FLEACIRCUS</div>
          <div className="status-pills">
            <span className={state.hubConnected ? 'ok' : 'bad'}>
              {state.hubConnected ? 'hub:ok' : 'hub:offline'}
            </span>
            <span>·</span>
            <span className={ptydOk ? 'ok' : 'bad'}>{ptydOk ? 'ptyd:ok' : 'ptyd:offline'}</span>
            {!state.hubConnected && (
              <button type="button" className="mini-btn" onClick={() => void api.restartHub()}>
                Restart Hub
              </button>
            )}
            <span>
              · {state.agents.length} agent{state.agents.length === 1 ? '' : 's'}
              {droneSummaryCount ? ` ${droneSummaryCount}` : ''} · 18 desks
            </span>
          </div>
        </div>

        <div className="top-right">
          <button type="button" className="btn-sec" onClick={toggleShift}>
            {state.shift === 'day' ? '☾ Night Shift' : '☀ Day Shift'}
          </button>
          <button
            type="button"
            className={`btn-sec topbar-mail-btn${mailOpen ? ' is-active' : ''}`}
            disabled={!state.hubConnected}
            title="Inter-agent mail log"
            onClick={toggleMail}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect
                x="1.75"
                y="3.25"
                width="12.5"
                height="9.5"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <path
                d="M2.25 4.25L8 8.75l5.75-4.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>Mail</span>
            {totalUnread > 0 && (
              <span className="topbar-mail-badge" aria-label={`${totalUnread} unread mail`}>
                {totalUnread}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`btn-sec topbar-history-btn${historyOpen ? ' is-active' : ''}`}
            disabled={!state.hubConnected}
            title="Alt+0 · or click the Server Room"
            onClick={toggleHistory}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.6" />
              <path
                d="M8 4.5V8l2.5 1.5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>History</span>
          </button>
          <button
            type="button"
            className={`btn-sec topbar-settings-btn${settingsOpen ? ' is-active' : ''}`}
            title="Harness settings"
            aria-pressed={settingsOpen}
            onClick={toggleSettings}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M6.8 1.75h2.4l.38 1.82c.44.14.86.34 1.24.6l1.73-.64 1.2 2.08-1.35 1.21a5.4 5.4 0 0 1 0 1.44l1.35 1.21-1.2 2.08-1.73-.64c-.38.26-.8.46-1.24.6L9.2 14.25H6.8l-.38-1.82a5.2 5.2 0 0 1-1.24-.6l-1.73.64-1.2-2.08L3.6 9.18a5.4 5.4 0 0 1 0-1.44L2.25 6.53l1.2-2.08 1.73.64c.38-.26.8-.46 1.24-.6l.38-1.82Z"
                stroke="currentColor"
                strokeWidth="1.45"
                strokeLinejoin="round"
              />
              <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.45" />
            </svg>
            <span>Settings</span>
          </button>
          <button
            type="button"
            className="btn-accent"
            disabled={!ptydOk}
            onClick={() => setSpawnSeat(null)}
          >
            + Hire Agent
          </button>
        </div>
      </header>

      <main
        ref={splitRef}
        className="split"
        style={
          effectiveFloorWidth !== null
            ? { gridTemplateColumns: `${effectiveFloorWidth}px ${RESIZER_WIDTH}px minmax(0, 1fr)` }
            : undefined
        }
      >
        <section className="floor-half">
          {manifest ? (
            <OfficeFloor
              manifest={manifest}
              agents={state.agents}
              skinMap={skinMap}
              selectedAgentId={state.selectedAgentId}
              hoveredAgentId={hoveredAgentId}
              hoveredSwarmWorkerId={settings.fullSwarmViz ? hoveredSwarmWorkerId : null}
              shift={state.shift}
              hubOk={ptydOk}
              hubHydrated={state.hubHydrated}
              lastMailEvent={state.lastMailEvent}
              recentMailEvents={state.recentMailEvents}
              onSelectAgent={(id) => {
                setHistoryOpen(false);
                setMailOpen(false);
                setSettingsOpen(false);
                dispatch({ type: 'selectAgent', agentId: id });
              }}
              onClickEmptyDesk={(seat) => {
                if (ptydOk) setSpawnSeat(seat);
              }}
              onClickServerRoom={() => {
                if (state.hubConnected) toggleHistory();
              }}
              onRequestSeat={(agentId, seat) => {
                void api.setAgentSeat(agentId, seat).catch(() => {
                  /* hub authoritative seat wins on race or disconnect */
                });
              }}
              swarmWorkers={settings.fullSwarmViz ? state.swarmWorkers : EMPTY_SWARM_WORKERS}
              swarmSeatMap={
                settings.fullSwarmViz ? swarmAllocation.seatByWorkerId : EMPTY_SWARM_SEAT_MAP
              }
              selectedSwarmWorkerId={
                settings.fullSwarmViz ? (selectedSwarmWorker?.id ?? null) : null
              }
              onSelectSwarmWorker={(workerId) => {
                setHistoryOpen(false);
                setMailOpen(false);
                setSettingsOpen(false);
                dispatch({ type: 'selectSwarmWorker', workerId });
              }}
            />
          ) : (
            <div className="empty-state">Loading LimeZu floor assets…</div>
          )}

          <footer className="floor-ticker">
            <span className="ticker-msg">{state.tickerText}</span>
            <span className="ticker-counts">
              <strong>{workingCount}</strong> working
              {bgCount > 0 && (
                <>
                  {' · '}
                  <strong>{bgCount}</strong> bg
                </>
              )}{' '}
              · <strong>{waitingCount}</strong> waiting · <strong>{idleCount}</strong> idle ·{' '}
              <strong>{detachedCount}</strong> kitty
              {droneSummaryCount && (
                <>
                  {' · '}
                  <strong>{droneSummaryCount}</strong>
                </>
              )}
            </span>
          </footer>
        </section>

        {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA Window Splitter needs an interactive separator with grip/badge children */}
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize floor and chat panes (double-click to reset)"
          aria-valuemin={MIN_FLOOR_WIDTH}
          aria-valuemax={maxFloorWidth}
          aria-valuenow={displayedFloorWidth}
          title="Drag to resize floor · Double-click to reset to 3×"
          className={`split-resizer${isResizing ? ' is-dragging' : ''}`}
          onPointerDown={handleResizerPointerDown}
          onPointerMove={handleResizerPointerMove}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onDoubleClick={resetFloorWidth}
          onKeyDown={handleResizerKeyDown}
        >
          <span className="split-resizer-grip" aria-hidden="true" />
          {isResizing && (
            <span className="split-resizer-badge" aria-live="polite">
              {displayedFloorWidth}px
              {displayedFloorWidth === DEFAULT_FLOOR_WIDTH ? ' · 3×' : ''}
            </span>
          )}
        </div>

        <section className="right-half">
          <AgentBar
            agents={sortedAgents}
            manifest={manifest}
            skinMap={skinMap}
            selectedAgentId={historyOpen || mailOpen || settingsOpen ? null : state.selectedAgentId}
            unreadByAgent={state.unreadByAgent}
            onSelectAgent={(agentId) => {
              setHistoryOpen(false);
              setMailOpen(false);
              setSettingsOpen(false);
              dispatch({ type: 'selectAgent', agentId });
            }}
            onDismissWaiting={(agentId) => {
              void api.dismissWaiting(agentId).catch(() => {
                /* ignore if hub disconnected */
              });
            }}
            onHoverAgent={setHoveredAgentId}
            swarmWorkers={state.swarmWorkers}
            selectedSwarmWorkerId={
              historyOpen || mailOpen || settingsOpen ? null : (selectedSwarmWorker?.id ?? null)
            }
            overflowByParent={swarmAllocation.overflowByParent}
            onSelectSwarmWorker={(workerId) => {
              setHistoryOpen(false);
              setMailOpen(false);
              setSettingsOpen(false);
              dispatch({ type: 'selectSwarmWorker', workerId });
            }}
            onHoverSwarmWorker={setHoveredSwarmWorkerId}
          />

          <div className="tab-body">
            <ChatTab
              visible={!historyOpen && !mailOpen && !settingsOpen && !selectedSwarmWorker}
              manifest={manifest}
              agent={selectedLive}
              exitedAgent={selectedExited}
              waitingOnNames={
                selectedLive
                  ? (selectedLive.waitingOn ?? [])
                      .map((id) => state.agents.find((a) => a.id === id)?.name)
                      .filter((name): name is string => Boolean(name))
                  : []
              }
              skinIdx={state.selectedAgentId ? (skinMap.get(state.selectedAgentId) ?? 0) : 0}
              detachError={
                state.selectedAgentId ? (state.detachErrors[state.selectedAgentId] ?? null) : null
              }
              pool={pool}
              onDetach={(id) => void handleDetach(id)}
              onReattach={(id) => void handleReattach(id)}
              onKill={(id) => void handleKill(id)}
              onDismissWaiting={(id) => {
                void api.dismissWaiting(id).catch(() => {
                  /* ignore if hub disconnected */
                });
              }}
              onDismissExited={(id) => {
                pool.disposeSlot(id);
                dispatch({ type: 'dismissExited', agentId: id });
              }}
              onClearDetachError={(id) => dispatch({ type: 'clearDetachError', agentId: id })}
              onOpenSpawn={() => setSpawnSeat(null)}
            />
            {historyOpen && (
              <HistoryPanel
                api={api}
                manifest={manifest}
                liveAgents={state.agents}
                ptydOk={ptydOk}
                onFocusAgent={(agentId) => {
                  setHistoryOpen(false);
                  setMailOpen(false);
                  setSettingsOpen(false);
                  dispatch({ type: 'selectAgent', agentId });
                }}
                onResumedAgent={handleResumedAgent}
                onClose={() => setHistoryOpen(false)}
              />
            )}
            {mailOpen && (
              <MailPanel
                api={api}
                manifest={manifest}
                liveAgents={state.agents}
                skinMap={skinMap}
                mailRefreshKey={mailRefreshKey}
                onFocusAgent={(agentId) => {
                  setHistoryOpen(false);
                  setMailOpen(false);
                  setSettingsOpen(false);
                  dispatch({ type: 'selectAgent', agentId });
                }}
                onClose={() => setMailOpen(false)}
              />
            )}
            {settingsOpen && (
              <SettingsPanel
                settings={settings}
                onUpdateSettings={updateSettings}
                onClose={() => setSettingsOpen(false)}
              />
            )}
            {selectedSwarmWorker && !historyOpen && !mailOpen && !settingsOpen && (
              <SwarmViewerPanel
                api={api}
                manifest={manifest}
                worker={selectedSwarmWorker}
                siblings={state.swarmWorkers.filter(
                  (w) => w.parentAgentId === selectedSwarmWorker.parentAgentId,
                )}
                parentAgent={
                  state.agents.find((a) => a.id === selectedSwarmWorker.parentAgentId) ?? null
                }
                deskLabel={selectedSwarmDeskLabel}
                onSelectWorker={(workerId) => {
                  dispatch({ type: 'selectSwarmWorker', workerId });
                }}
                onJumpToParent={(parentAgentId) => {
                  setHistoryOpen(false);
                  setMailOpen(false);
                  setSettingsOpen(false);
                  dispatch({ type: 'selectAgent', agentId: parentAgentId });
                }}
                onClose={() => dispatch({ type: 'selectSwarmWorker', workerId: null })}
              />
            )}
          </div>
        </section>
      </main>

      {spawnSeat !== false && (
        <SpawnModal
          manifest={manifest}
          agents={state.agents}
          skinMap={skinMap}
          initialSeat={spawnSeat}
          defaultArgs={state.defaultArgs}
          onPickDirectory={(def) => api.pickDirectory(def)}
          onSpawn={handleSpawn}
          onClose={() => setSpawnSeat(false)}
        />
      )}
    </div>
  );
}
