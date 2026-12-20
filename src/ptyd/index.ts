import { spawn } from 'node:child_process';
import { resolveRuntimePaths } from '../shared/protocol.js';
import { PtydServer } from './server.js';

// --daemon re-execs ptyd in its own detached session (setsid) so terminal SIGHUP/SIGINT never kills live PTYs.
if (process.argv.includes('--daemon')) {
  const args = process.argv.slice(1).filter((a) => a !== '--daemon');
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, FLEACIRCUS_PTYD_DAEMON: '1' },
  });
  child.unref();
  process.stdout.write(`fleacircus-ptyd daemon started (pid ${child.pid})\n`);
  process.exit(0);
}

const isDaemon = process.env.FLEACIRCUS_PTYD_DAEMON === '1';
const paths = resolveRuntimePaths();
const server = new PtydServer({
  ptydSock: paths.ptydSock,
  detachDir: paths.detachDir,
});

await server.start();
process.stdout.write(`fleacircus-ptyd listening on ${paths.ptydSock} (pid ${process.pid})\n`);

const shutdown = async () => {
  await server.stop();
  process.exit(0);
};
process.on('SIGHUP', () => {
  /* stay alive when controlling terminal closes */
});
if (!isDaemon) {
  process.on('SIGINT', () => void shutdown());
}
process.on('SIGTERM', () => void shutdown());
