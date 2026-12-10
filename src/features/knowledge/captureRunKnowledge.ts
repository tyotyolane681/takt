import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import type { KnowledgeConfig } from '../../core/models/config-types.js';
import type { McpServerConfig } from '../../core/models/workflow-provider-options.js';
import type { Language } from '../../core/models/types.js';
import { renderFencedTextBlock } from '../../core/workflow/instruction/fenced-block.js';
import { isKnowledgeEnabled, isKnowledgeUrlApproved } from '../../infra/config/knowledgeConfig.js';
import { providerSupportsMcpServers } from '../../infra/providers/provider-capabilities.js';
import { loadTemplate } from '../../shared/prompts/index.js';
import type { ProviderType } from '../../shared/types/provider.js';
import type { executeAgent } from '../../agents/agent-usecases.js';
import { buildSaveGuidance } from './prepareRunKnowledge.js';
import { KNOWLEDGE_MCP_SERVER_NAME } from './knowledgeToolApproval.js';

export const KNOWLEDGE_CAPTURE_RECORD_FILE = 'knowledge-capture.json';

const DEFAULT_MAX_ENTRIES = 3;
const DEFAULT_MAX_REPORT_CHARS = 20000;
const DEFAULT_TIMEOUT_MS = 120000;
/** The capture agent may only search and save; it never deprecates, edits files or runs commands. */
const CAPTURE_TOOLS = ['search_knowledge', 'propose_knowledge'] as const;

export type CaptureSkipReason =
  | 'provider_without_mcp'
  | 'mcp_server_missing'
  | 'no_reports'
  | 'agent_failed'
  | 'result_unparsed'
  | 'timeout'
  | 'aborted';

export interface CaptureRunKnowledgeParams {
  config: KnowledgeConfig | undefined;
  /** `knowledge.url` from the global config. The token is sent only to this origin. */
  approvedUrl: string | undefined;
  runStatus: 'running' | 'completed' | 'aborted';
  projectCwd: string;
  runSlug: string;
  goalId?: string;
  /** Directory holding the run's reports (`*.md`, searched recursively). */
  reportsDir: string;
  /** Run context directory; `knowledge-capture.json` is written here. */
  contextDir: string;
  /** The run's provider and model; `knowledge.capture.provider` / `model` override them. */
  provider: ProviderType;
  model: string | undefined;
  /** MCP servers resolved for the run; must contain `git-knowledge`. */
  mcpServers: Record<string, McpServerConfig> | undefined;
  execute: typeof executeAgent;
  out: (line: string) => void;
  /** The run's abort signal. */
  signal?: AbortSignal;
  language?: Language;
}

interface CapturedReport {
  file: string;
  chars: number;
  truncated?: true;
}

interface SavedEntry { id: string; title: string }
interface SkippedCandidate { title: string; reason: string }

export interface CaptureRecord {
  status: 'completed' | 'skipped';
  reason?: CaptureSkipReason;
  requested: { url_origin: string; max_entries: number; max_report_chars: number; timeout_ms: number };
  reports: CapturedReport[];
  saved: SavedEntry[];
  skipped_candidates: SkippedCandidate[];
  exceeded_limit?: true;
  provider: string;
  model?: string;
  duration_ms: number;
}

/** Lower rank is read first: adjudication, fix reports, final summaries, plan, then the rest. */
function reportRank(file: string): number {
  const name = basename(file).toLowerCase();
  if (/resolution|adjudicat/.test(name)) return 0;
  if (/fix/.test(name)) return 1;
  if (/supervisor|summary|validation|final/.test(name)) return 2;
  if (/plan/.test(name)) return 3;
  return 4;
}

function listMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listMarkdownFiles(path);
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : [];
  });
}

/** Fewer path segments first (top level before nested copies), then alphabetical: the representative of a duplicate group. */
function compareRepresentative(a: string, b: string): number {
  return a.split('/').length - b.split('/').length || a.localeCompare(b);
}

