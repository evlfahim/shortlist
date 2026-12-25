import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  TASK_TYPES,
  createDecisionApi,
  type DecisionApi,
  type RunEvent,
  type TaskType
} from '@shortlist/core';

export interface DashboardOptions {
  /** Port to listen on. 0 picks a free port. Default 0. */
  port?: number;
  /** Host to bind. Default 127.0.0.1. */
  host?: string;
}

export interface DashboardServer {
  /** Start listening. Resolves with the bound address. */
  listen(): Promise<{ port: number; host: string; url: string }>;
  /** Stop the server (waits for connections to close). */
  close(): Promise<void>;
  /** The bound address (valid after listen()). */
  address(): { port: number; host: string; url: string };
  /** The underlying node:http server. */
  server: Server;
}

interface FailureBucket {
  reason: string;
  count: number;
  share: number;
}

interface TrendPoint {
  day: string;
  runs: number;
  costUsd: number;
  avgLatencyMs: number;
  successRate: number;
}

export interface RankingsPayload {
  taskTypes: TaskType[];
  rankings: Record<string, ReturnType<DecisionApi['rank']>>;
}

export interface TrendsPayload {
  taskTypes: TaskType[];
  trends: Record<string, TrendPoint[]>;
}

export interface FailuresPayload {
  taskTypes: TaskType[];
  failures: Record<string, FailureBucket[]>;
}

function isTaskType(s: string): s is TaskType {
  return (TASK_TYPES as readonly string[]).includes(s);
}

function dayOf(ts: string): string {
  return ts.slice(0, 10); // ISO timestamps normalize to YYYY-MM-DD prefix
}

/** Per-task-type failure-reason breakdown, sorted by count desc. */
export function failureBreakdown(events: RunEvent[], taskType: TaskType): FailureBucket[] {
  const scoped = events.filter((e) => e.taskType === taskType);
  const counts = new Map<string, number>();
  let total = 0;
  for (const e of scoped) {
    if (e.status !== 'error' || e.failureReason == null) continue;
    counts.set(e.failureReason, (counts.get(e.failureReason) ?? 0) + 1);
    total++;
  }
  const buckets: FailureBucket[] = [];
  for (const [reason, count] of counts) {
    buckets.push({ reason, count, share: total > 0 ? count / total : 0 });
  }
  buckets.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  return buckets;
}

