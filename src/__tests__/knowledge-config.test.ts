import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { GlobalConfigSchema, ProjectConfigSchema } from '../core/models/index.js';

const testDir = join(tmpdir(), `takt-knowledge-config-test-${randomUUID()}`);
// The global config path comes from TAKT_CONFIG_DIR, which test-setup.ts isolates per test.
const getGlobalConfigPath = () => join(process.env.TAKT_CONFIG_DIR as string, 'config.yaml');

const {
  normalizeKnowledgeConfig,
  denormalizeKnowledgeConfig,
  resolveKnowledgeConfig,
  isLoopbackUrl,
  isKnowledgeUrlApproved,
} = await import('../infra/config/knowledgeConfig.js');
const { loadProjectConfig, saveProjectConfig } = await import('../infra/config/project/projectConfig.js');
const { loadGlobalConfig, saveGlobalConfig, invalidateGlobalConfigCache } = await import('../infra/config/global/globalConfig.js');
const { resolveConfigValue, invalidateAllResolvedConfigCache } = await import('../infra/config/resolveConfigValue.js');

const FULL_RAW = {
  url: 'https://knowledge.example.com/mcp',
  token_env: 'AI_KNOWLEDGE_TOKEN',
  scope: 'common',
  disabled: false,
  limit: 3,
  min_score: 1.5,
  timeout_ms: 2000,
};

const FULL_CONFIG = {
  url: 'https://knowledge.example.com/mcp',
  tokenEnv: 'AI_KNOWLEDGE_TOKEN',
  scope: 'common',
  disabled: false,
  limit: 3,
  minScore: 1.5,
  timeoutMs: 2000,
};

describe('knowledge config schema', () => {
  it.each([
    ['project', ProjectConfigSchema],
    ['global', GlobalConfigSchema],
  ] as const)('%s config accepts all knowledge keys', (_name, schema) => {
    const parsed = schema.parse({ knowledge: FULL_RAW });
    expect(parsed.knowledge).toEqual(FULL_RAW);
  });

  it.each([
    ['project', ProjectConfigSchema],
    ['global', GlobalConfigSchema],
  ] as const)('%s config rejects keys that would hold a token value', (_name, schema) => {
    expect(() => schema.parse({ knowledge: { url: 'https://k.example/mcp', token: 'secret' } })).toThrow();
    expect(() => schema.parse({ knowledge: { url: 'https://k.example/mcp', api_key: 'secret' } })).toThrow();
  });

  it.each([
    ['limit zero', { limit: 0 }],
    ['limit above 50', { limit: 51 }],
    ['limit fractional', { limit: 1.5 }],
    ['timeout zero', { timeout_ms: 0 }],
    ['timeout negative', { timeout_ms: -1 }],
    ['min_score not a number', { min_score: 'high' }],
    ['disabled not boolean', { disabled: 'yes' }],
  ])('rejects invalid value: %s', (_label, knowledge) => {
    expect(() => ProjectConfigSchema.parse({ knowledge })).toThrow();
  });

  it('does not require knowledge', () => {
    expect(ProjectConfigSchema.parse({}).knowledge).toBeUndefined();
  });
});

describe('knowledge config normalize / denormalize', () => {
  it('maps snake_case yaml keys to camelCase and back without loss', () => {
    const normalized = normalizeKnowledgeConfig(FULL_RAW);
    expect(normalized).toEqual(FULL_CONFIG);
    expect(denormalizeKnowledgeConfig(normalized)).toEqual(FULL_RAW);
  });

  it('returns undefined for absent or empty config', () => {
    expect(normalizeKnowledgeConfig(undefined)).toBeUndefined();
    expect(denormalizeKnowledgeConfig(undefined)).toBeUndefined();
  });

  it('keeps disabled: true distinct from absent (explicit false and true both survive)', () => {
    expect(normalizeKnowledgeConfig({ url: 'https://k.example/mcp', disabled: true })?.disabled).toBe(true);
    expect(normalizeKnowledgeConfig({ url: 'https://k.example/mcp', disabled: false })?.disabled).toBe(false);
  });
});

