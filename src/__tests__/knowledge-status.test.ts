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
    captureEnabled: false,
    runsSummary: {
      runs: 0,
      search: { ran: 0, injectedRuns: 0, injectedTotal: 0, noRecord: 0, skipReasons: {} },
      capture: { ran: 0, savedTotal: 0, skippedCandidates: 0, noRecord: 0, skipReasons: {} },
    },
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
      'Capture: disabled',
      'Last capture record: none',
      'Search summary (newest 0 runs): ran=0 injected=0 injected_total=0 no_record=0',
      'Capture summary (newest 0 runs): ran=0 saved_total=0 skipped_candidates=0 no_record=0',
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

describe('knowledge capture status', () => {
  let root: string;
  const config = { url: URL_FULL, tokenEnv: TOKEN_ENV };
  const okSearch = () => vi.fn<SearchFn>(async () => ({ ok: true, results: [] }));
  const collect = (overrides: Partial<Parameters<typeof collectKnowledgeStatus>[0]> = {}) =>
    collectKnowledgeStatus({ config, approvedUrl: APPROVED, projectCwd: root, search: okSearch(), ...overrides });

  function writeCapture(runSlug: string, record: Record<string, unknown>, mtimeSec: number): void {
    const dir = join(root, '.takt', 'runs', runSlug, 'context');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'knowledge-capture.json');
    writeFileSync(file, JSON.stringify(record), 'utf-8');
    utimesSync(file, mtimeSec, mtimeSec);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-knowledge-capture-status-'));
    process.env[TOKEN_ENV] = TOKEN_VALUE;
  });

  afterEach(() => {
    delete process.env[TOKEN_ENV];
    rmSync(root, { recursive: true, force: true });
  });

  it('reports capture disabled when the config has no capture block', async () => {
    expect((await collect()).captureEnabled).toBe(false);
  });

  it('reports capture disabled for capture.enabled: false and enabled for true', async () => {
    expect((await collect({ config: { ...config, capture: { enabled: false } } })).captureEnabled).toBe(false);
    expect((await collect({ config: { ...config, capture: { enabled: true } } })).captureEnabled).toBe(true);
  });

  it('reports capture disabled when knowledge is not configured', async () => {
    expect((await collect({ config: undefined, approvedUrl: undefined })).captureEnabled).toBe(false);
  });

  it('summarizes the most recent capture record: saved count and skip reason', async () => {
    writeCapture('run-old', { status: 'completed', saved: [{ id: 'a', title: 'A' }] }, 1_000);
    writeCapture('run-new', { status: 'skipped', reason: 'timeout', saved: [] }, 2_000);

    const status = await collect();

    expect(status.lastCapture).toEqual({ runSlug: 'run-new', status: 'skipped', saved: 0, reason: 'timeout' });
  });

  it('counts saved entries for a completed capture', async () => {
    writeCapture('run-a', { status: 'completed', saved: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] }, 1_000);

    expect((await collect()).lastCapture).toEqual({ runSlug: 'run-a', status: 'completed', saved: 2 });
  });

  it('has no last capture when no capture record exists, and does not mix up the search record', async () => {
    const dir = join(root, '.takt', 'runs', 'run-x', 'context');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'knowledge-search.json'), JSON.stringify({ status: 'empty', returned: 0, injected: 0 }), 'utf-8');

    const status = await collect();

    expect(status.lastCapture).toBeUndefined();
    expect(status.lastRun).toMatchObject({ runSlug: 'run-x' });
  });

  it('does not expose titles, reports or any token value through the status object', async () => {
    writeCapture('run-a', { status: 'completed', saved: [{ id: 'a', title: 'SECRET-TITLE' }], note: TOKEN_VALUE }, 1_000);

    expect(JSON.stringify((await collect()).lastCapture ?? null)).not.toContain('SECRET-TITLE');
    expect(JSON.stringify(await collect())).not.toContain(TOKEN_VALUE);
  });

  describe('formatKnowledgeStatusLines', () => {
    const base: KnowledgeStatus = {
      configured: true,
      urlOrigin: 'https://kb.example.com',
      tokenEnv: TOKEN_ENV,
      tokenEnvSet: true,
      loopback: false,
      approved: true,
      connectivity: { state: 'ok' },
      autoAllowedTools: ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'],
      captureEnabled: false,
      runsSummary: {
        runs: 0,
        search: { ran: 0, injectedRuns: 0, injectedTotal: 0, noRecord: 0, skipReasons: {} },
        capture: { ran: 0, savedTotal: 0, skippedCandidates: 0, noRecord: 0, skipReasons: {} },
      },
    };
    const lines = (overrides: Partial<KnowledgeStatus> = {}) => formatKnowledgeStatusLines({ ...base, ...overrides });

    it('prints Capture: disabled / enabled', () => {
      expect(lines()).toContain('Capture: disabled');
      expect(lines({ captureEnabled: true })).toContain('Capture: enabled');
    });

    it('prints "Last capture record: none" without a record', () => {
      expect(lines()).toContain('Last capture record: none');
    });

    it('prints the run, status and saved count, and the reason when skipped', () => {
      expect(lines({ lastCapture: { runSlug: 'run-1', status: 'completed', saved: 2 } }))
        .toContain('Last capture record: run-1 status=completed saved=2');
      expect(lines({ lastCapture: { runSlug: 'run-2', status: 'skipped', saved: 0, reason: 'agent_failed' } }))
        .toContain('Last capture record: run-2 status=skipped saved=0 reason=agent_failed');
    });
  });
});

