import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';

const KnowledgeSearchResultSchema = z.object({
  title: z.string(),
  kind: z.string(),
  scope: z.string(),
  status: z.string(),
  valid_until: z.string().optional(),
  author_type: z.enum(['human', 'ai']).nullable(),
  source: z.string().optional(),
  tags: z.array(z.string()),
  id: z.string(),
  excerpt: z.string(),
  score: z.number(),
});

const KnowledgeSearchResponseSchema = z.object({ results: z.array(KnowledgeSearchResultSchema) });

export type KnowledgeSearchResult = z.infer<typeof KnowledgeSearchResultSchema>;

export type KnowledgeSearchFailureReason =
  | 'token_env_unset'
  | 'auth_failed'
  | 'timeout'
  | 'unreachable'
  | 'tool_error'
  | 'invalid_response'
  | 'aborted';

export type KnowledgeSearchOutcome =
  | { ok: true; results: KnowledgeSearchResult[] }
  | { ok: false; reason: KnowledgeSearchFailureReason; detail?: string };

export interface KnowledgeSearchRequest {
  url: string;
  /** Environment variable holding the Bearer token. Omitted for a standalone loopback server: no Authorization header is sent. */
  tokenEnv?: string;
  query: string;
  limit: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

class InvalidResponseError extends Error {}

function parseSearchResponse(content: unknown): KnowledgeSearchResult[] {
  const first = Array.isArray(content) ? content[0] : undefined;
  if (typeof first !== 'object' || first === null || (first as { type?: unknown }).type !== 'text') {
    throw new InvalidResponseError('missing text content');
  }
  let json: unknown;
  try {
    json = JSON.parse(String((first as { text?: unknown }).text));
  } catch {
    throw new InvalidResponseError('content is not JSON');
  }
  const parsed = KnowledgeSearchResponseSchema.safeParse(json);
  if (!parsed.success) throw new InvalidResponseError('unexpected result shape');
  return parsed.data.results;
}

/**
 * Calls `search_knowledge` on an AI_Knowledge MCP server. Never throws for server-side or
 * transport problems: every failure is classified so the caller can continue the run (fail-open).
 * The failure detail never contains the token value or the server's own error text.
 */
export async function searchKnowledge(request: KnowledgeSearchRequest): Promise<KnowledgeSearchOutcome> {
  let requestInit: RequestInit | undefined;
  if (request.tokenEnv !== undefined) {
    const token = process.env[request.tokenEnv];
    if (token === undefined || token === '') {
      return { ok: false, reason: 'token_env_unset', detail: `environment variable ${request.tokenEnv} is not set` };
    }
    requestInit = { headers: { Authorization: `Bearer ${token}` } };
  }

  const timeoutSignal = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, request.signal]);
  const client = new Client({ name: 'takt-knowledge-search', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(request.url), { requestInit });

  try {
    await client.connect(transport, { signal });
    const result = await client.callTool(
      { name: 'search_knowledge', arguments: { query: request.query, limit: request.limit } },
      undefined,
      { signal },
    );
    if (result.isError === true) return { ok: false, reason: 'tool_error' };
    return { ok: true, results: parseSearchResponse(result.content) };
  } catch (error) {
    if (timeoutSignal.aborted) return { ok: false, reason: 'timeout', detail: `no response within ${request.timeoutMs}ms` };
    if (request.signal?.aborted) return { ok: false, reason: 'aborted' };
    if (error instanceof InvalidResponseError) return { ok: false, reason: 'invalid_response', detail: error.message };
    if (error instanceof StreamableHTTPError) {
      if (error.code === 401 || error.code === 403) return { ok: false, reason: 'auth_failed', detail: `HTTP ${error.code}` };
      if (error.code === -1) return { ok: false, reason: 'invalid_response', detail: 'unexpected content type' };
      return { ok: false, reason: 'unreachable', detail: `HTTP ${error.code}` };
    }
    return { ok: false, reason: 'unreachable' };
  } finally {
    await client.close().catch(() => undefined);
  }
}
