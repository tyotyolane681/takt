import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectKnowledgeStatus } from '../features/knowledge/knowledgeStatus.js';
import type { searchKnowledge } from '../infra/knowledge/knowledgeSearchClient.js';

type SearchFn = typeof searchKnowledge;

const TOKEN_ENV = 'TAKT_TEST_STATUS_KB_TOKEN';
const TOKEN_VALUE = 'sekret-status-77af';
const URL_FULL = 'https://kb.example.com/mcp?key=q#frag';
const APPROVED = 'https://kb.example.com/mcp';

describe('collectKnowledgeStatus', () => {
  let root: string;

  const okSearch = () => vi.fn<SearchFn>(async () => ({ ok: true, results: [] }));
  const config = { url: URL_FULL, tokenEnv: TOKEN_ENV };
  const collect = (search: SearchFn, overrides: Partial<Parameters<typeof collectKnowledgeStatus>[0]> = {}) =>
    collectKnowledgeStatus({
      config,
      approvedUrl: APPROVED,
      projectCwd: root,
      search,
      ...overrides,
    });

  function writeRecord(runSlug: string, record: Record<string, unknown>, mtimeSec: number): void {
    const dir = join(root, '.takt', 'runs', runSlug, 'context');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'knowledge-search.json');
    writeFileSync(file, JSON.stringify(record), 'utf-8');
    utimesSync(file, mtimeSec, mtimeSec);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-knowledge-status-'));
    process.env[TOKEN_ENV] = TOKEN_VALUE;
  });

  afterEach(() => {
    delete process.env[TOKEN_ENV];
    rmSync(root, { recursive: true, force: true });
  });

  it('reports not configured and does not search when knowledge is absent', async () => {
    const search = okSearch();

    const status = await collect(search, { config: undefined, approvedUrl: undefined });

    expect(status.configured).toBe(false);
    expect(search).not.toHaveBeenCalled();
  });

  it('reports origin only (no path, query, fragment), env name, token presence and approval', async () => {
    const status = await collect(okSearch());

    expect(status).toMatchObject({
      configured: true,
      urlOrigin: 'https://kb.example.com',
      tokenEnv: TOKEN_ENV,
      tokenEnvSet: true,
      approved: true,
    });
    expect(JSON.stringify(status)).not.toContain('key=q');
    expect(JSON.stringify(status)).not.toContain(TOKEN_VALUE);
  });

  it('checks connectivity with the configured request and reports ok', async () => {
    const search = okSearch();

    const status = await collect(search);

    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]?.[0]).toMatchObject({ url: URL_FULL, tokenEnv: TOKEN_ENV });
    expect(status.connectivity).toEqual({ state: 'ok' });
  });

  it.each(['auth_failed', 'unreachable', 'timeout'] as const)('reports the failure reason %s', async (reason) => {
    const status = await collect(vi.fn<SearchFn>(async () => ({ ok: false, reason })));

    expect(status.connectivity).toEqual({ state: 'failed', reason });
  });

  it('does not send the token to an unapproved url (no search call)', async () => {
    const search = okSearch();

    const status = await collect(search, { approvedUrl: 'https://other.example.com/mcp' });

    expect(search).not.toHaveBeenCalled();
    expect(status.approved).toBe(false);
    expect(status.connectivity).toEqual({ state: 'not_checked', reason: 'url_not_approved' });
  });

  it('does not search when the global config approves nothing', async () => {
    const search = okSearch();

    const status = await collect(search, { approvedUrl: undefined });

    expect(search).not.toHaveBeenCalled();
    expect(status.approved).toBe(false);
  });

  it('does not search and reports token_env_unset when the variable is missing', async () => {
    delete process.env[TOKEN_ENV];
    const search = okSearch();

    const status = await collect(search);

    expect(search).not.toHaveBeenCalled();
    expect(status.tokenEnvSet).toBe(false);
    expect(status.connectivity).toEqual({ state: 'not_checked', reason: 'token_env_unset' });
  });

  it('does not search when url or token_env is missing from the resolved config', async () => {
    const search = okSearch();

    const status = await collect(search, { config: { scope: 'proj-x' } });

    expect(search).not.toHaveBeenCalled();
    expect(status.connectivity.state).toBe('not_checked');
  });

  it('summarizes the most recently written run record', async () => {
    writeRecord('run-old', { status: 'empty', returned: 0, injected: 0 }, 1_000);
    writeRecord('run-new', { status: 'skipped', returned: 0, injected: 0, reason: 'unreachable' }, 2_000);

    const status = await collect(okSearch());

    expect(status.lastRun).toEqual({ runSlug: 'run-new', status: 'skipped', returned: 0, injected: 0, reason: 'unreachable' });
  });

  it('summarizes an injected run record without excerpts', async () => {
    writeRecord('run-a', { status: 'injected', returned: 3, injected: 2, excerpts: [{ excerpt: 'SECRET-EXCERPT' }] }, 1_000);

    const status = await collect(okSearch());

    expect(status.lastRun).toMatchObject({ runSlug: 'run-a', status: 'injected', returned: 3, injected: 2 });
    expect(JSON.stringify(status)).not.toContain('SECRET-EXCERPT');
  });

  it('reports no last run when no record exists', async () => {
    const status = await collect(okSearch());

    expect(status.lastRun).toBeUndefined();
  });

  describe('auto-allowed tools', () => {
    const ALL = ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'];

    it('lists the three tools when configured, approved and not disabled', async () => {
      const status = await collect(okSearch());

      expect(status.autoAllowedTools).toEqual(ALL);
      expect(status.autoAllowedTools).not.toContain('review_knowledge');
    });

    it.each([
      ['not configured', { config: undefined }],
      ['disabled: true', { config: { ...config, disabled: true } }],
      ['url not approved', { approvedUrl: undefined }],
      ['approved url is another origin', { approvedUrl: 'https://other.example.com/mcp' }],
    ])('lists none when %s', async (_label, overrides) => {
      const status = await collect(okSearch(), overrides);

      expect(status.autoAllowedTools).toEqual([]);
    });

    it('does not leak the token value through the tool list', async () => {
      const status = await collect(okSearch());

      expect(JSON.stringify(status.autoAllowedTools)).not.toContain(TOKEN_VALUE);
    });
  });
});
