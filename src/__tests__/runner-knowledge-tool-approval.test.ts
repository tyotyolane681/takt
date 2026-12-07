import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRunner } from '../agents/runner.js';
import type { RunAgentOptions } from '../agents/types.js';
import type { AgentResponse } from '../core/models/index.js';
import type { ProviderType } from '../shared/types/provider.js';
import type { Provider, ProviderAgent, ProviderCallOptions } from '../infra/providers/types.js';
import { resolveKnowledgeToolApproval } from '../features/knowledge/knowledgeToolApproval.js';

const stub = vi.hoisted(() => ({ agent: undefined as ProviderAgent | undefined }));

// Keep each real provider (capabilities, supported MCP transports) and replace only the agent it sets up.
vi.mock('../infra/providers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/providers/index.js')>();
  return {
    ...actual,
    getProvider: (name: ProviderType): Provider =>
      Object.assign(Object.create(actual.getProvider(name)) as Provider, { setup: () => stub.agent }),
  };
});

const response: AgentResponse = {
  persona: 'default',
  status: 'done',
  content: 'ok',
  timestamp: new Date('2026-12-05T00:00:00.000Z'),
};

const approval = resolveKnowledgeToolApproval(
  { url: 'https://kb.example.com/mcp', tokenEnv: 'TAKT_TEST_RUNNER_APPROVAL_TOKEN' },
  'https://kb.example.com/mcp',
)!;

const knowledgeServer = { type: 'http' as const, url: 'https://kb.example.com/mcp' };
const otherServer = { type: 'http' as const, url: 'https://other.example.com/mcp' };

const ALL = [
  'mcp__git-knowledge__search_knowledge',
  'mcp__git-knowledge__propose_knowledge',
  'mcp__git-knowledge__deprecate_knowledge',
];
const SEARCH_ONLY = ['mcp__git-knowledge__search_knowledge'];

