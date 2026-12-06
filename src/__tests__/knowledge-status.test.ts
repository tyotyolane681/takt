import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectKnowledgeStatus, formatKnowledgeStatusLines, type KnowledgeStatus } from '../features/knowledge/knowledgeStatus.js';
import type { searchKnowledge } from '../infra/knowledge/knowledgeSearchClient.js';

type SearchFn = typeof searchKnowledge;

const TOKEN_ENV = 'TAKT_TEST_STATUS_KB_TOKEN';
const TOKEN_VALUE = 'sekret-status-77af';
const URL_FULL = 'https://kb.example.com/mcp?key=q#frag';
const APPROVED = 'https://kb.example.com/mcp';
const LOOPBACK = 'http://127.0.0.1:18790/mcp';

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

  describe('loopback url without token_env (standalone local server)', () => {
    const standalone = { url: LOOPBACK };

    it('checks connectivity without a token env name and reports ok', async () => {
      const search = okSearch();

      const status = await collect(search, { config: standalone, approvedUrl: LOOPBACK });

      expect(search).toHaveBeenCalledTimes(1);
      expect(search.mock.calls[0]?.[0].url).toBe(LOOPBACK);
      expect(search.mock.calls[0]?.[0].tokenEnv).toBeUndefined();
      expect(status.connectivity).toEqual({ state: 'ok' });
      expect(status.configured).toBe(true);
      expect(status.approved).toBe(true);
      expect(status.urlOrigin).toBe('http://127.0.0.1:18790');
    });

    it('reports no token env name and no token presence', async () => {
      const status = await collect(okSearch(), { config: standalone, approvedUrl: LOOPBACK });

      expect(status.tokenEnv).toBeUndefined();
      expect(status.tokenEnvSet).toBeUndefined();
    });

    it('lists the three auto-allowed tools', async () => {
      const status = await collect(okSearch(), { config: standalone, approvedUrl: LOOPBACK });

      expect(status.autoAllowedTools).toEqual(['search_knowledge', 'propose_knowledge', 'deprecate_knowledge']);
    });

    it('does not search and lists no tools when the url is not approved', async () => {
      const search = okSearch();

      const status = await collect(search, { config: standalone, approvedUrl: 'http://127.0.0.1:18791/mcp' });

      expect(search).not.toHaveBeenCalled();
      expect(status.connectivity).toEqual({ state: 'not_checked', reason: 'url_not_approved' });
      expect(status.autoAllowedTools).toEqual([]);
    });

    it('reports a failed connection reason', async () => {
      const status = await collect(vi.fn<SearchFn>(async () => ({ ok: false, reason: 'unreachable' })), {
        config: standalone, approvedUrl: LOOPBACK,
      });

      expect(status.connectivity).toEqual({ state: 'failed', reason: 'unreachable' });
    });
  });

  it.each([
    ['a remote host', 'https://kb.example.com/mcp'],
    ['userinfo that names localhost', 'http://localhost@evil.example/mcp'],
    ['a localhost-prefixed domain', 'http://localhost.evil.example/mcp'],
  ])('does not search and lists no tools for %s without token_env', async (_label, url) => {
    const search = okSearch();

    const status = await collect(search, { config: { url }, approvedUrl: url });

    expect(search).not.toHaveBeenCalled();
    expect(status.connectivity).toEqual({ state: 'not_checked', reason: 'not_configured' });
    expect(status.autoAllowedTools).toEqual([]);
  });

  it('keeps the token_env_unset last-run reason so the CLI can show the daemon guidance', async () => {
    writeRecord('run-daemon', { status: 'skipped', returned: 0, injected: 0, reason: 'token_env_unset' }, 3_000);

    const status = await collect(okSearch());

    expect(status.lastRun).toMatchObject({ runSlug: 'run-daemon', status: 'skipped', reason: 'token_env_unset' });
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

describe('formatKnowledgeStatusLines', () => {
  const base: KnowledgeStatus = {
    configured: true,
    urlOrigin: 'http://127.0.0.1:18790',
    loopback: true,
    approved: true,
    connectivity: { state: 'ok' },
    autoAllowedTools: ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'],
  };
  const lines = (overrides: Partial<KnowledgeStatus> = {}) => formatKnowledgeStatusLines({ ...base, ...overrides });
  const tokenLine = (overrides: Partial<KnowledgeStatus> = {}) => lines(overrides).find((line) => line.startsWith('Token env:'));
  const hint = (overrides: Partial<KnowledgeStatus> = {}) => lines(overrides).filter((line) => line.startsWith('Hint:'));
  const lastRun = (reason?: string) => ({ runSlug: 'run-1', status: 'skipped', returned: 0, injected: 0, ...(reason === undefined ? {} : { reason }) });

  it('shows (none, loopback) for a loopback url without token_env', () => {
    expect(tokenLine()).toBe('Token env: (none, loopback)');
  });

  it.each([
    [true, 'Token env: KB_TOKEN (set)'],
    [false, 'Token env: KB_TOKEN (not set)'],
  ])('shows the env name and presence when token_env is set (tokenEnvSet=%s)', (tokenEnvSet, expected) => {
    expect(tokenLine({ tokenEnv: 'KB_TOKEN', tokenEnvSet, loopback: false })).toBe(expected);
  });

  it('prefers the shared-mode line over loopback when token_env is set on a loopback url', () => {
    expect(tokenLine({ tokenEnv: 'KB_TOKEN', tokenEnvSet: true, loopback: true })).toBe('Token env: KB_TOKEN (set)');
  });

  it('says knowledge is not enabled for a non-loopback url without token_env', () => {
    const line = tokenLine({ loopback: false, urlOrigin: 'https://kb.example.com' });

    expect(line).toBe('Token env: (not set) - a token_env is required unless the url is loopback, so knowledge is not enabled');
    expect(line).not.toContain('(none, loopback)');
  });

  it('prints the daemon hint only when the last run was skipped with token_env_unset', () => {
    const [line] = hint({ lastRun: lastRun('token_env_unset') });

    expect(line).toContain('daemon');
    expect(line).toContain('token environment variable');
  });

  it.each([
    ['another reason', { lastRun: lastRun('auth_failed') }],
    ['a last run without a reason', { lastRun: lastRun() }],
    ['no last run', {}],
  ])('prints no daemon hint for %s', (_label, overrides) => {
    expect(hint(overrides)).toEqual([]);
  });

  it('keeps the other lines: server, approval, tools, connectivity and last run', () => {
    expect(lines({ lastRun: lastRun('unreachable'), connectivity: { state: 'failed', reason: 'unreachable' } })).toEqual([
      'Server: http://127.0.0.1:18790',
      'Token env: (none, loopback)',
      'Approved by global config: yes',
      'Auto-allowed agent tools: git-knowledge.search_knowledge, git-knowledge.propose_knowledge, git-knowledge.deprecate_knowledge (strict-readonly agents and report/status phases: search_knowledge only)',
      'Connectivity: failed (unreachable)',
      'Last run record: run-1 status=skipped returned=0 injected=0 reason=unreachable',
    ]);
    expect(lines({ autoAllowedTools: [], approved: false })).toContain('Auto-allowed agent tools: none');
  });

  it('renders what collectKnowledgeStatus returns for a loopback standalone config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'takt-knowledge-status-format-'));
    try {
      const status = await collectKnowledgeStatus({
        config: { url: 'http://127.0.0.1:18790/mcp' },
        approvedUrl: 'http://127.0.0.1:18790/mcp',
        projectCwd: root,
        search: async () => ({ ok: true, results: [] }),
      });

      expect(formatKnowledgeStatusLines(status)).toContain('Token env: (none, loopback)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
