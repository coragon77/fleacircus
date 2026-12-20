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
import type { TrackedSubagentEntry } from '../src/hub/subagentTracker.js';
import { PtydServer } from '../src/ptyd/server.js';
import { NdjsonClient } from '../src/shared/protocol.js';
import type { HookPayload, HubSnapshot, SwarmWorkerDetail } from '../src/shared/types.js';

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

      // Teammate resolves friendly name, role, model, teamName from config.json via `@team` suffix
      const teammateEntry = makeTrackedEntry({
        id: 'subagent:molly:alice@alpha',
        subagentId: 'alice@alpha',
        transcriptPath: join(subagentsDir, 'agent-alice@alpha.jsonl'),
      });
      const teamMeta = adapter.resolveMetadata?.(teammateEntry);
      assert.ok(teamMeta);
      assert.equal(teamMeta.name, 'Alice');
      assert.equal(teamMeta.role, 'researcher');
      assert.equal(teamMeta.model, 'claude-sonnet-4-6');
      assert.equal(teamMeta.teamName, 'alpha');

      // Bounded 512 KB tail read truncates large noisy files while still parsing trailing entries
      const bigTranscript = join(subagentsDir, 'agent-big.jsonl');
      const noiseLine = `${JSON.stringify({ type: 'api-request-blob', blob: 'Z'.repeat(8192) })}\n`;
      const finalLine = `${JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Final summary after huge noise.' }],
        },
      })}\n`;
      writeFileSync(bigTranscript, noiseLine.repeat(75) + finalLine, 'utf8');
      const bigEntry = makeTrackedEntry({ subagentId: 'big', transcriptPath: bigTranscript });
      const bigRead = adapter.readTranscript(bigEntry, 100);
      assert.equal(bigRead.truncated, true);
      assert.equal(bigRead.steps.at(-1)?.text, 'Final summary after huge noise.');

      adapter.pruneCaches?.([]);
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

      const rIdle = await runClaudeHook(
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

      // Subagent SessionStart / Notification / UserPromptSubmit / Stop are silently ignored
      for (const ignoredEv of ['SessionStart', 'Notification', 'UserPromptSubmit', 'Stop']) {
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
      assert.equal(subagentEvents[4]?.subagentId, 'alice@alpha');
      assert.equal(subagentEvents[4]?.subagentState, 'waiting');
      assert.equal(subagentEvents[4]?.subagentName, 'alice');
      assert.equal(subagentEvents[4]?.subagentTeam, 'alpha');
      assert.equal(subagentEvents[4]?.subagentRole, 'teammate');
      assert.equal(subagentEvents[4]?.detail, 'Idle');
      assert.equal(
        subagentEvents[4]?.transcriptPath,
        join(dirname(parentTranscript), parentSession, 'subagents', 'agent-alice@alpha.jsonl'),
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

      // 4. Parent PostToolUse(Agent) emits extra subagent_start/subagent_activity for teammate_spawned & async_launched
      subagentEvents.length = 0;
      await runClaudeHook(
        'PostToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          tool_name: 'Agent',
          tool_input: {
            description: 'Research teammates',
            subagent_type: 'researcher',
            isolation: 'worktree',
            model: 'sonnet',
          },
          tool_response: {
            status: 'teammate_spawned',
            teammate_id: 'bob@alpha',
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
      assert.equal(subagentEvents[0]?.subagentId, 'bob@alpha');
      assert.equal(subagentEvents[0]?.subagentName, 'bob');
      assert.equal(subagentEvents[0]?.subagentTeam, 'alpha');
      assert.equal(subagentEvents[0]?.subagentRole, 'researcher');
      assert.equal(subagentEvents[0]?.model, 'claude-sonnet-4-6');
      assert.equal(subagentEvents[0]?.subagentWorkspaceMode, 'worktree');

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

      // 1. Spawn background subagent + teammate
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
          tool_input: { isolation: 'worktree', subagent_type: 'reviewer' },
          tool_response: {
            status: 'teammate_spawned',
            teammate_id: 'alice@alpha',
            name: 'Alice',
            team_name: 'alpha',
            resolvedModel: 'claude-sonnet-4-6',
          },
        },
        hooksSock,
        molly.id,
      );

      let snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.agents.length, 1); // zero virtual agent rows!
      assert.equal(snap.swarmWorkers?.length, 2);

      const bgWorker = snap.swarmWorkers?.find((w) => w.conversationId === bgId);
      const teamWorker = snap.swarmWorkers?.find((w) => w.conversationId === 'alice@alpha');
      assert.ok(bgWorker);
      assert.ok(teamWorker);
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

      // 2. Teammate parks via TeammateIdle -> state 'waiting', phase 'IDLE', activity 'Idle', team title
      await runClaudeHook(
        'TeammateIdle',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'alice@alpha',
          teammate_name: 'Alice',
          team_name: 'alpha',
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      const parkedAlice = snap.swarmWorkers?.find((w) => w.conversationId === 'alice@alpha');
      assert.equal(parkedAlice?.state, 'waiting');
      assert.equal(parkedAlice?.phase, 'IDLE');
      assert.equal(parkedAlice?.activity, 'Idle');

      const aliceDetail = await client.call<SwarmWorkerDetail | null>('swarm.detail', {
        workerId: teamWorker.id,
      });
      assert.equal(aliceDetail?.swarmTitle, 'Team alpha');

      // 3. Parent Stop with bgId active keeps bgId AND parked Alice
      await runClaudeHook(
        'Stop',
        {
          session_id: parentSession,
          last_assistant_message: 'Waiting for background explore.',
          background_tasks: [{ id: bgId, type: 'subagent', status: 'running' }],
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      assert.equal(snap.swarmWorkers?.length, 2);

      // 4. Mark bgMeta finished: true and fire parent Stop with empty background_tasks -> reaps bgId, preserves parked Alice!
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
      assert.equal(snap.swarmWorkers?.length, 1);
      assert.equal(snap.swarmWorkers?.[0]?.conversationId, 'alice@alpha');
      assert.equal(snap.agents[0]?.backgroundActive, false);

      // 5. Teammate wakes via PreToolUse -> flips back to working / RUNNING
      await runClaudeHook(
        'PreToolUse',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'alice@alpha',
          tool_name: 'Read',
          tool_input: { file_path: '/repo/src/hub/hooks.ts' },
        },
        hooksSock,
        molly.id,
      );
      snap = await client.call<HubSnapshot>('snapshot');
      const awakeAlice = snap.swarmWorkers?.[0];
      assert.equal(awakeAlice?.state, 'working');
      assert.equal(awakeAlice?.phase, 'RUNNING');
      assert.equal(awakeAlice?.activity, 'Read hooks.ts');

      // 6. SubagentStop removes Alice cleanly
      await runClaudeHook(
        'SubagentStop',
        {
          session_id: parentSession,
          transcript_path: parentTranscript,
          agent_id: 'alice@alpha',
        },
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
