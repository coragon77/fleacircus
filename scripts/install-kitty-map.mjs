#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const BEGIN_MARKER = '# BEGIN_FLEACIRCUS_SHIFT_ENTER';
const END_MARKER = '# END_FLEACIRCUS_SHIFT_ENTER';
const MAP_LINE = 'map --when-focus-on var:fleacircus shift+enter send_text normal,application \\n';
const BLOCK = [
  BEGIN_MARKER,
  '# Scoped to detached fleacircus panes (via OSC 1337 SetUserVar=fleacircus=1).',
  '# Fires only in legacy normal/application mode when Kitty keyboard protocol is off.',
  MAP_LINE,
  END_MARKER,
].join('\n');

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const pathArg = args.find((a) => !a.startsWith('-'));
const targetPath = pathArg || join(homedir(), '.config', 'kitty', 'kitty.conf');

const existing = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : '';
const hasExactMap = existing.split(/\r?\n/).some((line) => line.trim() === MAP_LINE);

if (checkOnly) {
  if (hasExactMap) {
    process.stdout.write(`OK: fleacircus Shift+Enter mapping present in ${targetPath}\n`);
    process.exit(0);
  }
  process.stderr.write(`MISSING: fleacircus Shift+Enter mapping not found in ${targetPath}\n`);
  process.exit(1);
}

mkdirSync(dirname(targetPath), { recursive: true });

let next;
const beginIdx = existing.indexOf(BEGIN_MARKER);
const endIdx = existing.indexOf(END_MARKER);
if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
  const before = existing.slice(0, beginIdx);
  const after = existing.slice(endIdx + END_MARKER.length);
  next = `${before}${BLOCK}${after}`;
  if (!next.endsWith('\n')) next += '\n';
} else if (hasExactMap) {
  next = existing.endsWith('\n') ? existing : `${existing}\n`;
} else {
  const prefix =
    existing.length === 0
      ? ''
      : existing.endsWith('\n\n')
        ? existing
        : existing.endsWith('\n')
          ? `${existing}\n`
          : `${existing}\n\n`;
  next = `${prefix}${BLOCK}\n`;
}

writeFileSync(targetPath, next, 'utf8');
process.stdout.write(
  `Installed fleacircus Shift+Enter mapping into ${targetPath}\nReload running kitty with Ctrl+Shift+F5 (or kitty @ load-config).\n`,
);