describe('knowledge config resolution priority', () => {
  it('merges per field with project over global', () => {
    const resolved = resolveKnowledgeConfig(
      { scope: 'proj-a', limit: 2 },
      { url: 'https://g.example/mcp', tokenEnv: 'G_TOKEN', scope: 'common', limit: 9, minScore: 3 },
    );
    expect(resolved).toEqual({
      url: 'https://g.example/mcp',
      tokenEnv: 'G_TOKEN',
      scope: 'proj-a',
      limit: 2,
      minScore: 3,
    });
  });

  it('project disabled: false overrides global disabled: true', () => {
    const resolved = resolveKnowledgeConfig({ disabled: false }, { url: 'https://g.example/mcp', disabled: true });
    expect(resolved?.disabled).toBe(false);
    expect(resolved?.url).toBe('https://g.example/mcp');
  });

  it('leaves token_env undefined when neither layer sets it (loopback standalone config)', () => {
    const resolved = resolveKnowledgeConfig({ scope: 'proj-a' }, { url: 'http://127.0.0.1:18790/mcp' });
    expect(resolved).toEqual({ url: 'http://127.0.0.1:18790/mcp', scope: 'proj-a' });
    expect(resolved?.tokenEnv).toBeUndefined();
  });

  it('is undefined when neither layer defines knowledge', () => {
    expect(resolveKnowledgeConfig(undefined, undefined)).toBeUndefined();
  });
});

describe('isLoopbackUrl', () => {
  it.each([
    'http://localhost/mcp',
    'http://localhost:18790/mcp',
    'http://127.0.0.1:18790/mcp',
    'https://127.0.0.1/mcp',
    'http://[::1]:18790/mcp',
    'http://[0:0:0:0:0:0:0:1]:18790/mcp',
    'http://LOCALHOST:8765/mcp',
  ])('accepts the loopback url %s', (url) => {
    expect(isLoopbackUrl(url)).toBe(true);
  });

  it.each([
    ['userinfo that names localhost', 'http://localhost@evil.example/mcp'],
    ['userinfo with a password that names localhost', 'http://localhost:pw@evil.example/mcp'],
    ['a domain that starts with localhost', 'http://localhost.evil.example/mcp'],
    ['a domain that starts with 127.0.0.1', 'http://127.0.0.1.evil.example/mcp'],
    ['a domain that ends with localhost', 'http://notlocalhost/mcp'],
    ['another 127.x address', 'http://127.0.0.2/mcp'],
    ['the unspecified address', 'http://0.0.0.0/mcp'],
    ['a private network address', 'http://192.168.0.10/mcp'],
    ['a public https host', 'https://kb.example.com/mcp'],
    ['a loopback name only in the path', 'https://kb.example.com/localhost'],
    ['a loopback name only in the query', 'https://kb.example.com/mcp?host=127.0.0.1'],
    ['a string that is not a url', 'localhost'],
    ['an empty string', ''],
  ])('rejects %s', (_label, url) => {
    expect(isLoopbackUrl(url)).toBe(false);
  });

  it('judges by host name only: a different port on loopback is still loopback, but is not an approved destination', () => {
    expect(isLoopbackUrl('http://127.0.0.1:18791/mcp')).toBe(true);
    expect(isKnowledgeUrlApproved('http://127.0.0.1:18791/mcp', 'http://127.0.0.1:18790/mcp')).toBe(false);
    expect(isKnowledgeUrlApproved('http://127.0.0.1:18790/other', 'http://127.0.0.1:18790/mcp')).toBe(true);
  });
});

