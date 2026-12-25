import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, CLI_USAGE } from '../src/cli.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shortlist-cli-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Seed the default log with a few fixture events via the CLI itself. */
function seed(): void {
  const runs = [
    ['refactor', 'openai/gpt-4o', '--cost', '0.0993', '--latency-ms', '1191'],
    ['refactor', 'google/gemini-2.0-flash', '--cost', '0.1447', '--latency-ms', '6899'],
    ['refactor', 'openai/gpt-4o', '--cost', '0.1551', '--latency-ms', '8533'],
    ['refactor', 'google/gemini-2.0-flash', '--cost', '0.2451', '--latency-ms', '2334'],
    ['bugfix', 'anthropic/claude-sonnet-4', '--cost', '0.0244', '--latency-ms', '9948']
  ];
  for (const [task, model, ...flags] of runs) {
    const res = runCli(['log', task!, model!, ...flags], { cwd: dir });
    expect(res.ok).toBe(true);
  }
}

describe('cli: help and errors', () => {
  it('prints usage with no args and with help', () => {
    for (const argv of [[], ['help'], ['--help']]) {
      const res = runCli(argv, { cwd: dir });
      expect(res.ok).toBe(true);
      expect(res.stdout.join('\n')).toContain('shortlist — local-first model router');
      expect(res.stdout.join('\n')).toContain(CLI_USAGE.split('\n')[1]!);
    }
  });

  it('rejects unknown commands with exit code 2', () => {
    const res = runCli(['frobnicate'], { cwd: dir });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toContain('unknown command "frobnicate"');
  });

  it('rejects unknown task types', () => {
    const res = runCli(['rank', 'nonsense'], { cwd: dir });
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toContain('unknown task type "nonsense"');
  });

  it('rejects malformed model references', () => {
    const res = runCli(['log', 'refactor', 'no-slash-here'], { cwd: dir });
    expect(res.exitCode).toBe(2);
    expect(res.stderr.join('\n')).toContain('provider/model');
  });
});

describe('cli: log', () => {
  it('appends a validated event to the JSONL log', () => {
    const res = runCli(
      ['log', 'refactor', 'openai/gpt-4o', '--tokens-in', '100', '--tokens-out', '50', '--cost', '0.01', '--latency-ms', '500'],
      { cwd: dir }
    );
    expect(res.ok).toBe(true);
    const logPath = join(dir, '.shortlist/runs.jsonl');
    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, 'utf8').trim().split('\n');
    expect(lines.length).toBe(1);
    const event = JSON.parse(lines[0]!);
    expect(event).toMatchObject({
      taskType: 'refactor',
      provider: 'openai',
      model: 'gpt-4o',
      tokensIn: 100,
      tokensOut: 50,
      costUsd: 0.01,
      latencyMs: 500,
      status: 'ok',
      failureReason: null
    });
    expect(typeof event.ts).toBe('string');
  });

  it('logs error events with a failure reason', () => {
    const res = runCli(
      ['log', 'chat', 'openai/gpt-4o', '--status', 'error', '--failure-reason', 'timeout', '--log', 'custom.jsonl'],
      { cwd: dir }
    );
    expect(res.ok).toBe(true);
    const event = JSON.parse(readFileSync(join(dir, 'custom.jsonl'), 'utf8').trim());
    expect(event.status).toBe('error');
    expect(event.failureReason).toBe('timeout');
  });

  it('supports --flag=value syntax', () => {
    const res = runCli(['log', 'docs', 'local/llama-3.1-70b', '--cost=0.02', '--latency-ms=123'], { cwd: dir });
    expect(res.ok).toBe(true);
    const event = JSON.parse(readFileSync(join(dir, '.shortlist/runs.jsonl'), 'utf8').trim());
    expect(event.costUsd).toBe(0.02);
    expect(event.latencyMs).toBe(123);
  });
});

describe('cli: rank', () => {
  it('ranks models for a task type (the step verification command shape)', () => {
    seed();
    const res = runCli(['rank', 'refactor'], { cwd: dir });
    expect(res.ok).toBe(true);
    const out = res.stdout.join('\n');
    expect(out).toContain('rank "refactor"');
    expect(out).toContain('openai/gpt-4o');
    expect(out).toContain('google/gemini-2.0-flash');
    expect(out).toContain('evidence');
    // Two models, two ranked lines.
    const rankedLines = res.stdout.filter((l) => /^\s*\d+\./.test(l));
    expect(rankedLines.length).toBe(2);
  });

  it('rank --json returns structured rows', () => {
    seed();
    const res = runCli(['rank', 'refactor', '--json'], { cwd: dir });
    expect(res.ok).toBe(true);
    expect(res.stdout).toEqual([]); // json suppresses human output
    const data = res.data as { taskType: string; rows: Array<{ provider: string; model: string; evidence: number }> };
    expect(data.taskType).toBe('refactor');
    expect(data.rows.length).toBe(2);
    expect(data.rows[0]!.provider).toBe('openai');
    expect(data.rows[0]!.evidence).toBe(2);
  });

  it('rank on an empty corpus reports no runs', () => {
    const res = runCli(['rank', 'refactor'], { cwd: dir });
    expect(res.ok).toBe(true);
    expect(res.stdout.join('\n')).toContain('no runs recorded');
  });
});

