import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShortlistService, resolvePaths } from '../src/shortlist.js';
import { TASK_TYPES, type RunEvent } from '@shortlist/core';

function event(partial: Partial<RunEvent> & { taskType: RunEvent['taskType']; provider: string; model: string }): RunEvent {
  return {
    tokensIn: 1000,
    tokensOut: 500,
    costUsd: 0.01,
    latencyMs: 1000,
    status: 'ok',
    failureReason: null,
    ts: '2026-12-01T00:00:00.000Z',
    ...partial
  };
}

describe('ShortlistService (pure wrapper over the core)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shortlist-vscode-'));
    mkdirSync(join(dir, '.shortlist'), { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('resolvePaths defaults under <root>/.shortlist/', () => {
    const p = resolvePaths({ workspaceRoot: '/w' });
    expect(p.logPath).toBe(join('/w', '.shortlist', 'runs.jsonl'));
    expect(p.statePath).toBe(join('/w', '.shortlist', 'state.json'));
  });

  it('ranks and picks from the persisted run log', () => {
    const log = join(dir, '.shortlist', 'runs.jsonl');
    writeFileSync(
      log,
      [
        event({ taskType: 'refactor', provider: 'openai', model: 'gpt-4o' }),
        event({ taskType: 'refactor', provider: 'openai', model: 'gpt-4o' }),
        event({ taskType: 'refactor', provider: 'google', model: 'gemini-2.0-flash', status: 'error', failureReason: 'timeout', latencyMs: 9000 })
      ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    const svc = new ShortlistService({ workspaceRoot: dir });
    const rows = svc.rank();
    expect(rows.length).toBe(2);
    expect(rows[0]!.provider).toBe('openai');
    expect(rows[0]!.evidence).toBe(2);

    const pick = svc.pick();
    expect(pick.pick).not.toBeNull();
    expect(`${pick.pick!.provider}/${pick.pick!.model}`).toBe('openai/gpt-4o');

    const label = svc.statusLabel();
    expect(label.text).toContain('openai/gpt-4o');
    expect(label.modelId).toBe('openai/gpt-4o');
  });

  it('logRun appends to the log and refreshes the ranking', () => {
    const svc = new ShortlistService({ workspaceRoot: dir });
    expect(svc.rank()).toHaveLength(0);
    svc.logRun(event({ taskType: 'bugfix', provider: 'anthropic', model: 'claude-sonnet-4' }));
    expect(svc.allEvents()).toHaveLength(1);
    const bugfix = svc.decisionApi().rank('bugfix');
    expect(bugfix).toHaveLength(1);
    // The default task type is refactor, so its ranking stays empty.
    expect(svc.rank()).toHaveLength(0);
  });

  it('switchTo persists an override and the status label reflects it', () => {
    const svc = new ShortlistService({ workspaceRoot: dir });
    svc.logRun(event({ taskType: 'refactor', provider: 'openai', model: 'gpt-4o' }));
    svc.logRun(event({ taskType: 'refactor', provider: 'google', model: 'gemini-2.0-flash' }));

    const before = svc.statusLabel();
    expect(before.modelId).toBe('openai/gpt-4o');

    const after = svc.switchTo('google/gemini-2.0-flash');
    expect(after.modelId).toBe('google/gemini-2.0-flash');
    expect(after.text).toContain('google/gemini-2.0-flash');

    // The override survives a fresh service over the same workspace.
    const svc2 = new ShortlistService({ workspaceRoot: dir });
    expect(svc2.effectiveModelId()).toBe('google/gemini-2.0-flash');
    expect(svc2.switches().resolve('refactor').source).toBe('override');

    svc2.clearSwitch();
    expect(svc2.effectiveModelId()).toBe('openai/gpt-4o');
  });

  it('auto-pilot toggle persists and falls back to the router pick', () => {
    const svc = new ShortlistService({ workspaceRoot: dir });
    svc.logRun(event({ taskType: 'refactor', provider: 'openai', model: 'gpt-4o' }));
    svc.setAutoPilot(false);
    expect(svc.switches().snapshot().autoPilot).toBe(false);
    expect(svc.effectiveModelId()).toBe('openai/gpt-4o'); // still the pick
    svc.setAutoPilot(true);
    expect(svc.switches().snapshot().autoPilot).toBe(true);
  });

  it('status label is provisional below the evidence threshold', () => {
    const svc = new ShortlistService({ workspaceRoot: dir });
    svc.logRun(event({ taskType: 'refactor', provider: 'openai', model: 'gpt-4o' }));
    const label = svc.statusLabel();
    expect(label.provisional).toBe(true);
    expect(label.text).toContain('provisional');
  });

  it('empty workspace yields a no-runs label', () => {
    const svc = new ShortlistService({ workspaceRoot: dir });
    const label = svc.statusLabel();
    expect(label.modelId).toBeNull();
    expect(label.text).toContain('no runs');
  });

  it('exposes all core task types', () => {
    const svc = new ShortlistService({ workspaceRoot: dir });
    expect(svc.taskTypes()).toEqual(TASK_TYPES);
  });
});