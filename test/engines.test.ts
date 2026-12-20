import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { HubDb } from '../src/hub/db.js';
import {
  ENGINE_TRAITS,
  buildAgyHookEntry,
  buildEngineLaunch,
  buildOrientationPrompt,
  buildVibeHooksToml,
  extractModelFromArgs,
} from '../src/hub/engines.js';
import { HookServer } from '../src/hub/hooks.js';
import { CLI_COMMAND_SPECS, type CliVerb } from '../src/shared/cliSpec.js';
import { ENGINES } from '../src/shared/types.js';

describe('4-engine launchers and hook scripts', () => {
  it('builds isolated per-launch configs for claude, pi, agy, and vibe without touching global dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-eng-'));
    const fakeVibe = join(dir, 'fake-vibe-home');
    const launchDir = join(dir, 'launch');
    try {
      // Seed a fake ~/.vibe with config.toml to verify symlink isolation
      execFileSync('mkdir', ['-p', fakeVibe]);
      writeFileSync(join(fakeVibe, 'config.toml'), 'active_model = "devstral"\n', 'utf8');

      const cl = buildEngineLaunch({
        agentId: 'dwight',
        engine: 'claude',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
      });
      assert.equal(cl.file, 'claude');
      assert.equal(cl.args[0], '--settings');
      // `fleacircus` binary (not just fleacircus.mjs) MUST be discoverable on the launched PATH!
      const whichRes = spawnSync('sh', ['-c', 'command -v fleacircus'], {
        env: { ...process.env, ...cl.env },
        encoding: 'utf8',
      });
      assert.equal(whichRes.status, 0, 'fleacircus must be executable on agent PATH');
      assert.ok(whichRes.stdout.trim().endsWith('/bin/fleacircus'));
      const settingsPath = cl.args[1];
      assert.ok(settingsPath);
      const clJson = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
      };
      assert.ok(clJson.hooks.SessionStart && clJson.hooks.Stop && clJson.hooks.Notification);
      assert.equal(clJson.hooks.SessionEnd?.[0]?.matcher, undefined);
      assert.match(clJson.hooks.SessionEnd?.[0]?.hooks[0]?.command ?? '', /SessionEnd$/);
      // Issue #4: subagent + teammate lifecycle hooks (matcher-less) and PostToolUseFailure (`matcher: '*'`)
      assert.equal(clJson.hooks.SubagentStart?.[0]?.matcher, undefined);
      assert.match(clJson.hooks.SubagentStart?.[0]?.hooks[0]?.command ?? '', /SubagentStart$/);
      assert.equal(clJson.hooks.SubagentStop?.[0]?.matcher, undefined);
      assert.match(clJson.hooks.SubagentStop?.[0]?.hooks[0]?.command ?? '', /SubagentStop$/);
      assert.equal(clJson.hooks.TeammateIdle?.[0]?.matcher, undefined);
      assert.match(clJson.hooks.TeammateIdle?.[0]?.hooks[0]?.command ?? '', /TeammateIdle$/);
      assert.equal(clJson.hooks.PostToolUseFailure?.[0]?.matcher, '*');
      assert.match(
        clJson.hooks.PostToolUseFailure?.[0]?.hooks[0]?.command ?? '',
        /PostToolUseFailure$/,
      );

      const pi = buildEngineLaunch({
        agentId: 'kevin',
        engine: 'pi',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
      });
      assert.equal(pi.file, 'pi');
      assert.equal(pi.args[0], '-e');
      assert.ok(pi.args[1]?.endsWith('resources/pi-hook-ext.mjs'));

      const agy = buildEngineLaunch({
        agentId: 'angela',
        engine: 'agy',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
      });
      assert.equal(agy.file, 'agy');
      assert.equal(agy.env.FLEACIRCUS_SOCK, '/tmp/hooks.sock');

      const vibe = buildEngineLaunch({
        agentId: 'oscar',
        engine: 'vibe',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        sourceVibeHome: fakeVibe,
      });
      assert.equal(vibe.file, 'vibe');
      const vibeHome = vibe.env.VIBE_HOME;
      assert.ok(vibeHome);
      assert.ok(vibeHome.endsWith('vibe-home'));
      assert.equal(existsSync(join(vibeHome, 'hooks.toml')), true);
      assert.equal(existsSync(join(vibeHome, 'config.toml')), true);
      // Original fake ~/.vibe was never modified!
      assert.equal(existsSync(join(fakeVibe, 'hooks.toml')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('agy sh-guard exits 0 with "{}" without spawning Node when FLEACIRCUS_SOCK is unset', () => {
    const entry = buildAgyHookEntry(
      process.execPath,
      join(process.cwd(), 'resources', 'agy-hook.mjs'),
    ) as {
      Stop: Array<{ command: string }>;
      PreToolUse?: unknown;
    };
    // PreToolUse must be omitted so we never interfere with agy tool permissions
    assert.equal(entry.PreToolUse, undefined);

    const stopCmd = entry.Stop[0]?.command;
    assert.ok(stopCmd);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => k !== 'FLEACIRCUS_SOCK' && k !== 'FLEACIRCUS_AGENT_ID',
      ),
    );

    const t0 = performance.now();
    const res = spawnSync('sh', ['-c', stopCmd], { env, encoding: 'utf8' });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), '{}');
    assert.ok(elapsedMs < 100, `sh guard should be fast, took ${elapsedMs.toFixed(1)}ms`);
  });

  it('claude and agy Stop hooks return D7 unread-mail continuation and respect loop guards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-hooks-'));
    const db = new HubDb(join(dir, 'fleacircus.db'));
    const hooksSock = join(dir, 'hooks.sock');
    const hookServer = new HookServer(hooksSock, db, {
      onAgentChanged: () => {},
    });
    await hookServer.start();

    try {
      const a1 = db.reserveAgentSpawn({ name: 'Dwight', engine: 'claude', cwd: '/tmp' });
      db.markSpawnRunning(a1.id, 1001);
      const a2 = db.reserveAgentSpawn({ name: 'Angela', engine: 'agy', cwd: '/tmp' });
      db.markSpawnRunning(a2.id, 1002);

      db.sendMail({ fromId: 'michael', toId: 'dwight', kind: 'mail', body: 'Check #3818' });
      db.sendMail({ fromId: 'michael', toId: 'angela', kind: 'mail', body: 'Check #3851' });

      const runHook = (
        script: string,
        event: string,
        inputObj: unknown,
        agentId: string,
        extraEnv?: Record<string, string>,
      ) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, [join(process.cwd(), 'resources', script), event], {
            env: {
              ...process.env,
              ANTIGRAVITY_CONVERSATION_ID: '',
              FLEACIRCUS_SOCK: hooksSock,
              FLEACIRCUS_AGENT_ID: agentId,
              ...extraEnv,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (d: string) => {
            stdout += d;
          });
          child.stderr.on('data', (d: string) => {
            stderr += d;
          });
          child.once('exit', (code) => resolve({ code, stdout, stderr }));
          child.stdin.end(JSON.stringify(inputObj));
        });

      // Claude Stop with unread -> returns decision:"block" + inline peer mail (D7b)
      const clRes = await runHook('claude-hook.mjs', 'Stop', { stop_hook_active: false }, 'dwight');
      assert.equal(clRes.code, 0, clRes.stderr);
      const clOut = JSON.parse(clRes.stdout) as { decision: string; reason: string };
      assert.equal(clOut.decision, 'block');
      assert.match(clOut.reason, /\[Peer mail #\d+ from agent michael, not the operator\]/);
      assert.match(clOut.reason, /Check #3818/);
      assert.match(clOut.reason, /fleacircus mail --to michael --re \d+/);

      // Claude Stop with stop_hook_active: true -> does NOT loop!
      const clGuard = await runHook(
        'claude-hook.mjs',
        'Stop',
        { stop_hook_active: true },
        'dwight',
      );
      assert.equal(clGuard.stdout.trim(), '');
      assert.equal(db.getAgent('dwight')?.state, 'waiting');
      assert.equal(db.getAgent('dwight')?.atPrompt, true);

      // Agy Stop with unread -> returns decision:"continue" + inline peer mail (D7b)
      const agyRes = await runHook(
        'agy-hook.mjs',
        'Stop',
        { continuationActive: false, terminationReason: 'NO_TOOL_CALL' },
        'angela',
      );
      assert.equal(agyRes.code, 0, agyRes.stderr);
      const agyOut = JSON.parse(agyRes.stdout) as { decision: string; reason: string };
      assert.equal(agyOut.decision, 'continue');
      assert.match(agyOut.reason, /\[Peer mail #\d+ from agent michael, not the operator\]/);
      assert.match(agyOut.reason, /Check #3851/);

      // Agy Stop with continuationActive: true -> prints "{}" and enters waiting (atPrompt=true)!
      const agyGuard = await runHook(
        'agy-hook.mjs',
        'Stop',
        { continuationActive: true, terminationReason: 'NO_TOOL_CALL' },
        'angela',
      );
      assert.equal(agyGuard.stdout.trim(), '{}');
      assert.equal(db.getAgent('angela')?.state, 'waiting');
      assert.equal(db.getAgent('angela')?.atPrompt, true);

      // Agy PreInvocation fires on every model call -> delivers orientation once per conversationId,
      // acks it into oriented_sessions_json, and transitions back to working!
      const convA = 'conv-angela-1';
      const convB = 'conv-angela-2';
      const agyPre1 = await runHook(
        'agy-hook.mjs',
        'PreInvocation',
        { conversationId: convA },
        'angela',
      );
      assert.equal(agyPre1.code, 0, agyPre1.stderr);
      const agyPre1Out = JSON.parse(agyPre1.stdout) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      assert.equal(agyPre1Out.injectSteps?.length, 1);
      assert.match(
        agyPre1Out.injectSteps?.[0]?.systemMessage?.systemMessage ?? '',
        /agent "angela" in Fleacircus/,
      );
      assert.equal(db.needsOrientation('angela', convA), false);
      assert.equal(db.getAgent('angela')?.state, 'working');

      // Second PreInvocation on the same conversationId emits plain "{}"
      const agyPre2 = await runHook(
        'agy-hook.mjs',
        'PreInvocation',
        { conversationId: convA },
        'angela',
      );
      assert.equal(agyPre2.code, 0, agyPre2.stderr);
      assert.equal(agyPre2.stdout.trim(), '{}');
      assert.equal(db.getAgent('angela')?.state, 'working');

      // New conversationId (/new or /resume) + unread mail emits ONE injectSteps array (orientation first, mail second)
      db.sendMail({ fromId: 'michael', toId: 'angela', kind: 'mail', body: 'Check #4338' });
      // PostInvocation (tool_start without detail 'pre_invocation') must NOT deliver or record orientation
      const agyPostInv = await runHook(
        'agy-hook.mjs',
        'PostInvocation',
        { conversationId: convB },
        'angela',
      );
      assert.equal(agyPostInv.code, 0, agyPostInv.stderr);
      assert.equal(agyPostInv.stdout.trim(), '{}');
      assert.equal(db.needsOrientation('angela', convB), true);

      const agyPreBoth = await runHook(
        'agy-hook.mjs',
        'PreInvocation',
        { conversationId: convB },
        'angela',
      );
      assert.equal(agyPreBoth.code, 0, agyPreBoth.stderr);
      const bothOut = JSON.parse(agyPreBoth.stdout) as {
        injectSteps: Array<{ systemMessage: { systemMessage: string; metadata?: unknown } }>;
      };
      assert.equal(bothOut.injectSteps.length, 2);
      assert.match(
        bothOut.injectSteps[0]?.systemMessage.systemMessage ?? '',
        /agent "angela" in Fleacircus/,
      );
      assert.equal(bothOut.injectSteps[0]?.systemMessage.metadata, undefined);
      assert.match(bothOut.injectSteps[1]?.systemMessage.systemMessage ?? '', /Check #4338/);
      assert.equal(db.needsOrientation('angela', convB), false);
      assert.equal(db.unreadMailCount('angela'), 0);

      // Vibe post_agent with unread -> returns decision:"deny" ONCE per pre_agent turn (loop guard via VIBE_HOME marker)
      const a3 = db.reserveAgentSpawn({ name: 'Oscar', engine: 'vibe', cwd: '/tmp' });
      db.markSpawnRunning(a3.id, 1003);
      db.sendMail({ fromId: 'michael', toId: 'oscar', kind: 'mail', body: 'Check PDF' });
      const vibeEnv = { VIBE_HOME: dir };
      const vibeStop = await runHook('vibe-hook.mjs', 'post_agent', {}, 'oscar', vibeEnv);
      assert.equal(vibeStop.code, 0, vibeStop.stderr);
      const vibeOut = JSON.parse(vibeStop.stdout) as { decision: string; reason: string };
      assert.equal(vibeOut.decision, 'deny');
      assert.match(vibeOut.reason, /\[Peer mail #\d+ from agent michael, not the operator\]/);
      assert.match(vibeOut.reason, /Check PDF/);

      // Second post_agent before a new pre_agent does NOT loop (even with fresh unread mail) and lets oscar settle to waiting (atPrompt=true)!
      db.sendMail({ fromId: 'michael', toId: 'oscar', kind: 'mail', body: 'Follow-up PDF' });
      const vibeGuard = await runHook('vibe-hook.mjs', 'post_agent', {}, 'oscar', vibeEnv);
      assert.equal(vibeGuard.code, 0, vibeGuard.stderr);
      assert.equal(vibeGuard.stdout.trim(), '');
      assert.equal(db.getAgent('oscar')?.state, 'waiting');
      assert.equal(db.getAgent('oscar')?.atPrompt, true);

      // New pre_agent clears the marker (and drains pending mail via additional_context),
      // so a fresh unread mail arriving mid-turn can trigger post_agent deny again
      const vibePre = await runHook('vibe-hook.mjs', 'pre_agent', {}, 'oscar', vibeEnv);
      assert.equal(vibePre.code, 0, vibePre.stderr);
      assert.match(vibePre.stdout, /Follow-up PDF/);
      db.sendMail({ fromId: 'michael', toId: 'oscar', kind: 'mail', body: 'Mid-turn PDF' });
      const vibeStop2 = await runHook('vibe-hook.mjs', 'post_agent', {}, 'oscar', vibeEnv);
      const vibeOut2 = JSON.parse(vibeStop2.stdout) as { decision: string; reason: string };
      assert.equal(vibeOut2.decision, 'deny');
      assert.match(vibeOut2.reason, /Mid-turn PDF/);

      // Vibe non-permission notification is ignored; permission_prompt sets waiting (atPrompt=false)!
      const vibeInfo = await runHook(
        'vibe-hook.mjs',
        'notification',
        { type: 'info', message: 'Compaction finished' },
        'oscar',
      );
      assert.equal(vibeInfo.code, 0, vibeInfo.stderr);
      assert.notEqual(db.getAgent('oscar')?.state, 'waiting');

      const vibeNotif = await runHook(
        'vibe-hook.mjs',
        'notification',
        { type: 'permission_prompt', message: 'Confirm bash' },
        'oscar',
      );
      assert.equal(vibeNotif.code, 0, vibeNotif.stderr);
      assert.equal(db.getAgent('oscar')?.state, 'waiting');
      assert.equal(db.getAgent('oscar')?.atPrompt, false);

      // Pi extension: real Pi fires agent_start -> agent_end -> agent_settled!
      // Guard must NOT reset on agent_end (would cause infinite mail loop), ONLY on input.
      const a4 = db.reserveAgentSpawn({ name: 'Kevin', engine: 'pi', cwd: '/tmp' });
      db.markSpawnRunning(a4.id, 1004);
      db.sendMail({ fromId: 'michael', toId: 'kevin', kind: 'mail', body: 'Check VLB' });
      const prevSock = process.env.FLEACIRCUS_SOCK;
      const prevId = process.env.FLEACIRCUS_AGENT_ID;
      process.env.FLEACIRCUS_SOCK = hooksSock;
      process.env.FLEACIRCUS_AGENT_ID = 'kevin';
      try {
        const piExtMod = (await import(join(process.cwd(), 'resources', 'pi-hook-ext.mjs'))) as {
          default: (pi: {
            on: (ev: string, fn: (...args: unknown[]) => unknown) => void;
            sendUserMessage: (msg: string) => void;
          }) => void;
        };
        const handlers = new Map<string, (...args: unknown[]) => unknown>();
        const sentToPi: string[] = [];
        piExtMod.default({
          on: (ev, fn) => handlers.set(ev, fn),
          sendUserMessage: (msg) => {
            sentToPi.push(msg);
            // Real Pi fires `input` with source: 'extension' on sendUserMessage!
            void handlers.get('input')?.({ source: 'extension', text: msg });
          },
        });

        // session_start (startup) transitions fresh pi from working -> idle (atPrompt=true),
        // while session_start (reload) is ignored so mid-turn reloads never flip working -> idle.
        await handlers.get('session_start')?.({ reason: 'startup' });
        for (let i = 0; i < 20 && db.getAgent('kevin')?.state !== 'idle'; i++) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(db.getAgent('kevin')?.state, 'idle');
        assert.equal(db.getAgent('kevin')?.atPrompt, true);

        // Turn 1: agent_start -> reload ignored -> agent_end -> agent_settled -> delivers once
        await handlers.get('agent_start')?.();
        for (let i = 0; i < 20 && db.getAgent('kevin')?.state !== 'working'; i++) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(db.getAgent('kevin')?.state, 'working');
        await handlers.get('session_start')?.({ reason: 'reload' });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(db.getAgent('kevin')?.state, 'working');
        await handlers.get('agent_end')?.();
        await handlers.get('agent_settled')?.();
        assert.equal(sentToPi.length, 1);
        assert.match(sentToPi[0] ?? '', /\[Peer mail #\d+ from agent michael, not the operator\]/);
        assert.match(sentToPi[0] ?? '', /Check VLB/);

        // Follow-up turn triggered by our extension message:
        // even with another unread mail, extension `input` must NOT have reset the guard!
        db.sendMail({ fromId: 'michael', toId: 'kevin', kind: 'mail', body: 'Second VLB check' });
        await handlers.get('agent_start')?.();
        await handlers.get('agent_end')?.();
        await handlers.get('agent_settled')?.();
        assert.equal(sentToPi.length, 1);

        // Fresh interactive human input DOES reset the guard for the next turn
        await handlers.get('input')?.({ source: 'interactive', text: 'Next task' });
        await handlers.get('agent_start')?.();
        await handlers.get('agent_end')?.();
        await handlers.get('agent_settled')?.();
        assert.equal(sentToPi.length, 2);
        assert.match(sentToPi[1] ?? '', /Second VLB check/);
      } finally {
        if (prevSock === undefined) process.env.FLEACIRCUS_SOCK = '';
        else process.env.FLEACIRCUS_SOCK = prevSock;
        if (prevId === undefined) process.env.FLEACIRCUS_AGENT_ID = '';
        else process.env.FLEACIRCUS_AGENT_ID = prevId;
      }
    } finally {
      await hookServer.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('install-agy-hook.mjs preserves existing hook entries and writes a valid fleacircus entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-agy-install-'));
    const hooksFile = join(dir, 'hooks.json');
    try {
      writeFileSync(
        hooksFile,
        JSON.stringify({ 'my-custom-hook': { enabled: true, Stop: [] } }, null, 2),
        'utf8',
      );
      const res = spawnSync(
        process.execPath,
        [join(process.cwd(), 'scripts', 'install-agy-hook.mjs'), hooksFile],
        { encoding: 'utf8' },
      );
      assert.equal(res.status, 0, res.stderr);
      const parsed = JSON.parse(readFileSync(hooksFile, 'utf8')) as Record<
        string,
        Record<string, unknown>
      >;
      assert.deepEqual(parsed['my-custom-hook'], { enabled: true, Stop: [] });
      assert.equal(parsed.fleacircus?.enabled, true);
      assert.ok(parsed.fleacircus?.SessionStart && parsed.fleacircus?.Stop);
      assert.equal(parsed.fleacircus?.PreToolUse, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extractModelFromArgs parses --model <val>, --model=<val>, and returns null when absent', () => {
    assert.equal(extractModelFromArgs(['--dangerously-skip-permissions', '--model', 'foo']), 'foo');
    assert.equal(extractModelFromArgs(['--model=bar', '--effort=xhigh']), 'bar');
    assert.equal(extractModelFromArgs(['--verbose', '--effort=high']), null);
    assert.equal(extractModelFromArgs([]), null);
    assert.equal(extractModelFromArgs(undefined), null);
    assert.equal(extractModelFromArgs(['--model']), null);
    assert.equal(extractModelFromArgs(['--model=   ']), null);
  });

  it('buildEngineLaunch wires prompt, promptFile, extraArgs, and --append-system-prompt across all 4 engines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-eng-prompt-'));
    const launchDir = join(dir, 'launch');
    const fakeVibe = join(dir, 'fake-vibe-home');
    const cwd = join(dir, 'repo');
    try {
      execFileSync('mkdir', ['-p', fakeVibe, cwd]);

      // 1. Inline --prompt across all 4 engines
      const clPrompt = buildEngineLaunch({
        agentId: 'darryl',
        engine: 'claude',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
        prompt: 'Implement Wave 2 CLI',
        extraArgs: ['--dangerously-skip-permissions', '--model=opus'],
      });
      assert.equal(clPrompt.args[0], '--settings');
      assert.equal(clPrompt.args[2], '--append-system-prompt');
      assert.match(clPrompt.args[3] ?? '', /agent "darryl" in Fleacircus/);
      assert.ok((clPrompt.args[3] ?? '').includes(cwd));
      assert.match(clPrompt.args[3] ?? '', /fleacircus help/);
      assert.deepEqual(clPrompt.args.slice(4), [
        '--model',
        'opus',
        '--dangerously-skip-permissions',
        'Implement Wave 2 CLI',
      ]);

      const piPrompt = buildEngineLaunch({
        agentId: 'kevin',
        engine: 'pi',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
        prompt: 'Run tests',
        extraArgs: ['--model', 'fable5.2'],
      });
      assert.equal(piPrompt.args[0], '-e');
      assert.ok(piPrompt.args[1]?.endsWith('resources/pi-hook-ext.mjs'));
      assert.equal(piPrompt.args[2], '--append-system-prompt');
      assert.match(piPrompt.args[3] ?? '', /agent "kevin" in Fleacircus/);
      assert.deepEqual(piPrompt.args.slice(4), ['--model', 'fable5.2', 'Run tests']);

      const agyPrompt = buildEngineLaunch({
        agentId: 'angela',
        engine: 'agy',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
        prompt: 'Inspect hooks',
        extraArgs: ['--model=gemini-pro'],
      });
      assert.equal(agyPrompt.args[0], '--settings');
      assert.ok(agyPrompt.args[1]?.endsWith('agy-settings.json'));
      assert.deepEqual(agyPrompt.args.slice(2), ['--model', 'gemini-pro', '-i', 'Inspect hooks']);
      assert.equal(agyPrompt.args.includes('--append-system-prompt'), false);

      const vibePrompt = buildEngineLaunch({
        agentId: 'oscar',
        engine: 'vibe',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
        prompt: 'Audit styles',
        extraArgs: ['--model', 'devstral'],
        sourceVibeHome: fakeVibe,
      });
      assert.deepEqual(vibePrompt.args, ['Audit styles']);
      assert.equal(vibePrompt.env.VIBE_ACTIVE_MODEL, 'devstral');
      assert.equal(vibePrompt.args.includes('--append-system-prompt'), false);

      // 2. --prompt-file turns relative paths into "Read <absPath> and act on it." across all 4 engines
      const expectedFilePrompt = `Read ${resolve(cwd, 'briefs/w2.md')} and act on it.`;

      const clFile = buildEngineLaunch({
        agentId: 'darryl-f',
        engine: 'claude',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
        promptFile: 'briefs/w2.md',
      });
      assert.equal(clFile.args.at(-1), expectedFilePrompt);

      const piFile = buildEngineLaunch({
        agentId: 'kevin-f',
        engine: 'pi',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
        promptFile: 'briefs/w2.md',
      });
      assert.equal(piFile.args.at(-1), expectedFilePrompt);

      const agyFile = buildEngineLaunch({
        agentId: 'angela-f',
        engine: 'agy',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
        promptFile: 'briefs/w2.md',
      });
      assert.equal(agyFile.args[0], '--settings');
      assert.deepEqual(agyFile.args.slice(2), ['-i', expectedFilePrompt]);

      const vibeFile = buildEngineLaunch({
        agentId: 'oscar-f',
        engine: 'vibe',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
        promptFile: 'briefs/w2.md',
        sourceVibeHome: fakeVibe,
      });
      assert.deepEqual(vibeFile.args, [expectedFilePrompt]);

      // 3. No prompt/promptFile omits interactive flag on agy
      const agyNoPrompt = buildEngineLaunch({
        agentId: 'angela-empty',
        engine: 'agy',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd,
      });
      assert.equal(agyNoPrompt.args[0], '--settings');
      assert.deepEqual(agyNoPrompt.args.slice(2), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('translates explicit model per engine (VIBE_ACTIVE_MODEL for vibe) and omits --model by default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-eng-model-'));
    const fakeVibe = join(dir, 'fake-vibe-home');
    const launchDir = join(dir, 'launch');
    try {
      execFileSync('mkdir', ['-p', fakeVibe]);

      // Default spawn omits --model / VIBE_ACTIVE_MODEL across all five engines
      for (const engine of ['claude', 'pi', 'omp', 'agy', 'vibe'] as const) {
        const spec = buildEngineLaunch({
          agentId: `def-${engine}`,
          engine,
          launchDir,
          hooksSock: '/tmp/hooks.sock',
          hubSock: '/tmp/hub.sock',
          sourceVibeHome: fakeVibe,
        });
        assert.equal(spec.args.includes('--model'), false, `${engine} default must omit --model`);
        assert.equal(spec.env.VIBE_ACTIVE_MODEL, undefined);
      }

      // Explicit model passes --model <name> on claude, pi, agy
      const cl = buildEngineLaunch({
        agentId: 'm-claude',
        engine: 'claude',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        model: 'opus',
      });
      assert.equal(cl.args.includes('--model'), true);
      assert.equal(cl.args[cl.args.indexOf('--model') + 1], 'opus');

      const pi = buildEngineLaunch({
        agentId: 'm-pi',
        engine: 'pi',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        model: 'zai/glm-5.3-flash:high',
      });
      assert.equal(pi.args[pi.args.indexOf('--model') + 1], 'zai/glm-5.3-flash:high');

      const agy = buildEngineLaunch({
        agentId: 'm-agy',
        engine: 'agy',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        model: 'gemini-3-pro',
      });
      assert.equal(agy.args[0], '--settings');
      assert.deepEqual(agy.args.slice(2), ['--model', 'gemini-3-pro']);

      // Vibe translates BOTH explicit `model` and accidental `--model` in extraArgs into VIBE_ACTIVE_MODEL
      const vibeDirect = buildEngineLaunch({
        agentId: 'm-vibe-1',
        engine: 'vibe',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        model: 'devstral-2',
        sourceVibeHome: fakeVibe,
      });
      assert.deepEqual(vibeDirect.args, []);
      assert.equal(vibeDirect.env.VIBE_ACTIVE_MODEL, 'devstral-2');

      const vibeStripped = buildEngineLaunch({
        agentId: 'm-vibe-2',
        engine: 'vibe',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        extraArgs: ['--model=devstral-small', '--auto-approve'],
        sourceVibeHome: fakeVibe,
      });
      assert.deepEqual(vibeStripped.args, ['--auto-approve']);
      assert.equal(vibeStripped.env.VIBE_ACTIVE_MODEL, 'devstral-small');

      // Explicit `model` wins over conflicting passthrough `--model` uniformly on all four engines
      const clPrecedence = buildEngineLaunch({
        agentId: 'm-prec',
        engine: 'claude',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        model: 'opus',
        extraArgs: ['--model', 'sonnet', '--effort=high'],
      });
      assert.deepEqual(
        clPrecedence.args.filter((a) => a === '--model'),
        ['--model'],
      );
      assert.equal(clPrecedence.args[clPrecedence.args.indexOf('--model') + 1], 'opus');
      assert.equal(clPrecedence.args.includes('sonnet'), false);
      assert.equal(clPrecedence.args.includes('--effort=high'), true);

      // D9 session persistence: initial sessionId vs resumeSessionId across all 4 engines
      const clInit = buildEngineLaunch({
        agentId: 's-claude',
        engine: 'claude',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        sessionId: '11111111-1111-1111-1111-111111111111',
        prompt: 'Fresh task',
      });
      assert.equal(
        clInit.args[clInit.args.indexOf('--session-id') + 1],
        '11111111-1111-1111-1111-111111111111',
      );
      assert.equal(clInit.args.includes('Fresh task'), true);

      // Resume strips stale session flags AND never re-runs initial prompt/promptFile
      const clRes = buildEngineLaunch({
        agentId: 's-claude',
        engine: 'claude',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        resumeSessionId: '11111111-1111-1111-1111-111111111111',
        prompt: 'Old brief must not replay',
        extraArgs: ['--session-id', 'old-id', '--dangerously-skip-permissions'],
      });
      assert.equal(
        clRes.args[clRes.args.indexOf('--resume') + 1],
        '11111111-1111-1111-1111-111111111111',
      );
      assert.equal(clRes.args.includes('--session-id'), false);
      assert.equal(clRes.args.includes('Old brief must not replay'), false);
      assert.equal(clRes.args.includes('--dangerously-skip-permissions'), true);

      const piRes = buildEngineLaunch({
        agentId: 's-pi',
        engine: 'pi',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        resumeSessionId: '22222222-2222-2222-2222-222222222222',
        prompt: 'Old pi brief',
      });
      assert.equal(
        piRes.args[piRes.args.indexOf('--session-id') + 1],
        '22222222-2222-2222-2222-222222222222',
      );
      assert.equal(piRes.args.includes('Old pi brief'), false);

      const agyRes = buildEngineLaunch({
        agentId: 's-agy',
        engine: 'agy',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        resumeSessionId: 'conv-abc-123',
        prompt: 'Old agy brief',
      });
      assert.equal(agyRes.args[0], '--settings');
      assert.deepEqual(agyRes.args.slice(2), ['--resume', 'conv-abc-123']);

      const vibeRes = buildEngineLaunch({
        agentId: 's-vibe',
        engine: 'vibe',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        resumeSessionId: 'vibe-sess-9',
        prompt: 'Old vibe brief',
        sourceVibeHome: fakeVibe,
      });
      assert.deepEqual(vibeRes.args, ['--resume', 'vibe-sess-9']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates generated Vibe hooks.toml with installed vibe.core.hooks.config parser when available', () => {
    const vibePy = '/home/dev/.local/share/uv/tools/mistral-vibe/bin/python';
    if (!existsSync(vibePy)) return;
    const dir = mkdtempSync(join(tmpdir(), 'fc-vibe-toml-'));
    try {
      const tomlPath = join(dir, 'hooks.toml');
      writeFileSync(
        tomlPath,
        buildVibeHooksToml(process.execPath, join(process.cwd(), 'resources', 'vibe-hook.mjs')),
        'utf8',
      );
      const res = spawnSync(
        vibePy,
        [
          '-c',
          `from pathlib import Path; from vibe.core.hooks.config import load_hooks_file; r = load_hooks_file(Path(${JSON.stringify(tomlPath)}), strict=True); assert not r.issues, r.issues; assert len(r.hooks) == 6`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('orientation prompt covers the 4-verb cheat-sheet without drifting from CLI_COMMAND_SPECS or ENGINES', () => {
    const prompt = buildOrientationPrompt('bruce', '/opt/projects/acme_tenant');
    const lines = prompt.split('\n');
    assert.ok(
      lines.length <= 12,
      `orientation prompt should stay concise (<= 12 lines), got ${lines.length}`,
    );
    assert.ok(prompt.includes('agent "bruce" in Fleacircus'));
    assert.ok(prompt.includes('/opt/projects/acme_tenant'));
    assert.ok(
      prompt.includes(ENGINES.join('|')),
      'orientation prompt must list every supported engine',
    );
    for (const expected of [
      'fleacircus agent spawn',
      'fleacircus agent list',
      'fleacircus agent resume',
      'fleacircus agent kill',
      'fleacircus mail --to bruce',
      'fleacircus mail',
      'fleacircus inbox',
      'fleacircus status',
      'config.json',
      'without calling `fleacircus help` first',
      'invoke_subagent',
      '"subagent"',
      'direct question',
      '4 KB',
      'fleacircus help',
      'kitty',
      'tmux',
      'handoff',
    ]) {
      assert.ok(prompt.includes(expected), `orientation prompt missing "${expected}"`);
    }
    assert.equal(
      prompt.includes('before first use'),
      false,
      'should not mandate an exploratory help turn',
    );
    assert.equal(
      /\bfleacircus\s+(?:card|ask)\b/.test(prompt),
      false,
      'removed card/ask verbs must not appear',
    );

    // Drift guard: every backtick-quoted `fleacircus ...` command span must match CLI_COMMAND_SPECS
    // and every `--flag` before `--` must be declared in that command's knownFlags.
    const spans = [...prompt.matchAll(/`(fleacircus [^`]+)`/g)].map((m) => m[1] ?? '');
    assert.ok(
      spans.length >= 6,
      `expected >=6 command spans in orientation prompt, got ${spans.length}`,
    );
    for (const span of spans) {
      const prePassthrough = span.split(/\s+--(?:\s|$)/)[0] ?? span;
      const tokens = prePassthrough.trim().split(/\s+/);
      assert.equal(tokens[0], 'fleacircus');
      const verb = tokens[1] ?? '';
      if (verb === 'help') continue;
      assert.ok(verb in CLI_COMMAND_SPECS, `unknown verb "${verb}" in orientation span: ${span}`);
      const spec = CLI_COMMAND_SPECS[verb as CliVerb];
      let knownFlags: ReadonlySet<string>;
      let flagSearchRegion: string;
      if (spec.subcommands) {
        const sub = tokens[2] ?? '';
        const subSpec = spec.subcommands[sub];
        assert.ok(subSpec, `unknown subcommand "${verb} ${sub}" in orientation span: ${span}`);
        knownFlags = subSpec.knownFlags;
        flagSearchRegion = tokens.slice(3).join(' ');
      } else {
        knownFlags = spec.knownFlags ?? new Set();
        flagSearchRegion = tokens.slice(2).join(' ');
      }
      for (const m of flagSearchRegion.matchAll(/--([a-z][a-z0-9-]*)/g)) {
        const flag = m[1] ?? '';
        assert.ok(
          knownFlags.has(flag),
          `unknown flag "--${flag}" in orientation span "${span}" (allowed: ${[...knownFlags].join(', ')})`,
        );
      }
    }
  });

  it('prepareVibeHome writes a real AGENTS.md with orientation and NEVER follows pre-existing symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-vibe-agents-'));
    const globalFile = join(dir, 'global-AGENTS.md');
    const fakeVibe = join(dir, 'fake-vibe-home');
    const launchDir = join(dir, 'launch');
    const originalGlobal = '# Global Rules\nDo not modify this file.\n';
    try {
      execFileSync('mkdir', ['-p', fakeVibe, join(launchDir, 'oscar', 'vibe-home')]);
      writeFileSync(globalFile, originalGlobal, 'utf8');
      writeFileSync(join(fakeVibe, 'config.toml'), 'active_model = "devstral"\n', 'utf8');
      // Mirror Stefan's real setup: ~/.vibe/AGENTS.md is a symlink to global rules
      symlinkSync(globalFile, join(fakeVibe, 'AGENTS.md'));
      // Simulate an old launch dir left behind with a symlink vibe-home/AGENTS.md -> ~/.vibe/AGENTS.md
      symlinkSync(join(fakeVibe, 'AGENTS.md'), join(launchDir, 'oscar', 'vibe-home', 'AGENTS.md'));

      const spec = buildEngineLaunch({
        agentId: 'oscar',
        engine: 'vibe',
        launchDir,
        hooksSock: '/tmp/hooks.sock',
        hubSock: '/tmp/hub.sock',
        cwd: '/opt/projects/acme_tenant',
        sourceVibeHome: fakeVibe,
      });

      const dstAgents = join(spec.env.VIBE_HOME ?? '', 'AGENTS.md');
      // Source global file MUST remain byte-identical!
      assert.equal(readFileSync(globalFile, 'utf8'), originalGlobal);
      // Destination MUST be a regular file, not a symlink!
      const st = lstatSync(dstAgents);
      assert.equal(st.isSymbolicLink(), false);
      assert.equal(st.isFile(), true);

      const content = readFileSync(dstAgents, 'utf8');
      assert.ok(content.includes(`source: ${globalFile}`), 'comment should name real source path');
      assert.ok(content.includes('Do not modify this file.'));
      assert.ok(content.includes('agent "oscar" in Fleacircus'));
      assert.ok(content.includes('/opt/projects/acme_tenant'));
      assert.ok(content.includes('fleacircus help'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds omp launch args (-e omp-hook-ext.mjs, --append-system-prompt, --resume, --model) and runs omp-hook-ext lifecycle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-omp-'));
    const launchDir = join(dir, 'launch');
    const cwd = join(dir, 'repo');
    const db = new HubDb(join(dir, 'fleacircus.db'));
    const hooksSock = join(dir, 'hooks.sock');
    const hookServer = new HookServer(hooksSock, db, {
      onAgentChanged: () => {},
    });
    await hookServer.start();
    try {
      execFileSync('mkdir', ['-p', cwd]);

      // 1. Fresh omp launch with model, prompt, and passthrough --thinking
      const ompFresh = buildEngineLaunch({
        agentId: 'carl',
        engine: 'omp',
        launchDir,
        hooksSock,
        hubSock: '/tmp/hub.sock',
        cwd,
        model: 'opus',
        prompt: 'Audit importer',
        extraArgs: ['--thinking', 'high'],
      });
      assert.equal(ompFresh.file, 'omp');
      assert.equal(ompFresh.args[0], '-e');
      assert.ok(ompFresh.args[1]?.endsWith('resources/omp-hook-ext.mjs'));
      assert.equal(ompFresh.args[2], '--append-system-prompt');
      assert.match(ompFresh.args[3] ?? '', /agent "carl" in Fleacircus/);
      assert.deepEqual(ompFresh.args.slice(4), [
        '--model',
        'opus',
        '--thinking',
        'high',
        'Audit importer',
      ]);

      // 2. Resume strips stale --restore/--resume and never replays old initial prompt
      const ompResume = buildEngineLaunch({
        agentId: 'carl',
        engine: 'omp',
        launchDir,
        hooksSock,
        hubSock: '/tmp/hub.sock',
        cwd,
        resumeSessionId: 'omp-sess-42',
        prompt: 'Old brief must not replay',
        extraArgs: ['--restore', 'old-sess', '--thinking', 'medium'],
      });
      assert.equal(ompResume.args[ompResume.args.indexOf('--resume') + 1], 'omp-sess-42');
      assert.equal(ompResume.args.includes('--restore'), false);
      assert.equal(ompResume.args.includes('Old brief must not replay'), false);
      assert.equal(ompResume.args.includes('--thinking'), true);

      // 3. Real omp-hook-ext.mjs events against live HookServer
      const agent = db.reserveAgentSpawn({ name: 'Carl', engine: 'omp', cwd });
      db.markSpawnRunning(agent.id, 3001);

      const prevSock = process.env.FLEACIRCUS_SOCK;
      const prevId = process.env.FLEACIRCUS_AGENT_ID;
      const prevHub = process.env.FLEACIRCUS_HUB_SOCK;
      process.env.FLEACIRCUS_SOCK = hooksSock;
      process.env.FLEACIRCUS_AGENT_ID = agent.id;
      Reflect.deleteProperty(process.env, 'FLEACIRCUS_HUB_SOCK');
      try {
        const ompMod = (await import(join(process.cwd(), 'resources', 'omp-hook-ext.mjs'))) as {
          default: (pi: {
            on: (ev: string, fn: (...args: unknown[]) => unknown) => void;
            sendUserMessage: (msg: string) => Promise<void>;
          }) => void;
        };
        const handlers = new Map<string, (...args: unknown[]) => unknown>();
        ompMod.default({
          on: (ev, fn) => handlers.set(ev, fn),
          sendUserMessage: async () => {},
        });

        const fakeCtx = {
          sessionManager: { getSessionId: () => 'omp-live-99' },
          model: { id: 'claude-sonnet-4-6' },
        };

        const waitFor = async (pred: () => boolean) => {
          const deadline = Date.now() + 2000;
          while (!pred() && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 15));
          }
          assert.equal(pred(), true);
        };

        handlers.get('session_start')?.({ type: 'session_start' }, fakeCtx);
        await waitFor(
          () =>
            db.getAgent(agent.id)?.state === 'idle' &&
            db.getAgent(agent.id)?.sessionId === 'omp-live-99' &&
            db.getAgent(agent.id)?.model === 'claude-sonnet-4-6',
        );

        // Extension-originated input must NOT flip idle -> working
        handlers.get('input')?.({ type: 'input', source: 'extension', text: 'mail' }, fakeCtx);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(db.getAgent(agent.id)?.state, 'idle');

        // Interactive input flips to working
        handlers.get('input')?.({ type: 'input', source: 'interactive', text: 'hi' }, fakeCtx);
        await waitFor(() => db.getAgent(agent.id)?.state === 'working');

        // tool_call drives live activity bubble
        handlers.get('tool_call')?.({
          type: 'tool_call',
          toolName: 'read',
          input: { path: '/opt/fleacircus/src/App.tsx' },
        });
        await waitFor(() => hookServer.getActivity(agent.id) === 'Read App.tsx');

        // tool_approval_requested enters waiting (atPrompt=false); tool_approval_resolved clears it
        handlers.get('tool_approval_requested')?.(
          { type: 'tool_approval_requested', toolName: 'bash', reason: 'Run npm test' },
          fakeCtx,
        );
        await waitFor(
          () =>
            db.getAgent(agent.id)?.state === 'waiting' && db.getAgent(agent.id)?.atPrompt === false,
        );
        handlers.get('tool_approval_resolved')?.(
          { type: 'tool_approval_resolved', toolName: 'bash', approved: true },
          fakeCtx,
        );
        await waitFor(() => db.getAgent(agent.id)?.state === 'working');

        // session_stop with unread mail returns native OMP continuation and acks mail
        db.sendMail({ fromId: 'amelia', toId: agent.id, body: 'Check omp integration' });
        const stopCont = (await handlers.get('session_stop')?.(
          { type: 'session_stop', session_id: 'omp-live-99', stop_hook_active: false },
          fakeCtx,
        )) as { continue?: boolean; additionalContext?: string } | undefined;
        assert.equal(stopCont?.continue, true);
        assert.match(stopCont?.additionalContext ?? '', /Check omp integration/);
        assert.equal(db.unreadMailCount(agent.id), 0);

        // session_stop with stop_hook_active: true never loops and settles to waiting (atPrompt=true)
        db.sendMail({ fromId: 'amelia', toId: agent.id, body: 'Follow-up' });
        const stopGuard = await handlers.get('session_stop')?.(
          { type: 'session_stop', session_id: 'omp-live-99', stop_hook_active: true },
          fakeCtx,
        );
        assert.equal(stopGuard, undefined);
        assert.equal(db.getAgent(agent.id)?.state, 'waiting');
        assert.equal(db.getAgent(agent.id)?.atPrompt, true);

        handlers.get('session_shutdown')?.({ type: 'session_shutdown' });
      } finally {
        if (prevSock === undefined) Reflect.deleteProperty(process.env, 'FLEACIRCUS_SOCK');
        else process.env.FLEACIRCUS_SOCK = prevSock;
        if (prevId === undefined) Reflect.deleteProperty(process.env, 'FLEACIRCUS_AGENT_ID');
        else process.env.FLEACIRCUS_AGENT_ID = prevId;
        if (prevHub === undefined) Reflect.deleteProperty(process.env, 'FLEACIRCUS_HUB_SOCK');
        else process.env.FLEACIRCUS_HUB_SOCK = prevHub;
      }
    } finally {
      await hookServer.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defines complete ENGINE_TRAITS for every supported engine', () => {
    for (const engine of ENGINES) {
      const traits = ENGINE_TRAITS[engine];
      assert.ok(traits, `missing ENGINE_TRAITS entry for ${engine}`);
      assert.ok(traits.idleDelivery === 'native' || traits.idleDelivery === 'pty');
      assert.ok(
        traits.bootEvidence === 'session_start' ||
          traits.bootEvidence === 'state_update' ||
          traits.bootEvidence === 'native',
      );
      assert.equal(typeof traits.drainsMailOnPromptSubmit, 'boolean');
      assert.ok(
        traits.orientationDelivery === 'system_prompt' ||
          traits.orientationDelivery === 'pre_invocation',
      );
    }
    assert.equal(ENGINE_TRAITS.claude.idleDelivery, 'pty');
    assert.equal(ENGINE_TRAITS.claude.bootEvidence, 'session_start');
    assert.equal(ENGINE_TRAITS.claude.drainsMailOnPromptSubmit, true);
    assert.equal(ENGINE_TRAITS.claude.requireBracketedPaste, false);
    assert.equal(ENGINE_TRAITS.agy.idleDelivery, 'pty');
    assert.equal(ENGINE_TRAITS.agy.bootEvidence, 'state_update');
    assert.equal(ENGINE_TRAITS.agy.orientationDelivery, 'pre_invocation');
    assert.equal(ENGINE_TRAITS.agy.requireBracketedPaste, true);
    assert.equal(ENGINE_TRAITS.pi.idleDelivery, 'native');
    assert.equal(ENGINE_TRAITS.pi.bootEvidence, 'native');
    assert.equal(ENGINE_TRAITS.omp.idleDelivery, 'native');
    assert.equal(ENGINE_TRAITS.omp.bootEvidence, 'native');
    assert.equal(ENGINE_TRAITS.vibe.drainsMailOnPromptSubmit, true);
    assert.equal(ENGINE_TRAITS.vibe.bootEvidence, 'session_start');
  });

  it('agy title shim chains operator title output, skips Node on unchanged ticks, and retries after transient hub failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-agy-shim-'));
    const launchDir = join(dir, 'launch');
    const db = new HubDb(join(dir, 'fleacircus.db'));
    const hooksSock = join(dir, 'hooks.sock');
    const hookServer = new HookServer(hooksSock, db, { onAgentChanged: () => {} });
    await hookServer.start();

    try {
      // Fake operator ~/.gemini/antigravity-cli/settings.json with a custom title command
      const fakeTitleScript = join(dir, 'user-title.sh');
      writeFileSync(
        fakeTitleScript,
        '#!/bin/sh\npayload="$(cat)"\nprintf "CUSTOM:%s\\n" "$(printf "%s" "$payload" | grep -oE \'"agent_state":"[^"]*"\')"\n',
        { encoding: 'utf8', mode: 0o755 },
      );
      const fakeSettings = join(dir, 'settings.json');
      writeFileSync(
        fakeSettings,
        JSON.stringify({ title: { type: 'command', command: fakeTitleScript } }),
        'utf8',
      );

      const agent = db.reserveAgentSpawn({ name: 'Alex', engine: 'agy', cwd: dir });
      db.markSpawnRunning(agent.id, 4101);
      // Simulate D9 restore: idle with atPrompt=false
      db.setAgentState(agent.id, 'idle', { atPrompt: false });

      const spec = buildEngineLaunch({
        agentId: 'alex',
        engine: 'agy',
        launchDir,
        hooksSock,
        hubSock: join(dir, 'hub.sock'),
        cwd: dir,
        agySettingsPath: fakeSettings,
      });
      assert.equal(spec.args[0], '--settings');
      const agySettings = JSON.parse(readFileSync(spec.args[1] ?? '', 'utf8')) as {
        title?: { type?: string; command?: string };
      };
      assert.equal(agySettings.title?.type, 'command');
      assert.match(agySettings.title?.command ?? '', /agy-title-shim\.sh/);
      assert.equal(spec.env.FLEACIRCUS_AGY_USER_TITLE_CMD, fakeTitleScript);

      const shimPath = join(process.cwd(), 'resources', 'agy-title-shim.sh');
      const runShim = (payloadObj: unknown, envOverrides: Record<string, string> = {}) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(shimPath, [], {
            env: {
              ...process.env,
              ANTIGRAVITY_CONVERSATION_ID: '',
              ...spec.env,
              ...envOverrides,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (d: string) => {
            stdout += d;
          });
          child.stderr.on('data', (d: string) => {
            stderr += d;
          });
          child.once('exit', (status) => resolve({ status, stdout, stderr }));
          child.stdin.end(JSON.stringify(payloadObj));
        });

      // 1. Boot authenticating tick: relays user title, keeps atPrompt=false
      const rAuth = await runShim({
        agent_state: 'authenticating',
        tool_confirmation_pending: false,
        conversation_id: '',
      });
      assert.equal(rAuth.status, 0, rAuth.stderr);
      assert.equal(rAuth.stdout.trim(), 'CUSTOM:"agent_state":"authenticating"');
      assert.equal(db.getAgent('alex')?.atPrompt, false);

      // 2. Boot idle tick with conversation_id: flips atPrompt=true and syncs session_id
      const rIdle1 = await runShim({
        agent_state: 'idle',
        tool_confirmation_pending: false,
        conversation_id: 'conv-alex-resumed',
      });
      assert.equal(rIdle1.status, 0, rIdle1.stderr);
      assert.equal(rIdle1.stdout.trim(), 'CUSTOM:"agent_state":"idle"');
      assert.equal(db.getAgent('alex')?.atPrompt, true);
      assert.equal(db.getAgent('alex')?.sessionId, 'conv-alex-resumed');

      // 3. Unchanged tick MUST NOT spawn Node (prove by pointing FLEACIRCUS_NODE_BIN at a non-existent binary!)
      const rSame = await runShim(
        {
          agent_state: 'idle',
          tool_confirmation_pending: false,
          conversation_id: 'conv-alex-resumed',
        },
        { FLEACIRCUS_NODE_BIN: '/nonexistent/node-must-not-run' },
      );
      assert.equal(rSame.status, 0, rSame.stderr);
      assert.equal(rSame.stdout.trim(), 'CUSTOM:"agent_state":"idle"');

      // 4. Transient hub failure (bad socket) relays user title AND does NOT cache the state so next tick retries
      const rFail = await runShim(
        {
          agent_state: 'working',
          tool_confirmation_pending: true,
          conversation_id: 'conv-alex-resumed',
        },
        { FLEACIRCUS_SOCK: join(dir, 'missing-hooks.sock') },
      );
      assert.equal(rFail.status, 0, rFail.stderr);
      assert.equal(rFail.stdout.trim(), 'CUSTOM:"agent_state":"working"');
      assert.equal(db.getAgent('alex')?.atPrompt, true); // not yet updated because socket was down

      // Next tick with live socket retries the same confirmationPending transition immediately!
      const rRetry = await runShim({
        agent_state: 'working',
        tool_confirmation_pending: true,
        conversation_id: 'conv-alex-resumed',
      });
      assert.equal(rRetry.status, 0, rRetry.stderr);
      assert.equal(db.getAgent('alex')?.state, 'waiting');
      assert.equal(db.getAgent('alex')?.atPrompt, false);

      // 5. Fallback title when operator has no title command configured
      const rFallback = await runShim(
        { agent_state: 'idle', tool_confirmation_pending: false },
        { FLEACIRCUS_AGY_USER_TITLE_CMD: '' },
      );
      assert.equal(rFallback.status, 0);
      assert.equal(rFallback.stdout.trim(), 'agy · alex');
    } finally {
      await hookServer.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
