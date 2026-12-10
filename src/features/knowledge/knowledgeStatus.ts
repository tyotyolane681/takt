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
const DEFAULT_SUMMARY_RUNS = 10;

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

export interface KnowledgeSearchSummary {
  /** Runs (among the examined ones) with a readable search record. */
  ran: number;
  /** Runs whose record status is `injected`. */
  injectedRuns: number;
  injectedTotal: number;
  /** Examined runs without a readable search record. */
  noRecord: number;
  skipReasons: Record<string, number>;
}

export interface KnowledgeCaptureSummary {
  ran: number;
  savedTotal: number;
  skippedCandidates: number;
  noRecord: number;
  skipReasons: Record<string, number>;
}

/** Counts over the newest runs' `context/knowledge-search.json` and `knowledge-capture.json`. Numbers and reason codes only. */
export interface KnowledgeRunsSummary {
  runs: number;
  search: KnowledgeSearchSummary;
  capture: KnowledgeCaptureSummary;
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
  runsSummary: KnowledgeRunsSummary;
}

export interface CollectKnowledgeStatusParams {
  config: KnowledgeConfig | undefined;
  /** `knowledge.url` from the global config. The token is sent only to this origin. */
  approvedUrl: string | undefined;
  projectCwd: string;
  search: typeof searchKnowledge;
  /** How many of the newest runs the summary covers. Defaults to 10. */
  runs?: number;
}

type JsonRecord = Record<string, unknown>;

/** The record at `path` parsed as an object, or undefined when the file is missing or is not a JSON object. */
function readRecord(path: string): JsonRecord | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as JsonRecord : undefined;
  } catch {
    return undefined;
  }
}

function runsDirOf(projectCwd: string): string {
  return join(getProjectConfigDir(projectCwd), 'runs');
}

