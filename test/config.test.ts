import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseArgs, runCli } from '../src/cli/index.js';
import { loadFleacircusConfig, mergeDefaultArgs, resolveDefaultArgs } from '../src/hub/config.js';
import { HubServer } from '../src/hub/server.js';
import { PtydServer } from '../src/ptyd/server.js';
import { CLI_COMMAND_SPECS } from '../src/shared/cliSpec.js';
import { resolveRuntimePaths } from '../src/shared/protocol.js';

describe('per-engine config defaults (config.json + mergeDefaultArgs + hub spawn)', () => {
  it('loads valid config.json and fails open on missing or malformed files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-cfg-'));
    try {
      assert.deepEqual(loadFleacircusConfig(undefined), {});
      assert.deepEqual(loadFleacircusConfig(join(dir, 'missing.json')), {});

      const badPath = join(dir, 'bad.json');
      writeFileSync(badPath, '{not json', 'utf8');
      assert.deepEqual(loadFleacircusConfig(badPath), {});

      const arrPath = join(dir, 'arr.json');
      writeFileSync(arrPath, '["claude"]', 'utf8');
      assert.deepEqual(loadFleacircusConfig(arrPath), {});

      const goodPath = join(dir, 'config.json');
      writeFileSync(
        goodPath,
        JSON.stringify({
          defaultArgs: {
            claude: ['--dangerously-skip-permissions'],
            agy: ['--dangerously-skip-permissions'],
            vibe: ['--smart-approve', '', 42],
            pi: ['--approve'],
            omp: ['--approval-mode=yolo'],
            unknownEngine: ['--foo'],
          },
        }),
        'utf8',
      );
      assert.deepEqual(loadFleacircusConfig(goodPath), {
        defaultArgs: {
          claude: ['--dangerously-skip-permissions'],
          agy: ['--dangerously-skip-permissions'],
          vibe: ['--smart-approve'],
          pi: ['--approve'],
          omp: ['--approval-mode=yolo'],
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges defaults ahead of explicit args, deduplicates, and yields to explicit overrides across all 5 engines', () => {
    // Normal prepend + dedup
    assert.deepEqual(
      mergeDefaultArgs('claude', ['--dangerously-skip-permissions'], ['--effort', 'high']),
      ['--dangerously-skip-permissions', '--effort', 'high'],
    );
    assert.deepEqual(
      mergeDefaultArgs(
        'claude',
        ['--dangerously-skip-permissions'],
        ['--dangerously-skip-permissions', '--effort', 'high'],
      ),
      ['--dangerously-skip-permissions', '--effort', 'high'],
    );

    // Explicit approval/permission/trust overrides suppress conflicting defaults per engine
    assert.deepEqual(
      mergeDefaultArgs('claude', ['--dangerously-skip-permissions'], ['--permission-mode', 'plan']),
      ['--permission-mode', 'plan'],
    );
    assert.deepEqual(
      mergeDefaultArgs('agy', ['--dangerously-skip-permissions'], ['--mode', 'plan']),
      ['--mode', 'plan'],
    );
    assert.deepEqual(mergeDefaultArgs('agy', ['--dangerously-skip-permissions'], ['--sandbox']), [
      '--sandbox',
    ]);
    assert.deepEqual(mergeDefaultArgs('vibe', ['--smart-approve'], ['--auto-approve']), [
      '--auto-approve',
    ]);
    assert.deepEqual(mergeDefaultArgs('vibe', ['--smart-approve'], ['--approval-policy', 'ask']), [
      '--approval-policy',
      'ask',
    ]);
    assert.deepEqual(mergeDefaultArgs('pi', ['--approve'], ['--no-approve']), ['--no-approve']);
    assert.deepEqual(mergeDefaultArgs('pi', ['--approve'], ['-na']), ['-na']);
    assert.deepEqual(
      mergeDefaultArgs('omp', ['--approval-mode=yolo'], ['--approval-mode=always-ask']),
      ['--approval-mode=always-ask'],
    );
    assert.deepEqual(mergeDefaultArgs('omp', ['--approval-mode=yolo'], ['--auto-approve']), [
      '--auto-approve',
    ]);

    // Explicit same-named non-approval flag overrides default flag + its value without dropping other defaults
    assert.deepEqual(
      mergeDefaultArgs(
        'claude',
        ['--dangerously-skip-permissions', '--effort', 'high'],
        ['--effort', 'max'],
      ),
      ['--dangerously-skip-permissions', '--effort', 'max'],
    );
  });

  it('parses --no-defaults as a boolean flag without eating positional agent name and resolves XDG configPath', () => {
    const parsed = parseArgs(
      ['--no-defaults', 'Alice', '--engine', 'agy', '--', '--effort', 'high'],
      {
        knownFlags: CLI_COMMAND_SPECS.agent.subcommands?.spawn?.knownFlags,
        capturePassthrough: true,
        rejectUnknownFlags: true,
      },
    );
    assert.equal(parsed.flags['no-defaults'], true);
    assert.deepEqual(parsed.positionals, ['Alice']);
    assert.equal(parsed.flags.engine, 'agy');
    assert.deepEqual(parsed.passthrough, ['--effort', 'high']);

    const paths = resolveRuntimePaths({ XDG_CONFIG_HOME: '/tmp/xdg-cfg' });
    assert.equal(paths.configPath, '/tmp/xdg-cfg/fleacircus/config.json');
    const overridePaths = resolveRuntimePaths({ FLEACIRCUS_CONFIG_DIR: '/tmp/fc-cfg-override' });
    assert.equal(overridePaths.configPath, '/tmp/fc-cfg-override/config.json');
  });

  it('applies config.json defaults on hub agent.spawn, reloads live edits, and respects --no-defaults', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-hub-cfg-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const detachDir = join(dir, 'detach');
    const launchDir = join(dir, 'launch');
    const configPath = join(dir, 'config.json');

    writeFileSync(
      configPath,
      JSON.stringify({
        defaultArgs: {
          agy: ['--dangerously-skip-permissions'],
          vibe: ['--smart-approve'],
        },
      }),
      'utf8',
    );

    const ptyd = new PtydServer({ ptydSock, detachDir });
    await ptyd.start();
    const hub = new HubServer({
      dbPath,
      hubSock,
      hooksSock,
      ptydSock,
      launchDir,
      configPath,
      commandOverride: () => ({ file: '/bin/sh', args: ['-i'] }),
    });
    await hub.start();

    const env = { ...process.env, FLEACIRCUS_HUB_SOCK: hubSock };
    Reflect.deleteProperty(env, 'FLEACIRCUS_AGENT_ID');
    const cli = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(args, env, {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
      });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };

    try {
      const s1 = await cli(['agent', 'spawn', 'Alpha', '--engine', 'agy', '--cwd', dir]);
      assert.equal(s1.code, 0, s1.err);
      assert.deepEqual(hub.db.getAgent('alpha')?.extraArgs, ['--dangerously-skip-permissions']);

      // Explicit --no-defaults skips config.json defaults
      const s2 = await cli([
        'agent',
        'spawn',
        'Beta',
        '--engine',
        'agy',
        '--no-defaults',
        '--cwd',
        dir,
      ]);
      assert.equal(s2.code, 0, s2.err);
      assert.deepEqual(hub.db.getAgent('beta')?.extraArgs, []);

      // Live config edit takes effect on the very next spawn without restarting hub
      writeFileSync(
        configPath,
        JSON.stringify({
          defaultArgs: {
            vibe: ['--smart-approve', '--thinking', 'high'],
          },
        }),
        'utf8',
      );
      const s3 = await cli(['agent', 'spawn', 'Gamma', '--engine', 'vibe', '--cwd', dir]);
      assert.equal(s3.code, 0, s3.err);
      assert.deepEqual(hub.db.getAgent('gamma')?.extraArgs, [
        '--smart-approve',
        '--thinking',
        'high',
      ]);

      // Explicit empty array in config.json disables the built-in default for that engine only
      writeFileSync(
        configPath,
        JSON.stringify({
          defaultArgs: {
            claude: [],
          },
        }),
        'utf8',
      );
      const s4 = await cli(['agent', 'spawn', 'Delta', '--engine', 'claude', '--cwd', dir]);
      assert.equal(s4.code, 0, s4.err);
      assert.deepEqual(hub.db.getAgent('delta')?.extraArgs, []);

      // Unmentioned engines still inherit built-in defaults (and snapshot advertises them)
      const s5 = await cli(['agent', 'spawn', 'Echo', '--engine', 'agy', '--cwd', dir]);
      assert.equal(s5.code, 0, s5.err);
      assert.deepEqual(hub.db.getAgent('echo')?.extraArgs, ['--dangerously-skip-permissions']);
      const snap = hub.getSnapshot();
      assert.deepEqual(snap.defaultArgs?.claude, []);
      assert.deepEqual(snap.defaultArgs?.agy, ['--dangerously-skip-permissions']);
      assert.deepEqual(snap.defaultArgs?.vibe, ['--smart-approve']);
    } finally {
      await hub.stop();
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('provides built-in per-engine defaults when configPath is set (even without config.json) while keeping undefined configPath isolated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-builtin-'));
    try {
      // Isolated tests (undefined configPath) stay empty
      assert.deepEqual(resolveDefaultArgs(undefined), {});

      // Missing config.json -> built-in de facto defaults apply for all 5 engines
      const missingPath = join(dir, 'does-not-exist.json');
      assert.deepEqual(resolveDefaultArgs(missingPath), {
        claude: ['--dangerously-skip-permissions'],
        agy: ['--dangerously-skip-permissions'],
        vibe: ['--smart-approve'],
        pi: ['--approve'],
        omp: ['--approval-mode=yolo'],
      });

      // Partial config.json overrides only specified engines (including explicit [] opt-out)
      const partialPath = join(dir, 'config.json');
      writeFileSync(
        partialPath,
        JSON.stringify({
          defaultArgs: {
            claude: ['--permission-mode', 'acceptEdits'],
            agy: [],
          },
        }),
        'utf8',
      );
      assert.deepEqual(resolveDefaultArgs(partialPath), {
        claude: ['--permission-mode', 'acceptEdits'],
        agy: [],
        vibe: ['--smart-approve'],
        pi: ['--approve'],
        omp: ['--approval-mode=yolo'],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
