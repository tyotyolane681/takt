import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createManagerConversationPlan } from '../features/manager/conversationPlan.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createConversationRuntime } from '../features/manager/conversationRuntime.js';
import * as managerMcp from '../features/manager/managerMcp.js';
import { makeProvider } from './test-helpers.js';
import { createManagerTurnExecutor } from '../features/manager/turnExecutor.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import * as providers from '../infra/providers/index.js';
import * as mcpAdapters from '../infra/providers/mcp/index.js';
import { MockProvider } from '../infra/providers/mock.js';
import type { ProviderAgent } from '../infra/providers/types.js';

const KB_URL = 'https://kb.example.com/mcp';
const TOKEN_ENV = 'TAKT_TEST_MANAGER_KB_TOKEN';
const SEARCH = 'mcp__git-knowledge__search_knowledge';
const PROPOSE = 'mcp__git-knowledge__propose_knowledge';

describe('manager access to git-knowledge tools', () => {
  let cwd: string;

  beforeEach(() => {
    const root = join(process.cwd(), '.tmp');
    mkdirSync(root, { recursive: true });
    cwd = mkdtempSync(join(root, 'manager-kb-'));
    mkdirSync(join(cwd, '.takt'));
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: claude\nlanguage: en\n');
    process.env[TOKEN_ENV] = 'fixture-token-value';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env[TOKEN_ENV];
    invalidateGlobalConfigCache();
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeGlobalConfig(knowledge: string | undefined): void {
    mkdirSync(getGlobalConfigDir(), { recursive: true });
    writeFileSync(join(getGlobalConfigDir(), 'config.yaml'), knowledge === undefined ? '' : `knowledge:\n${knowledge}\n`);
    invalidateGlobalConfigCache();
  }

  function writeRuntime(withKnowledgeServer: boolean): void {
    writeFileSync(join(cwd, '.takt', 'runtime.yaml'), [
      'version: 1', 'mcp:', '  servers:',
      '    other:', '      command: /other',
      ...(withKnowledgeServer ? ['    git-knowledge:', '      type: http', `      url: ${KB_URL}`] : []),
      '  defaults:', `    servers: [other${withKnowledgeServer ? ', git-knowledge' : ''}]`,
    ].join('\n'));
  }

  async function allowedToolsOfTurn(): Promise<string[] | undefined> {
    const provider = new MockProvider();
    const call = vi.fn<ProviderAgent['call']>().mockResolvedValue({
      persona: 'manager', status: 'done', timestamp: new Date(), content: JSON.stringify({ message: 'ok', summary: null }),
    });
    vi.spyOn(provider, 'setup').mockReturnValue({ call });
    vi.spyOn(providers, 'getProvider').mockReturnValue(provider);
    const session = createManagerTurnExecutor(cwd, createManagerConversationPlan(cwd, {}));
    await session.execute({ prompt: 'turn', sessionId: undefined, assignment: { kind: 'repository', repositoryDirectory: cwd }, abortSignal: new AbortController().signal });
    return call.mock.calls[0]![1].allowedTools;
  }

  async function codexAllowlistOfTurn(): Promise<Record<string, readonly string[]> | undefined> {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: codex\nlanguage: en\n');
    const provider = new MockProvider();
    const call = vi.fn<ProviderAgent['call']>().mockResolvedValue({
      persona: 'manager', status: 'done', timestamp: new Date(), content: JSON.stringify({ message: 'ok', summary: null }),
    });
    vi.spyOn(provider, 'setup').mockReturnValue({ call });
    vi.spyOn(providers, 'getProvider').mockReturnValue(provider);
    const prepare = vi.fn(async () => ({ dispose: vi.fn(async () => {}) }));
    vi.spyOn(mcpAdapters, 'createMcpAdapter').mockReturnValue({ validate: vi.fn(), prepare, classifyFailure: () => ({ category: 'provider_error' }) });
    const session = createManagerTurnExecutor(cwd, createManagerConversationPlan(cwd, {}));
    await session.execute({ prompt: 'turn', sessionId: undefined, assignment: { kind: 'repository', repositoryDirectory: cwd }, abortSignal: new AbortController().signal });
    return (prepare.mock.calls[0] as unknown as [unknown, { toolApprovalAllowlist?: Record<string, readonly string[]> }])[1].toolApprovalAllowlist;
  }

  it('allows only search_knowledge and propose_knowledge in the codex allowlist when knowledge is enabled', async () => {
    writeGlobalConfig(`  url: ${KB_URL}\n  token_env: ${TOKEN_ENV}`);
    writeRuntime(true);

    const allowlist = await codexAllowlistOfTurn();

    expect(allowlist?.['git-knowledge']).toEqual(['search_knowledge', 'propose_knowledge']);
  });

  it.each([
    ['knowledge is disabled', `  url: ${KB_URL}\n  token_env: ${TOKEN_ENV}\n  disabled: true`, true],
    ['the git-knowledge server is not registered for the manager', `  url: ${KB_URL}\n  token_env: ${TOKEN_ENV}`, false],
  ])('adds no git-knowledge entry to the codex allowlist when %s', async (_label, knowledge, withServer) => {
    writeGlobalConfig(knowledge);
    writeRuntime(withServer);

    const allowlist = await codexAllowlistOfTurn();

    expect(allowlist).toBeDefined();
    expect(allowlist).not.toHaveProperty('git-knowledge');
  });

  it('approves only search_knowledge and propose_knowledge when knowledge is enabled and the url is approved', async () => {
    writeGlobalConfig(`  url: ${KB_URL}\n  token_env: ${TOKEN_ENV}`);
    writeRuntime(true);

    const tools = await allowedToolsOfTurn();

    expect(tools).toContain(SEARCH);
    expect(tools).toContain(PROPOSE);
    expect(tools?.filter((tool) => tool.startsWith('mcp__git-knowledge__')).sort()).toEqual([PROPOSE, SEARCH].sort());
  });

  it.each([
    ['knowledge is not configured', undefined, true],
    ['knowledge is disabled', `  url: ${KB_URL}\n  token_env: ${TOKEN_ENV}\n  disabled: true`, true],
    ['a remote url has no token_env', `  url: ${KB_URL}`, true],
    ['the git-knowledge server is not registered for the manager', `  url: ${KB_URL}\n  token_env: ${TOKEN_ENV}`, false],
  ])('adds no git-knowledge tool and leaves the tool configuration as without knowledge when %s', async (_label, knowledge, withServer) => {
    writeRuntime(withServer);
    writeGlobalConfig(undefined);
    const baseline = await allowedToolsOfTurn();
    writeGlobalConfig(knowledge);

    const tools = await allowedToolsOfTurn();

    expect(tools).toEqual(baseline);
    expect((tools ?? []).some((tool) => tool.includes('git-knowledge'))).toBe(false);
  });

  it('rebuilds the persisting conversation runtime when the knowledge approval changes between turns', async () => {
    writeRuntime(true);
    writeGlobalConfig(`  url: ${KB_URL}\n  token_env: ${TOKEN_ENV}`);
    const dispose = vi.fn(async () => {});
    vi.spyOn(providers, 'getProvider').mockReturnValue(makeProvider({ supportsStructuredOutput: true, supportedMcpTransports: new Set(['stdio', 'http']) }));
    vi.spyOn(managerMcp, 'connectManagerMcp').mockResolvedValue({ client: new Client({ name: 'manager-kb-test', version: '1.0.0' }), servers: {}, dispose });
    const runtime = createConversationRuntime(getGlobalConfigDir());
    const assignment = { kind: 'repository' as const, repositoryDirectory: cwd, repositoryDirectories: [cwd] };
    const signal = new AbortController().signal;
    try {
      const enabled = await runtime.resolve(assignment, signal);
      expect(await runtime.resolve(assignment, signal)).toBe(enabled);

      writeGlobalConfig(`  url: ${KB_URL}\n  token_env: ${TOKEN_ENV}\n  disabled: true`);
      const disabled = await runtime.resolve(assignment, signal);

      expect(disabled.contextKey).not.toBe(enabled.contextKey);
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      await runtime.close();
    }
  });
});