/** Newest (by file mtime) readable `context/<recordFile>` across the project's runs. */
function readLatestRecord(projectCwd: string, recordFile: string): { runSlug: string; record: JsonRecord } | undefined {
  const runsDir = runsDirOf(projectCwd);
  if (!existsSync(runsDir)) return undefined;
  return readdirSync(runsDir)
    .map((runSlug) => ({ runSlug, file: join(runsDir, runSlug, 'context', recordFile) }))
    .filter((entry) => existsSync(entry.file))
    .map((entry) => ({ ...entry, mtimeMs: statSync(entry.file).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.runSlug.localeCompare(a.runSlug))
    .slice(0, 1)
    .flatMap((latest) => {
      const record = readRecord(latest.file);
      return record === undefined ? [] : [{ runSlug: latest.runSlug, record }];
    })[0];
}

function readLastCapture(projectCwd: string): KnowledgeLastCapture | undefined {
  const latest = readLatestRecord(projectCwd, KNOWLEDGE_CAPTURE_RECORD_FILE);
  if (latest === undefined) return undefined;
  const { record } = latest;
  if (typeof record.status !== 'string') return undefined;
  return {
    runSlug: latest.runSlug,
    status: record.status,
    saved: Array.isArray(record.saved) ? record.saved.length : 0,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
  };
}

function readLastRun(projectCwd: string): KnowledgeLastRun | undefined {
  const latest = readLatestRecord(projectCwd, KNOWLEDGE_RECORD_FILE);
  if (latest === undefined) return undefined;
  const { record } = latest;
  if (typeof record.status !== 'string' || !isCount(record.returned) || !isCount(record.injected)) return undefined;
  return {
    runSlug: latest.runSlug,
    status: record.status,
    returned: record.returned,
    injected: record.injected,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
  };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function countReason(counts: Record<string, number>, record: JsonRecord): void {
  if (typeof record.reason === 'string') counts[record.reason] = (counts[record.reason] ?? 0) + 1;
}

/** Run slugs start with `YYYYMMDD-HHMMSS`; other entries (e.g. `debug-*` log directories) are not runs. */
const RUN_SLUG_PATTERN = /^\d{8}-\d{6}/;

/** Summarizes the newest `runs` run directories (slugs start with a timestamp). Unreadable or malformed records count as no record. */
function summarizeRuns(projectCwd: string, runs: number): KnowledgeRunsSummary {
  const runsDir = runsDirOf(projectCwd);
  const slugs = existsSync(runsDir)
    ? readdirSync(runsDir).filter((name) => RUN_SLUG_PATTERN.test(name)).sort().reverse().slice(0, runs)
    : [];
  const search: KnowledgeSearchSummary = { ran: 0, injectedRuns: 0, injectedTotal: 0, noRecord: 0, skipReasons: {} };
  const capture: KnowledgeCaptureSummary = { ran: 0, savedTotal: 0, skippedCandidates: 0, noRecord: 0, skipReasons: {} };
  for (const slug of slugs) {
    const contextDir = join(runsDir, slug, 'context');
    const searchRecord = readRecord(join(contextDir, KNOWLEDGE_RECORD_FILE));
    if (searchRecord === undefined || typeof searchRecord.status !== 'string' || !isCount(searchRecord.injected)) {
      search.noRecord += 1;
    } else {
      search.ran += 1;
      search.injectedTotal += searchRecord.injected;
      if (searchRecord.status === 'injected') search.injectedRuns += 1;
      countReason(search.skipReasons, searchRecord);
    }
    const captureRecord = readRecord(join(contextDir, KNOWLEDGE_CAPTURE_RECORD_FILE));
    if (captureRecord === undefined || typeof captureRecord.status !== 'string'
      || !Array.isArray(captureRecord.saved) || !Array.isArray(captureRecord.skipped_candidates)) {
      capture.noRecord += 1;
    } else {
      capture.ran += 1;
      capture.savedTotal += captureRecord.saved.length;
      capture.skippedCandidates += captureRecord.skipped_candidates.length;
      countReason(capture.skipReasons, captureRecord);
    }
  }
  return { runs: slugs.length, search, capture };
}

/** Collects what `takt knowledge status` shows. The token is only sent to an approved url, and never reported. */
export async function collectKnowledgeStatus(params: CollectKnowledgeStatusParams): Promise<KnowledgeStatus> {
  const { config } = params;
  const lastRun = readLastRun(params.projectCwd);
  const lastCapture = readLastCapture(params.projectCwd);
  const runsSummary = summarizeRuns(params.projectCwd, params.runs ?? DEFAULT_SUMMARY_RUNS);
  const captureEnabled = config?.capture?.enabled === true;
  const autoAllowedTools = resolveKnowledgeToolApproval(config, params.approvedUrl)?.tools ?? [];
  const withLastRun = <T extends object>(status: T) => ({
    ...status,
    autoAllowedTools,
    captureEnabled,
    runsSummary,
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
  lines.push(...formatRunsSummaryLines(status.runsSummary));
  if (status.lastRun?.reason === 'token_env_unset' || isMostlyTokenEnvUnset(status.runsSummary.search)) {
    lines.push('Hint: runs started by a daemon or manager need the token environment variable in the daemon\'s own environment. Start the daemon from a shell where it is exported.');
  }
  return lines;
}

/** More than half of the runs with a search record skipped because the token environment variable was unset. */
function isMostlyTokenEnvUnset(search: KnowledgeSearchSummary): boolean {
  return (search.skipReasons.token_env_unset ?? 0) * 2 > search.ran;
}

function formatSkipReasons(counts: Record<string, number>): string {
  return Object.entries(counts)
    .sort(([nameA, a], [nameB, b]) => b - a || nameA.localeCompare(nameB))
    .map(([reason, count]) => `${reason}=${count}`)
    .join(', ');
}

function formatRunsSummaryLines({ runs, search, capture }: KnowledgeRunsSummary): string[] {
  const average = search.ran === 0 ? '' : ` injected_avg=${(search.injectedTotal / search.ran).toFixed(2)}`;
  const lines = [
    `Search summary (newest ${runs} runs): ran=${search.ran} injected=${search.injectedRuns} injected_total=${search.injectedTotal}${average} no_record=${search.noRecord}`,
  ];
  if (Object.keys(search.skipReasons).length > 0) lines.push(`Search skip reasons: ${formatSkipReasons(search.skipReasons)}`);
  lines.push(`Capture summary (newest ${runs} runs): ran=${capture.ran} saved_total=${capture.savedTotal} skipped_candidates=${capture.skippedCandidates} no_record=${capture.noRecord}`);
  if (Object.keys(capture.skipReasons).length > 0) lines.push(`Capture skip reasons: ${formatSkipReasons(capture.skipReasons)}`);
  return lines;
}
