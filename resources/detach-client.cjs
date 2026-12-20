#!/usr/bin/env node
'use strict';

/**
 * detach-client — kitty side of fleacircus's live PTY detach bridge.
 * Plain Node 24, zero dependencies.
 *
 * Usage: node detach-client.cjs <dataSock> <ctlSock>
 */
const { spawnSync } = require('node:child_process');
const net = require('node:net');

const [dataSock, ctlSock] = process.argv.slice(2);
if (!dataSock || !ctlSock) {
  console.error('usage: detach-client <dataSock> <ctlSock>');
  process.exit(2);
}

const out = process.stdout;
const size = () => {
  if (out.isTTY && typeof out.getWindowSize === 'function') {
    const [cols, rows] = out.getWindowSize();
    return [cols, rows];
  }
  return [80, 24];
};

// Configure true byte-transparent TTY mode synchronously BEFORE opening sockets
// so the first replayed byte cannot hit kernel OPOST/ONLCR (\n -> \r\n).
// Node's setRawMode(true) leaves OPOST/ONLCR enabled; stty -opost clears it on
// the shared slave PTY, and Node restores the startup termios on exit.
if (process.stdin.isTTY) {
  try {
    process.stdin.setRawMode(true);
  } catch {
    /* fallback line-wise */
  }
  try {
    spawnSync('stty', ['-opost'], { stdio: ['inherit', 'ignore', 'ignore'] });
  } catch {
    /* best-effort if stty is unavailable */
  }
}

// Tag this Kitty pane with user variable `fleacircus=1` (base64("1") === "MQ==")
// so `~/.config/kitty/kitty.conf` can scope `Shift+Enter -> \n` (legacy fallback when
// Kitty keyboard protocol is off) exclusively to detached fleacircus panes across both
// `kitty @ launch` and standalone `kitty` launch paths.
if (out.isTTY) {
  try {
    out.write('\x1b]1337;SetUserVar=fleacircus=MQ==\x07');
  } catch {
    /* stdout gone */
  }
}

let done = false;
const data = net.connect(dataSock);
const ctl = net.connect(ctlSock);

const finish = (msg) => {
  if (done) return;
  done = true;
  try {
    if (msg) out.write(msg);
  } catch {
    /* stdout gone */
  }
  try {
    data.destroy();
  } catch {
    /* gone */
  }
  try {
    ctl.destroy();
  } catch {
    /* gone */
  }
  process.exit(0);
};

const sendSize = (t) => {
  const [cols, rows] = size();
  try {
    ctl.write(`${JSON.stringify({ t, cols, rows })}\n`);
  } catch {
    /* ctl gone */
  }
};

ctl.on('connect', () => sendSize('hello'));
ctl.on('data', (buf) => {
  for (const line of buf.toString().split('\n')) {
    if (!line.trim()) continue;
    try {
      if (JSON.parse(line).t === 'bye') finish('');
    } catch {
      /* ignore */
    }
  }
});
if (out.isTTY) out.on('resize', () => sendSize('resize'));

process.stdin.resume();
process.stdin.on('data', (d) => {
  try {
    data.write(d);
  } catch {
    /* data gone */
  }
});

data.on('data', (d) => {
  try {
    out.write(d);
  } catch {
    /* stdout gone */
  }
});
data.on('close', () => finish('\r\n\x1b[2m— fleacircus bridge closed —\x1b[0m\r\n'));
data.on('error', () => finish('\r\n[fleacircus bridge gone]\r\n'));
ctl.on('close', () => finish(''));
ctl.on('error', () => finish(''));
process.on('SIGTERM', () => finish(''));
process.on('SIGHUP', () => finish(''));
