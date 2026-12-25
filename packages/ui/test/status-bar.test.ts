import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createDecisionApi,
  createSwitchStore,
  parseRunEvent,
  type RunEvent
} from '@shortlist/core';
import { defineShortlistStatusBar, ShortlistStatusBar } from '../src/status-bar.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesPath = join(here, '..', '..', 'core', 'test', 'fixtures', 'events.json');

let events: RunEvent[];

beforeAll(() => {
  const raw = JSON.parse(readFileSync(fixturesPath, 'utf8')) as unknown[];
  events = raw.map(parseRunEvent);
});

function mount(tmpDir: string, opts: { taskType?: 'refactor' | 'bugfix' | 'tests' } = {}) {
  const api = createDecisionApi(events);
  const switchStore = createSwitchStore(join(tmpDir, 'state.json'));
  defineShortlistStatusBar();
  const el = document.createElement('shortlist-status-bar') as ShortlistStatusBar;
  el.configure({ api, switchStore, taskType: opts.taskType ?? 'refactor' });
  document.body.appendChild(el);
  return { el, api, switchStore };
}

function entries(el: ShortlistStatusBar): HTMLElement[] {
  const root = el.shadowRoot!;
  return [...root.querySelectorAll<HTMLButtonElement>('button.entry')];
}

describe('shortlist-status-bar', () => {
  it('registers as a custom element and renders ranked entries on connect', () => {
    defineShortlistStatusBar();
    expect(customElements.get('shortlist-status-bar')).toBe(ShortlistStatusBar);
    const el = document.createElement('shortlist-status-bar') as ShortlistStatusBar;
    el.configure({ api: createDecisionApi(events) });
    document.body.appendChild(el);

    const root = el.shadowRoot!;
    expect(root).toBeTruthy();
    const buttons = entries(el);
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.length).toBeLessThanOrEqual(3);

    // Entries must be ordered by the core ranking and carry evidence counts.
    const ranked = createDecisionApi(events).rank('refactor').slice(0, 3);
    buttons.forEach((btn, i) => {
      expect(btn.dataset.modelId).toBe(`${ranked[i]!.provider}/${ranked[i]!.model}`);
      expect(btn.querySelector('.evidence')!.textContent).toMatch(/run(s)? · (provisional|confirmed)/);
    });
    document.body.removeChild(el);
  });

  it('marks the top pick as active and provisional rows with dashed styling', () => {
    defineShortlistStatusBar();
    const el = document.createElement('shortlist-status-bar') as ShortlistStatusBar;
    el.configure({ api: createDecisionApi(events), taskType: 'refactor' });
    document.body.appendChild(el);

    const buttons = entries(el);
    const active = buttons.filter((b) => b.classList.contains('active'));
    expect(active.length).toBe(1);
    expect(active[0]!.dataset.modelId).toBe(buttons[0]!.dataset.modelId);

    const provisional = buttons.filter((b) => b.classList.contains('provisional'));
    // Fixture corpus is small, so the top rows are provisional — at least one must be.
    expect(provisional.length).toBeGreaterThan(0);
    document.body.removeChild(el);
  });

  it('switches on click: persists the override and fires shortlist-switch', () => {
    const tmp = join(
      tmpdir(),
      `shortlist-ui-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    const { el, switchStore } = mount(tmp, { taskType: 'refactor' });

    const seen: unknown[] = [];
    el.addEventListener('shortlist-switch', (e) => seen.push((e as CustomEvent).detail));

    const buttons = entries(el);
    const target = buttons[1]!; // click the runner-up
    const targetId = target.dataset.modelId!;
    target.click();

    // Override persisted through the core SwitchStore.
    const resolved = switchStore.resolve('refactor');
    expect(resolved.modelId).toBe(targetId);
    expect(resolved.source).toBe('override');

    // Event detail carries the switch info.
    expect(seen).toHaveLength(1);
    const detail = seen[0] as { taskType: string; modelId: string; alreadyActive: boolean };
    expect(detail.taskType).toBe('refactor');
    expect(detail.modelId).toBe(targetId);
    expect(detail.alreadyActive).toBe(false);

    // Re-render marks the clicked entry active.
    const active = entries(el).filter((b) => b.classList.contains('active'));
    expect(active).toHaveLength(1);
    expect(active[0]!.dataset.modelId).toBe(targetId);

    document.body.removeChild(el);
  });

  it('clicking the already-active entry reports alreadyActive and stays idempotent', () => {
    const tmp = join(
      tmpdir(),
      `shortlist-ui-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    const { el, switchStore } = mount(tmp, { taskType: 'bugfix' });

    const seen: Array<{ alreadyActive: boolean; modelId: string }> = [];
    el.addEventListener('shortlist-switch', (e) => seen.push((e as CustomEvent).detail));

    const first = entries(el)[0]!;
    const firstId = first.dataset.modelId!;
    first.click(); // becomes the override
    const second = entries(el)[0]!;
    second.click(); // clicks the same entry again

    expect(seen).toHaveLength(2);
    expect(seen[0]!.alreadyActive).toBe(true); // top pick is active by default
    expect(seen[1]!.alreadyActive).toBe(true);
    expect(switchStore.resolve('bugfix').modelId).toBe(firstId);

    document.body.removeChild(el);
  });

  it('renders an empty-state message when the task type has no runs', () => {
    defineShortlistStatusBar();
    const el = document.createElement('shortlist-status-bar') as ShortlistStatusBar;
    el.configure({ api: createDecisionApi([]), taskType: 'docs' });
    document.body.appendChild(el);

    expect(entries(el)).toHaveLength(0);
    expect(el.shadowRoot!.querySelector('.empty')!.textContent).toMatch(/docs/);
    document.body.removeChild(el);
  });

  it('respects maxEntries and budget via the core pick()', () => {
    defineShortlistStatusBar();
    const api = createDecisionApi(events);
    const el = document.createElement('shortlist-status-bar') as ShortlistStatusBar;
    el.configure({ api, taskType: 'refactor', maxEntries: 2, budget: { maxLatencyMs: 100000 } });
    document.body.appendChild(el);

    expect(entries(el)).toHaveLength(2);
    expect(el.shortlist()).toHaveLength(2);
    expect(el.currentPick().pick).toBeTruthy();
    document.body.removeChild(el);
  });

  it('refresh() re-renders after the corpus changes', () => {
    const tmp = join(
      tmpdir(),
      `shortlist-ui-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    const { el } = mount(tmp, { taskType: 'tests' });
    const before = entries(el).map((b) => b.dataset.modelId);

    // Add runs that make a new model the leader for 'tests'.
    const extra: RunEvent[] = Array.from({ length: 12 }, (_, i) => ({
      taskType: 'tests' as const,
      provider: 'local',
      model: 'qwen-fast',
      tokensIn: 500,
      tokensOut: 500,
      costUsd: 0.001,
      latencyMs: 300,
      status: 'ok' as const,
      failureReason: null,
      ts: new Date(Date.parse('2026-12-20T00:00:00Z') + i * 60000).toISOString()
    }));
    el.configure({ api: createDecisionApi([...events, ...extra]), taskType: 'tests' });
    el.refresh();

    const after = entries(el).map((b) => b.dataset.modelId);
    expect(after[0]).toBe('local/qwen-fast');
    expect(after).not.toEqual(before);
    document.body.removeChild(el);
  });
});