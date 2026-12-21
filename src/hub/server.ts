import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import type * as net from 'node:net';
import { dirname } from 'node:path';
import {
  attachLineReader,
  ensureSecureDir,
  probeAndListen,
  writeJsonLine,
} from '../shared/protocol.js';
import {
  type AgentRecord,
  DESK_CAPACITY,
  ENGINES,
  type Engine,
  type HubHealth,
  type HubSnapshot,
  type MailKind,
  type MailRecord,
  type SwarmWorkerRecord,
} from '../shared/types.js';
import { createClaudeSubagentAdapter } from './claudeSubagentAdapter.js';
import { mergeDefaultArgs, resolveDefaultArgs } from './config.js';
import { HubDb } from './db.js';
import {
  ENGINE_TRAITS,
  buildEngineLaunch,
  cleanupLaunchDir,
  extractModelFromArgs,
  hasExplicitSessionFlag,
  stripModelFromArgs,
} from './engines.js';
import { HookServer } from './hooks.js';
import { PtydClient } from './ptydClient.js';
import { SubagentTracker, createAgySubagentAdapter } from './subagentTracker.js';
import { SwarmWatcher } from './swarmWatcher.js';

const DEFAULT_MAX_WAKES_PER_WINDOW = 6;
const DEFAULT_WAKE_WINDOW_MS = 600_000;
const DEFAULT_WAKE_SETTLE_RETRY_MS = 2_100;
const DEFAULT_WAKE_DIRTY_RETRY_MS = 60_000;
const DEFAULT_WAKE_LOST_MS = 10_000;
const DEFAULT_SILENCE_WAITING_MS = 90_000;
const AUTO_RESTORE_THROTTLE_MS = 10_000;
const DEFAULT_TITLE_FLUSH_DEBOUNCE_MS = 1_500;

export interface HubOptions {
  dbPath: string;
  hubSock: string;
  hooksSock: string;
  ptydSock: string;
  launchDir: string;
  /** Optional path to `~/.config/fleacircus/config.json` (omitted in isolated tests). */
  configPath?: string;
  repoRoot?: string;
  /** Max PTY idle wakes allowed per agent within `wakeWindowMs` (default 6). */
  maxWakesPerWindow?: number;
  /** Sliding window in ms for PTY idle-wake rate limiting (default 600_000 = 10 min). */
  wakeWindowMs?: number;
  /** Delay in ms before retrying an idle wake skipped due to `submit_settling` / disconnect (default 2_100). */
  wakeSettleRetryMs?: number;
  /** Delay in ms before retrying an idle wake skipped due to unsent human input (default 60_000). */
  wakeDirtyRetryMs?: number;
  /** Time in ms after a typed wake before marking readiness unknown (`wake lost`) if no prompt hook arrives (default 10_000). */
  wakeLostMs?: number;
  /** PTY silence duration in ms before a `working` agent falls back to `waiting` (default 90_000). */
  silenceWaitingMs?: number;
  /** Debounce delay in ms before persisting an OSC window title to `sessions.title` (default 1_500). */
  titleFlushDebounceMs?: number;
  /** Optional override for antigravity app data dir (read-only SwarmWatcher + agy SubagentTracker). */
  agyAppDataDir?: string;
  /** Optional override for Claude home dir (read-only `~/.claude/teams` lookup in ClaudeSubagentAdapter). */
  claudeHomeDir?: string;
  /** Optional poll interval in ms for SwarmWatcher + SubagentTracker (default 1_500; 0 disables background timer). */
  swarmPollIntervalMs?: number;
  /** Optional appear debounce in ms for short-lived subagents (default 1_500). */
  subagentShowDelayMs?: number;
  /** Optional orphan TTL in ms for subagents missing a Stop hook (default 5 * 60_000). */
  subagentOrphanTtlMs?: number;
  /** Optional grace window in ms before parent Stop reaps non-teammate subagents missing `finished: true` (default 10_000). */
  subagentParentStopGraceMs?: number;
  /** Optional spawn override for tests (e.g. launching `/bin/sh` instead of a vendor CLI). */
  commandOverride?: (o: {
    agentId: string;
    engine: Engine;
    cwd: string;
    baseEnv: Record<string, string>;
  }) => { file: string; args: string[]; env?: Record<string, string> } | null;
}

