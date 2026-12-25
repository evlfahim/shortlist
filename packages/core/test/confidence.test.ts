import { describe, it, expect } from 'vitest';
import {
  rankModelsWithConfidence,
  applyClaims,
  DEFAULT_EVIDENCE_THRESHOLD,
  DEFAULT_CLAIM_N
} from '../src/rank.js';
import type { RunEvent, VendorClaim } from '../src/index.js';

function ev(over: Partial<RunEvent>): RunEvent {
  return {
    taskType: 'refactor', provider: 'p', model: 'm', tokensIn: 500, tokensOut: 500,
    costUsd: 0.01, latencyMs: 100, status: 'ok', failureReason: null,
    ts: '2026-12-01T00:00:00.000Z', ...over
  };
}

describe('cold-start priors (vendor claims)', () => {
  it('a claim alone produces a provisional row with zero evidence', () => {
    const claims: VendorClaim[] = [
      { provider: 'vendor', model: 'flashy', successRate: 0.95, latencyMs: 50, costPer1kTokens: 0.001 }
    ];
    const ranked = rankModelsWithConfidence([], 'refactor', undefined, { claims });
    expect(ranked).toHaveLength(1);
    const row = ranked[0]!;
    expect(row.model).toBe('flashy');
    expect(row.evidence).toBe(0);
    expect(row.n).toBe(0);
    expect(row.confidence).toBe('provisional');
    expect(row.provisional).toBe(true);
  });

  it('claims are weak pseudo-counts: outvoted after enough real runs', () => {
    const claims: VendorClaim[] = [
      { provider: 'vendor', model: 'flashy', successRate: 0.95, latencyMs: 50, costPer1kTokens: 0.001 }
    ];
    // Real model with 12 runs, all successful but slower/pricier
    const real: RunEvent[] = [];
    for (let i = 0; i < 12; i++) {
      real.push(ev({ model: 'workhorse', latencyMs: 300, costUsd: 0.02, ts: `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
    }
    const ranked = rankModelsWithConfidence(real, 'refactor', undefined, { claims });
    const flashy = ranked.find((r) => r.model === 'flashy' && r.provider === 'vendor')!;
    const workhorse = ranked.find((r) => r.model === 'workhorse' && r.provider === 'p')!;
    expect(flashy.evidence).toBe(0);
    expect(workhorse.evidence).toBe(12);
    // The claim's 2 pseudo-counts must not beat 12 real successes on wilson lower bound
    expect(workhorse.wilsonLower).toBeGreaterThan(flashy.wilsonLower);
    // flashy still tops the raw score (its claimed latency/cost are better), but the
    // gate marks it provisional — the router defers to the confirmed workhorse.
    expect(ranked[0]!.model).toBe('flashy');
    expect(ranked[0]!.provisional).toBe(true);
    const bestConfirmed = ranked.find((r) => !r.provisional)!;
    expect(bestConfirmed.model).toBe('workhorse');
  });

  it('applyClaims emits exactly claimN pseudo-events per claim and filters by taskType', () => {
    const claims: VendorClaim[] = [
      { provider: 'vendor', model: 'm1', successRate: 0.5, taskType: 'docs' },
      { provider: 'vendor', model: 'm2', successRate: 1.0 }
    ];
    const { events, claimCounts } = applyClaims([], claims, 'refactor', 3);
    expect(events).toHaveLength(3); // only m2 applies to 'refactor'
    expect(events.every((e) => e.model === 'm2')).toBe(true);
    expect(claimCounts.get('vendor::m2')).toBe(3);
    expect(events.filter((e) => e.status === 'ok')).toHaveLength(3);
  });

  it('claimN defaults to a weak count (2)', () => {
    expect(DEFAULT_CLAIM_N).toBe(2);
  });
});

describe('confidence gating (threshold test)', () => {
  const threshold = DEFAULT_EVIDENCE_THRESHOLD; // 10

  it('marks rows below the evidence threshold provisional', () => {
    const events: RunEvent[] = [];
    for (let i = 0; i < threshold - 1; i++) {
      events.push(ev({ model: 'almost', ts: `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
    }
    const ranked = rankModelsWithConfidence(events, 'refactor');
    const row = ranked.find((r) => r.model === 'almost')!;
    expect(row.evidence).toBe(threshold - 1);
    expect(row.confidence).toBe('provisional');
    expect(row.provisional).toBe(true);
  });

  it('marks rows at or above the threshold confirmed', () => {
    const events: RunEvent[] = [];
    for (let i = 0; i < threshold; i++) {
      events.push(ev({ model: 'enough', ts: `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
    }
    const ranked = rankModelsWithConfidence(events, 'refactor');
    const row = ranked.find((r) => r.model === 'enough')!;
    expect(row.evidence).toBe(threshold);
    expect(row.confidence).toBe('confirmed');
    expect(row.provisional).toBe(false);
  });

  it('evidence counts ignore pseudo-counts from claims', () => {
    const claims: VendorClaim[] = [
      { provider: 'vendor', model: 'claimed', successRate: 0.9 }
    ];
    const events: RunEvent[] = [];
    for (let i = 0; i < threshold; i++) {
      events.push(ev({ model: 'claimed', ts: `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
    }
    const ranked = rankModelsWithConfidence(events, 'refactor', undefined, { claims });
    const row = ranked.find((r) => r.model === 'claimed' && r.provider === 'p')!;
    expect(row.evidence).toBe(threshold); // real runs only
    expect(row.confidence).toBe('confirmed');
  });

  it('custom threshold changes the gate', () => {
    const events: RunEvent[] = [ev({ model: 'few' })];
    const ranked = rankModelsWithConfidence(events, 'refactor', undefined, { evidenceThreshold: 1 });
    expect(ranked[0]!.confidence).toBe('confirmed');
  });
});