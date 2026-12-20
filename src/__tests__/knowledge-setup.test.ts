import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'yaml';
import { setupKnowledge } from '../features/knowledge/knowledgeSetup.js';

const TOKEN_ENV = 'TAKT_TEST_SETUP_KB_TOKEN';
const TOKEN_VALUE = 'sekret-setup-8c41';
const URL_HTTPS = 'https://kb.example.com/mcp';
const URL_LOOPBACK = 'http://127.0.0.1:18790/mcp';

type Yaml = ReturnType<typeof parse>;

describe('setupKnowledge', () => {
  let root: string;
  let projectDir: string;
  let globalConfigPath: string;

  const projectConfigPath = () => join(projectDir, '.takt', 'config.yaml');
  const runtimePath = () => join(projectDir, '.takt', 'runtime.yaml');
  const readYaml = (path: string): Yaml => parse(readFileSync(path, 'utf-8'));
  const run = (overrides: Partial<Parameters<typeof setupKnowledge>[0]> = {}) => setupKnowledge({
    url: URL_HTTPS,
    tokenEnv: TOKEN_ENV,
    dryRun: false,
    projectDir,
    globalConfigPath,
    ...overrides,
  });
  function listFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-knowledge-setup-'));
    projectDir = join(root, 'project');
    globalConfigPath = join(root, 'global', 'config.yaml');
    mkdirSync(join(root, 'global'), { recursive: true });
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    process.env[TOKEN_ENV] = TOKEN_VALUE;
  });

  afterEach(() => {
    delete process.env[TOKEN_ENV];
    rmSync(root, { recursive: true, force: true });
  });

  it('writes the approved url and token_env to the global config', () => {
    run();

    expect(readYaml(globalConfigPath).knowledge).toEqual({ url: URL_HTTPS, token_env: TOKEN_ENV, capture: { enabled: true } });
  });

  describe('knowledge.capture', () => {
    it('enables capture in the global config only, and reports the key as written', () => {
      const result = run({ scope: 'proj-demo' });

      expect(readYaml(globalConfigPath).knowledge.capture).toEqual({ enabled: true });
      expect(readYaml(projectConfigPath()).knowledge).not.toHaveProperty('capture');
      expect(result.changes.find((change) => change.file === globalConfigPath)?.keys).toContain('knowledge.capture.enabled');
    });

    it('keeps capture.enabled: false untouched, also when setup runs again', () => {
      writeFileSync(globalConfigPath, 'knowledge:\n  capture:\n    enabled: false\n', 'utf-8');

      const result = run();
      run();

      expect(readYaml(globalConfigPath).knowledge.capture).toEqual({ enabled: false });
      expect(result.changes.find((change) => change.file === globalConfigPath)?.keys).not.toContain('knowledge.capture.enabled');
    });

    it('keeps an existing capture mapping as it is, even when it has no enabled key', () => {
      writeFileSync(globalConfigPath, 'knowledge:\n  capture:\n    max_entries: 2\n', 'utf-8');

      run();

      expect(readYaml(globalConfigPath).knowledge.capture).toEqual({ max_entries: 2 });
    });

    it('does not overwrite capture.enabled: true and stays idempotent', () => {
      run();
      const first = readFileSync(globalConfigPath, 'utf-8');
      run();

      expect(readFileSync(globalConfigPath, 'utf-8')).toBe(first);
    });

    it('does not write capture on --dry-run', () => {
      run({ dryRun: true });

      expect(existsSync(globalConfigPath)).toBe(false);
    });
  });

  it('does not create the project config when --scope is omitted', () => {
    run();

    expect(existsSync(projectConfigPath())).toBe(false);
  });

  it('writes knowledge.scope to the project config only, keeping url out of it, when --scope is given', () => {
    run({ scope: 'proj-demo' });

    expect(readYaml(projectConfigPath()).knowledge).toEqual({ scope: 'proj-demo' });
    expect(readYaml(globalConfigPath).knowledge).not.toHaveProperty('scope');
  });

  it('registers an http git-knowledge MCP server with a guidance and enables it via defaults', () => {
    run();

    const mcp = readYaml(runtimePath()).mcp;
    const server = mcp.servers['git-knowledge'];
    expect(server.type).toBe('http');
    expect(server.url).toBe(URL_HTTPS);
    expect(Object.keys(server).sort()).toEqual(['guidance', 'headers', 'type', 'url']);
    expect(typeof server.guidance).toBe('string');
    expect(server.guidance).toContain('author_type');
    expect(mcp.defaults.servers).toEqual(['git-knowledge']);
  });

  it('writes Authorization as an env reference and never the token value anywhere', () => {
    const result = run({ scope: 'proj-demo' });

    expect(readYaml(runtimePath()).mcp.servers['git-knowledge'].headers).toEqual({
      Authorization: `Bearer \${${TOKEN_ENV}}`,
    });
    for (const file of listFiles(root)) {
      expect(readFileSync(file, 'utf-8')).not.toContain(TOKEN_VALUE);
    }
    expect(JSON.stringify(result)).not.toContain(TOKEN_VALUE);
  });

  it('keeps existing config keys and comments in the global and project config', () => {
    writeFileSync(globalConfigPath, '# global header\nlanguage: ja # keep lang\nknowledge:\n  limit: 3 # keep limit\n', 'utf-8');
    writeFileSync(projectConfigPath(), '# project header\nprovider: claude\n', 'utf-8');

    run({ scope: 'proj-demo' });

    const global = readFileSync(globalConfigPath, 'utf-8');
    expect(global).toContain('# global header');
    expect(global).toContain('# keep lang');
    expect(global).toContain('# keep limit');
    expect(readYaml(globalConfigPath)).toMatchObject({ language: 'ja', knowledge: { url: URL_HTTPS, token_env: TOKEN_ENV, limit: 3 } });
    const project = readFileSync(projectConfigPath(), 'utf-8');
    expect(project).toContain('# project header');
    expect(readYaml(projectConfigPath())).toMatchObject({ provider: 'claude', knowledge: { scope: 'proj-demo' } });
  });

  it('is idempotent: running twice keeps one defaults entry, keeps comments and other servers', () => {
    writeFileSync(runtimePath(), [
      '# keep me',
      'version: 1',
      'mcp:',
      '  servers:',
      '    other:',
      '      command: node # keep inline',
      '  defaults:',
      '    servers: [other]',
      '',
    ].join('\n'), 'utf-8');

    run();
    const afterFirst = {
      runtime: readFileSync(runtimePath(), 'utf-8'),
      global: readFileSync(globalConfigPath, 'utf-8'),
    };
    run();

    const runtime = readFileSync(runtimePath(), 'utf-8');
    expect(runtime).toBe(afterFirst.runtime);
    expect(readFileSync(globalConfigPath, 'utf-8')).toBe(afterFirst.global);
    expect(runtime).toContain('# keep me');
    expect(runtime).toContain('# keep inline');
    const mcp = readYaml(runtimePath()).mcp;
    expect(mcp.defaults.servers).toEqual(['other', 'git-knowledge']);
    expect(mcp.servers.other).toEqual({ command: 'node' });
    expect(Object.keys(mcp.servers).sort()).toEqual(['git-knowledge', 'other']);
  });

  it('updates only the server url when git-knowledge is already registered, leaving defaults order and count', () => {
    writeFileSync(runtimePath(), [
      'version: 1',
      'mcp:',
      '  servers:',
      '    other:',
      '      command: node',
      '    git-knowledge:',
      '      type: http',
      '      url: https://old.example.com/mcp',
      '  defaults:',
      '    servers: [git-knowledge, other]',
      '',
    ].join('\n'), 'utf-8');

    run();

    const mcp = readYaml(runtimePath()).mcp;
    expect(mcp.defaults.servers).toEqual(['git-knowledge', 'other']);
    expect(mcp.servers['git-knowledge'].url).toBe(URL_HTTPS);
    expect(mcp.servers['git-knowledge'].headers).toEqual({ Authorization: `Bearer \${${TOKEN_ENV}}` });
  });

  it('re-running with a different token env replaces the reference instead of adding a second one', () => {
    run();
    run({ tokenEnv: 'OTHER_KB_TOKEN' });

    expect(readYaml(globalConfigPath).knowledge.token_env).toBe('OTHER_KB_TOKEN');
    expect(readYaml(runtimePath()).mcp.servers['git-knowledge'].headers).toEqual({
      Authorization: 'Bearer ${OTHER_KB_TOKEN}',
    });
  });

  describe('--token-env omitted (standalone loopback server)', () => {
    const runStandalone = (overrides: Partial<Parameters<typeof setupKnowledge>[0]> = {}) =>
      run({ url: URL_LOOPBACK, tokenEnv: undefined, ...overrides });

    it.each([
      'http://127.0.0.1:18790/mcp',
      'http://localhost:18790/mcp',
      'http://[::1]:18790/mcp',
    ])('writes only the url to the global config for %s', (url) => {
      runStandalone({ url });

      const knowledge = readYaml(globalConfigPath).knowledge;
      expect(knowledge).toEqual({ url, capture: { enabled: true } });
      expect(knowledge).not.toHaveProperty('token_env');
    });

    it('reports only knowledge.url as written for the global config', () => {
      const result = runStandalone();

      expect(result.changes.find((change) => change.file === globalConfigPath)?.keys).toEqual(['knowledge.url', 'knowledge.capture.enabled']);
    });

    it('registers git-knowledge in runtime.yaml without an Authorization header', () => {
      runStandalone();

      const mcp = readYaml(runtimePath()).mcp;
      const server = mcp.servers['git-knowledge'];
      expect(server.type).toBe('http');
      expect(server.url).toBe(URL_LOOPBACK);
      expect(Object.keys(server).sort()).toEqual(['guidance', 'type', 'url']);
      expect(mcp.defaults.servers).toEqual(['git-knowledge']);
      expect(readFileSync(runtimePath(), 'utf-8')).not.toContain('Authorization');
      expect(readFileSync(runtimePath(), 'utf-8')).not.toContain('Bearer');
    });

    it('does not warn about clear-text tokens because no token is sent', () => {
      expect(runStandalone().warnings).toEqual([]);
    });

    it('is idempotent: a second run changes nothing and reports no changes', () => {
      runStandalone({ scope: 'proj-demo' });
      const first = {
        global: readFileSync(globalConfigPath, 'utf-8'),
        runtime: readFileSync(runtimePath(), 'utf-8'),
        project: readFileSync(projectConfigPath(), 'utf-8'),
      };

      const second = runStandalone({ scope: 'proj-demo' });

      expect(second.changes).toEqual([]);
      expect(readFileSync(globalConfigPath, 'utf-8')).toBe(first.global);
      expect(readFileSync(runtimePath(), 'utf-8')).toBe(first.runtime);
      expect(readFileSync(projectConfigPath(), 'utf-8')).toBe(first.project);
    });

    it('keeps existing config keys and comments', () => {
      writeFileSync(globalConfigPath, '# global header\nlanguage: ja # keep lang\nknowledge:\n  limit: 3 # keep limit\n', 'utf-8');

      runStandalone();

      const global = readFileSync(globalConfigPath, 'utf-8');
      expect(global).toContain('# global header');
      expect(global).toContain('# keep lang');
      expect(global).toContain('# keep limit');
      expect(readYaml(globalConfigPath)).toMatchObject({ language: 'ja', knowledge: { url: URL_LOOPBACK, limit: 3 } });
    });

    it('drops a previous token_env from the global config and the Authorization header from runtime.yaml', () => {
      run({ url: URL_LOOPBACK, tokenEnv: 'OLD_TOKEN' });
      expect(readYaml(globalConfigPath).knowledge.token_env).toBe('OLD_TOKEN');

      runStandalone();

      expect(readYaml(globalConfigPath).knowledge).toEqual({ url: URL_LOOPBACK, capture: { enabled: true } });
      expect(readYaml(runtimePath()).mcp.servers['git-knowledge']).not.toHaveProperty('headers');
    });

    it('moves from standalone to shared: re-running with --token-env adds token_env and the header', () => {
      runStandalone();
      run({ url: URL_LOOPBACK, tokenEnv: TOKEN_ENV });

      expect(readYaml(globalConfigPath).knowledge).toEqual({ url: URL_LOOPBACK, token_env: TOKEN_ENV, capture: { enabled: true } });
      expect(readYaml(runtimePath()).mcp.servers['git-knowledge'].headers).toEqual({
        Authorization: `Bearer \${${TOKEN_ENV}}`,
      });
    });

    it('--dry-run reports the changes and writes no file', () => {
      const result = runStandalone({ dryRun: true });

      expect(result.changes.map((change) => change.file)).toEqual(expect.arrayContaining([globalConfigPath, runtimePath()]));
      expect(existsSync(globalConfigPath)).toBe(false);
      expect(existsSync(runtimePath())).toBe(false);
    });
  });

  describe('--token-env omitted on a non-loopback url is rejected and writes nothing', () => {
    it.each([
      ['https remote host', 'https://kb.example.com/mcp'],
      ['http remote host', 'http://kb.example.com/mcp'],
      ['userinfo that names localhost', 'http://localhost@evil.example/mcp'],
      ['a domain that starts with localhost', 'http://localhost.evil.example/mcp'],
      ['a domain that starts with 127.0.0.1', 'http://127.0.0.1.evil.example/mcp'],
      ['a private network address', 'http://192.168.0.10:18790/mcp'],
    ])('%s', (_label, url) => {
      expect(() => run({ url, tokenEnv: undefined, scope: 'proj-demo' })).toThrow(/loopback|token/i);

      expect(existsSync(globalConfigPath)).toBe(false);
      expect(existsSync(projectConfigPath())).toBe(false);
      expect(existsSync(runtimePath())).toBe(false);
    });

    it('leaves existing files byte-for-byte unchanged', () => {
      writeFileSync(globalConfigPath, '# keep\nlanguage: en\n', 'utf-8');
      writeFileSync(runtimePath(), '# keep runtime\nversion: 1\n', 'utf-8');

      expect(() => run({ tokenEnv: undefined })).toThrow();

      expect(readFileSync(globalConfigPath, 'utf-8')).toBe('# keep\nlanguage: en\n');
      expect(readFileSync(runtimePath(), 'utf-8')).toBe('# keep runtime\nversion: 1\n');
    });
  });

  describe('warnings', () => {
    it('warns for a non-localhost http url and still writes the config', () => {
      const result = run({ url: 'http://kb.example.com/mcp' });

      expect(result.warnings).toHaveLength(1);
      expect(readYaml(globalConfigPath).knowledge.url).toBe('http://kb.example.com/mcp');
    });

    it.each([
      'http://localhost:8765/mcp',
      'http://127.0.0.1:8765/mcp',
      'http://[::1]:8765/mcp',
    ])('does not warn for loopback http url %s', (url) => {
      expect(run({ url }).warnings).toEqual([]);
    });

    it('does not warn for https', () => {
      expect(run().warnings).toEqual([]);
    });

    it('does not treat a host that merely starts with localhost as loopback', () => {
      expect(run({ url: 'http://localhost.evil.example/mcp' }).warnings).toHaveLength(1);
    });
  });

  describe('rejected input writes nothing', () => {
    it.each([
      ['non-http scheme', { url: 'ftp://kb.example.com/mcp' }],
      ['not a url', { url: 'kb.example.com' }],
      ['token env with ${} syntax', { tokenEnv: '${KB_TOKEN}' }],
      ['token env with a space', { tokenEnv: 'KB TOKEN' }],
      ['empty token env', { tokenEnv: '' }],
      ['empty scope', { scope: '' }],
    ])('%s', (_label, overrides) => {
      expect(() => run(overrides)).toThrow();

      expect(existsSync(globalConfigPath)).toBe(false);
      expect(existsSync(projectConfigPath())).toBe(false);
      expect(existsSync(runtimePath())).toBe(false);
    });
  });

  describe('--dry-run', () => {
    it('writes no file but reports what would change', () => {
      const result = run({ dryRun: true, scope: 'proj-demo' });

      expect(existsSync(globalConfigPath)).toBe(false);
      expect(existsSync(projectConfigPath())).toBe(false);
      expect(existsSync(runtimePath())).toBe(false);
      const reported = result.changes.map((change) => change.file);
      expect(reported).toEqual(expect.arrayContaining([globalConfigPath, projectConfigPath(), runtimePath()]));
    });

    it('leaves existing files byte-for-byte unchanged', () => {
      writeFileSync(globalConfigPath, '# keep\nlanguage: en\n', 'utf-8');

      run({ dryRun: true });

      expect(readFileSync(globalConfigPath, 'utf-8')).toBe('# keep\nlanguage: en\n');
    });

    it('still returns the warning for a non-https url', () => {
      expect(run({ dryRun: true, url: 'http://kb.example.com/mcp' }).warnings).toHaveLength(1);
    });
  });

  it('reports written files as changes without the token value', () => {
    const result = run();

    expect(result.changes.map((change) => change.file)).toEqual(
      expect.arrayContaining([globalConfigPath, runtimePath()]),
    );
    expect(JSON.stringify(result)).not.toContain(TOKEN_VALUE);
  });
});
