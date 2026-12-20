import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, Menu, app, clipboard, dialog, ipcMain, screen } from 'electron';
import type { HubPushMessage, PtyPushMessage, SpawnAgentParams } from '../shared/ipc.js';
import { resolveRuntimePaths } from '../shared/protocol.js';
import { HubBridge, PtyBridge, ensureDaemonsRunning } from './bridges.js';
import { pickTargetDisplay } from './display.js';
import { captureLoginEnv, resolveNode24Binary } from './env.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..');

let mainWindow: BrowserWindow | null = null;
let hubBridge: HubBridge | null = null;
let ptyBridge: PtyBridge | null = null;

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

async function boot(): Promise<void> {
  // Single-instance lock: two windows must never fight over PTY resize dimensions.
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // Remove default Electron menu so Ctrl+W / Ctrl+R / Ctrl+Q reach xterm.js untouched.
  Menu.setApplicationMenu(null);

  const loginEnv = captureLoginEnv();
  const paths = resolveRuntimePaths(loginEnv);
  const autoStart = loginEnv.FLEACIRCUS_AUTO_START !== '0';
  let node24Bin: string | null = null;

  if (autoStart) {
    try {
      node24Bin = resolveNode24Binary(loginEnv);
      await ensureDaemonsRunning({ paths, repoRoot: REPO_ROOT, loginEnv, node24Bin });
    } catch (err) {
      process.stderr.write(
        `[fleacircus] daemon auto-boot warning: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  const respawnHub = async () => {
    if (!node24Bin) node24Bin = resolveNode24Binary(loginEnv);
    await ensureDaemonsRunning({
      paths,
      repoRoot: REPO_ROOT,
      loginEnv,
      node24Bin,
      onlyHub: true,
    });
  };

  hubBridge = new HubBridge(
    paths.hubSock,
    (msg: HubPushMessage) => sendToRenderer('hub:event', msg),
    autoStart ? respawnHub : undefined,
  );
  ptyBridge = new PtyBridge(paths.ptydSock, (msg: PtyPushMessage) =>
    sendToRenderer('pty:event', msg),
  );

  // IPC surface (narrow, typed, zero raw fs/shell)
  ipcMain.handle('hub:snapshot', async () => {
    if (!hubBridge) throw new Error('hub bridge not initialized');
    return hubBridge.call('snapshot');
  });
  ipcMain.handle('hub:restart', async () => {
    await respawnHub();
    await hubBridge?.start();
  });
  ipcMain.handle('agent:spawn', async (_ev, params: SpawnAgentParams) => {
    return hubBridge?.call('agent.spawn', params as unknown as Record<string, unknown>);
  });
  ipcMain.handle('agent:setSkin', async (_ev, id: string, skin: number, onlyIfUnset?: boolean) => {
    return hubBridge?.call('agent.setSkin', { id, skin, onlyIfUnset: Boolean(onlyIfUnset) });
  });
  ipcMain.handle('agent:setSeat', async (_ev, id: string, seat: number) => {
    return hubBridge?.call('agent.setSeat', { id, seat });
  });
  ipcMain.handle('agent:dismissWaiting', async (_ev, id: string) => {
    return hubBridge?.call('agent.dismissWaiting', { id });
  });
  ipcMain.handle('agent:detach', async (_ev, id: string) => {
    await hubBridge?.call('agent.detach', { id });
  });
  ipcMain.handle('agent:reattach', async (_ev, id: string) => {
    await hubBridge?.call('agent.reattach', { id });
  });
  ipcMain.handle('agent:kill', async (_ev, id: string) => {
    await hubBridge?.call('agent.kill', { id });
  });
  ipcMain.handle(
    'session:list',
    async (_ev, params?: { query?: string; includeLive?: boolean; limit?: number }) => {
      return hubBridge?.call('session.list', (params ?? {}) as Record<string, unknown>);
    },
  );
  ipcMain.handle(
    'session:resume',
    async (_ev, params: { engine: string; sessionId: string; seat?: number }) => {
      return hubBridge?.call('session.resume', params as unknown as Record<string, unknown>);
    },
  );
  ipcMain.handle('session:forget', async (_ev, params: { engine: string; sessionId: string }) => {
    return hubBridge?.call('session.forget', params as unknown as Record<string, unknown>);
  });
  ipcMain.handle('session:unforget', async (_ev, params: { engine: string; sessionId: string }) => {
    return hubBridge?.call('session.unforget', params as unknown as Record<string, unknown>);
  });
  ipcMain.handle(
    'mail:list',
    async (_ev, params?: { agentId?: string; query?: string; limit?: number }) => {
      return hubBridge?.call('mail.list', (params ?? {}) as Record<string, unknown>);
    },
  );
  ipcMain.handle('swarm:detail', async (_ev, workerId: string) => {
    return hubBridge?.call('swarm.detail', { workerId });
  });

  ipcMain.handle('pty:attach', async (_ev, ptyId: string) => ptyBridge?.attach(ptyId));
  ipcMain.on('pty:detachView', (_ev, ptyId: string) => ptyBridge?.detachView(ptyId));
  ipcMain.handle('pty:write', async (_ev, ptyId: string, data: string) =>
    ptyBridge?.write(ptyId, data),
  );
  ipcMain.handle('pty:resize', async (_ev, ptyId: string, cols: number, rows: number) =>
    ptyBridge?.resize(ptyId, cols, rows),
  );

  ipcMain.handle('os:pickDirectory', async (_ev, defaultPath?: string) => {
    const res = await dialog.showOpenDialog({
      defaultPath: defaultPath || loginEnv.HOME,
      properties: ['openDirectory'],
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });
  ipcMain.handle('os:readClipboard', () => clipboard.readText());
  ipcMain.handle('os:writeClipboard', (_ev, text: string) => {
    clipboard.writeText(text);
  });

  const explicitSize = Boolean(loginEnv.FLEACIRCUS_WIDTH || loginEnv.FLEACIRCUS_HEIGHT);
  const primaryId = screen.getPrimaryDisplay().id;
  const targetDisplay = pickTargetDisplay(
    screen.getAllDisplays().map((d) => ({
      id: d.id,
      bounds: d.bounds,
      workArea: d.workArea,
      primary: d.id === primaryId,
    })),
  );

  const width = explicitSize
    ? Number(loginEnv.FLEACIRCUS_WIDTH || 2560)
    : (targetDisplay?.workArea.width ?? 2560);
  const height = explicitSize
    ? Number(loginEnv.FLEACIRCUS_HEIGHT || 1440)
    : (targetDisplay?.workArea.height ?? 1440);

  const iconPath = join(REPO_ROOT, 'assets', 'generated', 'icon.png');
  mainWindow = new BrowserWindow({
    x: explicitSize ? undefined : targetDisplay?.workArea.x,
    y: explicitSize ? undefined : targetDisplay?.workArea.y,
    width,
    height,
    minWidth: 1280,
    minHeight: 800,
    fullscreen: loginEnv.FLEACIRCUS_FULLSCREEN === '1',
    backgroundColor: '#1A1320',
    title: 'fleacircus',
    icon: existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(REPO_ROOT, 'dist', 'preload', 'src', 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (!explicitSize && loginEnv.FLEACIRCUS_FULLSCREEN !== '1') {
    mainWindow.maximize();
  }

  // Security lockdown: deny popups/navigation. Menu is already null and preload locks
  // visual zoom (1..1), so Ctrl+- / Ctrl+= / Ctrl+0 pass untouched to terminal apps (readline undo).
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.FLEACIRCUS_DEVTOOLS === '1') {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        mainWindow?.webContents.toggleDevTools();
        event.preventDefault();
      }
    });
  }

  const devUrl = process.env.FLEACIRCUS_RENDERER_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    await mainWindow.loadFile(join(REPO_ROOT, 'dist', 'renderer', 'index.html'));
  }

  if (process.env.FLEACIRCUS_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  await hubBridge.start();

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Closing the cockpit window NEVER kills ptyd or hub!
app.on('window-all-closed', () => {
  hubBridge?.close();
  ptyBridge?.close();
  app.quit();
});

void app.whenReady().then(boot);
