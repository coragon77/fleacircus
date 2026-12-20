#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const hookScript = join(repoRoot, 'resources', 'agy-hook.mjs');
const targetPath = process.argv[2] || join(homedir(), '.gemini', 'config', 'hooks.json');

const shellQuote = (v) => `'${v.replace(/'/g, "'\\''")}'`;
const guarded = (ev) =>
  `[ -z "$FLEACIRCUS_SOCK" ] && printf '{}\\n' && exit 0; exec ${shellQuote(process.execPath)} ${shellQuote(hookScript)} ${ev}`;
const flat = (ev) => [{ type: 'command', command: guarded(ev), timeout: 5 }];
const grouped = (ev) => [
  { matcher: '*', hooks: [{ type: 'command', command: guarded(ev), timeout: 5 }] },
];

mkdirSync(dirname(targetPath), { recursive: true });
let existing = {};
if (existsSync(targetPath)) {
  const text = readFileSync(targetPath, 'utf8').trim();
  if (text) existing = JSON.parse(text);
}

existing.fleacircus = {
  enabled: true,
  SessionStart: flat('SessionStart'),
  PostToolUse: grouped('PostToolUse'),
  PreInvocation: flat('PreInvocation'),
  PostInvocation: flat('PostInvocation'),
  Stop: flat('Stop'),
};

writeFileSync(targetPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
process.stdout.write(`Installed fleacircus sh-guarded agy hook into ${targetPath}\n`);
