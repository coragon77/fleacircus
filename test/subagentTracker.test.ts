import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { HubDb } from '../src/hub/db.js';
import { HookServer } from '../src/hub/hooks.js';
import { HubServer } from '../src/hub/server.js';
import {
  type SubagentEngineAdapter,
  SubagentTracker,
  createAgySubagentAdapter,
  parseAgySubagentCorrelations,
} from '../src/hub/subagentTracker.js';
import { SwarmWatcher } from '../src/hub/swarmWatcher.js';
import { PtydServer } from '../src/ptyd/server.js';
import { NdjsonClient } from '../src/shared/protocol.js';
import type {
  AgentRecord,
  HubSnapshot,
  SwarmWorkerDetail,
  SwarmWorkerRecord,
} from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const RESOURCES_DIR = resolve(process.cwd(), 'resources');

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  const now = Date.now();
  return {
    id: 'roki',
    name: 'Roki',
    engine: 'agy',
    model: 'gemini-4-neon-high',
    cwd: '/tmp',
    seat: 0,
    skin: 0,
    state: 'working',
    atPrompt: false,
    detached: false,
    pid: 1234,
    sessionId: '11111111-1111-4111-8111-111111111111',
    createdAt: now,
    updatedAt: now,
    stateChangedAt: now,
    waitingOn: [],
    ...overrides,
  };
}

function writeTranscript(appDataDir: string, conversationId: string, content: string): string {
  const logsDir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript.jsonl');
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function writeSwarmMembers(
  appDataDir: string,
  parentSessionId: string,
  membersJson: Record<string, unknown>,
): string {
  const swarmDir = join(appDataDir, 'brain', parentSessionId, '.system_generated', 'swarm');
  mkdirSync(swarmDir, { recursive: true });
  const filePath = join(swarmDir, 'members.json');
  writeFileSync(filePath, JSON.stringify(membersJson, null, 2), 'utf8');
  return filePath;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runAgyHook(
  rawEvent: string,
  stdinJson: Record<string, unknown>,
  hooksSock: string,
  agentId: string,
  extraEnv: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  const scriptPath = join(RESOURCES_DIR, 'agy-hook.mjs');
  const child = execFileAsync(process.execPath, [scriptPath, rawEvent], {
    env: {
      ...process.env,
      FLEACIRCUS_SOCK: hooksSock,
      FLEACIRCUS_AGENT_ID: agentId,
      ...extraEnv,
    },
    timeout: 4000,
  });
  child.child.stdin?.end(`${JSON.stringify(stdinJson)}\n`);
  const res = await child;
  return { stdout: res.stdout, stderr: res.stderr, code: 0 };
}

describe('parseAgySubagentCorrelations', () => {
  it('correlates interleaved invoke_subagent calls to GENERIC responses by step_index and decodes JSON-quoted args', () => {
    const childA = '22222222-2222-4222-8222-222222222222';
    const childB = '33333333-3333-4333-8333-333333333333';
    const lines = [
      JSON.stringify({
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: { Path: '"/tmp/a.ts"' } },
          {
            name: 'default_api:invoke_subagent',
            args: {
              Role: '"Standards Code Reviewer"',
              TypeName: '"code-reviewer"',
              Model: '"inherit"',
              Workspace: '"inherit"',
              Prompt: '"Review the diff"',
            },
          },
          {
            name: 'invoke_subagent',
            args: {
              Role: '"Reporting & Analytics Docs Researcher with a Very Long Role Title"',
              TypeName: '"research"',
              Model: '"gemini-4-hydrogen-low"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 11,
        type: 'GENERIC',
        content: 'Made 1 replacement in /tmp/a.ts',
      }),
      JSON.stringify({
        step_index: 12,
        type: 'GENERIC',
        content: `Created At: 2026-12-19T12:00:00Z\nCreated the following subagent:\n{\n  "conversationId": "${childA}",\n  "logAbsoluteUri": "file:///tmp/${childA}.jsonl"\n}`,
      }),
      JSON.stringify({
        step_index: 13,
        type: 'GENERIC',
        content: `Created the following subagent:\n{\n  "conversationId": "${childB}"\n}`,
      }),
      '{not-valid-json',
    ].join('\n');

    const map = parseAgySubagentCorrelations(lines);
    assert.equal(map.size, 2);
    assert.deepEqual(map.get(childA), {
      name: 'Standards Code Reviewer',
      role: 'code-reviewer',
      model: null, // "inherit" is ignored so child's real model can fill in
      workspaceMode: 'inherit',
    });
    const b = map.get(childB);
    assert.ok(b);
    assert.equal(b.role, 'research');
    assert.equal(b.model, 'gemini-4-hydrogen-low');
    assert.ok((b.name ?? '').length <= 40);
    assert.ok((b.name ?? '').endsWith('…'));
  });

  it('does not mis-assign a sibling GENERIC response when an earlier step_index line is corrupt or missing', () => {
    const siblingChild = '44444444-4444-4444-8444-444444444444';
    const lines = [
      JSON.stringify({
        step_index: 20,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: '"Dropped Child"', TypeName: '"research"' } },
          { name: 'invoke_subagent', args: { Role: '"Sibling Child"', TypeName: '"implementer"' } },
        ],
      }),
      '{truncated-step-21',
      JSON.stringify({
        step_index: 22,
        type: 'GENERIC',
        content: `Created the following subagent:\n{"conversationId": "${siblingChild}"}`,
      }),
    ].join('\n');

    const map = parseAgySubagentCorrelations(lines);
    assert.equal(map.size, 1);
    assert.deepEqual(map.get(siblingChild), {
      name: 'Sibling Child',
      role: 'implementer',
      model: null,
      workspaceMode: null,
    });
  });
});

