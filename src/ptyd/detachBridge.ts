import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import * as net from 'node:net';
import { join } from 'node:path';
import { ensureSecureDir } from '../shared/protocol.js';
import { sanitizeOscTitle } from './termModes.js';

export type KittyLaunchPlan =
  | {
      ok: true;
      mode: 'remote' | 'fresh';
      file: string;
      args: string[];
      env: Record<string, string>;
    }
  | { ok: false; mode: 'none'; error: string };

/** Pure kitty launch ladder (no ELECTRON_RUN_AS_NODE needed — ptyd uses plain Node 24). */
/** Compute whether to open a detached terminal via kitty remote control or a fresh kitty window. */
export function kittyLaunchPlan(o: {
  kittySocketExists: boolean;
  kittySocket: string | null;
  kittyBin: string | null;
  nodeExecPath: string;
  clientScript: string;
  dataSock: string;
  ctlSock: string;
}): KittyLaunchPlan {
  if (!o.kittyBin) return { ok: false, mode: 'none', error: 'kitty is not installed' };
  const clientArgv = [o.nodeExecPath, o.clientScript, o.dataSock, o.ctlSock];
  // Omit `--title` on both launch paths: fresh `kitty --title` permanently locks the OS window
  // titlebar, and `kitty @ launch --title` sets `override_title` which blocks all child OSC 0/2
  // title updates. DetachBridge emits OSC 2 on connect so the title starts accurate and stays live.
  if (o.kittySocketExists && o.kittySocket) {
    return {
      ok: true,
      mode: 'remote',
      file: o.kittyBin,
      args: ['@', '--to', `unix:${o.kittySocket}`, 'launch', '--type=window', ...clientArgv],
      env: {},
    };
  }
  return {
    ok: true,
    mode: 'fresh',
    file: o.kittyBin,
    args: [...clientArgv],
    env: {},
  };
}

/** Discover an active kitty remote-control Unix socket on Linux. */
/** Locate an active kitty control socket from explicit override, env, or `/run/user/$UID`. */
export function discoverKittySocket(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const clean = (raw?: string): string | null => {
    if (!raw) return null;
    const path = raw.startsWith('unix:') ? raw.slice(5) : raw;
    return existsSync(path) ? path : null;
  };
  const fromExplicit = clean(explicit);
  if (fromExplicit) return fromExplicit;
  const fromEnv = clean(env.KITTY_LISTEN_ON);
  if (fromEnv) return fromEnv;

  const xdg = env.XDG_RUNTIME_DIR;
  if (!xdg || !existsSync(xdg)) return null;
  try {
    const candidates = readdirSync(xdg)
      .filter((name) => name.startsWith('kitty.sock'))
      .map((name) => {
        const full = join(xdg, name);
        try {
          return { full, mtime: statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtime: number } => x !== null)
      .sort((a, b) => b.mtime - a.mtime);
    return candidates[0]?.full ?? null;
  } catch {
    return null;
  }
}

/** Return the first executable matching `name` on `PATH`, or `null` if absent. */
export function findBinary(name: string): string | null {
  const res = spawnSync('which', [name], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim().split('\n')[0] ?? null;
  return null;
}

const HELLO_WAIT_MS = 150;

export interface DetachDeps {
  socketDir: string;
  connectTimeoutMs?: number;
  ptyExists(id: string): boolean;
  ptySize(id: string): { cols: number; rows: number } | null;
  ptyWrite(id: string, data: string): void;
  ptyResize(id: string, cols: number, rows: number): void;
  ptyOutputTail(id: string): string;
  ptyModeState?(id: string): { altScreen: boolean; modeHeader: string; title?: string | null };
  tapOutput(id: string, fn: ((data: string) => void) | null): void;
  launchKitty(o: { dataSock: string; ctlSock: string; title: string; kittySocket?: string }): {
    ok: boolean;
    error?: string;
  };
  notify(event: { id: string; detached: boolean; error?: string }): void;
  log(message: string): void;
}

interface DetachState {
  dataServer: net.Server;
  ctlServer: net.Server;
  dataSock: string;
  ctlSock: string;
  fallbackTitle: string;
  client: net.Socket | null;
  ctl: net.Socket | null;
  timer: ReturnType<typeof setTimeout> | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
  pendingHello: { cols: number; rows: number } | null;
  outputStarted: boolean;
}

function listenRaw(sockPath: string, onConn: (s: net.Socket) => void): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    try {
      if (existsSync(sockPath)) unlinkSync(sockPath);
    } catch {
      /* best-effort */
    }
    const server = net.createServer(onConn);
    server.once('error', reject);
    server.listen(sockPath, () => resolve(server));
  });
}

