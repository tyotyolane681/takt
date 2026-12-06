import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { searchKnowledge } from '../infra/knowledge/knowledgeSearchClient.js';

const TOKEN_ENV = 'TAKT_TEST_KNOWLEDGE_TOKEN_7f3a';
const TOKEN_VALUE = 'tok-secret-value-91c2';

type ToolBehavior = 'ok' | 'invalid-json' | 'bad-shape' | 'tool-error' | 'slow';

interface Seen {
  authorization: string | undefined;
  toolArgs: unknown[];
}

const results = [
  {
    title: 'Use stable ids',
    kind: 'decision',
    scope: 'proj-demo',
    status: 'published',
    author_type: 'ai',
    source: 'run-1',
    tags: ['id'],
    id: 'k-1',
    excerpt: 'prefer stable ids',
    score: 4.2,
  },
  {
    title: 'Human note',
    kind: 'rule',
    scope: 'common',
    status: 'published',
    author_type: null,
    tags: [],
    id: 'k-2',
    excerpt: 'written by a person',
    score: 0.4,
  },
];

function buildMcpServer(behavior: ToolBehavior, seen: Seen): McpServer {
  const server = new McpServer({ name: 'fake-knowledge', version: '1.0.0' });
  server.registerTool(
    'search_knowledge',
    { inputSchema: { query: z.string(), limit: z.number().optional(), scope: z.string().optional() } },
    async (args) => {
      seen.toolArgs.push(args);
      if (behavior === 'tool-error') return { isError: true, content: [{ type: 'text', text: 'boom with server detail' }] };
      if (behavior === 'invalid-json') return { content: [{ type: 'text', text: 'not json {' }] };
      if (behavior === 'bad-shape') return { content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 1 }] }) }] };
      if (behavior === 'slow') await new Promise((resolve) => setTimeout(resolve, 1500));
      return { content: [{ type: 'text', text: JSON.stringify({ results }) }] };
    },
  );
  return server;
}

