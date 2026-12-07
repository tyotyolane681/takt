import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { KnowledgeConfig } from '../../core/models/config-types.js';
import { getProjectConfigDir } from '../../infra/config/paths.js';
import { isKnowledgeUrlApproved, isLoopbackUrl } from '../../infra/config/knowledgeConfig.js';
import type { KnowledgeSearchFailureReason, searchKnowledge } from '../../infra/knowledge/knowledgeSearchClient.js';
import { KNOWLEDGE_RECORD_FILE } from './prepareRunKnowledge.js';
import { KNOWLEDGE_CAPTURE_RECORD_FILE } from './captureRunKnowledge.js';
import { KNOWLEDGE_MCP_SERVER_NAME, resolveKnowledgeToolApproval } from './knowledgeToolApproval.js';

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

export interface KnowledgeLastCapture {
  runSlug: string;
  status: string;
  saved: number;
  reason?: string;
}

export interface KnowledgeStatus {
  configured: boolean;
  urlOrigin?: string;
  tokenEnv?: string;
  tokenEnvSet?: boolean;
  /** True when the url is loopback (a standalone server may run without token_env). */
  loopback: boolean;
  approved: boolean;
  connectivity: KnowledgeConnectivity;
  /** git-knowledge tools agents may use without a per-tool prompt; empty when knowledge is not enabled and approved. */
  autoAllowedTools: readonly string[];
  lastRun?: KnowledgeLastRun;
  /** `knowledge.capture.enabled` of the resolved config. */
  captureEnabled: boolean;
  lastCapture?: KnowledgeLastCapture;
}

export interface CollectKnowledgeStatusParams {
  config: KnowledgeConfig | undefined;
  /** `knowledge.url` from the global config. The token is sent only to this origin. */
  approvedUrl: string | undefined;
  projectCwd: string;
  search: typeof searchKnowledge;
}

/** Newest `context/<recordFile>` across the project's runs, parsed. */
function readLatestRecord(projectCwd: string, recordFile: string): { runSlug: string; record: Record<string, unknown> } | undefined {
  const runsDir = join(getProjectConfigDir(projectCwd), 'runs');
  if (!existsSync(runsDir)) return undefined;
  const latest = readdirSync(runsDir)
    .map((runSlug) => ({ runSlug, file: join(runsDir, runSlug, 'context', recordFile) }))
    .filter((entry) => existsSync(entry.file))
    .map((entry) => ({ ...entry, mtimeMs: statSync(entry.file).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  if (latest === undefined) return undefined;
  return { runSlug: latest.runSlug, record: JSON.parse(readFileSync(latest.file, 'utf-8')) as Record<string, unknown> };
}

function readLastCapture(projectCwd: string): KnowledgeLastCapture | undefined {
  const latest = readLatestRecord(projectCwd, KNOWLEDGE_CAPTURE_RECORD_FILE);
  if (latest === undefined) return undefined;
  const { record } = latest;
  return {
    runSlug: latest.runSlug,
    status: String(record.status),
    saved: Array.isArray(record.saved) ? record.saved.length : 0,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
  };
}

function readLastRun(projectCwd: string): KnowledgeLastRun | undefined {
  const latest = readLatestRecord(projectCwd, KNOWLEDGE_RECORD_FILE);
  if (latest === undefined) return undefined;
  const { record } = latest;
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
  const lastCapture = readLastCapture(params.projectCwd);
  const captureEnabled = config?.capture?.enabled === true;
  const autoAllowedTools = resolveKnowledgeToolApproval(config, params.approvedUrl)?.tools ?? [];
  const withLastRun = <T extends object>(status: T) => ({
    ...status,
    autoAllowedTools,
    captureEnabled,
    ...(lastRun === undefined ? {} : { lastRun }),
    ...(lastCapture === undefined ? {} : { lastCapture }),
  });

  if (config === undefined) {
    return withLastRun({ configured: false, loopback: false, approved: false, connectivity: { state: 'not_checked', reason: 'not_configured' } });
  }
  const approved = config.url !== undefined && isKnowledgeUrlApproved(config.url, params.approvedUrl);
  const tokenEnvSet = config.tokenEnv === undefined ? undefined : (process.env[config.tokenEnv] ?? '') !== '';
  const base = {
    configured: true,
    ...(config.url === undefined ? {} : { urlOrigin: new URL(config.url).origin }),
    ...(config.tokenEnv === undefined ? {} : { tokenEnv: config.tokenEnv }),
    ...(tokenEnvSet === undefined ? {} : { tokenEnvSet }),
    loopback: config.url !== undefined && isLoopbackUrl(config.url),
    approved,
  };

  if (config.url === undefined || (config.tokenEnv === undefined && !base.loopback)) {
    return withLastRun({ ...base, connectivity: { state: 'not_checked', reason: 'not_configured' } });
  }
  if (!approved) {
    return withLastRun({ ...base, connectivity: { state: 'not_checked', reason: 'url_not_approved' } });
  }
  if (tokenEnvSet === false) {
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

/** Lines `takt knowledge status` prints for a configured knowledge setup (from the server line to the daemon hint). */
export function formatKnowledgeStatusLines(status: KnowledgeStatus): string[] {
  const lines = [`Server: ${status.urlOrigin ?? '(url not set)'}`];
  if (status.tokenEnv !== undefined) {
    lines.push(`Token env: ${status.tokenEnv} (${status.tokenEnvSet === true ? 'set' : 'not set'})`);
  } else if (status.loopback) {
    lines.push('Token env: (none, loopback)');
  } else {
    lines.push('Token env: (not set) - a token_env is required unless the url is loopback, so knowledge is not enabled');
  }
  lines.push(`Approved by global config: ${status.approved ? 'yes' : 'no'}`);
  lines.push(status.autoAllowedTools.length === 0
    ? 'Auto-allowed agent tools: none'
    : `Auto-allowed agent tools: ${status.autoAllowedTools.map((tool) => `${KNOWLEDGE_MCP_SERVER_NAME}.${tool}`).join(', ')} (strict-readonly agents and report/status phases: search_knowledge only)`);
  const { connectivity } = status;
  lines.push(`Connectivity: ${connectivity.state === 'ok' ? 'ok' : `${connectivity.state} (${connectivity.reason})`}`);
  lines.push(status.lastRun === undefined
    ? 'Last run record: none'
    : `Last run record: ${status.lastRun.runSlug} status=${status.lastRun.status} returned=${status.lastRun.returned} injected=${status.lastRun.injected}${status.lastRun.reason === undefined ? '' : ` reason=${status.lastRun.reason}`}`);
  lines.push(`Capture: ${status.captureEnabled ? 'enabled' : 'disabled'}`);
  lines.push(status.lastCapture === undefined
    ? 'Last capture record: none'
    : `Last capture record: ${status.lastCapture.runSlug} status=${status.lastCapture.status} saved=${status.lastCapture.saved}${status.lastCapture.reason === undefined ? '' : ` reason=${status.lastCapture.reason}`}`);
  if (status.lastRun?.reason === 'token_env_unset') {
    lines.push('Hint: runs started by a daemon or manager need the token environment variable in the daemon\'s own environment. Start the daemon from a shell where it is exported.');
  }
  return lines;
}
