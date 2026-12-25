import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { TASK_TYPES, type TaskType } from './schema.js';

/** A model reference in canonical `provider/model` form. */
export type ModelId = string;

export interface SwitchState {
  /** When true, the router decides per task type (auto-pilot). */
  autoPilot: boolean;
  /** Sticky default applied to every task without an override. */
  stickyDefault: ModelId | null;
  /** Per-task overrides; each entry is a `provider/model` reference. */
  overrides: Partial<Record<TaskType, ModelId>>;
}

export type SwitchSource = 'override' | 'sticky' | 'autopilot' | 'none';

export interface ResolvedSwitch {
  taskType: TaskType;
  /** The effective model id, or null when nothing is configured and auto-pilot is off. */
  modelId: ModelId | null;
  /** Which mechanism produced the resolution. */
  source: SwitchSource;
}

export interface SwitchStoreOptions {
  /** Initial state used when the state file does not exist yet. */
  initial?: Partial<SwitchState>;
}

const DEFAULT_STATE: SwitchState = {
  autoPilot: true,
  stickyDefault: null,
  overrides: {}
};

function isModelId(v: unknown): v is ModelId {
  return typeof v === 'string' && v.includes('/') && v.split('/').every((p) => p.trim().length > 0);
}

/** Parse a `provider/model` reference; returns null when malformed. */
export function parseModelId(id: ModelId): { provider: string; model: string } | null {
  if (!isModelId(id)) return null;
  const idx = id.indexOf('/');
  return { provider: id.slice(0, idx), model: id.slice(idx + 1) };
}

/**
 * Persisted switch state: per-task overrides, a sticky default, and an
 * auto-pilot flag. Small JSON file, atomic writes, corrupt files fall back
 * to defaults instead of throwing.
 */
export class SwitchStore {
  readonly path: string;
  private state: SwitchState;

  constructor(path: string, opts: SwitchStoreOptions = {}) {
    this.path = path;
    this.state = { ...DEFAULT_STATE, ...opts.initial, overrides: { ...(opts.initial?.overrides ?? {}) } };
    this.load();
  }

  /** Read the state file if present; missing or corrupt files keep current state. */
  load(): SwitchState {
    if (!existsSync(this.path)) return this.snapshot();
    let raw: string;
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch {
      return this.snapshot();
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const overrides: Partial<Record<TaskType, ModelId>> = {};
      if (typeof parsed.overrides === 'object' && parsed.overrides !== null) {
        for (const [k, v] of Object.entries(parsed.overrides as Record<string, unknown>)) {
          if ((TASK_TYPES as readonly string[]).includes(k) && isModelId(v)) {
            overrides[k as TaskType] = v;
          }
        }
      }
      this.state = {
        autoPilot: typeof parsed.autoPilot === 'boolean' ? parsed.autoPilot : DEFAULT_STATE.autoPilot,
        stickyDefault: isModelId(parsed.stickyDefault) ? (parsed.stickyDefault as ModelId) : null,
        overrides
      };
      return this.snapshot();
    } catch {
      return this.snapshot();
    }
  }

  /** Atomic save: write to a temp file then rename over the target. */
  save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.path);
  }

  /** Deep copy of the current state. */
  snapshot(): SwitchState {
    return {
      autoPilot: this.state.autoPilot,
      stickyDefault: this.state.stickyDefault,
      overrides: { ...this.state.overrides }
    };
  }

  /** Set (or replace) the override for a task type. Persists immediately. */
  setOverride(taskType: TaskType, modelId: ModelId): void {
    if (!(TASK_TYPES as readonly string[]).includes(taskType)) {
      throw new Error(`Unknown task type "${taskType}"`);
    }
    if (!isModelId(modelId)) {
      throw new Error(`modelId must be "provider/model", got "${modelId}"`);
    }
    this.state.overrides[taskType] = modelId;
    this.save();
  }

  /** Remove the override for a task type. Persists immediately. */
  clearOverride(taskType: TaskType): void {
    delete this.state.overrides[taskType];
    this.save();
  }

  /** Set the sticky default (null clears it). Persists immediately. */
  setStickyDefault(modelId: ModelId | null): void {
    if (modelId !== null && !isModelId(modelId)) {
      throw new Error(`modelId must be "provider/model", got "${modelId}"`);
    }
    this.state.stickyDefault = modelId;
    this.save();
  }

  /** Toggle auto-pilot mode. Persists immediately. */
  setAutoPilot(on: boolean): void {
    this.state.autoPilot = on;
    this.save();
  }

  /**
   * Resolve the effective model for a task type: override wins, then the
   * sticky default, then auto-pilot (the router decides), then nothing.
   */
  resolve(taskType: TaskType): ResolvedSwitch {
    const override = this.state.overrides[taskType];
    if (override != null) return { taskType, modelId: override, source: 'override' };
    if (this.state.stickyDefault != null) {
      return { taskType, modelId: this.state.stickyDefault, source: 'sticky' };
    }
    if (this.state.autoPilot) return { taskType, modelId: null, source: 'autopilot' };
    return { taskType, modelId: null, source: 'none' };
  }
}

export function createSwitchStore(path: string, opts: SwitchStoreOptions = {}): SwitchStore {
  return new SwitchStore(path, opts);
}