/** Per-task-type daily cost/latency/success trends, sorted by day asc. */
export function dailyTrends(events: RunEvent[], taskType: TaskType): TrendPoint[] {
  const scoped = events.filter((e) => e.taskType === taskType);
  const byDay = new Map<string, RunEvent[]>();
  for (const e of scoped) {
    const day = dayOf(e.ts);
    const arr = byDay.get(day);
    if (arr) arr.push(e);
    else byDay.set(day, [e]);
  }
  const points: TrendPoint[] = [];
  for (const [day, evs] of byDay) {
    const cost = evs.reduce((s, e) => s + e.costUsd, 0);
    const lat = evs.reduce((s, e) => s + e.latencyMs, 0) / evs.length;
    const ok = evs.filter((e) => e.status === 'ok').length;
    points.push({
      day,
      runs: evs.length,
      costUsd: cost,
      avgLatencyMs: lat,
      successRate: ok / evs.length
    });
  }
  points.sort((a, b) => a.day.localeCompare(b.day));
  return points;
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shortlist dashboard</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 2rem auto; max-width: 960px; padding: 0 1rem; }
  h1 { font-size: 1.4rem; }
  nav { display: flex; gap: .5rem; flex-wrap: wrap; margin: 1rem 0; }
  nav button { font: inherit; padding: .3rem .8rem; border: 1px solid #8884; border-radius: 999px; background: transparent; cursor: pointer; }
  nav button.active { background: #4a7cff; color: #fff; border-color: #4a7cff; }
  table { border-collapse: collapse; width: 100%; margin: .5rem 0 1.5rem; }
  th, td { text-align: left; padding: .35rem .6rem; border-bottom: 1px solid #8883; }
  th { font-weight: 600; }
  .provisional { color: #b58900; font-style: italic; }
  .confirmed { color: #2aa198; }
  section h2 { font-size: 1.05rem; margin-top: 1.5rem; }
  .muted { opacity: .7; font-size: .85rem; }
</style>
</head>
<body>
<h1>Shortlist dashboard</h1>
<p class="muted">Local-first model router — ranked on your own logged runs.</p>
<nav id="tabs"></nav>
<section id="content">Loading…</section>
<script>
  const state = { taskType: null };
  const fmt = {
    usd: (n) => '$' + n.toFixed(4),
    ms: (n) => Math.round(n) + 'ms',
    pct: (n) => (n * 100).toFixed(1) + '%'
  };

  async function getJson(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(url + ' -> ' + r.status);
    return r.json();
  }

  function renderRankings(rows) {
    if (!rows.length) return '<p class="muted">No runs recorded for this task type.</p>';
    const head = '<tr><th>#</th><th>Provider/Model</th><th>Score</th><th>Wilson</th><th>EWMA latency</th><th>$/1k tokens</th><th>Evidence</th><th>Confidence</th></tr>';
    const body = rows.map((r, i) =>
      '<tr><td>' + (i + 1) + '</td><td>' + r.provider + '/' + r.model + '</td>' +
      '<td>' + r.score.toFixed(4) + '</td><td>' + r.wilsonLower.toFixed(4) + '</td>' +
      '<td>' + fmt.ms(r.ewmaLatencyMs) + '</td><td>' + fmt.usd(r.costPer1kTokens) + '</td>' +
      '<td>' + r.evidence + '</td><td class="' + r.confidence + '">' + r.confidence + '</td></tr>'
    ).join('');
    return '<table>' + head + body + '</table>';
  }

  function renderTrends(points) {
    if (!points.length) return '<p class="muted">No trend data.</p>';
    const head = '<tr><th>Day</th><th>Runs</th><th>Cost</th><th>Avg latency</th><th>Success rate</th></tr>';
    const body = points.map((p) =>
      '<tr><td>' + p.day + '</td><td>' + p.runs + '</td><td>' + fmt.usd(p.costUsd) + '</td>' +
      '<td>' + fmt.ms(p.avgLatencyMs) + '</td><td>' + fmt.pct(p.successRate) + '</td></tr>'
    ).join('');
    return '<table>' + head + body + '</table>';
  }

  function renderFailures(buckets) {
    if (!buckets.length) return '<p class="muted">No failures recorded.</p>';
    const head = '<tr><th>Failure reason</th><th>Count</th><th>Share</th></tr>';
    const body = buckets.map((b) =>
      '<tr><td>' + b.reason + '</td><td>' + b.count + '</td><td>' + fmt.pct(b.share) + '</td></tr>'
    ).join('');
    return '<table>' + head + body + '</table>';
  }

  async function render() {
    const t = state.taskType;
    const [rank, trends, failures] = await Promise.all([
      getJson('/api/rankings?taskType=' + t),
      getJson('/api/trends?taskType=' + t),
      getJson('/api/failures?taskType=' + t)
    ]);
    document.getElementById('content').innerHTML =
      '<section><h2>Leaderboard — ' + t + '</h2>' + renderRankings(rank.rows) + '</section>' +
      '<section><h2>Cost &amp; latency trends</h2>' + renderTrends(trends.trends[t]) + '</section>' +
      '<section><h2>Failure reasons</h2>' + renderFailures(failures.failures[t]) + '</section>';
  }

  async function init() {
    const meta = await getJson('/api/rankings');
    state.taskType = meta.taskTypes[0] ?? null;
    const tabs = document.getElementById('tabs');
    tabs.innerHTML = meta.taskTypes.map((t) =>
      '<button data-task="' + t + '">' + t + '</button>'
    ).join('');
    tabs.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-task]');
      if (!btn) return;
      state.taskType = btn.dataset.task;
      for (const b of tabs.querySelectorAll('button')) b.classList.toggle('active', b === btn);
      render();
    });
    const first = tabs.querySelector('button');
    if (first) first.classList.add('active');
    if (state.taskType) await render();
    else document.getElementById('content').innerHTML = '<p class="muted">No runs logged yet.</p>';
  }

  init().catch((err) => {
    document.getElementById('content').textContent = 'Error: ' + err.message;
  });
</script>
</body>
</html>
`;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function send404(res: ServerResponse, path: string): void {
  sendJson(res, 404, { error: `not found: ${path}` });
}

/**
 * Build the dashboard server over a run-event corpus. Pure node:http, no framework.
 * Routes: GET / (static page), /api/rankings, /api/trends, /api/failures.
 * The three API endpoints accept ?taskType=<type>; without it they return all task types.
 */
export function createDashboardServer(
  events: RunEvent[],
  opts: DashboardOptions = {}
): DashboardServer {
  const api = createDecisionApi(events);
  const port = opts.port ?? 0;
  const host = opts.host ?? '127.0.0.1';

  const rankingsFor = (taskType: TaskType): RankingsPayload['rankings'][string] => api.rank(taskType);

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;
    const taskParam = url.searchParams.get('taskType');

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: `method ${req.method} not allowed` });
      return;
    }

    if (path === '/' || path === '/index.html') {
      sendHtml(res, 200, PAGE);
      return;
    }

    if (path === '/api/rankings') {
      if (taskParam != null) {
        if (!isTaskType(taskParam)) {
          sendJson(res, 400, { error: `unknown taskType "${taskParam}"` });
          return;
        }
        sendJson(res, 200, { taskType: taskParam, rows: rankingsFor(taskParam) });
        return;
      }
      const rankings: RankingsPayload['rankings'] = {};
      for (const t of TASK_TYPES) rankings[t] = rankingsFor(t);
      sendJson(res, 200, { taskTypes: [...TASK_TYPES], rankings });
      return;
    }

    if (path === '/api/trends') {
      if (taskParam != null) {
        if (!isTaskType(taskParam)) {
          sendJson(res, 400, { error: `unknown taskType "${taskParam}"` });
          return;
        }
        sendJson(res, 200, { taskType: taskParam, trends: dailyTrends(events, taskParam) });
        return;
      }
      const trends: TrendsPayload['trends'] = {};
      for (const t of TASK_TYPES) trends[t] = dailyTrends(events, t);
      sendJson(res, 200, { taskTypes: [...TASK_TYPES], trends });
      return;
    }

    if (path === '/api/failures') {
      if (taskParam != null) {
        if (!isTaskType(taskParam)) {
          sendJson(res, 400, { error: `unknown taskType "${taskParam}"` });
          return;
        }
        sendJson(res, 200, { taskType: taskParam, failures: failureBreakdown(events, taskParam) });
        return;
      }
      const failures: FailuresPayload['failures'] = {};
      for (const t of TASK_TYPES) failures[t] = failureBreakdown(events, t);
      sendJson(res, 200, { taskTypes: [...TASK_TYPES], failures });
      return;
    }

    send404(res, path);
  }

  const server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  let bound = { port, host, url: `http://${host}:${port}` };

  return {
    server,
    listen(): Promise<{ port: number; host: string; url: string }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          if (addr == null || typeof addr === 'string') {
            reject(new Error('failed to bind dashboard server'));
            return;
          }
          bound = { port: addr.port, host, url: `http://${host}:${addr.port}` };
          resolve(bound);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
    address() {
      return bound;
    }
  };
}