import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { KnowledgeConfig } from '../../core/models/config-types.js';
import type { RunKnowledgeContext, KnowledgeSaveGuidance } from '../../core/workflow/instruction/knowledge-context.js';
import { isKnowledgeEnabled, isKnowledgeUrlApproved } from '../../infra/config/knowledgeConfig.js';
import { resolveKnowledgeToolApproval } from './knowledgeToolApproval.js';
import type { searchKnowledge } from '../../infra/knowledge/knowledgeSearchClient.js';

type SearchOutcome =
  | Awaited<ReturnType<typeof searchKnowledge>>
  | { ok: false; reason: 'url_not_approved'; detail?: undefined };

export const KNOWLEDGE_RECORD_FILE = 'knowledge-search.json';

const DEFAULT_LIMIT = 5;
const DEFAULT_MIN_SCORE = 0;
const DEFAULT_TIMEOUT_MS = 5000;
const TASK_QUERY_MAX_CHARS = 1000;

export interface PrepareRunKnowledgeParams {
  config: KnowledgeConfig | undefined;
  /** `knowledge.url` from the global config. The token is sent only to this origin. */
  approvedUrl: string | undefined;
  task: string;
  projectCwd: string;
  runSlug: string;
  goalId?: string;
  /** Run context directory; the search record is written here. */
  contextDir: string;
  search: typeof searchKnowledge;
  out: (line: string) => void;
  signal?: AbortSignal;
}

/** `My_Repo.v2` -> `my-repo-v2`; undefined when nothing usable remains. */
function normalizeRepoName(name: string): string | undefined {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return normalized === '' ? undefined : normalized;
}

/** Values an agent must pass to `propose_knowledge` in this run. */
export function buildSaveGuidance(
  params: Pick<PrepareRunKnowledgeParams, 'config' | 'goalId' | 'runSlug'>,
  repoName: string,
): KnowledgeSaveGuidance {
  const normalized = normalizeRepoName(repoName);
  return {
    scope: params.config?.scope ?? (normalized === undefined ? undefined : `proj-${normalized}`),
    authorType: 'ai',
    source: params.goalId ?? params.runSlug,
  };
}

/**
 * Run-boundary entry: searches the knowledge server once, records what happened, and returns what to
 * inject into agent instructions. Returns undefined when knowledge is not configured or is disabled.
 * A failed search never throws: it is recorded as skipped and the run continues.
 */
export async function prepareRunKnowledge(params: PrepareRunKnowledgeParams): Promise<RunKnowledgeContext | undefined> {
  const { config } = params;
  if (!isKnowledgeEnabled(config)) {
    return undefined;
  }

  const limit = config.limit ?? DEFAULT_LIMIT;
  const minScore = config.minScore ?? DEFAULT_MIN_SCORE;
  const repoName = basename(params.projectCwd);
  const approved = isKnowledgeUrlApproved(config.url, params.approvedUrl);
  const outcome: SearchOutcome = approved
    ? await params.search({
      url: config.url,
      tokenEnv: config.tokenEnv,
      query: `${params.task.slice(0, TASK_QUERY_MAX_CHARS)}\n${repoName}`,
      limit,
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: params.signal,
    })
    : { ok: false, reason: 'url_not_approved' };

  const injected = outcome.ok
    ? outcome.results.filter((result) => result.score > minScore).slice(0, limit)
    : [];
  const returned = outcome.ok ? outcome.results.length : 0;
  const status = !outcome.ok ? 'skipped' : injected.length > 0 ? 'injected' : 'empty';
  const toolApproval = resolveKnowledgeToolApproval(config, params.approvedUrl);

  mkdirSync(params.contextDir, { recursive: true });
  writeFileSync(join(params.contextDir, KNOWLEDGE_RECORD_FILE), `${JSON.stringify({
    status,
    requested: { url_origin: new URL(config.url).origin, limit, min_score: minScore },
    returned,
    injected: injected.length,
    auto_allowed_tools: { full: toolApproval?.tools ?? [], readonly: toolApproval?.readonlyTools ?? [] },
    ...(outcome.ok ? {} : { reason: outcome.reason, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) }),
    excerpts: injected,
  }, null, 2)}\n`, 'utf-8');

  params.out(outcome.ok
    ? `Knowledge search: ${injected.length} of ${returned} result(s) injected`
    : `Knowledge search skipped (${outcome.reason}); continuing without it`);

  return { results: injected, save: buildSaveGuidance(params, repoName) };
}
