import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { TASK_TYPES, type RunEvent, type TaskType } from './schema.js';
import { JsonlStore } from './store.js';
import { createDecisionApi, type Budget } from './decision.js';
import { createSwitchStore } from './switch.js';
import { replay, type ReplayProfile } from './replay.js';

/**
 * Shortlist CLI: log | rank | explain | pick | switch | report.
 *
 * Pure logic lives in `runCli` (injectable cwd, returns a result object with
 * captured stdout/stderr); `main` is the thin process wrapper that prints and
 * sets the exit code.
 */

export const CLI_USAGE = `shortlist — local-first model router

Usage:
  shortlist log <taskType> <provider/model> [--tokens-in N] [--tokens-out N]
                       [--cost USD] [--latency-ms N] [--status ok|error]
                       [--failure-reason R] [--ts ISO] [--log FILE] [--json]
  shortlist rank <taskType> [--log FILE] [--json]
  shortlist explain <taskType> [--log FILE] [--json]
  shortlist pick <taskType> [--max-cost USD] [--max-latency-ms N] [--log FILE] [--json]
  shortlist switch <taskType> <provider/model> [--state FILE] [--json]
  shortlist switch --sticky <provider/model|none> [--state FILE] [--json]
  shortlist switch --autopilot on|off [--state FILE] [--json]
  shortlist switch --clear <taskType> [--state FILE] [--json]
  shortlist switch [--state FILE] [--json]          (show current state)
  shortlist report [--log FILE] [--state FILE] [--json]
  shortlist replay [--profile NAME] [--weights success=1,latency=0.3,cost=0.3]
                   [--log FILE] [--json]

Task types: ${TASK_TYPES.join(', ')}
Failure reasons: context_overflow, rate_limit, tool_error, timeout, refusal, other

Defaults: log file .shortlist/runs.jsonl, state file .shortlist/state.json
`;

export interface CliIo {
  cwd: string;
  stdout: string[];
  stderr: string[];
}

export interface CliResult {
  ok: boolean;
  /** Structured payload when --json was passed (or for machine-friendly commands). */
  data?: unknown;
  exitCode: number;
  /** Captured output lines. */
  stdout: string[];
  stderr: string[];
}

/** What the command functions return; `finish` attaches the captured IO. */
export type CliCommandResult = Omit<CliResult, 'stdout' | 'stderr'>;

export interface CliOptions {
  cwd?: string;
}

const DEFAULT_LOG = '.shortlist/runs.jsonl';
const DEFAULT_STATE = '.shortlist/state.json';

function isTaskType(v: string): v is TaskType {
  return (TASK_TYPES as readonly string[]).includes(v);
}

/** Parse `provider/model`; returns null when malformed. */
function parseModelRef(v: string): { provider: string; model: string } | null {
  const idx = v.indexOf('/');
  if (idx <= 0 || idx === v.length - 1) return null;
  const provider = v.slice(0, idx).trim();
  const model = v.slice(idx + 1).trim();
  if (provider.length === 0 || model.length === 0) return null;
  return { provider, model };
}

interface FlagSpec {
  /** Flag name without leading dashes. */
  name: string;
  /** Whether the flag consumes a value. */
  takesValue: boolean;
}

/**
 * Minimal subcommand parser: `--flag value`, `--flag=value`, boolean flags.
 * Positional args are everything that is not a flag or a flag value.
 */
function parseArgs(
  tokens: string[],
  specs: FlagSpec[]
): { flags: Map<string, string | true>; positional: string[] } {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  const byName = new Map(specs.map((s) => [s.name, s]));
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      if (eq !== -1) {
        flags.set(t.slice(2, eq), t.slice(eq + 1));
        continue;
      }
      const name = t.slice(2);
      const spec = byName.get(name);
      if (spec?.takesValue) {
        const val = tokens[++i];
        if (val === undefined) throw new Error(`--${name} requires a value`);
        flags.set(name, val);
      } else {
        flags.set(name, true);
      }
    } else {
      positional.push(t);
    }
  }
  return { flags, positional };
}

