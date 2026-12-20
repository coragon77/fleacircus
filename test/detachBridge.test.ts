import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as pty from 'node-pty';
import { DetachBridge, kittyLaunchPlan } from '../src/ptyd/detachBridge.js';
import {
  PtydServer,
  isTerminalReportOnly,
  parseKittyCsiU,
  sanitizePtyEnv,
} from '../src/ptyd/server.js';
import { NdjsonClient } from '../src/shared/protocol.js';

describe('kittyLaunchPlan', () => {
  it('prefers remote control over fresh kitty, omits --title so OSC titles stay dynamic, and refuses when kitty is absent', () => {
    const remote = kittyLaunchPlan({
      kittySocketExists: true,
      kittySocket: '/run/user/1000/kitty.sock-1',
      kittyBin: '/usr/bin/kitty',
      nodeExecPath: '/usr/bin/node',
      clientScript: '/opt/fleacircus/resources/detach-client.cjs',
      dataSock: '/tmp/a.data.sock',
      ctlSock: '/tmp/a.ctl.sock',
    });
    assert.equal(remote.ok, true);
    if (remote.ok) {
      assert.equal(remote.mode, 'remote');
      assert.deepEqual(remote.args, [
        '@',
        '--to',
        'unix:/run/user/1000/kitty.sock-1',
        'launch',
        '--type=window',
        '/usr/bin/node',
        '/opt/fleacircus/resources/detach-client.cjs',
        '/tmp/a.data.sock',
        '/tmp/a.ctl.sock',
      ]);
      assert.equal(remote.args.includes('--title'), false);
    }

    const fresh = kittyLaunchPlan({
      kittySocketExists: false,
      kittySocket: null,
      kittyBin: '/usr/bin/kitty',
      nodeExecPath: '/usr/bin/node',
      clientScript: '/opt/fleacircus/resources/detach-client.cjs',
      dataSock: '/tmp/a.data.sock',
      ctlSock: '/tmp/a.ctl.sock',
    });
    assert.equal(fresh.ok, true);
    if (fresh.ok) {
      assert.equal(fresh.mode, 'fresh');
      assert.deepEqual(fresh.args, [
        '/usr/bin/node',
        '/opt/fleacircus/resources/detach-client.cjs',
        '/tmp/a.data.sock',
        '/tmp/a.ctl.sock',
      ]);
      assert.equal(fresh.args.includes('--title'), false);
    }

    const missing = kittyLaunchPlan({
      kittySocketExists: false,
      kittySocket: null,
      kittyBin: null,
      nodeExecPath: '/usr/bin/node',
      clientScript: '/opt/fleacircus/resources/detach-client.cjs',
      dataSock: '/tmp/a.data.sock',
      ctlSock: '/tmp/a.ctl.sock',
    });
    assert.equal(missing.ok, false);
  });
});

