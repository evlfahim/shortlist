# Shortlist

A local-first model router that ranks providers and models per task type using
only your own logged runs — cost, latency, success, and failure reason — and
ends in a one-click switch in the status bar.

## Packages

- `packages/core` — pure TypeScript ranking engine, JSONL store, routing rules,
  decision API, switch store, and the CLI. Zero DOM, zero VS Code imports.
- `packages/ui` — status-bar web component + dashboard (talks to core only).
- `packages/vscode` — thin VS Code extension wrapper over the unchanged core.

## Quick start

```sh
npm install
npm test          # full suite (vitest)
npm run typecheck # tsc --noEmit across the repo
```

### CLI

```sh
npm run cli -- log refactor openai/gpt-4o --cost 0.0993 --latency-ms 1191 --tokens-in 2852 --tokens-out 667
npm run cli -- rank refactor --json
npm run cli -- explain refactor
npm run cli -- pick refactor --max-cost 0.15 --max-latency-ms 5000
npm run cli -- switch refactor anthropic/claude-sonnet-4   # one-click override
npm run cli -- switch --sticky local/llama-3.1-70b
npm run cli -- switch --autopilot off
npm run cli -- report
npm run cli -- replay --profile cost_first          # counterfactual savings
npm run cli -- replay --weights success=1,latency=0.05,cost=0.05 --json
```

Subcommands: `log | rank | explain | pick | switch | report | replay`. Every command
accepts `--json` (structured payload on stdout, pipes cleanly into `jq`) and
`--log FILE` / `--state FILE` to override the defaults
(`.shortlist/runs.jsonl` and `.shortlist/state.json`).

## Data format

Append-only JSONL; one event per line, git-diffable, no database:

```json
{"taskType":"refactor","provider":"openai","model":"gpt-4o","tokensIn":2852,"tokensOut":667,"costUsd":0.0993,"latencyMs":1191,"status":"ok","failureReason":null,"ts":"2026-12-01T00:00:00.000Z"}
```

Task types: `refactor, bugfix, tests, docs, chat, codegen`.
Failure reasons: `context_overflow, rate_limit, tool_error, timeout, refusal, other`.

## Ranking math

Per task type, each provider/model pair is scored as:

```
score = wilsonLower(success) * w.success
      - (ewmaLatency / maxLatency) * w.latency
      - (costPer1kTokens / maxCost) * w.cost
```

- Wilson lower bound on the success rate (95% confidence), shrunk toward the
  global success rate with a cold-start prior (default 5 pseudo-runs).
- EWMA latency (alpha 0.3) over the model's runs in time order.
- Cost per 1k tokens, normalized against the worst model in the task.
- Vendor claims enter as weak pseudo-counts (default 2) and are outvoted after
  ~10 real runs; rows under the evidence threshold (10) are marked
  `provisional` and the router defers to your manual picker.

## Replay simulator

`replay(events, profile, taskTypes)` re-scores the whole history under an
alternative weighting profile and reports the counterfactual saving before you
adopt it: for each task type it compares the baseline winner with the winner
under the candidate weights, and the counterfactual cost/latency is the mean
per-run cost/latency of each winner's actual historical runs. Savings are
`baseline − candidate` (positive = the candidate profile is cheaper/faster),
plus a `winnerChangeRate` showing how many task types would switch models.
Built-in profiles: `balanced`, `cost_first`, `latency_first`, `quality_first`,
or any custom `--weights success=…,latency=…,cost=…` spec. `replayProfiles()`
replays several candidates at once and sorts them by cost saving.

```ts
import { replay, TASK_TYPES } from '@shortlist/core';
const res = replay(events, { name: 'cost_first', weights: { success: 0.6, latency: 0.1, cost: 1.0 } }, TASK_TYPES);
console.log(res.costSavingUsd, res.latencySavingMs, res.winnerChangeRate);
```

## Wrapping the core as a plugin

`@shortlist/core` exposes `runCli`, `createDecisionApi` (rank/pick/explain),
`createSwitchStore`, and `JsonlStore` — no DOM, no I/O beyond the injected
paths. The status-bar component, dashboard, MCP server, and VS Code extension
are all thin wrappers over that API.

## Status-bar component

`@shortlist/ui` ships `<shortlist-status-bar>`, a framework-free web component
that renders the ranked shortlist for a task type and switches on click, using
only the core API:

```ts
import { createDecisionApi, createSwitchStore } from '@shortlist/core';
import { defineShortlistStatusBar } from '@shortlist/ui';

defineShortlistStatusBar(); // registers <shortlist-status-bar>
const el = document.createElement('shortlist-status-bar');
el.configure({
  api: createDecisionApi(runs),
  switchStore: createSwitchStore('.shortlist/state.json'),
  taskType: 'refactor',
  budget: { maxCostPerRun: 0.05 } // optional
});
document.body.appendChild(el);
el.addEventListener('shortlist-switch', (e) => console.log(e.detail));
```

Each entry shows its evidence count and confidence; provisional rows are
dashed. Clicking an entry persists a per-task override through the core
`SwitchStore` and fires a bubbling `shortlist-switch` event with
`{ taskType, modelId, provider, model, alreadyActive }`.

## Dashboard

`@shortlist/ui` ships a `node:http` dashboard — no framework, no paid service:

```bash
npm run dashboard            # serves http://127.0.0.1:4173
npm run dashboard -- --port 8080 --log path/to/runs.jsonl
```

```ts
import { createDashboardServer } from '@shortlist/ui';
const srv = createDashboardServer(runs, { port: 0 }); // 0 = free port
const { url } = await srv.listen();
```

Routes:

- `GET /` — static page with per-task leaderboards, cost/latency trends and a
  failure-reason breakdown (task-type tabs, no build step)
- `GET /api/rankings[?taskType=<type>]` — scored rows per task type (all types
  without the query param)
- `GET /api/trends[?taskType=<type>]` — daily runs, cost, avg latency, success rate
- `GET /api/failures[?taskType=<type>]` — failure-reason buckets with shares

Verify with `curl -s localhost:PORT/api/rankings | jq`.

## MCP server

`@shortlist/core` exposes the decision API over MCP (stdio) so Claude, Codex
and Cursor can route themselves through the same evidence:

```bash
npm run mcp                                   # reads .shortlist/runs.jsonl
npm run mcp -- --log path/to/runs.jsonl
```

Tools:

- `rank(taskType)` — scored, sorted rows with evidence counts and confidence
- `pick(taskType, {maxCostPerRun?, maxLatencyMs?})` — best model that fits the
  budget plus the runner-up and a human-readable reason
- `explain(taskType)` — full scored table with sample sizes and active weights
- `log_run(taskType, provider, model, tokensIn, tokensOut, costUsd, latencyMs,
  status, failureReason?, ts?)` — append one run to the JSONL log

Example client config:

```json
{
  "mcpServers": {
    "shortlist": {
      "command": "npx",
      "args": ["tsx", "packages/core/src/mcp-main.ts", "--log", ".shortlist/runs.jsonl"]
    }
  }
}
```

Programmatic use: `createShortlistMcpServer({ store })` returns an
`McpServer` you can connect to any transport (see
`packages/core/test/mcp.test.ts` for an in-memory smoke test).

## VS Code extension

`packages/vscode` is a thin adapter over the unchanged core — it adds no
ranking logic. It provides:

- a **status-bar item** bound to `ShortlistService.statusLabel()` showing the
  effective model for the current task type (override → sticky default →
  router pick), with a `(provisional)` marker below the evidence threshold;
  clicking it opens the dashboard webview
- a **webview dashboard** rendering the ranked table (score, Wilson lower
  bound, EWMA latency, $/1k tokens, evidence count, confidence) for the
  configured task type
- **command-palette commands**: `Shortlist: Show Dashboard`,
  `Switch Model (ranked shortlist)` (quick-pick over the ranked rows),
  `Clear Model Override`, `Toggle Auto-Pilot`, `Explain Ranking`,
  `Rank Models`, `Pick Model`, `Report` — the last four shell out to the core
  CLI via `runCli()`
- a file-system watcher on `.shortlist/runs.jsonl` that refreshes the status
  bar whenever the log changes on disk

The extension logic lives in `ShortlistService` (`packages/vscode/src/shortlist.ts`),
which has no `vscode` imports and is unit-tested in plain node — the same
pattern any other wrapper (Neovim, TUI) can follow.

Package it into a `.vsix` (emitted to `release/`, which is git-ignored):

```bash
npm run package:vscode        # esbuild bundle + vsce package
code --install-extension release/shortlist-vscode.vsix
```
