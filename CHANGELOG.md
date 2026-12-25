# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow
semantic versioning.

## [0.1.0] — 2026-12-25

Initial release: a local-first model router that ranks providers and models per
task type using only your own logged runs, ending in a one-click switch.

### Added

- **Append-only JSONL run log** — validated run-event schema (taskType,
  provider, model, tokensIn/Out, costUsd, latencyMs, status, failureReason, ts)
  with atomic append, tail-read, archive rotation, and corrupt-line quarantine.
- **Evidence ranking engine** — Wilson lower bound on success rate (95%) blended
  with EWMA latency (alpha 0.3) and normalized cost-per-1k-tokens, shrunk
  toward a global prior; verified against golden fixtures.
- **Cold-start priors and confidence gating** — vendor claims enter as weak
  pseudo-counts and are outvoted after ~10 real runs; rows under the evidence
  threshold are marked `provisional`.
- **Failure-reason routing rules** as pure functions: `context_overflow`,
  `rate_limit`, `tool_error`, `timeout`, `refusal`.
- **Decision API** — `rank(taskType)`, `pick(taskType, budget)` (best fit plus
  runner-up), and `explain(taskType)` returning scored rows with evidence
  counts and confidence.
- **Switch store** — per-task override, sticky default, auto-pilot mode,
  persisted to a small state file.
- **CLI** — `log | rank | explain | pick | switch | report | replay` with
  subcommand parsing, `--json` output, and `--log`/`--state` overrides.
- **Status-bar web component** (`<shortlist-status-bar>`) — framework-free,
  renders the ranked shortlist, switches on click, shows evidence counts, and
  fires a `shortlist-switch` event.
- **Dashboard** on `node:http` — static page with per-task leaderboards,
  cost/latency trends, and failure-reason breakdown, plus
  `/api/rankings`, `/api/trends`, and `/api/failures` endpoints.
- **MCP server** (stdio) exposing `rank`, `pick`, `explain`, and `log_run` so
  Claude, Codex and Cursor route themselves through the same evidence.
- **Replay simulator** — re-scores the whole history under alternative
  weighting profiles (`balanced`, `cost_first`, `latency_first`,
  `quality_first`, or custom weights) and reports counterfactual cost/latency
  savings and winner-change rate.
- **VS Code extension** — thin wrapper over the unchanged core: status-bar item
  bound to the effective model, webview dashboard, eight command-palette
  commands, and a log watcher; packaged as a `.vsix` via `npm run package:vscode`.
- **Monorepo layout** — npm workspaces with `packages/core` (zero DOM, zero
  VS Code imports, enforced by a no-DOM test), `packages/ui`, and
  `packages/vscode`; strict TypeScript, vitest, tsx; 116 tests across 13 files.