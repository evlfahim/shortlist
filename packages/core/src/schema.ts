export const TASK_TYPES = ['refactor', 'bugfix', 'tests', 'docs', 'chat', 'codegen'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const STATUSES = ['ok', 'error'] as const;
export type Status = (typeof STATUSES)[number];

export const FAILURE_REASONS = [
  'context_overflow',
  'rate_limit',
  'tool_error',
  'timeout',
  'refusal',
  'other'
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

export interface RunEvent {
  taskType: TaskType;
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  latencyMs: number;
  status: Status;
  failureReason: FailureReason | null;
  ts: string; // ISO 8601
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  value?: RunEvent;
}

function isFiniteNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

export function validateRunEvent(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, errors: ['event must be an object'] };
  }
  const e = input as Record<string, unknown>;

  if (typeof e.taskType !== 'string' || !(TASK_TYPES as readonly string[]).includes(e.taskType)) {
    errors.push(`taskType must be one of ${TASK_TYPES.join(', ')}`);
  }
  if (typeof e.provider !== 'string' || e.provider.trim().length === 0) {
    errors.push('provider must be a non-empty string');
  }
  if (typeof e.model !== 'string' || e.model.trim().length === 0) {
    errors.push('model must be a non-empty string');
  }
  if (!isFiniteNumber(e.tokensIn) || e.tokensIn < 0) errors.push('tokensIn must be a finite number >= 0');
  if (!isFiniteNumber(e.tokensOut) || e.tokensOut < 0) errors.push('tokensOut must be a finite number >= 0');
  if (!isFiniteNumber(e.costUsd) || e.costUsd < 0) errors.push('costUsd must be a finite number >= 0');
  if (!isFiniteNumber(e.latencyMs) || e.latencyMs < 0) errors.push('latencyMs must be a finite number >= 0');
  if (typeof e.status !== 'string' || !(STATUSES as readonly string[]).includes(e.status)) {
    errors.push(`status must be one of ${STATUSES.join(', ')}`);
  }
  if (e.failureReason !== null && e.failureReason !== undefined) {
    if (typeof e.failureReason !== 'string' || !(FAILURE_REASONS as readonly string[]).includes(e.failureReason)) {
      errors.push(`failureReason must be one of ${FAILURE_REASONS.join(', ')} or null`);
    }
  }
  if (e.status === 'ok' && e.failureReason != null) {
    errors.push('failureReason must be null when status is ok');
  }
  if (e.status === 'error' && (e.failureReason === null || e.failureReason === undefined)) {
    errors.push('failureReason is required when status is error');
  }
  if (typeof e.ts !== 'string' || Number.isNaN(Date.parse(e.ts))) {
    errors.push('ts must be a valid ISO 8601 timestamp');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    value: {
      taskType: e.taskType as TaskType,
      provider: (e.provider as string).trim(),
      model: (e.model as string).trim(),
      tokensIn: e.tokensIn as number,
      tokensOut: e.tokensOut as number,
      costUsd: e.costUsd as number,
      latencyMs: e.latencyMs as number,
      status: e.status as Status,
      failureReason: (e.failureReason as FailureReason | null | undefined) ?? null,
      ts: new Date(e.ts as string).toISOString()
    }
  };
}

export function parseRunEvent(input: unknown): RunEvent {
  const r = validateRunEvent(input);
  if (!r.ok || !r.value) throw new Error(`Invalid run event: ${r.errors.join('; ')}`);
  return r.value;
}
