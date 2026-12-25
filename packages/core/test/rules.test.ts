import { describe, expect, it } from 'vitest';
import type { ModelStats } from '../src/rank.js';
import type { RunEvent } from '../src/schema.js';
import {
  applyContextOverflowRule,
  applyRateLimitRule,
  applyToolErrorRule,
  applyTimeoutRule,
  applyRefusalRule,
  routeAfterFailure,
  type CapabilityLookup
} from '../src/index.js';

function stats(
  provider: string,
  model: string,
  overrides: Partial<ModelStats> = {}
): ModelStats {
  return {
    taskType: 'codegen',
    provider,
    model,
    n: 10,
    successes: 8,
    failures: 2,
    successRate: 0.8,
    wilsonLower: 0.5,
    ewmaLatencyMs: 1000,
    costPer1kTokens: 0.01,
    score: 0,
    ...overrides
  };
}

const caps: Record<string, { maxContextTokens: number; toolCapable: boolean }> = {
  'big::ctx-large': { maxContextTokens: 1_000_000, toolCapable: false },
  'mid::ctx-medium': { maxContextTokens: 200_000, toolCapable: true },
  'fast::quick': { maxContextTokens: 128_000, toolCapable: false },
  'slow::plod': { maxContextTokens: 128_000, toolCapable: true }
};
const lookup: CapabilityLookup = (p, m) => caps[`${p}::${m}`];

describe('failure-reason routing rules', () => {
  it('context_overflow prefers bigger-context models', () => {
    const small = stats('fast', 'quick', { score: 0.9, ewmaLatencyMs: 100 });
    const large = stats('big', 'ctx-large', { score: 0.1, ewmaLatencyMs: 5000 });
    const out = applyContextOverflowRule([small, large], lookup);
    expect(out[0]!.model).toBe('ctx-large');
    expect(out[1]!.model).toBe('quick');
  });

  it('rate_limit keeps the score-ordered fallback chain', () => {
    const weak = stats('a', 'weak', { score: -0.5 });
    const strong = stats('b', 'strong', { score: 0.8 });
    const out = applyRateLimitRule([weak, strong]);
    expect(out.map((c) => c.model)).toEqual(['strong', 'weak']);
  });

  it('tool_error prefers tool-capable models', () => {
    const notTool = stats('fast', 'quick', { score: 0.9 });
    const tool = stats('mid', 'ctx-medium', { score: 0.2 });
    const out = applyToolErrorRule([notTool, tool], lookup);
    expect(out[0]!.model).toBe('ctx-medium');
    expect(out[1]!.model).toBe('quick');
  });

  it('timeout prefers faster and cheaper models', () => {
    const slow = stats('slow', 'plod', { ewmaLatencyMs: 9000, costPer1kTokens: 0.05 });
    const fast = stats('fast', 'quick', { ewmaLatencyMs: 300, costPer1kTokens: 0.02 });
    const mid = stats('mid', 'ctx-medium', { ewmaLatencyMs: 300, costPer1kTokens: 0.001 });
    const out = applyTimeoutRule([slow, fast, mid]);
    expect(out.map((c) => c.model)).toEqual(['ctx-medium', 'quick', 'plod']);
  });

  it('refusal prefers models that refuse less often', () => {
    const ev = (provider: string, model: string, reason: 'refusal' | 'timeout' | null): RunEvent => ({
      taskType: 'chat',
      provider,
      model,
      tokensIn: 100,
      tokensOut: 100,
      costUsd: 0.001,
      latencyMs: 500,
      status: reason === null ? 'ok' : 'error',
      failureReason: reason,
      ts: '2026-01-01T00:00:00.000Z'
    });
    const events = [
      ev('p', 'refuser', 'refusal'),
      ev('p', 'refuser', 'refusal'),
      ev('p', 'refuser', null),
      ev('p', 'polite', null),
      ev('p', 'polite', null),
      ev('p', 'polite', 'timeout')
    ];
    const refuser = stats('p', 'refuser', { score: 0.7 });
    const polite = stats('p', 'polite', { score: 0.3 });
    const out = applyRefusalRule([refuser, polite], events);
    expect(out[0]!.model).toBe('polite'); // 0/3 refusals beats 2/3
    expect(out[1]!.model).toBe('refuser');
  });

  it('routeAfterFailure dispatches per reason and is pure', () => {
    const small = stats('fast', 'quick', { score: 0.9 });
    const large = stats('big', 'ctx-large', { score: 0.1 });
    const input = [small, large];
    const res = routeAfterFailure('context_overflow', input, lookup);
    expect(res.reason).toBe('context_overflow');
    expect(res.candidates[0]!.model).toBe('ctx-large');
    expect(res.note).toContain('bigger-context');
    // input untouched
    expect(input.map((c) => c.model)).toEqual(['quick', 'ctx-large']);

    const res2 = routeAfterFailure('other', input);
    expect(res2.candidates.map((c) => c.model)).toEqual(['quick', 'ctx-large']);
    expect(res2.candidates).not.toBe(input); // new array
  });
});