import { describe, it, expect, vi } from 'vitest';
import { dashboardHtml } from '../src/extension.js';
import { ShortlistService } from '../src/shortlist.js';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunEvent } from '@shortlist/core';

// The extension entry imports the `vscode` module, which only exists inside
// the editor; stub it so dashboardHtml (a pure function) stays testable.
vi.mock('vscode', () => ({
  window: {
    createStatusBarItem: () => ({ show: () => {}, dispose: () => {} }),
    createWebviewPanel: () => ({ webview: {}, onDidDispose: () => {} }),
    showQuickPick: async () => undefined,
    showErrorMessage: () => {},
    showInformationMessage: () => {},
    setStatusBarMessage: () => {}
  },
  StatusBarAlignment: { Left: 1 },
  ViewColumn: { Two: 2 },
  commands: { registerCommand: () => ({ dispose: () => {} }) },
  workspace: {
    workspaceFolders: undefined,
    createFileSystemWatcher: () => ({
      onDidChange: () => {},
      onDidCreate: () => {},
      dispose: () => {}
    })
  },
  RelativePattern: class {
    constructor(_base: string, _pattern: string) {}
  }
}));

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

describe('dashboardHtml (webview content)', () => {
  it('renders the ranked table with evidence and confidence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shortlist-html-'));
    try {
      mkdirSync(join(dir, '.shortlist'), { recursive: true });
      const log = join(dir, '.shortlist', 'runs.jsonl');
      writeFileSync(
        log,
        [
          event({ taskType: 'refactor', provider: 'openai', model: 'gpt-4o' }),
          event({ taskType: 'refactor', provider: 'openai', model: 'gpt-4o' }),
          event({ taskType: 'refactor', provider: 'google', model: 'gemini-2.0-flash' })
        ]
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n',
        'utf8'
      );
      const svc = new ShortlistService({ workspaceRoot: dir });
      const html = dashboardHtml(svc);
      expect(html).toContain('Shortlist — refactor');
      expect(html).toContain('openai/gpt-4o');
      expect(html).toContain('google/gemini-2.0-flash');
      expect(html).toContain('provisional');
      expect(html).toContain('<table>');
      expect(html).toContain('Evidence');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders the empty state when there are no runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shortlist-html-empty-'));
    try {
      const svc = new ShortlistService({ workspaceRoot: dir });
      const html = dashboardHtml(svc);
      expect(html).toContain('No runs recorded');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});