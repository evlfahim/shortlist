import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { validateRunEvent, parseRunEvent, TASK_TYPES, FAILURE_REASONS } from '../src/schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(readFileSync(join(here, 'fixtures', 'events.json'), 'utf8')) as Record<string, unknown>[];

describe('run-event schema', () => {
  it('validates all 20 fixture events', () => {
    expect(fixtures).toHaveLength(20);
    for (const ev of fixtures) {
      const r = validateRunEvent(ev);
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
    }
  });

  it('rejects unknown taskType', () => {
    const r = validateRunEvent({ ...fixtures[0], taskType: 'nope' });
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/taskType/);
  });

  it('rejects negative cost and latency', () => {
    const r = validateRunEvent({ ...fixtures[0], costUsd: -1, latencyMs: -5 });
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/costUsd/);
    expect(r.errors.join(' ')).toMatch(/latencyMs/);
  });

  it('requires failureReason on error status', () => {
    const r = validateRunEvent({ ...fixtures[0], status: 'error', failureReason: null });
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/failureReason/);
  });

  it('forbids failureReason on ok status', () => {
    const r = validateRunEvent({ ...fixtures[0], status: 'ok', failureReason: 'timeout' });
    expect(r.ok).toBe(false);
  });

  it('rejects invalid timestamp', () => {
    const r = validateRunEvent({ ...fixtures[0], ts: 'not-a-date' });
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/ts/);
  });

  it('parseRunEvent throws on invalid input and normalizes ts', () => {
    expect(() => parseRunEvent({ ...fixtures[0], ts: 'garbage' })).toThrow();
    const ev = parseRunEvent(fixtures[0]);
    expect(ev.ts).toMatch(/Z$/);
    expect(TASK_TYPES).toContain(ev.taskType);
    if (ev.failureReason) expect(FAILURE_REASONS).toContain(ev.failureReason);
  });
});