/**
 * Reads the run's reports within `maxChars`. Files with the same name and the same content (for example the copy under
 * the internal versions directory and the top-level file) are one report, represented by the shallowest path; files with
 * the same name but different content are different versions and are all read.
 */
function collectReports(reportsDir: string, maxChars: number): { captured: CapturedReport[]; body: string } {
  const representatives = new Map<string, { file: string; content: string }>();
  for (const path of listMarkdownFiles(reportsDir)) {
    const file = relative(reportsDir, path).split(sep).join('/');
    const content = readFileSync(path, 'utf-8');
    const key = `${basename(file)}\0${createHash('sha256').update(content).digest('hex')}`;
    const current = representatives.get(key);
    if (current === undefined || compareRepresentative(file, current.file) < 0) representatives.set(key, { file, content });
  }
  const reports = [...representatives.values()]
    .sort((a, b) => reportRank(a.file) - reportRank(b.file) || a.file.localeCompare(b.file));
  const captured: CapturedReport[] = [];
  const sections: string[] = [];
  let remaining = maxChars;
  for (const { file, content } of reports) {
    if (remaining <= 0) break;
    const text = content.slice(0, remaining);
    remaining -= text.length;
    captured.push({ file, chars: text.length, ...(text.length < content.length ? { truncated: true as const } : {}) });
    sections.push(`### ${file}\n${renderFencedTextBlock(text)}`);
  }
  return { captured, body: sections.join('\n\n') };
}

function isEntry(value: unknown, keys: readonly [string, string]): value is Record<string, string> {
  return typeof value === 'object' && value !== null
    && keys.every((key) => typeof (value as Record<string, unknown>)[key] === 'string');
}

/** Reads the agent's final JSON (bare, fenced, or surrounded by prose). Undefined when none is usable. */
function parseAgentResult(content: string): { saved: SavedEntry[]; skipped: SkippedCandidate[] } | undefined {
  const fenced = [...content.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((match) => match[1] ?? '');
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  const candidates = [content.trim(), ...fenced, ...(start >= 0 && end > start ? [content.slice(start, end + 1)] : [])];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { saved?: unknown; skipped?: unknown };
      const saved = parsed.saved ?? [];
      const skipped = parsed.skipped ?? [];
      if (!Array.isArray(saved) || !Array.isArray(skipped)) continue;
      if (parsed.saved === undefined && parsed.skipped === undefined) continue;
      return {
        saved: saved.filter((entry) => isEntry(entry, ['id', 'title'])).map(({ id, title }) => ({ id: id!, title: title! })),
        skipped: skipped.filter((entry) => isEntry(entry, ['title', 'reason'])).map(({ title, reason }) => ({ title: title!, reason: reason! })),
      };
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

type RaceOutcome<T> = { kind: 'value'; value: T } | { kind: 'timeout' } | { kind: 'aborted' };

/** Resolves with the work's value, or as soon as the time limit or the run's abort signal fires. */
async function raceWithLimits<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  runSignal: AbortSignal | undefined,
): Promise<RaceOutcome<T>> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onRunAbort: (() => void) | undefined;
  const limit = new Promise<RaceOutcome<T>>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve({ kind: 'timeout' }); }, timeoutMs);
    onRunAbort = () => { controller.abort(); resolve({ kind: 'aborted' }); };
    if (runSignal?.aborted === true) onRunAbort();
    else runSignal?.addEventListener('abort', onRunAbort, { once: true });
  });
  try {
    const value = work(controller.signal).then((result): RaceOutcome<T> => ({ kind: 'value', value: result }));
    return await Promise.race([value, limit]);
  } finally {
    clearTimeout(timer);
    if (onRunAbort !== undefined) runSignal?.removeEventListener('abort', onRunAbort);
  }
}

function resolveAgentModel(params: CaptureRunKnowledgeParams, captureProvider: string | undefined, captureModel: string | undefined): string | undefined {
  if (captureModel !== undefined) return captureModel;
  // The run's model belongs to the run's provider; do not hand it to a different one.
  return captureProvider === undefined || captureProvider === params.provider ? params.model : undefined;
}

