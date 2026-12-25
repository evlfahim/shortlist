import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { JsonlStore } from '../src/store.js';
import { callToolJson, createShortlistMcpServer } from '../src/mcp.js';
import { TASK_TYPES } from '../src/schema.js';

let dir: string;
let client: Client;
let store: JsonlStore;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shortlist-mcp-'));
  store = new JsonlStore(join(dir, 'runs.jsonl'));

  // Seed a corpus: anthropic wins "refactor" on success, cheap model wins "docs".
  const seed = [
    { taskType: 'refactor', provider: 'anthropic', model: 'claude-sonnet-4', tokensIn: 500, tokensOut: 800, costUsd: 0.02, latencyMs: 1200, status: 'ok', failureReason: null },
    { taskType: 'refactor', provider: 'anthropic', model: 'claude-sonnet-4', tokensIn: 500, tokensOut: 800, costUsd: 0.02, latencyMs: 1100, status: 'ok', failureReason: null },
    { taskType: 'refactor', provider: 'anthropic', model: 'claude-sonnet-4', tokensIn: 500, tokensOut: 800, costUsd: 0.02, latencyMs: 1300, status: 'ok', failureReason: null },
    { taskType: 'refactor', provider: 'openai', model: 'gpt-4o', tokensIn: 500, tokensOut: 800, costUsd: 0.01, latencyMs: 900, status: 'error', failureReason: 'tool_error' },
    { taskType: 'refactor', provider: 'openai', model: 'gpt-4o', tokensIn: 500, tokensOut: 800, costUsd: 0.01, latencyMs: 950, status: 'error', failureReason: 'tool_error' },
    { taskType: 'docs', provider: 'openai', model: 'gpt-4o-mini', tokensIn: 200, tokensOut: 300, costUsd: 0.001, latencyMs: 400, status: 'ok', failureReason: null },
    { taskType: 'docs', provider: 'openai', model: 'gpt-4o-mini', tokensIn: 200, tokensOut: 300, costUsd: 0.001, latencyMs: 450, status: 'ok', failureReason: null }
  ];
  for (const e of seed) store.append({ ...e, ts: new Date().toISOString() });

  const server = createShortlistMcpServer({ store });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterAll(async () => {
  await client?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('shortlist MCP server', () => {
  it('exposes rank, pick, explain and log_run tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(['explain', 'log_run', 'pick', 'rank']);
    for (const t of tools) {
      expect(t.inputSchema).toBeDefined();
      expect(t.description).toBeTruthy();
    }
  });

  it('pick returns a model id', async () => {
    const res = await client.callTool({ name: 'pick', arguments: { taskType: 'refactor' } });
    const data = callToolJson<{ pick: { provider: string; model: string } | null; reason: string }>(res);
    expect(data.pick).not.toBeNull();
    expect(data.pick!.provider).toBe('anthropic');
    expect(data.pick!.model).toBe('claude-sonnet-4');
    expect(data.reason).toContain('claude-sonnet-4');
  });

  it('pick honours a budget and still returns a model id', async () => {
    const res = await client.callTool({
      name: 'pick',
      arguments: { taskType: 'docs', maxLatencyMs: 5000, maxCostPerRun: 0.01 }
    });
    const data = callToolJson<{ pick: { model: string } | null }>(res);
    expect(data.pick).not.toBeNull();
    expect(data.pick!.model).toBe('gpt-4o-mini');
  });

  it('rank returns scored rows for a task type', async () => {
    const res = await client.callTool({ name: 'rank', arguments: { taskType: 'refactor' } });
    const data = callToolJson<{
      taskType: string;
      rows: { provider: string; model: string; score: number; evidence: number }[];
    }>(res);
    expect(data.taskType).toBe('refactor');
    expect(data.rows.length).toBe(2);
    expect(data.rows[0]!.provider).toBe('anthropic');
    expect(data.rows[0]!.evidence).toBe(3);
    for (const row of data.rows) {
      expect(typeof row.score).toBe('number');
      expect(Number.isFinite(row.score)).toBe(true);
    }
  });

  it('explain returns the full scored table with sample sizes', async () => {
    const res = await client.callTool({ name: 'explain', arguments: { taskType: 'docs' } });
    const data = callToolJson<{
      taskType: string;
      runsForTask: number;
      evidenceThreshold: number;
      rows: unknown[];
    }>(res);
    expect(data.taskType).toBe('docs');
    expect(data.runsForTask).toBe(2);
    expect(data.evidenceThreshold).toBeGreaterThan(0);
    expect(data.rows.length).toBe(1);
  });

  it('log_run appends to the store and affects later picks', async () => {
    const res = await client.callTool({
      name: 'log_run',
      arguments: {
        taskType: 'chat',
        provider: 'anthropic',
        model: 'claude-haiku-4',
        tokensIn: 10,
        tokensOut: 20,
        costUsd: 0.0005,
        latencyMs: 300,
        status: 'ok',
        failureReason: null
      }
    });
    expect((res.content as { type: string; text: string }[])[0]!.text).toContain('claude-haiku-4');

    const { events } = store.readAll();
    const chat = events.filter((e) => e.taskType === 'chat');
    expect(chat.length).toBe(1);
    expect(chat[0]!.model).toBe('claude-haiku-4');

    const pick = await client.callTool({ name: 'pick', arguments: { taskType: 'chat' } });
    const data = callToolJson<{ pick: { provider: string; model: string } | null }>(pick);
    expect(data.pick?.model).toBe('claude-haiku-4');
  });

  it('log_run validates its input (bad task type is rejected)', async () => {
    const res = await client.callTool({
      name: 'log_run',
      arguments: {
        taskType: 'nonsense',
        provider: 'anthropic',
        model: 'claude-haiku-4',
        tokensIn: 1,
        tokensOut: 1,
        costUsd: 0,
        latencyMs: 1,
        status: 'ok'
      }
    });
    expect(res.isError).toBe(true);
    expect((res.content as { type: string; text: string }[])[0]!.text).toMatch(/taskType/i);
  });

  it('rank rejects unknown task types', async () => {
    const res = await client.callTool({ name: 'rank', arguments: { taskType: 'cooking' } });
    expect(res.isError).toBe(true);
  });

  it('every task type is accepted by the tools', async () => {
    for (const tt of TASK_TYPES) {
      const res = await client.callTool({ name: 'rank', arguments: { taskType: tt } });
      expect((res.content as { type: string; text: string }[])[0]!.text).toContain(tt);
    }
  });
});