async function handle(req: IncomingMessage, res: ServerResponse, behavior: ToolBehavior, seen: Seen, requireAuth: boolean): Promise<void> {
  seen.authorization = req.headers.authorization;
  if (requireAuth && req.headers.authorization !== `Bearer ${TOKEN_VALUE}`) {
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  if (req.method !== 'POST') {
    // A stateless server has no session to read or delete.
    res.writeHead(405, { allow: 'POST' }).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const mcp = buildMcpServer(behavior, seen);
  res.on('close', () => { void transport.close(); void mcp.close(); });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, body);
}

describe('searchKnowledge against a real stateless HTTP MCP server', () => {
  let http: Server;
  let url: string;
  let behavior: ToolBehavior;
  let seen: Seen;
  let requireAuth: boolean;

  beforeEach(async () => {
    behavior = 'ok';
    requireAuth = true;
    seen = { authorization: undefined, toolArgs: [] };
    process.env[TOKEN_ENV] = TOKEN_VALUE;
    http = createServer((req, res) => { void handle(req, res, behavior, seen, requireAuth); });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  });

  afterEach(async () => {
    delete process.env[TOKEN_ENV];
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  it('sends query and limit with a Bearer token from the named env var and parses results', async () => {
    const outcome = await searchKnowledge({ url, tokenEnv: TOKEN_ENV, query: 'fix login repo-x', limit: 7, timeoutMs: 5000 });

    expect(outcome).toEqual({ ok: true, results });
    expect(seen.authorization).toBe(`Bearer ${TOKEN_VALUE}`);
    expect(seen.toolArgs).toEqual([expect.objectContaining({ query: 'fix login repo-x', limit: 7 })]);
  });

  describe('without tokenEnv (standalone loopback server that needs no authentication)', () => {
    beforeEach(() => { requireAuth = false; });

    it('searches without sending an Authorization header and parses results', async () => {
      const outcome = await searchKnowledge({ url, query: 'fix login', limit: 3, timeoutMs: 5000 });

      expect(outcome).toEqual({ ok: true, results });
      expect(seen.authorization).toBeUndefined();
      expect(seen.toolArgs).toEqual([expect.objectContaining({ query: 'fix login', limit: 3 })]);
    });

    it('does not read any environment variable: a set token env var is not sent either', async () => {
      const outcome = await searchKnowledge({ url, query: 'q', limit: 5, timeoutMs: 5000 });

      expect(outcome.ok).toBe(true);
      expect(seen.authorization).toBeUndefined();
    });

    it('still classifies a server that demands authentication as auth_failed (not token_env_unset)', async () => {
      requireAuth = true;
      const outcome = await searchKnowledge({ url, query: 'q', limit: 5, timeoutMs: 5000 });

      expect(outcome).toMatchObject({ ok: false, reason: 'auth_failed' });
    });
  });

  it('shared mode keeps sending the Bearer header even when the server would accept anonymous calls', async () => {
    requireAuth = false;
    const outcome = await searchKnowledge({ url, tokenEnv: TOKEN_ENV, query: 'q', limit: 5, timeoutMs: 5000 });

    expect(outcome.ok).toBe(true);
    expect(seen.authorization).toBe(`Bearer ${TOKEN_VALUE}`);
  });

  it('does not connect when the token env var is unset', async () => {
    delete process.env[TOKEN_ENV];
    const outcome = await searchKnowledge({ url, tokenEnv: TOKEN_ENV, query: 'q', limit: 5, timeoutMs: 5000 });

    expect(outcome).toMatchObject({ ok: false, reason: 'token_env_unset' });
    expect(seen.authorization).toBeUndefined();
    expect(JSON.stringify(outcome)).toContain(TOKEN_ENV);
  });

  it('classifies a wrong token as auth_failed without leaking either token', async () => {
    process.env[TOKEN_ENV] = 'wrong-token-0000';
    const outcome = await searchKnowledge({ url, tokenEnv: TOKEN_ENV, query: 'q', limit: 5, timeoutMs: 5000 });

    expect(outcome).toMatchObject({ ok: false, reason: 'auth_failed' });
    expect(JSON.stringify(outcome)).not.toContain('wrong-token-0000');
    expect(JSON.stringify(outcome)).not.toContain(TOKEN_VALUE);
  });

  it('classifies a slow tool call as timeout', async () => {
    behavior = 'slow';
    const outcome = await searchKnowledge({ url, tokenEnv: TOKEN_ENV, query: 'q', limit: 5, timeoutMs: 200 });

    expect(outcome).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('classifies a stopped server as unreachable', async () => {
    const stopped = createServer();
    await new Promise<void>((resolve) => stopped.listen(0, '127.0.0.1', resolve));
    const stoppedUrl = `http://127.0.0.1:${(stopped.address() as AddressInfo).port}/mcp`;
    await new Promise<void>((resolve) => stopped.close(() => resolve()));

    const outcome = await searchKnowledge({ url: stoppedUrl, tokenEnv: TOKEN_ENV, query: 'q', limit: 5, timeoutMs: 2000 });

    expect(outcome).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(JSON.stringify(outcome)).not.toContain(TOKEN_VALUE);
  });

  it.each([
    ['text that is not JSON', 'invalid-json'],
    ['JSON that does not match the result shape', 'bad-shape'],
  ] as const)('classifies %s as invalid_response', async (_label, mode) => {
    behavior = mode;
    const outcome = await searchKnowledge({ url, tokenEnv: TOKEN_ENV, query: 'q', limit: 5, timeoutMs: 5000 });

    expect(outcome).toMatchObject({ ok: false, reason: 'invalid_response' });
  });

  it('classifies an isError tool result as tool_error and drops the server message', async () => {
    behavior = 'tool-error';
    const outcome = await searchKnowledge({ url, tokenEnv: TOKEN_ENV, query: 'q', limit: 5, timeoutMs: 5000 });

    expect(outcome).toMatchObject({ ok: false, reason: 'tool_error' });
    expect(JSON.stringify(outcome)).not.toContain('boom with server detail');
  });

  it('honours an already-aborted run signal by not returning results', async () => {
    const outcome = await searchKnowledge({
      url, tokenEnv: TOKEN_ENV, query: 'q', limit: 5, timeoutMs: 5000, signal: AbortSignal.abort(),
    });

    expect(outcome.ok).toBe(false);
  });
});
