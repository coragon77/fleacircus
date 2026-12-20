import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli/index.js';
import { HubDb, sanitizePromptPreview, sanitizeSessionTitle } from '../src/hub/db.js';
import { buildEngineLaunch } from '../src/hub/engines.js';
import { HubServer } from '../src/hub/server.js';
import { PtydServer } from '../src/ptyd/server.js';
import { rpcCallOnce, writeJsonLine } from '../src/shared/protocol.js';
import {
  formatSessionDateGroup,
  formatSessionTime,
  formatShortCwd,
} from '../src/shared/sessionFormat.js';
import { pickAvailableCharacter } from '../src/shared/skins.js';
import type {
  AgentRecord,
  HookPayload,
  HookReply,
  SessionListResult,
} from '../src/shared/types.js';

function sendHook(sockPath: string, payload: HookPayload): Promise<HookReply> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(sockPath);
    let buf = '';
    sock.setEncoding('utf8');
    sock.once('connect', () => writeJsonLine(sock, payload));
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        sock.destroy();
        resolve(JSON.parse(buf.slice(0, idx)) as HookReply);
      }
    });
    sock.once('error', reject);
  });
}

describe('Session history helpers & title/prompt sanitization', () => {
  it('strips CLI state glyphs, trailing cwd suffixes, and generic placeholders from titles', () => {
    assert.equal(
      sanitizeSessionTitle('✦ #4515 Billing - Invoice Export (acme_tenant)', {
        engine: 'agy',
        agentId: 'josh',
        cwd: '/opt/projects/acme_tenant',
      }),
      '#4515 Billing - Invoice Export',
    );
    assert.equal(
      sanitizeSessionTitle('? Fix migration rollback (acme_web)', {
        engine: 'agy',
        agentId: 'ash',
        cwd: '/opt/projects/acme_web',
      }),
      'Fix migration rollback',
    );
    assert.equal(
      sanitizeSessionTitle('! Blocked permission', { engine: 'agy', agentId: 'ash' }),
      'Blocked permission',
    );
    assert.equal(
      sanitizeSessionTitle('✦ agy · acme_tenant', {
        engine: 'agy',
        agentId: 'josh',
        cwd: '/opt/projects/acme_tenant',
      }),
      null,
    );
    assert.equal(sanitizeSessionTitle('agy · josh', { engine: 'agy', agentId: 'josh' }), null);
    assert.equal(sanitizeSessionTitle('Claude Code', { engine: 'claude' }), null);
    assert.equal(sanitizeSessionTitle('agy', { engine: 'agy' }), null);
    assert.equal(
      sanitizeSessionTitle('acme_tenant', {
        engine: 'claude',
        cwd: '/opt/projects/acme_tenant',
      }),
      null,
    );
  });

  it('normalizes first-line prompt previews and skips internal fleacircus mail wakes', () => {
    assert.equal(sanitizePromptPreview('fleacircus mail'), null);
    assert.equal(sanitizePromptPreview('  FLEACIRCUS MAIL \n'), null);
    assert.equal(
      sanitizePromptPreview('\n  Fix tax-mapping error\nSecond line details\n'),
      'Fix tax-mapping error',
    );
    const longLine = 'a'.repeat(250);
    const trimmed = sanitizePromptPreview(longLine);
    assert.ok(trimmed);
    assert.equal(trimmed.length, 200);
    assert.ok(trimmed.endsWith('…'));
  });

  it('formats session timestamps across Today, Yesterday, earlier this year, and previous years', () => {
    const now = new Date(2026, 11, 16, 12, 35, 0).getTime(); // 2026-12-16 12:35 local
    const today45m = new Date(2026, 11, 16, 11, 50, 0).getTime();
    const today2h = new Date(2026, 11, 16, 10, 35, 0).getTime();
    const yesterday = new Date(2026, 11, 15, 20, 49, 0).getTime();
    const earlierYear = new Date(2026, 11, 14, 17, 24, 0).getTime();
    const prevYear = new Date(2025, 10, 28, 16, 12, 0).getTime();

    assert.equal(formatSessionTime(today45m, now), '45m ago');
    assert.equal(formatSessionTime(today2h, now), '2h ago');
    assert.equal(formatSessionTime(yesterday, now), '20:49');
    assert.equal(formatSessionTime(earlierYear, now), '14.12. 17:24');
    assert.equal(formatSessionTime(prevYear, now), '28.11.2025');

    assert.equal(formatSessionDateGroup(today45m, now), 'Today');
    assert.equal(formatSessionDateGroup(yesterday, now), 'Yesterday');
    assert.ok(formatSessionDateGroup(prevYear, now).includes('2025'));
    assert.equal(formatShortCwd('/opt/projects/acme_tenant'), 'projects/acme_tenant');
    assert.equal(formatShortCwd('/home/dev'), '/home/dev');
  });
});

