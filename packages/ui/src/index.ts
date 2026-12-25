export const UI_VERSION = '0.1.0';

export function uiReady(): { ok: boolean; version: string } {
  return { ok: true, version: UI_VERSION };
}

export * from './status-bar.js';
export * from './dashboard.js';