import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonlStore } from '../src/store.js';
import type { RunEvent } from '../src/schema.js';

const sample = (over: Partial<RunEvent> = {}): RunEvent => ({
  taskType: 'refactor',
  provider: 'openai',
  model: 'gpt-x',
  tokensIn: 100,
  tokensOut: 50,
  costUsd: 0.01,
  latencyMs: 1200,
  status: 'ok',
  failureReason: null,
  ts: '2026-12-25T10:00:00.000Z',
  ...over
});

let dir: string;
let store: JsonlStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shortlist-store-'));
  store = new JsonlStore(join(dir, 'runs.jsonl'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('JsonlStore', () => {
  it('round-trips appended events', () => {
    store.append(sample());
    store.append(sample({ model: 'gpt-y', taskType: 'bugfix' }));
    const { events, corrupt } = store.readAll();
    expect(corrupt).toEqual([]);
    expect(events).toHaveLength(2);
    expect(events[0]!.model).toBe('gpt-x');
    expect(events[1]!.taskType).toBe('bugfix');
  });

  it('tail returns the last n events', () => {
    for (let i = 0; i < 5; i++) store.append(sample({ model: `m-${i}` }));
    const tail = store.tail(2);
    expect(tail.map((e) => e.model)).toEqual(['m-3', 'm-4']);
  });

  it('quarantines a truncated last line and keeps valid events', () => {
    store.append(sample());
    store.append(sample({ model: 'gpt-y' }));
    // Simulate a crash mid-write: append a partial JSON line.
    appendFileSync(store.path, '{"taskType":"refactor","provider":"o');
    const { events, corrupt } = store.readAll();
    expect(events).toHaveLength(2);
    expect(corrupt).toHaveLength(1);
    expect(corrupt[0]!.line).toBe(3);
    expect(existsSync(store.quarantinePath)).toBe(true);
    const q = readFileSync(store.quarantinePath, 'utf8');
    expect(q).toContain('line 3');
  });

  it('rotates the log when it exceeds maxBytes', () => {
    const small = new JsonlStore(join(dir, 'small.jsonl'), { maxBytes: 200 });
    for (let i = 0; i < 10; i++) small.append(sample({ model: `m-${i}` }));
    const files = readdirSync(dir);
    const archives = files.filter((f) => f.startsWith('small.jsonl.') && f.endsWith('.archive'));
    expect(archives.length).toBeGreaterThan(0);
    // Active log holds at most one event past the rotation threshold.
    const active = statSync(join(dir, 'small.jsonl')).size;
    expect(active).toBeLessThan(200 + 200);
  });

  it('rejects invalid events on append', () => {
    expect(() => store.append({ taskType: 'nope' })).toThrow();
  });
});
