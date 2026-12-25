import type { RunEvent, TaskType } from './schema.js';

export interface RankWeights {
  success: number;
  latency: number;
  cost: number;
}

export const DEFAULT_WEIGHTS: RankWeights = { success: 1.0, latency: 0.3, cost: 0.3 };
export const DEFAULT_ALPHA = 0.3; // EWMA smoothing
export const DEFAULT_PRIOR_N = 5; // pseudo-count for cold-start shrinkage
export const DEFAULT_Z = 1.96; // Wilson confidence (95%)

export interface ModelStats {
  taskType: TaskType;
  provider: string;
  model: string;
  n: number;
  successes: number;
  failures: number;
  successRate: number;
  wilsonLower: number;
  ewmaLatencyMs: number;
  costPer1kTokens: number;
  score: number;
}

export function wilsonLowerBound(successes: number, n: number, z = DEFAULT_Z): number {
  if (n <= 0) return 0;
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const term = p * (1 - p) / n + z2 / (4 * n * n);
  return (center - z * Math.sqrt(term)) / denom;
}

export function ewma(values: number[], alpha = DEFAULT_ALPHA): number {
  if (values.length === 0) return 0;
  let v = values[0]!;
  for (let i = 1; i < values.length; i++) v = alpha * values[i]! + (1 - alpha) * v;
  return v;
}

export function globalSuccessRate(events: RunEvent[]): number {
  if (events.length === 0) return 0.5;
  const s = events.filter((e) => e.status === 'ok').length;
  return s / events.length;
}

export function rankModels(
  events: RunEvent[],
  taskType: TaskType,
  weights: RankWeights = DEFAULT_WEIGHTS,
  opts: { alpha?: number; priorN?: number; z?: number } = {}
): ModelStats[] {
  const alpha = opts.alpha ?? DEFAULT_ALPHA;
  const priorN = opts.priorN ?? DEFAULT_PRIOR_N;
  const z = opts.z ?? DEFAULT_Z;

  const scoped = events.filter((e) => e.taskType === taskType);
  const globalP = globalSuccessRate(events);

  const groups = new Map<string, RunEvent[]>();
  for (const e of scoped) {
    const key = `${e.provider}::${e.model}`;
    const arr = groups.get(key);
    if (arr) arr.push(e);
    else groups.set(key, [e]);
  }

  const raw: ModelStats[] = [];
  for (const [key, evs] of groups) {
    const [provider, model] = key.split('::') as [string, string];
    const sorted = [...evs].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const n = sorted.length;
    const successes = sorted.filter((e) => e.status === 'ok').length;
    const blendedP = (successes + priorN * globalP) / (n + priorN);
    const wilson = wilsonLowerBound(blendedP * (n + priorN), n + priorN, z);
    const lat = ewma(sorted.map((e) => e.latencyMs), alpha);
    const totalTokens = sorted.reduce((s, e) => s + e.tokensIn + e.tokensOut, 0);
    const totalCost = sorted.reduce((s, e) => s + e.costUsd, 0);
    const costPer1k = totalTokens > 0 ? (totalCost / totalTokens) * 1000 : 0;
    raw.push({
      taskType,
      provider,
      model,
      n,
      successes,
      failures: n - successes,
      successRate: n > 0 ? successes / n : 0,
      wilsonLower: wilson,
      ewmaLatencyMs: lat,
      costPer1kTokens: costPer1k,
      score: 0
    });
  }

  const maxLat = Math.max(1, ...raw.map((r) => r.ewmaLatencyMs));
  const maxCost = Math.max(1e-9, ...raw.map((r) => r.costPer1kTokens));
  for (const r of raw) {
    r.score =
      r.wilsonLower * weights.success -
      (r.ewmaLatencyMs / maxLat) * weights.latency -
      (r.costPer1kTokens / maxCost) * weights.cost;
  }
  raw.sort((a, b) => b.score - a.score);
  return raw;
}
