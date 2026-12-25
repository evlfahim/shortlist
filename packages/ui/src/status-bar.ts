import {
  DecisionApi,
  SwitchStore,
  TASK_TYPES,
  type Budget,
  type PickResult,
  type RankedRow,
  type TaskType
} from '@shortlist/core';

export interface ShortlistStatusBarOptions {
  /** The decision API used for ranking and picking. Required. */
  api: DecisionApi;
  /** Optional switch store; when present, clicks persist overrides to it. */
  switchStore?: SwitchStore;
  /** Task type the component ranks and switches on. Defaults to 'refactor'. */
  taskType?: TaskType;
  /** Optional budget forwarded to api.pick(). */
  budget?: Budget;
  /** Maximum number of shortlist entries rendered. Defaults to 3. */
  maxEntries?: number;
}

export interface ShortlistSwitchEvent {
  taskType: TaskType;
  modelId: string;
  provider: string;
  model: string;
  /** True when the click landed on the current pick (idempotent switch). */
  alreadyActive: boolean;
}

const DEFAULT_TASK: TaskType = 'refactor';
const DEFAULT_MAX_ENTRIES = 3;

/**
 * Framework-free status-bar web component (`<shortlist-status-bar>`).
 *
 * Renders the ranked shortlist for one task type using only the core API
 * (DecisionApi.rank / pick, SwitchStore.resolve / setOverride) and switches
 * the active model on click. No DOM libraries, no framework, no vendor
 * claims — every entry shows its evidence count and confidence.
 */
export class ShortlistStatusBar extends HTMLElement {
  private api!: DecisionApi;
  private switchStore: SwitchStore | null = null;
  private taskType: TaskType = DEFAULT_TASK;
  private budget: Budget = {};
  private maxEntries = DEFAULT_MAX_ENTRIES;
  private configured = false;
  private shadow: ShadowRoot | null = null;

  /** Configure the component before first render (all calls are chainable). */
  configure(opts: ShortlistStatusBarOptions): this {
    this.api = opts.api;
    this.switchStore = opts.switchStore ?? null;
    this.taskType = opts.taskType ?? DEFAULT_TASK;
    this.budget = opts.budget ?? {};
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.configured = true;
    return this;
  }

  /** The task type currently ranked. */
  get activeTaskType(): TaskType {
    return this.taskType;
  }

  /** Re-render from the core API. Safe to call any time. */
  refresh(): void {
    if (this.shadow) this.render();
  }

  connectedCallback(): void {
    if (!this.shadow) {
      this.shadow = this.attachShadow({ mode: 'open' });
    }
    this.render();
  }

  disconnectedCallback(): void {
    // Keep the shadow root so refresh() after reconnect still works.
  }

  /** The scored rows behind the current render (top `maxEntries`). */
  shortlist(): RankedRow[] {
    return this.api.rank(this.taskType).slice(0, this.maxEntries);
  }

  /** The pick the component would switch to on click. */
  currentPick(): PickResult {
    return this.api.pick(this.taskType, this.budget);
  }

  private render(): void {
    if (!this.shadow) return;
    const rows = this.api.rank(this.taskType).slice(0, this.maxEntries);
    const pick = this.currentPick();
    const resolved = this.switchStore ? this.switchStore.resolve(this.taskType) : null;
    // The active entry is the pick the router would make (or the persisted
    // override/sticky); when the store resolves to 'autopilot' with no pick,
    // the top-ranked row is the default.
    const activeId =
      resolved?.modelId ??
      (pick.pick ? `${pick.pick.provider}/${pick.pick.model}` : null) ??
      (rows[0] ? `${rows[0].provider}/${rows[0].model}` : null);

    const root = this.shadow;
    root.innerHTML = '';

    const style = document.createElement('style');
    style.textContent = `
      :host { display: inline-block; font: 12px/1.4 system-ui, sans-serif; }
      .bar { display: inline-flex; align-items: center; gap: 6px; }
      .task { opacity: 0.7; }
      .entry {
        display: inline-flex; align-items: center; gap: 4px;
        border: 1px solid currentColor; border-radius: 10px;
        padding: 2px 8px; cursor: pointer; background: transparent;
        color: inherit; font: inherit;
      }
      .entry:hover { background: rgba(127,127,127,0.15); }
      .entry.active { font-weight: 600; }
      .entry.provisional { border-style: dashed; opacity: 0.85; }
      .evidence { opacity: 0.6; font-size: 10px; }
      .empty { opacity: 0.6; font-style: italic; }
    `;
    root.appendChild(style);

    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('part', 'bar');

    const task = document.createElement('span');
    task.className = 'task';
    task.textContent = `shortlist:${this.taskType}`;
    bar.appendChild(task);

    if (rows.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'empty';
      empty.textContent = pick.reason;
      bar.appendChild(empty);
    }

    rows.forEach((row, i) => {
      const id = `${row.provider}/${row.model}`;
      const btn = document.createElement('button');
      btn.className = 'entry';
      btn.dataset.index = String(i);
      btn.dataset.modelId = id;
      btn.setAttribute('type', 'button');
      btn.setAttribute('title', row.provider + '/' + row.model);
      if (activeId === id) btn.classList.add('active');
      if (row.provisional) btn.classList.add('provisional');

      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = id;
      btn.appendChild(label);

      const evidence = document.createElement('span');
      evidence.className = 'evidence';
      evidence.textContent = `${row.evidence} run${row.evidence === 1 ? '' : 's'} · ${row.confidence}`;
      btn.appendChild(evidence);

      btn.addEventListener('click', () => this.onEntryClick(row));
      bar.appendChild(btn);
    });

    root.appendChild(bar);
  }

  private onEntryClick(row: RankedRow): void {
    const modelId = `${row.provider}/${row.model}`;
    const pick = this.currentPick();
    const resolved = this.switchStore ? this.switchStore.resolve(this.taskType) : null;
    const rows = this.shortlist();
    const activeId =
      resolved?.modelId ??
      (pick.pick ? `${pick.pick.provider}/${pick.pick.model}` : null) ??
      (rows[0] ? `${rows[0].provider}/${rows[0].model}` : null);

    if (this.switchStore) {
      this.switchStore.setOverride(this.taskType, modelId);
    }

    const event: ShortlistSwitchEvent = {
      taskType: this.taskType,
      modelId,
      provider: row.provider,
      model: row.model,
      alreadyActive: activeId === modelId
    };
    this.dispatchEvent(new CustomEvent<ShortlistSwitchEvent>('shortlist-switch', {
      bubbles: true,
      composed: true,
      detail: event
    }));

    this.render();
  }
}

/** Register the component (idempotent). Returns the tag name. */
export function defineShortlistStatusBar(tag = 'shortlist-status-bar'): string {
  if (typeof customElements !== 'undefined' && !customElements.get(tag)) {
    customElements.define(tag, ShortlistStatusBar);
  }
  return tag;
}

export { TASK_TYPES };