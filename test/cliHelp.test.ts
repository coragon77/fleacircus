import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { parseArgs, runCli } from '../src/cli/index.js';
import { HubDb } from '../src/hub/db.js';
import { CLI_COMMAND_SPECS, type CliVerb } from '../src/shared/cliSpec.js';
import { attachLineReader, probeAndListen, writeJsonLine } from '../src/shared/protocol.js';

function runAgainstDeadSocket(
  argv: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FLEACIRCUS_HUB_SOCK: '/tmp/fleacircus-definitely-dead-test.sock',
    ...extraEnv,
  };
  return runCli(argv, env, {
    out: (s) => outLines.push(s),
    err: (s) => errLines.push(s),
  }).then((code) => ({
    code,
    out: outLines.join('\n'),
    err: errLines.join('\n'),
  }));
}

/** Simple shell-like tokenizer for verifying backticked example commands in agent-guide.md. */
function tokenizeCommand(cmd: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch ?? '')) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

describe('CLI help, unknown-flag guards, guide validation, and orientation_pending migration', () => {
  it('handles --help, -h, and fleacircus help [topic] on every verb/subcommand without touching the hub RPC', async () => {
    const zeroRpcCases: Array<{ argv: string[]; expectMatch: RegExp }> = [
      { argv: [], expectMatch: /4-verb meta-harness CLI/ },
      { argv: ['--help'], expectMatch: /fleacircus help\s+\[topic\]/ },
      { argv: ['-h'], expectMatch: /fleacircus agent spawn/ },
      { argv: ['help'], expectMatch: /# Fleacircus Agent Guide/ },
      { argv: ['help', '--help'], expectMatch: /# Fleacircus Agent Guide/ },
      { argv: ['help', 'overview'], expectMatch: /## overview/ },
      { argv: ['help', 'agent'], expectMatch: /## agent/ },
      { argv: ['help', 'spawn'], expectMatch: /fleacircus agent spawn \[name\]/ },
      { argv: ['help', 'mail'], expectMatch: /## mail/ },
      { argv: ['help', 'inbox'], expectMatch: /fleacircus inbox/ },
      { argv: ['help', 'status'], expectMatch: /## status/ },
      { argv: ['help', 'recipes'], expectMatch: /## recipes/ },
      { argv: ['help', 'etiquette'], expectMatch: /## etiquette/ },
      { argv: ['agent'], expectMatch: /## agent/ },
      { argv: ['agent', '--help'], expectMatch: /## agent/ },
      { argv: ['agent', 'spawn', '--help'], expectMatch: /fleacircus agent spawn \[name\]/ },
      {
        argv: ['agent', 'spawn', '--model', 'fable', '--help'],
        expectMatch: /fleacircus agent spawn \[name\]/,
      },
      { argv: ['agent', 'list', '--help'], expectMatch: /fleacircus agent list/ },
      { argv: ['agent', 'resume', '--help'], expectMatch: /fleacircus agent resume/ },
      { argv: ['agent', 'kill', '--help'], expectMatch: /fleacircus agent kill <id>/ },
      { argv: ['agent', 'detach', '--help'], expectMatch: /fleacircus agent detach <id>/ },
      { argv: ['agent', 'reattach', '--help'], expectMatch: /fleacircus agent reattach <id>/ },
      { argv: ['mail', '--help'], expectMatch: /## mail/ },
      { argv: ['mail', '--to', 'amelia', '--help'], expectMatch: /## mail/ },
      { argv: ['inbox', '--help'], expectMatch: /fleacircus inbox/ },
      { argv: ['inbox', '--agent', 'bob', '--help'], expectMatch: /fleacircus inbox/ },
      { argv: ['status', '--help'], expectMatch: /fleacircus status/ },
    ];

    for (const tc of zeroRpcCases) {
      const res = await runAgainstDeadSocket(tc.argv, { FLEACIRCUS_AGENT_ID: 'bruce' });
      assert.equal(
        res.code,
        0,
        `expected exit 0 for ${JSON.stringify(tc.argv)}, got ${res.code}: ${res.err}`,
      );
      assert.equal(res.err, '', `expected empty stderr for ${JSON.stringify(tc.argv)}`);
      assert.match(res.out, tc.expectMatch, `unexpected output for ${JSON.stringify(tc.argv)}`);
    }

    // Unknown topic lists available topics and exits 2
    const badTopic = await runAgainstDeadSocket(['help', 'nonexistent']);
    assert.equal(badTopic.code, 2);
    assert.match(badTopic.err, /unknown help topic: nonexistent/);
    assert.match(badTopic.err, /Available topics:.*agent.*mail.*status/);

    // Removed `ask` verb gives a clear migration hint, and `mail --to human` is rejected cleanly
    const askRemoved = await runAgainstDeadSocket(['ask', 'Need approval?']);
    assert.equal(askRemoved.code, 1);
    assert.match(askRemoved.err, /`ask` command was removed/);

    const mailHuman = await runAgainstDeadSocket(['mail', '--to', 'human', 'Hey']);
    assert.equal(mailHuman.code, 1);
    assert.match(mailHuman.err, /direct mail to human was removed/);
  });

  it('rejects unknown flags before RPC on every non-free-text command and requires explicit ids on kill/detach/reattach', async () => {
    // Spawn with --effort before `--` must fail with the engine-flags hint instead of silently dropping it!
    const eff1 = await runAgainstDeadSocket([
      'agent',
      'spawn',
      'rev',
      '--model',
      'fable',
      '--effort',
      'xhigh',
    ]);
    assert.equal(eff1.code, 1);
    assert.match(eff1.err, /unknown flag: --effort/);
    assert.match(eff1.err, /-- --effort xhigh/);
    assert.match(eff1.err, /-- --thinking xhigh/);

    const eff2 = await runAgainstDeadSocket(['agent', 'spawn', '--effort', 'xhigh', 'rev']);
    assert.equal(eff2.code, 1);
    assert.match(eff2.err, /unknown flag: --effort/);

    // Dash-prefixed agent name or id is refused
    const dashPos = await runAgainstDeadSocket(['agent', 'spawn', '-foo']);
    assert.equal(dashPos.code, 1);
    assert.match(dashPos.err, /unknown flag: -foo/);

    const dashFlag = await runAgainstDeadSocket(['agent', 'spawn', '--name', '-foo']);
    assert.equal(dashFlag.code, 1);
    assert.match(dashFlag.err, /cannot start with "-"/);

    // Other non-free-text commands reject unknown flags before touching hub
    for (const argv of [
      ['inbox', '--bogus'],
      ['status', '--bogus'],
      ['agent', 'list', '--bogus'],
      ['agent', 'kill', 'bob', '--force'],
    ]) {
      const res = await runAgainstDeadSocket(argv, { FLEACIRCUS_AGENT_ID: 'bruce' });
      assert.equal(res.code, 1, `expected error for ${JSON.stringify(argv)}`);
      assert.match(
        res.err,
        /unknown flag:/,
        `expected unknown flag error for ${JSON.stringify(argv)}`,
      );
    }

    // agent kill / detach / reattach MUST require an explicit <id> (never act on FLEACIRCUS_AGENT_ID!)
    for (const sub of ['kill', 'detach', 'reattach']) {
      const res = await runAgainstDeadSocket(['agent', sub], { FLEACIRCUS_AGENT_ID: 'bruce' });
      assert.equal(res.code, 1, `expected usage error for agent ${sub} with no id`);
      assert.match(res.err, new RegExp(`usage: fleacircus agent ${sub} <id>`));
    }
  });

  it('keeps --help inside free-text message bodies while triggering help as first token', () => {
    const mailParsed = parseArgs(['--to', 'bob', 'please', 'check', '--help'], {
      knownFlags: CLI_COMMAND_SPECS.mail.knownFlags,
      stopAtFirstPositional: true,
    });
    assert.equal(mailParsed.flags.to, 'bob');
    assert.equal(mailParsed.positionals.join(' '), 'please check --help');
  });

  it('validates every concrete fleacircus command example in resources/agent-guide.md has zero unknown flags', () => {
    const guide = readFileSync(join(process.cwd(), 'resources', 'agent-guide.md'), 'utf8');
    const codeSpans = [...guide.matchAll(/`(fleacircus [^`]+)`/g)].map((m) => m[1] ?? '');
    assert.ok(codeSpans.length >= 4, 'expected concrete command examples in agent-guide.md');

    let checkedConcrete = 0;
    for (const raw of codeSpans) {
      // Skip syntax templates containing <placeholder> or [optional] brackets
      if (/[<>[\]]/.test(raw)) continue;
      const tokens = tokenizeCommand(raw);
      assert.equal(tokens[0], 'fleacircus');
      const verb = tokens[1] ?? '';
      const rest = tokens.slice(2);
      if (verb === 'help') {
        checkedConcrete += 1;
        continue;
      }
      assert.ok(verb in CLI_COMMAND_SPECS, `unknown verb in guide example: ${raw}`);
      const spec = CLI_COMMAND_SPECS[verb as CliVerb];
      if (spec.subcommands) {
        const sub = rest[0] ?? '';
        const subSpec = spec.subcommands[sub];
        assert.ok(subSpec, `unknown subcommand in guide example: ${raw}`);
        const parsed = parseArgs(rest.slice(1), {
          knownFlags: subSpec.knownFlags,
          stopAtFirstPositional: subSpec.freeText,
          capturePassthrough: subSpec.capturePassthrough,
          rejectUnknownFlags: !subSpec.freeText,
        });
        assert.equal(
          parsed.positionals[0]?.startsWith('--') ?? false,
          false,
          `unexpected flag-like positional in guide example: ${raw}`,
        );
      } else {
        const parsed = parseArgs(rest, {
          knownFlags: spec.knownFlags,
          stopAtFirstPositional: spec.freeText,
          rejectUnknownFlags: !spec.freeText,
        });
        assert.equal(
          parsed.positionals[0]?.startsWith('--') ?? false,
          false,
          `unexpected flag-like positional in guide example: ${raw}`,
        );
      }
      checkedConcrete += 1;
    }
    assert.ok(
      checkedConcrete >= 4,
      `expected >=4 concrete examples checked, got ${checkedConcrete}`,
    );
  });

  it('migrates orientation_pending without backfilling pre-existing rows and rejects dash-prefixed names in HubDb', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-orient-mig-'));
    const dbPath = join(dir, 'fleacircus.db');
    try {
      // Seed an older 4-engine database lacking orientation_pending and 'omp' in engine CHECK
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE agents (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          engine TEXT NOT NULL CHECK (engine IN ('claude','agy','pi','vibe')),
          model TEXT,
          cwd TEXT NOT NULL,
          seat INTEGER NOT NULL,
          skin INTEGER,
          state TEXT NOT NULL,
          detached INTEGER NOT NULL DEFAULT 0,
          ask_kind TEXT,
          ask_slot INTEGER,
          ask_mail_id INTEGER,
          pid INTEGER,
          session_id TEXT,
          extra_args_json TEXT,
          ptyd_pid INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO agents (id, name, engine, cwd, seat, state, created_at, updated_at)
        VALUES ('legacy-bruce', 'Bruce', 'agy', '/tmp', 11, 'idle', 1, 1);
      `);
      raw.close();

      const db = new HubDb(dbPath);
      try {
        // Pure schema migration: pre-existing row starts with empty oriented_sessions_json
        // so any unoriented agy conversationId gets oriented once; non-agy engines never need hook orientation.
        assert.equal(db.getAgent('legacy-bruce')?.engine, 'agy');
        assert.equal(db.needsOrientation('legacy-bruce', 'conv-legacy-1'), true);
        db.markOrientationDelivered('legacy-bruce', 'conv-legacy-1');
        assert.equal(db.needsOrientation('legacy-bruce', 'conv-legacy-1'), false);
        assert.equal(db.needsOrientation('legacy-bruce', 'conv-legacy-2'), true);

        // Migrated DB accepts 'omp' engine without CHECK constraint failure
        const freshOmp = db.reserveAgentSpawn({ name: 'Clara', engine: 'omp', cwd: '/tmp' });
        assert.equal(freshOmp.engine, 'omp');
        assert.equal(db.needsOrientation(freshOmp.id, 'conv-omp'), false);

        // Fresh agy spawn needs orientation on its first conversationId; claude/pi/vibe never do
        const freshAgy = db.reserveAgentSpawn({ name: 'Angela', engine: 'agy', cwd: '/tmp' });
        assert.equal(db.needsOrientation(freshAgy.id, 'conv-angela'), true);
        assert.equal(db.needsOrientation(freshAgy.id), false);

        const freshClaude = db.reserveAgentSpawn({ name: 'Bob', engine: 'claude', cwd: '/tmp' });
        assert.equal(db.needsOrientation(freshClaude.id, 'conv-bob'), false);

        // Name-less spawn atomically picks an unused roster character + its matching skin
        const auto1 = db.reserveAgentSpawn({ engine: 'claude', cwd: '/tmp' });
        assert.equal(auto1.id, 'adam');
        assert.equal(auto1.name, 'Adam');
        assert.equal(auto1.skin, 0);

        const auto2 = db.reserveAgentSpawn({ engine: 'agy', cwd: '/tmp' });
        assert.equal(auto2.id, 'alex');
        assert.equal(auto2.name, 'Alex');
        assert.equal(auto2.skin, 1);
        assert.equal(db.needsOrientation(auto2.id, 'conv-alex'), true);

        // Defense-in-depth: dash-prefixed names and ids refused in HubDb
        assert.throws(
          () => db.reserveAgentSpawn({ name: '--help', engine: 'claude', cwd: '/tmp' }),
          /cannot start with "-"/,
        );
        assert.throws(
          () => db.reserveAgentSpawn({ id: '-bad', name: 'Valid', engine: 'claude', cwd: '/tmp' }),
          /cannot start with "-"/,
        );
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-marks parent mail read on --re reply (scoped to recipient) and supports fleacircus mail --file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-mail-re-file-'));
    try {
      const db = new HubDb(join(dir, 'fleacircus.db'));
      try {
        const bruce = db.reserveAgentSpawn({ name: 'Bruce', engine: 'agy', cwd: '/tmp' });
        const dan = db.reserveAgentSpawn({ name: 'Dan', engine: 'claude', cwd: '/tmp' });
        const carl = db.reserveAgentSpawn({ name: 'Carl', engine: 'claude', cwd: '/tmp' });

        // Bruce sends mail #1 to Dan
        const m1 = db.sendMail({ fromId: bruce.id, toId: dan.id, body: 'Review brief' });
        assert.equal(db.unreadMailCount(dan.id), 1);

        // Unrelated agent Carl replying with --re m1.id MUST NOT mark Dan's mail read
        db.sendMail({ fromId: carl.id, toId: bruce.id, replyTo: m1.id, body: 'Snooping' });
        assert.equal(db.unreadMailCount(dan.id), 1);

        // Dan replying with --re m1.id automatically marks m1 read so Dan's Stop hook won't re-fire
        db.sendMail({ fromId: dan.id, toId: bruce.id, replyTo: m1.id, body: 'Review done' });
        assert.equal(db.unreadMailCount(dan.id), 0);
      } finally {
        db.close();
      }

      // mail --file validation errors happen before RPC
      const missingFile = await runAgainstDeadSocket([
        'mail',
        '--to',
        'bruce',
        '--file',
        join(dir, 'does-not-exist.md'),
      ]);
      assert.equal(missingFile.code, 1);
      assert.match(missingFile.err, /mail file not found/);

      const emptyPath = join(dir, 'empty.md');
      writeFileSync(emptyPath, '   \n\n', 'utf8');
      const emptyRes = await runAgainstDeadSocket(['mail', '--to', 'bruce', '--file', emptyPath]);
      assert.equal(emptyRes.code, 1);
      assert.match(emptyRes.err, /mail file is empty/);

      const validPath = join(dir, 'summary.md');
      const bodyText = 'Verdict: keep and fix.\n\nDetails in `/tmp/report.md` (with "quotes").';
      writeFileSync(validPath, `${bodyText}\n`, 'utf8');

      const bothRes = await runAgainstDeadSocket([
        'mail',
        '--to',
        'bruce',
        '--file',
        validPath,
        'inline too',
      ]);
      assert.equal(bothRes.code, 1);
      assert.match(bothRes.err, /cannot combine --file/);

      // mail --file transmits the exact file contents over RPC
      const stubSock = join(dir, 'hub.sock');
      let captured: Record<string, unknown> | null = null;
      const srv = await probeAndListen(stubSock, (sock) => {
        attachLineReader(sock, (line) => {
          const req = JSON.parse(line) as { id: number; params: Record<string, unknown> };
          captured = req.params;
          writeJsonLine(sock, {
            id: req.id,
            ok: true,
            result: {
              id: 77,
              fromId: req.params.fromId,
              toId: req.params.toId,
              body: req.params.body,
            },
          });
        });
      });
      try {
        const outLines: string[] = [];
        const errLines: string[] = [];
        const code = await runCli(
          ['mail', '--to', 'bruce', '--re', '52', '--file', validPath],
          { ...process.env, FLEACIRCUS_HUB_SOCK: stubSock, FLEACIRCUS_AGENT_ID: 'dan' },
          { out: (s) => outLines.push(s), err: (s) => errLines.push(s) },
        );
        assert.equal(code, 0, errLines.join('\n'));
        assert.equal(outLines.join('\n'), 'sent mail #77 (dan -> bruce)');
        assert.deepEqual(captured, {
          fromId: 'dan',
          toId: 'bruce',
          kind: 'mail',
          replyTo: 52,
          body: bodyText,
        });
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports multi-recipient --to and passive --cc and rejects reserved recipients / multi --wait', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-cli-mail-multi-'));
    try {
      const hubErr = await runAgainstDeadSocket(['mail', '--to', 'hub', 'hi']);
      assert.equal(hubErr.code, 1);
      assert.match(hubErr.err, /cannot send mail to hub/);

      const ccHubErr = await runAgainstDeadSocket(['mail', '--to', 'adam', '--cc', 'hub', 'hi']);
      assert.equal(ccHubErr.code, 1);
      assert.match(ccHubErr.err, /cannot send mail to hub/);

      const ccHumanErr = await runAgainstDeadSocket([
        'mail',
        '--to',
        'adam',
        '--cc',
        'human',
        'hi',
      ]);
      assert.equal(ccHumanErr.code, 1);
      assert.match(ccHumanErr.err, /direct mail to human was removed/);

      const multiWaitErr = await runAgainstDeadSocket([
        'mail',
        '--to',
        'adam,bruce',
        '--wait',
        'hi',
      ]);
      assert.equal(multiWaitErr.code, 1);
      assert.match(multiWaitErr.err, /--wait requires a single --to recipient/);

      const stubSock = join(dir, 'hub.sock');
      const captured: Array<Record<string, unknown>> = [];
      let nextId = 10;
      const srv = await probeAndListen(stubSock, (sock) => {
        attachLineReader(sock, (line) => {
          const req = JSON.parse(line) as { id: number; params: Record<string, unknown> };
          captured.push(req.params);
          writeJsonLine(sock, {
            id: req.id,
            ok: true,
            result: {
              id: nextId++,
              fromId: req.params.fromId,
              toId: req.params.toId,
              kind: req.params.kind,
              body: req.params.body,
            },
          });
        });
      });
      try {
        const outLines: string[] = [];
        const errLines: string[] = [];
        const code = await runCli(
          ['mail', '--to', 'adam,bruce,adam', '--cc', 'clara,adam', 'shared update'],
          { ...process.env, FLEACIRCUS_HUB_SOCK: stubSock, FLEACIRCUS_AGENT_ID: 'dan' },
          { out: (s) => outLines.push(s), err: (s) => errLines.push(s) },
        );
        assert.equal(code, 0, errLines.join('\n'));
        assert.deepEqual(outLines, [
          'sent mail #10 (dan -> adam)',
          'sent mail #11 (dan -> bruce)',
          'sent fyi #12 (dan -> clara, cc)',
        ]);
        assert.deepEqual(captured, [
          { fromId: 'dan', toId: 'adam', kind: 'mail', body: 'shared update' },
          { fromId: 'dan', toId: 'bruce', kind: 'mail', body: 'shared update' },
          { fromId: 'dan', toId: 'clara', kind: 'fyi', body: 'shared update' },
        ]);
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