/** Restartable coordinator owning SQLite state, hooks.sock, and hub.sock RPC/pub-sub. */
export class HubServer {
  readonly db: HubDb;
  private server: net.Server | null = null;
  private readonly hooks: HookServer;
  private readonly ptyd: PtydClient;
  private readonly swarmWatcher: SwarmWatcher;
  private readonly subagentTracker: SubagentTracker;
  private readonly subscribers = new Set<net.Socket>();
  /** Blocking `fleacircus mail --wait` waiters keyed by request mail ID. */
  private readonly mailWaiters = new Map<
    number,
    { socket: net.Socket; reqId: number; requestMail: MailRecord }
  >();
  /** Sliding-window PTY wake timestamps per agent for loop-cap rate limiting (Bob #13). */
  private readonly wakeTimestamps = new Map<string, number[]>();
  /** Coalescing level-triggered wake check timer per agent. */
  private readonly wakeCheckTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; fireAt: number }
  >();
  /** Agents currently awaiting a `ptyd.wake` RPC reply. */
  private readonly wakeInFlight = new Set<string>();
  /** Per-agent watchdog armed after `ptyd.wake` types; fires `wake lost` if no prompt hook arrives. */
  private readonly wakeLostTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Ephemeral per-agent reason idle wake was most recently blocked (surfaced in tooltip). */
  private readonly wakeBlockedReasons = new Map<string, string>();
  /** Ephemeral per-agent normalized session/window title from ptyd OSC 0/2 (surfaced in tooltip). */
  private readonly sessionTitles = new Map<string, string>();
  /** Latest structured hook title per `(engine:sessionId)` in case `state_update` arrives before the first turn row exists. */
  private readonly pendingStructuredTitles = new Map<string, string>();
  /** Debounced OSC-title persistence timers per agent (prevents title bleed across in-CLI /resume). */
  private readonly titleFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Deduplication key for `wake skipped` stderr logs (ignores changing `age=...ms`). */
  private readonly lastWakeSkipKey = new Map<string, string>();
  /** Per-agent 90s silence fallback timers while `working` (verified against `ptyd.list()`). */
  private readonly silenceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Crash-loop guard: last auto-restore timestamp per agent id. */
  private readonly lastRestoreAt = new Map<string, number>();
  private readonly restoringIds = new Set<string>();
  /** Agents currently being explicitly killed so `onPtyExit` suppresses dropped-reply exit notices. */
  private readonly killingIds = new Set<string>();
  /** Parent agent ids that currently have at least one actively working swarm or subagent drone. */
  private observedBackgroundAgentIds = new Set<string>();
  private stopping = false;

  constructor(private readonly opts: HubOptions) {
    this.db = new HubDb(opts.dbPath);

    this.subagentTracker = new SubagentTracker({
      adapters: [
        createAgySubagentAdapter({ appDataDir: opts.agyAppDataDir }),
        createClaudeSubagentAdapter({ claudeHomeDir: opts.claudeHomeDir }),
      ],
      pollIntervalMs: opts.swarmPollIntervalMs,
      showDelayMs: opts.subagentShowDelayMs,
      orphanTtlMs: opts.subagentOrphanTtlMs,
      parentStopGraceMs: opts.subagentParentStopGraceMs,
      getSwarmConversationIds: () => this.swarmWatcher.listConversationIds(),
      getUsedDroneIndices: (parentAgentId) => this.swarmWatcher.getUsedDroneIndices(parentAgentId),
      isParentActive: (parentAgentId) => {
        const a = this.db.getAgent(parentAgentId);
        return Boolean(a && a.state !== 'exited');
      },
      onChange: () => {
        this.broadcastObservedWorkers();
      },
    });

    this.swarmWatcher = new SwarmWatcher({
      appDataDir: opts.agyAppDataDir,
      pollIntervalMs: opts.swarmPollIntervalMs,
      getActiveAgyAgents: () =>
        this.db
          .listAgents(false)
          .filter((a) => a.engine === 'agy' && a.state !== 'exited' && Boolean(a.sessionId)),
      getUsedDroneIndices: (parentAgentId) =>
        this.subagentTracker.getUsedDroneIndices(parentAgentId),
      onChange: (workers) => {
        const swarmIds = new Set<string>();
        for (const w of workers) {
          if (w.conversationId) swarmIds.add(w.conversationId);
        }
        this.subagentTracker.pruneExternal(swarmIds, false);
        this.broadcastObservedWorkers();
      },
    });

    this.hooks = new HookServer(opts.hooksSock, this.db, {
      onAgentChanged: (agent) => {
        if (agent.state !== 'working') {
          this.clearSilenceTimer(agent.id);
        }
        this.broadcast('agent.updated', this.decorateAgent(agent));
        this.refreshSwarmIfAgy(agent.engine);
      },
      onWorkingActivity: (agentId) => {
        this.armSilenceTimer(agentId);
        const reason = this.wakeBlockedReasons.get(agentId);
        if (reason === 'not at prompt' || reason === 'starting prompt') {
          this.setWakeBlockedReason(agentId, null);
        }
      },
      onPromptSubmitted: (agentId, info) => {
        this.clearWakeCheckTimer(agentId);
        this.clearWakeLostTimer(agentId);
        this.lastWakeSkipKey.delete(agentId);
        this.setWakeBlockedReason(agentId, null);
        this.recordSessionForAgent(agentId, {
          sessionId: info?.sessionId,
          promptPreview: info?.promptPreview,
        });
        void this.ptyd.clearDirty(agentId);
      },
      onSessionActivity: (agentId, info) => {
        this.recordSessionForAgent(agentId, {
          sessionId: info?.sessionId,
          promptPreview: info?.promptPreview,
        });
      },
      onTurnCompleted: (agentId, info) => {
        this.db.recordTurnCompleted(agentId);
        this.recordSessionForAgent(agentId, {
          sessionId: info?.sessionId,
          incrementTurn: true,
        });
        // Clear stale dirtyInput left by local slash commands (e.g. `/model` + Enter) once
        // the turn settles; ptyd still refuses to clear whenever bytesSinceLastSubmit > 0.
        void this.ptyd.clearDirty(agentId).finally(() => {
          if (this.stopping) return;
          this.requestWakeCheck(agentId);
          this.settleWaitersFor(agentId, { reason: 'idle', lastText: info?.lastText });
        });
      },
      onSessionTitle: (agentId, title, sessionId) => {
        const cur = this.db.getAgent(agentId);
        const sid = sessionId?.trim() || cur?.sessionId?.trim();
        if (cur && cur.state !== 'exited' && sid) {
          const updated = this.db.updateSessionTitle(cur.engine, sid, title, {
            agentId: cur.id,
            cwd: cur.cwd,
          });
          if (!updated) {
            this.pendingStructuredTitles.set(`${cur.engine}:${sid}`, title);
          } else {
            this.pendingStructuredTitles.delete(`${cur.engine}:${sid}`);
          }
        }
      },
      onMailAcked: (agentId, count) => {
        this.broadcast('mail.read', { agentId, count });
        this.requestWakeCheck(agentId);
      },
      onHookProcessed: (agentId) => {
        this.requestWakeCheck(agentId);
      },
      onSubagentEvent: (agent, payload) => {
        this.subagentTracker.handleHookEvent(agent, payload);
      },
      onParentStop: (agentId, activeSubagentIds) => {
        this.subagentTracker.reconcileParentStop(agentId, activeSubagentIds);
      },
      onSessionEnd: (agentId) => {
        this.subagentTracker.removeParent(agentId);
      },
    });

    this.ptyd = new PtydClient(
      opts.ptydSock,
      this.db,
      {
        onPtyExit: (ptyId, exitCode, signal) => {
          this.hooks.clearActivity(ptyId);
          this.hooks.clearPointerHistory(ptyId);
          this.wakeTimestamps.delete(ptyId);
          this.clearWakeState(ptyId);
          this.wakeBlockedReasons.delete(ptyId);
          this.clearTitleFlushTimer(ptyId);
          this.sessionTitles.delete(ptyId);
          this.lastWakeSkipKey.delete(ptyId);
          this.clearSilenceTimer(ptyId);
          cleanupLaunchDir(this.opts.launchDir, ptyId);
          this.subagentTracker.removeParent(ptyId);
          const wasExplicitKill = this.killingIds.delete(ptyId);
          const { agent, changed } = this.db.markAgentExited(ptyId, 'pty_exit');
          if (changed && agent) {
            this.broadcast('agent.exited', {
              ...agent,
              activity: null,
              backgroundActive: false,
              wakeBlockedReason: null,
              sessionTitle: null,
              exitCode,
              signal,
            });
          }
          this.clearPeerFromWaiters(ptyId, {
            notifyExited: !wasExplicitKill,
            peerName: agent?.name,
          });
          this.refreshSwarmIfAgy(agent?.engine);
        },
        onPtyDetached: (ptyId, detached, error) => {
          const agent = this.db.setAgentDetached(ptyId, detached);
          if (agent) this.broadcast('agent.updated', this.decorateAgent(agent));
          if (error) this.broadcast('agent.detach_error', { agentId: ptyId, error });
          this.requestWakeCheck(ptyId);
        },
        onPtyTitle: (ptyId, title) => {
          this.setSessionTitle(ptyId, title);
        },
        onConnectionChanged: () => {
          if (!this.stopping) this.broadcast('hub.health', this.getHealth());
        },
        onReconciled: (livePtys) => {
          if (this.stopping) return;
          for (const pruned of this.db.pruneStaleWaitingOn()) {
            this.broadcast('agent.updated', this.decorateAgent(pruned));
          }
          const byId = new Map(livePtys.map((p) => [p.ptyId, p]));
          for (const id of [...this.sessionTitles.keys()]) {
            if (!byId.has(id)) this.sessionTitles.delete(id);
          }
          for (const pty of livePtys) {
            const nextTitle =
              typeof pty.title === 'string' && pty.title.trim() ? pty.title.trim() : null;
            this.setSessionTitle(pty.ptyId, nextTitle);
          }
          const silenceMs = this.opts.silenceWaitingMs ?? DEFAULT_SILENCE_WAITING_MS;
          const now = Date.now();
          for (const agent of this.db.listAgents(false)) {
            if (agent.state !== 'working') {
              this.clearSilenceTimer(agent.id);
              this.requestWakeCheck(agent.id);
              continue;
            }
            const pty = byId.get(agent.id);
            if (!pty) continue;
            const remaining = Math.max(25, silenceMs - (now - pty.lastActivityAt));
            this.armSilenceTimer(agent.id, remaining);
          }
        },
        onAgentNeedsRestore: (agent, livePtydPid) => {
          void this.restoreAgent(agent, livePtydPid);
        },
      },
      opts.silenceWaitingMs ?? DEFAULT_SILENCE_WAITING_MS,
    );
  }

  async start(): Promise<void> {
    ensureSecureDir(dirname(this.opts.hubSock));
    ensureSecureDir(this.opts.launchDir);
    await this.hooks.start();
    await this.ptyd.connectAndReconcile();
    this.swarmWatcher.start();
    this.subagentTracker.start();
    this.server = await probeAndListen(this.opts.hubSock, (sock) => this.onClient(sock));
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.subagentTracker.stop();
    this.swarmWatcher.stop();
    for (const [mailId, waiter] of this.mailWaiters) {
      this.mailWaiters.delete(mailId);
      writeJsonLine(waiter.socket, { id: waiter.reqId, ok: false, error: 'hub shutting down' });
    }
    for (const entry of this.wakeCheckTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.wakeCheckTimers.clear();
    this.wakeInFlight.clear();
    for (const timer of this.wakeLostTimers.values()) {
      clearTimeout(timer);
    }
    this.wakeLostTimers.clear();
    this.wakeBlockedReasons.clear();
    for (const timer of this.titleFlushTimers.values()) {
      clearTimeout(timer);
    }
    this.titleFlushTimers.clear();
    this.pendingStructuredTitles.clear();
    this.sessionTitles.clear();
    this.lastWakeSkipKey.clear();
    for (const timer of this.silenceTimers.values()) {
      clearTimeout(timer);
    }
    this.silenceTimers.clear();
    this.wakeTimestamps.clear();
    this.observedBackgroundAgentIds.clear();
    for (const s of this.subscribers) s.destroy();
    this.subscribers.clear();
    this.ptyd.stop();
    await this.hooks.stop();
    if (this.server) {
      await new Promise<void>((resolve) => this.server?.close(() => resolve()));
      this.server = null;
    }
    try {
      if (existsSync(this.opts.hubSock)) unlinkSync(this.opts.hubSock);
    } catch {
      /* ignore */
    }
    this.db.close();
  }

  getHealth(): HubHealth {
    return {
      ok: true,
      pid: process.pid,
      ptydConnected: this.ptyd.connected,
      ptydVersion: this.ptyd.protocolVersion,
      agentCount: this.db.listAgents(false).length,
      deskCapacity: DESK_CAPACITY,
    };
  }

  getSnapshot(): HubSnapshot {
    const agents = this.db.listAgents(false).map((a) => this.decorateAgent(a));
    return {
      agents,
      unreadByAgent: this.db.unreadCountsByAgent(),
      health: this.getHealth(),
      swarmWorkers: this.getAllObservedWorkers(),
      defaultArgs: resolveDefaultArgs(this.opts.configPath),
    };
  }

  private getAllObservedWorkers(): SwarmWorkerRecord[] {
    const swarmWorkers = this.swarmWatcher.listWorkers();
    const swarmConvIds = new Set<string>();
    for (const w of swarmWorkers) {
      if (w.conversationId) swarmConvIds.add(w.conversationId);
    }
    const subagentWorkers = this.subagentTracker
      .listWorkers()
      .filter((w) => !w.conversationId || !swarmConvIds.has(w.conversationId));
    return [...swarmWorkers, ...subagentWorkers];
  }

  private broadcastObservedWorkers(): void {
    const workers = this.getAllObservedWorkers();
    const nextBgIds = new Set<string>();
    for (const w of workers) {
      if (w.state === 'working') {
        nextBgIds.add(w.parentAgentId);
      }
    }
    const changedParentIds = new Set<string>();
    for (const id of this.observedBackgroundAgentIds) {
      if (!nextBgIds.has(id)) changedParentIds.add(id);
    }
    for (const id of nextBgIds) {
      if (!this.observedBackgroundAgentIds.has(id)) changedParentIds.add(id);
    }
    this.observedBackgroundAgentIds = nextBgIds;
    if (!this.stopping) {
      this.broadcast('swarm.updated', workers);
      for (const agentId of changedParentIds) {
        const agent = this.db.getAgent(agentId);
        if (agent && agent.state === 'idle' && !this.hooks.isBackgroundActive(agentId)) {
          this.broadcast('agent.updated', this.decorateAgent(agent));
        }
      }
    }
  }

  private refreshSwarmIfAgy(engine?: Engine): void {
    if (!this.stopping && engine === 'agy') {
      this.swarmWatcher.refreshNow();
    }
  }

  private decorateAgent(agent: AgentRecord): AgentRecord {
    const attached = this.hooks.attachActivity(agent);
    return {
      ...attached,
      backgroundActive: Boolean(
        attached.backgroundActive ||
          (agent.state === 'idle' && this.observedBackgroundAgentIds.has(agent.id)),
      ),
      wakeBlockedReason: this.wakeBlockedReasons.get(agent.id) ?? null,
      sessionTitle: this.sessionTitles.get(agent.id) ?? null,
    };
  }

  private recordSessionForAgent(
    agentId: string,
    opts: { sessionId?: string; promptPreview?: string; incrementTurn?: boolean },
  ): void {
    const cur = this.db.getAgent(agentId);
    if (!cur || cur.state === 'exited') return;
    const sid = (opts.sessionId ?? cur.sessionId)?.trim();
    if (!sid) return;
    const key = `${cur.engine}:${sid}`;
    const pendingTitle = this.pendingStructuredTitles.get(key) ?? null;
    const title = pendingTitle ?? this.sessionTitles.get(agentId) ?? null;
    this.db.recordSessionActivity({
      agent: cur,
      sessionId: sid,
      incrementTurn: opts.incrementTurn,
      promptPreview: opts.promptPreview,
      title,
    });
    if (pendingTitle) {
      this.pendingStructuredTitles.delete(key);
    }
    this.refreshSwarmIfAgy(cur.engine);
  }

  private clearTitleFlushTimer(agentId: string): void {
    const timer = this.titleFlushTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.titleFlushTimers.delete(agentId);
    }
  }

  private scheduleTitlePersist(agentId: string, rawTitle: string): void {
    this.clearTitleFlushTimer(agentId);
    if (this.stopping) return;
    const delayMs = this.opts.titleFlushDebounceMs ?? DEFAULT_TITLE_FLUSH_DEBOUNCE_MS;
    const flush = () => {
      this.titleFlushTimers.delete(agentId);
      if (this.stopping) return;
      const cur = this.db.getAgent(agentId);
      const sid = cur?.sessionId?.trim();
      if (!cur || cur.state === 'exited' || !sid) return;
      this.db.updateSessionTitle(cur.engine, sid, rawTitle, {
        agentId: cur.id,
        cwd: cur.cwd,
      });
    };
    if (delayMs <= 0) {
      flush();
      return;
    }
    const timer = setTimeout(flush, delayMs);
    timer.unref?.();
    this.titleFlushTimers.set(agentId, timer);
  }

  private setSessionTitle(agentId: string, title: string | null): void {
    const next = title?.trim() || null;
    const prev = this.sessionTitles.get(agentId) ?? null;
    if (prev === next) return;
    if (next) {
      this.sessionTitles.set(agentId, next);
      this.scheduleTitlePersist(agentId, next);
    } else {
      this.clearTitleFlushTimer(agentId);
      this.sessionTitles.delete(agentId);
    }
    if (this.stopping) return;
    const cur = this.db.getAgent(agentId);
    if (cur && cur.state !== 'exited') {
      this.broadcast('agent.updated', this.decorateAgent(cur));
    }
  }

  private setWakeBlockedReason(agentId: string, reason: string | null): void {
    const prev = this.wakeBlockedReasons.get(agentId) ?? null;
    if (prev === reason) return;
    if (reason) {
      this.wakeBlockedReasons.set(agentId, reason);
    } else {
      this.wakeBlockedReasons.delete(agentId);
    }
    if (this.stopping) return;
    const cur = this.db.getAgent(agentId);
    if (cur && cur.state !== 'exited') {
      this.broadcast('agent.updated', this.decorateAgent(cur));
    }
  }

  private onClient(socket: net.Socket): void {
    socket.on('close', () => {
      this.subscribers.delete(socket);
    });
    socket.on('error', () => {
      /* cleaned up on close */
    });
    attachLineReader(socket, (line) => {
      void this.handleMessage(socket, line);
    });
  }

  private async handleMessage(socket: net.Socket, line: string): Promise<void> {
    let req: { id?: number; op?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(line) as { id?: number; op?: string; params?: Record<string, unknown> };
    } catch {
      return;
    }
    const id = req.id;
    if (typeof id !== 'number' || typeof req.op !== 'string') return;
    const p = req.params ?? {};

    const replyOk = (result: unknown) => writeJsonLine(socket, { id, ok: true, result });
    const replyErr = (error: string) => writeJsonLine(socket, { id, ok: false, error });

    try {
      switch (req.op) {
        case 'health':
          replyOk(this.getHealth());
          return;

        case 'snapshot':
          replyOk(this.getSnapshot());
          return;

        case 'subscribe':
          this.subscribers.add(socket);
          replyOk({ subscribed: true });
          return;

        case 'agent.list':
          replyOk(this.db.listAgents(Boolean(p.includeExited)).map((a) => this.decorateAgent(a)));
          return;

        case 'agent.spawn': {
          const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : undefined;
          const engine = String(p.engine ?? '') as Engine;
          const cwd = String(p.cwd ?? '').trim();
          const explicitId = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : undefined;
          const seat = typeof p.seat === 'number' ? p.seat : undefined;
          const skin = typeof p.skin === 'number' ? p.skin : undefined;
          const extraArgs = Array.isArray(p.extraArgs) ? p.extraArgs.map(String) : undefined;
          const noDefaults = Boolean(p.noDefaults);
          const explicitModel =
            typeof p.model === 'string' && p.model.trim() ? p.model.trim() : undefined;
          const prompt = typeof p.prompt === 'string' && p.prompt.trim() ? p.prompt : undefined;
          const promptFile =
            typeof p.promptFile === 'string' && p.promptFile.trim() ? p.promptFile : undefined;
          const spawnedBy =
            typeof p.spawnedBy === 'string' && p.spawnedBy.trim() ? p.spawnedBy.trim() : undefined;
          const { model: argModel, rest: extraWithoutModel } = stripModelFromArgs(extraArgs);
          const explicitWithModel = explicitModel
            ? ['--model', explicitModel, ...extraWithoutModel]
            : extraArgs;
          const configDefaults = noDefaults
            ? []
            : (resolveDefaultArgs(this.opts.configPath)[engine] ?? []);
          const mergedExtraArgs =
            configDefaults.length > 0
              ? mergeDefaultArgs(engine, configDefaults, explicitWithModel)
              : explicitWithModel;
          const { model: mergedModel } = stripModelFromArgs(mergedExtraArgs);
          const model = explicitModel ?? argModel ?? mergedModel;
          const persistedExtraArgs =
            mergedExtraArgs && mergedExtraArgs.length > 0 ? mergedExtraArgs : undefined;
          const initialSessionId =
            (engine === 'claude' || engine === 'pi') && !hasExplicitSessionFlag(persistedExtraArgs)
              ? randomUUID()
              : null;
          if (name?.startsWith('-')) {
            replyErr(`agent name cannot start with "-": ${name}`);
            return;
          }
          if (explicitId?.startsWith('-')) {
            replyErr(`agent id cannot start with "-": ${explicitId}`);
            return;
          }
          if (!ENGINES.includes(engine)) {
            replyErr(`invalid engine: ${engine} (expected ${ENGINES.join(', ')})`);
            return;
          }
          if (!cwd || !existsSync(cwd)) {
            replyErr(`cwd does not exist: ${cwd}`);
            return;
          }
          if (!this.ptyd.connected) {
            replyErr('ptyd is not connected');
            return;
          }

          // Reserve seat + insert 'spawning' BEFORE awaiting ptyd.spawn (prevents race!).
          const reserved = this.db.reserveAgentSpawn({
            id: explicitId,
            name,
            engine,
            model,
            cwd,
            seat,
            skin,
            sessionId: initialSessionId,
            extraArgs: persistedExtraArgs,
            ptydPid: this.ptyd.ptydPid,
            hasInitialPrompt: Boolean(prompt || promptFile),
          });
          this.hooks.clearPointerHistory(reserved.id);
          this.wakeTimestamps.delete(reserved.id);
          this.clearWakeState(reserved.id);
          this.wakeBlockedReasons.delete(reserved.id);
          this.clearTitleFlushTimer(reserved.id);
          this.sessionTitles.delete(reserved.id);
          try {
            const launch = buildEngineLaunch({
              agentId: reserved.id,
              engine,
              launchDir: this.opts.launchDir,
              hooksSock: this.opts.hooksSock,
              hubSock: this.opts.hubSock,
              cwd,
              model: explicitModel,
              sessionId: initialSessionId ?? undefined,
              prompt,
              promptFile,
              extraArgs: persistedExtraArgs,
              repoRoot: this.opts.repoRoot,
            });
            const override = this.opts.commandOverride?.({
              agentId: reserved.id,
              engine,
              cwd,
              baseEnv: launch.env,
            });
            const file = override ? override.file : launch.file;
            const args = override ? override.args : launch.args;
            const env = override ? { ...launch.env, ...(override.env ?? {}) } : launch.env;

            const ptyInfo = await this.ptyd.spawn({
              ptyId: reserved.id,
              file,
              args,
              cwd,
              env,
            });
            this.hooks.clearActivity(reserved.id);
            const running = this.decorateAgent(
              this.db.markSpawnRunning(reserved.id, ptyInfo.pid, this.ptyd.ptydPid) ?? reserved,
            );
            if (running.state === 'working') {
              this.armSilenceTimer(running.id);
            }
            this.broadcast('agent.updated', running);
            this.refreshSwarmIfAgy(running.engine);
            if (spawnedBy && spawnedBy !== running.id && (prompt || promptFile)) {
              const w = this.db.addWaitingOn(spawnedBy, running.id);
              if (w.agent && w.changed) {
                this.broadcast('agent.updated', this.decorateAgent(w.agent));
              }
            }
            replyOk(running);
          } catch (err) {
            cleanupLaunchDir(this.opts.launchDir, reserved.id);
            this.db.markAgentExited(reserved.id, 'spawn_failed');
            throw err;
          }
          return;
        }

        case 'agent.setSkin': {
          const agentId = String(p.id ?? '').trim();
          const skin = typeof p.skin === 'number' ? p.skin : Number.NaN;
          const onlyIfUnset = Boolean(p.onlyIfUnset);
          if (!agentId) {
            replyErr('id is required');
            return;
          }
          const { agent, changed } = this.db.setAgentSkin(agentId, skin, onlyIfUnset);
          if (!agent) {
            replyErr(`agent not found: ${agentId}`);
            return;
          }
          const enriched = this.decorateAgent(agent);
          if (changed && agent.state !== 'exited') {
            this.broadcast('agent.updated', enriched);
          }
          replyOk(enriched);
          return;
        }

        case 'agent.setSeat': {
          const agentId = String(p.id ?? '').trim();
          const seat = typeof p.seat === 'number' ? p.seat : Number.NaN;
          if (!agentId) {
            replyErr('id is required');
            return;
          }
          const { agent, changed } = this.db.setAgentSeat(agentId, seat);
          if (!agent) {
            replyErr(`agent not found: ${agentId}`);
            return;
          }
          const enriched = this.decorateAgent(agent);
          if (changed && agent.state !== 'exited') {
            this.broadcast('agent.updated', enriched);
          }
          replyOk(enriched);
          return;
        }

        case 'agent.dismissWaiting': {
          const agentId = String(p.id ?? '').trim();
          if (!agentId) {
            replyErr('id is required');
            return;
          }
          const cur = this.db.getAgent(agentId);
          if (!cur || cur.state === 'exited') {
            replyErr(`agent not running: ${agentId}`);
            return;
          }
          // Only dismiss turn-finished waiting (`atPrompt=true`); blocked permission dialogs clear themselves.
          if (cur.state === 'waiting' && cur.atPrompt) {
            const { agent, changed } = this.db.setAgentState(agentId, 'idle', { atPrompt: true });
            const enriched = this.decorateAgent(agent ?? cur);
            if (changed) {
              this.broadcast('agent.updated', enriched);
              this.settleWaitersFor(agentId, { reason: 'dismissed' });
            }
            this.requestWakeCheck(agentId);
            replyOk(enriched);
            return;
          }
          replyOk(this.decorateAgent(cur));
          return;
        }

        case 'agent.detach': {
          const agentId = String(p.id ?? '');
          const agent = this.db.getAgent(agentId);
          if (!agent || agent.state === 'exited') {
            replyErr(`agent not running: ${agentId}`);
            return;
          }
          const kittySocket = typeof p.kittySocket === 'string' ? p.kittySocket : undefined;
          await this.ptyd.detach(
            agentId,
            `fleacircus · ${agent.name} (${agent.engine})`,
            kittySocket,
          );
          const updated = this.decorateAgent(this.db.setAgentDetached(agentId, true) ?? agent);
          this.broadcast('agent.updated', updated);
          replyOk(updated);
          return;
        }

        case 'agent.reattach': {
          const agentId = String(p.id ?? '');
          const agent = this.db.getAgent(agentId);
          if (!agent || agent.state === 'exited') {
            replyErr(`agent not running: ${agentId}`);
            return;
          }
          await this.ptyd.reattach(agentId);
          const updated = this.decorateAgent(this.db.setAgentDetached(agentId, false) ?? agent);
          this.broadcast('agent.updated', updated);
          this.requestWakeCheck(agentId);
          replyOk(updated);
          return;
        }

        case 'agent.kill': {
          const agentId = String(p.id ?? '');
          const agent = this.db.getAgent(agentId);
          if (!agent || agent.state === 'exited') {
            replyErr(`agent not running: ${agentId}`);
            return;
          }
          // Refuse kill while ptyd is unreachable so we never free a seat while the CLI keeps running.
          if (!this.ptyd.connected) {
            replyErr('ptyd is not connected; cannot kill running PTY');
            return;
          }
          this.killingIds.add(agentId);
          try {
            await this.ptyd.kill(agentId);
          } finally {
            this.killingIds.delete(agentId);
          }
          this.hooks.clearActivity(agentId);
          this.hooks.clearPointerHistory(agentId);
          this.wakeTimestamps.delete(agentId);
          this.clearWakeState(agentId);
          this.wakeBlockedReasons.delete(agentId);
          this.clearTitleFlushTimer(agentId);
          this.sessionTitles.delete(agentId);
          this.lastWakeSkipKey.delete(agentId);
          this.clearSilenceTimer(agentId);
          cleanupLaunchDir(this.opts.launchDir, agentId);
          this.subagentTracker.removeParent(agentId);
          const { agent: exited, changed } = this.db.markAgentExited(agentId, 'killed');
          if (changed && exited) {
            this.broadcast('agent.exited', {
              ...exited,
              activity: null,
              wakeBlockedReason: null,
              sessionTitle: null,
              exitCode: null,
              signal: null,
            });
          }
          this.clearPeerFromWaiters(agentId);
          this.refreshSwarmIfAgy(agent.engine);
          replyOk(exited);
          return;
        }

        case 'mail.send': {
          const fromId = String(p.fromId ?? 'human').trim();
          const toId = String(p.toId ?? '').trim();
          const body = String(p.body ?? '').trim();
          const kind = (typeof p.kind === 'string' ? p.kind : 'mail') as MailKind;
          const replyTo =
            typeof p.replyTo === 'number' && Number.isInteger(p.replyTo) && p.replyTo > 0
              ? p.replyTo
              : undefined;
          const wait = Boolean(p.wait);
          if (!toId || !body) {
            replyErr('toId and body are required');
            return;
          }
          if (toId === 'human') {
            replyErr(
              'direct mail to human was removed — say what you need in your reply and end your turn',
            );
            return;
          }
          if (toId === 'hub') {
            replyErr('cannot send mail to hub — automated hub notices are one-way');
            return;
          }
          if (fromId === 'hub') {
            replyErr('fromId "hub" is reserved for automated hub notices');
            return;
          }
          if (kind !== 'mail' && kind !== 'fyi') {
            replyErr(`invalid mail kind: ${kind} (expected mail|fyi)`);
            return;
          }
          if (!/^[a-zA-Z0-9._-]+$/.test(fromId)) {
            replyErr('invalid fromId (must contain only letters, digits, ., _, -)');
            return;
          }
          const unreadBefore = replyTo !== undefined ? this.db.unreadMailCount(fromId) : 0;
          const mail = this.db.sendMail({ fromId, toId, kind, body, replyTo });
          if (replyTo !== undefined && unreadBefore > 0 && this.db.unreadMailCount(fromId) === 0) {
            this.broadcast('mail.read', { agentId: fromId, count: 1 });
            this.requestWakeCheck(fromId);
          }
          this.broadcast('mail.sent', mail);

          // One-directional pair waiting rule: if recipient was waiting on sender, close that wait
          // and open nothing; otherwise a non-FYI agent->agent mail opens sender waiting on recipient.
          if (kind === 'mail' && fromId !== 'human' && fromId !== toId) {
            const toAgent = this.db.getAgent(toId);
            if (toAgent && toAgent.state !== 'exited' && toAgent.waitingOn.includes(fromId)) {
              const closed = this.db.removeWaitingOn(toId, fromId);
              if (closed.agent && closed.changed) {
                this.broadcast('agent.updated', this.decorateAgent(closed.agent));
              }
            } else if (toAgent && toAgent.state !== 'exited') {
              const opened = this.db.addWaitingOn(fromId, toId);
              if (opened.agent && opened.changed) {
                this.broadcast('agent.updated', this.decorateAgent(opened.agent));
              }
            }
          }

          // Direct reply delivery to a blocking `fleacircus mail --wait` caller.
          if (replyTo !== undefined) {
            const waiter = this.mailWaiters.get(replyTo);
            if (waiter) {
              if (waiter.socket.destroyed || !waiter.socket.writable) {
                this.mailWaiters.delete(replyTo);
              } else if (waiter.requestMail.fromId === toId) {
                this.mailWaiters.delete(replyTo);
                const wrote = writeJsonLine(waiter.socket, {
                  id: waiter.reqId,
                  ok: true,
                  result: { mail: waiter.requestMail, reply: mail },
                });
                if (wrote) {
                  this.db.markMailReadById(mail.id);
                  this.broadcast('mail.read', { agentId: toId, count: 1 });
                  if (wait) {
                    this.registerMailWaiter(socket, id, mail);
                    return;
                  }
                  replyOk(mail);
                  return;
                }
              }
            }
          }

          // Level-triggered guarded idle wake (D7b): skip low-priority `fyi` notices.
          if (kind !== 'fyi' && toId !== 'human') {
            this.requestWakeCheck(toId);
          }

          if (wait) {
            this.registerMailWaiter(socket, id, mail);
            return;
          }
          replyOk(mail);
          return;
        }

        case 'mail.inbox': {
          const agentId = String(p.agentId ?? '').trim();
          if (!agentId) {
            replyErr('agentId is required');
            return;
          }
          const peek = Boolean(p.peek);
          const messages = this.db.readInbox(agentId, peek);
          if (!peek) {
            this.hooks.clearPointerHistory(agentId);
            if (messages.length > 0) {
              this.broadcast('mail.read', { agentId, count: messages.length });
            }
            this.requestWakeCheck(agentId);
          }
          replyOk(messages);
          return;
        }

        case 'mail.list': {
          const agentId = typeof p.agentId === 'string' ? p.agentId : undefined;
          const query = typeof p.query === 'string' ? p.query : undefined;
          const limit =
            typeof p.limit === 'number' && Number.isFinite(p.limit) ? p.limit : undefined;
          replyOk(this.db.listMail({ agentId, query, limit }));
          return;
        }

        case 'swarm.detail': {
          const workerId = String(p.workerId ?? '');
          replyOk(
            workerId.startsWith('subagent:')
              ? this.subagentTracker.getWorkerDetail(workerId)
              : this.swarmWatcher.getWorkerDetail(workerId),
          );
          return;
        }

        case 'session.list': {
          const query = typeof p.query === 'string' ? p.query : undefined;
          const includeLive = Boolean(p.includeLive);
          const limit =
            typeof p.limit === 'number' && Number.isFinite(p.limit) ? p.limit : undefined;
          replyOk(this.db.listSessions({ query, includeLive, limit }));
          return;
        }

        case 'session.forget': {
          const engine = String(p.engine ?? '') as Engine;
          const sessionId = String(p.sessionId ?? '').trim();
          if (!ENGINES.includes(engine) || !sessionId) {
            replyErr('engine and sessionId are required');
            return;
          }
          replyOk({ ok: this.db.forgetSession(engine, sessionId) });
          return;
        }

        case 'session.unforget': {
          const engine = String(p.engine ?? '') as Engine;
          const sessionId = String(p.sessionId ?? '').trim();
          if (!ENGINES.includes(engine) || !sessionId) {
            replyErr('engine and sessionId are required');
            return;
          }
          replyOk({ ok: this.db.unforgetSession(engine, sessionId) });
          return;
        }

        case 'session.resume': {
          const seat = typeof p.seat === 'number' ? p.seat : undefined;
          const rawEngine = typeof p.engine === 'string' ? p.engine.trim() : '';
          const rawSessionId = typeof p.sessionId === 'string' ? p.sessionId.trim() : '';
          const rawQuery = typeof p.query === 'string' ? p.query.trim() : '';

          let session = null;
          if (rawEngine && rawSessionId) {
            if (!ENGINES.includes(rawEngine as Engine)) {
              replyErr(`invalid engine: ${rawEngine} (expected ${ENGINES.join(', ')})`);
              return;
            }
            session = this.db.getSession(rawEngine as Engine, rawSessionId);
            if (!session) {
              replyErr(`session not found: ${rawEngine}:${rawSessionId}`);
              return;
            }
          } else if (rawQuery) {
            const found = this.db.findSessionForResume(rawQuery);
            if (!found.session) {
              replyErr(found.error ?? `no archived session found for "${rawQuery}"`);
              return;
            }
            session = found.session;
          } else {
            replyErr('engine + sessionId or query is required');
            return;
          }

          if (!existsSync(session.cwd)) {
            replyErr(`session folder missing: ${session.cwd}`);
            return;
          }
          if (!this.ptyd.connected) {
            replyErr('ptyd is not connected');
            return;
          }

          const liveAgents = this.db.listAgents(false);
          const liveSameSession = liveAgents.find(
            (a) => a.engine === session.engine && a.sessionId === session.sessionId,
          );
          if (liveSameSession) {
            replyErr(`session already running as ${liveSameSession.id}`);
            return;
          }
          const liveSameName = liveAgents.find((a) => a.id === session.agentId);
          if (liveSameName) {
            replyErr(`agent already running: ${session.agentId}`);
            return;
          }

          // Drop stale queued mail when resuming an older session of a reused name.
          if (
            !this.db.isLatestSessionForAgent(session.engine, session.sessionId, session.agentId)
          ) {
            const dropped = this.db.markUnreadMailRead(session.agentId, 'resumed_older_session');
            if (dropped > 0) {
              this.broadcast('mail.read', { agentId: session.agentId, count: dropped });
            }
          }

          const usedSkins = new Set(
            liveAgents
              .map((a) => a.skin)
              .filter((s): s is number => typeof s === 'number' && Number.isInteger(s)),
          );
          const preferredSkin =
            typeof session.skin === 'number' && !usedSkins.has(session.skin)
              ? session.skin
              : undefined;
          const storedExtraArgs = session.extraArgs.length > 0 ? session.extraArgs : undefined;
          const model = extractModelFromArgs(storedExtraArgs);

          const reserved = this.db.reserveAgentSpawn({
            id: session.agentId,
            name: session.agentName,
            engine: session.engine,
            model,
            cwd: session.cwd,
            seat,
            skin: preferredSkin,
            sessionId: session.sessionId,
            extraArgs: storedExtraArgs,
            ptydPid: this.ptyd.ptydPid,
          });
          this.hooks.clearPointerHistory(reserved.id);
          this.wakeTimestamps.delete(reserved.id);
          this.clearWakeState(reserved.id);
          this.wakeBlockedReasons.delete(reserved.id);
          this.clearTitleFlushTimer(reserved.id);
          this.sessionTitles.delete(reserved.id);

          try {
            const launch = buildEngineLaunch({
              agentId: reserved.id,
              engine: session.engine,
              launchDir: this.opts.launchDir,
              hooksSock: this.opts.hooksSock,
              hubSock: this.opts.hubSock,
              cwd: session.cwd,
              resumeSessionId: session.sessionId,
              resumeStrict: true,
              extraArgs: storedExtraArgs,
              repoRoot: this.opts.repoRoot,
            });
            const override = this.opts.commandOverride?.({
              agentId: reserved.id,
              engine: session.engine,
              cwd: session.cwd,
              baseEnv: launch.env,
            });
            const file = override ? override.file : launch.file;
            const args = override ? override.args : launch.args;
            const env = override ? { ...launch.env, ...(override.env ?? {}) } : launch.env;

            const ptyInfo = await this.ptyd.spawn({
              ptyId: reserved.id,
              file,
              args,
              cwd: session.cwd,
              env,
            });
            this.hooks.clearActivity(reserved.id);
            this.db.touchSessionResumed(session.engine, session.sessionId);
            const running = this.decorateAgent(
              this.db.markSpawnRunning(reserved.id, ptyInfo.pid, this.ptyd.ptydPid) ?? reserved,
            );
            if (running.state === 'working') {
              this.armSilenceTimer(running.id);
            }
            this.broadcast('agent.updated', running);
            this.refreshSwarmIfAgy(running.engine);
            replyOk(running);
          } catch (err) {
            cleanupLaunchDir(this.opts.launchDir, reserved.id);
            this.db.markAgentExited(reserved.id, 'resume_failed');
            throw err;
          }
          return;
        }

        default:
          replyErr(`unknown op: ${req.op}`);
      }
    } catch (err) {
      replyErr(err instanceof Error ? err.message : String(err));
    }
  }

  private registerMailWaiter(socket: net.Socket, reqId: number, requestMail: MailRecord): void {
    const waiter = { socket, reqId, requestMail };
    this.mailWaiters.set(requestMail.id, waiter);
    socket.once('close', () => {
      if (this.mailWaiters.get(requestMail.id) === waiter) {
        this.mailWaiters.delete(requestMail.id);
      }
    });
  }

  /**
   * Level-triggered wake scheduler: coalesce per-agent eligibility checks into one timer.
   * When `delayMs === 0`, evaluates immediately; when `delayMs > 0`, keeps any earlier pending check.
   */
  private requestWakeCheck(agentId: string, delayMs = 0): void {
    if (this.stopping || !agentId || agentId === 'human') return;
    if (delayMs <= 0) {
      this.clearWakeCheckTimer(agentId);
      this.evaluateWake(agentId);
      return;
    }
    const fireAt = Date.now() + delayMs;
    const existing = this.wakeCheckTimers.get(agentId);
    if (existing && existing.fireAt <= fireAt) return;
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.wakeCheckTimers.delete(agentId);
      this.evaluateWake(agentId);
    }, delayMs);
    timer.unref?.();
    this.wakeCheckTimers.set(agentId, { timer, fireAt });
  }

  private evaluateWake(agentId: string): void {
    if (this.stopping || agentId === 'human' || process.env.FLEACIRCUS_IDLE_WAKE === '0') return;
    const target = this.db.getAgent(agentId);
    if (!target || target.state === 'exited') {
      this.clearWakeState(agentId);
      return;
    }

    if (this.db.unreadWakeableMailCount(agentId) === 0) {
      this.clearWakeCheckTimer(agentId);
      this.lastWakeSkipKey.delete(agentId);
      if (this.wakeBlockedReasons.get(agentId) !== 'wake lost') {
        this.setWakeBlockedReason(agentId, null);
      }
      return;
    }

    if (
      ENGINE_TRAITS[target.engine].idleDelivery !== 'pty' ||
      this.wakeInFlight.has(agentId) ||
      this.wakeLostTimers.has(agentId)
    ) {
      return;
    }

    if (target.state !== 'idle' && target.state !== 'waiting') {
      return;
    }

    if (!target.atPrompt) {
      if (this.wakeBlockedReasons.get(agentId) !== 'wake lost') {
        this.setWakeBlockedReason(agentId, 'not at prompt');
      }
      return;
    }

    if (this.db.isAwaitingInitialPrompt(agentId)) {
      this.setWakeBlockedReason(agentId, 'starting prompt');
      return;
    }

    const now = Date.now();
    const windowMs = this.opts.wakeWindowMs ?? DEFAULT_WAKE_WINDOW_MS;
    const maxWakes = this.opts.maxWakesPerWindow ?? DEFAULT_MAX_WAKES_PER_WINDOW;
    const cutoff = now - windowMs;
    const recent = (this.wakeTimestamps.get(agentId) ?? []).filter((ts) => ts > cutoff);
    this.wakeTimestamps.set(agentId, recent);
    if (recent.length >= maxWakes) {
      const oldest = recent[0] ?? now;
      const waitMs = Math.max(50, oldest + windowMs - now + 25);
      if (this.lastWakeSkipKey.get(agentId) !== 'rate_limited') {
        this.lastWakeSkipKey.set(agentId, 'rate_limited');
        process.stderr.write(`[hub] wake rate-limited for ${agentId}\n`);
      }
      this.setWakeBlockedReason(agentId, 'rate limited');
      this.requestWakeCheck(agentId, waitMs);
      return;
    }

    this.clearWakeCheckTimer(agentId);
    this.wakeInFlight.add(agentId);

    void this.ptyd
      .wake(agentId, 'fleacircus mail', {
        requireBracketedPaste: ENGINE_TRAITS[target.engine].requireBracketedPaste,
      })
      .then((res) => {
        this.wakeInFlight.delete(agentId);
        if (this.stopping) return;

        if (res.typed) {
          const tsNow = Date.now();
          const cur = (this.wakeTimestamps.get(agentId) ?? []).filter(
            (ts) => ts > tsNow - windowMs,
          );
          cur.push(tsNow);
          this.wakeTimestamps.set(agentId, cur);
          this.lastWakeSkipKey.delete(agentId);
          this.setWakeBlockedReason(agentId, null);
          this.armWakeLostTimer(agentId);
          return;
        }

        const detail = res.detail ? ` (${res.detail})` : '';
        const skipKey = `${res.reason ?? 'unknown'}|${(res.detail ?? '').replace(/age=\d+ms,?/, '')}`;
        if (this.lastWakeSkipKey.get(agentId) !== skipKey) {
          this.lastWakeSkipKey.set(agentId, skipKey);
          process.stderr.write(
            `[hub] wake skipped for ${agentId}: ${res.reason ?? 'unknown'}${detail}\n`,
          );
        }

        if (this.db.unreadWakeableMailCount(agentId) === 0) return;

        if (res.reason === 'dirty_input') {
          if (res.detail === 'submit_settling') {
            const retryMs = this.opts.wakeSettleRetryMs ?? DEFAULT_WAKE_SETTLE_RETRY_MS;
            this.requestWakeCheck(agentId, retryMs);
          } else {
            const label = res.detail === 'wake_latched' ? 'wake pending' : 'unsent input';
            this.setWakeBlockedReason(agentId, label);
            const retryMs = this.opts.wakeDirtyRetryMs ?? DEFAULT_WAKE_DIRTY_RETRY_MS;
            this.requestWakeCheck(agentId, retryMs);
          }
        } else if (
          res.reason === 'disconnected' ||
          res.reason === 'not_found' ||
          res.reason === 'not_ready'
        ) {
          const retryMs = this.opts.wakeSettleRetryMs ?? DEFAULT_WAKE_SETTLE_RETRY_MS;
          this.requestWakeCheck(agentId, retryMs);
        }
      });
  }

  private armWakeLostTimer(agentId: string): void {
    this.clearWakeLostTimer(agentId);
    const waitMs = this.opts.wakeLostMs ?? DEFAULT_WAKE_LOST_MS;
    const timer = setTimeout(() => {
      this.wakeLostTimers.delete(agentId);
      if (this.stopping) return;
      const cur = this.db.getAgent(agentId);
      if (!cur || (cur.state !== 'idle' && cur.state !== 'waiting') || !cur.atPrompt) return;
      // Typed wake was swallowed without triggering a prompt hook: mark readiness unknown
      // (`atPrompt = false`) and surface `wake lost` without clearing ptyd's latch or retyping.
      const res = this.db.setAgentState(agentId, cur.state, { atPrompt: false });
      this.wakeBlockedReasons.set(agentId, 'wake lost');
      process.stderr.write(`[hub] wake lost for ${agentId}: no prompt_submit within ${waitMs}ms\n`);
      const updated = res.agent ?? this.db.getAgent(agentId);
      if (updated) {
        this.broadcast('agent.updated', this.decorateAgent(updated));
        this.refreshSwarmIfAgy(updated.engine);
      }
    }, waitMs);
    timer.unref?.();
    this.wakeLostTimers.set(agentId, timer);
  }

  private async restoreAgent(agent: AgentRecord, livePtydPid: number): Promise<void> {
    if (this.stopping || !this.ptyd.connected || this.restoringIds.has(agent.id)) return;
    const now = Date.now();
    const prevRestore = this.lastRestoreAt.get(agent.id) ?? 0;
    if (now - prevRestore < AUTO_RESTORE_THROTTLE_MS) {
      process.stderr.write(`[hub] auto-restore throttled for ${agent.id}; marking exited\n`);
      this.subagentTracker.removeParent(agent.id);
      const { agent: exited, changed } = this.db.markAgentExited(
        agent.id,
        'auto_restore_throttled',
      );
      if (changed && exited) {
        this.broadcast('agent.exited', {
          ...exited,
          activity: null,
          wakeBlockedReason: null,
          sessionTitle: null,
          exitCode: null,
          signal: null,
        });
      }
      this.clearPeerFromWaiters(agent.id);
      return;
    }
    if (!existsSync(agent.cwd)) {
      process.stderr.write(
        `[hub] auto-restore skipped for ${agent.id}: missing cwd ${agent.cwd}\n`,
      );
      this.subagentTracker.removeParent(agent.id);
      const { agent: exited, changed } = this.db.markAgentExited(
        agent.id,
        'auto_restore_missing_cwd',
      );
      if (changed && exited) {
        this.broadcast('agent.exited', {
          ...exited,
          activity: null,
          wakeBlockedReason: null,
          sessionTitle: null,
          exitCode: null,
          signal: null,
        });
      }
      this.clearPeerFromWaiters(agent.id);
      return;
    }

    this.restoringIds.add(agent.id);
    this.lastRestoreAt.set(agent.id, now);
    this.hooks.clearPointerHistory(agent.id);
    this.wakeTimestamps.delete(agent.id);
    this.clearWakeState(agent.id);
    this.sessionTitles.delete(agent.id);
    try {
      const extraArgs = agent.extraArgs ?? [];
      const resumeSessionId = agent.sessionId?.trim() || undefined;
      const initialSessionId =
        !resumeSessionId &&
        (agent.engine === 'claude' || agent.engine === 'pi') &&
        !hasExplicitSessionFlag(extraArgs)
          ? randomUUID()
          : undefined;
      const launch = buildEngineLaunch({
        agentId: agent.id,
        engine: agent.engine,
        launchDir: this.opts.launchDir,
        hooksSock: this.opts.hooksSock,
        hubSock: this.opts.hubSock,
        cwd: agent.cwd,
        sessionId: initialSessionId,
        resumeSessionId,
        extraArgs,
        repoRoot: this.opts.repoRoot,
      });
      const override = this.opts.commandOverride?.({
        agentId: agent.id,
        engine: agent.engine,
        cwd: agent.cwd,
        baseEnv: launch.env,
      });
      const file = override ? override.file : launch.file;
      const args = override ? override.args : launch.args;
      const env = override ? { ...launch.env, ...(override.env ?? {}) } : launch.env;

      const ptyInfo = await this.ptyd.spawn({
        ptyId: agent.id,
        file,
        args,
        cwd: agent.cwd,
        env,
      });
      if (initialSessionId) {
        this.db.setAgentSessionId(agent.id, initialSessionId);
      }
      this.db.markSpawnRunning(agent.id, ptyInfo.pid, livePtydPid);
      if (agent.detached) {
        this.db.setAgentDetached(agent.id, false);
      }
      // D9 restore: previously idle stays idle; previously working or waiting becomes waiting.
      // atPrompt stays false until SessionStart arrives so wake never fires mid-startup.
      const restoredState = agent.state === 'idle' ? 'idle' : 'waiting';
      this.db.setAgentState(agent.id, restoredState, { atPrompt: false });
      this.hooks.clearActivity(agent.id);
      this.clearSilenceTimer(agent.id);
      const updated = this.db.getAgent(agent.id);
      if (updated) {
        this.broadcast('agent.updated', this.decorateAgent(updated));
        this.refreshSwarmIfAgy(updated.engine);
      }
      process.stderr.write(
        `[hub] auto-restored ${agent.id} (${agent.engine}, seat ${agent.seat}, ${
          resumeSessionId ? `resume=${resumeSessionId}` : 'fresh session'
        }, pid ${ptyInfo.pid})\n`,
      );
    } catch (err) {
      cleanupLaunchDir(this.opts.launchDir, agent.id);
      process.stderr.write(
        `[hub] auto-restore failed for ${agent.id}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      this.subagentTracker.removeParent(agent.id);
      const { agent: exited, changed } = this.db.markAgentExited(agent.id, 'auto_restore_failed');
      if (changed && exited) {
        this.broadcast('agent.exited', {
          ...exited,
          activity: null,
          wakeBlockedReason: null,
          sessionTitle: null,
          exitCode: null,
          signal: null,
        });
      }
      this.clearPeerFromWaiters(agent.id);
    } finally {
      this.restoringIds.delete(agent.id);
    }
  }

  private clearWakeCheckTimer(agentId: string): void {
    const existing = this.wakeCheckTimers.get(agentId);
    if (existing) {
      clearTimeout(existing.timer);
      this.wakeCheckTimers.delete(agentId);
    }
  }

  private clearWakeLostTimer(agentId: string): void {
    const timer = this.wakeLostTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.wakeLostTimers.delete(agentId);
    }
  }

  private clearWakeState(agentId: string): void {
    this.clearWakeCheckTimer(agentId);
    this.clearWakeLostTimer(agentId);
    this.wakeInFlight.delete(agentId);
  }

  private armSilenceTimer(agentId: string, delayMs?: number): void {
    this.clearSilenceTimer(agentId);
    if (this.stopping) return;
    const waitMs = delayMs ?? this.opts.silenceWaitingMs ?? DEFAULT_SILENCE_WAITING_MS;
    const timer = setTimeout(() => {
      this.silenceTimers.delete(agentId);
      void this.checkSilenceTimeout(agentId);
    }, waitMs);
    timer.unref?.();
    this.silenceTimers.set(agentId, timer);
  }

  private async checkSilenceTimeout(agentId: string): Promise<void> {
    if (this.stopping || !this.ptyd.connected) return;
    const cur = this.db.getAgent(agentId);
    if (!cur || cur.state !== 'working') return;
    let livePtys: Awaited<ReturnType<PtydClient['list']>>;
    try {
      livePtys = await this.ptyd.list();
    } catch {
      return;
    }
    if (this.stopping) return;
    const latest = this.db.getAgent(agentId);
    if (!latest || latest.state !== 'working') return;
    const pty = livePtys.find((p) => p.ptyId === agentId);
    if (pty) {
      const silenceMs = this.opts.silenceWaitingMs ?? DEFAULT_SILENCE_WAITING_MS;
      const elapsed = Date.now() - pty.lastActivityAt;
      if (elapsed < silenceMs) {
        this.armSilenceTimer(agentId, Math.max(25, silenceMs - elapsed));
        return;
      }
    }
    this.hooks.clearActivity(agentId);
    // Leave atPrompt untouched (false) so a permission/stalled dialog is never wake-eligible.
    const res = this.db.setAgentState(agentId, 'waiting');
    if (res.agent && res.changed) {
      this.broadcast('agent.updated', this.decorateAgent(res.agent));
    }
  }

  private clearSilenceTimer(agentId: string): void {
    const timer = this.silenceTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.silenceTimers.delete(agentId);
    }
  }

  private sendHubNotice(toId: string, body: string): MailRecord {
    const mail = this.db.sendMail({ fromId: 'hub', toId, kind: 'mail', body });
    this.broadcast('mail.sent', mail);
    this.requestWakeCheck(toId);
    return mail;
  }

  private formatDroppedReplyNotice(
    peer: { id: string; name: string },
    reason: 'idle' | 'dismissed' | 'exited',
    lastText?: string,
  ): string {
    if (reason === 'exited') {
      return `Agent ${peer.name} (${peer.id}) exited without sending you a mail reply.`;
    }
    if (reason === 'dismissed') {
      return `Agent ${peer.name} (${peer.id}) had its waiting prompt dismissed and is now idle without sending you a mail reply. Follow up with \`fleacircus mail --to ${peer.id}\` only if you still need a response.`;
    }
    const normalized = typeof lastText === 'string' ? lastText.replace(/\s+/g, ' ').trim() : '';
    if (normalized) {
      const snippet =
        normalized.length > 240 ? `${normalized.slice(0, 239).trimEnd()}…` : normalized;
      return `Agent ${peer.name} (${peer.id}) finished its turn and went idle without sending you a mail reply. Last message: "${snippet}" — follow up with \`fleacircus mail --to ${peer.id}\` only if you still need a response.`;
    }
    return `Agent ${peer.name} (${peer.id}) finished its turn and went idle without sending you a mail reply. Follow up with \`fleacircus mail --to ${peer.id}\` only if you still need a response.`;
  }

  private clearPeerFromWaiters(
    peerId: string,
    opts?: { notifyExited?: boolean; peerName?: string },
  ): void {
    for (const updated of this.db.removePeerFromAllWaitingOn(peerId)) {
      this.broadcast('agent.updated', this.decorateAgent(updated));
      if (opts?.notifyExited) {
        this.sendHubNotice(
          updated.id,
          this.formatDroppedReplyNotice({ id: peerId, name: opts.peerName ?? peerId }, 'exited'),
        );
        continue;
      }
      if (updated.state === 'idle') {
        this.settleWaitersFor(updated.id);
      }
    }
  }

  /**
   * When a peer settles to `idle` with no open waits of its own, close any agent's wait on it
   * once that peer has no unread mail left from the waiter (cascading transitively if needed).
   * When invoked directly on turn end or waiting dismissal, notifies each affected waiter via
   * a one-way `hub` notice so dropped replies never silently stall the waiter.
   */
  private settleWaitersFor(
    startPeerId: string,
    opts?: { reason?: 'idle' | 'dismissed'; lastText?: string },
  ): void {
    const queue: string[] = [startPeerId];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const peerId = queue.shift();
      if (!peerId || visited.has(peerId)) continue;
      visited.add(peerId);
      const peer = this.db.getAgent(peerId);
      if (
        !peer ||
        peer.state !== 'idle' ||
        peer.waitingOn.length > 0 ||
        this.hooks.isBackgroundActive(peerId) ||
        this.db.unreadWakeableMailCount(peerId) > 0
      ) {
        continue;
      }
      for (const waiter of this.db.listAgentsWaitingOn(peerId)) {
        if (this.db.hasUnreadMailFrom(peerId, waiter.id)) continue;
        const res = this.db.removeWaitingOn(waiter.id, peerId);
        if (res.agent && res.changed) {
          this.broadcast('agent.updated', this.decorateAgent(res.agent));
          if (peerId === startPeerId && opts?.reason && res.agent.state !== 'exited') {
            this.sendHubNotice(
              res.agent.id,
              this.formatDroppedReplyNotice(peer, opts.reason, opts.lastText),
            );
            continue;
          }
          if (res.agent.state === 'idle' && res.agent.waitingOn.length === 0) {
            queue.push(res.agent.id);
          }
        }
      }
    }
  }

  private broadcast(event: string, data: unknown): void {
    for (const sock of this.subscribers) {
      writeJsonLine(sock, { event, data });
    }
  }
}
