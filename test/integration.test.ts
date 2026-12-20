import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_MAIL_WAIT_TIMEOUT_SEC, runCli } from '../src/cli/index.js';
import { HubDb } from '../src/hub/db.js';
import { HubServer } from '../src/hub/server.js';
import { PtydServer } from '../src/ptyd/server.js';
import {
  AlreadyRunningError,
  NdjsonClient,
  attachLineReader,
  rpcCallOnce,
  writeJsonLine,
} from '../src/shared/protocol.js';
import type { AgentRecord, HubSnapshot } from '../src/shared/types.js';

describe('C1 end-to-end integration (ptyd + hub + restart + detach + 4-verb CLI)', () => {
  it('preserves live detached PTY across a hub restart, refuses duplicate ptyd, and runs all 4 CLI verbs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-e2e-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const detachDir = join(dir, 'detach');
    const launchDir = join(dir, 'launch');
    const clientScript = join(process.cwd(), 'resources', 'detach-client.cjs');

    const kittyHolder: { proc: ChildProcess | null } = { proc: null };
    const ptyd = new PtydServer({
      ptydSock,
      detachDir,
      clientScript,
      launchKittyOverride: ({ dataSock, ctlSock }) => {
        kittyHolder.proc = spawn(process.execPath, [clientScript, dataSock, ctlSock], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return { ok: true };
      },
    });
    await ptyd.start();

    // 1. Single-instance socket guard: second ptyd MUST refuse instead of unlinking!
    const dupPtyd = new PtydServer({ ptydSock, detachDir });
    await assert.rejects(() => dupPtyd.start(), AlreadyRunningError);

    const makeHub = () =>
      new HubServer({
        dbPath,
        hubSock,
        hooksSock,
        ptydSock,
        launchDir,
        commandOverride: () => ({ file: '/bin/sh', args: ['-i'] }),
      });

    let hub = makeHub();
    await hub.start();

    const env = { ...process.env, FLEACIRCUS_HUB_SOCK: hubSock };
    Reflect.deleteProperty(env, 'FLEACIRCUS_AGENT_ID');
    const cli = async (args: string[], extraEnv?: Record<string, string>) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(
        args,
        { ...env, ...extraEnv },
        {
          out: (s) => out.push(s),
          err: (s) => err.push(s),
        },
      );
      return { code, out: out.join('\n'), err: err.join('\n') };
    };

    try {
      // 2. Spawn live shell PTY via CLI `agent spawn` with KITTY_WINDOW_ID set in ptyd env
      //    and verify KITTY_WINDOW_ID / KITTY_LISTEN_ON are stripped from the agent PTY!
      const prevKittyWin = process.env.KITTY_WINDOW_ID;
      const prevKittyListen = process.env.KITTY_LISTEN_ON;
      process.env.KITTY_WINDOW_ID = '999';
      process.env.KITTY_LISTEN_ON = 'unix:/tmp/fake-kitty';
      let sp: { code: number; out: string; err: string };
      try {
        sp = await cli(['agent', 'spawn', 'Dwight', '--engine', 'claude', '--cwd', dir]);
      } finally {
        if (prevKittyWin === undefined) Reflect.deleteProperty(process.env, 'KITTY_WINDOW_ID');
        else process.env.KITTY_WINDOW_ID = prevKittyWin;
        if (prevKittyListen === undefined) Reflect.deleteProperty(process.env, 'KITTY_LISTEN_ON');
        else process.env.KITTY_LISTEN_ON = prevKittyListen;
      }
      assert.equal(sp.code, 0, sp.err);
      assert.match(sp.out, /spawned dwight \(claude\) at seat 8/);

      // 3. Verify embedded PTY stream attach + write works and kitty env vars were stripped
      const streamClient = new NdjsonClient(ptydSock);
      await streamClient.connect();
      let streamOut = '';
      streamClient.onEvent((ev) => {
        if (ev.event === 'pty.data') {
          const d = ev.data as { b64: string };
          streamOut += Buffer.from(d.b64, 'base64').toString('utf8');
        }
      });
      await streamClient.call('attach', { ptyId: 'dwight' });
      await streamClient.call('write', {
        ptyId: 'dwight',
        b64: Buffer.from(
          'echo "LIVE_PTY_CHECK:KW=[$KITTY_WINDOW_ID]:KL=[$KITTY_LISTEN_ON]"\n',
          'utf8',
        ).toString('base64'),
      });
      await waitFor(() => streamOut.includes('LIVE_PTY_CHECK:KW=[]:KL=[]'), 3000);
      streamClient.close();

      // 4. Detach dwight to fake kitty -> verify detached=true and embedded write is refused
      const det = await cli(['agent', 'detach', 'dwight']);
      assert.equal(det.code, 0, det.err);
      await waitFor(() => kittyHolder.proc !== null, 2000);

      await assert.rejects(
        () =>
          rpcCallOnce(ptydSock, 'write', {
            ptyId: 'dwight',
            b64: Buffer.from('nope\n').toString('base64'),
          }),
        /detached/,
      );

      // 5. KILL AND RESTART HUB while dwight stays alive & detached inside ptyd!
      await hub.stop();
      hub = makeHub();
      await hub.start();

      const snap = await rpcCallOnce<HubSnapshot>(hubSock, 'snapshot');
      assert.equal(snap.health.ptydConnected, true);
      assert.equal(snap.agents.length, 1);
      assert.equal(snap.agents[0]?.id, 'dwight');
      assert.equal(snap.agents[0]?.detached, true);
      assert.notEqual(snap.agents[0]?.state, 'exited');

      // Reattach brings dwight back cleanly
      const reat = await cli(['agent', 'reattach', 'dwight']);
      assert.equal(reat.code, 0, reat.err);

      // 6. Removed `ask` CLI verb prints a clear migration hint; `mail --to human` is rejected
      const askRemoved = await cli(['ask', 'Wrap Lager transfer in atomic?'], {
        FLEACIRCUS_AGENT_ID: 'dwight',
      });
      assert.equal(askRemoved.code, 1);
      assert.match(askRemoved.err, /`ask` command was removed/);

      const mailHuman = await cli(['mail', '--to', 'human', 'Hey operator'], {
        FLEACIRCUS_AGENT_ID: 'dwight',
      });
      assert.equal(mailHuman.code, 1);
      assert.match(mailHuman.err, /direct mail to human was removed/);

      // 7. Mail + Inbox + Status CLI verbs
      assert.equal((await cli(['mail', '--to', 'dwight', 'Please run pytest'])).code, 0);
      const inbox = await cli(['inbox', '--agent', 'dwight']);
      assert.equal(inbox.code, 0, inbox.err);
      assert.match(inbox.out, /Please run pytest/);

      const status = await cli(['status']);
      assert.equal(status.code, 0, status.err);
      assert.match(status.out, /1\/18 desks/);

      // 8. Kill dwight -> seat freed and state=exited
      assert.equal((await cli(['agent', 'kill', 'dwight'])).code, 0);
      await waitFor(async () => {
        const agents = await rpcCallOnce<AgentRecord[]>(hubSock, 'agent.list', {
          includeExited: false,
        });
        return agents.length === 0;
      }, 3000);
    } finally {
      await hub.stop();
      await ptyd.stop();
      try {
        kittyHolder.proc?.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconciles exited and revived PTYs after a real hub SIGKILL and refuses kill while ptyd is disconnected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-sigkill-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const detachDir = join(dir, 'detach');
    const launchDir = join(dir, 'launch');

    const ptyd = new PtydServer({ ptydSock, detachDir });
    await ptyd.start();

    const spawnHubChild = () =>
      spawn(process.execPath, [join(process.cwd(), 'dist', 'src', 'hub', 'index.js')], {
        env: {
          ...process.env,
          FLEACIRCUS_HOME: dir,
          FLEACIRCUS_RUN_DIR: dir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    let hubProc: ChildProcess | null = null;
    try {
      // Seed two live PTYs directly in ptyd + matching DB rows via a temporary HubServer,
      // then run the REAL `hub` child process and SIGKILL it mid-flight!
      const seeder = new HubServer({
        dbPath,
        hubSock,
        hooksSock,
        ptydSock,
        launchDir,
        commandOverride: () => ({ file: '/bin/sh', args: ['-i'] }),
      });
      await seeder.start();
      await rpcCallOnce(hubSock, 'agent.spawn', { name: 'Alpha', engine: 'claude', cwd: dir });
      await rpcCallOnce(hubSock, 'agent.spawn', { name: 'Beta', engine: 'claude', cwd: dir });
      // Also mark Alpha as erroneously exited in DB to verify reconciliation revives a live PTY!
      seeder.db.markAgentExited('alpha', 'simulated_stale_row');
      await seeder.stop();

      // Start real child hub process -> reconciles Alpha back to live!
      hubProc = spawnHubChild();
      await waitFor(async () => {
        try {
          const h = await rpcCallOnce<{ ptydConnected: boolean }>(hubSock, 'health');
          return h.ptydConnected === true;
        } catch {
          return false;
        }
      }, 4000);

      const snap1 = await rpcCallOnce<HubSnapshot>(hubSock, 'snapshot');
      const alpha1 = snap1.agents.find((a) => a.id === 'alpha');
      const beta1 = snap1.agents.find((a) => a.id === 'beta');
      assert.ok(alpha1 && alpha1.state !== 'exited', 'alpha live PTY should be revived');
      assert.ok(beta1 && beta1.state !== 'exited');

      // Now SIGKILL the real hub process!
      const exitP = new Promise<void>((res) => hubProc?.once('exit', () => res()));
      hubProc.kill('SIGKILL');
      await exitP;
      hubProc = null;

      // While hub is DEAD, kill Beta's PTY inside ptyd!
      await rpcCallOnce(ptydSock, 'kill', { ptyId: 'beta' });
      await waitFor(async () => {
        const list = await rpcCallOnce<Array<{ ptyId: string }>>(ptydSock, 'list');
        return list.every((p) => p.ptyId !== 'beta');
      }, 3000);

      // Restart real hub child process -> probe-and-unlink recovers stale hub.sock & reconciles!
      hubProc = spawnHubChild();
      await waitFor(async () => {
        try {
          const h = await rpcCallOnce<{ ptydConnected: boolean }>(hubSock, 'health');
          return h.ptydConnected === true;
        } catch {
          return false;
        }
      }, 4000);

      const snap2 = await rpcCallOnce<HubSnapshot>(hubSock, 'snapshot');
      assert.deepEqual(
        snap2.agents.map((a) => a.id),
        ['alpha'],
      );
      const allAgents = await rpcCallOnce<AgentRecord[]>(hubSock, 'agent.list', {
        includeExited: true,
      });
      const alpha2 = allAgents.find((a) => a.id === 'alpha');
      const beta2 = allAgents.find((a) => a.id === 'beta');
      assert.ok(alpha2 && alpha2.state !== 'exited', 'alpha must survive hub SIGKILL');
      assert.equal(
        beta2?.state,
        'exited',
        'beta exited while hub was dead must reconcile to exited',
      );

      // Stop ptyd while hub is up -> agent.kill MUST refuse instead of orphaning the seat!
      await ptyd.stop();
      await waitFor(async () => {
        const h = await rpcCallOnce<{ ptydConnected: boolean }>(hubSock, 'health');
        return h.ptydConnected === false;
      }, 3000);
      await assert.rejects(
        () => rpcCallOnce(hubSock, 'agent.kill', { id: 'alpha' }),
        /ptyd is not connected/,
      );
    } finally {
      if (hubProc && hubProc.exitCode === null) {
        const done = new Promise<void>((res) => hubProc?.once('exit', () => res()));
        hubProc.kill('SIGTERM');
        await done;
      }
      await ptyd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Wave 2 CLI: spoofing guards, correlated mail --wait/--re, and agent spawn passthrough', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-w2-cli-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const captureSock = join(dir, 'capture.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const detachDir = join(dir, 'detach');
    const launchDir = join(dir, 'launch');

    const capturedSpawns: Array<Record<string, unknown>> = [];
    const captureServer = net.createServer((sock) => {
      attachLineReader(sock, (line) => {
        const req = JSON.parse(line) as {
          id: number;
          op: string;
          params?: Record<string, unknown>;
        };
        if (req.op === 'agent.spawn') {
          capturedSpawns.push(req.params ?? {});
          writeJsonLine(sock, {
            id: req.id,
            ok: true,
            result: {
              id: String(req.params?.name ?? 'agent').toLowerCase(),
              name: String(req.params?.name ?? 'agent'),
              engine: String(req.params?.engine ?? 'claude'),
              cwd: String(req.params?.cwd ?? dir),
              seat: 0,
              state: 'spawning',
              atPrompt: false,
              detached: false,
              pid: 4242,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              stateChangedAt: Date.now(),
              waitingOn: [],
            },
          });
        }
      });
    });
    await new Promise<void>((resolve) => captureServer.listen(captureSock, resolve));

    const ptyd = new PtydServer({ ptydSock, detachDir });
    await ptyd.start();

    const hub = new HubServer({
      dbPath,
      hubSock,
      hooksSock,
      ptydSock,
      launchDir,
      commandOverride: () => ({ file: '/bin/sh', args: ['-i'] }),
    });
    await hub.start();

    const baseEnv = { ...process.env, FLEACIRCUS_HUB_SOCK: hubSock };
    Reflect.deleteProperty(baseEnv, 'FLEACIRCUS_AGENT_ID');
    const cli = async (args: string[], extraEnv?: Record<string, string>) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(
        args,
        { ...baseEnv, ...extraEnv },
        {
          out: (s) => out.push(s),
          err: (s) => err.push(s),
        },
      );
      return { code, out: out.join('\n'), err: err.join('\n') };
    };

    const callerDir = mkdtempSync(join(tmpdir(), 'fc-w2-caller-'));
    try {
      // 1. CLI `agent spawn` forwards --prompt, --prompt-file, and `-- <extraArgs...>` untouched
      const cap1 = await cli(
        [
          'agent',
          'spawn',
          'Darryl',
          '--engine',
          'claude',
          '--cwd',
          dir,
          '--prompt',
          'Implement Wave 2 CLI',
          '--',
          '--dangerously-skip-permissions',
          '--model=opus',
          '--effort=xhigh',
        ],
        { FLEACIRCUS_HUB_SOCK: captureSock },
      );
      assert.equal(cap1.code, 0, cap1.err);
      assert.equal(capturedSpawns[0]?.name, 'Darryl');
      assert.equal(capturedSpawns[0]?.engine, 'claude');
      assert.equal(capturedSpawns[0]?.prompt, 'Implement Wave 2 CLI');
      assert.deepEqual(capturedSpawns[0]?.extraArgs, [
        '--dangerously-skip-permissions',
        '--model=opus',
        '--effort=xhigh',
      ]);

      // Missing --prompt-file fails cleanly before sending RPC
      const missingBrief = join(dir, 'does-not-exist.md');
      const capMissing = await cli(
        [
          'agent',
          'spawn',
          '--name',
          'Ghost',
          '--engine',
          'agy',
          '--cwd',
          dir,
          '--prompt-file',
          missingBrief,
        ],
        { FLEACIRCUS_HUB_SOCK: captureSock },
      );
      assert.equal(capMissing.code, 1);
      assert.match(capMissing.err, /prompt file not found:/);
      assert.equal(capturedSpawns.length, 1);

      // Relative --prompt-file resolves against caller's process.cwd(), NOT --cwd <otherDir>
      const otherDir = join(dir, 'other-worktree');
      mkdirSync(otherDir);
      const briefPath = join(callerDir, 'brief.md');
      writeFileSync(briefPath, '# Wave 2 brief\n', 'utf8');
      const prevCwd = process.cwd();
      let cap2: { code: number; out: string; err: string };
      try {
        process.chdir(callerDir);
        cap2 = await cli(
          [
            'agent',
            'spawn',
            '--name',
            'Kelly',
            '--engine',
            'agy',
            '--cwd',
            otherDir,
            '--prompt-file',
            './brief.md',
            '--',
            '--model',
            'gemini-pro',
          ],
          { FLEACIRCUS_HUB_SOCK: captureSock },
        );
      } finally {
        process.chdir(prevCwd);
      }
      assert.equal(cap2.code, 0, cap2.err);
      assert.equal(capturedSpawns[1]?.name, 'Kelly');
      assert.equal(capturedSpawns[1]?.cwd, otherDir);
      assert.equal(capturedSpawns[1]?.promptFile, briefPath);
      assert.deepEqual(capturedSpawns[1]?.extraArgs, ['--model', 'gemini-pro']);

      // End-to-end spawn through HubServer persists extracted model from `-- --model=opus`
      const spDwight = await cli([
        'agent',
        'spawn',
        'Dwight',
        '--engine',
        'claude',
        '--cwd',
        dir,
        '--prompt',
        'Audit Wave 2',
        '--',
        '--model=opus',
      ]);
      assert.equal(spDwight.code, 0, spDwight.err);
      assert.equal(hub.db.getAgent('dwight')?.model, 'opus');

      const spJim = await cli(['agent', 'spawn', 'Jim', '--engine', 'pi', '--cwd', dir]);
      assert.equal(spJim.code, 0, spJim.err);

      // 2. Spoofing guards inside agent sessions (FLEACIRCUS_AGENT_ID set)
      const spoofMail = await cli(['mail', '--from', 'jim', '--to', 'jim', 'Forged sender'], {
        FLEACIRCUS_AGENT_ID: 'dwight',
      });
      assert.equal(spoofMail.code, 1);
      assert.match(spoofMail.err, /cannot spoof another sender/);

      const snoopInbox = await cli(['inbox', '--agent', 'jim'], {
        FLEACIRCUS_AGENT_ID: 'dwight',
      });
      assert.equal(snoopInbox.code, 1);
      assert.match(snoopInbox.err, /cannot read another agent inbox/);

      // Self-addressed --from and --agent remain permitted, and inbox prints peer reply hint
      const legitMail = await cli(['mail', '--from', 'dwight', '--to', 'jim', 'Ping from Dwight'], {
        FLEACIRCUS_AGENT_ID: 'dwight',
      });
      assert.equal(legitMail.code, 0, legitMail.err);
      const humanMail = await cli(['mail', '--to', 'jim', 'Note from human']);
      assert.equal(humanMail.code, 0, humanMail.err);

      const jimInbox = await cli(['inbox', '--agent', 'jim'], { FLEACIRCUS_AGENT_ID: 'jim' });
      assert.equal(jimInbox.code, 0, jimInbox.err);
      assert.match(jimInbox.out, /from dwight: Ping from Dwight/);
      assert.match(jimInbox.out, / {2}reply: fleacircus mail --to dwight --re \d+ "<reply>"/);
      assert.match(jimInbox.out, /from human: Note from human/);
      assert.doesNotMatch(jimInbox.out, /--to human/);

      // 3. `mail --wait` + `mail --re <id>` correlates strictly by replyTo (default timeout = 90s)
      assert.equal(DEFAULT_MAIL_WAIT_TIMEOUT_SEC, 90);
      const waitPromise = cli(['mail', '--to', 'jim', '--wait', 'Can we ship Wave 2?'], {
        FLEACIRCUS_AGENT_ID: 'dwight',
      });
      let waitSettled = false;
      void waitPromise.then(() => {
        waitSettled = true;
      });

      let reqMailId: number | undefined;
      await waitFor(() => {
        const unread = hub.db.readInbox('jim', true);
        const found = unread.find((m) => m.body === 'Can we ship Wave 2?');
        reqMailId = found?.id;
        return reqMailId !== undefined;
      }, 3000);
      assert.ok(reqMailId !== undefined);

      // Unrelated FYI from the same peer MUST be ignored by mail --wait
      const fyiRes = await cli(
        ['mail', '--to', 'dwight', '--kind', 'fyi', 'Unrelated coffee update'],
        { FLEACIRCUS_AGENT_ID: 'jim' },
      );
      assert.equal(fyiRes.code, 0, fyiRes.err);

      // Reply referencing a different mail ID MUST also be ignored
      const wrongRe = await cli(
        ['mail', '--to', 'dwight', '--re', '999999', 'Wrong thread reply'],
        { FLEACIRCUS_AGENT_ID: 'jim' },
      );
      assert.equal(wrongRe.code, 0, wrongRe.err);

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(waitSettled, false, 'unrelated peer mail must not resolve mail --wait');

      // Matching `--re <reqMailId>` resolves mail --wait and marks that reply read
      const matchReply = await cli(
        ['mail', '--to', 'dwight', '--re', String(reqMailId), 'Green light, ship it!'],
        { FLEACIRCUS_AGENT_ID: 'jim' },
      );
      assert.equal(matchReply.code, 0, matchReply.err);

      const waitRes = await waitPromise;
      assert.equal(waitRes.code, 0, waitRes.err);
      assert.match(waitRes.out, /^#\d+ from jim: Green light, ship it!$/);

      const dwightUnread = hub.db.readInbox('dwight', true);
      assert.equal(
        dwightUnread.some((m) => m.body === 'Green light, ship it!'),
        false,
        'correlated reply delivered to mail --wait must be marked read',
      );
      assert.equal(
        dwightUnread.some((m) => m.body === 'Unrelated coffee update'),
        true,
        'unrelated FYI must remain unread in inbox',
      );

      // Bounded timeout on `mail --wait` exits 0 cleanly
      const timeoutRes = await cli(
        ['mail', '--to', 'jim', '--wait', '--timeout', '1', 'Pending reply check'],
        { FLEACIRCUS_AGENT_ID: 'dwight' },
      );
      assert.equal(timeoutRes.code, 0, timeoutRes.err);
      assert.equal(timeoutRes.out.trim(), 'Reply still pending — it will arrive as normal mail.');
    } finally {
      await new Promise<void>((resolve) => captureServer.close(() => resolve()));
      await hub.stop();
      await ptyd.stop();
      rmSync(callerDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('D9: automatically restores non-exited agents with saved sessionId after a ptyd restart while keeping killed agents closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-d9-restore-'));
    const ptydSock = join(dir, 'ptyd.sock');
    const hubSock = join(dir, 'hub.sock');
    const hooksSock = join(dir, 'hooks.sock');
    const dbPath = join(dir, 'fleacircus.db');
    const launchDir = join(dir, 'launch');
    const detachDir = join(dir, 'detach');

    const ptyd1 = new PtydServer({ ptydSock, detachDir });
    let ptyd2: PtydServer | null = null;
    await ptyd1.start();

    const restoredLaunches: Array<{ agentId: string; engine: string; args: string[] }> = [];
    const makeHub = () =>
      new HubServer({
        dbPath,
        hubSock,
        hooksSock,
        ptydSock,
        launchDir,
        commandOverride: ({ agentId, engine }) => ({
          file: '/bin/sh',
          args: ['-c', `echo READY_${agentId}_${engine}; sleep 30`],
        }),
      });

    const hub1 = makeHub();
    let hub2: HubServer | null = null;
    try {
      await hub1.start();

      // Spawn two agents: Amelia (custom display name + explicit skin, kept alive) and
      // Creed (manually killed -> must NOT auto-restore)
      const amelia = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        id: 'amelia',
        name: 'Amelia Lead',
        engine: 'agy',
        cwd: dir,
        seat: 2,
        skin: 11,
        extraArgs: ['--mode=auto'],
      });
      const creed = await rpcCallOnce<AgentRecord>(hubSock, 'agent.spawn', {
        name: 'Creed',
        engine: 'claude',
        cwd: dir,
        seat: 5,
      });
      assert.equal(amelia.seat, 2);
      assert.equal(amelia.name, 'Amelia Lead');
      assert.equal(amelia.skin, 11);
      assert.equal(typeof creed.skin, 'number');
      assert.notEqual(creed.skin, 11);
      assert.ok(creed.sessionId, 'claude spawn must pre-assign a UUID sessionId');
      hub1.db.setAgentSessionId('amelia', 'agy-conv-persist-777');

      // agent.setSkin with onlyIfUnset=true does not clobber an already-persisted skin
      const unchanged = await rpcCallOnce<AgentRecord>(hubSock, 'agent.setSkin', {
        id: 'amelia',
        skin: 2,
        onlyIfUnset: true,
      });
      assert.equal(unchanged.skin, 11);

      // Hot-desk move via agent.setSeat persists across ptyd restart
      const moved = await rpcCallOnce<AgentRecord>(hubSock, 'agent.setSeat', {
        id: 'amelia',
        seat: 14,
      });
      assert.equal(moved.seat, 14);

      // Manually kill Creed -> must remain exited after ptyd restart
      await rpcCallOnce(hubSock, 'agent.kill', { id: 'creed' });
      assert.equal(hub1.db.getAgent('creed')?.state, 'exited');

      // Stop hub1 first, then cleanly stop ptyd1 (shuttingDown suppresses false pty.exit)
      await hub1.stop();
      await ptyd1.stop();

      // Simulate a fresh ptyd PID (as happens on real ptyd restart / PC reboot)
      const seedDb = new HubDb(dbPath);
      seedDb.setAgentPtydPid('amelia', process.pid - 1);
      seedDb.close();

      ptyd2 = new PtydServer({ ptydSock, detachDir });
      await ptyd2.start();

      hub2 = new HubServer({
        dbPath,
        hubSock,
        hooksSock,
        ptydSock,
        launchDir,
        commandOverride: ({ agentId, engine }) => {
          restoredLaunches.push({ agentId, engine, args: [] });
          return {
            file: '/bin/sh',
            args: ['-c', `echo RESTORED_${agentId}; sleep 30`],
          };
        },
      });
      await hub2.start();

      // Amelia was working before ptyd restart -> D9 restores her as waiting (atPrompt=false until SessionStart); Creed stays exited!
      await waitFor(() => {
        const a = hub2?.db.getAgent('amelia');
        return Boolean(
          a &&
            a.state === 'waiting' &&
            a.atPrompt === false &&
            a.ptydPid === process.pid &&
            a.pid !== null,
        );
      }, 3000);

      const restoredAmelia = hub2.db.getAgent('amelia');
      assert.ok(restoredAmelia);
      assert.equal(restoredAmelia.name, 'Amelia Lead');
      assert.equal(restoredAmelia.seat, 14);
      assert.equal(restoredAmelia.skin, 11);
      assert.equal(restoredAmelia.sessionId, 'agy-conv-persist-777');
      assert.deepEqual(restoredAmelia.extraArgs, ['--mode=auto']);
      assert.equal(hub2.db.getAgent('creed')?.state, 'exited');
      assert.deepEqual(
        restoredLaunches.map((r) => r.agentId),
        ['amelia'],
      );
    } finally {
      if (hub2) await hub2.stop();
      if (ptyd2) await ptyd2.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
}
