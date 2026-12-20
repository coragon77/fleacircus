#!/usr/bin/env node
/**
 * Opt-in live 4-engine CLI smoke check (NEVER run by `npm test` — spends minimal tokens).
 * Run manually via `npm run smoke:live` after upgrading claude, pi, vibe, or agy.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubDb } from '../dist/src/hub/db.js';
import { buildEngineLaunch } from '../dist/src/hub/engines.js';
import { HookServer } from '../dist/src/hub/hooks.js';

const dir = mkdtempSync(join(tmpdir(), 'fc-live-smoke-'));
const db = new HubDb(join(dir, 'fleacircus.db'));
const hooksSock = join(dir, 'hooks.sock');
const hubSock = join(dir, 'hub.sock');
const launchDir = join(dir, 'launch');

const rawEventsByAgent = new Map();
const hookServer = new HookServer(hooksSock, db, {
  onAgentChanged: () => {},
  onAskOpened: () => {},
  onAskResolved: () => {},
});
const origProcess = hookServer.processHook.bind(hookServer);
hookServer.processHook = (payload) => {
  const arr = rawEventsByAgent.get(payload.agentId) || [];
  arr.push(`${payload.engine}:${payload.event}`);
  rawEventsByAgent.set(payload.agentId, arr);
  return origProcess(payload);
};

await hookServer.start();

function runProc(cmd, args, env, cwd, timeoutMs = 45_000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: -1, stdout, stderr: `${stderr}\nTIMEOUT` });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

const PROMPT = 'Reply with the single word OK and nothing else. Do not run any tools.';
const specs = [
  { id: 'smoke-claude', engine: 'claude', extraArgs: ['-p', '--no-session-persistence', PROMPT] },
  { id: 'smoke-pi', engine: 'pi', extraArgs: ['-p', '--no-session', '--no-tools', PROMPT] },
  { id: 'smoke-vibe', engine: 'vibe', extraArgs: ['-p', PROMPT] },
  { id: 'smoke-agy', engine: 'agy', extraArgs: ['--disable-slash-commands', '-p', PROMPT] },
];

try {
  const results = await Promise.all(
    specs.map(async (s) => {
      const a = db.reserveAgentSpawn({ id: s.id, name: s.id, engine: s.engine, cwd: dir });
      db.markSpawnRunning(a.id, 1000);
      const launch = buildEngineLaunch({
        agentId: s.id,
        engine: s.engine,
        launchDir,
        hooksSock,
        hubSock,
      });
      const t0 = Date.now();
      const res = await runProc(launch.file, [...launch.args, ...s.extraArgs], launch.env, dir);
      return {
        ...s,
        ...res,
        elapsedMs: Date.now() - t0,
        finalState: db.getAgent(s.id)?.state,
        rawEvents: rawEventsByAgent.get(s.id) || [],
      };
    }),
  );

  for (const r of results) {
    console.log(
      `[${r.engine}] exit=${r.code} (${r.elapsedMs}ms) state=${r.finalState} events=${JSON.stringify(r.rawEvents)}`,
    );
  }
  for (const r of results) {
    assert.equal(r.code, 0, `${r.engine} exited ${r.code}: ${r.stderr}`);
    assert.ok(
      r.rawEvents.some((e) => e.endsWith(':turn_end')),
      `${r.engine} never fired turn_end`,
    );
    assert.equal(r.finalState, 'idle', `${r.engine} expected idle, got ${r.finalState}`);
  }
  console.log('All 4 engines verified live.');
} finally {
  await hookServer.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
