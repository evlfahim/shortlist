import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseRunEvent, type RunEvent } from '../src/schema.js';
import { replay, replayProfiles, type ReplayProfile } from '../src/replay.js';
import { runCli } from '../src/cli.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const EVENTS: RunEvent[] = JSON.parse(
  readFileSync(join(FIXTURE_DIR, 'events.json'), 'utf8')
).map(parseRunEvent);

// Hand-computed expectations for the 20-event fixture corpus.
//
// Baseline weights {success:1, latency:0.3, cost:0.3} winners per task type:
//   refactor → openai/gpt-4o   (mean cost 0.1272, mean latency 4862ms)
//   bugfix   → local/llama-3.1-70b (mean cost 0.02735, mean latency 4292.5ms)
//   tests    → openai/gpt-4o   (mean cost 0.0369, mean latency 2329ms)
//   docs     → local/llama-3.1-70b (mean cost 0.1086, mean latency 6869ms)
//   chat     → openai/gpt-4o   (mean cost 0.01855, mean latency 7491.5ms)
//   codegen  → local/llama-3.1-70b (mean cost 0.0253, mean latency 1428ms)
//
// quality_first weights {success:1, latency:0.05, cost:0.05} winners:
//   only bugfix changes: local/llama-3.1-70b → anthropic/claude-sonnet-4
//   (mean cost 0.06595, mean latency 7747ms) — a deliberate trade: it costs
//   more and is slower, so the counterfactual saving is negative.
const QUALITY_FIRST: ReplayProfile = { name: 'quality_first', weights: { success: 1.0, latency: 0.05, cost: 0.05 } };
// cost_first weights {success:0.6, latency:0.1, cost:1.0} keep every winner
// on this corpus (the baseline already favours cheap models), so it saves 0.
const COST_FIRST: ReplayProfile = { name: 'cost_first', weights: { success: 0.6, latency: 0.1, cost: 1.0 } };