/**
 * Run-boundary entry: after a completed run, asks one agent to save up to `maxEntries` new pieces of knowledge from
 * the run's reports. Returns undefined (no AI call, no record) unless capture and knowledge are enabled, the url is
 * approved and the run completed. Every failure is recorded as skipped and never thrown, so the run result is unchanged.
 */
export async function captureRunKnowledge(params: CaptureRunKnowledgeParams): Promise<CaptureRecord | undefined> {
  const { config } = params;
  if (config?.capture?.enabled !== true || !isKnowledgeEnabled(config)
    || !isKnowledgeUrlApproved(config.url, params.approvedUrl) || params.runStatus !== 'completed') {
    return undefined;
  }

  const startedAt = Date.now();
  const capture = config.capture;
  const maxEntries = capture.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxReportChars = capture.maxReportChars ?? DEFAULT_MAX_REPORT_CHARS;
  const timeoutMs = capture.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const provider = (capture.provider ?? params.provider) as ProviderType;
  const model = resolveAgentModel(params, capture.provider, capture.model);
  const mcpServer = params.mcpServers?.[KNOWLEDGE_MCP_SERVER_NAME];
  const { captured, body } = collectReports(params.reportsDir, maxReportChars);

  const finish = (outcome: { reason?: CaptureSkipReason; saved?: SavedEntry[]; skipped?: SkippedCandidate[] }): CaptureRecord => {
    const saved = outcome.saved ?? [];
    const record: CaptureRecord = {
      status: outcome.reason === undefined ? 'completed' : 'skipped',
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      requested: { url_origin: new URL(config.url).origin, max_entries: maxEntries, max_report_chars: maxReportChars, timeout_ms: timeoutMs },
      reports: captured,
      saved,
      skipped_candidates: outcome.skipped ?? [],
      ...(saved.length > maxEntries ? { exceeded_limit: true as const } : {}),
      provider,
      ...(model === undefined ? {} : { model }),
      duration_ms: Date.now() - startedAt,
    };
    mkdirSync(params.contextDir, { recursive: true });
    writeFileSync(join(params.contextDir, KNOWLEDGE_CAPTURE_RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
    params.out(outcome.reason === undefined
      ? `Knowledge capture: ${saved.length} entr${saved.length === 1 ? 'y' : 'ies'} saved`
      : `Knowledge capture skipped (${outcome.reason}); run result unchanged`);
    return record;
  };

  if (providerSupportsMcpServers(provider) !== true) return finish({ reason: 'provider_without_mcp' });
  if (mcpServer === undefined) return finish({ reason: 'mcp_server_missing' });
  if (captured.length === 0) return finish({ reason: 'no_reports' });

  const save = buildSaveGuidance(params, basename(params.projectCwd));
  const instruction = loadTemplate('knowledge_capture', params.language ?? 'en', {
    maxEntries: String(maxEntries),
    hasScope: save.scope !== undefined,
    scope: save.scope ?? null,
    source: save.source,
    reports: body,
  });

  const outcome = await raceWithLimits(
    (abortSignal) => params.execute(undefined, instruction, {
      cwd: params.projectCwd,
      projectCwd: params.projectCwd,
      provider,
      ...(model === undefined ? {} : { model }),
      abortSignal,
      permissionMode: 'readonly',
      mcpServers: { [KNOWLEDGE_MCP_SERVER_NAME]: mcpServer },
      knowledgeToolApproval: { serverName: KNOWLEDGE_MCP_SERVER_NAME, tools: CAPTURE_TOOLS, readonlyTools: CAPTURE_TOOLS },
      ...(params.language === undefined ? {} : { language: params.language }),
    }).catch((): undefined => undefined),
    timeoutMs,
    params.signal,
  );
  if (outcome.kind !== 'value') return finish({ reason: outcome.kind });
  const response = outcome.value;
  if (response === undefined || response.status !== 'done') return finish({ reason: 'agent_failed' });
  const result = parseAgentResult(response.content);
  if (result === undefined) return finish({ reason: 'result_unparsed' });
  return finish({ saved: result.saved, skipped: result.skipped });
}
