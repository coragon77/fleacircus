import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  createClaudeSubagentAdapter,
  parseClaudeSubagentTranscript,
} from '../src/hub/claudeSubagentAdapter.js';
import { HubDb } from '../src/hub/db.js';
import { HookServer } from '../src/hub/hooks.js';
import { HubServer } from '../src/hub/server.js';
import { SubagentTracker, type TrackedSubagentEntry } from '../src/hub/subagentTracker.js';
import { PtydServer } from '../src/ptyd/server.js';
import { NdjsonClient } from '../src/shared/protocol.js';
import type {
  AgentRecord,
  HookPayload,
  HubSnapshot,
  SwarmWorkerDetail,
} from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const RESOURCES_DIR = resolve(process.cwd(), 'resources');

async function runClaudeHook(
  rawEvent: string,
  stdinJson: Record<string, unknown>,
  hooksSock: string,
  agentId: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const scriptPath = join(RESOURCES_DIR, 'claude-hook.mjs');
  const child = execFileAsync(process.execPath, [scriptPath, rawEvent], {
    env: {
      ...process.env,
      FLEACIRCUS_SOCK: hooksSock,
      FLEACIRCUS_AGENT_ID: agentId,
    },
    timeout: 4000,
  });
  child.child.stdin?.end(`${JSON.stringify(stdinJson)}\n`);
  const res = await child;
  return { stdout: res.stdout, stderr: res.stderr, code: 0 };
}

function makeTrackedEntry(overrides: Partial<TrackedSubagentEntry> = {}): TrackedSubagentEntry {
  const now = Date.now();
  return {
    id: 'subagent:molly:a730232206ad6e639',
    engine: 'claude',
    parentAgentId: 'molly',
    parentSessionId: '11111111-1111-4111-8111-111111111111',
    subagentId: 'a730232206ad6e639',
    transcriptPath: null,
    name: 'a7302322',
    role: 'general-purpose',
    model: null,
    workspaceMode: null,
    teamName: null,
    isTeammate: false,
    state: 'working',
    activity: null,
    hookActivity: null,
    hookActivityAt: 0,
    droneIndex: 0,
    visible: true,
    startedAt: now,
    lastHookAt: now,
    lastActivityMtimeMs: 0,
    updatedAt: now,
    metadataResolved: false,
    ...overrides,
  };
}