describe('knowledge config load / save / resolveConfigValue', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = join(testDir, `project-${randomUUID()}`);
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
  });

  afterEach(() => {
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('project config round-trips knowledge through save and load', () => {
    writeFileSync(join(projectDir, '.takt', 'config.yaml'), '', 'utf-8');
    const loaded = loadProjectConfig(projectDir);
    saveProjectConfig(projectDir, { ...loaded, knowledge: FULL_CONFIG });

    const yaml = parseYaml(readFileSync(join(projectDir, '.takt', 'config.yaml'), 'utf-8')) as Record<string, unknown>;
    expect(yaml.knowledge).toEqual(FULL_RAW);
    expect(loadProjectConfig(projectDir).knowledge).toEqual(FULL_CONFIG);
  });

  it('global config round-trips knowledge through save and load', () => {
    writeFileSync(getGlobalConfigPath(), '', 'utf-8');
    const loaded = loadGlobalConfig();
    saveGlobalConfig({ ...loaded, knowledge: FULL_CONFIG });
    invalidateGlobalConfigCache();

    const yaml = parseYaml(readFileSync(getGlobalConfigPath(), 'utf-8')) as Record<string, unknown>;
    expect(yaml.knowledge).toEqual(FULL_RAW);
    expect(loadGlobalConfig().knowledge).toEqual(FULL_CONFIG);
  });

  it('resolveConfigValue merges project over global per field', () => {
    writeFileSync(getGlobalConfigPath(), [
      'knowledge:',
      '  url: https://g.example/mcp',
      '  token_env: G_TOKEN',
      '  scope: common',
      '',
    ].join('\n'), 'utf-8');
    writeFileSync(join(projectDir, '.takt', 'config.yaml'), [
      'knowledge:',
      '  scope: proj-a',
      '',
    ].join('\n'), 'utf-8');

    expect(resolveConfigValue(projectDir, 'knowledge')).toEqual({
      url: 'https://g.example/mcp',
      tokenEnv: 'G_TOKEN',
      scope: 'proj-a',
    });
  });

  it('resolveConfigValue is undefined when no layer configures knowledge', () => {
    writeFileSync(getGlobalConfigPath(), '', 'utf-8');
    writeFileSync(join(projectDir, '.takt', 'config.yaml'), '', 'utf-8');
    expect(resolveConfigValue(projectDir, 'knowledge')).toBeUndefined();
  });
});

