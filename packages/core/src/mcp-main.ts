import { startStdioServer } from './mcp.js';

const logIdx = process.argv.indexOf('--log');
const logPath = logIdx !== -1 ? process.argv[logIdx + 1] : undefined;

await startStdioServer(logPath !== undefined ? { logPath } : {});