import { NdjsonClient } from '../shared/protocol.js';
import { type AgentRecord, PROTOCOL_VERSION, type PtyInfo } from '../shared/types.js';
import type { HubDb } from './db.js';

const SILENCE_WAITING_MS = 90_000;

export interface PtydCallbacks {
  onPtyExit(ptyId: string, exitCode: number | null, signal: number | null): void;
  onPtyDetached(ptyId: string, detached: boolean, error?: string): void;
  onPtyTitle?(ptyId: string, title: string | null): void;
  onConnectionChanged(connected: boolean, ptydVersion: number | null): void;
  onReconciled?(livePtys: PtyInfo[]): void;
  onAgentNeedsRestore?(agent: AgentRecord, livePtydPid: number): void;
}

/** Reconnecting `hub -> ptyd` client that enforces protocol versioning and reconciles live PTYs. */
export class PtydClient {
  private readonly client: NdjsonClient;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private _version: number | null = null;
  private _ptydPid: number | null = null;

  constructor(
    private readonly ptydSock: string,
    private readonly db: HubDb,
    private readonly cb: PtydCallbacks,
    private readonly silenceWaitingMs = SILENCE_WAITING_MS,
  ) {
    this.client = new NdjsonClient(ptydSock);
    this.client.onEvent((ev) => {
      const d = (ev.data ?? {}) as Record<string, unknown>;
      const ptyId = typeof d.ptyId === 'string' ? d.ptyId : '';
      if (!ptyId) return;
      if (ev.event === 'pty.exit') {
        this.cb.onPtyExit(
          ptyId,
          typeof d.exitCode === 'number' ? d.exitCode : null,
          typeof d.signal === 'number' ? d.signal : null,
        );
      } else if (ev.event === 'pty.detached') {
        this.cb.onPtyDetached(
          ptyId,
          Boolean(d.detached),
          typeof d.error === 'string' ? d.error : undefined,
        );
      } else if (ev.event === 'pty.title') {
        const title = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : null;
        this.cb.onPtyTitle?.(ptyId, title);
      }
    });
    this.client.onClose(() => {
      this._version = null;
      this._ptydPid = null;
      this.cb.onConnectionChanged(false, null);
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  get connected(): boolean {
    return this.client.connected;
  }

  get protocolVersion(): number | null {
    return this._version;
  }

  get ptydPid(): number | null {
    return this._ptydPid;
  }

  async connectAndReconcile(): Promise<boolean> {
    try {
      await this.client.connect(2000);
      const ping = await this.client.call<{ protocolVersion: number; pid: number }>('ping');
      // Major-version check: additive minor bumps (1.x) stay compatible without restarting ptyd.
      if (Math.floor(ping.protocolVersion) !== PROTOCOL_VERSION) {
        this.client.close();
        throw new Error(
          `incompatible ptyd protocol version: got ${ping.protocolVersion}, expected ${PROTOCOL_VERSION}.x`,
        );
      }
      this._version = ping.protocolVersion;
      this._ptydPid = typeof ping.pid === 'number' ? ping.pid : null;

      // Subscribe BEFORE list so no exit/detach event slips through the gap.
      await this.client.call('subscribe');
      const livePtys = await this.client.call<PtyInfo[]>('list');
      this.reconcile(livePtys, this._ptydPid);
      this.cb.onConnectionChanged(true, this._version);
      return true;
    } catch (err) {
      this._version = null;
      this._ptydPid = null;
      this.cb.onConnectionChanged(false, null);
      if (err instanceof Error && err.message.startsWith('incompatible ptyd protocol')) {
        throw err;
      }
      if (!this.stopped) this.scheduleReconnect();
      return false;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.client.close();
  }

  list(): Promise<PtyInfo[]> {
    return this.client.call<PtyInfo[]>('list');
  }

  spawn(params: {
    ptyId: string;
    file: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
    cols?: number;
    rows?: number;
  }): Promise<PtyInfo> {
    return this.client.call<PtyInfo>('spawn', params);
  }

  write(ptyId: string, text: string): Promise<{ written: boolean }> {
    return this.client.call<{ written: boolean }>('write', {
      ptyId,
      b64: Buffer.from(text, 'utf8').toString('base64'),
    });
  }

  async clearDirty(ptyId: string): Promise<{ cleared: boolean; reason?: string }> {
    if (!this.connected) return { cleared: false, reason: 'disconnected' };
    try {
      return await this.client.call<{ cleared: boolean; reason?: string }>('clearDirty', { ptyId });
    } catch {
      return { cleared: false, reason: 'error' };
    }
  }

  async wake(
    ptyId: string,
    text: string,
    opts?: { requireBracketedPaste?: boolean },
  ): Promise<{ typed: boolean; reason?: string; detail?: string }> {
    if (!this.connected) return { typed: false, reason: 'disconnected' };
    try {
      return await this.client.call<{ typed: boolean; reason?: string; detail?: string }>('wake', {
        ptyId,
        text,
        ...(opts?.requireBracketedPaste ? { requireBracketedPaste: true } : {}),
      });
    } catch (err) {
      if (!this.connected) return { typed: false, reason: 'disconnected' };
      return { typed: false, reason: err instanceof Error ? err.message : 'error' };
    }
  }

  detach(ptyId: string, title?: string, kittySocket?: string): Promise<{ detached: boolean }> {
    return this.client.call<{ detached: boolean }>('detach', { ptyId, title, kittySocket });
  }

  reattach(ptyId: string): Promise<{ detached: boolean }> {
    return this.client.call<{ detached: boolean }>('reattach', { ptyId });
  }

  kill(ptyId: string): Promise<{ killed: boolean }> {
    return this.client.call<{ killed: boolean }>('kill', { ptyId });
  }

  private reconcile(livePtys: PtyInfo[], livePtydPid: number | null): void {
    const byId = new Map(livePtys.map((p) => [p.ptyId, p]));
    const now = Date.now();
    const liveIds = new Set<string>();
    const autoRestoreEnabled = process.env.FLEACIRCUS_AUTO_RESTORE !== '0';
    const toRestore: AgentRecord[] = [];
    for (const agent of this.db.listAgents(false)) {
      liveIds.add(agent.id);
      const live = byId.get(agent.id);
      if (!live) {
        // D9: If ptyd restarted (new PID or reboot), auto-restore every non-exited agent
        // seamlessly in place; if ptyd is the SAME process, the agent exited voluntarily while
        // hub was down so mark it exited cleanly.
        const ptydRestarted = livePtydPid !== null && agent.ptydPid !== livePtydPid;
        if (autoRestoreEnabled && ptydRestarted && this.cb.onAgentNeedsRestore) {
          toRestore.push(agent);
        } else {
          this.db.markAgentExited(agent.id, 'reconcile_missing_pty');
        }
        continue;
      }
      if (agent.pid !== live.pid || agent.state === 'spawning' || agent.ptydPid !== livePtydPid) {
        this.db.markSpawnRunning(agent.id, live.pid, livePtydPid);
      }
      if (agent.detached !== live.detached) {
        this.db.setAgentDetached(agent.id, live.detached);
      }
      // Keep existing `waiting` rows untouched across hub restarts (never turn a silent
      // permission/stalled wait into idle). A silent `working` PTY becomes `waiting` (atPrompt=false).
      if (agent.state === 'working' && now - live.lastActivityAt > this.silenceWaitingMs) {
        this.db.setAgentState(agent.id, 'waiting', { atPrompt: false });
      }
    }
    // Revive any live PTY whose DB row was marked exited (prevents orphaned running CLIs).
    for (const live of livePtys) {
      if (liveIds.has(live.ptyId)) continue;
      const existing = this.db.getAgent(live.ptyId);
      if (existing && existing.state === 'exited') {
        this.db.reviveRunningAgent(
          live.ptyId,
          live.pid,
          live.detached,
          now - live.lastActivityAt > this.silenceWaitingMs ? 'waiting' : 'working',
          false,
        );
        if (livePtydPid !== null) {
          this.db.setAgentPtydPid(live.ptyId, livePtydPid);
        }
      }
    }

    if (livePtydPid !== null && this.cb.onAgentNeedsRestore) {
      for (const agent of toRestore) {
        this.cb.onAgentNeedsRestore(agent, livePtydPid);
      }
    }
    this.cb.onReconciled?.(livePtys);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && !this.client.connected) {
        void this.connectAndReconcile();
      }
    }, 1000);
    this.reconnectTimer.unref();
  }
}
