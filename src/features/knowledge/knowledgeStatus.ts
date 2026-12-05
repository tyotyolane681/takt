import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { KnowledgeConfig } from '../../core/models/config-types.js';
import { getProjectConfigDir } from '../../infra/config/paths.js';
import { isKnowledgeUrlApproved } from '../../infra/config/knowledgeConfig.js';
import type { KnowledgeSearchFailureReason, searchKnowledge } from '../../infra/knowledge/knowledgeSearchClient.js';
import { KNOWLEDGE_RECORD_FILE } from './prepareRunKnowledge.js';
import { resolveKnowledgeToolApproval } from './knowledgeToolApproval.js';

const DEFAULT_TIMEOUT_MS = 5000;

export type KnowledgeConnectivity =
  | { state: 'ok' }
  | { state: 'failed'; reason: KnowledgeSearchFailureReason }
  | { state: 'not_checked'; reason: 'url_not_approved' | 'token_env_unset' | 'not_configured' };

export interface KnowledgeLastRun {
  runSlug: string;
  status: string;
  returned: number;
  injected: number;
  reason?: string;
}

export interface KnowledgeStatus {
  configured: boolean;
  urlOrigin?: string;
  tokenEnv?: string;
  tokenEnvSet?: boolean;
  approved: boolean;
  connectivity: KnowledgeConnectivity;
  /** git-knowledge tools agents may use without a per-tool prompt; empty when knowledge is not enabled and approved. */
  autoAllowedTools: readonly string[];
  lastRun?: KnowledgeLastRun;
}

export interface CollectKnowledgeStatusParams {
  config: KnowledgeConfig | undefined;
  /** `knowledge.url` from the global config. The token is sent only to this origin. */
  approvedUrl: string | undefined;
  projectCwd: string;
  search: typeof searchKnowledge;
}

function readLastRun(projectCwd: string): KnowledgeLastRun | undefined {
  const runsDir = join(getProjectConfigDir(projectCwd), 'runs');
  if (!existsSync(runsDir)) return undefined;
  const latest = readdirSync(runsDir)
    .map((runSlug) => ({ runSlug, file: join(runsDir, runSlug, 'context', KNOWLEDGE_RECORD_FILE) }))
    .filter((entry) => existsSync(entry.file))
    .map((entry) => ({ ...entry, mtimeMs: statSync(entry.file).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  if (latest === undefined) return undefined;
  const record = JSON.parse(readFileSync(latest.file, 'utf-8')) as Record<string, unknown>;
  return {
    runSlug: latest.runSlug,
    status: String(record.status),
    returned: Number(record.returned),
    injected: Number(record.injected),
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
  };
}

/** Collects what `takt knowledge status` shows. The token is only sent to an approved url, and never reported. */
export async function collectKnowledgeStatus(params: CollectKnowledgeStatusParams): Promise<KnowledgeStatus> {
  const { config } = params;
  const lastRun = readLastRun(params.projectCwd);
  const autoAllowedTools = resolveKnowledgeToolApproval(config, params.approvedUrl)?.tools ?? [];
  const withLastRun = <T extends object>(status: T): T & { autoAllowedTools: readonly string[]; lastRun?: KnowledgeLastRun } =>
    ({ ...status, autoAllowedTools, ...(lastRun === undefined ? {} : { lastRun }) });

  if (config === undefined) {
    return withLastRun({ configured: false, approved: false, connectivity: { state: 'not_checked', reason: 'not_configured' } });
  }
  const approved = config.url !== undefined && isKnowledgeUrlApproved(config.url, params.approvedUrl);
  const tokenEnvSet = config.tokenEnv === undefined ? undefined : (process.env[config.tokenEnv] ?? '') !== '';
  const base = {
    configured: true,
    ...(config.url === undefined ? {} : { urlOrigin: new URL(config.url).origin }),
    ...(config.tokenEnv === undefined ? {} : { tokenEnv: config.tokenEnv }),
    ...(tokenEnvSet === undefined ? {} : { tokenEnvSet }),
    approved,
  };

  if (config.url === undefined || config.tokenEnv === undefined) {
    return withLastRun({ ...base, connectivity: { state: 'not_checked', reason: 'not_configured' } });
  }
  if (!approved) {
    return withLastRun({ ...base, connectivity: { state: 'not_checked', reason: 'url_not_approved' } });
  }
  if (!tokenEnvSet) {
    return withLastRun({ ...base, connectivity: { state: 'not_checked', reason: 'token_env_unset' } });
  }
  const outcome = await params.search({
    url: config.url,
    tokenEnv: config.tokenEnv,
    query: 'takt knowledge status',
    limit: 1,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  return withLastRun({
    ...base,
    connectivity: outcome.ok ? { state: 'ok' } : { state: 'failed', reason: outcome.reason },
  });
}
