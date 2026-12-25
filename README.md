# Shortlist

**A local-first model router that ranks providers and models per task type using only your own logged runs — cost, latency, success, and failure reason — and ends in a one-click switch in the status bar.**

No database, no vendor claims, no black box: every run you log is an append-only
JSONL line, every ranking prints its evidence count, and below the evidence
threshold the router says *provisional* and defers to you.

## Why Shortlist instead of the alternatives

| Tool | What it does well | What Shortlist adds |
| --- | --- | --- |
| **bench-studio** | Transparent cost ledger and local archive | Ranks routes on *your measured evidence* instead of a curated 37-route catalog nobody has benchmarked on your work |
| **localrouter** | Loads models on demand on your GPU box | Routes by what actually happened on your last 200 runs, not by capability claims |
| **CodexRouter** | Unifies providers, OAuth and quota | The model menu is no longer a human choice — Shortlist tells you which entry to pick and why |
| **Albatross** | Transparent multi-model routing in a TUI | Transparency of config is not transparency of results; Shortlist scores models on outcomes |
| **Misceo** | Cheap-first routing and static quality gates | Learns the gates from your failure reasons and shows the evidence counts behind them |
| **torafirma-skill-router** | Solves context flooding for skills | Solves the same problem for model choice: one ranked shortlist instead of every vendor claim |

## Features

- **Append-only JSONL run log** — every call records task type, provider, model,
  tokens, cost, latency, status and failure reason; inspectable, git-diffable,
  no database to migrate.
- **Evidence ranking per task type** — Wilson lower bound on success rate blended
  with EWMA latency and cost-per-unit, so a model must earn its rank on your runs.
- **Cold-start priors** — vendor claims enter as weak pseudo-counts and are
  outvoted after ~10 runs; every score prints its evidence count and confidence.
- **Failure-reason routing rules as pure functions** — `context_overflow` →
  bigger-context model, `rate_limit` → fallback chain, `tool_error` →
  tool-capable model, `timeout` → faster/cheaper model.
- **Budget-aware `pick(taskType, {maxCostPerRun, maxLatencyMs})`** — returns the
  best model that fits *plus the runner-up*, never a single opaque answer.
- **`explain(taskType)`** — prints the full scored table with sample sizes, so
  the ranking is never a black box.
- **One-click switch** — a framework-free status-bar web component plus a
  `shortlist switch` CLI, with sticky override and auto-pilot modes.
- **Confidence gating** — below the evidence threshold the router says
  *provisional* and defers to your manual picker instead of guessing.
- **Replay simulator** — re-score the whole history under new weighting profiles
  and report the counterfactual cost/latency saving before you adopt them.
- **MCP server** — `rank` / `pick` / `explain` / `log_run`, so Claude, Codex and
  Cursor route themselves through the same evidence.
- **Local dashboard** on `node:http` — per-task leaderboards, cost and latency
  trends, failure-reason breakdown; no framework, no paid service.
- **Strict core/UI split** — `@shortlist/core` has zero DOM and zero VS Code
  imports, so CLI, dashboard, status bar and extension are all thin wrappers.

## Packages

- `packages/core` — pure TypeScript ranking engine, JSONL store, routing rules,
  decision API, switch store, replay simulator, MCP server, and the CLI.
  Zero DOM, zero VS Code imports.
- `packages/ui` — `<shortlist-status-bar>` web component + `node:http` dashboard
  (talks to core only).
- `packages/vscode` — thin VS Code extension wrapper over the unchanged core.

## Install and run

Requires Node 22+. Zero runtime dependencies in the core.

```sh
npm install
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

Subcommands: `log | rank | explain | pick | switch | report | replay`. Every
command accepts `--json` (structured payload on stdout, pipes cleanly into
`jq`) and `--log FILE` / `--state FILE` to override the defaults
(`.shortlist/runs.jsonl` and `.shortlist/state.json`).

### Dashboard

```bash
npm run dashboard            # serves http://127.0.0.1:4173
npm run dashboard -- --port 8080 --log path/to/runs.jsonl
```

Routes: `GET /` (static page with per-task leaderboards, cost/latency trends and
a failure-reason breakdown), `GET /api/rankings[?taskType=<type>]`,
`GET /api/trends[?taskType=<type>]`, `GET /api/failures[?taskType=<type>]`.
Verify with `curl -s localhost:PORT/api/rankings | jq`.

### MCP server

```bash
npm run mcp                                   # reads .shortlist/runs.jsonl
npm run mcp -- --log path/to/runs.jsonl
```

Tools: `rank(taskType)`, `pick(taskType, {maxCostPerRun?, maxLatencyMs?})`,
`explain(taskType)`, and
`log_run(taskType, provider, model, tokensIn, tokensOut, costUsd, latencyMs, status, failureReason?, ts?)`.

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

Programmatic use: `createShortlistMcpServer({ store })` returns an `McpServer`
you can connect to any transport (see `packages/core/test/mcp.test.ts`).

### VS Code extension

```bash
npm run package:vscode        # esbuild bundle + vsce package → release/shortlist-vscode.vsix
code --install-extension release/shortlist-vscode.vsix
```

The extension is a thin adapter over the unchanged core: a status-bar item
bound to the effective model (override → sticky default → router pick, with a
`(provisional)` marker below the evidence threshold), a webview dashboard, and
command-palette commands (`Shortlist: Show Dashboard`,
`Switch Model (ranked shortlist)`, `Clear Model Override`, `Toggle Auto-Pilot`,
`Explain Ranking`, `Rank Models`, `Pick Model`, `Report`). It also watches
`.shortlist/runs.jsonl` and refreshes the status bar whenever the log changes.

## Tests

```sh
npm test          # full vitest suite (116 tests across 13 files)
npm run lint      # tsc --noEmit across all three workspaces
```

Coverage includes the run-event schema and validator, the JSONL store
(round-trip, truncated-last-line, corrupt-line quarantine), golden-fixture
ranking math, cold-start confidence gating, every failure-reason routing rule,
the decision API over a fixture corpus, the switch store, the CLI, the
status-bar component (happy-dom), the dashboard HTTP API, the MCP server, the
replay simulator, and a no-DOM assertion that the core imports neither DOM nor
VS Code.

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

## Becoming a plugin

`@shortlist/core` exposes `runCli`, `createDecisionApi` (rank/pick/explain),
`createSwitchStore`, `JsonlStore`, and `replay` — no DOM, no I/O beyond the
injected paths. The status-bar component, dashboard, MCP server, and VS Code
extension are all thin wrappers over that API, and the same pattern works for
any host:

- **VS Code** — `packages/vscode` binds a `StatusBarItem` to
  `ShortlistService.statusLabel()`, hosts the dashboard in a webview, and shells
  to the CLI for palette commands. Its logic lives in `ShortlistService`
  (`packages/vscode/src/shortlist.ts`), which has no `vscode` imports and is
  unit-tested in plain node.
- **Neovim / TUI** — call `createDecisionApi` + `createSwitchStore` from any
  runtime and render `rank()`/`pick()` however you like; the core never touches
  the DOM.
- **MCP host** — `createShortlistMcpServer({ store })` plugs into any MCP
  client (Claude, Codex, Cursor).
- **Web page** — `defineShortlistStatusBar()` + `createDashboardServer()` give
  you a status bar and dashboard with zero framework.

The rule for every wrapper: add no ranking logic. If a wrapper needs behavior
the core lacks, it belongs in the core.