describe('LRU roster picking and strict pi archive resume', () => {
  it('picks never-used roster names first, then least-recently-used names', () => {
    const lastUsed = new Map<string, number>([
      ['adam', 300],
      ['alex', 100],
      ['amelia', 200],
    ]);
    // Ash (index 3) has never been used -> wins ahead of alex/amelia/adam
    const p1 = pickAvailableCharacter(new Set(), new Set(), undefined, lastUsed);
    assert.equal(p1?.name, 'Ash');

    // When all 18 have timestamps, oldest timestamp wins
    const allUsed = new Map<string, number>();
    for (let i = 0; i < 18; i++) {
      const ch = pickAvailableCharacter(new Set(), new Set(), i);
      if (ch) allUsed.set(ch.name.toLowerCase(), 1000 + i * 10);
    }
    allUsed.set('dan', 500);
    const p2 = pickAvailableCharacter(new Set(), new Set(), undefined, allUsed);
    assert.equal(p2?.name, 'Dan');
  });

  it('cycles free names across repeated spawns in HubDb instead of hammering Adam', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-lru-'));
    const db = new HubDb(join(dir, 'fleacircus.db'));
    try {
      const a1 = db.reserveAgentSpawn({ engine: 'claude', cwd: dir });
      assert.equal(a1.id, 'adam');
      db.markAgentExited(a1.id, 'done');

      const a2 = db.reserveAgentSpawn({ engine: 'claude', cwd: dir });
      assert.equal(a2.id, 'alex');
      db.markAgentExited(a2.id, 'done');

      const a3 = db.reserveAgentSpawn({ engine: 'claude', cwd: dir });
      assert.equal(a3.id, 'amelia');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses pi --session for strict archive resume while keeping --session-id for D9 restore', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-pi-resume-'));
    try {
      const archiveSpec = buildEngineLaunch({
        agentId: 'alex',
        engine: 'pi',
        launchDir: dir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd: dir,
        resumeSessionId: 'pi-sess-123',
        resumeStrict: true,
      });
      assert.ok(archiveSpec.args.includes('--session'));
      assert.equal(archiveSpec.args[archiveSpec.args.indexOf('--session') + 1], 'pi-sess-123');
      assert.ok(!archiveSpec.args.includes('--session-id'));

      const d9Spec = buildEngineLaunch({
        agentId: 'alex',
        engine: 'pi',
        launchDir: dir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd: dir,
        resumeSessionId: 'pi-sess-123',
      });
      assert.ok(d9Spec.args.includes('--session-id'));
      assert.equal(d9Spec.args[d9Spec.args.indexOf('--session-id') + 1], 'pi-sess-123');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('HubDb sessions table migration & backfill', () => {
  it('backfills existing agents with session_id on first migration without losing turn counts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-backfill-'));
    const dbPath = join(dir, 'fleacircus.db');
    try {
      // Seed a legacy 3-table DB (no `sessions` table)
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE agents (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, engine TEXT NOT NULL, model TEXT,
          cwd TEXT NOT NULL, seat INTEGER NOT NULL, skin INTEGER, state TEXT NOT NULL,
          at_prompt INTEGER NOT NULL DEFAULT 0, detached INTEGER NOT NULL DEFAULT 0,
          pid INTEGER, session_id TEXT, extra_args_json TEXT, ptyd_pid INTEGER,
          orientation_pending INTEGER NOT NULL DEFAULT 0, oriented_sessions_json TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          state_changed_at INTEGER NOT NULL, waiting_on_json TEXT
        );
        CREATE TABLE mail (
          id INTEGER PRIMARY KEY AUTOINCREMENT, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
          kind TEXT NOT NULL, card_id TEXT, reply_to INTEGER, in_flight_at INTEGER,
          body TEXT NOT NULL, read_at INTEGER, created_at INTEGER NOT NULL
        );
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
          agent_id TEXT, payload TEXT NOT NULL
        );
        INSERT INTO agents VALUES (
          'amelia', 'Amelia', 'agy', 'neon', '${dir}', 2, 2, 'exited', 0, 0,
          NULL, '99207ec7-a394-4c62-9626-a8fe2f851eeb', '["--effort","high"]', NULL,
          0, NULL, 1000, 5000, 5000, NULL
        );
        INSERT INTO agents VALUES (
          'alex', 'Alex', 'agy', NULL, '${dir}', 1, 1, 'exited', 0, 0,
          NULL, NULL, NULL, NULL, 0, NULL, 1000, 4000, 4000, NULL
        );
        INSERT INTO events (ts, kind, agent_id, payload) VALUES (2000, 'agent.spawn', 'amelia', '{}');
        INSERT INTO events (ts, kind, agent_id, payload) VALUES (3000, 'turn.completed', 'amelia', '{}');
        INSERT INTO events (ts, kind, agent_id, payload) VALUES (4000, 'turn.completed', 'amelia', '{}');
      `);
      raw.close();

      const db = new HubDb(dbPath);
      try {
        const listed = db.listSessions({ includeLive: true });
        assert.equal(listed.total, 1);
        const s = listed.sessions[0];
        assert.ok(s);
        assert.equal(s.agentId, 'amelia');
        assert.equal(s.sessionId, '99207ec7-a394-4c62-9626-a8fe2f851eeb');
        assert.equal(s.turns, 2);
        assert.equal(s.startedAt, 2000);
        assert.equal(s.lastActiveAt, 5000);
        assert.deepEqual(s.extraArgs, ['--effort', 'high']);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('HubServer + CLI end-to-end session history, resume, collision, and stale-mail rules', () => {
  it('records turns, persists titles, filters search, enforces strict collision, drops stale mail on older resume, and supports CLI resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-sessions-e2e-'));
    const workA = join(dir, 'proj-a');
    const workGone = join(dir, 'proj-gone');
    mkdirSync(workA);
    mkdirSync(workGone);

    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const detachDir = join(dir, 'detach');
    const launchDir = join(dir, 'launch');

    const ptyd = new PtydServer({ ptydSock, detachDir });
    await ptyd.start();

    const spawnedCmds: Array<{ agentId: string; engine: string; cwd: string }> = [];
    const hub = new HubServer({
      dbPath,
      hubSock,
      hooksSock,
      ptydSock,
      launchDir,
      titleFlushDebounceMs: 0,
      commandOverride: ({ agentId, engine, cwd }) => {
        spawnedCmds.push({ agentId, engine, cwd });
        return { file: '/bin/cat', args: [] };
      },
    });
    await hub.start();

    const waitPtyGone = async (ptyId: string): Promise<void> => {
      for (let i = 0; i < 40; i++) {
        const list = await rpcCallOnce<Array<{ ptyId: string }>>(ptydSock, 'list');
        if (!list.some((p) => p.ptyId === ptyId)) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`pty did not exit in time: ${ptyId}`);
    };

    try {
      // 1. Spawn zero-turn Claude agent -> gets UUID, exited without turn -> MUST NOT appear in History
      const zeroTurn = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Clara',
        engine: 'claude',
        cwd: workA,
      });
      assert.ok(zeroTurn.sessionId);
      await rpcCallOnce(hubSock, 'agent.kill', { id: 'clara' });
      const afterZero = await rpcCallOnce<SessionListResult>(hubSock, 'session.list', {
        includeLive: true,
      });
      assert.equal(afterZero.total, 0);

      // 2. Spawn Adam (agy) session #1, run a turn + structured title, then exit
      await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Adam',
        engine: 'agy',
        cwd: workA,
        extraArgs: ['--effort', 'high'],
      });
      await sendHook(hooksSock, {
        agentId: 'adam',
        engine: 'agy',
        event: 'tool_start',
        detail: 'pre_invocation',
        sessionId: 'sess-adam-old-1111',
        promptPreview: 'Fix Kommissionsauftrag ValueError on ks',
      });
      await sendHook(hooksSock, {
        agentId: 'adam',
        engine: 'agy',
        event: 'state_update',
        detail: 'working',
        sessionId: 'sess-adam-old-1111',
        title: 'Kommissionsauftrag ValueError on ks',
      });
      await sendHook(hooksSock, {
        agentId: 'adam',
        engine: 'agy',
        event: 'turn_end',
        sessionId: 'sess-adam-old-1111',
        lastText: 'Fixed and committed.',
        stopReason: 'normal',
      });
      await rpcCallOnce(hubSock, 'agent.kill', { id: 'adam' });
      await waitPtyGone('adam');

      // Ensure strictly newer timestamp for Adam's second session
      await new Promise((r) => setTimeout(r, 15));

      // 3. Spawn Adam again (session #2) -> older session #1 is NOT overwritten in `sessions`!
      await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Adam',
        engine: 'agy',
        cwd: workA,
      });
      await sendHook(hooksSock, {
        agentId: 'adam',
        engine: 'agy',
        event: 'tool_start',
        detail: 'pre_invocation',
        sessionId: 'sess-adam-new-2222',
        promptPreview: 'Second task for Adam',
      });
      await sendHook(hooksSock, {
        agentId: 'adam',
        engine: 'agy',
        event: 'turn_end',
        sessionId: 'sess-adam-new-2222',
        lastText: 'Done.',
        stopReason: 'normal',
      });

      // While Adam (#2) is live:
      // - Default list (closed only) returns ONLY Adam #1, marked with nameConflictAgentId = 'adam'
      const closedList = await rpcCallOnce<SessionListResult>(hubSock, 'session.list', {});
      assert.equal(closedList.total, 1);
      assert.equal(closedList.sessions[0]?.sessionId, 'sess-adam-old-1111');
      assert.equal(closedList.sessions[0]?.title, 'Kommissionsauftrag ValueError on ks');
      assert.equal(closedList.sessions[0]?.firstPrompt, 'Fix Kommissionsauftrag ValueError on ks');
      assert.equal(closedList.sessions[0]?.turns, 1);
      assert.equal(closedList.sessions[0]?.nameConflictAgentId, 'adam');
      assert.equal(closedList.sessions[0]?.liveAgentId, null);

      // - Search ("adam") returns BOTH live #2 and closed #1
      const searchBoth = await rpcCallOnce<SessionListResult>(hubSock, 'session.list', {
        query: 'adam',
      });
      assert.equal(searchBoth.total, 2);
      assert.ok(searchBoth.sessions.some((s) => s.liveAgentId === 'adam'));
      assert.ok(searchBoth.sessions.some((s) => s.nameConflictAgentId === 'adam'));

      // - Strict block: resuming #1 while Adam (#2) is live MUST fail
      await assert.rejects(
        () =>
          rpcCallOnce(hubSock, 'session.resume', {
            engine: 'agy',
            sessionId: 'sess-adam-old-1111',
          }),
        /agent already running: adam/,
      );
      // - Resuming already-live #2 MUST also fail
      await assert.rejects(
        () =>
          rpcCallOnce(hubSock, 'session.resume', {
            engine: 'agy',
            sessionId: 'sess-adam-new-2222',
          }),
        /session already running as adam/,
      );

      // 4. Close Adam (#2), send mail addressed to 'adam' (meant for #2), then resume OLDER #1
      await rpcCallOnce(hubSock, 'agent.kill', { id: 'adam' });
      await waitPtyGone('adam');
      await rpcCallOnce(hubSock, 'mail.send', {
        fromId: 'josh',
        toId: 'adam',
        body: 'Message meant for the newer Adam session',
      });
      assert.equal(hub.db.unreadMailCount('adam'), 1);

      const resumedOld = await rpcCallOnce<AgentRecord>(hubSock, 'session.resume', {
        engine: 'agy',
        sessionId: 'sess-adam-old-1111',
      });
      assert.equal(resumedOld.id, 'adam');
      assert.equal(resumedOld.sessionId, 'sess-adam-old-1111');
      assert.deepEqual(resumedOld.extraArgs, ['--effort', 'high']);
      // Stale mail meant for newer session #2 was dropped!
      assert.equal(hub.db.unreadMailCount('adam'), 0);

      // 5. Close Adam (#1), queue mail for latest session, resume via CLI `agent resume` -> mail IS preserved!
      await rpcCallOnce(hubSock, 'agent.kill', { id: 'adam' });
      await waitPtyGone('adam');
      // #1 was just touched to latest on resume, so resuming #1 via prefix is now the latest session for adam
      await rpcCallOnce(hubSock, 'mail.send', {
        fromId: 'josh',
        toId: 'adam',
        body: 'Follow-up for resumed Adam',
      });
      assert.equal(hub.db.unreadMailCount('adam'), 1);

      const cliOut: string[] = [];
      const cliErr: string[] = [];
      const code = await runCli(
        ['agent', 'resume', 'sess-adam-old'],
        { ...process.env, FLEACIRCUS_HUB_SOCK: hubSock },
        { out: (s) => cliOut.push(s), err: (s) => cliErr.push(s) },
      );
      assert.equal(code, 0, cliErr.join('\n'));
      assert.match(cliOut.join('\n'), /resumed adam \(agy\) at seat/);
      assert.equal(hub.db.unreadMailCount('adam'), 1);

      // 6. Forget + Unforget round-trip
      await rpcCallOnce(hubSock, 'agent.kill', { id: 'adam' });
      await waitPtyGone('adam');
      await rpcCallOnce(hubSock, 'session.forget', {
        engine: 'agy',
        sessionId: 'sess-adam-new-2222',
      });
      const afterForget = await rpcCallOnce<SessionListResult>(hubSock, 'session.list', {});
      assert.equal(afterForget.total, 1);
      assert.equal(afterForget.sessions[0]?.sessionId, 'sess-adam-old-1111');

      await rpcCallOnce(hubSock, 'session.unforget', {
        engine: 'agy',
        sessionId: 'sess-adam-new-2222',
      });
      const afterUnforget = await rpcCallOnce<SessionListResult>(hubSock, 'session.list', {});
      assert.equal(afterUnforget.total, 2);

      // 7. Missing folder detection + refusal on resume
      await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Lucy',
        engine: 'claude',
        cwd: workGone,
      });
      await sendHook(hooksSock, {
        agentId: 'lucy',
        engine: 'claude',
        event: 'prompt_submit',
        sessionId: 'sess-lucy-gone',
        promptPreview: 'Worktree check',
      });
      await rpcCallOnce(hubSock, 'agent.kill', { id: 'lucy' });
      await waitPtyGone('lucy');
      rmSync(workGone, { recursive: true, force: true });

      const withGone = await rpcCallOnce<SessionListResult>(hubSock, 'session.list', {
        query: 'lucy',
      });
      assert.equal(withGone.sessions[0]?.missingCwd, true);
      await assert.rejects(
        () =>
          rpcCallOnce(hubSock, 'session.resume', {
            engine: 'claude',
            sessionId: 'sess-lucy-gone',
          }),
        /session folder missing/,
      );
    } finally {
      await hub.stop();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
