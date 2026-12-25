# Shortlist

> A local-first model router that ranks providers and models per task type using only your own logged runs — cost, latency, success, and failure reason — and ends in a one-click switch in the status bar.

Task: ModelShortlist: local-first model router that ranks providers/models per task type using your own past runs (cost, latency, failure reason) and ends in a one-click switch in the status bar; better than model pickers by ranking on your evidence instead of vendor claims, later a VS Code plugin #productivity #vscode #web _(idea from Jarvis)_

## Why it is better than what exists
- bench-studio: keeps the transparent cost ledger and local archive, but ranks routes on your measured evidence instead of a curated 37-route catalog nobody has benchmarked on your work
- localrouter: great at loading models on demand on your GPU box, but it routes by capability, not by what actually happened on your last 200 runs
- CodexRouter: unifies providers, OAuth and quota, yet the model menu is still a human choice — Shortlist tells you which entry to pick and why
- Albatross: transparent multi-model routing in a TUI, but transparency of config is not transparency of results; Shortlist scores models on outcomes
- Misceo: cheap-first routing and quality gates are static rules; Shortlist learns the gates from your failure reasons and shows the evidence counts behind them
- torafirma-skill-router: solves context flooding for skills; Shortlist solves the same problem for model choice by exposing one ranked shortlist instead of every vendor claim

## Features
- Append-only JSONL run log: every call records task type, provider, model, tokens, cost, latency, status and failure reason — inspectable, git-diffable, no database to migrate
- Evidence ranking per task type: Wilson lower bound on success rate blended with EWMA latency and cost-per-unit, so a model must earn its rank on your runs
- Cold-start priors: vendor claims enter as weak pseudo-counts and are outvoted after ~10 runs; every score prints its evidence count and confidence
- Failure-reason routing rules as pure functions: context_overflow → bigger-context model, rate_limit → fallback chain, tool_error → tool-capable model, timeout → faster/cheaper model
- Budget-aware pick(taskType, {maxCostPerRun, maxLatencyMs}) returns the best model that fits plus the runner-up, never a single opaque answer
- explain(taskType) prints the full scored table with sample sizes so the ranking is never a black box
- One-click switch: a framework-free status-bar component plus `shortlist switch` CLI, with sticky override and auto-pilot modes
- Confidence gating: below the evidence threshold the router says 'provisional' and defers to your manual picker instead of guessing
- Replay simulator: re-score the whole history under new weighting profiles and report the counterfactual cost/latency saving before you adopt them
- MCP server exposing rank / pick / explain / log_run so Claude, Codex and Cursor route themselves through the same evidence
- Local dashboard on node:http with per-task leaderboards, cost and latency trends, and a failure-reason breakdown — no framework, no paid service
- Strict core/UI split: @shortlist/core has zero DOM and zero VS Code imports, so CLI, dashboard, status bar and extension are all thin wrappers

## Stack
TypeScript + Node 22 (ESM), zero runtime dependencies in the core: append-only JSONL store, vitest for tests, node:http for the dashboard, a vanilla web component for the status bar, @modelcontextprotocol/sdk for MCP, and an optional thin VS Code extension wrapper

## Becoming a plugin
Three packages: packages/core (pure TS ranking, store, rules, decision API — no DOM, no VS Code imports), packages/ui (status-bar web component + dashboard, talks to core only through rank/pick/explain/switch), packages/vscode (thin adapter: StatusBarItem bound to pick(), a webview hosting the same dashboard, and a command palette that shells to the CLI). The extension adds no logic, so the same core can be wrapped as a Neovim plugin, a TUI, or an MCP server without touching it.

## Steps
- [x] 1. Scaffold the monorepo: npm workspaces with packages/core, packages/ui, packages/vscode, strict tsconfig, vitest, tsx, and a smoke test asserting core imports no DOM — verify with `npm test`
- [x] 2. Define the run-event schema (taskType, provider, model, tokensIn/Out, costUsd, latencyMs, status, failureReason, ts) with a validator and 20 fixture events — verify with `npm test -- schema`
- [x] 3. Implement the append-only JSONL store: atomic append, tail-read, archive rotation, and a corrupt-line quarantine — verify with a round-trip and a truncated-last-line test
- [x] 4. Implement the ranking engine: Wilson lower bound on success rate, EWMA latency and cost-per-unit, shrinkage toward a global prior — verify against golden fixtures with hand-computed scores
- [x] 5. Add cold-start priors and confidence gating so vendor claims are weak pseudo-counts and rankings under the evidence threshold are marked provisional — verify with a threshold test
- [x] 6. Implement failure-reason routing rules as pure functions (context_overflow, rate_limit, tool_error, timeout, refusal) — verify each rule with its own test case
- [x] 7. Implement the decision API: rank(taskType), pick(taskType, budget), explain(taskType) returning scored rows with evidence counts — verify with an integration test over the fixture corpus
- [ ] 8. Implement the switch store: per-task override, sticky default, auto-pilot mode, and persistence to a small state file — verify by writing and reading back an override
- [ ] 9. Build the CLI (log | rank | explain | pick | switch | report) with subcommand parsing and a --json flag — verify with `npm run cli -- rank refactor --json`
- [ ] 10. Build the status-bar component as a framework-free web component that renders the ranked shortlist and switches on click using only the core API — verify with a DOM test
- [ ] 11. Add the node:http dashboard exposing /api/rankings, /api/trends and /api/failures plus a static page — verify with `curl -s localhost:PORT/api/rankings | jq`
- [ ] 12. Add the MCP server exposing rank, pick, explain and log_run — verify with an MCP smoke test that calls pick and asserts a model id comes back
- [ ] 13. Add the replay simulator that re-scores history under alternative weighting profiles and reports counterfactual savings — verify against a fixture corpus with a known expected delta
- [ ] 14. Package the VS Code extension wrapper over the unchanged core (status bar item, webview dashboard, palette commands) — verify `npm run package:vscode` emits a .vsix
- [ ] 15. Write the README (quick start, data format, ranking math, dashboard and MCP usage, how to wrap the core as a plugin), then run the full suite, delete scratch files and confirm no doc is truncated — verify with `npm test && npm run lint`
