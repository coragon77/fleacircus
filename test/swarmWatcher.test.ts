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
});
