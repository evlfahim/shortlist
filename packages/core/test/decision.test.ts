import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  createDecisionApi,
  parseRunEvent,
  type RunEvent,
  type TaskType
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'events.json'), 'utf8'));
const events: RunEvent[] = raw.map(parseRunEvent);

const api = createDecisionApi(events);

describe('DecisionApi over the fixture corpus', () => {
  it('rank(taskType) returns scored rows with evidence counts, sorted by score', () => {
    const rows = api.rank('refactor');
    expect(rows.length).toBe(2); // gpt-4o and gemini-2.0-flash both ran refactor
    // Sorted descending by score
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1]!.score).toBeGreaterThanOrEqual(rows[i]!.score);
    }
    for (const r of rows) {
      expect(r.taskType).toBe('refactor');
      expect(typeof r.score).toBe('number');
      expect(r.evidence).toBeGreaterThan(0);
      expect(['provisional', 'confirmed']).toContain(r.confidence);
      expect(r.provisional).toBe(r.evidence < 10);
    }
    // Evidence counts match the corpus: gpt-4o has 2 refactor runs, gemini 2
    const gpt = rows.find((r) => r.model === 'gpt-4o')!;
    const gem = rows.find((r) => r.model === 'gemini-2.0-flash')!;
    expect(gpt.evidence).toBe(2);
    expect(gem.evidence).toBe(2);
    // All below the default threshold of 10 → provisional
    expect(rows.every((r) => r.confidence === 'provisional')).toBe(true);
  });

  it('rank() does not mutate the corpus', () => {
    const before = JSON.stringify(events);
    api.rank('refactor');
    api.pick('bugfix', { maxCostPerRun: 0.05 });
    api.explain('docs');
    expect(JSON.stringify(events)).toBe(before);
  });

  it('rank() scopes rows to the requested task type', () => {
    expect(api.rank('chat').length).toBe(2); // gpt-4o, gemini-2.0-flash in chat
    const codegen = api.rank('codegen');
    expect(codegen.length).toBe(2); // claude-sonnet-4, llama-3.1-70b
    for (const r of codegen) expect(r.taskType).toBe('codegen');
  });

  it('pick() returns the best fitting model plus a runner-up', () => {
    const res = api.pick('refactor');
    expect(res.pick).not.toBeNull();
    expect(res.runnerUp).not.toBeNull();
    expect(res.pick!.score).toBeGreaterThanOrEqual(res.runnerUp!.score);
    expect(res.reason).toContain(res.pick!.model);
    expect(res.reason).toContain('run(s)');
    expect(res.provisional).toBe(true); // fixture corpus is small
  });

  it('pick() respects maxLatencyMs and drops slow models', () => {
    // refactor: gpt-4o ewma ~ (1191 then 8533) and gemini ~ (6899 then 2334)
    const res = api.pick('refactor', { maxLatencyMs: 3000 });
    if (res.pick) {
      expect(res.pick.ewmaLatencyMs).toBeLessThanOrEqual(3000);
    }
    // A very tight budget excludes everything
    const tight = api.pick('refactor', { maxLatencyMs: 100 });
    expect(tight.pick).toBeNull();
    expect(tight.runnerUp).toBeNull();
    expect(tight.reason).toContain('no model fits the budget');
  });

  it('pick() respects maxCostPerRun using average cost per run', () => {
    // bugfix: claude-sonnet-4 avg cost = (0.0244 + 0.1075)/2 = 0.06595
    //          llama-3.1-70b avg cost = (0.0126 + 0.0421)/2 = 0.02735
    const res = api.pick('bugfix', { maxCostPerRun: 0.05 });
    expect(res.pick).not.toBeNull();
    expect(res.pick!.model).toBe('llama-3.1-70b');
    // A budget below every model's average cost yields no pick
    const cheap = api.pick('bugfix', { maxCostPerRun: 0.01 });
    expect(cheap.pick).toBeNull();
    expect(cheap.reason).toContain('no model fits the budget');
  });

  it('pick() on a task type with no runs explains itself', () => {
    const res = api.pick('docs' as TaskType);
    // docs has runs; use a synthetic empty corpus instead
    const emptyApi = createDecisionApi([]);
    const none = emptyApi.pick('refactor');
    expect(none.pick).toBeNull();
    expect(none.runnerUp).toBeNull();
    expect(none.reason).toContain('no runs recorded');
    expect(res.pick).not.toBeNull();
  });

  it('explain() returns the full scored table with sample sizes', () => {
    const ex = api.explain('tests');
    expect(ex.taskType).toBe('tests');
    expect(ex.totalRuns).toBe(events.length);
    expect(ex.runsForTask).toBe(events.filter((e) => e.taskType === 'tests').length);
    expect(ex.evidenceThreshold).toBe(10);
    expect(ex.rows.length).toBe(ex.runsForTask > 0 ? 2 : 0); // gemini + gpt-4o
    for (const r of ex.rows) {
      expect(r.evidence).toBeGreaterThanOrEqual(0);
      expect(typeof r.wilsonLower).toBe('number');
      expect(typeof r.ewmaLatencyMs).toBe('number');
      expect(typeof r.costPer1kTokens).toBe('number');
    }
  });

  it('explain() reflects a custom evidence threshold', () => {
    const strict = createDecisionApi(events, { evidenceThreshold: 1 });
    const ex = strict.explain('refactor');
    expect(ex.evidenceThreshold).toBe(1);
    // 2 runs each ≥ 1 → confirmed
    expect(ex.rows.every((r) => r.confidence === 'confirmed')).toBe(true);
  });

  it('explain() reflects custom weights in the scores', () => {
    const costHeavy = createDecisionApi(events, {
      weights: { success: 1, latency: 0, cost: 1 }
    });
    const base = api.explain('refactor');
    const heavy = costHeavy.explain('refactor');
    expect(heavy.rows.length).toBe(base.rows.length);
    // Same set of models, possibly different order/scores
    const baseModels = base.rows.map((r) => `${r.provider}::${r.model}`).sort();
    const heavyModels = heavy.rows.map((r) => `${r.provider}::${r.model}`).sort();
    expect(heavyModels).toEqual(baseModels);
  });
});