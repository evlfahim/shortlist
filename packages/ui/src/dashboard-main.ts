import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { JsonlStore, parseRunEvent, type RunEvent } from '@shortlist/core';
import { createDashboardServer } from './dashboard.js';

/**
 * Entry point: `npm run dashboard [-- --port 4173] [-- --log path/to/runs.jsonl]`.
 * Reads the run corpus from the JSONL store (default: packages/core/.shortlist/runs.jsonl)
 * and serves the dashboard on node:http.
 */
function parseArgs(argv: string[]): { port: number; logPath: string } {
  let port = 4173;
  let logPath = join(process.cwd(), 'packages', 'core', '.shortlist', 'runs.jsonl');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port') {
      port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else if (arg === '--log') {
      logPath = argv[++i]!;
    } else if (arg.startsWith('--log=')) {
      logPath = arg.slice('--log='.length);
    }
  }
  if (!Number.isFinite(port) || port < 0) {
    throw new Error(`--port must be a number, got "${argv.join(' ')}"`);
  }
  return { port, logPath };
}

const { port, logPath } = parseArgs(process.argv.slice(2));

if (!existsSync(logPath)) {
  console.error(`No run log at ${logPath} — log some runs first (shortlist log ...).`);
  process.exit(2);
}

const store = new JsonlStore(logPath);
const { events, corrupt } = store.readAll();
if (corrupt.length > 0) {
  console.error(`Quarantined ${corrupt.length} corrupt line(s) from ${logPath}.`);
}

const srv = createDashboardServer(events, { port });
srv.listen().then((addr) => {
  console.log(`Shortlist dashboard on ${addr.url} (${events.length} run(s) loaded)`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    srv.close().then(() => process.exit(0));
  });
}