import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSwitchStore, parseModelId, SwitchStore } from '../src/index.js';

function tempStatePath(name: string): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'shortlist-switch-'));
  return { path: join(dir, `${name}.json`), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('SwitchStore', () => {
  it('writes and reads back a per-task override', () => {
    const { path, cleanup } = tempStatePath('override');
    try {
      const store = createSwitchStore(path);
      store.setOverride('refactor', 'anthropic/claude-sonnet-4');

      // A brand-new store instance reads the persisted override back.
      const reopened = new SwitchStore(path);
      expect(reopened.snapshot().overrides.refactor).toBe('anthropic/claude-sonnet-4');
      expect(reopened.resolve('refactor')).toEqual({
        taskType: 'refactor',
        modelId: 'anthropic/claude-sonnet-4',
        source: 'override'
      });
      // The file on disk is valid JSON with the override in it.
      const onDisk = JSON.parse(readFileSync(path, 'utf8'));
      expect(onDisk.overrides.refactor).toBe('anthropic/claude-sonnet-4');
    } finally {
      cleanup();
    }
  });

  it('override wins over sticky default and auto-pilot', () => {
    const { path, cleanup } = tempStatePath('precedence');
    try {
      const store = createSwitchStore(path);
      store.setStickyDefault('openai/gpt-4o');
      store.setOverride('docs', 'google/gemini-2.0-flash');

      expect(store.resolve('docs').source).toBe('override');
      expect(store.resolve('docs').modelId).toBe('google/gemini-2.0-flash');
      // Other tasks fall through to the sticky default.
      expect(store.resolve('tests')).toEqual({
        taskType: 'tests',
        modelId: 'openai/gpt-4o',
        source: 'sticky'
      });
    } finally {
      cleanup();
    }
  });

  it('sticky default applies when no override exists', () => {
    const { path, cleanup } = tempStatePath('sticky');
    try {
      const store = createSwitchStore(path);
      store.setStickyDefault('openai/gpt-4o');
      expect(store.resolve('bugfix')).toEqual({
        taskType: 'bugfix',
        modelId: 'openai/gpt-4o',
        source: 'sticky'
      });
      store.setStickyDefault(null);
      expect(store.resolve('bugfix').modelId).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('auto-pilot mode defers to the router; off mode resolves to none', () => {
    const { path, cleanup } = tempStatePath('autopilot');
    try {
      const store = createSwitchStore(path);
      // Default is auto-pilot on.
      expect(store.snapshot().autoPilot).toBe(true);
      expect(store.resolve('chat')).toEqual({ taskType: 'chat', modelId: null, source: 'autopilot' });

      store.setAutoPilot(false);
      expect(store.resolve('chat')).toEqual({ taskType: 'chat', modelId: null, source: 'none' });

      // Persisted across instances.
      const reopened = new SwitchStore(path);
      expect(reopened.snapshot().autoPilot).toBe(false);
      expect(reopened.resolve('chat').source).toBe('none');
    } finally {
      cleanup();
    }
  });

  it('clearOverride removes the entry and persists', () => {
    const { path, cleanup } = tempStatePath('clear');
    try {
      const store = createSwitchStore(path);
      store.setOverride('codegen', 'mistral/mistral-large');
      store.clearOverride('codegen');
      const reopened = new SwitchStore(path);
      expect(reopened.snapshot().overrides.codegen).toBeUndefined();
      expect(reopened.resolve('codegen').source).toBe('autopilot');
    } finally {
      cleanup();
    }
  });

  it('rejects malformed model ids and unknown task types', () => {
    const { path, cleanup } = tempStatePath('invalid');
    try {
      const store = createSwitchStore(path);
      expect(() => store.setOverride('refactor', 'no-slash')).toThrow(/provider\/model/);
      expect(() => store.setOverride('refactor', 'openai/')).toThrow(/provider\/model/);
      expect(() => store.setOverride('bogus' as never, 'openai/gpt-4o')).toThrow(/Unknown task type/);
      expect(() => store.setStickyDefault('bad-id')).toThrow(/provider\/model/);
    } finally {
      cleanup();
    }
  });

  it('corrupt state file falls back to defaults instead of throwing', () => {
    const { path, cleanup } = tempStatePath('corrupt');
    try {
      const store = createSwitchStore(path);
      store.setOverride('refactor', 'openai/gpt-4o');
      // Simulate corruption.
      writeFileSync(path, '{ not json', 'utf8');
      const reopened = new SwitchStore(path);
      expect(reopened.snapshot()).toEqual({ autoPilot: true, stickyDefault: null, overrides: {} });
    } finally {
      cleanup();
    }
  });

  it('drops unknown task types and bad ids when loading', () => {
    const { path, cleanup } = tempStatePath('partial');
    try {
      writeFileSync(
        path,
        JSON.stringify({
          autoPilot: false,
          stickyDefault: 'openai/gpt-4o',
          overrides: { refactor: 'anthropic/claude-sonnet-4', bogus: 'x/y', tests: 'no-slash' }
        }),
        'utf8'
      );
      const reopened = new SwitchStore(path);
      const snap = reopened.snapshot();
      expect(snap.overrides).toEqual({ refactor: 'anthropic/claude-sonnet-4' });
      expect(snap.stickyDefault).toBe('openai/gpt-4o');
      expect(snap.autoPilot).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('parseModelId splits provider and model', () => {
    expect(parseModelId('openai/gpt-4o')).toEqual({ provider: 'openai', model: 'gpt-4o' });
    expect(parseModelId('no-slash')).toBeNull();
    expect(parseModelId('openai/')).toBeNull();
  });
});