import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HubBridge, PtyBridge } from '../src/electron/bridges.js';
import { resolveNode24Binary, withNodeBinOnPath } from '../src/electron/env.js';
import { HubServer } from '../src/hub/server.js';
import { PtydServer } from '../src/ptyd/server.js';
import type { HubPushMessage, PtyPushMessage } from '../src/shared/ipc.js';
import {
  attachLineReader,
  probeSocketAlive,
  rpcCallOnce,
  writeJsonLine,
} from '../src/shared/protocol.js';

describe('Electron main bridges (HubBridge, PtyBridge, Node 24 resolver)', () => {
  it('resolves Node 24.x binary cleanly, prepends its bin dir to PATH (finding claude), and refuses invalid paths', () => {
    const resolved = resolveNode24Binary({
      PATH: '/usr/bin:/bin', // simulates plain desktop launch without nvm on PATH!
      HOME: process.env.HOME || '',
    });
    assert.ok(resolved.length > 0);
    const enriched = withNodeBinOnPath({ PATH: '/usr/bin:/bin' }, resolved);
    assert.ok(enriched.PATH?.startsWith(`${resolved.slice(0, resolved.lastIndexOf('/'))}:`));
    assert.throws(
      () =>
        resolveNode24Binary({
          FLEACIRCUS_NODE_BIN: '/nonexistent/node',
          PATH: '',
          HOME: '/nonexistent',
        }),
      /Could not find a standalone Node 24\.x binary/,
    );
  });

  it('streams PTY I/O, forwards exitCode and detach errors, survives hub SIGKILL, and never kills daemons on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-bridge-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const detachDir = join(dir, 'detach');
    const launchDir = join(dir, 'launch');

    const ptyd = new PtydServer({
      ptydSock,
      detachDir,
      kittyBin: null, // forces a real detach failure to test detach_error forwarding!
    });
    await ptyd.start();

    const hubMessages: HubPushMessage[] = [];
    const ptyMessages: PtyPushMessage[] = [];
    const hubBridge = new HubBridge(hubSock, (m) => hubMessages.push(m));
    const ptyBridge = new PtyBridge(ptydSock, (m) => ptyMessages.push(m));

    const spawnHubChild = () =>
      spawn(process.execPath, [join(process.cwd(), 'dist', 'src', 'hub', 'index.js')], {
        env: { ...process.env, FLEACIRCUS_HOME: dir, FLEACIRCUS_RUN_DIR: dir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    let hubProc: ChildProcess | null = null;
    try {
      // Seed one live shell PTY + card + ask using a short-lived seeder hub
      const seeder = new HubServer({
        dbPath,
        hubSock,
        hooksSock,
        ptydSock,
        launchDir,
        commandOverride: () => ({ file: '/bin/sh', args: ['-i'] }),
      });
      await seeder.start();
      await rpcCallOnce(hubSock, 'agent.spawn', { name: 'Jim', engine: 'claude', cwd: dir });
      await rpcCallOnce(hubSock, 'agent.spawn', { name: 'Pam', engine: 'claude', cwd: dir });
      seeder.db.setAgentState('jim', 'waiting', { atPrompt: true });
      seeder.db.setAgentState('pam', 'waiting', { atPrompt: false });
      await rpcCallOnce(hubSock, 'mail.send', {
        fromId: 'human',
        toId: 'jim',
        kind: 'mail',
        body: 'Check mail.read',
      });
      await seeder.stop();

      // Launch real hub child process and connect bridges
      hubProc = spawnHubChild();
      await waitFor(() => probeSocketAlive(hubSock, 150), 4000);
      assert.equal(await hubBridge.start(), true);
      await waitFor(() => hubMessages.some((m) => m.type === 'snapshot'), 3000);

      // Attach live PTY stream + write command + emit OSC 2 titles (including spinner frame dedupe)
      const att = await ptyBridge.attach('jim');
      assert.equal(att.detached, false);
      await ptyBridge.resize('jim', 100, 30);
      const writeResult = ptyBridge.write(
        'jim',
        "echo BRIDGE_OK_123; printf '\\033]2;⠋ Ticket 4400 Snapshot\\007\\033]2;⠙ Ticket 4400 Snapshot\\007'\n",
      );
      assert.equal(writeResult, undefined, 'ptyBridge.write must be synchronous fire-and-forget');
      await waitFor(
        () => ptyMessages.some((m) => m.type === 'data' && m.text.includes('BRIDGE_OK_123')),
        3000,
      );
      await waitFor(
        () =>
          hubMessages.some(
            (m) =>
              m.type === 'agent.updated' &&
              m.agent.id === 'jim' &&
              m.agent.sessionTitle === 'Ticket 4400 Snapshot',
          ),
        3000,
      );
      const titleUpdates = hubMessages.filter(
        (m) =>
          m.type === 'agent.updated' &&
          m.agent.id === 'jim' &&
          m.agent.sessionTitle === 'Ticket 4400 Snapshot',
      );
      assert.equal(
        titleUpdates.length,
        1,
        'identical session title across spinner frames must broadcast once',
      );

      // SIGKILL hub -> bridge emits disconnected -> restart hub -> fresh snapshot resyncs agents, mail, and live sessionTitle!
      const prevCount = hubMessages.length;
      const exitP = new Promise<void>((res) => hubProc?.once('exit', () => res()));
      hubProc.kill('SIGKILL');
      await exitP;
      hubProc = null;
      await waitFor(
        () => hubMessages.slice(prevCount).some((m) => m.type === 'disconnected'),
        3000,
      );

      hubProc = spawnHubChild();
      await waitFor(() => probeSocketAlive(hubSock, 150), 4000);
      await waitFor(() => hubMessages.slice(prevCount).some((m) => m.type === 'snapshot'), 5000);
      const resync = [...hubMessages]
        .reverse()
        .find((m): m is Extract<HubPushMessage, { type: 'snapshot' }> => m.type === 'snapshot');
      assert.ok(resync);
      assert.equal(resync.snapshot.agents.length, 2);
      const jimResync = resync.snapshot.agents.find((a) => a.id === 'jim');
      const pamResync = resync.snapshot.agents.find((a) => a.id === 'pam');
      assert.equal(jimResync?.state, 'waiting');
      assert.equal(jimResync?.atPrompt, true);
      assert.equal(
        jimResync?.sessionTitle,
        'Ticket 4400 Snapshot',
        'live OSC sessionTitle must survive hub restart via ptyd.list() reconciliation',
      );
      assert.equal(
        pamResync?.state,
        'waiting',
        'blocked waiting agent must survive hub restart untouched (never converted to idle)',
      );
      assert.equal(pamResync?.atPrompt, false);

      // Draining inbox broadcasts mail.read to UI bridge
      await hubBridge.call('mail.inbox', { agentId: 'jim', peek: false });
      await waitFor(
        () => hubMessages.some((m) => m.type === 'mail.read' && m.payload.agentId === 'jim'),
        2000,
      );

      // Detach with missing kitty rejects cleanly
      await assert.rejects(() => hubBridge.call('agent.detach', { id: 'jim' }), /kitty/i);

      // Trigger agent exit with explicit code 42 -> verify exitCode arrives over agent.exited!
      ptyBridge.write('jim', 'exit 42\n');
      await waitFor(
        () => hubMessages.some((m) => m.type === 'agent.exited' && m.agent.id === 'jim'),
        3000,
      );
      const exited = hubMessages.find(
        (m): m is Extract<HubPushMessage, { type: 'agent.exited' }> =>
          m.type === 'agent.exited' && m.agent.id === 'jim',
      );
      assert.equal(exited?.agent.exitCode, 42);

      // Killing a running agent must emit exactly ONE agent.exited event (never a duplicate
      // once ptyd's delayed pty.exit arrives after SIGTERM), with non-undefined exitCode/signal.
      await hubBridge.call('agent.kill', { id: 'pam' });
      await waitFor(async () => {
        const list = await rpcCallOnce<Array<{ ptyId: string }>>(ptydSock, 'list');
        return list.every((p) => p.ptyId !== 'pam');
      }, 3000);
      await new Promise((r) => setTimeout(r, 150));
      const pamExits = hubMessages.filter(
        (m): m is Extract<HubPushMessage, { type: 'agent.exited' }> =>
          m.type === 'agent.exited' && m.agent.id === 'pam',
      );
      assert.equal(pamExits.length, 1, 'agent.kill + pty.exit must broadcast agent.exited once');
      assert.notEqual(pamExits[0]?.agent.exitCode, undefined);
      assert.notEqual(pamExits[0]?.agent.signal, undefined);

      // Closing UI bridges MUST NOT kill ptyd or hub!
      hubBridge.close();
      ptyBridge.close();
      assert.equal(await probeSocketAlive(ptydSock, 200), true);
      assert.equal(await probeSocketAlive(hubSock, 200), true);
    } finally {
      hubBridge.close();
      ptyBridge.close();
      if (hubProc && hubProc.exitCode === null) {
        const done = new Promise<void>((res) => hubProc?.once('exit', () => res()));
        hubProc.kill('SIGTERM');
        await done;
      }
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends fire-and-forget writes with numeric ids without awaiting replies, preserves FIFO write/resize order across connect and reconnect, and handles closed/missing sockets safely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-ctrl-'));
    const sockPath = join(dir, 'ptyd.sock');
    const missingSockPath = join(dir, 'missing.sock');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    interface RecordedFrame {
      conn: number;
      id: number;
      op: string;
      params: Record<string, unknown>;
    }
    const frames: RecordedFrame[] = [];
    const serverSockets = new Set<net.Socket>();
    let connCount = 0;
    let replyToWrites = false;
    let writeErrorOnce: string | null = null;
    let holdResize = false;

    const server = net.createServer((sock) => {
      const conn = ++connCount;
      serverSockets.add(sock);
      sock.on('close', () => serverSockets.delete(sock));
      sock.on('error', () => {
        /* ignore test reset errors */
      });
      attachLineReader(sock, (line) => {
        const msg = JSON.parse(line) as { id: number; op: string; params: Record<string, unknown> };
        frames.push({ conn, id: msg.id, op: msg.op, params: msg.params });
        if (msg.op === 'write') {
          if (writeErrorOnce !== null) {
            const err = writeErrorOnce;
            writeErrorOnce = null;
            writeJsonLine(sock, { id: msg.id, ok: false, error: err });
          } else if (replyToWrites) {
            writeJsonLine(sock, { id: msg.id, ok: true, result: { written: true } });
          }
          return;
        }
        if (msg.op === 'resize' && !holdResize) {
          writeJsonLine(sock, { id: msg.id, ok: true, result: { resized: true } });
        }
      });
    });

    await new Promise<void>((res) => server.listen(sockPath, res));
    const bridge = new PtyBridge(sockPath, () => {});
    const missingBridge = new PtyBridge(missingSockPath, () => {});
    const closedWhileConnectingBridge = new PtyBridge(sockPath, () => {});

    try {
      // 1. Cold start: writes and resizes queued while connecting flush in exact FIFO order
      //    with strictly increasing numeric ids (ptyd drops requests without numeric id).
      assert.equal(bridge.write('a', 'first'), undefined);
      const r1 = bridge.resize('a', 100, 30);
      assert.equal(bridge.write('a', 'second'), undefined);
      const r2 = bridge.resize('a', 120, 40);
      assert.equal(bridge.write('a', 'third'), undefined);

      await Promise.all([r1, r2]);
      await waitFor(() => frames.length === 5, 2000);

      assert.deepEqual(
        frames.map((f) => ({
          conn: f.conn,
          id: f.id,
          op: f.op,
          payload:
            f.op === 'write'
              ? Buffer.from(String(f.params.b64), 'base64').toString('utf8')
              : `${f.params.cols}x${f.params.rows}`,
        })),
        [
          { conn: 1, id: 1, op: 'write', payload: 'first' },
          { conn: 1, id: 2, op: 'resize', payload: '100x30' },
          { conn: 1, id: 3, op: 'write', payload: 'second' },
          { conn: 1, id: 4, op: 'resize', payload: '120x40' },
          { conn: 1, id: 5, op: 'write', payload: 'third' },
        ],
      );

      // 2. While already connected, a burst of writes arrives immediately with zero replies.
      const beforeBurst = frames.length;
      for (const ch of ['h', 'e', 'l', 'l', 'o']) {
        assert.equal(bridge.write('a', ch), undefined);
      }
      await waitFor(() => frames.length === beforeBurst + 5, 2000);
      assert.equal(
        frames
          .slice(beforeBurst)
          .map((f) => Buffer.from(String(f.params.b64), 'base64').toString('utf8'))
          .join(''),
        'hello',
      );

      // 3. Unmatched ok and error replies for write frames are safely ignored without breaking resize RPCs.
      replyToWrites = true;
      writeErrorOnce = 'detached';
      bridge.write('a', 'err-ignored');
      bridge.write('a', 'ok-ignored');
      await bridge.resize('a', 90, 25);

      // 4. Server disconnects mid-RPC -> in-flight resize rejects cleanly, next write+resize reconnect in order.
      holdResize = true;
      replyToWrites = false;
      const beforeDrop = frames.length;
      const inflightResize = bridge.resize('a', 80, 24);
      await waitFor(() => frames.length === beforeDrop + 1, 2000);
      for (const s of serverSockets) s.destroy();
      await assert.rejects(() => inflightResize, /socket closed/);

      holdResize = false;
      const beforeReconnect = frames.length;
      bridge.write('a', 'after-drop-1');
      const r3 = bridge.resize('a', 110, 35);
      bridge.write('a', 'after-drop-2');
      await r3;
      await waitFor(() => frames.length === beforeReconnect + 3, 2000);
      assert.deepEqual(
        frames.slice(beforeReconnect).map((f) => ({
          conn: f.conn,
          op: f.op,
          payload:
            f.op === 'write'
              ? Buffer.from(String(f.params.b64), 'base64').toString('utf8')
              : `${f.params.cols}x${f.params.rows}`,
        })),
        [
          { conn: 2, op: 'write', payload: 'after-drop-1' },
          { conn: 2, op: 'resize', payload: '110x35' },
          { conn: 2, op: 'write', payload: 'after-drop-2' },
        ],
      );

      // 5. Missing socket: write never throws and leaks zero unhandled rejections.
      assert.equal(missingBridge.write('a', 'lost'), undefined);
      await assert.rejects(() => missingBridge.resize('a', 80, 24));

      // 6. Close while connecting: queued write dropped (zero frames sent on any accepted socket),
      //    queued resize rejected, and post-close write never opens a new connection.
      const framesBeforeClosedBridge = frames.length;
      closedWhileConnectingBridge.write('a', 'dropped-on-close');
      const queuedResize = closedWhileConnectingBridge.resize('a', 80, 24);
      closedWhileConnectingBridge.close();
      await assert.rejects(() => queuedResize, /closed/);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        frames.length,
        framesBeforeClosedBridge,
        'dropped write on closed bridge must never be transmitted',
      );
      const connAfterClose = connCount;
      assert.equal(closedWhileConnectingBridge.write('a', 'after-close'), undefined);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(connCount, connAfterClose, 'post-close write must not open a new connection');
      assert.equal(frames.length, framesBeforeClosedBridge);

      assert.deepEqual(unhandled, [], 'no unhandled rejections allowed');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      bridge.close();
      missingBridge.close();
      closedWhileConnectingBridge.close();
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
}