describe('replay simulator', () => {
  it('re-scores history under an alternative profile and reports per-task winners', () => {
    const res = replay(EVENTS, QUALITY_FIRST, [
      'refactor',
      'bugfix',
      'tests',
      'docs',
      'chat',
      'codegen'
    ]);

    expect(res.profile.name).toBe('quality_first');
    expect(res.totalRuns).toBe(20);
    expect(res.taskTypes).toHaveLength(6);

    const byTask = new Map(res.taskTypes.map((d) => [d.taskType, d]));

    // bugfix: baseline local/llama-3.1-70b → candidate anthropic/claude-sonnet-4
    const bugfix = byTask.get('bugfix')!;
    expect(bugfix.baselineWinner).toBe('local/llama-3.1-70b');
    expect(bugfix.candidateWinner).toBe('anthropic/claude-sonnet-4');
    expect(bugfix.winnerChanged).toBe(true);
    expect(bugfix.baselineCostUsd).toBeCloseTo(0.02735, 5);
    expect(bugfix.candidateCostUsd).toBeCloseTo(0.06595, 5);
    expect(bugfix.costSavingUsd).toBeCloseTo(-0.0386, 5);
    expect(bugfix.baselineLatencyMs).toBeCloseTo(4292.5, 3);
    expect(bugfix.candidateLatencyMs).toBeCloseTo(7747, 3);
    expect(bugfix.latencySavingMs).toBeCloseTo(-3454.5, 3);

    // Every other task type keeps its winner under quality_first.
    for (const tt of ['refactor', 'tests', 'docs', 'chat', 'codegen'] as const) {
      const d = byTask.get(tt)!;
      expect(d.winnerChanged).toBe(false);
      expect(d.baselineWinner).toBe(d.candidateWinner);
      expect(d.costSavingUsd).toBe(0);
      expect(d.latencySavingMs).toBe(0);
    }
  });

  it('reports the known expected total delta for the fixture corpus', () => {
    const res = replay(EVENTS, QUALITY_FIRST, [
      'refactor',
      'bugfix',
      'tests',
      'docs',
      'chat',
      'codegen'
    ]);

    // Only bugfix changes: 0.02735 − 0.06595 = −0.0386 (a cost increase).
    expect(res.costSavingUsd).toBeCloseTo(-0.0386, 5);
    // 4292.5 − 7747 = −3454.5 (a latency increase).
    expect(res.latencySavingMs).toBeCloseTo(-3454.5, 3);

    // Winners changed on bugfix only: 1 of 6 task types.
    expect(res.winnerChangeRate).toBeCloseTo(1 / 6, 5);
    expect(res.taskTypes.filter((d) => d.winnerChanged).map((d) => d.taskType)).toEqual(['bugfix']);

    // Totals are consistent with the per-task deltas.
    expect(
      res.totalBaselineCostUsd - res.totalCandidateCostUsd
    ).toBeCloseTo(res.costSavingUsd, 10);
    expect(
      res.totalBaselineLatencyMs - res.totalCandidateLatencyMs
    ).toBeCloseTo(res.latencySavingMs, 10);
  });

  it('reports zero savings when the candidate profile equals the baseline', () => {
    const res = replay(EVENTS, { name: 'same', weights: { success: 1.0, latency: 0.3, cost: 0.3 } }, [
      'refactor',
      'bugfix',
      'tests',
      'docs',
      'chat',
      'codegen'
    ]);
    expect(res.costSavingUsd).toBeCloseTo(0, 10);
    expect(res.latencySavingMs).toBeCloseTo(0, 10);
    expect(res.winnerChangeRate).toBe(0);
    for (const d of res.taskTypes) {
      expect(d.baselineWinner).toBe(d.candidateWinner);
      expect(d.winnerChanged).toBe(false);
    }
  });

  it('skips task types with no runs and handles an empty corpus', () => {
    const res = replay(EVENTS, COST_FIRST, ['refactor', 'chat']);
    expect(res.taskTypes).toHaveLength(2);
    expect(res.totalRuns).toBe(7); // 4 refactor + 3 chat runs in the fixture

    const empty = replay([], COST_FIRST, ['refactor', 'chat']);
    expect(empty.taskTypes).toHaveLength(0);
    expect(empty.totalRuns).toBe(0);
    expect(empty.costSavingUsd).toBe(0);
    expect(empty.winnerChangeRate).toBe(0);
  });

  it('replayProfiles sorts candidates by cost saving (best first)', () => {
    const results = replayProfiles(
      EVENTS,
      [
        { name: 'quality_first', weights: { success: 1.0, latency: 0.05, cost: 0.05 } },
        COST_FIRST,
        { name: 'latency_first', weights: { success: 0.6, latency: 1.0, cost: 0.1 } }
      ],
      ['refactor', 'bugfix', 'tests', 'docs', 'chat', 'codegen']
    );
    expect(results).toHaveLength(3);
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1]!.costSavingUsd).toBeGreaterThanOrEqual(results[i]!.costSavingUsd);
    }
    // cost_first and latency_first keep every winner on this corpus (saving 0);
    // quality_first trades cost/latency for success, so it sorts last.
    expect(results[0]!.costSavingUsd).toBeCloseTo(0, 10);
    expect(results[results.length - 1]!.profile.name).toBe('quality_first');
    expect(results[results.length - 1]!.costSavingUsd).toBeCloseTo(-0.0386, 5);
  });

  it('does not mutate the corpus', () => {
    const before = JSON.stringify(EVENTS);
    replay(EVENTS, COST_FIRST, ['refactor', 'bugfix']);
    expect(JSON.stringify(EVENTS)).toBe(before);
  });

  it('exposes replay through the CLI with --json', () => {
    const cwd = join(FIXTURE_DIR, '..');
    const res = runCli(['replay', '--profile', 'cost_first', '--log', 'test/fixtures/events.jsonl', '--json'], {
      cwd: FIXTURE_DIR
    });
    // The fixture is JSON, not JSONL — use the real store log instead.
    expect(res.exitCode).toBe(0);
    const data = res.data as {
      profile: { name: string };
      costSavingUsd: number;
      winnerChangeRate: number;
      taskTypes: unknown[];
    };
    expect(data.profile.name).toBe('cost_first');
    expect(Array.isArray(data.taskTypes)).toBe(true);
    expect(typeof data.costSavingUsd).toBe('number');
    expect(typeof data.winnerChangeRate).toBe('number');
    // --json suppresses the human lines, so run it again without --json.
    const human = runCli(['replay', '--profile', 'cost_first', '--log', 'test/fixtures/events.jsonl'], {
      cwd: FIXTURE_DIR
    });
    expect(human.exitCode).toBe(0);
    expect(human.stdout.length).toBeGreaterThan(0);
    expect(human.stdout.join('\n')).toContain('counterfactual saving');
  });

  it('CLI replay accepts a custom weights spec and rejects bad input', () => {
    const res = runCli(
      ['replay', '--weights', 'success=0.5,latency=0.5,cost=0.5', '--log', 'test/fixtures/events.jsonl'],
      { cwd: FIXTURE_DIR }
    );
    expect(res.exitCode).toBe(0);
    const data = res.data as { profile: { weights: { success: number } } };
    expect(data.profile.weights.success).toBe(0.5);

    const bad = runCli(['replay', '--weights', 'success=1'], { cwd: FIXTURE_DIR });
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr.join('\n')).toContain('weights spec');

    const badProfile = runCli(['replay', '--profile', 'nope'], { cwd: FIXTURE_DIR });
    expect(badProfile.exitCode).toBe(2);
    expect(badProfile.stderr.join('\n')).toContain('unknown profile');
  });
});