describe('parseClaudeSubagentTranscript', () => {
  it('skips non-display noise and parses prompts, tools, SubagentHandback, tool_result errors, text replies, and API errors', () => {
    const lines = [
      '{torn-leading-line',
      JSON.stringify({ type: 'attachment', data: 'blob' }),
      JSON.stringify({ type: 'api-request', payload: {} }),
      JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(200) }),
      JSON.stringify({ type: 'api-request-shape', shape: {} }),
      JSON.stringify({ type: 'data-flow-records', records: [] }),
      JSON.stringify({
        type: 'user',
        isMeta: true,
        timestamp: '2026-12-20T08:00:00Z',
        message: { role: 'user', content: '<system-reminder>harness note</system-reminder>' },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-20T08:00:01Z',
        message: { role: 'user', content: 'Inspect hooks.ts and run tests' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T08:00:02Z',
        message: {
          id: 'msg_1',
          model: 'claude-haiku-5-5',
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '', signature: 'redacted' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T08:00:03Z',
        message: {
          id: 'msg_1',
          model: 'claude-haiku-5-5',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_read_1',
              name: 'Read',
              input: { file_path: '/opt/fleacircus/src/hub/hooks.ts' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-20T08:00:04Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_read_1',
              content: [{ type: 'text', text: 'export class HookServer {}' }],
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T08:00:05Z',
        message: {
          id: 'msg_2',
          model: 'claude-haiku-5-5',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_bash_2',
              name: 'Bash',
              input: { command: 'npm test' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-20T08:00:06Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_bash_2',
              content: 'Command failed with exit code 1',
              is_error: true,
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T08:00:07Z',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Rate limit exceeded' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T08:00:08Z',
        message: {
          id: 'msg_3',
          model: 'claude-haiku-5-5',
          role: 'assistant',
          content: [{ type: 'text', text: 'Wrapping up findings.' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T08:00:09Z',
        message: {
          id: 'msg_4',
          model: 'claude-haiku-5-5',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_hb_3',
              name: 'SubagentHandback',
              input: { message: 'All hook isolation invariants verified.' },
            },
          ],
        },
      }),
      '{"type":"assistant","truncated',
    ].join('\n');

    const parsed = parseClaudeSubagentTranscript(lines);
    assert.equal(parsed.model, 'claude-haiku-5-5');
    assert.equal(parsed.activity, 'Handing back');

    assert.equal(parsed.steps.length, 8);
    assert.deepEqual(
      parsed.steps.map((s) => ({ kind: s.kind, label: s.label })),
      [
        { kind: 'system', label: 'Prompt' },
        { kind: 'tool', label: 'Read' },
        { kind: 'result', label: 'Read' },
        { kind: 'tool', label: 'Bash' },
        { kind: 'error', label: 'Bash error' },
        { kind: 'error', label: 'API error (rate_limit)' },
        { kind: 'reply', label: 'Reply' },
        { kind: 'reply', label: 'Handback' },
      ],
    );
    assert.equal(parsed.steps[0]?.text, 'Inspect hooks.ts and run tests');
    assert.equal(parsed.steps[1]?.text, 'Read hooks.ts');
    assert.equal(parsed.steps[1]?.code, '/opt/fleacircus/src/hub/hooks.ts');
    assert.equal(parsed.steps[3]?.text, 'Bash npm');
    assert.equal(parsed.steps[3]?.code, 'npm test');
    assert.equal(parsed.steps[4]?.text, 'Command failed with exit code 1');
    assert.equal(parsed.steps[5]?.text, 'Rate limit exceeded');
    assert.equal(parsed.steps[6]?.text, 'Wrapping up findings.');
    assert.equal(parsed.steps[7]?.text, 'All hook isolation invariants verified.');
  });
});

describe('createClaudeSubagentAdapter', () => {
  it('validates transcriptPath safely and resolves metadata from .meta.json and ~/.claude/teams config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-claude-adapter-'));
    try {
      const claudeHome = join(dir, 'claude-home');
      const subagentsDir = join(dir, 'projects', 'proj', 'parent-sess', 'subagents');
      mkdirSync(subagentsDir, { recursive: true });

      const subTranscript = join(subagentsDir, 'agent-a730232206ad6e639.jsonl');
      const subMeta = join(subagentsDir, 'agent-a730232206ad6e639.meta.json');
      writeFileSync(
        subMeta,
        JSON.stringify({
          agentType: 'Explore',
          description: 'Audit Claude hook isolation across runtime',
          model: 'haiku',
          pickedEffortModel: 'claude-haiku-5-5',
          requestShape: 'background',
          finished: false,
        }),
        'utf8',
      );
      writeFileSync(
        subTranscript,
        `${JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            model: 'claude-haiku-5-5',
            content: [
              {
                type: 'tool_use',
                id: 't1',
                name: 'Grep',
                input: { pattern: 'SubagentStart', path: 'src/hub' },
              },
            ],
          },
        })}\n`,
        'utf8',
      );

      // Seed team config for teammate alice@alpha
      const teamDir = join(claudeHome, 'teams', 'alpha');
      mkdirSync(teamDir, { recursive: true });
      writeFileSync(
        join(teamDir, 'config.json'),
        JSON.stringify({
          name: 'alpha',
          members: [
            {
              agentId: 'alice@alpha',
              name: 'Alice',
              agentType: 'researcher',
              model: 'claude-sonnet-4-6',
            },
          ],
        }),
        'utf8',
      );

      const adapter = createClaudeSubagentAdapter({ claudeHomeDir: claudeHome });

      // Unsafe paths are rejected without throwing
      const unsafeRelative = makeTrackedEntry({ transcriptPath: 'relative/agent-1.jsonl' });
      const unsafeTraversal = makeTrackedEntry({
        transcriptPath: join(subagentsDir, '..', 'escape.jsonl'),
      });
      const unsafeDir = makeTrackedEntry({ transcriptPath: subagentsDir });
      assert.equal(adapter.readActivity(unsafeRelative).activity, null);
      assert.equal(adapter.readActivity(unsafeTraversal).activity, null);
      assert.equal(adapter.readActivity(unsafeDir).activity, null);
      assert.deepEqual(adapter.readTranscript(unsafeTraversal, 50), {
        steps: [],
        truncated: false,
      });

      // Normal subagent resolves .meta.json + transcript activity (without overriding state)
      const normalEntry = makeTrackedEntry({ transcriptPath: subTranscript });
      const meta = adapter.resolveMetadata?.(normalEntry);
      assert.ok(meta);
      assert.equal(meta.role, 'Explore');
      assert.equal(meta.model, 'claude-haiku-5-5');
      assert.equal(meta.finished, false);
      assert.ok((meta.name ?? '').length <= 40);
      assert.ok((meta.name ?? '').startsWith('Audit Claude hook isolation'));

      const act = adapter.readActivity(normalEntry);
      assert.equal(act.activity, 'Grep hub');
      assert.equal(act.model, 'claude-haiku-5-5');
      assert.equal(act.state, undefined);
      assert.equal(act.finished, false);
      assert.ok(act.mtimeMs > 0);

      // Updating .meta.json to finished: true is picked up on subsequent stat-cached read
      writeFileSync(
        subMeta,
        JSON.stringify({
          agentType: 'Explore',
          description: 'Audit Claude hook isolation across runtime',
          pickedEffortModel: 'claude-haiku-5-5',
          finished: true,
        }),
        'utf8',
      );
      const later = new Date(Date.now() + 2000);
      utimesSync(subMeta, later, later);
      assert.equal(adapter.resolveMetadata?.(normalEntry)?.finished, true);
      assert.equal(adapter.readActivity(normalEntry).finished, true);

      // Teammate with 2.1.334 resumable ID resolves friendly name, role, model, teamName from .meta.json + config.json
      const aliceRuntimeId = 'aalice-0123456789abcdef';
      const aliceMetaPath = join(subagentsDir, `agent-${aliceRuntimeId}.meta.json`);
      writeFileSync(
        aliceMetaPath,
        JSON.stringify({
          name: 'Alice',
          description: 'Very long prompt description that must not override name',
          teamName: 'alpha',
          taskKind: 'in_process_teammate',
          spawnedAgentType: 'researcher',
          worktreePath: '/tmp/wt-alice',
          spawnedWithWorktree: true,
        }),
        'utf8',
      );
      const teammateEntry = makeTrackedEntry({
        id: `subagent:molly:${aliceRuntimeId}`,
        subagentId: aliceRuntimeId,
        transcriptPath: join(subagentsDir, `agent-${aliceRuntimeId}.jsonl`),
      });
      const teamMeta = adapter.resolveMetadata?.(teammateEntry);
      assert.ok(teamMeta);
      assert.equal(teamMeta.name, 'Alice');
      assert.equal(teamMeta.role, 'researcher');
      assert.equal(teamMeta.model, 'claude-sonnet-4-6');
      assert.equal(teamMeta.teamName, 'alpha');
      assert.equal(teamMeta.isTeammate, true);
      assert.equal(teamMeta.workspaceMode, 'worktree');
      assert.equal(teamMeta.finished, undefined);

      // M3: subagents/workflows/agent-<id>.jsonl & .meta.json are discovered automatically
      const wfId = 'aworkflow-fedcba9876543210';
      const wfDir = join(subagentsDir, 'workflows');
      mkdirSync(wfDir, { recursive: true });
      writeFileSync(
        join(wfDir, `agent-${wfId}.meta.json`),
        JSON.stringify({
          name: 'wf-runner',
          agentType: 'workflow',
          worktreeBranch: 'wt/wf-1',
        }),
        'utf8',
      );
      writeFileSync(
        join(wfDir, `agent-${wfId}.jsonl`),
        [
          JSON.stringify({
            type: 'user',
            timestamp: '2026-12-20T08:10:00Z',
            message: { role: 'user', content: 'Run workflow step' },
          }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-20T08:10:01Z',
            message: {
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              content: [
                { type: 'tool_use', id: 'tu_wf', name: 'Bash', input: { command: 'npm run lint' } },
              ],
            },
          }),
        ].join('\n'),
        'utf8',
      );
      const wfEntry = makeTrackedEntry({
        id: `subagent:molly:${wfId}`,
        subagentId: wfId,
        // Derived path before SubagentStop points directly under subagents/ (does not exist!)
        transcriptPath: join(subagentsDir, `agent-${wfId}.jsonl`),
      });
      const wfMeta = adapter.resolveMetadata?.(wfEntry);
      assert.equal(wfMeta?.name, 'wf-runner');
      assert.equal(wfMeta?.role, 'workflow');
      assert.equal(wfMeta?.workspaceMode, 'worktree');
      const wfAct = adapter.readActivity(wfEntry);
      assert.equal(wfAct.activity, 'Bash npm');
      assert.equal(wfAct.model, 'claude-sonnet-4-6');
      const wfTr = adapter.readTranscript(wfEntry, 20);
      assert.equal(wfTr.steps.length, 2);
      assert.equal(wfTr.steps[0]?.label, 'Prompt');
      assert.equal(wfTr.steps[1]?.text, 'Bash npm');

      adapter.pruneCaches?.([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats isActive: false as parked waiting (not finished) and reaps only on config deletion or member removal while honoring startup grace (R1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-claude-r1-'));
    try {
      const claudeHome = join(dir, 'claude-home');
      let nowMs = 100_000;
      const adapter = createClaudeSubagentAdapter({
        claudeHomeDir: claudeHome,
        teamStartupGraceMs: 15_000,
        now: () => nowMs,
      });

      // 1. Brand-new teammate whose config.json has NOT flushed yet is NOT prematurely reaped during grace
      const freshEntry = makeTrackedEntry({
        id: 'subagent:molly:abob-1122334455667788',
        subagentId: 'abob-1122334455667788',
        name: 'bob',
        teamName: 'beta',
        isTeammate: true,
        startedAt: nowMs,
      });
      assert.notEqual(adapter.resolveMetadata?.(freshEntry)?.finished, true);
      assert.notEqual(adapter.readActivity(freshEntry).finished, true);

      // Once startup grace expires without config.json ever appearing -> finished: true
      nowMs += 15_000;
      assert.equal(adapter.resolveMetadata?.(freshEntry)?.finished, true);
      assert.equal(adapter.readActivity(freshEntry).finished, true);

      // 2. Observed teammate in teams/gamma/config.json
      nowMs = 200_000;
      const gammaDir = join(claudeHome, 'teams', 'gamma');
      const gammaCfg = join(gammaDir, 'config.json');
      mkdirSync(gammaDir, { recursive: true });
      writeFileSync(
        gammaCfg,
        JSON.stringify({
          name: 'gamma',
          members: [
            { agentId: 'alice@gamma', name: 'alice', agentType: 'reviewer', isActive: true },
            { agentId: 'carol@gamma', name: 'carol', agentType: 'tester', isActive: true },
          ],
        }),
        'utf8',
      );

      const aliceEntry = makeTrackedEntry({
        id: 'subagent:molly:aalice-0011223344556677',
        subagentId: 'aalice-0011223344556677',
        name: 'alice',
        teamName: 'gamma',
        isTeammate: true,
        startedAt: nowMs,
      });
      const carolEntry = makeTrackedEntry({
        id: 'subagent:molly:acarol-8899aabbccddeeff',
        subagentId: 'acarol-8899aabbccddeeff',
        name: 'carol',
        teamName: 'gamma',
        isTeammate: true,
        startedAt: nowMs,
      });

      // First observation: both alive and neither forced to waiting
      assert.notEqual(adapter.resolveMetadata?.(aliceEntry)?.finished, true);
      assert.equal(adapter.readActivity(aliceEntry).state, undefined);
      assert.notEqual(adapter.resolveMetadata?.(carolEntry)?.finished, true);
      assert.equal(adapter.readActivity(carolEntry).state, undefined);

      // 2a. Setting alice isActive: false means idle/parked — NEVER reaps, surfaces waiting (IDLE)
      nowMs += 1_000;
      writeFileSync(
        gammaCfg,
        JSON.stringify({
          name: 'gamma',
          members: [
            { agentId: 'alice@gamma', name: 'alice', agentType: 'reviewer', isActive: false },
            { agentId: 'carol@gamma', name: 'carol', agentType: 'tester', isActive: true },
          ],
        }),
        'utf8',
      );
      const t1 = new Date(Date.now() + 2000);
      utimesSync(gammaCfg, t1, t1);
      assert.notEqual(adapter.resolveMetadata?.(aliceEntry)?.finished, true);
      const aliceIdleAct = adapter.readActivity(aliceEntry);
      assert.notEqual(aliceIdleAct.finished, true);
      assert.equal(aliceIdleAct.state, 'waiting');
      assert.notEqual(adapter.resolveMetadata?.(carolEntry)?.finished, true);
      assert.equal(adapter.readActivity(carolEntry).state, undefined);

      // Stale config isActive: false older than lastHookAt must not override a newer working hook
      const aliceResumedEntry = makeTrackedEntry({
        ...aliceEntry,
        lastHookAt: t1.getTime() + 5_000,
      });
      assert.equal(adapter.readActivity(aliceResumedEntry).state, undefined);
      const t1Fresh = new Date(t1.getTime() + 10_000);
      utimesSync(gammaCfg, t1Fresh, t1Fresh);
      assert.equal(adapter.readActivity(aliceResumedEntry).state, 'waiting');

      // Tracker integration: isActive: false parks teammate in waiting/IDLE instead of deleting
      const tracker = new SubagentTracker({
        adapters: [adapter],
        pollIntervalMs: 0,
        showDelayMs: 0,
        now: () => nowMs,
        onChange: () => {},
      });
      const parentAgent: AgentRecord = {
        id: 'molly',
        name: 'Molly',
        engine: 'claude',
        model: 'claude-opus-4-6',
        cwd: dir,
        seat: 0,
        skin: 0,
        state: 'working',
        atPrompt: false,
        detached: false,
        pid: 1234,
        sessionId: '11111111-1111-4111-8111-111111111111',
        createdAt: nowMs,
        updatedAt: nowMs,
        stateChangedAt: nowMs,
        waitingOn: [],
      };
      tracker.handleHookEvent(parentAgent, {
        agentId: 'molly',
        engine: 'claude',
        event: 'subagent_start',
        subagentId: aliceEntry.subagentId,
        subagentName: 'alice',
        subagentTeam: 'gamma',
      });
      let parked = tracker.listWorkers().find((w) => w.conversationId === aliceEntry.subagentId);
      assert.ok(parked);
      assert.equal(parked.state, 'waiting');
      assert.equal(parked.phase, 'IDLE');
      assert.equal(parked.activity, 'Idle');

      // Flipping alice back to isActive: true clears the waiting override
      writeFileSync(
        gammaCfg,
        JSON.stringify({
          name: 'gamma',
          members: [
            { agentId: 'alice@gamma', name: 'alice', agentType: 'reviewer', isActive: true },
            { agentId: 'carol@gamma', name: 'carol', agentType: 'tester', isActive: true },
          ],
        }),
        'utf8',
      );
      const t1b = new Date(Date.now() + 3000);
      utimesSync(gammaCfg, t1b, t1b);
      assert.equal(adapter.readActivity(aliceEntry).state, undefined);
      tracker.handleHookEvent(parentAgent, {
        agentId: 'molly',
        engine: 'claude',
        event: 'subagent_activity',
        subagentId: aliceEntry.subagentId,
        subagentState: 'working',
        tool: 'Read',
        detail: 'server.ts',
      });
      parked = tracker.listWorkers().find((w) => w.conversationId === aliceEntry.subagentId);
      assert.equal(parked?.state, 'working');
      assert.equal(parked?.phase, 'RUNNING');
      tracker.stop();

      // 2b. Removing alice from members[] reports finished: true; carol stays alive
      writeFileSync(
        gammaCfg,
        JSON.stringify({
          name: 'gamma',
          members: [{ agentId: 'carol@gamma', name: 'carol', agentType: 'tester', isActive: true }],
        }),
        'utf8',
      );
      const t2 = new Date(Date.now() + 4000);
      utimesSync(gammaCfg, t2, t2);
      assert.equal(adapter.resolveMetadata?.(aliceEntry)?.finished, true);
      assert.notEqual(adapter.resolveMetadata?.(carolEntry)?.finished, true);

      // 2c. Deleting config.json (ENOENT) immediately reaps observed carol (no 15 s wait!)
      rmSync(gammaCfg);
      assert.equal(adapter.resolveMetadata?.(carolEntry)?.finished, true);
      assert.equal(adapter.readActivity(carolEntry).finished, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not reap an observed teammate on torn/corrupt or oversize team config.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-claude-unreadable-cfg-'));
    try {
      const claudeHome = join(dir, 'claude-home');
      const gammaDir = join(claudeHome, 'teams', 'delta');
      const gammaCfg = join(gammaDir, 'config.json');
      mkdirSync(gammaDir, { recursive: true });
      writeFileSync(
        gammaCfg,
        JSON.stringify({
          name: 'delta',
          members: [
            {
              agentId: 'dana@delta',
              name: 'Dana',
              agentType: 'reviewer',
              model: 'claude-sonnet-4-6',
              isActive: true,
            },
          ],
        }),
        'utf8',
      );

      let nowMs = 300_000;
      const adapter = createClaudeSubagentAdapter({
        claudeHomeDir: claudeHome,
        teamStartupGraceMs: 15_000,
        now: () => nowMs,
      });

      const danaEntry = makeTrackedEntry({
        id: 'subagent:molly:adana-0011223344556677',
        subagentId: 'adana-0011223344556677',
        name: 'Dana',
        teamName: 'delta',
        isTeammate: true,
        startedAt: nowMs,
      });

      // Observe valid config first
      const initialMeta = adapter.resolveMetadata?.(danaEntry);
      assert.equal(initialMeta?.name, 'Dana');
      assert.equal(initialMeta?.role, 'reviewer');
      assert.equal(initialMeta?.model, 'claude-sonnet-4-6');
      assert.notEqual(initialMeta?.finished, true);

      // Advance past startup grace to prove unreadable config STILL never reaps
      nowMs += 30_000;

      // 1. Torn/corrupt JSON mid-write
      writeFileSync(gammaCfg, '{"name":"delta","members":[{"agentId":"dana@delta"', 'utf8');
      const t1 = new Date(Date.now() + 2000);
      utimesSync(gammaCfg, t1, t1);
      const tornMeta = adapter.resolveMetadata?.(danaEntry);
      assert.notEqual(tornMeta?.finished, true);
      assert.equal(tornMeta?.name, 'Dana');
      assert.equal(tornMeta?.role, 'reviewer');
      assert.notEqual(adapter.readActivity(danaEntry).finished, true);

      // 2. Truncated 0-byte file mid-rewrite
      writeFileSync(gammaCfg, '', 'utf8');
      const t2 = new Date(Date.now() + 4000);
      utimesSync(gammaCfg, t2, t2);
      assert.notEqual(adapter.resolveMetadata?.(danaEntry)?.finished, true);
      assert.notEqual(adapter.readActivity(danaEntry).finished, true);

      // 3. Oversize > 256 KB config.json
      writeFileSync(
        gammaCfg,
        JSON.stringify({
          name: 'delta',
          padding: 'x'.repeat(300 * 1024),
          members: [{ agentId: 'dana@delta', name: 'Dana', isActive: true }],
        }),
        'utf8',
      );
      const t3 = new Date(Date.now() + 6000);
      utimesSync(gammaCfg, t3, t3);
      assert.notEqual(adapter.resolveMetadata?.(danaEntry)?.finished, true);
      assert.notEqual(adapter.readActivity(danaEntry).finished, true);

      // 4. Genuine deletion (ENOENT) still reaps cleanly
      rmSync(gammaCfg);
      assert.equal(adapter.resolveMetadata?.(danaEntry)?.finished, true);
      assert.equal(adapter.readActivity(danaEntry).finished, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores stale .meta.json finished: true older than entry.lastHookAt while honoring fresh finished: true and team deletion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-claude-stale-meta-'));
    try {
      const claudeHome = join(dir, 'claude-home');
      const subagentsDir = join(dir, 'projects', 'proj', 'sess', 'subagents');
      mkdirSync(subagentsDir, { recursive: true });

      const baseNow = Date.now();
      const nowMs = baseNow;
      const adapter = createClaudeSubagentAdapter({
        claudeHomeDir: claudeHome,
        teamStartupGraceMs: 15_000,
        now: () => nowMs,
      });

      // Async subagent previously finished and left finished: true with an older mtime
      const resumedId = 'aresumed-0123456789abcdef';
      const resumedTranscript = join(subagentsDir, `agent-${resumedId}.jsonl`);
      const resumedMeta = join(subagentsDir, `agent-${resumedId}.meta.json`);
      writeFileSync(
        resumedMeta,
        JSON.stringify({
          agentType: 'Explore',
          description: 'Resumed async audit',
          finished: true,
        }),
        'utf8',
      );
      const staleTime = new Date(baseNow - 10_000);
      utimesSync(resumedMeta, staleTime, staleTime);

      // Resumed entry has lastHookAt newer than stale .meta.json mtimeMs
      const resumedEntry = makeTrackedEntry({
        id: `subagent:molly:${resumedId}`,
        subagentId: resumedId,
        transcriptPath: resumedTranscript,
        startedAt: baseNow,
        lastHookAt: baseNow,
      });
      assert.notEqual(adapter.resolveMetadata?.(resumedEntry)?.finished, true);
      assert.equal(adapter.resolveMetadata?.(resumedEntry)?.role, 'Explore');
      assert.notEqual(adapter.readActivity(resumedEntry).finished, true);

      // Through SubagentTracker, the resumed drone stays visible and is not hidden on promote/refresh
      const tracker = new SubagentTracker({
        adapters: [adapter],
        pollIntervalMs: 0,
        showDelayMs: 0,
        now: () => nowMs,
        onChange: () => {},
      });
      const parentAgent: AgentRecord = {
        id: 'molly',
        name: 'Molly',
        engine: 'claude',
        model: 'claude-opus-4-6',
        cwd: dir,
        seat: 0,
        skin: 0,
        state: 'working',
        atPrompt: false,
        detached: false,
        pid: 1234,
        sessionId: '11111111-1111-4111-8111-111111111111',
        createdAt: baseNow,
        updatedAt: baseNow,
        stateChangedAt: baseNow,
        waitingOn: [],
      };
      tracker.handleHookEvent(parentAgent, {
        agentId: 'molly',
        engine: 'claude',
        event: 'subagent_start',
        subagentId: resumedId,
        transcriptPath: resumedTranscript,
      });
      assert.equal(tracker.listWorkers().length, 1);
      tracker.refreshNow();
      assert.equal(tracker.listWorkers().length, 1);

      // Once .meta.json is freshly written (mtimeMs >= lastHookAt) with finished: true -> reaped!
      writeFileSync(
        resumedMeta,
        JSON.stringify({
          agentType: 'Explore',
          description: 'Resumed async audit',
          finished: true,
        }),
        'utf8',
      );
      const freshTime = new Date(baseNow + 2_000);
      utimesSync(resumedMeta, freshTime, freshTime);
      assert.equal(adapter.resolveMetadata?.(resumedEntry)?.finished, true);
      assert.equal(adapter.readActivity(resumedEntry).finished, true);
      tracker.refreshNow();
      assert.deepEqual(tracker.listWorkers(), []);
      tracker.stop();

      // Team-config reaping (ENOENT / member absent) remains unaffected by stale .meta.json mtimeMs
      const teamDir = join(claudeHome, 'teams', 'epsilon');
      const teamCfg = join(teamDir, 'config.json');
      mkdirSync(teamDir, { recursive: true });
      writeFileSync(
        teamCfg,
        JSON.stringify({
          name: 'epsilon',
          members: [{ agentId: 'eve@epsilon', name: 'eve', isActive: true }],
        }),
        'utf8',
      );
      const eveId = 'aeve-fedcba9876543210';
      const eveMeta = join(subagentsDir, `agent-${eveId}.meta.json`);
      writeFileSync(
        eveMeta,
        JSON.stringify({
          name: 'eve',
          teamName: 'epsilon',
          taskKind: 'in_process_teammate',
          finished: true,
        }),
        'utf8',
      );
      utimesSync(eveMeta, staleTime, staleTime);

      const eveEntry = makeTrackedEntry({
        id: `subagent:molly:${eveId}`,
        subagentId: eveId,
        transcriptPath: join(subagentsDir, `agent-${eveId}.jsonl`),
        name: 'eve',
        teamName: 'epsilon',
        isTeammate: true,
        startedAt: baseNow,
        lastHookAt: baseNow,
      });
      // Stale meta finished: true ignored while team member is present
      assert.notEqual(adapter.resolveMetadata?.(eveEntry)?.finished, true);
      // Deleting team config.json reaps immediately despite stale meta mtimeMs
      rmSync(teamCfg);
      assert.equal(adapter.resolveMetadata?.(eveEntry)?.finished, true);
      assert.equal(adapter.readActivity(eveEntry).finished, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reverse-scans multi-MB transcripts stuffed with 220 KB api-request-blob rows and recovers initial Prompt + recent steps (M1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-claude-m1-'));
    try {
      const subagentsDir = join(dir, 'projects', 'proj', 'sess', 'subagents');
      mkdirSync(subagentsDir, { recursive: true });
      const adapter = createClaudeSubagentAdapter({ claudeHomeDir: join(dir, 'claude-home') });

      const promptLine = `${JSON.stringify({
        type: 'user',
        timestamp: '2026-12-20T08:00:00Z',
        message: { role: 'user', content: 'Initial task: audit multi-MB JSONL handling — café ✓' },
      })}\n`;
      const noise220Kb = `${JSON.stringify({
        type: 'api-request-blob',
        blob: 'Z'.repeat(220 * 1024),
      })}\n`;
      // Single >300 KB tool_result spanning two 256 KB reverse-scan chunks + multibyte UTF-8 text
      const giantToolUse = `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T08:04:00Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [
            { type: 'tool_use', id: 'tu_big', name: 'Read', input: { file_path: '/repo/big.ts' } },
          ],
        },
      })}\n`;
      const giantToolResult = `${JSON.stringify({
        type: 'user',
        timestamp: '2026-12-20T08:04:01Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_big',
              content: `START-ümlaut-…-${'A'.repeat(300 * 1024)}-END`,
            },
          ],
        },
      })}\n`;
      const finalReply = `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T08:05:00Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Final summary after multi-MB api-request blobs.' }],
        },
      })}\n`;

      // Case 1: ~3 MB file (past old 512 KB cap, under 16 MB cap) + 300 KB row spanning chunks
      const medPath = join(subagentsDir, 'agent-med.jsonl');
      writeFileSync(
        medPath,
        promptLine + noise220Kb.repeat(12) + giantToolUse + giantToolResult + finalReply,
        'utf8',
      );
      const medEntry = makeTrackedEntry({ subagentId: 'med', transcriptPath: medPath });
      const medAct = adapter.readActivity(medEntry);
      assert.equal(medAct.activity, 'Read big.ts');
      assert.equal(medAct.model, 'claude-sonnet-4-6');

      const medRead = adapter.readTranscript(medEntry, 50);
      assert.equal(medRead.truncated, false);
      assert.equal(medRead.steps.length, 4);
      assert.equal(medRead.steps[0]?.label, 'Prompt');
      assert.equal(medRead.steps[0]?.text, 'Initial task: audit multi-MB JSONL handling — café ✓');
      assert.equal(medRead.steps[1]?.label, 'Read');
      assert.equal(medRead.steps[2]?.label, 'Read');
      assert.ok(medRead.steps[2]?.text.startsWith('START-ümlaut-…-'));
      assert.equal(medRead.steps[3]?.text, 'Final summary after multi-MB api-request blobs.');

      // Case 2: >16 MB file (exceeds 16 MB scan cap) still recovers initial Prompt from head + recent steps without duplicates
      const hugePath = join(subagentsDir, 'agent-huge.jsonl');
      writeFileSync(
        hugePath,
        promptLine + noise220Kb.repeat(76) + giantToolUse + finalReply,
        'utf8',
      );
      const hugeEntry = makeTrackedEntry({ subagentId: 'huge', transcriptPath: hugePath });
      const hugeRead = adapter.readTranscript(hugeEntry, 50);
      assert.equal(hugeRead.truncated, true);
      assert.equal(hugeRead.steps.length, 3);
      assert.equal(hugeRead.steps[0]?.label, 'Prompt');
      assert.equal(hugeRead.steps[0]?.text, 'Initial task: audit multi-MB JSONL handling — café ✓');
      assert.equal(hugeRead.steps[1]?.text, 'Read big.ts');
      assert.equal(hugeRead.steps[2]?.text, 'Final summary after multi-MB api-request blobs.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resources/claude-hook.mjs subagent isolation & routing', () => {
  it('isolates all subagent hooks from parent state/mail/session, respects --agent main thread, and handles synthetic prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-claude-hook-iso-'));
    try {
      const db = new HubDb(join(dir, 'test.db'));
      const hooksSock = join(dir, 'hooks.sock');
      const parentSession = '11111111-1111-4111-8111-111111111111';
      const parentTranscript = join(dir, 'projects', 'proj', `${parentSession}.jsonl`);

      let parentChanges = 0;
      const promptPreviews: Array<string | undefined> = [];
      const subagentEvents: HookPayload[] = [];
      const parentStops: Array<readonly string[]> = [];
      const sessionEnds: string[] = [];

      const hooks = new HookServer(hooksSock, db, {
        onAgentChanged: () => {
          parentChanges++;
        },
        onPromptSubmitted: (_agentId, info) => {
          promptPreviews.push(info?.promptPreview);
        },
        onSubagentEvent: (_agent, payload) => {
          subagentEvents.push(payload);
        },
        onParentStop: (_agentId, activeIds) => {
          parentStops.push(activeIds);
        },
        onSessionEnd: (agentId) => {
          sessionEnds.push(agentId);
        },
      });
      await hooks.start();

      const molly = db.reserveAgentSpawn({
        name: 'Molly',
        engine: 'claude',
        cwd: dir,
        sessionId: parentSession,
        model: 'claude-opus-4-6',
      });
      db.markSpawnRunning(molly.id, 4321);
      db.setAgentState(molly.id, 'idle', { atPrompt: true });
      db.sendMail({ fromId: 'bob', toId: molly.id, body: 'Keep unread for parent only' });

      // 1. Subagent lifecycle hooks NEVER touch parent state, model, session, or mail, and print empty stdout
      const rStart = await runClaudeHook(
        'SubagentStart',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'a730232206ad6e639',
          agent_type: 'Explore',
        },
        hooksSock,
        molly.id,
      );
      assert.equal(rStart.stdout, '');

      const rPre = await runClaudeHook(
        'PreToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'a730232206ad6e639',
          agent_type: 'Explore',
          tool_name: 'Read',
          tool_input: { file_path: '/repo/src/hub/server.ts' },
        },
        hooksSock,
        molly.id,
      );
      assert.equal(rPre.stdout, '');

      const rHandback = await runClaudeHook(
        'PreToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'a730232206ad6e639',
          agent_type: 'Explore',
          tool_name: 'SubagentHandback',
          tool_input: { message: 'Done' },
        },
        hooksSock,
        molly.id,
      );
      assert.equal(rHandback.stdout, '');

      const rPostFail = await runClaudeHook(
        'PostToolUseFailure',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'a730232206ad6e639',
          agent_type: 'Explore',
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
        },
        hooksSock,
        molly.id,
      );
      assert.equal(rPostFail.stdout, '');

      // M2: TeammateIdle WITHOUT agent_id is silently ignored (never mints synthetic alice@alpha ghost!)
      const rIdleNoId = await runClaudeHook(
        'TeammateIdle',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          teammate_name: 'alice',
          team_name: 'alpha',
        },
        hooksSock,
        molly.id,
      );
      assert.equal(rIdleNoId.stdout, '');

      // Real 2.1.334 TeammateIdle carries runtime agent_id (`a<name>-<16hex>`)
      const aliceRuntimeId = 'aalice-0123456789abcdef';
      const rIdle = await runClaudeHook(
        'TeammateIdle',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: aliceRuntimeId,
          teammate_name: 'alice',
          team_name: 'alpha',
        },
        hooksSock,
        molly.id,
      );
      assert.equal(rIdle.stdout, '');

      const rStopFailSub = await runClaudeHook(
        'StopFailure',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'a730232206ad6e639',
          agent_type: 'Explore',
          error: 'rate_limit',
        },
        hooksSock,
        molly.id,
      );
      assert.equal(rStopFailSub.stdout, '');

      const rStopSub = await runClaudeHook(
        'SubagentStop',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'a730232206ad6e639',
          agent_type: 'Explore',
          agent_transcript_path: join(
            dir,
            'projects',
            'proj',
            parentSession,
            'workflows',
            'agent-a730232206ad6e639.jsonl',
          ),
        },
        hooksSock,
        molly.id,
      );
      assert.equal(rStopSub.stdout, '');

      // Subagent SessionStart / SessionEnd / Notification / UserPromptSubmit / Stop are silently ignored
      for (const ignoredEv of [
        'SessionStart',
        'SessionEnd',
        'Notification',
        'UserPromptSubmit',
        'Stop',
      ]) {
        const res = await runClaudeHook(
          ignoredEv,
          {
            session_id: parentSession,
            transcript_path: parentTranscript,
            agent_id: 'a730232206ad6e639',
            notification_type: 'permission_prompt',
            prompt: 'should be ignored',
          },
          hooksSock,
          molly.id,
        );
        assert.equal(res.stdout, '');
      }

      // Unsafe agent_id with path traversal must NOT derive parent transcript path
      await runClaudeHook(
        'SubagentStart',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: '../evil',
        },
        hooksSock,
        molly.id,
      );

      // Parent is 100% untouched!
      assert.equal(parentChanges, 0);
      assert.deepEqual(sessionEnds, []);
      assert.equal(db.getAgent(molly.id)?.state, 'idle');
      assert.equal(db.getAgent(molly.id)?.atPrompt, true);
      assert.equal(db.getAgent(molly.id)?.model, 'claude-opus-4-6');
      assert.equal(db.unreadMailCount(molly.id), 1);

      const expectedDerived = join(
        dirname(parentTranscript),
        parentSession,
        'subagents',
        'agent-a730232206ad6e639.jsonl',
      );
      assert.equal(subagentEvents[0]?.event, 'subagent_start');
      assert.equal(subagentEvents[0]?.transcriptPath, expectedDerived);
      assert.equal(subagentEvents[0]?.subagentState, 'working');

      assert.equal(subagentEvents[1]?.event, 'subagent_activity');
      assert.equal(subagentEvents[1]?.tool, 'Read');
      assert.equal(subagentEvents[1]?.detail, 'server.ts');

      assert.equal(subagentEvents[2]?.event, 'subagent_activity');
      assert.equal(subagentEvents[2]?.tool, 'SubagentHandback');
      assert.equal(subagentEvents[2]?.detail, 'Handing back');

      assert.equal(subagentEvents[3]?.event, 'subagent_activity');
      assert.equal(subagentEvents[3]?.tool, 'Bash');

      assert.equal(subagentEvents[4]?.event, 'subagent_activity');
      assert.equal(subagentEvents[4]?.subagentId, aliceRuntimeId);
      assert.equal(subagentEvents[4]?.subagentState, 'waiting');
      assert.equal(subagentEvents[4]?.subagentName, 'alice');
      assert.equal(subagentEvents[4]?.subagentTeam, 'alpha');
      assert.equal(subagentEvents[4]?.subagentRole, 'teammate');
      assert.equal(subagentEvents[4]?.detail, 'Idle');
      assert.equal(
        subagentEvents[4]?.transcriptPath,
        join(
          dirname(parentTranscript),
          parentSession,
          'subagents',
          `agent-${aliceRuntimeId}.jsonl`,
        ),
      );

      assert.equal(subagentEvents[5]?.event, 'subagent_stop');
      assert.equal(subagentEvents[5]?.stopReason, 'error');
      assert.equal(subagentEvents[5]?.detail, 'rate_limit');

      assert.equal(subagentEvents[6]?.event, 'subagent_stop');
      assert.equal(subagentEvents[6]?.stopReason, 'normal');
      assert.ok(subagentEvents[6]?.transcriptPath?.includes('/workflows/'));

      // Unsafe ../evil had transcriptPath omitted (never fell back to parentTranscript!)
      assert.equal(subagentEvents[7]?.transcriptPath, undefined);

      // 2. Main-thread `--agent` session sets `agent_type` WITHOUT `agent_id` -> routes to parent!
      await runClaudeHook(
        'PreToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_type: 'code-reviewer',
          tool_name: 'Edit',
          tool_input: { file_path: '/repo/src/hub/hooks.ts' },
        },
        hooksSock,
        molly.id,
      );
      assert.equal(db.getAgent(molly.id)?.state, 'working');
      assert.equal(hooks.getActivity(molly.id), 'Edit hooks.ts');

      // 3. Synthetic `<agent-message ` and `<task-notification>` suppress promptPreview
      db.markUnreadMailRead(molly.id, 'test');
      await runClaudeHook(
        'UserPromptSubmit',
        {
          session_id: parentSession,
          prompt: '  <agent-message from="a730232206ad6e639">\n[Subagent hand-back] done',
        },
        hooksSock,
        molly.id,
      );
      await runClaudeHook(
        'UserPromptSubmit',
        {
          session_id: parentSession,
          prompt: '<task-notification>Task completed</task-notification>',
        },
        hooksSock,
        molly.id,
      );
      await runClaudeHook(
        'UserPromptSubmit',
        {
          session_id: parentSession,
          prompt: 'Check the build output',
        },
        hooksSock,
        molly.id,
      );
      assert.deepEqual(promptPreviews, [undefined, undefined, 'Check the build output']);

      // 4. Parent PostToolUse(Agent): B1 prefers agent_id/agentId over teammate_id, M5 reads agent_type (snake_case)
      subagentEvents.length = 0;
      const bobRuntimeId = 'abob-1122334455667788';
      await runClaudeHook(
        'PostToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          tool_name: 'Agent',
          tool_input: {
            description: 'Research teammates',
            subagent_type: 'fallback-role',
            isolation: 'worktree',
            model: 'sonnet',
          },
          tool_response: {
            status: 'teammate_spawned',
            agent_id: bobRuntimeId,
            agentId: bobRuntimeId,
            teammate_id: 'bob@alpha',
            agent_type: 'researcher',
            name: 'bob',
            team_name: 'alpha',
            resolvedModel: 'claude-sonnet-4-6',
          },
        },
        hooksSock,
        molly.id,
      );
      assert.equal(hooks.getActivity(molly.id), 'working…');
      assert.equal(subagentEvents.length, 1);
      assert.equal(subagentEvents[0]?.event, 'subagent_start');
      assert.equal(subagentEvents[0]?.subagentId, bobRuntimeId);
      assert.equal(subagentEvents[0]?.subagentName, 'bob');
      assert.equal(subagentEvents[0]?.subagentTeam, 'alpha');
      assert.equal(subagentEvents[0]?.subagentRole, 'researcher');
      assert.equal(subagentEvents[0]?.model, 'claude-sonnet-4-6');
      assert.equal(subagentEvents[0]?.subagentWorkspaceMode, 'worktree');

      // Split-pane fallback: teammate_id is used only when neither agent_id nor agentId is present
      subagentEvents.length = 0;
      await runClaudeHook(
        'PostToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          tool_name: 'Agent',
          tool_input: { subagent_type: 'reviewer' },
          tool_response: {
            status: 'teammate_spawned',
            teammate_id: 'split@alpha',
            name: 'split',
          },
        },
        hooksSock,
        molly.id,
      );
      assert.equal(subagentEvents.length, 1);
      assert.equal(subagentEvents[0]?.subagentId, 'split@alpha');
      assert.equal(subagentEvents[0]?.subagentTeam, 'alpha');
      assert.equal(subagentEvents[0]?.subagentRole, 'reviewer');

      subagentEvents.length = 0;
      await runClaudeHook(
        'PostToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          tool_name: 'Agent',
          tool_input: { isolation: 'worktree' },
          tool_response: {
            status: 'async_launched',
            agentId: 'bg1234567890',
            description: 'Background audit',
            agentType: 'Explore',
            resolvedModel: 'claude-haiku-5-5',
          },
        },
        hooksSock,
        molly.id,
      );
      assert.equal(subagentEvents.length, 1);
      assert.equal(subagentEvents[0]?.event, 'subagent_activity');
      assert.equal(subagentEvents[0]?.subagentId, 'bg1234567890');
      assert.equal(subagentEvents[0]?.subagentName, 'Background audit');
      assert.equal(subagentEvents[0]?.subagentRole, 'Explore');
      assert.equal(subagentEvents[0]?.model, 'claude-haiku-5-5');
      assert.equal(subagentEvents[0]?.subagentWorkspaceMode, 'worktree');

      // Completed Agent tool must NOT spawn a ghost drone
      subagentEvents.length = 0;
      await runClaudeHook(
        'PostToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          tool_name: 'Agent',
          tool_input: { description: 'Quick sync check' },
          tool_response: { status: 'completed', agentId: 'sync999' },
        },
        hooksSock,
        molly.id,
      );
      assert.equal(subagentEvents.length, 0);

      // 5. Parent Stop extracts activeSubagentIds (type === 'subagent' && status === 'running')
      await runClaudeHook(
        'Stop',
        {
          session_id: parentSession,
          last_assistant_message: 'Launched background work.',
          background_tasks: [
            { id: 'bg1234567890', type: 'subagent', status: 'running' },
            { id: 'bg-done', type: 'subagent', status: 'completed' },
            { id: 'shell-1', type: 'shell', status: 'running' },
          ],
        },
        hooksSock,
        molly.id,
      );
      assert.deepEqual(parentStops, [['bg1234567890']]);
      assert.equal(db.getAgent(molly.id)?.state, 'idle');

      // 6. Parent SessionEnd emits session_end and triggers onSessionEnd without altering agent state
      const rSessionEnd = await runClaudeHook(
        'SessionEnd',
        { session_id: parentSession },
        hooksSock,
        molly.id,
      );
      assert.equal(rSessionEnd.stdout, '');
      assert.deepEqual(sessionEnds, [molly.id]);
      assert.equal(db.getAgent(molly.id)?.state, 'idle');

      await hooks.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Claude subagents & teammates end-to-end through HubServer', () => {
  it('tracks subagents, teammates, TeammateIdle<->PreToolUse toggles, swarm.detail, and parent Stop orphan reaping with zero agents/ptyd rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-claude-hub-e2e-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const launchDir = join(dir, 'launch');
    const detachDir = join(dir, 'detach');
    const claudeHome = join(dir, 'claude-home');
    const parentSession = '22222222-2222-4222-8222-222222222222';
    const projectsDir = join(dir, 'projects', 'proj');
    const parentTranscript = join(projectsDir, `${parentSession}.jsonl`);
    const subagentsDir = join(projectsDir, parentSession, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    mkdirSync(join(claudeHome, 'teams', 'alpha'), { recursive: true });
    writeFileSync(
      join(claudeHome, 'teams', 'alpha', 'config.json'),
      JSON.stringify({
        name: 'alpha',
        members: [
          {
            agentId: 'alice@alpha',
            name: 'Alice',
            agentType: 'reviewer',
            model: 'claude-sonnet-4-6',
          },
        ],
      }),
      'utf8',
    );

    const ptyd = new PtydServer({ ptydSock, detachDir });
    const hub = new HubServer({
      dbPath,
      hubSock,
      hooksSock,
      ptydSock,
      launchDir,
      claudeHomeDir: claudeHome,
      swarmPollIntervalMs: 0,
      subagentShowDelayMs: 0,
      subagentParentStopGraceMs: 0,
    });
    const client = new NdjsonClient(hubSock);

    try {
      await ptyd.start();
      await hub.start();
      await client.connect();

      const molly = hub.db.reserveAgentSpawn({
        name: 'Molly',
        engine: 'claude',
        cwd: dir,
        sessionId: parentSession,
        model: 'claude-opus-4-6',
      });
      hub.db.markSpawnRunning(molly.id, 8888);
      hub.db.setAgentState(molly.id, 'idle', { atPrompt: true });

      // Seed subagent .meta.json + JSONL on disk
      const bgId = 'aa8e52b6ff9009e5b';
      const bgMeta = join(subagentsDir, `agent-${bgId}.meta.json`);
      const bgTranscript = join(subagentsDir, `agent-${bgId}.jsonl`);
      writeFileSync(
        bgMeta,
        JSON.stringify({
          agentType: 'Explore',
          description: 'Check Claude hooks',
          pickedEffortModel: 'claude-haiku-5-5',
          finished: false,
        }),
        'utf8',
      );
      writeFileSync(
        bgTranscript,
        [
          JSON.stringify({
            type: 'user',
            timestamp: '2026-12-20T08:05:00Z',
            message: { role: 'user', content: 'Check Claude hooks' },
          }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-20T08:05:01Z',
            message: {
              role: 'assistant',
              model: 'claude-haiku-5-5',
              content: [
                {
                  type: 'tool_use',
                  id: 'tu1',
                  name: 'SubagentHandback',
                  input: { message: 'Hooks look clean.' },
                },
              ],
            },
          }),
        ].join('\n'),
        'utf8',
      );

      // 1. Spawn background subagent + in-process teammate (B1: same resumable agent_id across PostToolUse + SubagentStart + PreToolUse + TeammateIdle -> ZERO duplicate drone!)
      const aliceRuntimeId = 'aalice-0123456789abcdef';
      await runClaudeHook(
        'SubagentStart',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: bgId,
          agent_type: 'Explore',
        },
        hooksSock,
        molly.id,
      );
      await runClaudeHook(
        'PostToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          tool_name: 'Agent',
          tool_input: { isolation: 'worktree', subagent_type: 'fallback' },
          tool_response: {
            status: 'teammate_spawned',
            agent_id: aliceRuntimeId,
            agentId: aliceRuntimeId,
            teammate_id: 'Alice@alpha',
            agent_type: 'reviewer',
            name: 'Alice',
            team_name: 'alpha',
            resolvedModel: 'claude-sonnet-4-6',
          },
        },
        hooksSock,
        molly.id,
      );
      await runClaudeHook(
        'SubagentStart',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: aliceRuntimeId,
          agent_type: 'reviewer',
        },
        hooksSock,
        molly.id,
      );

      let snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.agents.length, 1); // zero virtual agent rows!
      assert.equal(snap.swarmWorkers?.length, 2); // B1: NO duplicate Alice@alpha ghost!

      const bgWorker = snap.swarmWorkers?.find((w) => w.conversationId === bgId);
      const teamWorker = snap.swarmWorkers?.find((w) => w.conversationId === aliceRuntimeId);
      assert.ok(bgWorker);
      assert.ok(teamWorker);
      const aliceDroneIndex = teamWorker.droneIndex;
      assert.equal(bgWorker.name, 'Check Claude hooks');
      assert.equal(bgWorker.model, 'claude-haiku-5-5');
      assert.equal(bgWorker.activity, 'Handing back');
      assert.equal(bgWorker.phase, 'RUNNING');

      assert.equal(teamWorker.name, 'Alice');
      assert.equal(teamWorker.role, 'reviewer');
      assert.equal(teamWorker.workspaceMode, 'worktree');
      assert.equal(teamWorker.phase, 'RUNNING');

      // Inspect swarm.detail for both subagent and teammate
      const bgDetail = await client.call<SwarmWorkerDetail | null>('swarm.detail', {
        workerId: bgWorker.id,
      });
      assert.ok(bgDetail);
      assert.equal(bgDetail.swarmTitle, '');
      assert.equal(bgDetail.steps.length, 2);
      assert.equal(bgDetail.steps[1]?.label, 'Handback');
      assert.equal(bgDetail.steps[1]?.text, 'Hooks look clean.');

      // 2. B2: Per-turn [TeammateInit] Stop sets isActive: false + SubagentStop parks Alice in place
      //    (waiting / IDLE, same droneIndex), and subsequent TeammateIdle keeps the exact same drone!
      const alphaCfg = join(claudeHome, 'teams', 'alpha', 'config.json');
      writeFileSync(
        alphaCfg,
        JSON.stringify({
          name: 'alpha',
          members: [
            {
              agentId: 'alice@alpha',
              name: 'Alice',
              agentType: 'reviewer',
              model: 'claude-sonnet-4-6',
              isActive: false,
            },
          ],
        }),
        'utf8',
      );
      const idleTs = new Date(Date.now() + 1000);
      utimesSync(alphaCfg, idleTs, idleTs);
      await runClaudeHook(
        'SubagentStop',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: aliceRuntimeId,
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      let parkedAlice = snap.swarmWorkers?.find((w) => w.conversationId === aliceRuntimeId);
      assert.ok(parkedAlice);
      assert.equal(parkedAlice.droneIndex, aliceDroneIndex);
      assert.equal(parkedAlice.name, 'Alice');
      assert.equal(parkedAlice.state, 'waiting');
      assert.equal(parkedAlice.phase, 'IDLE');
      assert.equal(parkedAlice.activity, 'Idle');

      await runClaudeHook(
        'TeammateIdle',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: aliceRuntimeId,
          teammate_name: 'Alice',
          team_name: 'alpha',
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.swarmWorkers?.length, 2);
      parkedAlice = snap.swarmWorkers?.find((w) => w.conversationId === aliceRuntimeId);
      assert.equal(parkedAlice?.droneIndex, aliceDroneIndex);
      assert.equal(parkedAlice?.state, 'waiting');
      assert.equal(parkedAlice?.phase, 'IDLE');
      assert.equal(parkedAlice?.activity, 'Idle');

      const aliceDetail = await client.call<SwarmWorkerDetail | null>('swarm.detail', {
        workerId: teamWorker.id,
      });
      assert.equal(aliceDetail?.swarmTitle, 'Team alpha');

      // 3. R2: Busy implicit-team teammate (no PostToolUse/TeammateIdle yet, only SubagentStart + .meta.json)
      //    survives parent Stop even with parentStopGraceMs === 0 and suppresses `Team session-*` title (M4)!
      const implicitId = 'aphilosophy-b1-final-ce069f63f69ad805';
      const implicitTeamDir = join(claudeHome, 'teams', 'session-34b17d01');
      mkdirSync(implicitTeamDir, { recursive: true });
      writeFileSync(
        join(implicitTeamDir, 'config.json'),
        JSON.stringify({
          name: 'session-34b17d01',
          members: [
            {
              agentId: 'philosophy-b1-final@session-34b17d01',
              name: 'philosophy-b1-final',
              agentType: 'Explore',
            },
          ],
        }),
        'utf8',
      );
      writeFileSync(
        join(subagentsDir, `agent-${implicitId}.meta.json`),
        JSON.stringify({
          name: 'philosophy-b1-final',
          description: 'Long prompt description that should not become the nameplate',
          teamName: 'session-34b17d01',
          taskKind: 'in_process_teammate',
          agentType: 'Explore',
          worktreePath: '/tmp/wt-phil',
          spawnedWithWorktree: true,
        }),
        'utf8',
      );
      await runClaudeHook(
        'SubagentStart',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: implicitId,
          agent_type: 'Explore',
        },
        hooksSock,
        molly.id,
      );

      // Parent Stop with bgId active keeps bgId, parked Alice, AND busy implicit teammate
      await runClaudeHook(
        'Stop',
        {
          session_id: parentSession,
          last_assistant_message: 'Waiting for background explore.',
          background_tasks: [
            { id: bgId, type: 'subagent', status: 'running' },
            { id: 'rand-task-99', type: 'teammate', status: 'running' },
          ],
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.swarmWorkers?.length, 3);
      const implicitWorker = snap.swarmWorkers?.find((w) => w.conversationId === implicitId);
      assert.ok(implicitWorker);
      assert.equal(implicitWorker.name, 'philosophy-b1-final');
      assert.equal(implicitWorker.workspaceMode, 'worktree');
      const implicitDetail = await client.call<SwarmWorkerDetail | null>('swarm.detail', {
        workerId: implicitWorker.id,
      });
      assert.equal(implicitDetail?.swarmTitle, '');

      // 4. Mark bgMeta finished: true and fire parent Stop with empty background_tasks -> reaps bgId,
      //    preserves BOTH parked Alice and busy implicit teammate!
      writeFileSync(
        bgMeta,
        JSON.stringify({
          agentType: 'Explore',
          description: 'Check Claude hooks',
          pickedEffortModel: 'claude-haiku-5-5',
          finished: true,
        }),
        'utf8',
      );
      const later = new Date(Date.now() + 2000);
      utimesSync(bgMeta, later, later);
      await runClaudeHook(
        'Stop',
        {
          session_id: parentSession,
          last_assistant_message: 'All done.',
          background_tasks: [],
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.swarmWorkers?.length, 2);
      assert.equal(
        snap.swarmWorkers?.some((w) => w.conversationId === bgId),
        false,
      );
      assert.equal(
        snap.swarmWorkers?.some((w) => w.conversationId === aliceRuntimeId),
        true,
      );
      assert.equal(
        snap.swarmWorkers?.some((w) => w.conversationId === implicitId),
        true,
      );

      // 5. Teammate's next query sets isActive: true and PreToolUse flips back to working / RUNNING
      writeFileSync(
        alphaCfg,
        JSON.stringify({
          name: 'alpha',
          members: [
            {
              agentId: 'alice@alpha',
              name: 'Alice',
              agentType: 'reviewer',
              model: 'claude-sonnet-4-6',
              isActive: true,
            },
          ],
        }),
        'utf8',
      );
      const awakeTs = new Date(Date.now() + 3000);
      utimesSync(alphaCfg, awakeTs, awakeTs);
      await runClaudeHook(
        'PreToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: aliceRuntimeId,
          tool_name: 'Read',
          tool_input: { file_path: '/repo/src/hub/hooks.ts' },
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      const awakeAlice = snap.swarmWorkers?.find((w) => w.conversationId === aliceRuntimeId);
      assert.equal(awakeAlice?.state, 'working');
      assert.equal(awakeAlice?.phase, 'RUNNING');
      assert.equal(awakeAlice?.activity, 'Read hooks.ts');

      // 6. StopFailure hard-deletes implicit teammate immediately (B2)
      await runClaudeHook(
        'StopFailure',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: implicitId,
          error: 'rate_limit',
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.deepEqual(
        snap.swarmWorkers?.map((w) => w.conversationId),
        [aliceRuntimeId],
      );

      // 7. R1: Re-park Alice, delete teams/alpha/config.json, then Stop reaps parked Alice immediately!
      await runClaudeHook(
        'SubagentStop',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: aliceRuntimeId,
        },
        hooksSock,
        molly.id,
      );
      rmSync(join(claudeHome, 'teams', 'alpha', 'config.json'));
      await runClaudeHook(
        'Stop',
        {
          session_id: parentSession,
          last_assistant_message: 'Team shut down.',
          background_tasks: [],
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.deepEqual(snap.swarmWorkers, []);

      // 8. R1: SessionEnd and SessionStart(source: 'clear') immediately clear parked teammates
      await runClaudeHook(
        'SubagentStart',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: implicitId,
          agent_type: 'Explore',
        },
        hooksSock,
        molly.id,
      );
      await runClaudeHook(
        'SubagentStop',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: implicitId,
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.swarmWorkers?.length, 1);

      await runClaudeHook('SessionEnd', { session_id: parentSession }, hooksSock, molly.id);
      snap = await client.call<HubSnapshot>('snapshot');
      assert.deepEqual(snap.swarmWorkers, []);

      // Spawn and park again, then /clear (`SessionStart` with `source: 'clear'`) clears it immediately
      await runClaudeHook(
        'SubagentStart',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: implicitId,
          agent_type: 'Explore',
        },
        hooksSock,
        molly.id,
      );
      await runClaudeHook(
        'SubagentStop',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: implicitId,
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.swarmWorkers?.length, 1);

      await runClaudeHook(
        'SessionStart',
        { session_id: parentSession, source: 'clear' },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.deepEqual(snap.swarmWorkers, []);
    } finally {
      client.close();
      await hub.stop();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
