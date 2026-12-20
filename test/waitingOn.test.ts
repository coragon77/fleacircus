import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import type * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli/index.js';
import { HubServer } from '../src/hub/server.js';
import {
  attachLineReader,
  probeAndListen,
  rpcCallOnce,
  writeJsonLine,
} from '../src/shared/protocol.js';
import { type AgentRecord, type MailRecord, PROTOCOL_VERSION } from '../src/shared/types.js';

function runHookScript(
  scriptName: string,
  arg: string,
  stdinJson: Record<string, unknown>,
  hooksSock: string,
  agentId: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'resources', scriptName), arg], {
      env: { ...process.env, FLEACIRCUS_SOCK: hooksSock, FLEACIRCUS_AGENT_ID: agentId },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(JSON.stringify(stdinJson));
  });
}

async function startMockPtyd(ptydSock: string): Promise<{
  emitDetached: (ptyId: string, detached: boolean) => void;
  emitExit: (ptyId: string, exitCode: number | null, signal?: number | null) => void;
  stop: () => Promise<void>;
}> {
  const livePtys: Array<{
    ptyId: string;
    pid: number;
    cols: number;
    rows: number;
    detached: boolean;
    alive: boolean;
    lastActivityAt: number;
  }> = [];
  const sockets = new Set<net.Socket>();
  let nextPid = 5000;

  const server = await probeAndListen(ptydSock, (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {
      /* ignore */
    });
    attachLineReader(sock, (line) => {
      const req = JSON.parse(line) as { id: number; op: string; params?: Record<string, unknown> };
      const p = req.params ?? {};
      switch (req.op) {
        case 'ping':
          writeJsonLine(sock, {
            id: req.id,
            ok: true,
            result: { protocolVersion: PROTOCOL_VERSION, pid: process.pid },
          });
          break;
        case 'subscribe':
          writeJsonLine(sock, { id: req.id, ok: true, result: { subscribed: true } });
          break;
        case 'list':
          writeJsonLine(sock, { id: req.id, ok: true, result: livePtys });
          break;
        case 'spawn': {
          const info = {
            ptyId: String(p.ptyId ?? ''),
            pid: nextPid++,
            cols: 80,
            rows: 24,
            detached: false,
            alive: true,
            lastActivityAt: Date.now(),
          };
          livePtys.push(info);
          writeJsonLine(sock, { id: req.id, ok: true, result: info });
          break;
        }
        case 'kill': {
          const idx = livePtys.findIndex((x) => x.ptyId === String(p.ptyId ?? ''));
          if (idx >= 0) livePtys.splice(idx, 1);
          writeJsonLine(sock, { id: req.id, ok: true, result: { killed: true } });
          break;
        }
        case 'wake':
          writeJsonLine(sock, { id: req.id, ok: true, result: { typed: true } });
          break;
        case 'clearDirty':
          writeJsonLine(sock, { id: req.id, ok: true, result: { cleared: true } });
          break;
        default:
          writeJsonLine(sock, { id: req.id, ok: true, result: {} });
      }
    });
  });

  return {
    emitDetached: (ptyId, detached) => {
      const pty = livePtys.find((x) => x.ptyId === ptyId);
      if (pty) pty.detached = detached;
      for (const s of sockets) {
        writeJsonLine(s, { event: 'pty.detached', data: { ptyId, detached } });
      }
    },
    emitExit: (ptyId, exitCode, signal = null) => {
      const idx = livePtys.findIndex((x) => x.ptyId === ptyId);
      if (idx >= 0) livePtys.splice(idx, 1);
      for (const s of sockets) {
        writeJsonLine(s, { event: 'pty.exit', data: { ptyId, exitCode, signal } });
      }
    },
    stop: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

describe('waitingOn peer tracking (one-directional pair rules)', () => {
  it('handles spawn-with-prompt, promptless spawn, fyi, reply without reverse wait, and ping-pong counter-questions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-waiton-1-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const launchDir = join(dir, 'launch');

    const mockPtyd = await startMockPtyd(ptydSock);
    const hub = new HubServer({ dbPath, hubSock, hooksSock, ptydSock, launchDir });
    await hub.start();

    try {
      const amelia = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Amelia',
        engine: 'claude',
        cwd: dir,
      });
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Ready.' },
        hooksSock,
        amelia.id,
      );

      // Promptless spawn opens nothing
      const bruce = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Bruce',
        engine: 'claude',
        cwd: dir,
        spawnedBy: amelia.id,
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);

      // FYI mail opens nothing
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: bruce.id,
        kind: 'fyi',
        body: 'Just a heads up',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);

      // Spawn with prompt opens amelia waiting on adam — and adam's startup SessionStart (working -> idle)
      // MUST NOT clear amelia's wait before adam even submits the prompt!
      const adam = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Adam',
        engine: 'claude',
        cwd: dir,
        prompt: 'Review my commits',
        spawnedBy: amelia.id,
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);
      await runHookScript(
        'claude-hook.mjs',
        'SessionStart',
        { source: 'startup' },
        hooksSock,
        adam.id,
      );
      assert.equal(hub.db.getAgent(adam.id)?.state, 'idle');
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, []);

      // Adam answers amelia -> closes amelia's wait on adam and opens NOTHING on adam!
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: adam.id,
        toId: amelia.id,
        body: 'Looks good!',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, []);

      // Ping-pong: request (A->B) -> counter-question (B->A closes A's wait, opens nothing on B) -> answer (A->B opens A waiting on B) -> final answer (B->A closes A's wait)
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: adam.id,
        body: 'Check edge case 2',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);

      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: adam.id,
        toId: amelia.id,
        body: 'Which branch did you mean?',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, []);

      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: adam.id,
        body: 'Master branch.',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);

      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: adam.id,
        toId: amelia.id,
        body: 'Verified clean.',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, []);
    } finally {
      await hub.stop();
      await mockPtyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles thanks settle, B ending on !, B delegating to C, detached unread hold, fan-out, kill, and hub restart persistence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-waiton-2-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const launchDir = join(dir, 'launch');

    const mockPtyd = await startMockPtyd(ptydSock);
    let hub = new HubServer({ dbPath, hubSock, hooksSock, ptydSock, launchDir });
    await hub.start();

    try {
      const amelia = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Amelia',
        engine: 'claude',
        cwd: dir,
      });
      const adam = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Adam',
        engine: 'claude',
        cwd: dir,
      });
      const bruce = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Bruce',
        engine: 'claude',
        cwd: dir,
      });
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Idle.' },
        hooksSock,
        amelia.id,
      );

      // 1. Unprompted "thanks" (A->B): opens A waiting on B; once B wakes, reads it, and settles idle, A clears!
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: adam.id,
        body: 'Thanks!',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, adam.id);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: adam.id, peek: false });
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'No problem.' },
        hooksSock,
        adam.id,
      );
      assert.equal(hub.db.getAgent(adam.id)?.state, 'idle');
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      // Dropped-reply safeguard: amelia receives an automated one-way hub notice with adam's final text
      const case1Notices = await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', {
        agentId: amelia.id,
        peek: false,
      });
      assert.equal(case1Notices.length, 1);
      assert.equal(case1Notices[0]?.fromId, 'hub');
      assert.match(case1Notices[0]?.body ?? '', /No problem\./);
      assert.match(case1Notices[0]?.body ?? '', /went idle without sending you a mail reply/);
      // Reading a hub notice and settling idle must NOT open any wait or emit another notice (zero loop)
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, amelia.id);
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Noted.' },
        hooksSock,
        amelia.id,
      );
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      assert.equal(hub.db.unreadMailCount(amelia.id), 0);

      // 2. B ends on `!` (waiting on Stefan): A keeps waiting on B until B resolves/dismisses to idle!
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: adam.id,
        body: 'Deploy this?',
      });
      // Draining inbox while still idle (as pi/omp deliverIdleMail does before agent_start) MUST NOT prematurely clear amelia's wait!
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: adam.id, peek: false });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, adam.id);
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Stefan, may I deploy to prod?' },
        hooksSock,
        adam.id,
      );
      assert.equal(hub.db.getAgent(adam.id)?.state, 'waiting');
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);
      await rpcCallOnce<AgentRecord>(hubSock, 'agent.dismissWaiting', { id: adam.id });
      assert.equal(hub.db.getAgent(adam.id)?.state, 'idle');
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      const case2Notices = await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', {
        agentId: amelia.id,
        peek: false,
      });
      assert.equal(case2Notices.length, 1);
      assert.equal(case2Notices[0]?.fromId, 'hub');
      assert.match(case2Notices[0]?.body ?? '', /waiting prompt dismissed/);

      // 3. B delegates to C (chain: amelia -> adam -> bruce): adam settles idle while waiting on bruce;
      //    amelia MUST keep waiting on adam until bruce finishes and adam processes the hub notice!
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: adam.id,
        body: 'Check DB schema',
      });
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, adam.id);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: adam.id, peek: false });
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: adam.id,
        toId: bruce.id,
        body: 'Verify live DB snapshot',
      });
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Delegated to bruce; waiting.' },
        hooksSock,
        adam.id,
      );
      assert.equal(hub.db.getAgent(adam.id)?.state, 'idle');
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, [bruce.id]);
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);

      // Bruce reads and settles idle without replying -> clears adam's wait on bruce and sends a hub notice to adam.
      // Because adam now has an unread hub notice, amelia keeps waiting on adam until adam finishes!
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, bruce.id);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: bruce.id, peek: false });
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Snapshot verified.' },
        hooksSock,
        bruce.id,
      );
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, []);
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);
      const adamNotices = await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', {
        agentId: adam.id,
        peek: false,
      });
      assert.equal(adamNotices.length, 1);
      assert.equal(adamNotices[0]?.fromId, 'hub');
      assert.match(adamNotices[0]?.body ?? '', /Snapshot verified\./);
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, adam.id);
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Done checking.' },
        hooksSock,
        adam.id,
      );
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      const case3Notices = await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', {
        agentId: amelia.id,
        peek: false,
      });
      assert.equal(case3Notices.length, 1);
      assert.equal(case3Notices[0]?.fromId, 'hub');

      // 3b. Chain amelia -> adam -> bruce where bruce ANSWERS adam via mail:
      //     bruce's answer closes adam's wait on bruce (no hub notice!), keeps amelia waiting on adam,
      //     and adam's final reply to amelia closes amelia's wait (no hub notice, zero reverse wait).
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: adam.id,
        body: 'Ask bruce for review',
      });
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, adam.id);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: adam.id, peek: false });
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: adam.id,
        toId: bruce.id,
        body: 'Please review',
      });
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Waiting for bruce.' },
        hooksSock,
        adam.id,
      );
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, [bruce.id]);
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);

      // Bruce replies to adam while adam is idle -> adam.waitingOn clears, amelia.waitingOn stays [adam]!
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, bruce.id);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: bruce.id, peek: false });
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: bruce.id,
        toId: adam.id,
        body: 'Bruce verdict: ok',
      });
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, []);
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);

      // Adam processes bruce's reply and answers amelia -> closes amelia's wait, zero reverse wait on adam!
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, adam.id);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: adam.id, peek: false });
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: adam.id,
        toId: amelia.id,
        body: 'Combined verdict: ok',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      assert.deepEqual(hub.db.getAgent(adam.id)?.waitingOn, []);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: amelia.id, peek: false });

      // 3c. Background work still running (claude background_tasks / agy fullyIdle:false):
      //     peer settles idle locally, but amelia MUST keep waiting on it until a clean turn completes!
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: adam.id,
        body: 'Run background build',
      });
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, adam.id);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: adam.id, peek: false });
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Build running in background.', background_tasks: ['task-1'] },
        hooksSock,
        adam.id,
      );
      assert.equal(hub.db.getAgent(adam.id)?.state, 'idle');
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id]);
      assert.equal(hub.db.unreadMailCount(amelia.id), 0);

      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, adam.id);
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Build finished.' },
        hooksSock,
        adam.id,
      );
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: amelia.id, peek: false });

      // 4. B detached with unread mail from A: even while B is idle, A keeps waiting on B until B drains & completes turn!
      mockPtyd.emitDetached(bruce.id, true);
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: bruce.id,
        body: 'Check when back in kitty',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [bruce.id]);
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { stop_hook_active: true, last_assistant_message: 'Still idle.' },
        hooksSock,
        bruce.id,
      );
      assert.deepEqual(
        hub.db.getAgent(amelia.id)?.waitingOn,
        [bruce.id],
        'unread mail from amelia must keep wait open',
      );
      await runHookScript('claude-hook.mjs', 'UserPromptSubmit', {}, hooksSock, bruce.id);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: bruce.id, peek: false });
      await runHookScript(
        'claude-hook.mjs',
        'Stop',
        { last_assistant_message: 'Checked.' },
        hooksSock,
        bruce.id,
      );
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', { agentId: amelia.id, peek: false });

      // 5. Fan-out (oldest-first), persistence across hub restart, kill silence, and unexpected exit notice
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: adam.id,
        body: 'Task 1',
      });
      await rpcCallOnce<MailRecord>(hubSock, 'mail.send', {
        fromId: amelia.id,
        toId: bruce.id,
        body: 'Task 2',
      });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id, bruce.id]);

      // Hub restart preserves persisted waitingOn across live PTYs
      await hub.stop();
      hub = new HubServer({ dbPath, hubSock, hooksSock, ptydSock, launchDir });
      await hub.start();
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [adam.id, bruce.id]);

      // Explicit agent.kill removes adam silently (NO dropped-reply hub notice)
      await rpcCallOnce(hubSock, 'agent.kill', { id: adam.id });
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, [bruce.id]);
      assert.equal(hub.db.unreadMailCount(amelia.id), 0);

      // Unexpected PTY exit DOES notify amelia via a one-way hub notice
      mockPtyd.emitExit(bruce.id, 1, null);
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(hub.db.getAgent(amelia.id)?.waitingOn, []);
      const exitNotices = await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', {
        agentId: amelia.id,
        peek: false,
      });
      assert.equal(exitNotices.length, 1);
      assert.equal(exitNotices[0]?.fromId, 'hub');
      assert.match(exitNotices[0]?.body ?? '', /exited without sending you a mail reply/);

      // mail.send rejects reserved `hub` as sender or recipient
      await assert.rejects(
        () =>
          rpcCallOnce(hubSock, 'mail.send', {
            fromId: amelia.id,
            toId: 'hub',
            body: 'hi hub',
          }),
        /cannot send mail to hub/,
      );
      await assert.rejects(
        () =>
          rpcCallOnce(hubSock, 'mail.send', {
            fromId: 'hub',
            toId: amelia.id,
            body: 'spoof',
          }),
        /reserved for automated hub notices/,
      );

      // mail.list RPC returns MailListResult ordered newest-first with participant filter
      const mailListAll = await rpcCallOnce<{ mails: MailRecord[]; total: number }>(
        hubSock,
        'mail.list',
        { limit: 5 },
      );
      assert.ok(mailListAll.total >= 5);
      assert.equal(mailListAll.mails.length, 5);
      assert.ok((mailListAll.mails[0]?.id ?? 0) > (mailListAll.mails[1]?.id ?? 0));
      const mailListAdam = await rpcCallOnce<{ mails: MailRecord[]; total: number }>(
        hubSock,
        'mail.list',
        { agentId: adam.id },
      );
      assert.ok(mailListAdam.total > 0);
      assert.ok(
        mailListAdam.mails.every((m) => m.fromId === adam.id || m.toId === adam.id),
        'agentId filter must match sender or recipient only',
      );
    } finally {
      await hub.stop();
      await mockPtyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends wakeable mail via --to a,b and non-waking fyi via --cc c against HubServer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-waiton-cc-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const launchDir = join(dir, 'launch');
    const mockPtyd = await startMockPtyd(ptydSock);
    const hub = new HubServer({ dbPath, hubSock, hooksSock, ptydSock, launchDir });
    await hub.start();
    try {
      const dan = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Dan',
        engine: 'claude',
        cwd: dir,
      });
      const adam = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Adam',
        engine: 'claude',
        cwd: dir,
      });
      const bruce = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Bruce',
        engine: 'claude',
        cwd: dir,
      });
      const clara = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Clara',
        engine: 'claude',
        cwd: dir,
      });

      const outLines: string[] = [];
      const errLines: string[] = [];
      const code = await runCli(
        ['mail', '--to', `${adam.id},${bruce.id}`, '--cc', clara.id, 'shared update'],
        { ...process.env, FLEACIRCUS_HUB_SOCK: hubSock, FLEACIRCUS_AGENT_ID: dan.id },
        { out: (s) => outLines.push(s), err: (s) => errLines.push(s) },
      );
      assert.equal(code, 0, errLines.join('\n'));
      assert.equal(outLines.length, 3);
      assert.deepEqual(hub.db.getAgent(dan.id)?.waitingOn, [adam.id, bruce.id]);
      const claraInbox = await rpcCallOnce<MailRecord[]>(hubSock, 'mail.inbox', {
        agentId: clara.id,
        peek: true,
      });
      assert.equal(claraInbox.length, 1);
      assert.equal(claraInbox[0]?.kind, 'fyi');
      assert.equal(claraInbox[0]?.body, 'shared update');
    } finally {
      await hub.stop();
      await mockPtyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
