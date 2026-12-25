import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { TASK_TYPES, type RunEvent, type TaskType } from './schema.js';
import { JsonlStore } from './store.js';
import { createDecisionApi, type Budget } from './decision.js';

/**
 * MCP server exposing the Shortlist decision API as tools:
 * rank, pick, explain and log_run — so Claude, Codex and Cursor can route
 * themselves through the same evidence.
 *
 * Pure logic lives in `createShortlistMcpServer` (injectable store);
 * `startStdioServer` is the thin process wrapper.
 */

export const SHORTLIST_MCP_NAME = 'shortlist';
export const SHORTLIST_MCP_VERSION = '0.1.0';

const taskTypeSchema = z.enum(TASK_TYPES);

const budgetShape = {
  maxCostPerRun: z.number().optional().describe('Maximum acceptable average cost per run, in USD'),
  maxLatencyMs: z.number().optional().describe('Maximum acceptable EWMA latency, in milliseconds')
};

function jsonResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

/** Extract the JSON payload from a CallToolResult (test helper). */
export function callToolJson<T>(res: object): T {
  const first = ((res as { content?: { type: string; text: string }[] }).content)![0]!;
  return JSON.parse(first.text) as T;
}

export interface ShortlistMcpOptions {
  /** Path to the JSONL run log. Defaults to `.shortlist/runs.jsonl`. */
  logPath?: string;
  /** Inject a store directly (used by tests). */
  store?: JsonlStore;
}

/** Build the MCP server with the four tools registered. Does not connect. */
export function createShortlistMcpServer(opts: ShortlistMcpOptions = {}): McpServer {
  const store = opts.store ?? new JsonlStore(opts.logPath ?? '.shortlist/runs.jsonl');

  const server = new McpServer({
    name: SHORTLIST_MCP_NAME,
    version: SHORTLIST_MCP_VERSION
  });

  const api = () => createDecisionApi(store.readAll().events);

  server.registerTool(
    'rank',
    {
      title: 'Rank models for a task type',
      description:
        'Scored, sorted rows of providers/models for a task type, each with score, ' +
        'evidence count and confidence (Wilson lower bound + EWMA latency + cost).',
      inputSchema: { taskType: taskTypeSchema.describe('Task type to rank models for') }
    },
    async ({ taskType }) => jsonResult({ taskType, rows: api().rank(taskType as TaskType) })
  );

  server.registerTool(
    'pick',
    {
      title: 'Pick the best model for a task type',
      description:
        'Best model that fits the optional budget, plus the runner-up and a human-readable ' +
        'reason. Never a single opaque answer.',
      inputSchema: {
        taskType: taskTypeSchema.describe('Task type to pick a model for'),
        ...budgetShape
      }
    },
    async ({ taskType, maxCostPerRun, maxLatencyMs }) => {
      const budget: Budget = {};
      if (maxCostPerRun !== undefined) budget.maxCostPerRun = maxCostPerRun;
      if (maxLatencyMs !== undefined) budget.maxLatencyMs = maxLatencyMs;
      return jsonResult(api().pick(taskType as TaskType, budget));
    }
  );

  server.registerTool(
    'explain',
    {
      title: 'Explain the ranking for a task type',
      description:
        'Full scored table with sample sizes, evidence threshold and active weights, ' +
        'so the ranking is never a black box.',
      inputSchema: { taskType: taskTypeSchema.describe('Task type to explain') }
    },
    async ({ taskType }) => jsonResult(api().explain(taskType as TaskType))
  );

  server.registerTool(
    'log_run',
    {
      title: 'Log a run',
      description:
        'Append one run event to the JSONL log. Records task type, provider, model, ' +
        'tokens, cost, latency, status and failure reason.',
      inputSchema: {
        taskType: taskTypeSchema.describe('Task type of the run'),
        provider: z.string().min(1).describe('Provider name, e.g. "anthropic"'),
        model: z.string().min(1).describe('Model id, e.g. "claude-sonnet-4"'),
        tokensIn: z.number().min(0).describe('Input tokens consumed'),
        tokensOut: z.number().min(0).describe('Output tokens produced'),
        costUsd: z.number().min(0).describe('Cost of the run in USD'),
        latencyMs: z.number().min(0).describe('Wall-clock latency in milliseconds'),
        status: z.enum(['ok', 'error']).describe('Whether the run succeeded'),
        failureReason: z
          .enum(['context_overflow', 'rate_limit', 'tool_error', 'timeout', 'refusal', 'other'])
          .nullable()
          .optional()
          .describe('Failure reason when status is error, null otherwise'),
        ts: z.string().optional().describe('ISO 8601 timestamp; defaults to now')
      }
    },
    async (args) => {
      const event: RunEvent = store.append({
        taskType: args.taskType,
        provider: args.provider,
        model: args.model,
        tokensIn: args.tokensIn,
        tokensOut: args.tokensOut,
        costUsd: args.costUsd,
        latencyMs: args.latencyMs,
        status: args.status,
        failureReason: args.failureReason ?? null,
        ts: args.ts ?? new Date().toISOString()
      });
      return textResult(`logged ${event.provider}/${event.model} for "${event.taskType}"`);
    }
  );

  return server;
}

/** Start the server over stdio. Thin process wrapper for `npm run mcp`. */
export async function startStdioServer(opts: ShortlistMcpOptions = {}): Promise<void> {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const server = createShortlistMcpServer(opts);
  await server.connect(new StdioServerTransport());
}