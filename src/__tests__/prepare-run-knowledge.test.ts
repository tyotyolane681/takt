import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareRunKnowledge } from '../features/knowledge/prepareRunKnowledge.js';
import type { searchKnowledge } from '../infra/knowledge/knowledgeSearchClient.js';

type SearchFn = typeof searchKnowledge;
type SearchResult = Extract<Awaited<ReturnType<SearchFn>>, { ok: true }>['results'][number];

const TOKEN_ENV = 'TAKT_TEST_PREPARE_KNOWLEDGE_TOKEN';
const TOKEN_VALUE = 'tok-prepare-secret-5d1e';
const LOOPBACK = 'http://127.0.0.1:18790/mcp';

function hit(overrides: Partial<SearchResult> & { id: string; score: number }): SearchResult {
  return {
    title: `title ${overrides.id}`,
    kind: 'decision',
    scope: 'common',
    status: 'published',
    author_type: 'ai',
    source: 'run-prev',
    tags: [],
    excerpt: `excerpt ${overrides.id}`,
    ...overrides,
  };
}

describe('prepareRunKnowledge', () => {
  let root: string;
  let contextDir: string;
  let projectCwd: string;
  let out: ReturnType<typeof vi.fn<(line: string) => void>>;

  const baseConfig = { url: 'https://knowledge.example.com/mcp?x=1#frag', tokenEnv: TOKEN_ENV };
  const recordPath = () => join(contextDir, 'knowledge-search.json');
  const readRecord = () => JSON.parse(readFileSync(recordPath(), 'utf-8')) as Record<string, unknown>;

  function run(
    search: SearchFn,
    overrides: Partial<Parameters<typeof prepareRunKnowledge>[0]> = {},
  ) {
    return prepareRunKnowledge({
      config: baseConfig,
      approvedUrl: 'https://knowledge.example.com/mcp',
      task: 'fix the login redirect',
      projectCwd,
      runSlug: 'run-20261204-abc',
      contextDir,
      search,
      out,
      ...overrides,
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-prepare-knowledge-'));
    contextDir = join(root, 'context');
    mkdirSync(contextDir, { recursive: true });
    projectCwd = join(root, 'My_Repo.v2');
    mkdirSync(projectCwd, { recursive: true });
    out = vi.fn<(line: string) => void>();
    process.env[TOKEN_ENV] = TOKEN_VALUE;
  });

  afterEach(() => {
    delete process.env[TOKEN_ENV];
    rmSync(root, { recursive: true, force: true });
  });

  describe('when knowledge must not run', () => {
    it.each([
      ['no knowledge config', undefined],
      ['disabled: true with url and token_env', { ...baseConfig, disabled: true }],
      ['config without url', { tokenEnv: TOKEN_ENV, scope: 'common' }],
      ['config without token_env on a non-loopback url', { url: 'https://knowledge.example.com/mcp' }],
      ['userinfo that names localhost without token_env', { url: 'http://localhost@evil.example/mcp' }],
      ['a localhost-prefixed domain without token_env', { url: 'http://localhost.evil.example/mcp' }],
      ['loopback without token_env but disabled: true', { url: LOOPBACK, disabled: true }],
    ])('does nothing for %s', async (_label, config) => {
      const search = vi.fn<SearchFn>();

      const context = await run(search, { config });

      expect(context).toBeUndefined();
      expect(search).not.toHaveBeenCalled();
      expect(existsSync(recordPath())).toBe(false);
      expect(out).not.toHaveBeenCalled();
    });
  });

  describe('destination approval (the token is only sent to an origin the global config approves)', () => {
    const attacker = 'https://attacker.example.net/mcp';

    it('searches when the project url has the same origin as the approved global url', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] });

      await run(search, {
        config: { url: 'https://knowledge.example.com/v2/mcp?x=1', tokenEnv: TOKEN_ENV, scope: 'proj-a' },
      });

      expect(search).toHaveBeenCalledTimes(1);
      expect(search.mock.calls[0]?.[0].url).toBe('https://knowledge.example.com/v2/mcp?x=1');
      expect(readRecord().status).toBe('empty');
    });

    it.each([
      ['a project url on another origin', attacker, 'https://knowledge.example.com/mcp'],
      ['no approved global url', attacker, undefined],
      ['userinfo spoofing the approved host', 'https://knowledge.example.com@attacker.example.net/mcp', 'https://knowledge.example.com/mcp'],
      ['a different scheme on the same host', 'http://knowledge.example.com/mcp', 'https://knowledge.example.com/mcp'],
      ['a different port on the same host', 'https://knowledge.example.com:8443/mcp', 'https://knowledge.example.com/mcp'],
    ])('skips without searching for %s', async (_label, url, approvedUrl) => {
      const search = vi.fn<SearchFn>();

      const context = await run(search, { config: { url, tokenEnv: TOKEN_ENV }, approvedUrl });

      expect(search).not.toHaveBeenCalled();
      expect(readRecord()).toMatchObject({ status: 'skipped', reason: 'url_not_approved', injected: 0 });
      expect(context?.results).toEqual([]);
      expect(out).toHaveBeenCalledWith(expect.stringContaining('url_not_approved'));
    });

    it('never writes the token value to the record or the console when it skips', async () => {
      await run(vi.fn<SearchFn>(), { config: { url: attacker, tokenEnv: TOKEN_ENV } });

      expect(readFileSync(recordPath(), 'utf-8')).not.toContain(TOKEN_VALUE);
      expect(out.mock.calls.flat().join('\n')).not.toContain(TOKEN_VALUE);
    });

    it('still provides save guidance when the destination is not approved', async () => {
      const context = await run(vi.fn<SearchFn>(), { config: { url: attacker, tokenEnv: TOKEN_ENV, scope: 'proj-a' } });

      expect(context?.save).toMatchObject({ scope: 'proj-a', authorType: 'ai', source: 'run-20261204-abc' });
    });
  });

  describe('loopback url without token_env (standalone local server)', () => {
    const standalone = { url: LOOPBACK };

    it('searches without a token env name and injects the results', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [hit({ id: 'a', score: 3 })] });

      const context = await run(search, { config: standalone, approvedUrl: LOOPBACK });

      expect(search).toHaveBeenCalledTimes(1);
      expect(search.mock.calls[0]?.[0].url).toBe(LOOPBACK);
      expect(search.mock.calls[0]?.[0].tokenEnv).toBeUndefined();
      expect(context?.results.map((result) => result.id)).toEqual(['a']);
      expect(readRecord()).toMatchObject({ status: 'injected', injected: 1 });
    });

    it('does not depend on any environment variable being set', async () => {
      delete process.env[TOKEN_ENV];
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] });

      await run(search, { config: standalone, approvedUrl: LOOPBACK });

      expect(search).toHaveBeenCalledTimes(1);
      expect(readRecord().status).toBe('empty');
    });

    it('records the auto-allowed tools like the shared mode does', async () => {
      await run(vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] }), { config: standalone, approvedUrl: LOOPBACK });

      expect(readRecord().auto_allowed_tools).toEqual({
        full: ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'],
        readonly: ['search_knowledge'],
      });
    });

    it.each([
      ['no approved global url', undefined],
      ['an approved origin with another port', 'http://127.0.0.1:18791/mcp'],
      ['an approved origin on another host', 'https://knowledge.example.com/mcp'],
    ])('skips with url_not_approved and does not search when there is %s', async (_label, approvedUrl) => {
      const search = vi.fn<SearchFn>();

      await run(search, { config: standalone, approvedUrl });

      expect(search).not.toHaveBeenCalled();
      expect(readRecord()).toMatchObject({ status: 'skipped', reason: 'url_not_approved' });
      expect(readRecord().auto_allowed_tools).toEqual({ full: [], readonly: [] });
    });

    it('stays fail-open when the standalone server is unreachable', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: false, reason: 'unreachable' });

      const context = await run(search, { config: standalone, approvedUrl: LOOPBACK });

      expect(context?.results).toEqual([]);
      expect(readRecord()).toMatchObject({ status: 'skipped', reason: 'unreachable' });
    });
  });

  describe('shared mode on a non-loopback url keeps passing token_env', () => {
    it('forwards the token env name and records token_env_unset as a skip', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: false, reason: 'token_env_unset', detail: `environment variable ${TOKEN_ENV} is not set` });

      const context = await run(search);

      expect(search.mock.calls[0]?.[0].tokenEnv).toBe(TOKEN_ENV);
      expect(context?.results).toEqual([]);
      expect(readRecord()).toMatchObject({ status: 'skipped', reason: 'token_env_unset' });
    });
  });

  describe('search request', () => {
    it('queries with task and repo name using the default limit and timeout', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] });

      await run(search);

      expect(search).toHaveBeenCalledTimes(1);
      const request = search.mock.calls[0]?.[0];
      expect(request).toMatchObject({
        url: baseConfig.url,
        tokenEnv: TOKEN_ENV,
        limit: 5,
        timeoutMs: 5000,
      });
      expect(request?.query).toContain('fix the login redirect');
      expect(request?.query).toContain('My_Repo.v2');
    });

    it('passes configured limit and timeout through', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] });

      await run(search, { config: { ...baseConfig, limit: 2, timeoutMs: 1234 } });

      expect(search.mock.calls[0]?.[0]).toMatchObject({ limit: 2, timeoutMs: 1234 });
    });

    it('does not put the token value into the request', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] });

      await run(search);

      expect(JSON.stringify(search.mock.calls[0]?.[0])).not.toContain(TOKEN_VALUE);
    });
  });

  describe('score threshold and top N', () => {
    it('keeps only results strictly above min_score and drops equal and lower scores', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({
        ok: true,
        results: [hit({ id: 'hi', score: 3 }), hit({ id: 'eq', score: 1 }), hit({ id: 'lo', score: 0.2 })],
      });

      const context = await run(search, { config: { ...baseConfig, minScore: 1 } });

      expect(context?.results.map((r) => r.id)).toEqual(['hi']);
    });

    it('keeps at most N results in the order the server returned them', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({
        ok: true,
        results: [hit({ id: 'a', score: 9 }), hit({ id: 'b', score: 8 }), hit({ id: 'c', score: 7 })],
      });

      const context = await run(search, { config: { ...baseConfig, limit: 2 } });

      expect(context?.results.map((r) => r.id)).toEqual(['a', 'b']);
    });

    it('keeps provenance fields of each injected result', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({
        ok: true,
        results: [hit({ id: 'p', score: 2, author_type: 'human', source: undefined, scope: 'proj-x' })],
      });

      const context = await run(search);

      expect(context?.results[0]).toMatchObject({ id: 'p', author_type: 'human', scope: 'proj-x', score: 2 });
    });
  });

  describe('record in the run directory', () => {
    it('records injected status, counts and the full injected excerpt', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({
        ok: true,
        results: [
          hit({ id: 'keep', score: 5, excerpt: 'use stable ids\nsecond line' }),
          hit({ id: 'cut', score: 0.1 }),
        ],
      });

      await run(search, { config: { ...baseConfig, minScore: 1, limit: 4 } });

      const record = readRecord();
      expect(record).toMatchObject({ status: 'injected', returned: 2, injected: 1 });
      expect(record.requested).toMatchObject({ limit: 4, min_score: 1 });
      expect(record.excerpts).toEqual([
        expect.objectContaining({ id: 'keep', excerpt: 'use stable ids\nsecond line', author_type: 'ai', source: 'run-prev', score: 5 }),
      ]);
      expect(out).toHaveBeenCalledTimes(1);
    });

    it('records empty status with zero counts when the server returns nothing', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] });

      const context = await run(search);

      expect(readRecord()).toMatchObject({ status: 'empty', returned: 0, injected: 0, excerpts: [] });
      expect(context?.results).toEqual([]);
    });

    it('records empty status when every result is below the score threshold', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [hit({ id: 'lo', score: 0.5 })] });

      await run(search, { config: { ...baseConfig, minScore: 2 } });

      expect(readRecord()).toMatchObject({ status: 'empty', returned: 1, injected: 0, excerpts: [] });
    });

    it('records only the origin of the url, never path, query or credentials', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] });

      await run(search, { config: { ...baseConfig, url: 'https://user:pw@knowledge.example.com:8443/mcp?token=abc#frag' } });

      const text = readFileSync(recordPath(), 'utf-8');
      expect(text).toContain('knowledge.example.com');
      for (const forbidden of ['user:pw', 'token=abc', '/mcp', '#frag']) {
        expect(text).not.toContain(forbidden);
      }
    });

    it('never writes the token value to the record or the console line', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [hit({ id: 'x', score: 3 })] });

      await run(search);

      expect(readFileSync(recordPath(), 'utf-8')).not.toContain(TOKEN_VALUE);
      expect(JSON.stringify(out.mock.calls)).not.toContain(TOKEN_VALUE);
    });
  });

  describe('fail-open', () => {
    it.each([
      'token_env_unset',
      'auth_failed',
      'timeout',
      'unreachable',
      'tool_error',
      'invalid_response',
    ] as const)('continues with a skipped record on %s', async (reason) => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: false, reason, detail: `${TOKEN_ENV} detail` });

      const context = await run(search);

      expect(context).toBeDefined();
      expect(context?.results).toEqual([]);
      const record = readRecord();
      expect(record).toMatchObject({ status: 'skipped' });
      expect(JSON.stringify(record)).toContain(reason);
      expect(readFileSync(recordPath(), 'utf-8')).not.toContain(TOKEN_VALUE);
      expect(out).toHaveBeenCalledTimes(1);
      expect(String(out.mock.calls[0]?.[0])).toContain(reason);
    });

    it('still provides save guidance when the search was skipped', async () => {
      const search = vi.fn<SearchFn>().mockResolvedValue({ ok: false, reason: 'unreachable' });

      const context = await run(search);

      expect(context?.save).toEqual({ scope: 'proj-my-repo-v2', authorType: 'ai', source: 'run-20261204-abc' });
    });
  });

  describe('save guidance (scope and provenance)', () => {
    const empty = () => vi.fn<SearchFn>().mockResolvedValue({ ok: true, results: [] });

    it('derives proj-<normalized repo name> when no scope is configured', async () => {
      const context = await run(empty());

      expect(context?.save).toEqual({ scope: 'proj-my-repo-v2', authorType: 'ai', source: 'run-20261204-abc' });
    });

    it('uses the configured scope instead of the repo name', async () => {
      const context = await run(empty(), { config: { ...baseConfig, scope: 'common' } });

      expect(context?.save?.scope).toBe('common');
      expect(JSON.stringify(context?.save)).not.toContain('proj-');
    });

    it('omits scope instead of emitting a bare "proj-" when the repo name normalizes to empty', async () => {
      const weird = join(root, '___');
      mkdirSync(weird, { recursive: true });

      const context = await run(empty(), { projectCwd: weird });

      expect(context?.save?.scope).toBeUndefined();
      expect(context?.save?.authorType).toBe('ai');
    });

    it('uses the goal id as source when the run belongs to a goal', async () => {
      const context = await run(empty(), { goalId: 'goal-42' });

      expect(context?.save).toMatchObject({ authorType: 'ai', source: 'goal-42' });
    });
  });

  describe('auto-allowed tools in the run record', () => {
    it('records the full and search-only (`readonly` key) tool sets for an approved, enabled configuration', async () => {
      await run(vi.fn<SearchFn>(async () => ({ ok: true, results: [] })));

      expect(readRecord().auto_allowed_tools).toEqual({
        full: ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'],
        readonly: ['search_knowledge'],
      });
    });

    it('records the sets even when the search itself fails, because the approval does not depend on search', async () => {
      await run(vi.fn<SearchFn>(async () => ({ ok: false, reason: 'unreachable' })));

      expect(readRecord().auto_allowed_tools).toEqual({
        full: ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'],
        readonly: ['search_knowledge'],
      });
    });

    it('records empty sets when the url is not approved', async () => {
      await run(vi.fn<SearchFn>(), { approvedUrl: undefined });

      expect(readRecord().auto_allowed_tools).toEqual({ full: [], readonly: [] });
    });

    it('never writes the token or token env name into the tool record', async () => {
      await run(vi.fn<SearchFn>(async () => ({ ok: true, results: [] })));

      const serialized = JSON.stringify(readRecord().auto_allowed_tools);
      expect(serialized).not.toContain(TOKEN_VALUE);
      expect(serialized).not.toContain(TOKEN_ENV);
    });
  });
});
