import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HubServer } from '../src/hub/server.js';
import { SwarmWatcher } from '../src/hub/swarmWatcher.js';
import { PtydServer } from '../src/ptyd/server.js';
import { NdjsonClient, attachLineReader, writeJsonLine } from '../src/shared/protocol.js';
import type {
  AgentRecord,
  HookPayload,
  HookReply,
  HubSnapshot,
  SwarmWorkerDetail,
  SwarmWorkerRecord,
} from '../src/shared/types.js';

function sendHook(hooksSock: string, payload: HookPayload): Promise<HookReply> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(hooksSock, () => {
      writeJsonLine(sock, payload);
    });
    sock.on('error', reject);
    attachLineReader(sock, (line) => {
      resolve(JSON.parse(line) as HookReply);
      sock.end();
    });
  });
}

function writeSwarm(
  appDataDir: string,
  sessionId: string,
  membersJson: Record<string, unknown>,
  boardLines: string[] = [],
): { swarmDir: string; membersPath: string; boardPath: string } {
  const swarmDir = join(appDataDir, 'brain', sessionId, '.system_generated', 'swarm');
  mkdirSync(swarmDir, { recursive: true });
  const membersPath = join(swarmDir, 'members.json');
  const boardPath = join(swarmDir, 'board.jsonl');
  writeFileSync(membersPath, JSON.stringify(membersJson, null, 2));
  if (boardLines.length > 0) {
    writeFileSync(boardPath, `${boardLines.join('\n')}\n`);
  }
  return { swarmDir, membersPath, boardPath };
}

function writeTranscript(appDataDir: string, conversationId: string, content: string): string {
  const logsDir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const path = join(logsDir, 'transcript.jsonl');
  writeFileSync(path, content);
  return path;
}

