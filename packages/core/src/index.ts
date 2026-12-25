export const CORE_VERSION = '0.1.0';

export interface SmokeCheck {
  ok: boolean;
  version: string;
}

export function smokeCheck(): SmokeCheck {
  return { ok: true, version: CORE_VERSION };
}

export * from './schema.js';
export * from './store.js';
export * from './rank.js';
export * from './rules.js';
export * from './decision.js';
export * from './switch.js';
export * from './cli.js';
export * from './mcp.js';
export * from './replay.js';
