import type { RunEvent, TaskType } from './schema.js';
import {
  DEFAULT_EVIDENCE_THRESHOLD,
  DEFAULT_WEIGHTS,
  rankModelsWithConfidence,
  type RankWeights,
  type RankedRow,
  type VendorClaim
} from './rank.js';

export interface Budget {
  /** Maximum acceptable average cost per run, in USD. */
  maxCostPerRun?: number;
  /** Maximum acceptable EWMA latency, in milliseconds. */
  maxLatencyMs?: number;
}

export interface PickResult {
  /** Best model that fits the budget, or null when nothing fits. */
  pick: RankedRow | null;
  /** Second-best model that fits the budget, or null. */
  runnerUp: RankedRow | null;
  /** True when the pick is backed by less than the evidence threshold. */
  provisional: boolean;
  /** Human-readable explanation of the decision. */
  reason: string;
}

export interface ExplainResult {
  taskType: TaskType;
  totalRuns: number;
  runsForTask: number;
  evidenceThreshold: number;
  weights: RankWeights;
  rows: RankedRow[];
}

export interface DecisionApiOptions {
  weights?: RankWeights;
  claims?: VendorClaim[];
  claimN?: number;
  evidenceThreshold?: number;
  alpha?: number;
  priorN?: number;
  z?: number;
}

/**
 * Decision API over a run-event corpus: rank(taskType), pick(taskType, budget)
 * and explain(taskType). Pure and immutable — the corpus is never mutated.
 */
export class DecisionApi {
  private readonly events: RunEvent[];
  private readonly opts: DecisionApiOptions;

  constructor(events: RunEvent[], opts: DecisionApiOptions = {}) {
    this.events = [...events];
    this.opts = opts;
  }

  private rankOpts() {
    const o = this.opts;
    return {
      weights: o.weights ?? DEFAULT_WEIGHTS,
      claims: o.claims ?? [],
      ...(o.claimN != null ? { claimN: o.claimN } : {}),
      ...(o.evidenceThreshold != null ? { evidenceThreshold: o.evidenceThreshold } : {}),
      ...(o.alpha != null ? { alpha: o.alpha } : {}),
      ...(o.priorN != null ? { priorN: o.priorN } : {}),
      ...(o.z != null ? { z: o.z } : {})
    };
  }

  /** Scored, sorted rows for a task type, each with evidence counts and confidence. */
  rank(taskType: TaskType): RankedRow[] {
    const o = this.rankOpts();
    return rankModelsWithConfidence(this.events, taskType, o.weights, o);
  }

  /** Average cost per run (USD) for a provider::model pair within a task type. */
  private avgCostPerRun(taskType: TaskType, provider: string, model: string): number {
    const scoped = this.events.filter(
      (e) => e.taskType === taskType && e.provider === provider && e.model === model
    );
    if (scoped.length === 0) return 0;
    return scoped.reduce((s, e) => s + e.costUsd, 0) / scoped.length;
  }

  /** Best model that fits the budget, plus the runner-up. Never a single opaque answer. */
  pick(taskType: TaskType, budget: Budget = {}): PickResult {
    const rows = this.rank(taskType);
    if (rows.length === 0) {
      return {
        pick: null,
        runnerUp: null,
        provisional: true,
        reason: `no runs recorded for task type "${taskType}"`
      };
    }

    const fits = (r: RankedRow): boolean => {
      if (budget.maxLatencyMs != null && r.ewmaLatencyMs > budget.maxLatencyMs) return false;
      if (budget.maxCostPerRun != null) {
        const cost = this.avgCostPerRun(taskType, r.provider, r.model);
        if (cost > budget.maxCostPerRun) return false;
      }
      return true;
    };

    const fitting = rows.filter(fits);
    if (fitting.length === 0) {
      const best = rows[0]!;
      return {
        pick: null,
        runnerUp: null,
        provisional: best.provisional,
        reason:
          `no model fits the budget (maxCostPerRun=${budget.maxCostPerRun ?? '∞'}, ` +
          `maxLatencyMs=${budget.maxLatencyMs ?? '∞'}); best-ranked was ` +
          `${best.provider}/${best.model} (ewma ${Math.round(best.ewmaLatencyMs)}ms)`
      };
    }

    const pick = fitting[0]!;
    const runnerUp = fitting[1] ?? null;
    const budgetDesc =
      budget.maxCostPerRun != null || budget.maxLatencyMs != null
        ? ` within budget (maxCostPerRun=${budget.maxCostPerRun ?? '∞'}, maxLatencyMs=${budget.maxLatencyMs ?? '∞'})`
        : '';
    const confidence = pick.provisional ? 'provisional' : 'confirmed';
    const reason =
      `${pick.provider}/${pick.model} leads "${taskType}" with score ${pick.score.toFixed(4)} ` +
      `(wilson ${pick.wilsonLower.toFixed(4)}, ewma ${Math.round(pick.ewmaLatencyMs)}ms, ` +
      `$${pick.costPer1kTokens.toFixed(4)}/1k tokens) on ${pick.evidence} run(s), ` +
      `${confidence}${budgetDesc}` +
      (runnerUp
        ? `; runner-up ${runnerUp.provider}/${runnerUp.model}`
        : '; no runner-up fits the budget');

    return { pick, runnerUp, provisional: pick.provisional, reason };
  }

  /** Full scored table with sample sizes so the ranking is never a black box. */
  explain(taskType: TaskType): ExplainResult {
    const o = this.rankOpts();
    const rows = this.rank(taskType);
    return {
      taskType,
      totalRuns: this.events.length,
      runsForTask: this.events.filter((e) => e.taskType === taskType).length,
      evidenceThreshold: o.evidenceThreshold ?? DEFAULT_EVIDENCE_THRESHOLD,
      weights: o.weights!,
      rows
    };
  }
}

export function createDecisionApi(
  events: RunEvent[],
  opts: DecisionApiOptions = {}
): DecisionApi {
  return new DecisionApi(events, opts);
}