describe('recent runs summary', () => {
  let root: string;

  const config = { url: URL_FULL, tokenEnv: TOKEN_ENV };
  const okSearch = () => vi.fn<SearchFn>(async () => ({ ok: true, results: [] }));
  const collect = (overrides: Partial<Parameters<typeof collectKnowledgeStatus>[0]> = {}) =>
    collectKnowledgeStatus({ config, approvedUrl: APPROVED, projectCwd: root, search: okSearch(), ...overrides });
  const linesOf = async (overrides: Partial<Parameters<typeof collectKnowledgeStatus>[0]> = {}) =>
    formatKnowledgeStatusLines(await collect(overrides));
  const line = (lines: string[], prefix: string) => lines.find((entry) => entry.startsWith(prefix));

  /** Run slugs sort by their timestamp prefix, so a larger number is a newer run. */
  const slug = (n: number) => `20261201-0000${String(n).padStart(2, '0')}-run-${n}`;

  function writeRun(n: number, files: { search?: Record<string, unknown> | string; capture?: Record<string, unknown> | string }): void {
    const dir = join(root, '.takt', 'runs', slug(n), 'context');
    mkdirSync(dir, { recursive: true });
    const write = (name: string, value: Record<string, unknown> | string | undefined) => {
      if (value === undefined) return;
      writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value), 'utf-8');
    };
    write('knowledge-search.json', files.search);
    write('knowledge-capture.json', files.capture);
  }

  const injected = (count: number, extra: Record<string, unknown> = {}) => ({
    status: 'injected', returned: count, injected: count, excerpts: [{ excerpt: 'SECRET-EXCERPT-BODY' }], ...extra,
  });
  const searchSkipped = (reason: string, extra: Record<string, unknown> = {}) => ({ status: 'skipped', returned: 0, injected: 0, reason, ...extra });
  const captured = (saved: number, skippedCandidates = 0) => ({
    status: 'completed',
    reports: [],
    saved: Array.from({ length: saved }, (_unused, i) => ({ id: `id-${i}`, title: 'SECRET-SAVED-TITLE' })),
    skipped_candidates: Array.from({ length: skippedCandidates }, () => ({ title: 'SECRET-CANDIDATE-TITLE', reason: 'SECRET-CANDIDATE-REASON' })),
  });
  const captureSkipped = (reason: string) => ({ status: 'skipped', reason, reports: [], saved: [], skipped_candidates: [] });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-knowledge-status-runs-'));
    process.env[TOKEN_ENV] = TOKEN_VALUE;
  });

  afterEach(() => {
    delete process.env[TOKEN_ENV];
    rmSync(root, { recursive: true, force: true });
  });

  it('summarizes search runs: runs executed, injected runs, injected total and average, skip reasons', async () => {
    writeRun(1, { search: injected(2) });
    writeRun(2, { search: { status: 'empty', returned: 0, injected: 0 } });
    writeRun(3, { search: searchSkipped('unreachable') });
    writeRun(4, { search: injected(1) });
    writeRun(5, { search: searchSkipped('unreachable') });
    writeRun(6, { search: searchSkipped('auth_failed') });

    const lines = await linesOf();

    const summary = line(lines, 'Search summary');
    expect(summary).toMatch(/ran=6\b/);
    expect(summary).toMatch(/injected=2\b/);
    expect(summary).toMatch(/injected_total=3\b/);
    expect(summary).toMatch(/injected_avg=0\.5/);
    expect(line(lines, 'Search skip reasons')).toMatch(/unreachable=2\b.*auth_failed=1\b/);
  });

  it('summarizes capture runs: runs executed, saved total, skipped candidates, skip reasons', async () => {
    writeRun(1, { capture: captured(2, 1) });
    writeRun(2, { capture: captured(0, 3) });
    writeRun(3, { capture: captureSkipped('agent_failed') });
    writeRun(4, { capture: captureSkipped('timeout') });
    writeRun(5, { capture: captureSkipped('agent_failed') });

    const lines = await linesOf();

    const summary = line(lines, 'Capture summary');
    expect(summary).toMatch(/ran=5\b/);
    expect(summary).toMatch(/saved_total=2\b/);
    expect(summary).toMatch(/skipped_candidates=4\b/);
    expect(line(lines, 'Capture skip reasons')).toMatch(/agent_failed=2\b.*timeout=1\b/);
  });

  it('uses the 10 newest runs by default', async () => {
    for (let n = 1; n <= 12; n += 1) writeRun(n, { search: injected(1) });

    const summary = line(await linesOf(), 'Search summary');

    expect(summary).toMatch(/ran=10\b/);
    expect(summary).toMatch(/injected_total=10\b/);
  });

  it('limits the summary to the newest N runs when runs is given', async () => {
    writeRun(1, { search: injected(5) });
    writeRun(2, { search: injected(5) });
    writeRun(3, { search: injected(1) });
    writeRun(4, { search: searchSkipped('unreachable') });
    writeRun(5, { search: injected(2) });

    const summary = line(await linesOf({ runs: 3 }), 'Search summary');

    expect(summary).toMatch(/ran=3\b/);
    expect(summary).toMatch(/injected=2\b/);
    expect(summary).toMatch(/injected_total=3\b/);
  });

  it('ignores non-run directories such as debug-* when picking the newest N runs', async () => {
    for (let n = 1; n <= 5; n += 1) writeRun(n, { search: injected(1), capture: captured(1) });
    mkdirSync(join(root, '.takt', 'runs', 'debug-20261207T063433', 'logs'), { recursive: true });

    const lines = await linesOf({ runs: 3 });

    expect(line(lines, 'Search summary')).toMatch(/ran=3\b.*injected_total=3\b.*no_record=0\b/);
    expect(line(lines, 'Capture summary')).toMatch(/ran=3\b.*no_record=0\b/);
  });

  it('keeps the default 10 newest runs when debug-* directories exist', async () => {
    for (let n = 1; n <= 12; n += 1) writeRun(n, { search: injected(1) });
    mkdirSync(join(root, '.takt', 'runs', 'debug-20261207T063433', 'logs'), { recursive: true });

    const summary = line(await linesOf(), 'Search summary');

    expect(summary).toMatch(/ran=10\b.*no_record=0\b/);
  });

  it('counts runs without a record as no record instead of failing, and excludes them from the totals', async () => {
    writeRun(1, { search: injected(2) });
    writeRun(2, {});
    writeRun(3, { capture: captured(1) });

    const lines = await linesOf({ runs: 3 });

    expect(line(lines, 'Search summary')).toMatch(/ran=1\b.*no_record=2\b/);
    expect(line(lines, 'Capture summary')).toMatch(/ran=1\b.*no_record=2\b/);
  });

  it('counts a broken JSON record as no record without failing, including when it is the newest record', async () => {
    writeRun(1, { search: injected(2), capture: captured(1) });
    writeRun(2, { search: '{ not json', capture: '' });
    writeRun(3, { search: '[1, 2', capture: '{"status":' });

    const status = await collect();
    const lines = formatKnowledgeStatusLines(status);

    expect(line(lines, 'Search summary')).toMatch(/ran=1\b.*injected_total=2\b.*no_record=2\b/);
    expect(line(lines, 'Capture summary')).toMatch(/ran=1\b.*saved_total=1\b.*no_record=2\b/);
    expect(status.lastRun).toBeUndefined();
    expect(status.lastCapture).toBeUndefined();
  });

  it('counts a record with unusable field types as no record instead of printing NaN', async () => {
    writeRun(1, { search: injected(2) });
    writeRun(2, { search: { status: 'injected', returned: 'many', injected: 'lots' } });

    const lines = await linesOf();

    expect(line(lines, 'Search summary')).toMatch(/ran=1\b.*no_record=1\b/);
    expect(lines.join('\n')).not.toContain('NaN');
  });

  it('keeps the existing last run and last capture lines next to the summary', async () => {
    writeRun(1, { search: injected(2), capture: captured(1) });

    const lines = await linesOf();

    expect(line(lines, 'Last run record:')).toContain('run-1');
    expect(line(lines, 'Last capture record:')).toContain('run-1');
    expect(line(lines, 'Search summary')).toBeDefined();
  });

  describe('token_env_unset guidance', () => {
    const hints = (lines: string[]) => lines.filter((entry) => entry.startsWith('Hint:'));

    it('shows the daemon environment hint with the summary when most recent runs skipped for token_env_unset', async () => {
      writeRun(1, { search: injected(1) });
      writeRun(2, { search: searchSkipped('token_env_unset') });
      writeRun(3, { search: searchSkipped('token_env_unset') });
      writeRun(4, { search: searchSkipped('token_env_unset') });

      const lines = await linesOf();

      expect(line(lines, 'Search skip reasons')).toMatch(/token_env_unset=3\b/);
      expect(hints(lines)).toHaveLength(1);
      expect(hints(lines)[0]).toMatch(/daemon/i);
      expect(hints(lines)[0]).toMatch(/environment/i);
    });

    it('shows no hint when token_env_unset skips are few and the newest run is fine', async () => {
      writeRun(1, { search: searchSkipped('token_env_unset') });
      writeRun(2, { search: injected(1) });
      writeRun(3, { search: injected(1) });
      writeRun(4, { search: injected(1) });

      expect(hints(await linesOf())).toEqual([]);
    });

    it('shows no hint for other skip reasons even when most runs skipped', async () => {
      writeRun(1, { search: searchSkipped('unreachable') });
      writeRun(2, { search: searchSkipped('unreachable') });
      writeRun(3, { search: searchSkipped('auth_failed') });

      expect(hints(await linesOf())).toEqual([]);
    });

    it('still shows the hint when only the newest run skipped for token_env_unset', async () => {
      writeRun(1, { search: injected(1) });
      writeRun(2, { search: injected(1) });
      writeRun(3, { search: injected(1) });
      writeRun(4, { search: searchSkipped('token_env_unset') });

      const lines = await linesOf();
      const status = await collect();

      expect(status.lastRun?.reason).toBe('token_env_unset');
      expect(hints(lines)).toHaveLength(1);
    });

    it('does not count runs without a record toward "most runs"', async () => {
      writeRun(1, { search: searchSkipped('token_env_unset') });
      writeRun(2, { search: injected(1) });
      writeRun(3, {});
      writeRun(4, {});
      writeRun(5, {});

      // 1 of the 2 runs that have a search record skipped: not a majority, and the newest records are empty.
      expect(hints(await linesOf({ runs: 5 }))).toEqual([]);
    });
  });

  describe('safe output', () => {
    it('prints counts and reason codes only: no excerpt, error detail, saved title, candidate text or token value', async () => {
      writeRun(1, { search: injected(2, { detail: 'DETAIL-WITH-TOKEN-sekret-status-77af' }), capture: captured(2, 2) });
      writeRun(2, {
        search: searchSkipped('unreachable', { detail: `ERROR-BODY ${TOKEN_VALUE}` }),
        capture: captureSkipped('agent_failed'),
      });

      const status = await collect();
      const text = `${formatKnowledgeStatusLines(status).join('\n')}\n${JSON.stringify(status)}`;

      for (const secret of ['SECRET-EXCERPT-BODY', 'DETAIL-WITH-TOKEN', 'ERROR-BODY', 'SECRET-SAVED-TITLE', 'SECRET-CANDIDATE-TITLE', 'SECRET-CANDIDATE-REASON', TOKEN_VALUE]) {
        expect(text).not.toContain(secret);
      }
      expect(text).toContain('unreachable');
      expect(text).toContain('agent_failed');
    });
  });
});
