import type { Language } from '../../models/types.js';
import { loadTemplate } from '../../../shared/prompts/index.js';
import { renderFencedTextBlock } from './fenced-block.js';

/** One excerpt returned by the knowledge server's `search_knowledge`. */
export interface KnowledgeExcerpt {
  title: string;
  kind: string;
  scope: string;
  status: string;
  valid_until?: string;
  author_type: 'human' | 'ai' | null;
  source?: string;
  tags: readonly string[];
  id: string;
  excerpt: string;
  score: number;
}

/** How the agent must save knowledge with `propose_knowledge` in this run. */
export interface KnowledgeSaveGuidance {
  /** Omitted when no valid scope could be derived (no configured scope and an unusable repo name). */
  scope?: string;
  authorType: 'ai';
  /** Run ID, or goal ID when the run belongs to a goal. */
  source: string;
}

/** Resolved once at run start and injected into every agent instruction of the run. */
export interface RunKnowledgeContext {
  /** Excerpts that passed the score threshold and the top-N cut. Empty when nothing matched or the search was skipped. */
  results: readonly KnowledgeExcerpt[];
  save?: KnowledgeSaveGuidance;
}

/** git-knowledge MCP tools agents may use without a per-tool prompt in this run. Tool names carry no `mcp__` prefix. */
export interface KnowledgeToolApproval {
  serverName: string;
  tools: readonly string[];
  /** Search-only subset for strict-readonly internal agents and the report/status phases (Phase 2/3). */
  readonlyTools: readonly string[];
}

function renderExcerpt(excerpt: KnowledgeExcerpt, index: number): string {
  const facts = [
    `kind: ${excerpt.kind}`,
    `scope: ${excerpt.scope}`,
    `author_type: ${excerpt.author_type ?? 'unknown'}`,
    ...(excerpt.source === undefined ? [] : [`source: ${excerpt.source}`]),
    `score: ${excerpt.score}`,
    `id: ${excerpt.id}`,
  ].join(' / ');
  return [`### ${index + 1}. ${excerpt.title}`, facts, renderFencedTextBlock(excerpt.excerpt)].join('\n');
}

function renderSaveItems(save: KnowledgeSaveGuidance): string {
  return [
    ...(save.scope === undefined ? [] : [`- scope: \`${save.scope}\``]),
    `- author_type: \`"${save.authorType}"\``,
    `- source: \`${save.source}\``,
  ].join('\n');
}

/** Renders the knowledge section of the Phase 1 instruction; empty when there is nothing to tell the agent. */
export function renderKnowledgeContext(context: RunKnowledgeContext | undefined, language: Language): string {
  if (context === undefined) return '';
  const hasResults = context.results.length > 0;
  const hasSave = context.save !== undefined;
  if (!hasResults && !hasSave) return '';
  return loadTemplate('knowledge_context', language, {
    hasResults,
    results: context.results.map(renderExcerpt).join('\n\n'),
    hasSave,
    saveItems: context.save === undefined ? '' : renderSaveItems(context.save),
  }).trim();
}
