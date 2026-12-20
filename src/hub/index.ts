import { resolveRuntimePaths } from '../shared/protocol.js';
import { HubServer } from './server.js';

const paths = resolveRuntimePaths();
const hub = new HubServer({
  dbPath: paths.dbPath,
  hubSock: paths.hubSock,
  hooksSock: paths.hooksSock,
  ptydSock: paths.ptydSock,
  launchDir: paths.launchDir,
  configPath: paths.configPath,
});

await hub.start();
process.stdout.write(`fleacircus-hub listening on ${paths.hubSock} (pid ${process.pid})\n`);

const shutdown = async () => {
  await hub.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
