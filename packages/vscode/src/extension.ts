export const VSCODE_VERSION = '0.1.0';

export function activate(): { ok: boolean; version: string } {
  return { ok: true, version: VSCODE_VERSION };
}
