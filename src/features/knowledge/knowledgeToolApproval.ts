import type { KnowledgeConfig } from '../../core/models/config-types.js';
import type { KnowledgeToolApproval } from '../../core/workflow/instruction/knowledge-context.js';
import { isKnowledgeEnabled, isKnowledgeUrlApproved } from '../../infra/config/knowledgeConfig.js';

/** MCP server name `takt knowledge setup` writes into runtime.yaml. */
export const KNOWLEDGE_MCP_SERVER_NAME = 'git-knowledge';

const APPROVED_TOOLS = ['search_knowledge', 'propose_knowledge', 'deprecate_knowledge'] as const;
/** Strict-readonly internal agents and report/status phases (Phase 2/3) may only search. */
const APPROVED_READONLY_TOOLS = ['search_knowledge'] as const;

/**
 * Decides, once per run, which git-knowledge tools agents may use without a per-tool prompt.
 * Returns undefined (nothing is approved) unless knowledge is enabled (token_env set, or a loopback url) and its url is approved
 * by the global config — the same conditions under which `prepareRunKnowledge` talks to the server.
 * `review_knowledge` and the server as a whole are never approved.
 */
export function resolveKnowledgeToolApproval(
  config: KnowledgeConfig | undefined,
  approvedUrl: string | undefined,
): KnowledgeToolApproval | undefined {
  if (!isKnowledgeEnabled(config)) {
    return undefined;
  }
  if (!isKnowledgeUrlApproved(config.url, approvedUrl)) {
    return undefined;
  }
  return {
    serverName: KNOWLEDGE_MCP_SERVER_NAME,
    tools: [...APPROVED_TOOLS],
    readonlyTools: [...APPROVED_READONLY_TOOLS],
  };
}