describe('cli: explain', () => {
  it('prints the scored table with sample sizes', () => {
    seed();
    const res = runCli(['explain', 'refactor'], { cwd: dir });
    expect(res.ok).toBe(true);
    const out = res.stdout.join('\n');
    expect(out).toContain('explain "refactor"');
    expect(out).toContain('evidence threshold');
    expect(out).toContain('weights success=');
    expect(out).toContain('evidence   2');
  });

  it('explain --json includes weights and threshold', () => {
    seed();
    const res = runCli(['explain', 'refactor', '--json'], { cwd: dir });
    const data = res.data as {
      taskType: string;
      runsForTask: number;
      evidenceThreshold: number;
      weights: { success: number; latency: number; cost: number };
      rows: unknown[];
    };
    expect(data.taskType).toBe('refactor');
    expect(data.runsForTask).toBe(4);
    expect(data.evidenceThreshold).toBe(10);
    expect(data.weights.success).toBe(1.0);
    expect(data.rows.length).toBe(2);
  });
});

describe('cli: pick', () => {
  it('picks the best model and names a runner-up', () => {
    seed();
    const res = runCli(['pick', 'refactor'], { cwd: dir });
    expect(res.ok).toBe(true);
    const data = res.data as {
      pick: { provider: string; model: string } | null;
      runnerUp: { provider: string; model: string } | null;
      reason: string;
    };
    expect(data.pick).not.toBeNull();
    expect(data.runnerUp).not.toBeNull();
    expect(res.stdout.join('\n')).toContain('runner-up');
  });

  it('honors --max-cost and --max-latency-ms budgets', () => {
    seed();
    // gpt-4o avg cost = (0.0993+0.1551)/2 = 0.1272; gemini avg = (0.1447+0.2451)/2 = 0.1949
    const res = runCli(['pick', 'refactor', '--max-cost', '0.15', '--json'], { cwd: dir });
    const data = res.data as { pick: { provider: string } | null };
    expect(data.pick?.provider).toBe('openai');
    // A budget below everything: nothing fits.
    const tight = runCli(['pick', 'refactor', '--max-cost', '0.01', '--json'], { cwd: dir });
    const tightData = tight.data as { pick: null; reason: string };
    expect(tightData.pick).toBeNull();
    expect(tightData.reason).toContain('no model fits the budget');
  });

  it('pick --json returns pick, runnerUp and reason', () => {
    seed();
    const res = runCli(['pick', 'refactor', '--json'], { cwd: dir });
    const data = res.data as { pick: unknown; runnerUp: unknown; reason: string };
    expect(data.pick).toBeTruthy();
    expect(data.runnerUp).toBeTruthy();
    expect(data.reason).toContain('leads "refactor"');
  });
});

describe('cli: switch', () => {
  it('writes an override and reads it back (write/read-back)', () => {
    const set = runCli(['switch', 'refactor', 'anthropic/claude-sonnet-4'], { cwd: dir });
    expect(set.ok).toBe(true);
    expect(set.stdout.join('\n')).toContain('switched "refactor"');
    const stateFile = join(dir, '.shortlist/state.json');
    expect(existsSync(stateFile)).toBe(true);
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(raw.overrides.refactor).toBe('anthropic/claude-sonnet-4');

    const show = runCli(['switch', '--json'], { cwd: dir });
    const state = show.data as { overrides: Record<string, string> };
    expect(state.overrides.refactor).toBe('anthropic/claude-sonnet-4');
  });

  it('sets sticky default and toggles auto-pilot', () => {
    expect(runCli(['switch', '--sticky', 'local/llama-3.1-70b'], { cwd: dir }).ok).toBe(true);
    expect(runCli(['switch', '--autopilot', 'off'], { cwd: dir }).ok).toBe(true);
    const show = runCli(['switch', '--json'], { cwd: dir });
    const state = show.data as { autoPilot: boolean; stickyDefault: string | null };
    expect(state.stickyDefault).toBe('local/llama-3.1-70b');
    expect(state.autoPilot).toBe(false);
  });

  it('clears an override', () => {
    runCli(['switch', 'docs', 'local/llama-3.1-70b'], { cwd: dir });
    const res = runCli(['switch', '--clear', 'docs', '--json'], { cwd: dir });
    const state = res.data as { overrides: Record<string, string> };
    expect(state.overrides.docs).toBeUndefined();
  });

  it('shows state when called with no mutation', () => {
    const res = runCli(['switch'], { cwd: dir });
    expect(res.ok).toBe(true);
    const out = res.stdout.join('\n');
    expect(out).toContain('switch state');
    expect(out).toContain('auto-pilot: on');
    expect(out).toContain('overrides: (none)');
  });
});

describe('cli: report', () => {
  it('summarizes runs, leaders and failure reasons', () => {
    seed();
    runCli(['log', 'chat', 'openai/gpt-4o', '--status', 'error', '--failure-reason', 'refusal'], { cwd: dir });
    const res = runCli(['report'], { cwd: dir });
    expect(res.ok).toBe(true);
    const out = res.stdout.join('\n');
    expect(out).toContain('report over 6 run(s)');
    expect(out).toContain('success rate:');
    expect(out).toContain('per-task leaders:');
    expect(out).toContain('refusal');
  });

  it('report --json returns structured totals', () => {
    seed();
    const res = runCli(['report', '--json'], { cwd: dir });
    const data = res.data as {
      totalRuns: number;
      successRate: number | null;
      totalCostUsd: number;
      perTask: Record<string, { runs: number; top: string | null }>;
      failureBreakdown: Record<string, number>;
    };
    expect(data.totalRuns).toBe(5);
    expect(data.successRate).toBe(1);
    expect(data.perTask.refactor!.runs).toBe(4);
    expect(data.perTask.refactor!.top).toContain('/');
    expect(data.failureBreakdown).toEqual({});
  });
});