import { describe, it, expect } from 'vitest';
import { rankModels, wilsonLowerBound, ewma, DEFAULT_WEIGHTS } from '../src/rank.js';
import type { RunEvent } from '../src/schema.js';

function ev(over: Partial<RunEvent>): RunEvent {
  return {
    taskType: 'refactor', provider: 'p', model: 'm', tokensIn: 500, tokensOut: 500,
    costUsd: 0.01, latencyMs: 100, status: 'ok', failureReason: null,
    ts: '2026-12-01T00:00:00.000Z', ...over
  };
}

describe('wilsonLowerBound', () => {
  it('hand-computed value', () => {
    expect(wilsonLowerBound(7, 8, 1.96)).toBeCloseTo(0.5293, 3);
  });
  it('returns 0 for n=0', () => {
    expect(wilsonLowerBound(0, 0)).toBe(0);
  });
});

describe('ewma', () => {
  it('hand-computed value', () => {
    expect(ewma([100, 200, 300], 0.3)).toBeCloseTo(181, 5);
  });
});

describe('rankModels golden fixture', () => {
  const events: RunEvent[] = [
    ev({ model: 'A', latencyMs: 100, costUsd: 0.01, ts: '2026-12-01T00:00:00Z' }),
    ev({ model: 'A', latencyMs: 200, costUsd: 0.01, ts: '2026-12-02T00:00:00Z' }),
    ev({ model: 'A', latencyMs: 300, costUsd: 0.01, ts: '2026-12-03T00:00:00Z' }),
    ev({ model: 'B', latencyMs: 400, costUsd: 0.02, ts: '2026-12-01T00:00:00Z' }),
    ev({ model: 'B', latencyMs: 500, costUsd: 0.02, status: 'error', failureReason: 'timeout', ts: '2026-12-02T00:00:00Z' })
  ];

  it('computes hand-checked scores', () => {
    const ranked = rankModels(events, 'refactor');
    expect(ranked.map((r) => r.model)).toEqual(['A', 'B']);
    const a = ranked[0]!;
    const b = ranked[1]!;
    expect(a.wilsonLower).toBeCloseTo(0.5293, 3);
    expect(a.ewmaLatencyMs).toBeCloseTo(181, 5);
    expect(a.costPer1kTokens).toBeCloseTo(0.01, 6);
    expect(a.score).toBeCloseTo(0.2529, 3);
    expect(b.wilsonLower).toBeCloseTo(0.3592, 3);
    expect(b.ewmaLatencyMs).toBeCloseTo(430, 5);
    expect(b.score).toBeCloseTo(-0.2408, 3);
  });

  it('shrinks low-sample models toward the global prior', () => {
    const many: RunEvent[] = [];
    for (let i = 0; i < 20; i++) many.push(ev({ model: 'many', ts: `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
    const one: RunEvent[] = [ev({ model: 'one', status: 'error', failureReason: 'timeout', ts: '2026-12-01T00:00:00Z' })];
    const ranked = rankModels([...many, ...one], 'refactor');
    const oneRow = ranked.find((r) => r.model === 'one')!;
    expect(oneRow.wilsonLower).toBeGreaterThan(0); // prior keeps it from collapsing to 0
    expect(ranked[0]!.model).toBe('many');
  });

  it('only ranks the requested task type', () => {
    const ranked = rankModels(events, 'bugfix');
    expect(ranked).toEqual([]);
  });

  it('respects custom weights', () => {
    const ranked = rankModels(events, 'refactor', { success: 0, latency: 1, cost: 0 });
    expect(ranked[0]!.model).toBe('A');
  });
});
