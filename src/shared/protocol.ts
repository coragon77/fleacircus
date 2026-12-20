import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import * as net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface RuntimePaths {
  stateDir: string;
  runDir: string;
  configPath: string;
  dbPath: string;
  ptydSock: string;
  hubSock: string;
  hooksSock: string;
  detachDir: string;
  launchDir: string;
}

/** Resolve default state, config, and runtime socket paths for fleacircus. */
export function resolveRuntimePaths(env: NodeJS.ProcessEnv = process.env): RuntimePaths {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const stateDir =
    env.FLEACIRCUS_HOME ||
    (env.XDG_STATE_HOME
      ? join(env.XDG_STATE_HOME, 'fleacircus')
      : join(homedir(), '.local', 'state', 'fleacircus'));
  const configDir =
    env.FLEACIRCUS_CONFIG_DIR ||
    (env.XDG_CONFIG_HOME
      ? join(env.XDG_CONFIG_HOME, 'fleacircus')
      : join(homedir(), '.config', 'fleacircus'));
  const runDir =
    env.FLEACIRCUS_RUN_DIR ||
    (env.XDG_RUNTIME_DIR
      ? join(env.XDG_RUNTIME_DIR, 'fleacircus')
      : join('/tmp', `fleacircus-${uid}`));
  return {
    stateDir,
    runDir,
    configPath: join(configDir, 'config.json'),
    dbPath: join(stateDir, 'fleacircus.db'),
    ptydSock: join(runDir, 'ptyd.sock'),
    hubSock: join(runDir, 'hub.sock'),
    hooksSock: join(runDir, 'hooks.sock'),
    detachDir: join(runDir, 'detach'),
    launchDir: join(runDir, 'launch'),
  };
}

/** Ensure a runtime/state directory exists with owner-only 0700 permissions. */
export function ensureSecureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best-effort on filesystems without chmod */
  }
}

export class AlreadyRunningError extends Error {
  constructor(sockPath: string) {
    super(`another process is already listening on ${sockPath}`);
    this.name = 'AlreadyRunningError';
  }
}

/**
 * Probe a Unix socket before unlinking: returns true if a live server accepts
 * OR if the probe times out (busy server — never unlink on ambiguity).
 * Only ENOENT / ECONNREFUSED indicates a dead socket safe to unlink.
 */
export function probeSocketAlive(sockPath: string, timeoutMs = 300): Promise<boolean> {
  if (!existsSync(sockPath)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.connect(sockPath);
    let settled = false;
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(alive);
    };
    // Ambiguous timeout -> assume alive so we never unlink a busy ptyd.sock!
    const timer = setTimeout(() => done(true), timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('error', (err: NodeJS.ErrnoException) => {
      const dead = err.code === 'ECONNREFUSED' || err.code === 'ENOENT';
      done(!dead);
    });
  });
}

/** Probe a Unix socket for a live listener, unlink only if stale, then listen with mode 0600. */
export async function probeAndListen(
  sockPath: string,
  onConnection: (socket: net.Socket) => void,
): Promise<net.Server> {
  if (await probeSocketAlive(sockPath)) {
    throw new AlreadyRunningError(sockPath);
  }
  try {
    if (existsSync(sockPath)) unlinkSync(sockPath);
  } catch {
    /* race or already gone */
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer(onConnection);
    server.once('error', reject);
    server.listen(sockPath, () => {
      try {
        chmodSync(sockPath, 0o600);
      } catch {
        /* best-effort */
      }
      resolve(server);
    });
  });
}

/** Attach a newline-delimited UTF-8 line reader to a Unix socket. */
export function attachLineReader(socket: net.Socket, onLine: (line: string) => void): void {
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) onLine(line);
      idx = buf.indexOf('\n');
    }
  });
}

/** Write one JSON-encoded NDJSON line if the socket is still writable. */
export function writeJsonLine(socket: net.Socket, payload: unknown): boolean {
  if (socket.destroyed || !socket.writable) return false;
  return socket.write(`${JSON.stringify(payload)}\n`);
}

export interface RpcRequest {
  id: number;
  op: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse<T = unknown> {
  id: number;
  ok: boolean;
  result?: T;
  error?: string;
}

export interface PushEvent {
  event: string;
  data: unknown;
}

/** Lightweight NDJSON RPC + push-event client over a Unix socket. */
export class NdjsonClient {
  private socket: net.Socket | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private eventHandlers = new Set<(ev: PushEvent) => void>();
  private closeHandlers = new Set<() => void>();

  constructor(private readonly sockPath: string) {}

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  connect(timeoutMs = 3000): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.sockPath);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`timeout connecting to ${this.sockPath}`));
      }, timeoutMs);
      sock.once('connect', () => {
        clearTimeout(timer);
        this.socket = sock;
        attachLineReader(sock, (line) => this.handleLine(line));
        sock.on('close', () => {
          this.socket = null;
          for (const [, p] of this.pending) {
            if (p.timer) clearTimeout(p.timer);
            p.reject(new Error(`socket closed: ${this.sockPath}`));
          }
          this.pending.clear();
          for (const h of this.closeHandlers) h();
        });
        resolve();
      });
      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  onEvent(handler: (ev: PushEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  call<T = unknown>(op: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      return Promise.reject(new Error(`not connected to ${this.sockPath}`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: {
        resolve: (v: unknown) => void;
        reject: (e: Error) => void;
        timer?: ReturnType<typeof setTimeout>;
      } = {
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`rpc timeout (${op})`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      writeJsonLine(sock, { id, op, params: params ?? {} });
    });
  }

  close(): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(typeof msg.error === 'string' ? msg.error : 'rpc error'));
      return;
    }
    if (typeof msg.event === 'string') {
      const ev: PushEvent = { event: msg.event, data: msg.data };
      for (const h of this.eventHandlers) h(ev);
    }
  }
}

/** One-shot RPC helper for CLI commands and short scripts. */
export async function rpcCallOnce<T = unknown>(
  sockPath: string,
  op: string,
  params?: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<T> {
  const client = new NdjsonClient(sockPath);
  await client.connect(Math.min(timeoutMs > 0 ? timeoutMs : 3000, 3000));
  try {
    return await client.call<T>(op, params, timeoutMs);
  } finally {
    client.close();
  }
}