describe('knowledge capture config', () => {
  const CAPTURE_RAW = {
    enabled: true,
    max_entries: 2,
    max_report_chars: 12000,
    timeout_ms: 90000,
    provider: 'claude-headless',
    model: 'sonnet',
  };
  const CAPTURE_CONFIG = {
    enabled: true,
    maxEntries: 2,
    maxReportChars: 12000,
    timeoutMs: 90000,
    provider: 'claude-headless',
    model: 'sonnet',
  };

  it.each([
    ['project', ProjectConfigSchema],
    ['global', GlobalConfigSchema],
  ] as const)('%s config accepts every capture key', (_name, schema) => {
    const parsed = schema.parse({ knowledge: { ...FULL_RAW, capture: CAPTURE_RAW } });
    expect(parsed.knowledge?.capture).toEqual(CAPTURE_RAW);
  });

  it('accepts capture with only the enabled switch', () => {
    expect(ProjectConfigSchema.parse({ knowledge: { capture: { enabled: true } } }).knowledge?.capture).toEqual({ enabled: true });
  });

  it.each([
    ['unknown capture key', { token: 'secret' }],
    ['enabled not boolean', { enabled: 'yes' }],
    ['max_entries zero', { max_entries: 0 }],
    ['max_entries negative', { max_entries: -1 }],
    ['max_entries fractional', { max_entries: 1.5 }],
    ['max_entries string', { max_entries: 'three' }],
    ['max_report_chars zero', { max_report_chars: 0 }],
    ['max_report_chars negative', { max_report_chars: -5 }],
    ['timeout_ms zero', { timeout_ms: 0 }],
    ['timeout_ms negative', { timeout_ms: -1 }],
    ['provider empty', { provider: '' }],
    ['model not a string', { model: 5 }],
  ])('rejects invalid capture value: %s', (_label, capture) => {
    expect(() => ProjectConfigSchema.parse({ knowledge: { capture } })).toThrow();
    expect(() => GlobalConfigSchema.parse({ knowledge: { capture } })).toThrow();
  });

  it('maps snake_case capture keys to camelCase and back without loss', () => {
    const normalized = normalizeKnowledgeConfig({ ...FULL_RAW, capture: CAPTURE_RAW });
    expect(normalized).toEqual({ ...FULL_CONFIG, capture: CAPTURE_CONFIG });
    expect(denormalizeKnowledgeConfig(normalized)).toEqual({ ...FULL_RAW, capture: CAPTURE_RAW });
  });

  it('keeps capture.enabled: false distinct from absent', () => {
    expect(normalizeKnowledgeConfig({ capture: { enabled: false } })?.capture?.enabled).toBe(false);
    expect(normalizeKnowledgeConfig({ url: 'https://k.example/mcp' })?.capture).toBeUndefined();
  });

  it('merges capture per field: project wins on its fields, global capture fields remain', () => {
    const resolved = resolveKnowledgeConfig(
      { capture: { maxEntries: 1, model: 'haiku' } },
      { url: 'https://g.example/mcp', capture: { enabled: true, maxEntries: 5, timeoutMs: 30000, provider: 'codex' } },
    );
    expect(resolved?.capture).toEqual({
      enabled: true,
      maxEntries: 1,
      timeoutMs: 30000,
      provider: 'codex',
      model: 'haiku',
    });
  });

  it('project capture.enabled: false overrides global capture.enabled: true', () => {
    const resolved = resolveKnowledgeConfig(
      { capture: { enabled: false } },
      { url: 'https://g.example/mcp', capture: { enabled: true } },
    );
    expect(resolved?.capture?.enabled).toBe(false);
  });

  it('does not invent capture defaults at resolve time (disabled by default means absent)', () => {
    const resolved = resolveKnowledgeConfig({ scope: 'proj-a' }, { url: 'https://g.example/mcp' });
    expect(resolved?.capture).toBeUndefined();
  });

  describe('through the config files', () => {
    let projectDir: string;

    beforeEach(() => {
      projectDir = join(testDir, `capture-project-${randomUUID()}`);
      mkdirSync(join(projectDir, '.takt'), { recursive: true });
      invalidateGlobalConfigCache();
      invalidateAllResolvedConfigCache();
    });

    afterEach(() => {
      invalidateGlobalConfigCache();
      invalidateAllResolvedConfigCache();
      rmSync(testDir, { recursive: true, force: true });
    });

    it('project config round-trips capture through save and load', () => {
      writeFileSync(join(projectDir, '.takt', 'config.yaml'), '', 'utf-8');
      const loaded = loadProjectConfig(projectDir);
      saveProjectConfig(projectDir, { ...loaded, knowledge: { ...FULL_CONFIG, capture: CAPTURE_CONFIG } });

      const yaml = parseYaml(readFileSync(join(projectDir, '.takt', 'config.yaml'), 'utf-8')) as { knowledge: Record<string, unknown> };
      expect(yaml.knowledge.capture).toEqual(CAPTURE_RAW);
      expect(loadProjectConfig(projectDir).knowledge?.capture).toEqual(CAPTURE_CONFIG);
    });

    it('global config round-trips capture through save and load', () => {
      writeFileSync(getGlobalConfigPath(), '', 'utf-8');
      const loaded = loadGlobalConfig();
      saveGlobalConfig({ ...loaded, knowledge: { ...FULL_CONFIG, capture: CAPTURE_CONFIG } });
      invalidateGlobalConfigCache();

      const yaml = parseYaml(readFileSync(getGlobalConfigPath(), 'utf-8')) as { knowledge: Record<string, unknown> };
      expect(yaml.knowledge.capture).toEqual(CAPTURE_RAW);
      expect(loadGlobalConfig().knowledge?.capture).toEqual(CAPTURE_CONFIG);
    });

    it('resolveConfigValue merges project capture over global capture per field', () => {
      writeFileSync(getGlobalConfigPath(), [
        'knowledge:',
        '  url: https://g.example/mcp',
        '  token_env: G_TOKEN',
        '  capture:',
        '    enabled: true',
        '    max_entries: 5',
        '',
      ].join('\n'), 'utf-8');
      writeFileSync(join(projectDir, '.takt', 'config.yaml'), [
        'knowledge:',
        '  capture:',
        '    max_entries: 1',
        '',
      ].join('\n'), 'utf-8');

      expect(resolveConfigValue(projectDir, 'knowledge')?.capture).toEqual({ enabled: true, maxEntries: 1 });
    });
  });
});