describe('AgentRunner knowledge tool approval', () => {
  let calls: ProviderCallOptions[];

  beforeEach(() => {
    calls = [];
    stub.agent = {
      call: vi.fn(async (_task, options) => {
        calls.push(options);
        return response;
      }),
    };
  });

  function run(
    provider: ProviderType,
    permissionMode: 'readonly' | 'edit' | 'full',
    overrides: Partial<RunAgentOptions> = {},
  ) {
    return new AgentRunner().run(undefined, 'task', {
      cwd: '/tmp',
      mcpServers: { 'git-knowledge': knowledgeServer },
      knowledgeToolApproval: approval,
      resolvedExecution: { provider, model: 'm', providerOptions: {}, permissionMode },
      ...overrides,
    });
  }

  describe.each(['claude-headless', 'claude-sdk', 'claude', 'claude-terminal'] as const)('%s', (provider) => {
    it('adds exactly the three tools to allowedTools in an edit step', async () => {
      await run(provider, 'edit');

      expect([...(calls[0]?.allowedTools ?? [])].sort()).toEqual([...ALL].sort());
    });

    it('adds all three tools in a Phase 1 step whose permissionMode is readonly', async () => {
      await run(provider, 'readonly');

      expect([...(calls[0]?.allowedTools ?? [])].sort()).toEqual([...ALL].sort());
    });

    it('adds all three tools in a Phase 1 edit: false step, under readonly and non-readonly modes', async () => {
      await run(provider, 'readonly', { edit: false, executionPhase: 1 });
      await run(provider, 'edit', { edit: false, executionPhase: 1 });

      for (const call of calls) {
        expect([...(call.allowedTools ?? [])].sort()).toEqual([...ALL].sort());
      }
    });

    it.each([2, 3] as const)('adds only search_knowledge in Phase %i even when edit is not false', async (phase) => {
      await run(provider, 'edit', { executionPhase: phase });
      await run(provider, 'readonly', { edit: false, executionPhase: phase });

      expect(calls[0]?.allowedTools).toEqual(SEARCH_ONLY);
      expect(calls[1]?.allowedTools).toEqual(SEARCH_ONLY);
    });

    it('adds only search_knowledge for a strict-readonly internal agent, even in Phase 1', async () => {
      await run(provider, 'edit', { edit: false, executionPhase: 1, internalAgentIsolation: 'strict-readonly' });

      expect(calls[0]?.allowedTools).toEqual(SEARCH_ONLY);
    });

    it('keeps the step allowed_tools and appends without duplicates', async () => {
      await run(provider, 'edit', {
        allowedTools: ['Read', 'Bash', 'mcp__git-knowledge__search_knowledge'],
      });

      const tools = calls[0]?.allowedTools ?? [];
      expect(tools).toEqual(expect.arrayContaining(['Read', 'Bash', ...ALL]));
      expect(tools.filter((tool) => tool === 'mcp__git-knowledge__search_knowledge')).toHaveLength(1);
      expect(tools).toHaveLength(2 + ALL.length);
    });

    it('does not grant review_knowledge, the whole server, or other servers', async () => {
      await run(provider, 'full', { mcpServers: { 'git-knowledge': knowledgeServer, other: otherServer } });

      const tools = calls[0]?.allowedTools ?? [];
      expect(tools).not.toContain('mcp__git-knowledge__review_knowledge');
      expect(tools).not.toContain('mcp__git-knowledge');
      expect(tools.some((tool) => tool.startsWith('mcp__other'))).toBe(false);
    });
  });

  describe('explicit empty allowed_tools (tool-isolated step)', () => {
    it.each(['claude-headless', 'claude-sdk'] as const)('%s keeps allowedTools empty', async (provider) => {
      await run(provider, 'edit', { allowedTools: [] });

      expect(calls[0]?.allowedTools).toEqual([]);
    });

    it('codex passes no per-tool approval', async () => {
      await run('codex', 'edit', { allowedTools: [] });

      const config = calls[0]?.preparedMcp?.config as { mcp_servers?: Record<string, { tools?: unknown }> } | undefined;
      expect(config?.mcp_servers?.['git-knowledge']?.tools).toBeUndefined();
    });

    it('opencode grants no MCP tool permission', async () => {
      await run('opencode', 'edit', { allowedTools: [] });

      expect(calls[0]?.allowedTools).toEqual([]);
      expect(calls[0]?.preparedMcp?.conversationMcpPermissions).toBeUndefined();
    });

    it('still appends when allowed_tools is non-empty', async () => {
      await run('claude-headless', 'edit', { allowedTools: ['Read'] });

      expect(calls[0]?.allowedTools).toEqual(['Read', ...ALL]);
    });
  });

  it('leaves the allowed tools unchanged when no approval is passed (config absent, disabled or unapproved)', async () => {
    await run('claude-headless', 'edit', { knowledgeToolApproval: undefined, allowedTools: ['Read'] });

    expect(calls[0]?.allowedTools).toEqual(['Read']);
  });

  it('adds nothing when the step does not carry the git-knowledge MCP server', async () => {
    await run('claude-headless', 'edit', { mcpServers: { other: otherServer }, allowedTools: ['Read'] });

    expect(calls[0]?.allowedTools).toEqual(['Read']);
  });

  it('appends only search_knowledge to a Phase 2 step allowed_tools', async () => {
    await run('claude-headless', 'readonly', { allowedTools: ['Read', 'Grep'], executionPhase: 2 });

    expect(calls[0]?.allowedTools).toEqual(['Read', 'Grep', ...SEARCH_ONLY]);
  });

  it('does not touch user deny rules or the provider-resolved permission mode', async () => {
    await run('claude-sdk', 'edit', {
      resolvedExecution: {
        provider: 'claude-sdk',
        model: 'm',
        providerOptions: { claude: { permissions: { deny: ['mcp__git-knowledge__propose_knowledge'] } } },
        permissionMode: 'edit',
      },
    });

    expect(calls[0]?.providerOptions?.claude?.permissions?.deny).toEqual(['mcp__git-knowledge__propose_knowledge']);
    expect(calls[0]?.permissionMode).toBe('edit');
  });

  describe('codex', () => {
    function approvalModes(): Record<string, unknown> | undefined {
      const config = calls[0]?.preparedMcp?.config as
        | { mcp_servers?: Record<string, { tools?: Record<string, unknown> }> }
        | undefined;
      return config?.mcp_servers?.['git-knowledge']?.tools;
    }

    it('passes per-tool approval (not server-wide approval) for the three tools', async () => {
      await run('codex', 'edit');

      expect(approvalModes()).toEqual({
        search_knowledge: { approval_mode: 'approve' },
        propose_knowledge: { approval_mode: 'approve' },
        deprecate_knowledge: { approval_mode: 'approve' },
      });
      expect(JSON.stringify(calls[0]?.preparedMcp?.config)).not.toContain('default_tools_approval_mode');
    });

    it('approves all three tools in an edit: false Phase 1 step', async () => {
      await run('codex', 'readonly', { edit: false, executionPhase: 1 });

      expect(Object.keys(approvalModes() ?? {}).sort()).toEqual(['deprecate_knowledge', 'propose_knowledge', 'search_knowledge']);
    });

    it('approves only search_knowledge in a strict-readonly step', async () => {
      await run('codex', 'readonly', { internalAgentIsolation: 'strict-readonly' });

      expect(approvalModes()).toEqual({ search_knowledge: { approval_mode: 'approve' } });
    });

    it('approves nothing when no approval is passed', async () => {
      await run('codex', 'edit', { knowledgeToolApproval: undefined });

      expect(approvalModes()).toBeUndefined();
    });
  });

  describe('opencode', () => {
    it('passes the tools as individually approved MCP tools without touching allowedTools', async () => {
      await run('opencode', 'edit', { allowedTools: ['Read'] });

      expect(calls[0]?.allowedTools).toEqual(['Read']);
      expect(calls[0]?.preparedMcp?.conversationMcpPermissions).toEqual({ serverNames: [], tools: ALL });
    });

    it('approves all three tools in an edit: false Phase 1 step', async () => {
      await run('opencode', 'readonly', { edit: false, executionPhase: 1 });

      expect(calls[0]?.preparedMcp?.conversationMcpPermissions?.tools).toEqual(ALL);
    });

    it('approves only search_knowledge in Phase 3', async () => {
      await run('opencode', 'readonly', { executionPhase: 3 });

      expect(calls[0]?.preparedMcp?.conversationMcpPermissions?.tools).toEqual(SEARCH_ONLY);
    });
  });

  describe('copilot', () => {
    it('passes per-tool allowances when the permission mode leaves tools unapproved', async () => {
      await run('copilot', 'edit', { resolvedExecution: { provider: 'copilot', model: 'm', providerOptions: {}, permissionMode: undefined } });

      expect(calls[0]?.preparedMcp?.args).toEqual(expect.arrayContaining([
        '--allow-tool=git-knowledge(search_knowledge)',
        '--allow-tool=git-knowledge(propose_knowledge)',
        '--allow-tool=git-knowledge(deprecate_knowledge)',
      ]));
      expect(calls[0]?.preparedMcp?.args).not.toContain('--allow-tool=git-knowledge');
    });
  });

  describe('cursor', () => {
    it('does not approve the server as a whole, since Cursor can only approve whole servers', async () => {
      await run('cursor', 'edit');

      expect(calls[0]?.preparedMcp?.args ?? []).not.toContain('--approve-mcps');
    });
  });

  describe('providers without MCP support', () => {
    it.each(['pi', 'deepseek-harness', 'kiro', 'devin'] as const)(
      '%s runs without error and keeps allowedTools unchanged',
      async (provider) => {
        // The engine assigns no MCP server to these providers, so only the auto-search injection remains.
        const result = await run(provider, 'edit', { mcpServers: undefined, allowedTools: ['Read'] });

        expect(result.status).toBe('done');
        expect(calls[0]?.allowedTools).toEqual(['Read']);
        expect(calls[0]?.preparedMcp).toBeUndefined();
      },
    );
  });

  it('applies the approval on runCustom as well', async () => {
    await new AgentRunner().runCustom({ name: 'custom', prompt: 'system' }, 'task', {
      cwd: '/tmp',
      mcpServers: { 'git-knowledge': knowledgeServer },
      knowledgeToolApproval: approval,
      resolvedExecution: { provider: 'claude-headless', model: 'm', providerOptions: {}, permissionMode: 'readonly' },
    });

    expect([...(calls[0]?.allowedTools ?? [])].sort()).toEqual([...ALL].sort());
  });
});