describe('DetachBridge real sockets + detach-client.cjs', () => {
  it('replays scrollback, forwards keystrokes and resize, and exits cleanly on reattach', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-detach-'));
    const clientScript = join(process.cwd(), 'resources', 'detach-client.cjs');

    const writtenToPty: string[] = [];
    const resizes: Array<[number, number]> = [];
    const events: Array<{ id: string; detached: boolean }> = [];
    let tap: ((data: string) => void) | null = null;
    const procHolder: { proc: ChildProcess | null } = { proc: null };
    let clientOut = '';

    const bridge = new DetachBridge({
      socketDir: dir,
      connectTimeoutMs: 5000,
      ptyExists: (id) => id === 'dwight',
      ptySize: () => ({ cols: 80, rows: 24 }),
      ptyWrite: (_id, data) => {
        writtenToPty.push(data);
        // Echo back to tap like a real PTY
        tap?.(`ECHO:${data}`);
      },
      ptyResize: (_id, cols, rows) => resizes.push([cols, rows]),
      ptyOutputTail: () => 'SCROLLBACK_MARKER\n',
      tapOutput: (_id, fn) => {
        tap = fn;
      },
      launchKitty: ({ dataSock, ctlSock }) => {
        const child = spawn(process.execPath, [clientScript, dataSock, ctlSock], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        procHolder.proc = child;
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (d: string) => {
          clientOut += d;
        });
        return { ok: true };
      },
      notify: (ev) => events.push({ id: ev.id, detached: ev.detached }),
      log: () => {},
    });

    try {
      const res = await bridge.detach('dwight', 'test');
      assert.equal(res.ok, true);
      assert.equal(bridge.isDetached('dwight'), true);

      // Wait for replay + hello resize
      await waitFor(() => clientOut.includes('SCROLLBACK_MARKER') && resizes.length > 0, 3000);
      assert.deepEqual(resizes[0], [80, 24]);

      assert.ok(procHolder.proc);
      const proc = procHolder.proc;
      // Send keystroke through detach-client stdin -> ptyWrite -> echoed back!
      proc.stdin?.write('hello-from-kitty\n');
      await waitFor(
        () =>
          writtenToPty.join('').includes('hello-from-kitty') &&
          clientOut.includes('ECHO:hello-from-kitty'),
        3000,
      );

      // Reattach sends {"t":"bye"} and closes the client cleanly with exit code 0
      const exitPromise = new Promise<number | null>((resolve) => {
        proc.once('exit', (code) => resolve(code));
      });
      bridge.reattach('dwight');
      assert.equal(bridge.isDetached('dwight'), false);
      const exitCode = await exitPromise;
      assert.equal(exitCode, 0);
      assert.deepEqual(events, [
        { id: 'dwight', detached: true },
        { id: 'dwight', detached: false },
      ]);
    } finally {
      bridge.disposeAll();
      try {
        procHolder.proc?.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent detach() calls and decodes split multi-byte UTF-8 cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-detach-utf8-'));
    const writtenToPty: string[] = [];
    let launchCount = 0;
    let dataSocketPath = '';
    let ctlSocketPath = '';

    const bridge = new DetachBridge({
      socketDir: dir,
      connectTimeoutMs: 5000,
      ptyExists: (id) => id === 'dwight',
      ptySize: () => ({ cols: 80, rows: 24 }),
      ptyWrite: (_id, data) => writtenToPty.push(data),
      ptyResize: () => {},
      ptyOutputTail: () => '',
      tapOutput: () => {},
      launchKitty: ({ dataSock, ctlSock }) => {
        launchCount += 1;
        dataSocketPath = dataSock;
        ctlSocketPath = ctlSock;
        return { ok: true };
      },
      notify: () => {},
      log: () => {},
    });

    let rawData: net.Socket | null = null;
    let rawCtl: net.Socket | null = null;
    try {
      // Two concurrent detach() calls must NOT both launch kitty!
      const [r1, r2] = await Promise.all([
        bridge.detach('dwight', 'first'),
        bridge.detach('dwight', 'second'),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, false);
      assert.match(r2.error ?? '', /detach already in progress|already detached/);
      assert.equal(launchCount, 1);

      // Connect raw sockets and split UTF-8 'ü' (0xC3 0xBC) across two chunks
      rawData = net.createConnection(dataSocketPath);
      rawCtl = net.createConnection(ctlSocketPath);
      await Promise.all([
        new Promise<void>((res) => rawData?.once('connect', () => res())),
        new Promise<void>((res) => rawCtl?.once('connect', () => res())),
      ]);
      rawData.write(Buffer.from([0x50, 0x72, 0xc3])); // "Pr" + first byte of 'ü'
      await new Promise((r) => setTimeout(r, 30));
      rawData.write(Buffer.from([0xbc, 0x66, 0x65, 0x0a])); // second byte of 'ü' + "fe\n"

      await waitFor(() => writtenToPty.join('').includes('Prüfe\n'), 2000);
      assert.equal(writtenToPty.join(''), 'Prüfe\n');
      assert.equal(writtenToPty.join('').includes('\uFFFD'), false);
    } finally {
      rawData?.destroy();
      rawCtl?.destroy();
      bridge.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits pty.resync to a slow viewer whose socket exceeds the 1 MB high-water mark', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-backpressure-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const detachDir = join(dir, 'detach');
    const ptyd = new PtydServer({ ptydSock, detachDir });
    await ptyd.start();

    const ctrl = new NdjsonClient(ptydSock);
    await ctrl.connect();
    let rawViewer: net.Socket | null = null;

    try {
      await ctrl.call('spawn', {
        ptyId: 'flood',
        file: '/bin/sh',
        args: ['-i'],
        cwd: dir,
        cols: 80,
        rows: 24,
      });

      // Attach a raw socket viewer and pause reading so ptyd's write buffer backs up > 1 MB
      rawViewer = net.createConnection(ptydSock);
      await new Promise<void>((res) => rawViewer?.once('connect', () => res()));
      let attachAck = false;
      const receivedEvents: string[] = [];
      let lineBuf = '';
      const onData = (chunk: string) => {
        lineBuf += chunk;
        let idx = lineBuf.indexOf('\n');
        while (idx !== -1) {
          const line = lineBuf.slice(0, idx).trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (line) {
            const msg = JSON.parse(line) as { id?: number; event?: string };
            if (msg.id === 1) attachAck = true;
            if (msg.event) receivedEvents.push(msg.event);
          }
          idx = lineBuf.indexOf('\n');
        }
      };
      rawViewer.setEncoding('utf8');
      rawViewer.on('data', onData);
      rawViewer.write(`${JSON.stringify({ id: 1, op: 'attach', params: { ptyId: 'flood' } })}\n`);
      await waitFor(() => attachAck, 2000);

      // Pause client reads while PTY blasts ~3 MB of output
      rawViewer.pause();
      await ctrl.call('write', {
        ptyId: 'flood',
        b64: Buffer.from(
          `${process.execPath} -e "process.stdout.write('X'.repeat(3000000)+'\\nDONE_FLOOD\\n')"\n`,
          'utf8',
        ).toString('base64'),
      });

      // Give PTY time to push past Linux socket buffer + 1 MB Node writableLength
      await new Promise((r) => setTimeout(r, 400));
      rawViewer.resume();

      await waitFor(() => receivedEvents.includes('pty.resync'), 5000);
      assert.ok(receivedEvents.includes('pty.resync'));
    } finally {
      rawViewer?.destroy();
      ctrl.close();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disables OPOST on a real TTY so bare LF passes through without CRLF translation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-detach-opost-'));
    const clientScript = join(process.cwd(), 'resources', 'detach-client.cjs');
    const holder: { tap: ((data: string) => void) | null; ptyProc: pty.IPty | null } = {
      tap: null,
      ptyProc: null,
    };
    let masterOut = '';

    const bridge = new DetachBridge({
      socketDir: dir,
      connectTimeoutMs: 5000,
      ptyExists: (id) => id === 'amelia',
      ptySize: () => ({ cols: 80, rows: 24 }),
      ptyWrite: () => {},
      ptyResize: () => {},
      ptyOutputTail: () => 'A\nB',
      tapOutput: (_id, fn) => {
        holder.tap = fn;
      },
      launchKitty: ({ dataSock, ctlSock }) => {
        const proc = pty.spawn(process.execPath, [clientScript, dataSock, ctlSock], {
          name: 'xterm-256color',
          cols: 80,
          rows: 24,
          cwd: dir,
        });
        holder.ptyProc = proc;
        proc.onData((chunk) => {
          masterOut += chunk;
        });
        return { ok: true };
      },
      notify: () => {},
      log: () => {},
    });

    try {
      const res = await bridge.detach('amelia', 'opost-test');
      assert.equal(res.ok, true);
      await waitFor(() => masterOut.includes('B'), 3000);
      holder.tap?.('C\nD');
      await waitFor(() => masterOut.includes('D'), 3000);

      assert.equal(
        masterOut.includes('\x1b]1337;SetUserVar=fleacircus=MQ==\x07'),
        true,
        `expected OSC 1337 SetUserVar=fleacircus=MQ== on TTY, got ${JSON.stringify(masterOut)}`,
      );
      assert.equal(
        masterOut.includes('A\nB'),
        true,
        `expected bare LF A\\nB, got ${JSON.stringify(masterOut)}`,
      );
      assert.equal(
        masterOut.includes('C\nD'),
        true,
        `expected bare LF C\\nD, got ${JSON.stringify(masterOut)}`,
      );
      assert.equal(
        masterOut.includes('A\r\nB'),
        false,
        `unexpected CRLF in ${JSON.stringify(masterOut)}`,
      );
      assert.equal(
        masterOut.includes('C\r\nD'),
        false,
        `unexpected CRLF in ${JSON.stringify(masterOut)}`,
      );
    } finally {
      bridge.disposeAll();
      try {
        holder.ptyProc?.kill();
      } catch {
        /* ignore */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips wrong-width scrollback replay when hello changes PTY size and still delivers live output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-detach-resize-'));
    const clientScript = join(process.cwd(), 'resources', 'detach-client.cjs');

    const resizes: Array<[number, number]> = [];
    const holder: {
      tap: ((data: string) => void) | null;
      proc: ChildProcess | null;
    } = { tap: null, proc: null };
    let clientOut = '';

    const bridge = new DetachBridge({
      socketDir: dir,
      connectTimeoutMs: 5000,
      ptyExists: (id) => id === 'dwight',
      ptySize: () => ({ cols: 128, rows: 56 }),
      ptyWrite: () => {},
      ptyResize: (_id, cols, rows) => resizes.push([cols, rows]),
      ptyOutputTail: () => 'SCROLLBACK_MARKER\n',
      tapOutput: (_id, fn) => {
        holder.tap = fn;
      },
      launchKitty: ({ dataSock, ctlSock }) => {
        const child = spawn(process.execPath, [clientScript, dataSock, ctlSock], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        holder.proc = child;
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (d: string) => {
          clientOut += d;
        });
        return { ok: true };
      },
      notify: () => {},
      log: () => {},
    });

    try {
      const res = await bridge.detach('dwight', 'resize-test');
      assert.equal(res.ok, true);

      await waitFor(() => resizes.length > 0 && holder.tap !== null, 3000);
      assert.deepEqual(resizes[0], [80, 24]);

      holder.tap?.('LIVE_REPAINT_OK\n');
      await waitFor(() => clientOut.includes('LIVE_REPAINT_OK\n'), 3000);

      assert.equal(clientOut.includes('SCROLLBACK_MARKER'), false);
      assert.equal(clientOut.includes('SetUserVar'), false);
      assert.equal(clientOut.includes('LIVE_REPAINT_OK\n'), true);
    } finally {
      bridge.disposeAll();
      try {
        holder.proc?.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles ctl hello arriving before data socket connection cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-detach-order-'));
    const resizes: Array<[number, number]> = [];
    const holder: { tap: ((data: string) => void) | null } = { tap: null };
    let dataSocketPath = '';
    let ctlSocketPath = '';
    let clientOut = '';

    const bridge = new DetachBridge({
      socketDir: dir,
      connectTimeoutMs: 5000,
      ptyExists: (id) => id === 'dwight',
      ptySize: () => ({ cols: 128, rows: 56 }),
      ptyWrite: () => {},
      ptyResize: (_id, cols, rows) => resizes.push([cols, rows]),
      ptyOutputTail: () => 'SCROLLBACK_MARKER\n',
      tapOutput: (_id, fn) => {
        holder.tap = fn;
      },
      launchKitty: ({ dataSock, ctlSock }) => {
        dataSocketPath = dataSock;
        ctlSocketPath = ctlSock;
        return { ok: true };
      },
      notify: () => {},
      log: () => {},
    });

    let rawCtl: net.Socket | null = null;
    let rawData: net.Socket | null = null;
    try {
      const res = await bridge.detach('dwight', 'ctl-first');
      assert.equal(res.ok, true);

      // Connect ctl FIRST and send hello before data connects
      rawCtl = net.createConnection(ctlSocketPath);
      await new Promise<void>((r) => rawCtl?.once('connect', () => r()));
      rawCtl.write('{"t":"hello","cols":80,"rows":24}\n');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(resizes.length, 0);

      // Now connect data — resize + tap must engage immediately without replaying stale scrollback
      rawData = net.createConnection(dataSocketPath);
      rawData.setEncoding('utf8');
      rawData.on('data', (d: string) => {
        clientOut += d;
      });
      await waitFor(() => resizes.length > 0 && holder.tap !== null, 2000);
      assert.deepEqual(resizes[0], [80, 24]);

      holder.tap?.('FRESH_AFTER_CTL_FIRST\n');
      await waitFor(() => clientOut.includes('FRESH_AFTER_CTL_FIRST\n'), 2000);
      assert.equal(clientOut.includes('SCROLLBACK_MARKER'), false);
    } finally {
      rawData?.destroy();
      rawCtl?.destroy();
      bridge.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replays scrollback after the 150 ms fallback when a data-only client never sends hello', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-detach-fallback-'));
    const resizes: Array<[number, number]> = [];
    const holder: { tap: ((data: string) => void) | null } = { tap: null };
    let dataSocketPath = '';
    let clientOut = '';

    const bridge = new DetachBridge({
      socketDir: dir,
      connectTimeoutMs: 5000,
      ptyExists: (id) => id === 'dwight',
      ptySize: () => ({ cols: 128, rows: 56 }),
      ptyWrite: () => {},
      ptyResize: (_id, cols, rows) => resizes.push([cols, rows]),
      ptyOutputTail: () => 'FALLBACK_TAIL\n',
      tapOutput: (_id, fn) => {
        holder.tap = fn;
      },
      launchKitty: ({ dataSock }) => {
        dataSocketPath = dataSock;
        return { ok: true };
      },
      notify: () => {},
      log: () => {},
    });

    let rawData: net.Socket | null = null;
    try {
      const res = await bridge.detach('dwight', 'fallback-test');
      assert.equal(res.ok, true);

      rawData = net.createConnection(dataSocketPath);
      rawData.setEncoding('utf8');
      rawData.on('data', (d: string) => {
        clientOut += d;
      });
      await new Promise<void>((r) => rawData?.once('connect', () => r()));

      // Immediately after connect (< 150 ms), output is held waiting for ctl hello
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(clientOut, '');

      // After the 150 ms fallback timer fires, tail replays and live tap engages with no resize
      await waitFor(() => clientOut.includes('FALLBACK_TAIL\n') && holder.tap !== null, 1500);
      assert.equal(resizes.length, 0);
      holder.tap?.('LIVE_AFTER_FALLBACK\n');
      await waitFor(() => clientOut.includes('LIVE_AFTER_FALLBACK\n'), 1500);
    } finally {
      rawData?.destroy();
      bridge.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses repaint mode with modeHeader + cols-1->cols nudge on equal-size alt-screen detach', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-detach-alt-'));
    const resizes: Array<[number, number]> = [];
    const holder: { tap: ((data: string) => void) | null } = { tap: null };
    let dataSocketPath = '';
    let ctlSocketPath = '';
    let clientOut = '';

    const bridge = new DetachBridge({
      socketDir: dir,
      connectTimeoutMs: 5000,
      ptyExists: (id) => id === 'bruce',
      ptySize: () => ({ cols: 100, rows: 30 }),
      ptyWrite: () => {},
      ptyResize: (_id, cols, rows) => resizes.push([cols, rows]),
      ptyOutputTail: () => 'STALE_ALT_TAIL',
      ptyModeState: () => ({
        altScreen: true,
        modeHeader: '\x1b[?1049h\x1b[>5u\x1b[?25l\x1b[?2004h',
      }),
      tapOutput: (_id, fn) => {
        holder.tap = fn;
      },
      launchKitty: ({ dataSock, ctlSock }) => {
        dataSocketPath = dataSock;
        ctlSocketPath = ctlSock;
        return { ok: true };
      },
      notify: () => {},
      log: () => {},
    });

    let rawCtl: net.Socket | null = null;
    let rawData: net.Socket | null = null;
    try {
      const res = await bridge.detach('bruce', 'alt-test');
      assert.equal(res.ok, true);

      rawData = net.createConnection(dataSocketPath);
      rawData.setEncoding('utf8');
      rawData.on('data', (d: string) => {
        clientOut += d;
      });
      rawCtl = net.createConnection(ctlSocketPath);
      await new Promise<void>((r) => rawCtl?.once('connect', () => r()));
      rawCtl.write('{"t":"hello","cols":100,"rows":30}\n');

      await waitFor(() => resizes.length === 2 && holder.tap !== null, 2000);
      assert.deepEqual(resizes, [
        [99, 30],
        [100, 30],
      ]);

      holder.tap?.('ALT_REPAINT');
      await waitFor(() => clientOut.includes('ALT_REPAINT'), 2000);
      assert.equal(
        clientOut,
        '\x1b[?1049h\x1b[>5u\x1b[?25l\x1b[?2004h\x1b]2;alt-test\x07ALT_REPAINT',
      );
    } finally {
      rawData?.destroy();
      rawCtl?.destroy();
      bridge.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replays child OSC title on alt-screen detach when tracked, taking precedence over fallback title', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-detach-title-'));
    const holder: { tap: ((data: string) => void) | null } = { tap: null };
    let dataSocketPath = '';
    let ctlSocketPath = '';
    let clientOut = '';

    const bridge = new DetachBridge({
      socketDir: dir,
      connectTimeoutMs: 5000,
      ptyExists: (id) => id === 'bruce',
      ptySize: () => ({ cols: 100, rows: 30 }),
      ptyWrite: () => {},
      ptyResize: () => {},
      ptyOutputTail: () => 'STALE_ALT_TAIL',
      ptyModeState: () => ({
        altScreen: true,
        modeHeader: '\x1b[?1049h',
        title: '✦ Continue Customer Import Rulings (acme_tenant)',
      }),
      tapOutput: (_id, fn) => {
        holder.tap = fn;
      },
      launchKitty: ({ dataSock, ctlSock }) => {
        dataSocketPath = dataSock;
        ctlSocketPath = ctlSock;
        return { ok: true };
      },
      notify: () => {},
      log: () => {},
    });

    let rawCtl: net.Socket | null = null;
    let rawData: net.Socket | null = null;
    try {
      const res = await bridge.detach('bruce', 'fleacircus · Bruce (agy)');
      assert.equal(res.ok, true);

      rawData = net.createConnection(dataSocketPath);
      rawData.setEncoding('utf8');
      rawData.on('data', (d: string) => {
        clientOut += d;
      });
      rawCtl = net.createConnection(ctlSocketPath);
      await new Promise<void>((r) => rawCtl?.once('connect', () => r()));
      rawCtl.write('{"t":"hello","cols":160,"rows":50}\n');

      await waitFor(() => holder.tap !== null, 2000);
      holder.tap?.('FRAME');
      await waitFor(() => clientOut.includes('FRAME'), 2000);
      assert.equal(
        clientOut,
        '\x1b[?1049h\x1b]2;✦ Continue Customer Import Rulings (acme_tenant)\x07FRAME',
      );
    } finally {
      rawData?.destroy();
      rawCtl?.destroy();
      bridge.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replays evicted modes on attach and delivers modeHeader + real SIGWINCH on alt-screen detach', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-ptyd-modes-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const detachDir = join(dir, 'detach');
    const socks = new Map<string, { dataSock: string; ctlSock: string }>();

    const ptyd = new PtydServer({
      ptydSock,
      detachDir,
      scrollbackLimit: 128,
      launchKittyOverride: ({ dataSock, ctlSock, title }) => {
        socks.set(title, { dataSock, ctlSock });
        return { ok: true };
      },
    });
    await ptyd.start();

    const ctrl = new NdjsonClient(ptydSock);
    const viewer = new NdjsonClient(ptydSock);
    let rawDataAlt: net.Socket | null = null;
    let rawCtlAlt: net.Socket | null = null;
    let rawDataMain: net.Socket | null = null;
    let rawCtlMain: net.Socket | null = null;

    try {
      await ctrl.connect();
      await viewer.connect();

      // 1. Alt-screen child (like agy): emits boot modes + OSC title, evicts them past 128B, reports SIGWINCH
      const altScript = [
        'process.stdout.write("\\x1b]0;✦ Continue Customer Import Rulings\\x07\\x1b[?1049h\\x1b[>5u\\x1b[?2004h\\x1b[?25l" + "X".repeat(200) + "ALT_READY");',
        'process.on("SIGWINCH", () => process.stdout.write(`WINCH:${process.stdout.columns}x${process.stdout.rows}`));',
        'setInterval(() => {}, 10000);',
      ].join(' ');
      await ctrl.call('spawn', {
        ptyId: 'alt-agent',
        file: process.execPath,
        args: ['-e', altScript],
        cwd: dir,
        cols: 80,
        rows: 24,
      });

      let attachReplay = '';
      viewer.onEvent((ev) => {
        if (ev.event === 'pty.data') {
          const d = ev.data as { ptyId?: string; b64?: string; replay?: boolean };
          if (d.ptyId === 'alt-agent' && d.replay && d.b64) {
            attachReplay = Buffer.from(d.b64, 'base64').toString('utf8');
          }
        }
      });

      // Wait until the child has printed ALT_READY and evicted the boot modes past 128B
      await new Promise((r) => setTimeout(r, 250));
      await viewer.call('attach', { ptyId: 'alt-agent' });
      await waitFor(() => attachReplay.includes('ALT_READY'), 3000);
      assert.ok(
        attachReplay.startsWith('\x1b[?1049h\x1b[>5u\x1b[?25l\x1b[?2004h'),
        `expected evicted mode header on attach replay, got ${JSON.stringify(attachReplay.slice(0, 60))}`,
      );

      // Equal-size Kitty detach on alt-screen child -> repaint mode (header + real SIGWINCH at 80x24)
      await ctrl.call('detach', { ptyId: 'alt-agent', title: 'alt-win' });
      const altPair = socks.get('alt-win');
      assert.ok(altPair);
      let altKittyOut = '';
      rawDataAlt = net.createConnection(altPair.dataSock);
      rawDataAlt.setEncoding('utf8');
      rawDataAlt.on('data', (d: string) => {
        altKittyOut += d;
      });
      rawCtlAlt = net.createConnection(altPair.ctlSock);
      await new Promise<void>((r) => rawCtlAlt?.once('connect', () => r()));
      rawCtlAlt.write('{"t":"hello","cols":80,"rows":24}\n');

      await waitFor(() => altKittyOut.includes('WINCH:80x24'), 3000);
      assert.ok(
        altKittyOut.startsWith(
          '\x1b[?1049h\x1b[>5u\x1b[?25l\x1b[?2004h\x1b]2;✦ Continue Customer Import Rulings\x07',
        ),
        `expected alt modeHeader + evicted OSC title first, got ${JSON.stringify(altKittyOut)}`,
      );
      assert.equal(altKittyOut.includes('ALT_READY'), false);

      // 2. Main-screen child (like pi): equal-size Kitty detach uses history mode (evicted header + tail + fallback title)
      const mainScript = [
        'process.stdout.write("\\x1b[?2004h\\x1b[>7u" + "Y".repeat(200) + "MAIN_TAIL");',
        'setInterval(() => {}, 10000);',
      ].join(' ');
      await ctrl.call('spawn', {
        ptyId: 'main-agent',
        file: process.execPath,
        args: ['-e', mainScript],
        cwd: dir,
        cols: 80,
        rows: 24,
      });
      await new Promise((r) => setTimeout(r, 250));
      await ctrl.call('detach', { ptyId: 'main-agent', title: 'main-win' });
      const mainPair = socks.get('main-win');
      assert.ok(mainPair);
      let mainKittyOut = '';
      rawDataMain = net.createConnection(mainPair.dataSock);
      rawDataMain.setEncoding('utf8');
      rawDataMain.on('data', (d: string) => {
        mainKittyOut += d;
      });
      rawCtlMain = net.createConnection(mainPair.ctlSock);
      await new Promise<void>((r) => rawCtlMain?.once('connect', () => r()));
      rawCtlMain.write('{"t":"hello","cols":80,"rows":24}\n');

      await waitFor(() => mainKittyOut.includes('MAIN_TAIL'), 3000);
      assert.ok(
        mainKittyOut.startsWith('\x1b[>7u\x1b[?2004h'),
        `expected main mode header on history detach, got ${JSON.stringify(mainKittyOut.slice(0, 40))}`,
      );
      assert.ok(
        mainKittyOut.includes('\x1b]2;main-win\x07'),
        `expected fallback OSC title on history detach, got ${JSON.stringify(mainKittyOut)}`,
      );
    } finally {
      rawDataAlt?.destroy();
      rawCtlAlt?.destroy();
      rawDataMain?.destroy();
      rawCtlMain?.destroy();
      viewer.close();
      ctrl.close();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sanitizePtyEnv', () => {
  it('strips host terminal identity/geometry vars while keeping COLORTERM and applying overrides', () => {
    const cleaned = sanitizePtyEnv(
      {
        PATH: '/usr/local/bin:/usr/bin',
        HOME: '/home/dev',
        COLORTERM: 'truecolor',
        UNDEFINED_VAR: undefined,
        VTE_VERSION: '7600',
        TERM_PROGRAM: 'WezTerm',
        TERM_PROGRAM_VERSION: '20240203',
        TMUX: '/tmp/tmux-1000/default,123,0',
        TMUX_PANE: '%1',
        STY: '1234.pts-0.host',
        WINDOW: '0',
        WINDOWID: '4194304',
        TERMCAP: 'xterm',
        COLUMNS: '160',
        LINES: '48',
        KITTY_WINDOW_ID: '12',
        KITTY_LISTEN_ON: 'unix:/run/user/1000/kitty.sock',
        KITTY_PID: '9999',
        GNOME_TERMINAL_SCREEN: '/org/gnome/Terminal/screen/1',
        GNOME_TERMINAL_SERVICE: ':1.42',
        FLEACIRCUS_PTYD_DAEMON: '1',
      },
      {
        FLEACIRCUS_AGENT_ID: 'dwight',
        COLORTERM: '24bit',
      },
    );

    assert.deepEqual(cleaned, {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/dev',
      COLORTERM: '24bit',
      FLEACIRCUS_AGENT_ID: 'dwight',
    });
  });
});

describe('isTerminalReportOnly', () => {
  it('returns true only for passive terminal reports and false for any keystroke or unknown sequence', () => {
    const reports = [
      '\x1b[I',
      '\x1b[O',
      '\x1b[?62;c',
      '\x1b[>1;10;0c',
      '\x1b[12;4R',
      '\x1b]11;rgb:1a1a/1313/2020\x07',
      '\x1b]10;rgb:ffff/ffff/ffff\x1b\\',
      '\x1b[I\x1b[12;4R\x1b[O',
      '\x1b[<0;42;15M',
      '\x1b[<0;42;15m',
      '\x1b[<64;10;8M\x1b[<65;10;8M',
      '\x1b[?1u',
      '\x1b[?2004;2$y',
      '\x1b[12;1$y',
      '\x1b[0n',
      '\x1b[?997;1n',
      '\x1b[?997;2n',
      '\x1b[?35;1R',
      '\x1b[4;720;1280t',
      '\x1b[6;20;10t',
      '\x1b[8;40;120t',
      '\x1b[M !#',
      '\x1bP>|xterm.js(5.5.0)\x1b\\',
    ];
    for (const chunk of reports) {
      assert.equal(isTerminalReportOnly(chunk), true, `expected true for ${JSON.stringify(chunk)}`);
    }

    const humanOrUnknown = [
      '',
      'a',
      '\r',
      '\x1b',
      '\x1b[A',
      '\x1b[13;2u',
      '\x1b[97u',
      '\x1b[200~pasted\x1b[201~',
      '\x1b[Ia',
      '\x1b[;4R',
      '\x1b[12;R',
      '\x1b[12;4;1R',
      '\x1b[?35R',
      '\x1b[5n',
      '\x1b[?997;3n',
      '\x1b[M !',
      '\x1b[<M',
      '\x1b]11;rgb:1a1a/1313/2020',
      '\x1b]11;foo\x1b[I',
      '\x1bP>|unterminated',
    ];
    for (const chunk of humanOrUnknown) {
      assert.equal(
        isTerminalReportOnly(chunk),
        false,
        `expected false for ${JSON.stringify(chunk)}`,
      );
    }
  });
});

describe('PtydServer dirtyInput tracking and atomic wake', () => {
  it('wakes clean PTYs (attached or detached), ignores focus reports, blocks on dirty input, and re-enables after clearDirty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-ptyd-wake-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const detachDir = join(dir, 'detach');
    let detachDataSock = '';
    const ptyd = new PtydServer({
      ptydSock,
      detachDir,
      submitSettleMs: 120,
      launchKittyOverride: ({ dataSock }) => {
        detachDataSock = dataSock;
        return { ok: true };
      },
    });
    await ptyd.start();

    const ctrl = new NdjsonClient(ptydSock);
    await ctrl.connect();
    let rawDetachData: net.Socket | null = null;

    try {
      let output = '';
      ctrl.onEvent((ev) => {
        if (ev.event === 'pty.data') {
          const d = ev.data as { ptyId?: string; b64?: string };
          if (d.ptyId === 'waker' && typeof d.b64 === 'string') {
            output += Buffer.from(d.b64, 'base64').toString('utf8');
          }
        }
      });

      await ctrl.call('spawn', {
        ptyId: 'waker',
        file: '/bin/sh',
        args: ['-c', 'cat'],
        cwd: dir,
        cols: 80,
        rows: 24,
      });
      await ctrl.call('attach', { ptyId: 'waker' });

      // Invalid text and missing PTY fail closed
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: '' }), {
        typed: false,
        reason: 'invalid_text',
      });
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'bad\nline' }), {
        typed: false,
        reason: 'invalid_text',
      });
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'missing', text: 'fleacircus mail' }), {
        typed: false,
        reason: 'not_found',
      });

      // Focus report via write does NOT mark dirty -> clean wake writes `fleacircus mail\r`
      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('\x1b[I', 'utf8').toString('base64'),
      });
      const cleanWake = await ctrl.call<{ typed: boolean; reason?: string }>('wake', {
        ptyId: 'waker',
        text: 'fleacircus mail',
      });
      assert.deepEqual(cleanWake, { typed: true });
      await waitFor(() => output.includes('fleacircus mail\r\n'), 3000);

      // Failed-wake latch: a second wake WITHOUT an intervening clearDirty MUST be refused
      const latchedWake = await ctrl.call<{ typed: boolean; reason?: string; detail?: string }>(
        'wake',
        {
          ptyId: 'waker',
          text: 'fleacircus mail',
        },
      );
      assert.deepEqual(latchedWake, {
        typed: false,
        reason: 'dirty_input',
        detail: 'wake_latched',
      });

      // clearDirty releases the wake latch and allows a subsequent wake to succeed
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'missing' }), { cleared: false });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });
      const afterLatchClear = await ctrl.call<{ typed: boolean; reason?: string }>('wake', {
        ptyId: 'waker',
        text: 'fleacircus mail',
      });
      assert.deepEqual(afterLatchClear, { typed: true });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // Real keystrokes without CR/LF mark dirty and hold bytesSinceLastSubmit > 0 across clearDirty
      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('draft', 'utf8').toString('base64'),
      });
      const blockedDirty = await ctrl.call<{ typed: boolean; reason?: string; detail?: string }>(
        'wake',
        {
          ptyId: 'waker',
          text: 'fleacircus mail',
        },
      );
      assert.equal(blockedDirty.typed, false);
      assert.equal(blockedDirty.reason, 'dirty_input');
      assert.match(
        blockedDirty.detail ?? '',
        /^pending_text\(bytes=5,age=\d+ms,class=alpha,src=write\)$/,
      );
      // Non-PII guarantee: detail must never echo human draft text
      assert.equal(blockedDirty.detail?.includes('draft'), false);
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), {
        cleared: false,
        reason: 'pending_input',
      });

      // Keystrokes typed immediately after Enter ("cmd\rdraft") keep dirtyInput=true across clearDirty
      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('cmd\rdraft', 'utf8').toString('base64'),
      });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), {
        cleared: false,
        reason: 'pending_input',
      });
      const blockedTrailingDraft = await ctrl.call<{
        typed: boolean;
        reason?: string;
        detail?: string;
      }>('wake', {
        ptyId: 'waker',
        text: 'fleacircus mail',
      });
      assert.equal(blockedTrailingDraft.typed, false);
      assert.equal(blockedTrailingDraft.reason, 'dirty_input');

      // Enter with no trailing chars ("cmd\r") resets bytesSinceLastSubmit to 0 so clearDirty clears dirtyInput,
      // but as a non-slash draft it does NOT auto-settle without a prompt_submit hook (protects @file autocomplete / :wq).
      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('cmd\r', 'utf8').toString('base64'),
      });
      const nonSlashEnter = await ctrl.call<{ typed: boolean; reason?: string; detail?: string }>(
        'wake',
        { ptyId: 'waker', text: 'fleacircus mail' },
      );
      assert.equal(nonSlashEnter.typed, false);
      assert.equal(nonSlashEnter.reason, 'dirty_input');
      assert.match(nonSlashEnter.detail ?? '', /^pending_enter\(/);
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });
      const afterSubmitClear = await ctrl.call<{ typed: boolean; reason?: string }>('wake', {
        ptyId: 'waker',
        text: 'fleacircus mail',
      });
      assert.deepEqual(afterSubmitClear, { typed: true });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // While detached with clean input, wake succeeds through ptyd's PTY master (still no kitty @ send-text)
      await ctrl.call('detach', { ptyId: 'waker', title: 'wake-test' });
      const detachedCleanWake = await ctrl.call<{ typed: boolean; reason?: string }>('wake', {
        ptyId: 'waker',
        text: 'fleacircus mail',
      });
      assert.deepEqual(detachedCleanWake, { typed: true });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // Input written via DetachBridge marks dirty with pending bytes so wake is blocked BOTH while detached and after reattach
      rawDetachData = net.createConnection(detachDataSock);
      await new Promise<void>((res) => rawDetachData?.once('connect', () => res()));
      rawDetachData.write('unsent-in-kitty');
      await waitFor(() => output.includes('unsent-in-kitty'), 3000);

      const dirtyWhileDetached = await ctrl.call<{
        typed: boolean;
        reason?: string;
        detail?: string;
      }>('wake', {
        ptyId: 'waker',
        text: 'fleacircus mail',
      });
      assert.equal(dirtyWhileDetached.typed, false);
      assert.equal(dirtyWhileDetached.reason, 'dirty_input');
      assert.equal(dirtyWhileDetached.detail?.includes('unsent'), false);
      assert.match(dirtyWhileDetached.detail ?? '', /src=detach/);

      // Kitty CSI-u editing keys over DetachBridge (including NumLock +128 lock modifier & `:3` releases):
      // Ctrl+U with NumLock (\x1b[117;133u), Backspace, Ctrl+W, Enter, Ctrl+L clear drafts accurately while detached
      rawDetachData.write('\x1b[117;133u\x1b[117;133:3u'); // Ctrl+U (NumLock) + key release
      await new Promise((r) => setTimeout(r, 140));
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: true,
      });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // Key-release-only chunk after clean prompt MUST NOT re-dirty the PTY
      rawDetachData.write('\x1b[13;1:3u');
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: true,
      });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // Kitty CSI-u Backspace and Ctrl+W erase a draft cleanly while detached
      rawDetachData.write('hi\x1b[127u\x1b[127u');
      await new Promise((r) => setTimeout(r, 140));
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: true,
      });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      rawDetachData.write('draft word\x1b[119;5u\x1b[119;5u\x1b[108;5u');
      await new Promise((r) => setTimeout(r, 140));
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: true,
      });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // Kitty CSI-u Enter (\x1b[13u) submits a detached draft so clearDirty + wake succeed
      rawDetachData.write('run-cmd\x1b[13u');
      await waitFor(() => output.includes('run-cmd'), 3000);
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: true,
      });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // Leaving an unsent draft in kitty keeps wake blocked even after reattach
      rawDetachData.write('still-drafting');
      await waitFor(() => output.includes('still-drafting'), 3000);

      await ctrl.call('reattach', { ptyId: 'waker' });
      const dirtyAfterDetach = await ctrl.call<{
        typed: boolean;
        reason?: string;
        detail?: string;
      }>('wake', {
        ptyId: 'waker',
        text: 'fleacircus mail',
      });
      assert.equal(dirtyAfterDetach.typed, false);
      assert.equal(dirtyAfterDetach.reason, 'dirty_input');
      assert.equal(dirtyAfterDetach.detail?.includes('still-drafting'), false);
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), {
        cleared: false,
        reason: 'pending_input',
      });

      // Submitting the detached draft with CR allows clearDirty to clear dirtyInput
      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('\r', 'utf8').toString('base64'),
      });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });
      const finalWake = await ctrl.call<{ typed: boolean; reason?: string }>('wake', {
        ptyId: 'waker',
        text: 'fleacircus mail',
      });
      assert.deepEqual(finalWake, { typed: true });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // Bob #1 & #2: multiline drafts (`\n` or `\`+CR) keep pending bytes > 0 so wake stays blocked
      // even after submitSettleMs and clearDirty, while a single-line local slash command (`/model\r`)
      // settles after submitSettleMs so an idle pane can wake without a Stop hook.
      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('line1\n', 'utf8').toString('base64'),
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), {
        cleared: false,
        reason: 'pending_input',
      });
      assert.equal(
        (await ctrl.call<{ reason?: string }>('wake', { ptyId: 'waker', text: 'fleacircus mail' }))
          .reason,
        'dirty_input',
      );

      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('line2\\\r', 'utf8').toString('base64'),
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(
        (await ctrl.call<{ reason?: string }>('wake', { ptyId: 'waker', text: 'fleacircus mail' }))
          .reason,
        'dirty_input',
      );

      // Cancel the multiline draft with Ctrl+C (with CapsLock+NumLock CSI-u), then verify:
      // - Non-slash Enter (`@file\r`) stays dirty even AFTER submitSettleMs (never auto-clears autocomplete!)
      // - Single-line local slash command (`/model\r`) blocks immediately then settles after submitSettleMs
      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('\x1b[99;197u', 'utf8').toString('base64'),
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: true,
      });
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('@file\r', 'utf8').toString('base64'),
      });
      await new Promise((r) => setTimeout(r, 150));
      const autocompleteBlocked = await ctrl.call<{
        typed: boolean;
        reason?: string;
        detail?: string;
      }>('wake', { ptyId: 'waker', text: 'fleacircus mail' });
      assert.equal(autocompleteBlocked.typed, false);
      assert.equal(autocompleteBlocked.reason, 'dirty_input');
      assert.match(autocompleteBlocked.detail ?? '', /^pending_enter\(/);
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'waker' }), { cleared: true });

      // Local slash command `/model\r` blocks immediately (race guard) then settles after submitSettleMs
      await ctrl.call('write', {
        ptyId: 'waker',
        b64: Buffer.from('/model\r', 'utf8').toString('base64'),
      });
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: false,
        reason: 'dirty_input',
        detail: 'submit_settling',
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: true,
      });
      // Failed-wake latch MUST still hold even after submitSettleMs!
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(await ctrl.call('wake', { ptyId: 'waker', text: 'fleacircus mail' }), {
        typed: false,
        reason: 'dirty_input',
        detail: 'wake_latched',
      });
    } finally {
      rawDetachData?.destroy();
      ctrl.close();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks Backspace, Ctrl+W, Ctrl+U, Ctrl+C, bracketed paste, and non-draft Esc/Ctrl+L without wedging idle wake', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-ptyd-editkeys-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const detachDir = join(dir, 'detach');
    const ptyd = new PtydServer({
      ptydSock,
      detachDir,
      submitSettleMs: 80,
    });
    await ptyd.start();

    const ctrl = new NdjsonClient(ptydSock);
    const write = (text: string) =>
      ctrl.call('write', { ptyId: 'ed', b64: Buffer.from(text, 'utf8').toString('base64') });
    const wake = () =>
      ctrl.call<{ typed: boolean; reason?: string; detail?: string }>('wake', {
        ptyId: 'ed',
        text: 'fleacircus mail',
      });
    const clear = () =>
      ctrl.call<{ cleared: boolean; reason?: string }>('clearDirty', { ptyId: 'ed' });

    try {
      await ctrl.connect();
      await ctrl.call('spawn', {
        ptyId: 'ed',
        file: process.execPath,
        args: ['-e', 'process.stdin.setRawMode(true); process.stdin.resume();'],
        cwd: dir,
        cols: 80,
        rows: 24,
      });

      // 1. Type "hello" then delete all 5 chars with Backspace -> settles back to wakeable!
      await write('hello');
      assert.deepEqual(await clear(), { cleared: false, reason: 'pending_input' });
      await write('\x7f\x7f\x7f\x7f\x7f');
      assert.deepEqual(await wake(), {
        typed: false,
        reason: 'dirty_input',
        detail: 'submit_settling',
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(await wake(), { typed: true });
      assert.deepEqual(await clear(), { cleared: true });

      // 2. Bracketed paste "abc" + 3 Backspaces -> framing ignored, settles cleanly
      await write('\x1b[200~abc\x1b[201~');
      assert.deepEqual(await clear(), { cleared: false, reason: 'pending_input' });
      await write('\x7f\x7f\x7f');
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(await wake(), { typed: true });
      assert.deepEqual(await clear(), { cleared: true });

      // 3. "hello world" + 2x Ctrl+W -> deletes both words and settles cleanly
      await write('hello world');
      await write('\x17');
      assert.deepEqual(await clear(), { cleared: false, reason: 'pending_input' });
      await write('\x17');
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(await wake(), { typed: true });
      assert.deepEqual(await clear(), { cleared: true });

      // 4. Single-line draft + Ctrl+U clears; multiline draft + Ctrl+U stays blocked (fail-closed)
      await write('draft line');
      await write('\x15');
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(await wake(), { typed: true });
      assert.deepEqual(await clear(), { cleared: true });

      await write('line1\nline2');
      await write('\x15');
      await new Promise((r) => setTimeout(r, 120));
      assert.equal((await wake()).reason, 'dirty_input');
      assert.deepEqual(await clear(), { cleared: false, reason: 'pending_input' });

      // 5. Kitty Ctrl+C (\x1b[99;5u) clears multiline draft -> submit_settling immediately, then wakes
      await write('\x1b[99;5u');
      assert.deepEqual(await wake(), {
        typed: false,
        reason: 'dirty_input',
        detail: 'submit_settling',
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(await wake(), { typed: true });
      assert.deepEqual(await clear(), { cleared: true });

      // 6. Non-draft controls on empty composer (Esc, Kitty Esc, Ctrl+L, Backspace) never permanently wedge wake
      await write('\x1b');
      await write('\x1b[27u');
      await write('\x0c');
      await write('\x7f');
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(await wake(), { typed: true });
      assert.deepEqual(await clear(), { cleared: true });

      // 7. Up arrow (\x1b[A) recalling history MUST stay fail-closed until submitted or Ctrl+C'd
      await write('\x1b[A');
      await new Promise((r) => setTimeout(r, 120));
      assert.equal((await wake()).reason, 'dirty_input');
      await write('\x03');
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(await wake(), { typed: true });
    } finally {
      ctrl.close();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scripts/install-kitty-map.mjs', () => {
  it('installs and checks the scoped var:fleacircus Shift+Enter map idempotently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-kitty-conf-'));
    const confPath = join(dir, 'kitty.conf');
    const scriptPath = join(process.cwd(), 'scripts', 'install-kitty-map.mjs');
    const expectedLine =
      'map --when-focus-on var:fleacircus shift+enter send_text normal,application \\n';
    try {
      writeFileSync(confPath, 'font_size 13.0\n', 'utf8');

      const checkMissing = spawnSync(process.execPath, [scriptPath, '--check', confPath], {
        encoding: 'utf8',
      });
      assert.equal(checkMissing.status, 1);

      const first = spawnSync(process.execPath, [scriptPath, confPath], { encoding: 'utf8' });
      assert.equal(first.status, 0, first.stderr);
      const afterFirst = readFileSync(confPath, 'utf8');
      assert.ok(afterFirst.includes('font_size 13.0\n'));
      assert.ok(afterFirst.includes(expectedLine));

      const checkPresent = spawnSync(process.execPath, [scriptPath, '--check', confPath], {
        encoding: 'utf8',
      });
      assert.equal(checkPresent.status, 0, checkPresent.stderr);

      // Re-running must be strictly idempotent (no duplicate block or map line).
      const second = spawnSync(process.execPath, [scriptPath, confPath], { encoding: 'utf8' });
      assert.equal(second.status, 0, second.stderr);
      const afterSecond = readFileSync(confPath, 'utf8');
      assert.equal(afterSecond, afterFirst);
      assert.equal(afterSecond.split(expectedLine).length - 1, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseKittyCsiU and bracketed-paste wake readiness', () => {
  it('decodes Kitty CSI-u lock modifiers, QWERTZ alternate keys, and release events', () => {
    // Ctrl+U with NumLock (4 | 128 = 132 -> param 133)
    assert.deepEqual(parseKittyCsiU('\x1b[117;133u', 0), {
      end: 10,
      code: 117,
      baseCode: 117,
      mods: 4,
      isRelease: false,
    });
    // Ctrl+C with CapsLock+NumLock (4 | 64 | 128 = 196 -> param 197)
    assert.deepEqual(parseKittyCsiU('\x1b[99;197u', 0), {
      end: 9,
      code: 99,
      baseCode: 99,
      mods: 4,
      isRelease: false,
    });
    // QWERTZ Ctrl+Z reporting base layout key 'y' (121) + release event (:3)
    assert.deepEqual(parseKittyCsiU('\x1b[122::121;5:3u', 0), {
      end: 15,
      code: 122,
      baseCode: 121,
      mods: 4,
      isRelease: true,
    });
    // Plain Shift+Enter
    assert.deepEqual(parseKittyCsiU('\x1b[13;2u', 0), {
      end: 7,
      code: 13,
      baseCode: 13,
      mods: 1,
      isRelease: false,
    });
    // Non-CSI-u sequence returns null
    assert.equal(parseKittyCsiU('\x1b[A', 0), null);
  });

  it('exposes bracketedPaste (?2004h) on ptyd list and gates wake when requireBracketedPaste is true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-ptyd-2004-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const detachDir = join(dir, 'detach');
    const ptyd = new PtydServer({ ptydSock, detachDir });
    await ptyd.start();

    const ctrl = new NdjsonClient(ptydSock);
    try {
      await ctrl.connect();
      await ctrl.call('spawn', {
        ptyId: 'bp',
        file: process.execPath,
        args: [
          '-e',
          'process.stdin.setRawMode(true); process.stdout.write("READY\\n"); process.stdin.on("data", (d) => { if (d.toString().includes("GO")) process.stdout.write("\\x1b[?2004h"); });',
        ],
        cwd: dir,
        cols: 80,
        rows: 24,
      });

      let ptyOut = '';
      const viewer = new NdjsonClient(ptydSock);
      await viewer.connect();
      viewer.onEvent((ev) => {
        if (ev.event === 'pty.data') {
          ptyOut += Buffer.from(String((ev.data as { b64?: string }).b64 ?? ''), 'base64').toString(
            'utf8',
          );
        }
      });
      await viewer.call('attach', { ptyId: 'bp' });
      await waitFor(() => ptyOut.includes('READY'), 2000);

      const before = await ctrl.call<Array<{ ptyId: string; bracketedPaste?: boolean }>>('list');
      assert.equal(before.find((p) => p.ptyId === 'bp')?.bracketedPaste, false);

      // With requireBracketedPaste=true, wake refuses until ?2004h is active
      assert.deepEqual(
        await ctrl.call('wake', {
          ptyId: 'bp',
          text: 'fleacircus mail',
          requireBracketedPaste: true,
        }),
        { typed: false, reason: 'not_ready', detail: 'no_bracketed_paste' },
      );

      // Trigger child to emit CSI ? 2004 h, then clear input state and retry wake
      await ctrl.call('write', {
        ptyId: 'bp',
        b64: Buffer.from('GO\x03', 'utf8').toString('base64'),
      });
      await waitFor(async () => {
        const list = await ctrl.call<Array<{ ptyId: string; bracketedPaste?: boolean }>>('list');
        return list.find((p) => p.ptyId === 'bp')?.bracketedPaste === true;
      }, 2000);
      assert.deepEqual(await ctrl.call('clearDirty', { ptyId: 'bp' }), { cleared: true });
      assert.deepEqual(
        await ctrl.call('wake', {
          ptyId: 'bp',
          text: 'fleacircus mail',
          requireBracketedPaste: true,
        }),
        { typed: true },
      );
      viewer.close();
    } finally {
      ctrl.close();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}