describe('SwarmWatcher', () => {
  it('excludes coordinator, maps wake_mode states, drops killed workers, and deduplicates unchanged polls', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-'));
    try {
      const parentSession = '11111111-1111-4111-8111-111111111111';
      const alphaConv = '22222222-2222-4222-8222-222222222222';
      const betaConv = '33333333-3333-4333-8333-333333333333';
      const gammaConv = '44444444-4444-4444-8444-444444444444';

      const { membersPath } = writeSwarm(
        dir,
        parentSession,
        {
          title: 'Core build',
          members: {
            coordinator: {
              conversation_id: parentSession,
              role: 'coordinator',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false,
            },
            alpha: {
              conversation_id: alphaConv,
              role: 'worker',
              desired_state: 'RUNNING',
              desired_model: 'gemini-fallback',
              applied_model: 'gemini-4-neon-high',
              workspace_mode: 'inherit',
              phase: 'RUNNING',
              wake_mode: 'working',
              killed: false,
            },
            beta: {
              conversation_id: betaConv,
              role: 'worker',
              desired_state: 'RUNNING',
              model: 'gemini-4-hydrogen-low',
              workspace_mode: 'worktree',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false,
            },
            gamma: {
              conversation_id: gammaConv,
              role: 'worker',
              desired_state: 'KILLED',
              phase: 'KILLED',
              wake_mode: 'working',
              killed: true,
            },
          },
        },
        [
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: 'start',
            time: '2026-12-19 10:00:00',
          }),
          JSON.stringify({ seq: 4, agent: 'alpha', text: 'progress', time: '2026-12-19 10:01:00' }),
        ],
      );

      const updates: SwarmWorkerRecord[][] = [];
      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [{ id: 'rob', sessionId: parentSession }],
        onChange: (workers) => updates.push(workers),
      });

      const first = watcher.refreshNow();
      assert.equal(first.length, 2);
      assert.equal(updates.length, 1);

      const alpha = first.find((w) => w.name === 'alpha');
      const beta = first.find((w) => w.name === 'beta');
      assert.ok(alpha && beta);
      assert.equal(alpha.id, 'swarm:rob:alpha');
      assert.equal(alpha.kind, 'swarm');
      assert.equal(alpha.engine, 'agy');
      assert.equal(alpha.state, 'working');
      assert.equal(alpha.model, 'gemini-4-neon-high');
      assert.equal(alpha.workspaceMode, 'inherit');
      assert.equal(alpha.boardSeq, 4);
      assert.equal(alpha.hasBoard, true);

      assert.equal(beta.id, 'swarm:rob:beta');
      assert.equal(beta.state, 'waiting');
      assert.equal(beta.model, 'gemini-4-hydrogen-low');
      assert.equal(beta.workspaceMode, 'worktree');
      assert.equal(beta.droneIndex, 1);

      // Unchanged poll must not trigger onChange again
      watcher.refreshNow();
      assert.equal(updates.length, 1);

      // Killing alpha drops it immediately and invokes onChange
      writeFileSync(
        membersPath,
        JSON.stringify({
          title: 'Core build',
          members: {
            alpha: {
              conversation_id: alphaConv,
              role: 'worker',
              phase: 'KILLED',
              desired_state: 'RUNNING',
              wake_mode: 'working',
              killed: false,
            },
            beta: {
              conversation_id: betaConv,
              role: 'worker',
              desired_state: 'RUNNING',
              model: 'gemini-4-hydrogen-low',
              phase: 'RUNNING',
              wake_mode: 'all',
              killed: false,
            },
          },
        }),
      );
      const future = new Date(Date.now() + 2000);
      utimesSync(membersPath, future, future);

      const after = watcher.refreshNow();
      assert.equal(after.length, 1);
      assert.equal(after[0]?.name, 'beta');
      assert.equal(after[0]?.state, 'waiting');
      assert.equal(after[0]?.droneIndex, 1);
      assert.equal(updates.length, 2);

      // Marking killed: true drops beta too
      writeFileSync(
        membersPath,
        JSON.stringify({
          title: 'Core build',
          members: {
            beta: {
              conversation_id: betaConv,
              role: 'worker',
              phase: 'RUNNING',
              wake_mode: 'working',
              killed: true,
            },
          },
        }),
      );
      const future2 = new Date(Date.now() + 4000);
      utimesSync(membersPath, future2, future2);

      const empty = watcher.refreshNow();
      assert.equal(empty.length, 0);
      assert.equal(updates.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extracts concise activity labels, handles USER_INPUT boundary, torn JSONL lines, and missing files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-act-'));
    try {
      const parentSession = 'aaaa1111-1111-4111-8111-111111111111';
      const wSummary = 'bbbb2222-2222-4222-8222-222222222222';
      const wWait = 'cccc3333-3333-4333-8333-333333333333';
      const wRead = 'dddd4444-4444-4444-8444-444444444444';
      const wThink = 'eeee5555-5555-4555-8555-555555555555';
      const wMissing = 'ffff6666-6666-4666-8666-666666666666';
      const wBoundary = '12121212-1111-4111-8111-111111111111';

      writeSwarm(dir, parentSession, {
        title: 'Activity checks',
        members: {
          a_summary: {
            conversation_id: wSummary,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
          },
          b_wait: {
            conversation_id: wWait,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
          },
          c_read: {
            conversation_id: wRead,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
          },
          d_think: {
            conversation_id: wThink,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
          },
          e_missing: {
            conversation_id: wMissing,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
          },
          f_boundary: {
            conversation_id: wBoundary,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
          },
        },
      });

      writeTranscript(
        dir,
        wSummary,
        [
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'run_command', args: { toolSummary: '"Run unit tests now"' } }],
          }),
          '{"step_index":2,"type":"PLANNER_RESPONSE","broken_trailing',
        ].join('\n'),
      );
      writeTranscript(
        dir,
        wWait,
        `${[
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            tool_calls: [
              { name: 'post_message', args: { text: '"done"' } },
              { name: 'swarm_wait', args: { since: '1' } },
            ],
          }),
        ].join('\n')}\n`,
      );
      writeTranscript(
        dir,
        wRead,
        `${JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'read_file', args: { Path: '"/opt/fleacircus/src/hub/server.ts"' } },
          ],
        })}\n`,
      );
      writeTranscript(
        dir,
        wThink,
        `${JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          thinking: 'Start **First step** then **Inspecting parser edge cases**.',
        })}\n`,
      );
      writeTranscript(
        dir,
        wBoundary,
        [
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'read_board', args: {} }],
          }),
          JSON.stringify({
            step_index: 2,
            type: 'USER_INPUT',
            content: 'New instructions',
          }),
        ].join('\n'),
      );

      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [{ id: 'rob', sessionId: parentSession }],
        onChange: () => {},
      });

      const byName = new Map(watcher.refreshNow().map((w) => [w.name, w]));
      assert.equal(byName.get('a_summary')?.activity, 'Run unit tests now');
      assert.equal(byName.get('b_wait')?.activity, 'Waiting for posts');
      assert.equal(byName.get('c_read')?.activity, 'Read server.ts');
      assert.equal(byName.get('d_think')?.activity, 'Inspecting parser edge cases');
      assert.equal(byName.get('e_missing')?.activity, null);
      assert.equal(byName.get('f_boundary')?.activity, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores unrelated brain directories and rejects path-traversal sessionIds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-sec-'));
    try {
      const unrelatedSession = '99999999-9999-4999-8999-999999999999';
      writeSwarm(dir, unrelatedSession, {
        title: 'Must not be seen',
        members: {
          hidden: {
            conversation_id: '88888888-8888-4888-8888-888888888888',
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
          },
        },
      });

      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [
          { id: 'bad1', sessionId: '../escape' },
          { id: 'bad2', sessionId: '../../etc/passwd' },
          { id: 'bad3', sessionId: 'short' },
          { id: 'bad4', sessionId: 'with/slash-123456' },
          { id: 'bad5', sessionId: null },
        ],
        onChange: () => {
          throw new Error('onChange should not fire for invalid or unrelated dirs');
        },
      });

      const workers = watcher.refreshNow();
      assert.deepEqual(workers, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('assigns distinct droneIndex values 0..3 and wraps cleanly across > 4 workers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-drone-'));
    try {
      const parentSession = '77777777-7777-4777-8777-777777777777';
      writeSwarm(dir, parentSession, {
        title: 'Five drones',
        members: {
          e: {
            conversation_id: 'eeee0000-0000-4000-8000-000000000005',
            role: 'worker',
            phase: 'RUNNING',
          },
          b: {
            conversation_id: 'bbbb0000-0000-4000-8000-000000000002',
            role: 'worker',
            phase: 'RUNNING',
          },
          a: {
            conversation_id: 'aaaa0000-0000-4000-8000-000000000001',
            role: 'worker',
            phase: 'RUNNING',
          },
          d: {
            conversation_id: 'dddd0000-0000-4000-8000-000000000004',
            role: 'worker',
            phase: 'RUNNING',
          },
          c: {
            conversation_id: 'cccc0000-0000-4000-8000-000000000003',
            role: 'worker',
            phase: 'RUNNING',
          },
        },
      });

      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [{ id: 'rob', sessionId: parentSession }],
        onChange: () => {},
      });

      const workers = watcher.refreshNow();
      assert.deepEqual(
        workers.map((w) => [w.name, w.droneIndex]),
        [
          ['a', 0],
          ['b', 1],
          ['c', 2],
          ['d', 3],
          ['e', 0],
        ],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns swarmTitle, parsed steps (capped at 120 with truncatedTranscript), and board from getWorkerDetail', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-detail-'));
    try {
      const parentSession = '55555555-5555-4555-8555-555555555555';
      const workerConv = '66666666-6666-4666-8666-666666666666';

      writeSwarm(
        dir,
        parentSession,
        {
          title: 'Detail inspection',
          members: {
            scout: {
              conversation_id: workerConv,
              role: 'worker',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              model: 'gemini-4-hydrogen-low',
            },
          },
        },
        [
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: '@scout check files',
            time: '2026-12-19 12:00:00',
            kind: 'brief',
            channel: 'main',
          }),
          JSON.stringify({
            seq: 2,
            agent: 'scout',
            text: '@coordinator done',
            time: '2026-12-19 12:00:10',
          }),
        ],
      );

      const lines: string[] = [];
      for (let i = 0; i < 125; i++) {
        lines.push(
          JSON.stringify({
            step_index: i,
            type: i === 0 ? 'SYSTEM_MESSAGE' : i === 124 ? 'PLANNER_RESPONSE' : 'GENERIC',
            status: 'DONE',
            created_at: `2026-12-19T12:00:${String(i % 60).padStart(2, '0')}Z`,
            content: i === 124 ? 'Finished check' : `step ${i}`,
          }),
        );
      }
      writeTranscript(dir, workerConv, `${lines.join('\n')}\n`);

      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [{ id: 'rob', sessionId: parentSession }],
        onChange: () => {},
      });
      watcher.refreshNow();

      const detail = watcher.getWorkerDetail('swarm:rob:scout');
      assert.ok(detail);
      assert.equal(detail.swarmTitle, 'Detail inspection');
      assert.equal(detail.truncatedTranscript, true);
      assert.equal(detail.steps.length, 120);
      assert.equal(detail.steps[0]?.stepIndex, 5);
      assert.equal(detail.steps[119]?.stepIndex, 124);
      assert.equal(detail.steps[119]?.kind, 'reply');
      assert.equal(detail.steps[119]?.text, 'Finished check');
      assert.equal(detail.board.length, 2);
      assert.equal(detail.board[0]?.kind, 'brief');
      assert.equal(detail.board[0]?.channel, 'main');
      assert.equal(detail.board[1]?.seq, 2);
      assert.equal(watcher.getWorkerDetail('swarm:rob:missing'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wires SwarmWatcher into HubServer snapshot and swarm.detail RPC', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-hub-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const detachDir = join(dir, 'detach');
    const launchDir = join(dir, 'launch');
    const appDataDir = join(dir, 'agy');
    const parentSession = 'abababab-1111-4111-8111-111111111111';
    const workerConv = 'cdcdcdcd-2222-4222-8222-222222222222';

    const ptyd = new PtydServer({ ptydSock, detachDir });
    const hub = new HubServer({
      dbPath,
      hubSock,
      hooksSock,
      ptydSock,
      launchDir,
      agyAppDataDir: appDataDir,
      swarmPollIntervalMs: 0,
      commandOverride: () => ({ file: '/bin/sh', args: ['-i'] }),
    });

    try {
      await ptyd.start();
      await hub.start();

      writeSwarm(
        appDataDir,
        parentSession,
        {
          title: 'Hub test swarm',
          members: {
            worker1: {
              conversation_id: workerConv,
              role: 'worker',
              phase: 'RUNNING',
              wake_mode: 'working',
              applied_model: 'gemini-4-hydrogen-low',
            },
          },
        },
        [JSON.stringify({ seq: 1, agent: 'coordinator', text: 'go', time: '2026-12-19 13:00:00' })],
      );
      writeTranscript(
        appDataDir,
        workerConv,
        `${JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'read_board', args: {} }],
        })}\n`,
      );

      const client = new NdjsonClient(hubSock);
      await client.connect();
      try {
        await client.call('agent.spawn', {
          name: 'rob',
          engine: 'agy',
          cwd: dir,
        });
        const hookReply = await sendHook(hooksSock, {
          agentId: 'rob',
          engine: 'agy',
          event: 'session_start',
          sessionId: parentSession,
        });
        assert.equal(hookReply.ok, true);

        const snap = await client.call<HubSnapshot>('snapshot');
        assert.ok(Array.isArray(snap.swarmWorkers));
        assert.equal(snap.swarmWorkers.length, 1);
        assert.equal(snap.swarmWorkers[0]?.id, 'swarm:rob:worker1');
        assert.equal(snap.swarmWorkers[0]?.activity, 'Reading board');

        const detail = await client.call<SwarmWorkerDetail | null>('swarm.detail', {
          workerId: 'swarm:rob:worker1',
        });
        assert.ok(detail);
        assert.equal(detail.swarmTitle, 'Hub test swarm');
        assert.equal(detail.board.length, 1);
      } finally {
        client.close();
      }
    } finally {
      await hub.stop();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('derives backgroundActive from working swarm workers across hub restarts, dismissWaiting, and worker settle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-bg-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const detachDir = join(dir, 'detach');
    const launchDir = join(dir, 'launch');
    const appDataDir = join(dir, 'agy');
    const parentSession = 'dededede-1111-4111-8111-111111111111';
    const workerConv = 'fefefefe-2222-4222-8222-222222222222';

    const ptyd = new PtydServer({ ptydSock, detachDir });
    const createHub = () =>
      new HubServer({
        dbPath,
        hubSock,
        hooksSock,
        ptydSock,
        launchDir,
        agyAppDataDir: appDataDir,
        swarmPollIntervalMs: 40,
        commandOverride: () => ({ file: '/bin/sh', args: ['-i'] }),
      });

    let hub = createHub();
    try {
      await ptyd.start();
      await hub.start();

      const { membersPath } = writeSwarm(appDataDir, parentSession, {
        title: 'Bg test swarm',
        members: {
          worker1: {
            conversation_id: workerConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
            killed: false,
          },
        },
      });
      // Advance mtime helper so SwarmWatcher cache never skips a rapid same-tick rewrite.
      const touchMembers = (wakeMode: string, bumpSec: number) => {
        writeFileSync(
          membersPath,
          JSON.stringify(
            {
              title: 'Bg test swarm',
              members: {
                worker1: {
                  conversation_id: workerConv,
                  role: 'worker',
                  phase: 'RUNNING',
                  wake_mode: wakeMode,
                  killed: false,
                },
              },
            },
            null,
            2,
          ),
        );
        const ts = Date.now() / 1000 + bumpSec;
        utimesSync(membersPath, ts, ts);
      };

      const client1 = new NdjsonClient(hubSock);
      await client1.connect();
      try {
        await client1.call('agent.spawn', { name: 'pier', engine: 'agy', cwd: dir });
        await sendHook(hooksSock, {
          agentId: 'pier',
          engine: 'agy',
          event: 'session_start',
          sessionId: parentSession,
        });

        // 1. Parent is `working` with working swarm worker -> backgroundActive stays false.
        await sendHook(hooksSock, {
          agentId: 'pier',
          engine: 'agy',
          event: 'tool_start',
          detail: 'pre_invocation',
          sessionId: parentSession,
        });
        const workingSnap = await client1.call<HubSnapshot>('snapshot');
        const workingPier = workingSnap.agents.find((a) => a.id === 'pier');
        assert.equal(workingPier?.state, 'working');
        assert.equal(workingPier?.backgroundActive, false);

        // 2. Parent settles to `waiting` (atPrompt=true) with a working swarm worker ->
        //    dismissWaiting flips straight to `idle` with backgroundActive=true.
        await sendHook(hooksSock, {
          agentId: 'pier',
          engine: 'agy',
          event: 'turn_end',
          lastText: 'Should I proceed?',
          stopReason: 'normal',
          backgroundActive: false,
          sessionId: parentSession,
        });
        const dismissed = await client1.call<AgentRecord>('agent.dismissWaiting', { id: 'pier' });
        assert.equal(dismissed.state, 'idle');
        assert.equal(dismissed.backgroundActive, true);
      } finally {
        client1.close();
      }

      // 3. Restart HubServer over the same SQLite DB + appDataDir (no fresh turn_end hook):
      //    idle parent still reports backgroundActive=true straight from SwarmWatcher.
      await hub.stop();
      hub = createHub();
      await hub.start();

      const client2 = new NdjsonClient(hubSock);
      await client2.connect();
      try {
        const agentUpdates: AgentRecord[] = [];
        client2.onEvent((ev) => {
          if (ev.event === 'agent.updated' && ev.data) {
            agentUpdates.push(ev.data as AgentRecord);
          }
        });
        await client2.call('subscribe');

        const restartSnap = await client2.call<HubSnapshot>('snapshot');
        const restartPier = restartSnap.agents.find((a) => a.id === 'pier');
        assert.equal(restartPier?.state, 'idle');
        assert.equal(restartPier?.backgroundActive, true);

        // 4. Worker transitions from `working` to `waiting` (`mentions`) ->
        //    agent.updated broadcasts backgroundActive=false and snapshot reflects false.
        touchMembers('mentions', 5);
        const deadline = Date.now() + 2000;
        while (
          !agentUpdates.some((a) => a.id === 'pier' && a.backgroundActive === false) &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(
          agentUpdates.some((a) => a.id === 'pier' && a.backgroundActive === false),
          'expected agent.updated broadcast with backgroundActive=false when swarm worker settled',
        );
        const settledSnap = await client2.call<HubSnapshot>('snapshot');
        assert.equal(settledSnap.agents.find((a) => a.id === 'pier')?.backgroundActive, false);
      } finally {
        client2.close();
      }
    } finally {
      await hub.stop();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps parked worker working while a background run_command task is open and settles on completion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-bg-'));
    try {
      const parentSession = 'aaaaaaaa-1111-4111-8111-111111111111';
      const workerConv = 'bbbbbbbb-2222-4222-8222-222222222222';
      const taskId = `${workerConv}/task-11`;
      const noSummaryConv = 'cccccccc-3333-4333-8333-333333333333';
      const noSummaryTaskId = `${noSummaryConv}/task-2`;

      writeSwarm(dir, parentSession, {
        title: 'Stage tenants',
        members: {
          'inv-standalone': {
            conversation_id: workerConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          'desc-fallback': {
            conversation_id: noSummaryConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'all',
            killed: false,
          },
        },
      });

      const baseLines = [
        JSON.stringify({
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            {
              name: 'run_command',
              args: {
                CommandLine: '"cd /opt/django/projects/merlin_staging && python manage.py import"',
                toolSummary: '"Import hoelzel into merlin_staging, set dev domain, clean unit"',
              },
            },
            {
              name: 'run_command',
              args: {
                CommandLine: '"cat manifest.txt"',
                toolSummary: '"Read manifest"',
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 11,
          type: 'GENERIC',
          content: `Created At: 2026-12-20T10:32:32+01:00\nTool is running as a background task with task id: ${taskId}\nTask Description: cd /opt/django/projects/merlin_staging/qbase && ../qenv/bin/python manage.py import_tenant`,
        }),
        JSON.stringify({
          step_index: 12,
          type: 'GENERIC',
          content:
            'Created At: 2026-12-20T10:32:32+01:00\nCompleted At: 2026-12-20T10:32:33+01:00\nCommand exited with code 0.\n\nCommand output:\nformat=2',
        }),
        JSON.stringify({
          step_index: 13,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm_wait', args: { since: '115' } }],
        }),
        JSON.stringify({
          step_index: 14,
          type: 'GENERIC',
          content: 'Waiting for a message that calls on you by name, or on @all posted after #115.',
        }),
      ];
      const transcriptPath = writeTranscript(dir, workerConv, `${baseLines.join('\n')}\n`);

      const noSummaryLines = [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            {
              name: 'run_command',
              args: { CommandLine: '"sleep 120"' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          content: `Created At: 2026-12-20T10:32:32+01:00\nTool is running as a background task with task id: ${noSummaryTaskId}\nTask Description: sleep 120 && echo done running a very long stage migration script`,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm_wait', args: { since: '1' } }],
        }),
      ];
      writeTranscript(dir, noSummaryConv, `${noSummaryLines.join('\n')}\n`);

      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [{ id: 'pier', sessionId: parentSession }],
        onChange: () => {},
      });

      const first = watcher.refreshNow();
      const inv = first.find((w) => w.name === 'inv-standalone');
      const fallback = first.find((w) => w.name === 'desc-fallback');
      assert.ok(inv && fallback);
      assert.equal(inv.state, 'working');
      assert.equal(inv.activity, 'Import hoelzel into merlin_staging, set dev dom…');
      assert.equal(fallback.state, 'working');
      assert.equal(fallback.activity, 'sleep 120 && echo done running a very long stag…');

      // Task finishes -> worker settles back to waiting with 'Waiting for posts'
      const doneLine = JSON.stringify({
        step_index: 15,
        type: 'SYSTEM_MESSAGE',
        content: `[Message] timestamp=2026-12-20T09:45:00Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:\nCommand exited with code 0.`,
      });
      writeFileSync(transcriptPath, `${[...baseLines, doneLine].join('\n')}\n`);
      const future = new Date(Date.now() + 2000);
      utimesSync(transcriptPath, future, future);

      const after = watcher.refreshNow();
      const invAfter = after.find((w) => w.name === 'inv-standalone');
      assert.ok(invAfter);
      assert.equal(invAfter.state, 'waiting');
      assert.equal(invAfter.activity, 'Waiting for posts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles background task cancel, status recovery, clear-all, still-running, and concurrent tasks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-bg-var-'));
    try {
      const parentSession = '12121212-1111-4111-8111-111111111111';
      const cancelConv = '13131313-2222-4222-8222-222222222222';
      const sysCancelConv = '14141414-3333-4333-8333-333333333333';
      const statusConv = '15151515-4444-4444-8444-444444444444';
      const stillConv = '16161616-5555-4555-8555-555555555555';
      const multiConv = '17171717-6666-4666-8666-666666666666';

      writeSwarm(dir, parentSession, {
        title: 'Variants',
        members: {
          'a-cancel': {
            conversation_id: cancelConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          'b-syscancel': {
            conversation_id: sysCancelConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          'c-status': {
            conversation_id: statusConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          'd-still': {
            conversation_id: stillConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          'e-multi': {
            conversation_id: multiConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
        },
      });

      const waitLines = [
        JSON.stringify({
          step_index: 90,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm_wait', args: { since: '1' } }],
        }),
      ];

      // a-cancel: cancelled via manage_task
      writeTranscript(
        dir,
        cancelConv,
        [
          JSON.stringify({
            step_index: 1,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${cancelConv}/task-1\nTask Description: build A`,
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            content: `Created At: t\nCompleted At: t\nTask "${cancelConv}/task-1" cancelled.`,
          }),
          ...waitLines,
        ].join('\n'),
      );

      // b-syscancel: canceled via SYSTEM_MESSAGE
      writeTranscript(
        dir,
        sysCancelConv,
        [
          JSON.stringify({
            step_index: 1,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${sysCancelConv}/task-1\nTask Description: build B`,
          }),
          JSON.stringify({
            step_index: 2,
            type: 'SYSTEM_MESSAGE',
            content: `[Message] timestamp=t sender=${sysCancelConv}/task-1 priority=MESSAGE_PRIORITY_LOW content=Task id "${sysCancelConv}/task-1" was canceled with result:\nTool execution was canceled`,
          }),
          ...waitLines,
        ].join('\n'),
      );

      // c-status: recovered from Status: RUNNING when start scrolled out of tail, then closed by DONE / No background tasks
      const statusPath = writeTranscript(
        dir,
        statusConv,
        [
          JSON.stringify({
            step_index: 50,
            type: 'GENERIC',
            content: `Created At: t\nCompleted At: t\nTask: ${statusConv}/task-9\nStatus: RUNNING\nLog: file:///tmp/task-9.log`,
          }),
          ...waitLines,
        ].join('\n'),
      );

      // d-still: recovered from still-running notification when start scrolled out, and preserves existing label when already open
      const stillPath = writeTranscript(
        dir,
        stillConv,
        [
          JSON.stringify({
            step_index: 60,
            type: 'SYSTEM_MESSAGE',
            content: `[Message] timestamp=t sender=${stillConv}/task-7 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 600s: ./build.sh flock_staging`,
          }),
          ...waitLines,
        ].join('\n'),
      );

      // e-multi: two concurrent tasks; finishing task-1 leaves task-2 active
      const multiPath = writeTranscript(
        dir,
        multiConv,
        [
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            tool_calls: [
              { name: 'run_command', args: { toolSummary: '"First task"' } },
              { name: 'run_command', args: { toolSummary: '"Second task"' } },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${multiConv}/task-1\nTask Description: cmd1`,
          }),
          JSON.stringify({
            step_index: 3,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${multiConv}/task-2\nTask Description: cmd2`,
          }),
          JSON.stringify({
            step_index: 4,
            type: 'SYSTEM_MESSAGE',
            content: `[Message] timestamp=t sender=${multiConv}/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task id "${multiConv}/task-1" finished with result:\nok`,
          }),
          ...waitLines,
        ].join('\n'),
      );

      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [{ id: 'pier', sessionId: parentSession }],
        onChange: () => {},
      });

      const snap1 = watcher.refreshNow();
      assert.equal(snap1.find((w) => w.name === 'a-cancel')?.state, 'waiting');
      assert.equal(snap1.find((w) => w.name === 'b-syscancel')?.state, 'waiting');
      assert.equal(snap1.find((w) => w.name === 'c-status')?.state, 'working');
      assert.equal(snap1.find((w) => w.name === 'c-status')?.activity, 'Running background task');
      assert.equal(snap1.find((w) => w.name === 'd-still')?.state, 'working');
      assert.equal(snap1.find((w) => w.name === 'd-still')?.activity, './build.sh flock_staging');
      assert.equal(snap1.find((w) => w.name === 'e-multi')?.state, 'working');
      assert.equal(snap1.find((w) => w.name === 'e-multi')?.activity, 'Second task');

      // Now close c-status with Status: DONE, preserve existing label on d-still, and clear e-multi with No background tasks
      const t2 = new Date(Date.now() + 2000);
      writeFileSync(
        statusPath,
        [
          JSON.stringify({
            step_index: 50,
            type: 'GENERIC',
            content: `Created At: t\nCompleted At: t\nTask: ${statusConv}/task-9\nStatus: RUNNING\nLog: file:///tmp/task-9.log`,
          }),
          JSON.stringify({
            step_index: 51,
            type: 'GENERIC',
            content: `Created At: t\nCompleted At: t\nTask: ${statusConv}/task-9\nStatus: DONE\nLog: file:///tmp/task-9.log`,
          }),
          ...waitLines,
        ].join('\n'),
      );
      utimesSync(statusPath, t2, t2);

      writeFileSync(
        stillPath,
        [
          JSON.stringify({
            step_index: 58,
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'run_command', args: { toolSummary: '"Build staging image"' } }],
          }),
          JSON.stringify({
            step_index: 59,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${stillConv}/task-7\nTask Description: ./build.sh flock_staging`,
          }),
          JSON.stringify({
            step_index: 60,
            type: 'SYSTEM_MESSAGE',
            content: `[Message] timestamp=t sender=${stillConv}/task-7 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 600s: ./build.sh flock_staging`,
          }),
          ...waitLines,
        ].join('\n'),
      );
      utimesSync(stillPath, t2, t2);

      writeFileSync(
        multiPath,
        [
          JSON.stringify({
            step_index: 1,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${multiConv}/task-1\nTask Description: cmd1`,
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            content: 'Created At: t\nCompleted At: t\nNo background tasks are currently running.',
          }),
          ...waitLines,
        ].join('\n'),
      );
      utimesSync(multiPath, t2, t2);

      const snap2 = watcher.refreshNow();
      assert.equal(snap2.find((w) => w.name === 'c-status')?.state, 'waiting');
      assert.equal(snap2.find((w) => w.name === 'd-still')?.state, 'working');
      assert.equal(snap2.find((w) => w.name === 'd-still')?.activity, 'Build staging image');
      assert.equal(snap2.find((w) => w.name === 'e-multi')?.state, 'waiting');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores cron/timer schedules, daemons, STOPPED phase, and echoed transcript lines, while preferring active tool labels', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-swarm-bg-guard-'));
    try {
      const parentSession = '21212121-1111-4111-8111-111111111111';
      const monitorConv = '22222222-2222-4222-8222-222222222222';
      const daemonConv = '23232323-3333-4333-8333-333333333333';
      const stoppedConv = '24242424-4444-4444-8444-444444444444';
      const echoConv = '25252525-5555-4555-8555-555555555555';
      const activeConv = '26262626-6666-4666-8666-666666666666';

      writeSwarm(dir, parentSession, {
        title: 'Guards',
        members: {
          monitor: {
            conversation_id: monitorConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          daemon: {
            conversation_id: daemonConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          stopped: {
            conversation_id: stoppedConv,
            role: 'worker',
            phase: 'STOPPED',
            wake_mode: 'mentions',
            killed: false,
          },
          echo: {
            conversation_id: echoConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          active: {
            conversation_id: activeConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
            killed: false,
          },
        },
      });

      const waitLines = [
        JSON.stringify({
          step_index: 50,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm_wait', args: { since: '1' } }],
        }),
      ];

      // monitor: schedule cron task + later Status: RUNNING must stay waiting
      writeTranscript(
        dir,
        monitorConv,
        [
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'schedule', args: { CronExpression: '"*/3 * * * *"' } }],
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${monitorConv}/task-2\nTask Description: Cron: */3 * * * *, Prompt: [monitor] tick`,
          }),
          JSON.stringify({
            step_index: 3,
            type: 'GENERIC',
            content: `Created At: t\nCompleted At: t\nTask: ${monitorConv}/task-2\nStatus: RUNNING`,
          }),
          ...waitLines,
        ].join('\n'),
      );

      // daemon: IsDaemon: "true" must stay waiting even after still-running message
      writeTranscript(
        dir,
        daemonConv,
        [
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            tool_calls: [
              { name: 'run_command', args: { IsDaemon: '"true"', toolSummary: '"Dev server"' } },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${daemonConv}/task-2\nTask Description: npm run dev`,
          }),
          JSON.stringify({
            step_index: 3,
            type: 'SYSTEM_MESSAGE',
            content: `[Message] timestamp=t sender=${daemonConv}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 120s: npm run dev`,
          }),
          ...waitLines,
        ].join('\n'),
      );

      // stopped: unclosed background task with phase=STOPPED must stay waiting
      writeTranscript(
        dir,
        stoppedConv,
        [
          JSON.stringify({
            step_index: 1,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${stoppedConv}/task-1\nTask Description: long task`,
          }),
          ...waitLines,
        ].join('\n'),
      );

      // echo: line inside Command output must NOT false-positive
      writeTranscript(
        dir,
        echoConv,
        [
          JSON.stringify({
            step_index: 1,
            type: 'GENERIC',
            content:
              'Created At: t\nCompleted At: t\nCommand exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake/task-1',
          }),
          ...waitLines,
        ].join('\n'),
      );

      // active: wake_mode=working with a newer read_file call keeps 'Read foo.py'
      writeTranscript(
        dir,
        activeConv,
        [
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'run_command', args: { toolSummary: '"Background import"' } }],
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            content: `Created At: t\nTool is running as a background task with task id: ${activeConv}/task-2\nTask Description: import`,
          }),
          JSON.stringify({
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'read_file', args: { Path: '"/tmp/foo.py"' } }],
          }),
        ].join('\n'),
      );

      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [{ id: 'pier', sessionId: parentSession }],
        onChange: () => {},
      });

      const workers = watcher.refreshNow();
      assert.equal(workers.find((w) => w.name === 'monitor')?.state, 'waiting');
      assert.equal(workers.find((w) => w.name === 'daemon')?.state, 'waiting');
      assert.equal(workers.find((w) => w.name === 'stopped')?.state, 'waiting');
      assert.equal(workers.find((w) => w.name === 'echo')?.state, 'waiting');
      const active = workers.find((w) => w.name === 'active');
      assert.equal(active?.state, 'working');
      assert.equal(active?.activity, 'Read foo.py');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
