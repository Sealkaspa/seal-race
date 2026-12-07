/** Seal Race game server entry: `pnpm -C apps/seal-race-server start`. */
import { loadConfig } from './config.ts';
import { startServer } from './server.ts';

const cfg = loadConfig();
const srv = await startServer(cfg, (line) => console.error(`[seal-race-server] ${line}`));
console.log(`[seal-race-server] listening on ws://${cfg.host}:${srv.port}/ws (health: http://${cfg.host}:${srv.port}/health${srv.metricsPort !== null ? `, metrics: http://${cfg.host}:${srv.metricsPort}/metrics` : ""})`);

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (stopping) process.exit(1);
    stopping = true;
    void srv.close().then(() => process.exit(0));
  });
}