function destroyServer(server: net.Server, sockPath: string): void {
  try {
    server.close();
  } catch {
    /* ignore */
  }
  try {
    if (existsSync(sockPath)) unlinkSync(sockPath);
  } catch {
    /* ignore */
  }
}

/** Manages per-agent raw Unix bridges that hand PTY I/O and winsize over to external kitty windows. */
export class DetachBridge {
  private readonly active = new Map<string, DetachState>();
  private readonly pending = new Set<string>();

  constructor(private readonly deps: DetachDeps) {}

  isDetached(id: string): boolean {
    return this.active.has(id);
  }

  async detach(
    id: string,
    title?: string,
    kittySocket?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.active.has(id)) return { ok: true };
    if (this.pending.has(id)) return { ok: false, error: `detach already in progress for ${id}` };
    if (!this.deps.ptyExists(id)) return { ok: false, error: `pty not found: ${id}` };

    this.pending.add(id);
    try {
      ensureSecureDir(this.deps.socketDir);
      const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
      const dataSock = join(this.deps.socketDir, `${safeId}.data.sock`);
      const ctlSock = join(this.deps.socketDir, `${safeId}.ctl.sock`);

      const fallbackTitle = title || `fleacircus · ${id}`;
      const state: DetachState = {
        dataServer: null as unknown as net.Server,
        ctlServer: null as unknown as net.Server,
        dataSock,
        ctlSock,
        fallbackTitle,
        client: null,
        ctl: null,
        timer: null,
        helloTimer: null,
        pendingHello: null,
        outputStarted: false,
      };

      try {
        state.dataServer = await listenRaw(dataSock, (sock) => this.onDataConn(id, state, sock));
        state.ctlServer = await listenRaw(ctlSock, (sock) => this.onCtlConn(id, state, sock));
      } catch (err) {
        if (state.dataServer) destroyServer(state.dataServer, dataSock);
        if (state.ctlServer) destroyServer(state.ctlServer, ctlSock);
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      this.active.set(id, state);
      const timeoutMs = this.deps.connectTimeoutMs ?? 10_000;
      state.timer = setTimeout(() => {
        if (!state.client) {
          this.deps.log(`detach connect timeout for ${id}`);
          this.teardown(id, false, 'kitty client did not connect in time');
        }
      }, timeoutMs);

      const launch = this.deps.launchKitty({
        dataSock,
        ctlSock,
        title: fallbackTitle,
        kittySocket,
      });
      if (!launch.ok) {
        this.teardown(id, false, launch.error ?? 'failed to launch kitty');
        return { ok: false, error: launch.error ?? 'failed to launch kitty' };
      }

      this.deps.notify({ id, detached: true });
      return { ok: true };
    } finally {
      this.pending.delete(id);
    }
  }

  reattach(id: string): { ok: boolean } {
    if (!this.active.has(id)) return { ok: true };
    this.teardown(id, true);
    return { ok: true };
  }

  onPtyExit(id: string): void {
    if (!this.active.has(id)) return;
    this.teardown(id, true);
  }

  disposeAll(): void {
    for (const id of [...this.active.keys()]) {
      this.teardown(id, true);
    }
  }

  private onDataConn(id: string, state: DetachState, sock: net.Socket): void {
    if (this.active.get(id) !== state || state.client) {
      sock.destroy();
      return;
    }
    state.client = sock;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }

