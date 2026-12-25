import * as vscode from 'vscode';
import { runCli, TASK_TYPES, type TaskType } from '@shortlist/core';
import { ShortlistService } from './shortlist.js';

export const VSCODE_VERSION = '0.1.0';

const DASHBOARD_VIEW = 'shortlist.dashboard';

/**
 * Thin VS Code adapter over the unchanged core. Adds no ranking logic:
 * - a StatusBarItem bound to ShortlistService.statusLabel() (one-click switch)
 * - a webview hosting the same dashboard data as packages/ui
 * - command-palette commands that shell out to the core CLI via runCli()
 */

function isTaskType(v: string): v is TaskType {
  return (TASK_TYPES as readonly string[]).includes(v);
}

/** Build the webview HTML from the service (pure string, testable). */
export function dashboardHtml(service: ShortlistService): string {
  const rows = service.rank();
  const pick = service.pick();
  const fmtUsd = (n: number) => '$' + n.toFixed(4);
  const fmtMs = (n: number) => Math.round(n) + 'ms';
  const table = rows.length
    ? `<table><tr><th>#</th><th>Provider/Model</th><th>Score</th><th>Wilson</th><th>EWMA latency</th><th>$/1k tokens</th><th>Evidence</th><th>Confidence</th></tr>` +
      rows
        .map(
          (r, i) =>
            `<tr><td>${i + 1}</td><td>${r.provider}/${r.model}</td><td>${r.score.toFixed(4)}</td>` +
            `<td>${r.wilsonLower.toFixed(4)}</td><td>${fmtMs(r.ewmaLatencyMs)}</td>` +
            `<td>${fmtUsd(r.costPer1kTokens)}</td><td>${r.evidence}</td><td>${r.confidence}</td></tr>`
        )
        .join('') +
      '</table>'
    : '<p class="muted">No runs recorded for this task type.</p>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 1rem; }
  h1 { font-size: 1.2rem; }
  table { border-collapse: collapse; width: 100%; margin: .5rem 0 1rem; }
  th, td { text-align: left; padding: .3rem .5rem; border-bottom: 1px solid #8883; }
  .provisional { color: #b58900; font-style: italic; }
  .confirmed { color: #2aa198; }
  .muted { opacity: .7; font-size: .85rem; }
  .reason { font-size: .85rem; }
</style>
</head>
<body>
<h1>Shortlist — ${service.taskType}</h1>
<p class="reason">${pick.reason}</p>
${table}
<p class="muted">Ranked on your own logged runs (.shortlist/runs.jsonl). Open the full dashboard with <code>npm run dashboard</code>.</p>
</body>
</html>`;
}

export interface ExtensionApi {
  activate(): { ok: boolean; version: string };
  deactivate(): void;
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? context.extensionPath;
  const service = new ShortlistService({ workspaceRoot: root });

  // --- status bar item bound to the core pick -------------------------------
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  item.command = DASHBOARD_VIEW;
  const updateStatusBar = (): void => {
    const label = service.statusLabel();
    item.text = label.text;
    item.tooltip = label.tooltip;
  };
  updateStatusBar();
  item.show();

  // --- webview dashboard -----------------------------------------------------
  const openDashboard = (): void => {
    const panel = vscode.window.createWebviewPanel(DASHBOARD_VIEW, 'Shortlist', vscode.ViewColumn.Two, {});
    panel.webview.html = dashboardHtml(service);
    panel.onDidDispose(() => panel.dispose());
  };

  // --- palette commands -------------------------------------------------------
  const runCliCommand = (args: string[]): void => {
    const result = runCli(args, { cwd: service.paths.workspaceRoot });
    const out = [...result.stdout, ...result.stderr].join('\n');
    if (!result.ok) vscode.window.showErrorMessage(`shortlist ${args.join(' ')}: ${result.stderr.join('\n')}`);
    else if (out.trim()) vscode.window.showInformationMessage(out.split('\n').slice(0, 4).join('\n'));
    service.refresh();
    updateStatusBar();
  };

  const subscriptions: vscode.Disposable[] = [];

  subscriptions.push(
    vscode.commands.registerCommand('shortlist.showDashboard', openDashboard),
    vscode.commands.registerCommand('shortlist.switch', async () => {
      const rows = service.rank();
      if (rows.length === 0) {
        vscode.window.showInformationMessage('Shortlist: no runs recorded yet — log one with `shortlist log`.');
        return;
      }
      const chosen = await vscode.window.showQuickPick(
        rows.map((r) => ({
          label: `${r.provider}/${r.model}`,
          description: `${r.evidence} runs · ${r.confidence}`,
          detail: `score ${r.score.toFixed(4)}`
        })),
        { title: `Switch model for "${service.taskType}"`, placeHolder: 'Ranked on your own runs' }
      );
      if (chosen) {
        service.switchTo(chosen.label);
        updateStatusBar();
        vscode.window.setStatusBarMessage(`Shortlist: switched to ${chosen.label}`, 3000);
      }
    }),
    vscode.commands.registerCommand('shortlist.clearSwitch', () => {
      service.clearSwitch();
      updateStatusBar();
    }),
    vscode.commands.registerCommand('shortlist.toggleAutoPilot', () => {
      const snap = service.switches().snapshot();
      service.setAutoPilot(!snap.autoPilot);
      updateStatusBar();
    }),
    vscode.commands.registerCommand('shortlist.explain', () => runCliCommand(['explain', service.taskType])),
    vscode.commands.registerCommand('shortlist.rank', () => runCliCommand(['rank', service.taskType])),
    vscode.commands.registerCommand('shortlist.pick', () => runCliCommand(['pick', service.taskType])),
    vscode.commands.registerCommand('shortlist.report', () => runCliCommand(['report']))
  );

  // Keep the status bar fresh when the log changes on disk.
  const logWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(service.paths.workspaceRoot, '.shortlist/runs.jsonl')
  );
  logWatcher.onDidChange(() => {
    service.refresh();
    updateStatusBar();
  });
  logWatcher.onDidCreate(() => {
    service.refresh();
    updateStatusBar();
  });
  subscriptions.push(logWatcher);

  context.subscriptions.push(...subscriptions);

  return {
    activate: () => ({ ok: true, version: VSCODE_VERSION }),
    deactivate: () => {
      item.dispose();
    }
  };
}