import { readFileSync } from 'node:fs';
import { request as nodeRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseRunEvent, type RunEvent } from '@shortlist/core';
import { createDashboardServer, dailyTrends, failureBreakdown, type DashboardServer } from '../src/dashboard.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesPath = join(here, '..', '..', 'core', 'test', 'fixtures', 'events.json');

let events: RunEvent[];
let srv: DashboardServer;
let base: string;

beforeAll(async () => {
  const raw = JSON.parse(readFileSync(fixturesPath, 'utf8')) as unknown[];
  events = raw.map(parseRunEvent);
  srv = createDashboardServer(events, { port: 0 });
  const addr = await srv.listen();
  base = addr.url;
});

afterAll(async () => {
  await srv.close();
});

/** Use node:http directly — happy-dom's fetch is origin-restricted in this env. */
function get(path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    nodeRequest(base + path, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c as Buffer));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
      );
    })
      .on('error', reject)
      .end();
  });
}

async function getJson(path: string): Promise<{ status: number; body: any }> {
  const { status, text } = await get(path);
  return { status, body: JSON.parse(text) };
}

describe('dashboard server', () => {
  it('serves the static page at /', async () => {
    const { status, text } = await get('/');
    expect(status).toBe(200);
    expect(text).toContain('Shortlist dashboard');
    expect(text).toContain('/api/rankings');
  });

  it('GET /api/rankings returns ranked rows for every task type', async () => {
    const { status, body } = await getJson('/api/rankings');
    expect(status).toBe(200);
    expect(Array.isArray(body.taskTypes)).toBe(true);
    expect(body.taskTypes.length).toBeGreaterThan(0);
    for (const t of body.taskTypes) {
      expect(Array.isArray(body.rankings[t])).toBe(true);
    }
    // Rows carry the core ranking fields.
    const refactorRows = body.rankings['refactor'] ?? [];
    if (refactorRows.length > 0) {
      const row = refactorRows[0];
      expect(row).toHaveProperty('provider');
      expect(row).toHaveProperty('model');
      expect(row).toHaveProperty('score');
      expect(row).toHaveProperty('evidence');
      expect(row).toHaveProperty('confidence');
    }
  });

  it('GET /api/rankings?taskType=refactor returns rows for that task only', async () => {
    const { status, body } = await getJson('/api/rankings?taskType=refactor');
    expect(status).toBe(200);
    expect(body.taskType).toBe('refactor');
    expect(Array.isArray(body.rows)).toBe(true);
    for (const row of body.rows) expect(row.taskType).toBe('refactor');
  });

  it('GET /api/trends returns daily cost/latency/success points', async () => {
    const { status, body } = await getJson('/api/trends');
    expect(status).toBe(200);
    for (const t of body.taskTypes) {
      const points = body.trends[t];
      expect(Array.isArray(points)).toBe(true);
      for (const p of points) {
        expect(p.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(p.runs).toBeGreaterThan(0);
        expect(p.costUsd).toBeGreaterThanOrEqual(0);
        expect(p.successRate).toBeGreaterThanOrEqual(0);
        expect(p.successRate).toBeLessThanOrEqual(1);
      }
    }
  });

  it('GET /api/failures returns failure-reason buckets with shares summing to 1', async () => {
    const { status, body } = await getJson('/api/failures');
    expect(status).toBe(200);
    let sawBuckets = false;
    for (const t of body.taskTypes) {
      const buckets = body.failures[t];
      expect(Array.isArray(buckets)).toBe(true);
      if (buckets.length > 0) {
        sawBuckets = true;
        const shareSum = buckets.reduce((s: number, b: any) => s + b.share, 0);
        expect(shareSum).toBeCloseTo(1, 5);
        // Sorted by count desc.
        for (let i = 1; i < buckets.length; i++) {
          expect(buckets[i - 1].count).toBeGreaterThanOrEqual(buckets[i].count);
        }
      }
    }
    expect(sawBuckets).toBe(true);
  });

  it('rejects unknown task types with 400 and unknown paths with 404', async () => {
    const bad = await getJson('/api/rankings?taskType=nope');
    expect(bad.status).toBe(400);
    const missing = await getJson('/api/nothing');
    expect(missing.status).toBe(404);
  });

  it('dailyTrends and failureBreakdown are pure helpers over the corpus', () => {
    const trends = dailyTrends(events, 'refactor');
    const totalRuns = trends.reduce((s, p) => s + p.runs, 0);
    expect(totalRuns).toBe(events.filter((e) => e.taskType === 'refactor').length);
    const buckets = failureBreakdown(events, 'refactor');
    const totalFails = buckets.reduce((s, b) => s + b.count, 0);
    expect(totalFails).toBe(
      events.filter((e) => e.taskType === 'refactor' && e.status === 'error').length
    );
  });
});