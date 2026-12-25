import type { FailureReason, RunEvent } from './schema.js';
import type { ModelStats } from './rank.js';

/**
 * Failure-reason routing rules as pure functions.
 *
 * Each rule takes a ranked candidate list (from rankModels) plus optional
 * context (capability metadata, historical events) and returns a *new*
 * reordered candidate list. No mutation, no I/O, no DOM.
 */

export interface ModelCapability {
  maxContextTokens: number;
  toolCapable: boolean;
}

export type CapabilityLookup = (provider: string, model: string) => ModelCapability | undefined;

export interface RoutedCandidates {
  reason: FailureReason;
  /** Candidates reordered by the rule; the first entry is the recommended next model. */
  candidates: ModelStats[];
  /** Human-readable explanation of what the rule did. */
  note: string;
}

const DEFAULT_CAPABILITY: ModelCapability = { maxContextTokens: 0, toolCapable: false };

function cap(lookup: CapabilityLookup | undefined, c: ModelStats): ModelCapability {
  return (lookup ? lookup(c.provider, c.model) : undefined) ?? DEFAULT_CAPABILITY;
}

/** Stable sort helper: comparator applied, ties keep input order. */
function stableSort<T>(arr: T[], cmp: (a: T, b: T) => number): T[] {
  return arr
    .map((v, i) => ({ v, i }))
    .sort((a, b) => cmp(a.v, b.v) || a.i - b.i)
    .map((x) => x.v);
}

/**
 * context_overflow → prefer models with a bigger context budget.
 * Sorts by maxContextTokens descending (unknown capability = 0), then by score.
 */
export function applyContextOverflowRule(
  candidates: ModelStats[],
  lookup?: CapabilityLookup
): ModelStats[] {
  return stableSort(candidates, (a, b) => {
    const ctx = cap(lookup, b).maxContextTokens - cap(lookup, a).maxContextTokens;
    return ctx !== 0 ? ctx : b.score - a.score;
  });
}

/**
 * rate_limit → fallback chain: keep the evidence-based score order so the
 * caller can walk down the chain to the next model.
 */
export function applyRateLimitRule(candidates: ModelStats[]): ModelStats[] {
  return stableSort(candidates, (a, b) => b.score - a.score);
}

/**
 * tool_error → prefer tool-capable models.
 * Tool-capable models first, then by score.
 */
export function applyToolErrorRule(
  candidates: ModelStats[],
  lookup?: CapabilityLookup
): ModelStats[] {
  return stableSort(candidates, (a, b) => {
    const ta = cap(lookup, a).toolCapable ? 1 : 0;
    const tb = cap(lookup, b).toolCapable ? 1 : 0;
    return tb - ta !== 0 ? tb - ta : b.score - a.score;
  });
}

/**
 * timeout → prefer faster and cheaper models.
 * Sorts by EWMA latency ascending, then cost-per-1k-tokens ascending.
 */
export function applyTimeoutRule(candidates: ModelStats[]): ModelStats[] {
  return stableSort(candidates, (a, b) => {
    const lat = a.ewmaLatencyMs - b.ewmaLatencyMs;
    return lat !== 0 ? lat : a.costPer1kTokens - b.costPer1kTokens;
  });
}

/**
 * refusal → prefer models that have refused less often in the logged history.
 * Computes per-model refusal rate from events; lower refusal rate first,
 * then by score.
 */
export function applyRefusalRule(
  candidates: ModelStats[],
  events: RunEvent[] = []
): ModelStats[] {
  const refusalRate = new Map<string, number>();
  const totals = new Map<string, number>();
  for (const e of events) {
    const key = `${e.provider}::${e.model}`;
    totals.set(key, (totals.get(key) ?? 0) + 1);
    if (e.failureReason === 'refusal') {
      refusalRate.set(key, (refusalRate.get(key) ?? 0) + 1);
    }
  }
  const rate = (c: ModelStats): number => {
    const key = `${c.provider}::${c.model}`;
    const t = totals.get(key) ?? 0;
    return t > 0 ? (refusalRate.get(key) ?? 0) / t : 0;
  };
  return stableSort(candidates, (a, b) => {
    const d = rate(a) - rate(b);
    return d !== 0 ? d : b.score - a.score;
  });
}

/**
 * other → identity: keep the evidence-based order.
 */
export function applyOtherRule(candidates: ModelStats[]): ModelStats[] {
  return [...candidates];
}

const RULE_NOTES: Record<FailureReason, string> = {
  context_overflow: 'preferring bigger-context models',
  rate_limit: 'falling back down the score-ordered chain',
  tool_error: 'preferring tool-capable models',
  timeout: 'preferring faster/cheaper models',
  refusal: 'preferring models that refuse less often',
  other: 'keeping the evidence-based order'
};

/**
 * Apply the routing rule for a failure reason. Pure function: returns a new
 * reordered candidate list plus a note explaining the reordering.
 */
export function routeAfterFailure(
  reason: FailureReason,
  candidates: ModelStats[],
  lookup?: CapabilityLookup,
  events: RunEvent[] = []
): RoutedCandidates {
  let reordered: ModelStats[];
  switch (reason) {
    case 'context_overflow':
      reordered = applyContextOverflowRule(candidates, lookup);
      break;
    case 'rate_limit':
      reordered = applyRateLimitRule(candidates);
      break;
    case 'tool_error':
      reordered = applyToolErrorRule(candidates, lookup);
      break;
    case 'timeout':
      reordered = applyTimeoutRule(candidates);
      break;
    case 'refusal':
      reordered = applyRefusalRule(candidates, events);
      break;
    case 'other':
      reordered = applyOtherRule(candidates);
      break;
  }
  return { reason, candidates: reordered, note: RULE_NOTES[reason] };
}