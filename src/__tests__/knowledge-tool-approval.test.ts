import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_MCP_SERVER_NAME,
  resolveKnowledgeToolApproval,
} from '../features/knowledge/knowledgeToolApproval.js';

const URL_FULL = 'https://kb.example.com/mcp?key=q#frag';
const APPROVED = 'https://kb.example.com/mcp';
const LOOPBACK = 'http://127.0.0.1:18790/mcp';
const config = { url: URL_FULL, tokenEnv: 'TAKT_TEST_APPROVAL_TOKEN' };

describe('resolveKnowledgeToolApproval', () => {
  it('approves exactly the three git-knowledge tools, and the search-only subset for strict-readonly agents and report/status phases', () => {
    const approval = resolveKnowledgeToolApproval(config, APPROVED);

    expect(approval).toEqual({
      serverName: 'git-knowledge',
      tools: ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'],
      readonlyTools: ['search_knowledge'],
    });
    expect(KNOWLEDGE_MCP_SERVER_NAME).toBe('git-knowledge');
  });

  it('never includes review_knowledge or a server-wide approval', () => {
    const approval = resolveKnowledgeToolApproval(config, APPROVED);

    expect(approval?.tools).not.toContain('review_knowledge');
    expect(approval?.readonlyTools).not.toContain('review_knowledge');
    expect(approval?.tools.every((tool: string) => /^[a-z]+_knowledge$/.test(tool))).toBe(true);
  });

  it.each([
    ['no knowledge config', undefined, APPROVED],
    ['disabled: true even though approved', { ...config, disabled: true }, APPROVED],
    ['url not approved (global url unset)', config, undefined],
    ['url not approved (global url is another origin)', config, 'https://other.example.com/mcp'],
    ['config without url', { tokenEnv: config.tokenEnv }, APPROVED],
    ['config without token_env on a non-loopback url', { url: URL_FULL }, APPROVED],
    ['userinfo that names localhost without token_env', { url: 'http://localhost@evil.example/mcp' }, 'http://localhost@evil.example/mcp'],
    ['a localhost-prefixed domain without token_env', { url: 'http://localhost.evil.example/mcp' }, 'http://localhost.evil.example/mcp'],
    ['loopback without token_env but no global approval', { url: LOOPBACK }, undefined],
    ['loopback without token_env but approved origin has another port', { url: LOOPBACK }, 'http://127.0.0.1:18791/mcp'],
    ['loopback without token_env and disabled: true', { url: LOOPBACK, disabled: true }, LOOPBACK],
  ])('grants nothing for %s', (_label, cfg, approvedUrl) => {
    expect(resolveKnowledgeToolApproval(cfg, approvedUrl)).toBeUndefined();
  });

  it('does not carry the url, token env name or any secret into the result', () => {
    const serialized = JSON.stringify(resolveKnowledgeToolApproval(config, APPROVED));

    expect(serialized).not.toContain('kb.example.com');
    expect(serialized).not.toContain('TAKT_TEST_APPROVAL_TOKEN');
  });

  describe('loopback url without token_env (standalone local server)', () => {
    it.each([
      'http://127.0.0.1:18790/mcp',
      'http://localhost:18790/mcp',
      'http://[::1]:18790/mcp',
    ])('approves the same three tools and the search-only subset for %s', (url) => {
      expect(resolveKnowledgeToolApproval({ url }, url)).toEqual({
        serverName: 'git-knowledge',
        tools: ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'],
        readonlyTools: ['search_knowledge'],
      });
    });
  });

  it('keeps approving a non-loopback url that has token_env (shared mode)', () => {
    expect(resolveKnowledgeToolApproval({ url: 'https://kb.example.com/mcp', tokenEnv: 'X_TOKEN' }, APPROVED)?.tools)
      .toHaveLength(3);
  });
});