describe('SubagentTracker', () => {
  it('debounces short-lived probes silently and promotes longer subagents with lazy Role upgrade', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-sub-debounce-'));
    try {
      const parentSession = '11111111-1111-4111-8111-111111111111';
      const fastChild = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const slowChild = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const updates: SwarmWorkerRecord[][] = [];

      const tracker = new SubagentTracker({
        adapters: [createAgySubagentAdapter({ appDataDir: dir })],
        pollIntervalMs: 0,
        showDelayMs: 60,
        onChange: (w) => updates.push(w),
      });
      const parent = makeAgent({ sessionId: parentSession });

      // Fast probe starts and stops within debounce window -> zero emissions
      tracker.handleHookEvent(parent, {
        agentId: parent.id,
        engine: 'agy',
        event: 'subagent_start',
        subagentId: fastChild,
        parentSessionId: parentSession,
      });
      tracker.handleHookEvent(parent, {
        agentId: parent.id,
        engine: 'agy',
        event: 'subagent_stop',
        subagentId: fastChild,
        parentSessionId: parentSession,
      });
      await sleep(90);
      assert.equal(updates.length, 0);
      assert.deepEqual(tracker.listWorkers(), []);

      // Slow child starts BEFORE parent transcript flushes invoke_subagent response
      const childTranscript = writeTranscript(
        dir,
        slowChild,
        `${JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          content: `[Message] timestamp=2026-12-20T00:00:00Z sender=${parentSession} content=check`,
        })}\n${JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          tool_calls: [{ name: 'read_file', args: { Path: '"/repo/src/index.ts"' } }],
        })}\n`,
      );
      tracker.handleHookEvent(parent, {
        agentId: parent.id,
        engine: 'agy',
        event: 'subagent_start',
        subagentId: slowChild,
        parentSessionId: parentSession,
        transcriptPath: childTranscript,
      });
      await sleep(90);

      assert.equal(updates.length, 1);
      const initial = updates[0]?.[0];
      assert.ok(initial);
      assert.equal(initial.id, `subagent:${parent.id}:${slowChild}`);
      assert.equal(initial.kind, 'subagent');
      assert.equal(initial.engine, 'agy');
      assert.equal(initial.name, slowChild.slice(0, 8)); // fallback until parent transcript flushes
      assert.equal(initial.role, 'subagent');
      assert.equal(initial.model, 'gemini-4-neon-high');
      assert.equal(initial.activity, 'Read index.ts');
      assert.equal(initial.hasBoard, false);
      assert.equal(initial.boardSeq, 0);
      assert.equal(initial.conversationId, slowChild);

      // Now parent transcript flushes the invoke_subagent call + GENERIC response
      writeTranscript(
        dir,
        parentSession,
        `${JSON.stringify({
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            {
              name: 'invoke_subagent',
              args: { Role: '"Floor Seats Reader"', TypeName: '"research"' },
            },
          ],
        })}\n${JSON.stringify({
          step_index: 6,
          type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId": "${slowChild}"}`,
        })}\n`,
      );

      tracker.refreshNow();
      assert.equal(updates.length, 2);
      assert.equal(updates[1]?.[0]?.name, 'Floor Seats Reader');
      assert.equal(updates[1]?.[0]?.role, 'research');

      const detail = tracker.getWorkerDetail(`subagent:${parent.id}:${slowChild}`);
      assert.ok(detail);
      assert.equal(detail.swarmTitle, '');
      assert.deepEqual(detail.board, []);
      assert.equal(detail.steps.length, 2);

      // Stop removes immediately
      tracker.handleHookEvent(parent, {
        agentId: parent.id,
        engine: 'agy',
        event: 'subagent_stop',
        subagentId: slowChild,
      });
      assert.deepEqual(tracker.listWorkers(), []);
      assert.equal(updates.length, 3);
      tracker.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes active SwarmWatcher IDs and historical/killed/coordinator members.json entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-sub-dedupe-'));
    try {
      const parentSession = '11111111-1111-4111-8111-111111111111';
      const activeSwarmConv = '22222222-2222-4222-8222-222222222222';
      const killedSwarmConv = '33333333-3333-4333-8333-333333333333';
      const normalSubConv = '44444444-4444-4444-8444-444444444444';

      writeSwarmMembers(dir, parentSession, {
        title: 'Swarm',
        members: {
          coordinator: {
            conversation_id: parentSession,
            role: 'coordinator',
            killed: false,
          },
          alpha: {
            conversation_id: activeSwarmConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
            killed: false,
          },
          gone: {
            conversation_id: killedSwarmConv,
            role: 'worker',
            phase: 'KILLED',
            wake_mode: 'working',
            killed: true,
          },
        },
      });

      const watcher = new SwarmWatcher({
        appDataDir: dir,
        pollIntervalMs: 0,
        getActiveAgyAgents: () => [{ id: 'roki', sessionId: parentSession }],
        onChange: () => {},
      });
      watcher.refreshNow();

      const tracker = new SubagentTracker({
        adapters: [createAgySubagentAdapter({ appDataDir: dir })],
        pollIntervalMs: 0,
        showDelayMs: 0,
        getSwarmConversationIds: () => watcher.listConversationIds(),
        getUsedDroneIndices: (pid) => watcher.getUsedDroneIndices(pid),
        onChange: () => {},
      });
      const parent = makeAgent({ sessionId: parentSession });

      for (const cid of [activeSwarmConv, killedSwarmConv, normalSubConv]) {
        tracker.handleHookEvent(parent, {
          agentId: parent.id,
          engine: 'agy',
          event: 'subagent_start',
          subagentId: cid,
          parentSessionId: parentSession,
        });
      }

      const list = tracker.listWorkers();
      assert.equal(list.length, 1);
      assert.equal(list[0]?.conversationId, normalSubConv);
      // Avoids collision with swarm worker alpha's droneIndex
      const swarmAlpha = watcher.listWorkers()[0];
      assert.ok(swarmAlpha);
      assert.notEqual(list[0]?.droneIndex, swarmAlpha.droneIndex);

      watcher.stop();
      tracker.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports pluggable adapters (e.g. claude waiting state), fast tool hook activity, orphan TTL, and parent removal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-sub-claude-'));
    try {
      let nowMs = 1_000;
      let adapterActivity: { activity: string | null; mtimeMs: number } = {
        activity: null,
        mtimeMs: 0,
      };
      const claudeAdapter: SubagentEngineAdapter = {
        engine: 'claude',
        readActivity: () => ({
          activity: adapterActivity.activity,
          state: 'waiting',
          mtimeMs: adapterActivity.mtimeMs,
        }),
        readTranscript: () => ({
          steps: [{ stepIndex: 0, kind: 'reply', label: 'Reply', text: 'Done exploring' }],
          truncated: false,
        }),
      };

      const tracker = new SubagentTracker({
        adapters: [claudeAdapter],
        pollIntervalMs: 0,
        showDelayMs: 0,
        orphanTtlMs: 500,
        now: () => nowMs,
        onChange: () => {},
      });

      const claudeParent = makeAgent({
        id: 'molly',
        name: 'Molly',
        engine: 'claude',
        sessionId: 'claude-sess-1',
      });

      tracker.handleHookEvent(claudeParent, {
        agentId: 'molly',
        engine: 'claude',
        event: 'subagent_start',
        subagentId: 'agent-explore-1',
        subagentRole: 'Explore',
        subagentName: 'Repo Explorer',
      });
      tracker.handleHookEvent(claudeParent, {
        agentId: 'molly',
        engine: 'claude',
        event: 'subagent_activity',
        subagentId: 'agent-explore-1',
        tool: 'Read',
        detail: 'src/hub/server.ts',
      });

      let w = tracker.listWorkers()[0];
      assert.ok(w);
      assert.equal(w.engine, 'claude');
      assert.equal(w.name, 'Repo Explorer');
      assert.equal(w.role, 'Explore');
      assert.equal(w.state, 'waiting');
      assert.equal(w.wakeMode, 'waiting');
      assert.equal(w.activity, 'Read server.ts');

      // Newer transcript activity supersedes hook tool activity
      nowMs = 1_200;
      adapterActivity = { activity: 'Searching symbols', mtimeMs: 1_200 };
      tracker.refreshNow();
      w = tracker.listWorkers()[0];
      assert.equal(w?.activity, 'Searching symbols');

      // Transcript mtime keeps subagent alive beyond lastHookAt, then orphan TTL expires it
      nowMs = 1_650;
      tracker.refreshNow();
      assert.equal(tracker.listWorkers().length, 1);

      nowMs = 1_800;
      tracker.refreshNow();
      assert.equal(tracker.listWorkers().length, 0);

      // removeParent clears remaining subagents
      tracker.handleHookEvent(claudeParent, {
        agentId: 'molly',
        engine: 'claude',
        event: 'subagent_start',
        subagentId: 'agent-explore-2',
      });
      assert.equal(tracker.listWorkers().length, 1);
      tracker.removeParent('molly');
      assert.equal(tracker.listWorkers().length, 0);

      tracker.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parks teammates on SubagentStop (B2), reaps on StopFailure/finished (R1), preserves busy teammates across parent Stop (R2), and suppresses implicit session-* team titles (M4)', () => {
    let nowMs = 10_000;
    let finishedSub = false;
    let finishedAlice = false;
    const aliceId = 'aalice-0123456789abcdef';
    const implicitId = 'aphilosophy-b1-final-ce069f63f69ad805';
    const claudeAdapter: SubagentEngineAdapter = {
      engine: 'claude',
      resolveMetadata: (entry) => {
        if (entry.subagentId === 'sub-finished') return { finished: finishedSub };
        if (entry.subagentId === aliceId) return { finished: finishedAlice };
        if (entry.subagentId === implicitId) {
          return {
            name: 'philosophy-b1-final',
            teamName: 'session-34b17d01',
            isTeammate: true,
            workspaceMode: 'worktree',
            role: 'Explore',
          };
        }
        return null;
      },
      readActivity: (entry) => ({
        activity: null,
        finished:
          entry.subagentId === 'sub-finished'
            ? finishedSub
            : entry.subagentId === aliceId
              ? finishedAlice
              : undefined,
        mtimeMs: 0,
      }),
      readTranscript: () => ({ steps: [], truncated: false }),
    };

    const tracker = new SubagentTracker({
      adapters: [claudeAdapter],
      pollIntervalMs: 0,
      showDelayMs: 0,
      orphanTtlMs: 1_000,
      parentStopGraceMs: 5_000,
      now: () => nowMs,
      onChange: () => {},
    });
    const parent = makeAgent({ id: 'molly', name: 'Molly', engine: 'claude' });

    // 1. Teammate with 2.1.334 resumable ID + worktree + explicit teamName
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_start',
      subagentId: aliceId,
      subagentName: 'Alice',
      subagentTeam: 'myteam',
      subagentRole: 'reviewer',
      subagentWorkspaceMode: 'worktree',
      subagentState: 'working',
    });
    let alice = tracker.listWorkers().find((w) => w.conversationId === aliceId);
    assert.ok(alice);
    const initialDroneIndex = alice.droneIndex;
    assert.equal(alice.phase, 'RUNNING');
    assert.equal(alice.state, 'working');
    assert.equal(alice.workspaceMode, 'worktree');
    assert.equal(tracker.getWorkerDetail(alice.id)?.swarmTitle, 'Team myteam');

    // B2: Per-turn SubagentStop parks teammate in waiting/IDLE in place (no delete/recreate, same droneIndex)
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_stop',
      subagentId: aliceId,
      stopReason: 'normal',
    });
    alice = tracker.listWorkers().find((w) => w.conversationId === aliceId);
    assert.ok(alice);
    assert.equal(alice.droneIndex, initialDroneIndex);
    assert.equal(alice.name, 'Alice');
    assert.equal(alice.role, 'reviewer');
    assert.equal(alice.state, 'waiting');
    assert.equal(alice.phase, 'IDLE');
    assert.equal(alice.activity, 'Idle');

    // Parked teammate survives orphanTtlMs while not finished
    nowMs = 20_000;
    tracker.refreshNow();
    assert.equal(
      tracker.listWorkers().some((w) => w.conversationId === aliceId),
      true,
    );

    // 2. Active, finished, stale-orphan plain subagents + busy implicit-team teammate (R2 + M4)
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_start',
      subagentId: 'sub-active',
    });
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_start',
      subagentId: 'sub-finished',
    });
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_start',
      subagentId: 'sub-stale',
    });
    // Starts without teamName on the hook; adapter metadata supplies session-34b17d01 + isTeammate + worktree
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_start',
      subagentId: implicitId,
    });
    const implicitWorker = tracker.listWorkers().find((w) => w.conversationId === implicitId);
    assert.ok(implicitWorker);
    assert.equal(implicitWorker.name, 'philosophy-b1-final');
    assert.equal(implicitWorker.workspaceMode, 'worktree');
    // M4: implicit session-<8hex> team title is suppressed
    assert.equal(tracker.getWorkerDetail(implicitWorker.id)?.swarmTitle, '');

    // Fresh parent Stop within grace window: only confirmed `finished: true` is reaped
    finishedSub = true;
    nowMs = 21_000;
    tracker.reconcileParentStop('molly', ['sub-active']);
    assert.deepEqual(
      tracker.listWorkers().map((w) => w.conversationId),
      [aliceId, implicitId, 'sub-active', 'sub-stale'],
    );

    // After grace window passes, stale plain subagent is reaped while active, parked Alice,
    // and busy implicit teammate (R2) all survive!
    nowMs = 26_000;
    tracker.reconcileParentStop('molly', ['sub-active']);
    assert.deepEqual(
      tracker.listWorkers().map((w) => w.conversationId),
      [aliceId, implicitId, 'sub-active'],
    );

    // Plain subagent SubagentStop deletes immediately (B2)
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_stop',
      subagentId: 'sub-active',
      stopReason: 'normal',
    });
    assert.equal(
      tracker.listWorkers().some((w) => w.conversationId === 'sub-active'),
      false,
    );

    // StopFailure (`stopReason: 'error'`) hard-deletes teammate immediately (B2)
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_stop',
      subagentId: implicitId,
      stopReason: 'error',
    });
    assert.equal(
      tracker.listWorkers().some((w) => w.conversationId === implicitId),
      false,
    );

    // Next PreToolUse flips parked Alice back to working / RUNNING
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_activity',
      subagentId: aliceId,
      subagentState: 'working',
      tool: 'Read',
      detail: 'server.ts',
    });
    alice = tracker.listWorkers().find((w) => w.conversationId === aliceId);
    assert.equal(alice?.state, 'working');
    assert.equal(alice?.phase, 'RUNNING');
    assert.equal(alice?.activity, 'Read server.ts');

    // Re-park Alice via SubagentStop, then mark finished: true -> refreshNow() reaps parked teammate immediately (R1)
    tracker.handleHookEvent(parent, {
      agentId: 'molly',
      engine: 'claude',
      event: 'subagent_stop',
      subagentId: aliceId,
      stopReason: 'normal',
    });
    assert.equal(tracker.listWorkers().length, 1);
    finishedAlice = true;
    tracker.refreshNow();
    assert.deepEqual(tracker.listWorkers(), []);

    tracker.stop();
  });

  it('immediately broadcasts eviction when maxEntries drops a visible entry for a new hidden pending entry', async () => {
    let nowMs = 1_000;
    const updates: SwarmWorkerRecord[][] = [];
    const tracker = new SubagentTracker({
      pollIntervalMs: 0,
      showDelayMs: 25,
      maxEntries: 1,
      now: () => nowMs,
      onChange: (w) => updates.push(w),
    });
    const parent = makeAgent();

    tracker.handleHookEvent(parent, {
      agentId: parent.id,
      engine: 'agy',
      event: 'subagent_start',
      subagentId: 'sub-first-1',
    });

    await sleep(50);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]?.[0]?.conversationId, 'sub-first-1');

    nowMs = 2_000;
    tracker.handleHookEvent(parent, {
      agentId: parent.id,
      engine: 'agy',
      event: 'subagent_start',
      subagentId: 'sub-second-2',
    });

    assert.equal(updates.length, 2);
    assert.deepEqual(updates[1], []);
    tracker.stop();
  });

  it('keeps parent state, sessionId, model, orientation, and mail untouched on subagent hooks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-sub-iso-'));
    try {
      const db = new HubDb(join(dir, 'test.db'));
      const hooksSock = join(dir, 'hooks.sock');
      let parentChanges = 0;
      const seenEvents: string[] = [];

      const hooks = new HookServer(hooksSock, db, {
        onAgentChanged: () => {
          parentChanges++;
        },
        onSubagentEvent: (_agent, payload) => {
          seenEvents.push(
            `${payload.event}:${payload.subagentId}:${payload.parentSessionId ?? ''}`,
          );
        },
      });
      await hooks.start();

      const roki = db.reserveAgentSpawn({
        name: 'Roki',
        engine: 'agy',
        cwd: dir,
        sessionId: '11111111-1111-4111-8111-111111111111',
        model: 'gemini-4-neon-high',
      });
      db.markSpawnRunning(roki.id, 4321);
      db.setAgentState(roki.id, 'idle', { atPrompt: true });
      db.sendMail({ fromId: 'bob', toId: roki.id, body: 'Stay unread' });

      const subConv = '55555555-5555-4555-8555-555555555555';
      for (const ev of ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop'] as const) {
        const res = await runAgyHook(
          ev,
          {
            conversationId: subConv,
            rootConversationId: roki.sessionId,
            modelName: 'gemini-4-hydrogen-low',
            terminationReason: 'NO_TOOL_CALL',
          },
          hooksSock,
          roki.id,
        );
        assert.equal(res.code, 0);
        assert.equal(res.stdout.trim(), '{}');
      }

      // Missing conversationId on subagent hook must NOT fall back to ANTIGRAVITY_CONVERSATION_ID
      const noConvRes = await runAgyHook(
        'SessionStart',
        {
          parentConversationId: roki.sessionId,
        },
        hooksSock,
        roki.id,
        { ANTIGRAVITY_CONVERSATION_ID: roki.sessionId ?? '' },
      );
      assert.equal(noConvRes.code, 0);
      assert.equal(noConvRes.stdout.trim(), '{}');

      // Subagent event whose conversationId equals parentSessionId must also be skipped
      const sameIdRes = await runAgyHook(
        'SessionStart',
        {
          conversationId: roki.sessionId,
          parentConversationId: roki.sessionId,
        },
        hooksSock,
        roki.id,
      );
      assert.equal(sameIdRes.code, 0);
      assert.equal(sameIdRes.stdout.trim(), '{}');

      assert.deepEqual(seenEvents, [
        `subagent_start:${subConv}:${roki.sessionId}`,
        `subagent_activity:${subConv}:${roki.sessionId}`,
        `subagent_activity:${subConv}:${roki.sessionId}`,
        `subagent_stop:${subConv}:${roki.sessionId}`,
      ]);
      assert.equal(parentChanges, 0);
      const after = db.getAgent(roki.id);
      assert.equal(after?.state, 'idle');
      assert.equal(after?.atPrompt, true);
      assert.equal(after?.sessionId, roki.sessionId);
      assert.equal(after?.model, 'gemini-4-neon-high');
      assert.equal(db.unreadMailCount(roki.id), 1);

      await hooks.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges subagents into HubServer snapshot/backgroundActive/swarm.detail with zero agents rows or ptyd entries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-sub-hub-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const launchDir = join(dir, 'launch');
    const detachDir = join(dir, 'detach');
    const appDataDir = join(dir, 'agy');

    const ptyd = new PtydServer({ ptydSock, detachDir });
    const hub = new HubServer({
      dbPath,
      hubSock,
      hooksSock,
      ptydSock,
      launchDir,
      agyAppDataDir: appDataDir,
      swarmPollIntervalMs: 0,
      subagentShowDelayMs: 0,
    });
    const client = new NdjsonClient(hubSock);

    try {
      await ptyd.start();
      await hub.start();
      await client.connect();

      const parentSession = '11111111-1111-4111-8111-111111111111';
      const subConv = '66666666-6666-4666-8666-666666666666';

      const roki = hub.db.reserveAgentSpawn({
        name: 'Roki',
        engine: 'agy',
        cwd: dir,
        sessionId: parentSession,
      });
      hub.db.markSpawnRunning(roki.id, 9999);
      hub.db.setAgentState(roki.id, 'idle', { atPrompt: true });

      const subTranscript = writeTranscript(
        appDataDir,
        subConv,
        `${JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          content: `[Message] timestamp=2026-12-20T00:00:00Z sender=${parentSession} content=work`,
        })}\n${JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { toolSummary: '"Run unit tests"' } }],
        })}\n`,
      );
      writeTranscript(
        appDataDir,
        parentSession,
        `${JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'invoke_subagent', args: { Role: '"Test Runner"', TypeName: '"implementer"' } },
          ],
        })}\n${JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          content: `Created the following subagent:\n{"conversationId": "${subConv}"}`,
        })}\n`,
      );

      // Ensure transcript mtime is deterministic
      const ts = new Date('2026-12-20T00:00:05Z');
      utimesSync(subTranscript, ts, ts);

      const res = await runAgyHook(
        'SessionStart',
        {
          conversationId: subConv,
          rootConversationId: parentSession,
          transcriptPath: subTranscript,
        },
        hooksSock,
        roki.id,
      );
      assert.equal(res.stdout.trim(), '{}');

      const snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.agents.length, 1); // zero virtual agent rows
      assert.equal(snap.agents[0]?.backgroundActive, true);
      assert.equal(snap.swarmWorkers?.length, 1);
      const worker = snap.swarmWorkers?.[0];
      assert.ok(worker);
      assert.equal(worker.id, `subagent:${roki.id}:${subConv}`);
      assert.equal(worker.kind, 'subagent');
      assert.equal(worker.name, 'Test Runner');
      assert.equal(worker.role, 'implementer');
      assert.equal(worker.activity, 'Run unit tests');
      assert.equal(worker.hasBoard, false);

      const detail = await client.call<SwarmWorkerDetail | null>('swarm.detail', {
        workerId: worker.id,
      });
      assert.ok(detail);
      assert.equal(detail.worker.name, 'Test Runner');
      assert.deepEqual(detail.board, []);
      assert.equal(detail.steps.length, 2);

      // Stop clears subagent and parent backgroundActive
      await runAgyHook(
        'Stop',
        {
          conversationId: subConv,
          rootConversationId: parentSession,
          terminationReason: 'NO_TOOL_CALL',
        },
        hooksSock,
        roki.id,
      );
      const snapAfter = await client.call<HubSnapshot>('snapshot');
      assert.deepEqual(snapAfter.swarmWorkers, []);
      assert.equal(snapAfter.agents[0]?.backgroundActive, false);
    } finally {
      client.close();
      await hub.stop();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
