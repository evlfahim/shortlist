import type { RunEvent, TaskType } from './schema.js';
import {
  DEFAULT_WEIGHTS,
  rankModels,
  type ModelStats,
  type RankWeights
} from './rank.js';

/**
 * Replay simulator: re-score the whole history under alternative weighting
 * profiles and report the counterfactual cost/latency saving before you adopt
 * a new profile.
 *
 * The counterfactual is deliberately simple and auditable:
 *   - For every task type, rank the models under the baseline weights and
 *     under the candidate weights (same corpus, same EWMA/prior settings).
 *   - The baseline "winner" is the top-ranked model per task type; the
 *     candidate winner is the top-ranked model under the candidate weights.
 *   - For each task type, the counterfactual cost/latency is the mean
 *     per-run cost/latency of the winner's *actual* historical runs.
 *   - Savings = baseline totals − candidate totals, summed over task types
 *     that have runs. A task type whose winner does not change contributes
 *     zero.
 */

export interface ReplayProfile {
  /** Human-readable name for the candidate profile. */
  name: string;
  weights: RankWeights;
  alpha?: number;
  priorN?: number;
  z?: number;
}

export interface ReplayOptions {
  /** Baseline weights; defaults to DEFAULT_WEIGHTS. */
  baselineWeights?: RankWeights;
  baselineAlpha?: number;
  baselinePriorN?: number;
  baselineZ?: number;
}

export interface ReplayTaskDelta {
  taskType: TaskType;
  runs: number;
  baselineWinner: string;
  candidateWinner: string;
  winnerChanged: boolean;
  baselineCostUsd: number;
  candidateCostUsd: number;
  baselineLatencyMs: number;
  candidateLatencyMs: number;
  /** baseline − candidate; positive means the candidate is cheaper. */
  costSavingUsd: number;
  /** baseline − candidate; positive means the candidate is faster. */
  latencySavingMs: number;
}

export interface ReplayResult {
  profile: ReplayProfile;
  baselineWeights: RankWeights;
  taskTypes: ReplayTaskDelta[];
  totalRuns: number;
  totalBaselineCostUsd: number;
  totalCandidateCostUsd: number;
  totalBaselineLatencyMs: number;
  totalCandidateLatencyMs: number;
  /** Summed over task types; positive means the candidate profile saves. */
  costSavingUsd: number;
  latencySavingMs: number;
  /** Fraction of task types (with runs) whose winner changed. */
  winnerChangeRate: number;
}

function modelKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/** Mean per-run cost of a model's actual runs within a task type. */
function meanCostPerRun(events: RunEvent[], taskType: TaskType, winner: ModelStats): number {
  const scoped = events.filter(
    (e) =>
      e.taskType === taskType && e.provider === winner.provider && e.model === winner.model
  );
  if (scoped.length === 0) return 0;
  return scoped.reduce((s, e) => s + e.costUsd, 0) / scoped.length;
}

/** Mean per-run latency of a model's actual runs within a task type. */
function meanLatencyPerRun(events: RunEvent[], taskType: TaskType, winner: ModelStats): number {
  const scoped = events.filter(
    (e) =>
      e.taskType === taskType && e.provider === winner.provider && e.model === winner.model
  );
  if (scoped.length === 0) return 0;
  return scoped.reduce((s, e) => s + e.latencyMs, 0) / scoped.length;
}

/**
 * Re-score `events` under `profile` and report the counterfactual saving
 * versus the baseline weights. Pure: the corpus is never mutated.
 */
export function replay(
  events: RunEvent[],
  profile: ReplayProfile,
  taskTypes: readonly TaskType[],
  opts: ReplayOptions = {}
): ReplayResult {
  const baselineWeights = opts.baselineWeights ?? DEFAULT_WEIGHTS;
  const baseOpts = {
    ...(opts.baselineAlpha != null ? { alpha: opts.baselineAlpha } : {}),
    ...(opts.baselinePriorN != null ? { priorN: opts.baselinePriorN } : {}),
    ...(opts.baselineZ != null ? { z: opts.baselineZ } : {})
  };
  const candOpts = {
    ...(profile.alpha != null ? { alpha: profile.alpha } : {}),
    ...(profile.priorN != null ? { priorN: profile.priorN } : {}),
    ...(profile.z != null ? { z: profile.z } : {})
  };

  const deltas: ReplayTaskDelta[] = [];
  let totalRuns = 0;
  let totalBaselineCostUsd = 0;
  let totalCandidateCostUsd = 0;
  let totalBaselineLatencyMs = 0;
  let totalCandidateLatencyMs = 0;
  let changedCount = 0;
  let withRunsCount = 0;

  for (const taskType of taskTypes) {
    const scoped = events.filter((e) => e.taskType === taskType);
    if (scoped.length === 0) continue;
    withRunsCount++;
    totalRuns += scoped.length;

    const baselineRows = rankModels(scoped, taskType, baselineWeights, baseOpts);
    const candidateRows = rankModels(scoped, taskType, profile.weights, candOpts);
    if (baselineRows.length === 0 || candidateRows.length === 0) continue;

    const baselineWinner = baselineRows[0]!;
    const candidateWinner = candidateRows[0]!;
    const winnerChanged =
      baselineWinner.provider !== candidateWinner.provider ||
      baselineWinner.model !== candidateWinner.model;
    if (winnerChanged) changedCount++;

    const baselineCostUsd = meanCostPerRun(scoped, taskType, baselineWinner);
    const candidateCostUsd = meanCostPerRun(scoped, taskType, candidateWinner);
    const baselineLatencyMs = meanLatencyPerRun(scoped, taskType, baselineWinner);
    const candidateLatencyMs = meanLatencyPerRun(scoped, taskType, candidateWinner);

    const costSavingUsd = baselineCostUsd - candidateCostUsd;
    const latencySavingMs = baselineLatencyMs - candidateLatencyMs;

    totalBaselineCostUsd += baselineCostUsd;
    totalCandidateCostUsd += candidateCostUsd;
    totalBaselineLatencyMs += baselineLatencyMs;
    totalCandidateLatencyMs += candidateLatencyMs;

    deltas.push({
      taskType,
      runs: scoped.length,
      baselineWinner: modelKey(baselineWinner.provider, baselineWinner.model),
      candidateWinner: modelKey(candidateWinner.provider, candidateWinner.model),
      winnerChanged,
      baselineCostUsd,
      candidateCostUsd,
      baselineLatencyMs,
      candidateLatencyMs,
      costSavingUsd,
      latencySavingMs
    });
  }

  return {
    profile,
    baselineWeights,
    taskTypes: deltas,
    totalRuns,
    totalBaselineCostUsd,
    totalCandidateCostUsd,
    totalBaselineLatencyMs,
    totalCandidateLatencyMs,
    costSavingUsd: totalBaselineCostUsd - totalCandidateCostUsd,
    latencySavingMs: totalBaselineLatencyMs - totalCandidateLatencyMs,
    winnerChangeRate: withRunsCount > 0 ? changedCount / withRunsCount : 0
  };
}

/**
 * Replay several candidate profiles against the same baseline and return the
 * results sorted by cost saving (best first).
 */
export function replayProfiles(
  events: RunEvent[],
  profiles: ReplayProfile[],
  taskTypes: readonly TaskType[],
  opts: ReplayOptions = {}
): ReplayResult[] {
  return profiles
    .map((p) => replay(events, p, taskTypes, opts))
    .sort((a, b) => b.costSavingUsd - a.costSavingUsd);
}