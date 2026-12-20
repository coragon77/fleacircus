import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentExitedRecord,
  DetachErrorPayload,
  HubPushMessage,
  PtyPushMessage,
} from '../shared/ipc.js';
import {
  NdjsonClient,
  type RuntimePaths,
  ensureSecureDir,
  probeSocketAlive,
} from '../shared/protocol.js';
import type {
  AgentRecord,
  HubHealth,
  HubSnapshot,
  MailRecord,
  SwarmWorkerRecord,
} from '../shared/types.js';
import { withNodeBinOnPath } from './env.js';

const RECONNECT_BACKOFF_MS = [1000, 2000, 5000] as const;

async function waitForSocket(sockPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeSocketAlive(sockPath, 200)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/**
 * Spawn a detached Node 24 daemon writing stdout/stderr to a log file so it survives
 * Electron exit cleanly without re-execing under `stdio: 'ignore'`.
 */
export function spawnDetachedDaemon(o: {
  node24Bin: string;
  scriptPath: string;
  logPath: string;
  env: Record<string, string>;
}): void {
  const logFd = openSync(o.logPath, 'a', 0o600);
  try {
    const child = spawn(o.node24Bin, [o.scriptPath], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: o.env,
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
}

/**
 * Ensure `ptyd` and `hub` are running on Node 24+ under the captured login environment.
 * Safe to call repeatedly: live sockets are never killed or unlinked.
 */
export async function ensureDaemonsRunning(o: {
  paths: RuntimePaths;
  repoRoot: string;
  loginEnv: Record<string, string>;
  node24Bin: string;
  onlyHub?: boolean;
}): Promise<{ ptydUp: boolean; hubUp: boolean }> {
  ensureSecureDir(o.paths.stateDir);
  ensureSecureDir(o.paths.runDir);
  const daemonEnv = withNodeBinOnPath(o.loginEnv, o.node24Bin);

  let ptydUp = await probeSocketAlive(o.paths.ptydSock, 250);
  if (!ptydUp && !o.onlyHub) {
    spawnDetachedDaemon({
      node24Bin: o.node24Bin,
      scriptPath: join(o.repoRoot, 'dist', 'src', 'ptyd', 'index.js'),
      logPath: join(o.paths.stateDir, 'ptyd.log'),
      env: { ...daemonEnv, FLEACIRCUS_PTYD_DAEMON: '1' },
    });
    ptydUp = await waitForSocket(o.paths.ptydSock, 3500);
  }

  let hubUp = await probeSocketAlive(o.paths.hubSock, 250);
  if (!hubUp) {
    spawnDetachedDaemon({
      node24Bin: o.node24Bin,
      scriptPath: join(o.repoRoot, 'dist', 'src', 'hub', 'index.js'),
      logPath: join(o.paths.stateDir, 'hub.log'),
      env: daemonEnv,
    });
    hubUp = await waitForSocket(o.paths.hubSock, 3500);
  }
  return { ptydUp, hubUp };
}

/**
 * Electron-free `hub.sock` client bridge with automatic reconnect, full snapshot resync,
 * and rate-limited mid-session hub auto-respawn.
 */
export class HubBridge {
  private readonly client: NdjsonClient;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private consecutiveFailures = 0;
  private respawnTimestamps: number[] = [];
  private connecting: Promise<boolean> | null = null;

  constructor(
    private readonly hubSock: string,
    private readonly emit: (msg: HubPushMessage) => void,
    private readonly onAutoRespawnHub?: () => Promise<void>,
  ) {
    this.client = new NdjsonClient(hubSock);
    this.client.onEvent((ev) => {
      switch (ev.event) {
        case 'agent.updated':
          this.emit({ type: 'agent.updated', agent: ev.data as AgentRecord });
          break;
        case 'agent.exited':
          this.emit({ type: 'agent.exited', agent: ev.data as AgentExitedRecord });
          break;
        case 'agent.detach_error':
          this.emit({ type: 'agent.detach_error', payload: ev.data as DetachErrorPayload });
          break;
        case 'mail.sent':
          this.emit({ type: 'mail.sent', mail: ev.data as MailRecord });
          break;
        case 'mail.read':
          this.emit({
            type: 'mail.read',
            payload: ev.data as { agentId: string; count: number },
          });
          break;
        case 'hub.health':
          this.emit({ type: 'hub.health', health: ev.data as HubHealth });
          break;
        case 'swarm.updated':
          this.emit({ type: 'swarm.updated', workers: ev.data as SwarmWorkerRecord[] });
          break;
      }
    });
    this.client.onClose(() => {
      if (this.stopped) return;
      this.emit({ type: 'disconnected' });
      this.scheduleReconnect();
    });
  }

  get connected(): boolean {
    return this.client.connected;
  }

  async start(): Promise<boolean> {
    return this.tryConnect();
  }

  async call<T = unknown>(
    op: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<T> {
    if (!this.client.connected) {
      const ok = await this.tryConnect();
      if (!ok) throw new Error('hub is offline');
    }
    return this.client.call<T>(op, params, timeoutMs);
  }

  async refreshSnapshot(): Promise<HubSnapshot | null> {
    if (!this.client.connected) return null;
    try {
      const snapshot = await this.client.call<HubSnapshot>('snapshot');
      this.emit({ type: 'snapshot', snapshot });
      return snapshot;
    } catch {
      return null;
    }
  }

  close(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.client.close();
  }

  private tryConnect(): Promise<boolean> {
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        await this.client.connect(2000);
        await this.client.call('subscribe');
        const snapshot = await this.client.call<HubSnapshot>('snapshot');
        this.consecutiveFailures = 0;
        this.emit({ type: 'snapshot', snapshot });
        return true;
      } catch {
        this.consecutiveFailures += 1;
        this.emit({ type: 'disconnected' });
        if (!this.stopped) this.scheduleReconnect();
        return false;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    const delay =
      RECONNECT_BACKOFF_MS[Math.min(this.consecutiveFailures, RECONNECT_BACKOFF_MS.length - 1)] ??
      5000;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopped || this.client.connected) return;
      if (this.consecutiveFailures >= 3 && this.onAutoRespawnHub) {
        const now = Date.now();
        this.respawnTimestamps = this.respawnTimestamps.filter((ts) => now - ts < 60_000);
        if (this.respawnTimestamps.length < 3) {
          const alive = await probeSocketAlive(this.hubSock, 200);
          if (!alive) {
            this.respawnTimestamps.push(now);
            try {
              await this.onAutoRespawnHub();
            } catch {
              /* retry on next backoff */
            }
          }
        }
      }
      await this.tryConnect();
    }, delay);
    this.reconnectTimer.unref();
  }
}

/**
 * Direct `ptyd.sock` bridge: one control socket for write/resize plus one dedicated
 * attach stream socket per viewed `ptyId` so slow viewers never stall other terminals.
 */
export class PtyBridge {
  private readonly ctrl: NdjsonClient;
  private readonly streams = new Map<string, NdjsonClient>();
  private stopped = false;

  constructor(
    private readonly ptydSock: string,
    private readonly emit: (msg: PtyPushMessage) => void,
  ) {
    this.ctrl = new NdjsonClient(ptydSock);
  }

  private async ensureCtrl(): Promise<void> {
    if (!this.ctrl.connected) {
      await this.ctrl.connect(2000);
    }
  }

  async attach(ptyId: string): Promise<{ detached: boolean }> {
    // Replace any stale attach socket for this ptyId cleanly
    this.detachView(ptyId);
    const stream = new NdjsonClient(this.ptydSock);
    stream.onEvent((ev) => {
      const d = (ev.data ?? {}) as { ptyId?: string; b64?: string; replay?: boolean };
      if (d.ptyId !== ptyId || typeof d.b64 !== 'string') return;
      const text = Buffer.from(d.b64, 'base64').toString('utf8');
      if (ev.event === 'pty.data') {
        this.emit({ type: 'data', ptyId, text, replay: Boolean(d.replay) });
      } else if (ev.event === 'pty.resync') {
        this.emit({ type: 'resync', ptyId, text });
      }
    });
    stream.onClose(() => {
      if (this.streams.get(ptyId) === stream) {
        this.streams.delete(ptyId);
        if (!this.stopped) this.emit({ type: 'closed', ptyId });
      }
    });
    this.streams.set(ptyId, stream);
    try {
      await stream.connect(2000);
      const res = await stream.call<{ attached: boolean; detached: boolean }>('attach', { ptyId });
      return { detached: Boolean(res.detached) };
    } catch (err) {
      this.detachView(ptyId);
      throw err;
    }
  }

  detachView(ptyId: string): void {
    const existing = this.streams.get(ptyId);
    if (existing) {
      this.streams.delete(ptyId);
      existing.close();
    }
  }

  async write(ptyId: string, data: string): Promise<void> {
    await this.ensureCtrl();
    await this.ctrl.call('write', {
      ptyId,
      b64: Buffer.from(data, 'utf8').toString('base64'),
    });
  }

  async resize(ptyId: string, cols: number, rows: number): Promise<void> {
    await this.ensureCtrl();
    await this.ctrl.call('resize', { ptyId, cols, rows });
  }

  close(): void {
    this.stopped = true;
    for (const s of this.streams.values()) s.close();
    this.streams.clear();
    this.ctrl.close();
  }
}
