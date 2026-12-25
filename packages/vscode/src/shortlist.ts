import {
  DecisionApi,
  JsonlStore,
  SwitchStore,
  TASK_TYPES,
  createDecisionApi,
  createSwitchStore,
  type Budget,
  type PickResult,
  type RankedRow,
  type RunEvent,
  type TaskType
} from '@shortlist/core';
import { join } from 'node:path';

/**
 * Pure Shortlist service: the whole extension logic minus VS Code.
 *
 * Wraps the unchanged core (JsonlStore, DecisionApi, SwitchStore) with the
 * small glue the UI needs — workspace paths, refresh, and a status-bar
 * label. No DOM, no `vscode` imports, so it is unit-testable in plain node
 * and reusable by any other wrapper (Neovim, TUI, MCP).
 */

export interface ShortlistPaths {
  /** Directory holding `.shortlist/` data files. */
  workspaceRoot: string;
  /** Run-log file (JSONL). */
  logPath: string;
  /** Switch-state file (JSON). */
  statePath: string;
}

export interface ShortlistServiceOptions {
  /** Workspace root; defaults the log/state paths under `<root>/.shortlist/`. */
  workspaceRoot?: string;
  /** Explicit log path (overrides the workspaceRoot default). */
  logPath?: string;
  /** Explicit state path (overrides the workspaceRoot default). */
  statePath?: string;
  /** Task type the status bar ranks and switches on. Default 'refactor'. */
  taskType?: TaskType;
  /** Budget forwarded to DecisionApi.pick(). */
  budget?: Budget;
}

export interface StatusLabel {
  /** Text shown in the status bar. */
  text: string;
  /** Tooltip with the full pick reason. */
  tooltip: string;
  /** True when the pick is backed by less than the evidence threshold. */
  provisional: boolean;
  /** The picked model id (`provider/model`) or null when nothing fits. */
  modelId: string | null;
}

const DEFAULT_TASK: TaskType = 'refactor';

export function resolvePaths(opts: ShortlistServiceOptions = {}): ShortlistPaths {
  const root = opts.workspaceRoot ?? process.cwd();
  return {
    workspaceRoot: root,
    logPath: opts.logPath ?? join(root, '.shortlist', 'runs.jsonl'),
    statePath: opts.statePath ?? join(root, '.shortlist', 'state.json')
  };
}

export class ShortlistService {
  readonly paths: ShortlistPaths;
  readonly taskType: TaskType;
  readonly budget: Budget;

  private readonly store: JsonlStore;
  private readonly switchStore: SwitchStore;
  private events: RunEvent[] = [];
  private api: DecisionApi;

  constructor(opts: ShortlistServiceOptions = {}) {
    this.paths = resolvePaths(opts);
    this.taskType = opts.taskType ?? DEFAULT_TASK;
    this.budget = opts.budget ?? {};
    this.store = new JsonlStore(this.paths.logPath);
    this.switchStore = createSwitchStore(this.paths.statePath);
    this.events = this.store.readAll().events;
    this.api = createDecisionApi(this.events);
  }

  /** Re-read the run log and rebuild the decision API. */
  refresh(): void {
    this.events = this.store.readAll().events;
    this.api = createDecisionApi(this.events);
  }

  /** Append a run event to the log and refresh. */
  logRun(event: RunEvent): RunEvent {
    const saved = this.store.append(event);
    this.refresh();
    return saved;
  }

  /** The underlying decision API (rank / pick / explain). */
  decisionApi(): DecisionApi {
    return this.api;
  }

  /** The persisted switch store (overrides, sticky default, auto-pilot). */
  switches(): SwitchStore {
    return this.switchStore;
  }

  /** All recorded run events (fresh copy). */
  allEvents(): RunEvent[] {
    return [...this.events];
  }

  /** Ranked rows for the configured task type. */
  rank(): RankedRow[] {
    return this.api.rank(this.taskType);
  }

  /** The budget-aware pick for the configured task type. */
  pick(): PickResult {
    return this.api.pick(this.taskType, this.budget);
  }

  /**
   * Resolve the effective model for the configured task type: override wins,
   * then sticky default, then the router's pick (auto-pilot).
   */
  effectiveModelId(): string | null {
    const resolved = this.switchStore.resolve(this.taskType);
    if (resolved.modelId != null) return resolved.modelId;
    const pick = this.pick();
    return pick.pick ? `${pick.pick.provider}/${pick.pick.model}` : null;
  }

  /** The status-bar label: effective model plus a provisional marker. */
  statusLabel(): StatusLabel {
    const modelId = this.effectiveModelId();
    const pick = this.pick();
    if (modelId == null) {
      return {
        text: '$(sparkle) shortlist: no runs',
        tooltip: pick.reason,
        provisional: true,
        modelId: null
      };
    }
    const provisional = pick.provisional;
    return {
      text: `$(sparkle) shortlist: ${modelId}${provisional ? ' (provisional)' : ''}`,
      tooltip: pick.reason,
      provisional,
      modelId
    };
  }

  /**
   * One-click switch: persist an override for the configured task type.
   * Returns the resolved label after the switch.
   */
  switchTo(modelId: string): StatusLabel {
    this.switchStore.setOverride(this.taskType, modelId);
    return this.statusLabel();
  }

  /** Clear the override for the configured task type. */
  clearSwitch(): StatusLabel {
    this.switchStore.clearOverride(this.taskType);
    return this.statusLabel();
  }

  /** Toggle auto-pilot mode. */
  setAutoPilot(on: boolean): StatusLabel {
    this.switchStore.setAutoPilot(on);
    return this.statusLabel();
  }

  /** All known task types (from the core schema). */
  taskTypes(): readonly TaskType[] {
    return TASK_TYPES;
  }
}