    // Preserve multi-byte UTF-8 characters split across TCP/Unix chunks!
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      this.deps.ptyWrite(id, chunk);
    });

    const onEnd = () => {
      if (this.active.get(id) === state) {
        this.teardown(id, false);
      }
    };
    sock.once('close', onEnd);
    sock.once('error', onEnd);

    if (state.pendingHello) {
      const hello = state.pendingHello;
      state.pendingHello = null;
      this.startOutput(id, state, hello);
    } else {
      state.helloTimer = setTimeout(() => {
        state.helloTimer = null;
        this.startOutput(id, state, null);
      }, HELLO_WAIT_MS);
    }
  }

  private startOutput(
    id: string,
    state: DetachState,
    helloSize: { cols: number; rows: number } | null,
  ): void {
    if (this.active.get(id) !== state || !state.client || state.outputStarted) return;
    state.outputStarted = true;
    if (state.helloTimer) {
      clearTimeout(state.helloTimer);
      state.helloTimer = null;
    }

    const sock = state.client;
    const installTap = () => {
      this.deps.tapOutput(id, (chunk) => {
        if (!sock.destroyed && sock.writable) {
          sock.write(chunk);
        }
      });
    };

    const modeState = this.deps.ptyModeState?.(id);
    const onAltScreen = modeState?.altScreen ?? false;
    const modeHeader = modeState?.modeHeader ?? '';
    const resolvedTitle = sanitizeOscTitle(modeState?.title || state.fallbackTitle);
    const titleSeq = resolvedTitle ? `\x1b]2;${resolvedTitle}\x07` : '';

    let sizeChanged = false;
    if (helloSize) {
      const prev = this.deps.ptySize(id);
      sizeChanged = prev !== null && (prev.cols !== helloSize.cols || prev.rows !== helloSize.rows);
    }

    // Repaint mode: when Kitty's geometry differs OR the child is on the alternate screen,
    // emit only the active terminal mode header + resolved OSC 2 title and force a SIGWINCH redraw.
    if (helloSize && (sizeChanged || onAltScreen)) {
      const header = `${modeHeader}${titleSeq}`;
      if (header) {
        try {
          sock.write(header);
        } catch {
          /* client closed */
        }
      }
      installTap();
      if (!sizeChanged && helloSize.cols > 12) {
        // Identical TIOCSWINSZ emits no SIGWINCH; nudge cols-1 -> cols so alt-screen TUIs repaint.
        this.deps.ptyResize(id, helloSize.cols - 1, helloSize.rows);
      }
      this.deps.ptyResize(id, helloSize.cols, helloSize.rows);
      return;
    }

    // History mode (equal size + primary screen, or data-only fallback without hello).
    if (helloSize) {
      this.deps.ptyResize(id, helloSize.cols, helloSize.rows);
    }
    const tail = this.deps.ptyOutputTail(id);
    const initial = `${tail}${titleSeq}`;
    if (initial) {
      try {
        sock.write(initial);
      } catch {
        /* client closed */
      }
    }
    installTap();
  }

  private onCtlConn(id: string, state: DetachState, sock: net.Socket): void {
    if (this.active.get(id) !== state || state.ctl) {
      sock.destroy();
      return;
    }
    state.ctl = sock;
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let idx = buf.indexOf('\n');
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          try {
            const msg = JSON.parse(line) as { t?: string; cols?: number; rows?: number };
            if (
              (msg.t === 'hello' || msg.t === 'resize') &&
              typeof msg.cols === 'number' &&
              typeof msg.rows === 'number' &&
              msg.cols > 0 &&
              msg.rows > 0
            ) {
              const cols = Math.floor(msg.cols);
              const rows = Math.floor(msg.rows);
              if (msg.t === 'hello' && !state.outputStarted) {
                if (state.client) {
                  this.startOutput(id, state, { cols, rows });
                } else {
                  state.pendingHello = { cols, rows };
                }
              } else if (msg.t === 'resize' && !state.outputStarted && state.pendingHello) {
                state.pendingHello = { cols, rows };
              } else {
                this.deps.ptyResize(id, cols, rows);
              }
            }
          } catch {
            /* ignore malformed ctl frame */
          }
        }
        idx = buf.indexOf('\n');
      }
    });
    sock.once('error', () => {
      /* handled by data close */
    });
  }

  private teardown(id: string, sendBye: boolean, error?: string): void {
    const state = this.active.get(id);
    if (!state) return;
    this.active.delete(id);
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.helloTimer) {
      clearTimeout(state.helloTimer);
      state.helloTimer = null;
    }
    this.deps.tapOutput(id, null);

    if (sendBye && state.ctl && !state.ctl.destroyed) {
      try {
        state.ctl.write('{"t":"bye"}\n');
      } catch {
        /* ignore */
      }
    }
    try {
      state.client?.destroy();
    } catch {
      /* ignore */
    }
    try {
      state.ctl?.destroy();
    } catch {
      /* ignore */
    }
    destroyServer(state.dataServer, state.dataSock);
    destroyServer(state.ctlServer, state.ctlSock);
    this.deps.notify({ id, detached: false, error });
  }
}