function flagString(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

function flagNumber(flags: Map<string, string | true>, name: string): number | undefined {
  const raw = flagString(flags, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number, got "${raw}"`);
  return n;
}

function fmtMoney(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

function fmtRow(
  rank: number,
  r: {
    provider: string;
    model: string;
    score: number;
    evidence: number;
    confidence: string;
    ewmaLatencyMs: number;
    costPer1kTokens: number;
  }
): string {
  return [
    `${String(rank).padStart(2)}.`,
    `${r.provider}/${r.model}`.padEnd(28),
    `score ${r.score.toFixed(4).padStart(8)}`,
    `evidence ${String(r.evidence).padStart(3)}`,
    r.confidence.padEnd(11),
    `ewma ${Math.round(r.ewmaLatencyMs)}ms`.padEnd(12),
    `${r.costPer1kTokens.toFixed(4)}/1k tok`
  ].join('  ');
}

function loadEvents(io: CliIo, logPath: string): RunEvent[] {
  const store = new JsonlStore(join(io.cwd, logPath));
  const { events } = store.readAll();
  return events;
}

function requireTaskType(v: string | undefined, cmd: string): TaskType {
  if (v === undefined) throw new Error(`${cmd} requires a task type (${TASK_TYPES.join(', ')})`);
  if (!isTaskType(v)) {
    throw new Error(`unknown task type "${v}" (expected one of ${TASK_TYPES.join(', ')})`);
  }
  return v;
}

// ---------------------------------------------------------------- commands

/** Parse `success=1,latency=0.3,cost=0.3` into RankWeights. */
function parseWeightsSpec(spec: string): { success: number; latency: number; cost: number } {
  const out = { success: NaN, latency: NaN, cost: NaN };
  for (const part of spec.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) throw new Error(`weights spec part "${part}" must be "key=value"`);
    const key = part.slice(0, eq).trim();
    const val = Number(part.slice(eq + 1).trim());
    if (!Number.isFinite(val)) throw new Error(`weights value for "${key}" is not a number`);
    if (key === 'success') out.success = val;
    else if (key === 'latency') out.latency = val;
    else if (key === 'cost') out.cost = val;
    else throw new Error(`unknown weight key "${key}" (expected success, latency, cost)`);
  }
  if (!Number.isFinite(out.success) || !Number.isFinite(out.latency) || !Number.isFinite(out.cost)) {
    throw new Error(`weights spec must set success, latency and cost, got "${spec}"`);
  }
  return out;
}

const REPLAY_PROFILES: Record<string, { success: number; latency: number; cost: number }> = {
  balanced: { success: 1.0, latency: 0.3, cost: 0.3 },
  cost_first: { success: 0.6, latency: 0.1, cost: 1.0 },
  latency_first: { success: 0.6, latency: 1.0, cost: 0.1 },
  quality_first: { success: 1.0, latency: 0.05, cost: 0.05 }
};

function cmdReplay(io: CliIo, flags: Map<string, string | true>): CliCommandResult {
  const logPath = flagString(flags, 'log') ?? DEFAULT_LOG;
  const events = loadEvents(io, logPath);

  const profileName = flagString(flags, 'profile') ?? 'cost_first';
  const weights =
    flagString(flags, 'weights') !== undefined
      ? parseWeightsSpec(flagString(flags, 'weights')!)
      : REPLAY_PROFILES[profileName];
  if (weights === undefined) {
    throw new Error(
      `unknown profile "${profileName}" (expected ${Object.keys(REPLAY_PROFILES).join(', ')})`
    );
  }

  const profile: ReplayProfile = { name: profileName, weights };
  const result = replay(events, profile, TASK_TYPES);

  const data = {
    profile: result.profile,
    baselineWeights: result.baselineWeights,
    totalRuns: result.totalRuns,
    costSavingUsd: result.costSavingUsd,
    latencySavingMs: result.latencySavingMs,
    winnerChangeRate: result.winnerChangeRate,
    taskTypes: result.taskTypes
  };

  io.stdout.push(
    `replay "${profile.name}" (success=${weights.success}, latency=${weights.latency}, ` +
      `cost=${weights.cost}) vs baseline over ${result.totalRuns} run(s):`
  );
  for (const d of result.taskTypes) {
    io.stdout.push(
      `  ${d.taskType.padEnd(10)} ${String(d.runs).padStart(3)} run(s)  ` +
        `${d.baselineWinner} → ${d.candidateWinner}${d.winnerChanged ? '' : ' (unchanged)'}  ` +
        `saves ${fmtMoney(d.costSavingUsd)}/run, ${Math.round(d.latencySavingMs)}ms`
    );
  }
  io.stdout.push(
    `  counterfactual saving: ${fmtMoney(result.costSavingUsd)} total, ` +
      `${Math.round(result.latencySavingMs)}ms total, ` +
      `winners changed on ${(result.winnerChangeRate * 100).toFixed(0)}% of task types`
  );
  return { ok: true, exitCode: 0, data };
}

function cmdLog(io: CliIo, flags: Map<string, string | true>): CliCommandResult {
  const taskType = requireTaskType(flagString(flags, 'taskType'), 'log');
  const ref = flagString(flags, 'model');
  if (ref === undefined) throw new Error('log requires a model reference "provider/model"');
  const parsed = parseModelRef(ref);
  if (parsed === null) throw new Error(`model must be "provider/model", got "${ref}"`);

  const status = flagString(flags, 'status') ?? 'ok';
  if (status !== 'ok' && status !== 'error') {
    throw new Error(`--status must be ok or error, got "${status}"`);
  }
  const failureReason = flagString(flags, 'failure-reason') ?? null;

  const event = {
    taskType,
    provider: parsed.provider,
    model: parsed.model,
    tokensIn: flagNumber(flags, 'tokens-in') ?? 0,
    tokensOut: flagNumber(flags, 'tokens-out') ?? 0,
    costUsd: flagNumber(flags, 'cost') ?? 0,
    latencyMs: flagNumber(flags, 'latency-ms') ?? 0,
    status,
    failureReason,
    ts: flagString(flags, 'ts') ?? new Date().toISOString()
  };

  const logPath = flagString(flags, 'log') ?? DEFAULT_LOG;
  const store = new JsonlStore(join(io.cwd, logPath));
  const saved = store.append(event);
  io.stdout.push(`logged ${saved.provider}/${saved.model} for "${saved.taskType}" → ${logPath}`);
  return { ok: true, exitCode: 0, data: saved };
}

function cmdRank(io: CliIo, flags: Map<string, string | true>): CliCommandResult {
  const taskType = requireTaskType(flagString(flags, 'taskType'), 'rank');
  const logPath = flagString(flags, 'log') ?? DEFAULT_LOG;
  const events = loadEvents(io, logPath);
  const api = createDecisionApi(events);
  const rows = api.rank(taskType);
  const data = { taskType, rows };
  if (rows.length === 0) {
    io.stdout.push(`no runs recorded for task type "${taskType}"`);
    return { ok: true, exitCode: 0, data };
  }
  io.stdout.push(
    `rank "${taskType}" (${rows.length} model${rows.length === 1 ? '' : 's'}, ${events.length} total runs):`
  );
  rows.forEach((r, i) => io.stdout.push(fmtRow(i + 1, r)));
  return { ok: true, exitCode: 0, data };
}

function cmdExplain(io: CliIo, flags: Map<string, string | true>): CliCommandResult {
  const taskType = requireTaskType(flagString(flags, 'taskType'), 'explain');
  const logPath = flagString(flags, 'log') ?? DEFAULT_LOG;
  const events = loadEvents(io, logPath);
  const api = createDecisionApi(events);
  const ex = api.explain(taskType);
  io.stdout.push(
    `explain "${taskType}": ${ex.runsForTask} run(s) for this task of ${ex.totalRuns} total; ` +
      `evidence threshold ${ex.evidenceThreshold}; weights success=${ex.weights.success} ` +
      `latency=${ex.weights.latency} cost=${ex.weights.cost}`
  );
  if (ex.rows.length === 0) {
    io.stdout.push('no models have runs for this task type yet');
    return { ok: true, exitCode: 0, data: ex };
  }
  ex.rows.forEach((r, i) => io.stdout.push(fmtRow(i + 1, r)));
  return { ok: true, exitCode: 0, data: ex };
}

function cmdPick(io: CliIo, flags: Map<string, string | true>): CliCommandResult {
  const taskType = requireTaskType(flagString(flags, 'taskType'), 'pick');
  const logPath = flagString(flags, 'log') ?? DEFAULT_LOG;
  const budget: Budget = {};
  const maxCost = flagNumber(flags, 'max-cost');
  const maxLatency = flagNumber(flags, 'max-latency-ms');
  if (maxCost !== undefined) budget.maxCostPerRun = maxCost;
  if (maxLatency !== undefined) budget.maxLatencyMs = maxLatency;
  const events = loadEvents(io, logPath);
  const api = createDecisionApi(events);
  const res = api.pick(taskType, budget);
  if (res.pick === null) {
    io.stdout.push(`pick "${taskType}": ${res.reason}`);
    return { ok: true, exitCode: 0, data: res };
  }
  io.stdout.push(`pick "${taskType}": ${res.pick.provider}/${res.pick.model}`);
  io.stdout.push(`  ${res.reason}`);
  if (res.runnerUp) {
    io.stdout.push(`  runner-up: ${res.runnerUp.provider}/${res.runnerUp.model}`);
  }
  return { ok: true, exitCode: 0, data: res };
}

function cmdSwitch(io: CliIo, flags: Map<string, string | true>): CliCommandResult {
  const statePath = flagString(flags, 'state') ?? DEFAULT_STATE;
  const store = createSwitchStore(join(io.cwd, statePath));

  const sticky = flagString(flags, 'sticky');
  const autopilot = flagString(flags, 'autopilot');
  const clear = flagString(flags, 'clear');
  const taskType = flagString(flags, 'taskType');
  const model = flagString(flags, 'model');

  if (sticky !== undefined) {
    if (sticky !== 'none') {
      const p = parseModelRef(sticky);
      if (p === null) throw new Error(`--sticky must be "provider/model" or "none", got "${sticky}"`);
    }
    store.setStickyDefault(sticky === 'none' ? null : sticky);
    io.stdout.push(`sticky default set to ${sticky}`);
    return { ok: true, exitCode: 0, data: store.snapshot() };
  }

  if (autopilot !== undefined) {
    if (autopilot !== 'on' && autopilot !== 'off') {
      throw new Error(`--autopilot must be on or off, got "${autopilot}"`);
    }
    store.setAutoPilot(autopilot === 'on');
    io.stdout.push(`auto-pilot ${autopilot}`);
    return { ok: true, exitCode: 0, data: store.snapshot() };
  }

  if (clear !== undefined) {
    const tt = requireTaskType(clear, 'switch --clear');
    store.clearOverride(tt);
    io.stdout.push(`override cleared for "${tt}"`);
    return { ok: true, exitCode: 0, data: store.snapshot() };
  }

  if (taskType !== undefined && model !== undefined) {
    const tt = requireTaskType(taskType, 'switch');
    const p = parseModelRef(model);
    if (p === null) throw new Error(`model must be "provider/model", got "${model}"`);
    store.setOverride(tt, model);
    io.stdout.push(`switched "${tt}" → ${model} (override)`);
    return { ok: true, exitCode: 0, data: store.snapshot() };
  }

  // Show current state.
  const snapshot = store.snapshot();
  io.stdout.push(`switch state (${statePath}):`);
  io.stdout.push(`  auto-pilot: ${snapshot.autoPilot ? 'on' : 'off'}`);
  io.stdout.push(`  sticky default: ${snapshot.stickyDefault ?? '(none)'}`);
  const entries = Object.entries(snapshot.overrides);
  if (entries.length === 0) io.stdout.push('  overrides: (none)');
  else for (const [k, v] of entries) io.stdout.push(`  override ${k}: ${v}`);
  return { ok: true, exitCode: 0, data: snapshot };
}

function cmdReport(io: CliIo, flags: Map<string, string | true>): CliCommandResult {
  const logPath = flagString(flags, 'log') ?? DEFAULT_LOG;
  const statePath = flagString(flags, 'state') ?? DEFAULT_STATE;
  const events = loadEvents(io, logPath);
  const api = createDecisionApi(events);

  const perTask: Record<string, { runs: number; top: string | null }> = {};
  for (const tt of TASK_TYPES) {
    const rows = api.rank(tt);
    perTask[tt] = {
      runs: events.filter((e) => e.taskType === tt).length,
      top: rows.length > 0 ? `${rows[0]!.provider}/${rows[0]!.model}` : null
    };
  }

  const failures = new Map<string, number>();
  let totalCost = 0;
  let okCount = 0;
  for (const e of events) {
    totalCost += e.costUsd;
    if (e.status === 'ok') okCount++;
    if (e.failureReason !== null) {
      failures.set(e.failureReason, (failures.get(e.failureReason) ?? 0) + 1);
    }
  }
  const failureBreakdown: Record<string, number> = {};
  for (const [k, v] of [...failures.entries()].sort((a, b) => b[1] - a[1])) {
    failureBreakdown[k] = v;
  }

  const switchState = existsSync(join(io.cwd, statePath))
    ? createSwitchStore(join(io.cwd, statePath)).snapshot()
    : null;

  const data = {
    logPath,
    totalRuns: events.length,
    successRate: events.length > 0 ? okCount / events.length : null,
    totalCostUsd: Number(totalCost.toFixed(4)),
    perTask,
    failureBreakdown,
    switchState
  };

  io.stdout.push(`report over ${events.length} run(s) in ${logPath}:`);
  io.stdout.push(
    `  success rate: ${data.successRate === null ? 'n/a' : `${(data.successRate * 100).toFixed(1)}%`}`
  );
  io.stdout.push(`  total cost: ${fmtMoney(totalCost)}`);
  io.stdout.push('  per-task leaders:');
  for (const tt of TASK_TYPES) {
    const t = perTask[tt]!;
    io.stdout.push(`    ${tt.padEnd(10)} ${String(t.runs).padStart(3)} run(s)  top: ${t.top ?? '(no runs)'}`);
  }
  io.stdout.push('  failure reasons:');
  const fe = Object.entries(failureBreakdown);
  if (fe.length === 0) io.stdout.push('    (none)');
  else for (const [k, v] of fe) io.stdout.push(`    ${k.padEnd(18)} ${v}`);
  if (switchState !== null) {
    io.stdout.push(
      `  switch state: auto-pilot ${switchState.autoPilot ? 'on' : 'off'}, ` +
        `sticky ${switchState.stickyDefault ?? '(none)'}, ${Object.keys(switchState.overrides).length} override(s)`
    );
  }
  return { ok: true, exitCode: 0, data };
}

// ---------------------------------------------------------------- dispatch

const COMMON_SPECS: FlagSpec[] = [
  { name: 'log', takesValue: true },
  { name: 'state', takesValue: true },
  { name: 'json', takesValue: false }
];

/**
 * Run the CLI against an injectable cwd. Never throws for expected errors:
 * they come back as `{ ok: false, exitCode: 2 }` with a message on stderr.
 */
export function runCli(argv: string[], opts: CliOptions = {}): CliResult {
  const io: CliIo = { cwd: opts.cwd ?? process.cwd(), stdout: [], stderr: [] };
  const [command, ...rest] = argv;

  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    io.stdout.push(CLI_USAGE);
    return { ok: true, exitCode: 0, data: { usage: CLI_USAGE }, stdout: io.stdout, stderr: io.stderr };
  }

  try {
    switch (command) {
      case 'log': {
        const { flags, positional } = parseArgs(rest, [
          ...COMMON_SPECS,
          { name: 'taskType', takesValue: true },
          { name: 'model', takesValue: true },
          { name: 'tokens-in', takesValue: true },
          { name: 'tokens-out', takesValue: true },
          { name: 'cost', takesValue: true },
          { name: 'latency-ms', takesValue: true },
          { name: 'status', takesValue: true },
          { name: 'failure-reason', takesValue: true },
          { name: 'ts', takesValue: true }
        ]);
        if (flags.get('taskType') === undefined && positional[0] !== undefined) {
          flags.set('taskType', positional[0]);
        }
        if (flags.get('model') === undefined && positional[1] !== undefined) {
          flags.set('model', positional[1]);
        }
        return finish(cmdLog(io, flags), flags, io);
      }
      case 'rank': {
        const { flags, positional } = parseArgs(rest, [
          ...COMMON_SPECS,
          { name: 'taskType', takesValue: true }
        ]);
        if (flags.get('taskType') === undefined && positional[0] !== undefined) {
          flags.set('taskType', positional[0]);
        }
        return finish(cmdRank(io, flags), flags, io);
      }
      case 'explain': {
        const { flags, positional } = parseArgs(rest, [
          ...COMMON_SPECS,
          { name: 'taskType', takesValue: true }
        ]);
        if (flags.get('taskType') === undefined && positional[0] !== undefined) {
          flags.set('taskType', positional[0]);
        }
        return finish(cmdExplain(io, flags), flags, io);
      }
      case 'pick': {
        const { flags, positional } = parseArgs(rest, [
          ...COMMON_SPECS,
          { name: 'taskType', takesValue: true },
          { name: 'max-cost', takesValue: true },
          { name: 'max-latency-ms', takesValue: true }
        ]);
        if (flags.get('taskType') === undefined && positional[0] !== undefined) {
          flags.set('taskType', positional[0]);
        }
        return finish(cmdPick(io, flags), flags, io);
      }
      case 'switch': {
        const { flags, positional } = parseArgs(rest, [
          ...COMMON_SPECS,
          { name: 'taskType', takesValue: true },
          { name: 'model', takesValue: true },
          { name: 'sticky', takesValue: true },
          { name: 'autopilot', takesValue: true },
          { name: 'clear', takesValue: true }
        ]);
        if (flags.get('taskType') === undefined && positional[0] !== undefined) {
          flags.set('taskType', positional[0]);
        }
        if (flags.get('model') === undefined && positional[1] !== undefined) {
          flags.set('model', positional[1]);
        }
        return finish(cmdSwitch(io, flags), flags, io);
      }
      case 'report': {
        const { flags } = parseArgs(rest, COMMON_SPECS);
        return finish(cmdReport(io, flags), flags, io);
      }
      case 'replay': {
        const { flags } = parseArgs(rest, [
          ...COMMON_SPECS,
          { name: 'profile', takesValue: true },
          { name: 'weights', takesValue: true }
        ]);
        return finish(cmdReplay(io, flags), flags, io);
      }
      default: {
        const message = `unknown command "${command}"\n\n${CLI_USAGE}`;
        io.stderr.push(`error: ${message}`);
        return { ok: false, exitCode: 2, data: { error: message }, stdout: io.stdout, stderr: io.stderr };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr.push(`error: ${message}`);
    return { ok: false, exitCode: 2, data: { error: message }, stdout: io.stdout, stderr: io.stderr };
  }
}

/**
 * Apply the --json flag: when present, the structured payload is the only
 * output (human lines are dropped) so `--json` output pipes cleanly into jq.
 */
function finish(res: CliCommandResult, flags: Map<string, string | true>, io: CliIo): CliResult {
  const json = flags.has('json');
  return {
    ok: res.ok,
    exitCode: res.exitCode,
    // The structured payload is always available on `data`; --json only
    // suppresses the human-readable lines so output pipes cleanly into jq.
    data: res.data,
    stdout: json ? [] : io.stdout,
    stderr: io.stderr
  };
}

/** Thin process wrapper: prints captured output and returns the exit code. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const res = runCli(argv);
  for (const line of res.stdout) console.log(line);
  for (const line of res.stderr) console.error(line);
  // With --json the structured payload is printed to stdout so the output
  // pipes cleanly into jq; otherwise `data` is only for in-process callers.
  if (argv.includes('--json') && res.data !== undefined) {
    console.log(JSON.stringify(res.data, null, 2));
  }
  return res.exitCode;
}