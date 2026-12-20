import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isMap, isSeq, parse, parseDocument, type Document } from 'yaml';
import { isLoopbackUrl } from '../../infra/config/knowledgeConfig.js';
import { getProjectConfigDir, getProjectConfigPath } from '../../infra/config/paths.js';
import { RUNTIME_PROVIDER_FILENAME } from '../../infra/config/runtime-provider/constants.js';
import { RuntimeProviderFileSchema } from '../../infra/config/runtime-provider/schema.js';
import { validateMcpSectionReferences } from '../../infra/config/runtime-provider/mcp-schema.js';
import { KNOWLEDGE_MCP_SERVER_NAME } from './knowledgeToolApproval.js';

const SERVER_NAME = KNOWLEDGE_MCP_SERVER_NAME;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Usage guidance injected into agents that have the git-knowledge server. It contains no secret values. */
export const KNOWLEDGE_MCP_GUIDANCE = [
  'git-knowledge is a shared knowledge base (MCP server).',
  '- Before investigating, designing or implementing, call search_knowledge for related knowledge. Read failure and constraint entries before choosing an approach.',
  '- Save solved failures, design decisions with their rationale, new constraints and reusable procedures with propose_knowledge. No human approval is needed: an entry saved with author_type: "ai" is published immediately and appears in the next search.',
  '- Always pass author_type: "ai" and source (the run or goal ID). scope, kind, title, body and rationale are required.',
  '- Search before saving to avoid duplicates.',
  '- Never write secrets such as API keys, tokens, passwords or e-mail addresses. If a save is rejected, remove or abstract the offending part and save again.',
  '- When you find knowledge that is wrong or outdated, mark it with deprecate_knowledge (by id). Deprecated entries are excluded from default searches.',
].join('\n');

export interface KnowledgeSetupParams {
  url: string;
  /** Required unless the url is loopback (a standalone local server needs no token). */
  tokenEnv?: string;
  scope?: string;
  dryRun: boolean;
  projectDir: string;
  globalConfigPath: string;
}

export interface KnowledgeSetupChange {
  file: string;
  /** Dotted key paths that were written (never values of secrets). */
  keys: string[];
}

export interface KnowledgeSetupResult {
  warnings: string[];
  changes: KnowledgeSetupChange[];
}

interface PlannedFile {
  file: string;
  keys: string[];
  text: string;
  original: string;
}

function validateInput(params: KnowledgeSetupParams): URL {
  let parsed: URL;
  try {
    parsed = new URL(params.url);
  } catch {
    throw new Error('--url must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('--url must be an http or https URL');
  }
  if (params.tokenEnv === undefined) {
    if (!isLoopbackUrl(params.url)) {
      throw new Error('--token-env is required unless --url is a loopback address (localhost, 127.0.0.1 or ::1): without a token, only a local standalone server can be used');
    }
  } else if (!ENV_NAME_PATTERN.test(params.tokenEnv)) {
    throw new Error('--token-env must be an environment variable name (letters, digits and underscores)');
  }
  if (params.scope !== undefined && params.scope.trim() === '') {
    throw new Error('--scope must not be empty');
  }
  return parsed;
}

function readDocument(file: string): { doc: Document; original: string } {
  const original = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  const doc = parseDocument(original);
  if (doc.errors.length > 0) {
    throw new Error(`${file} is not valid YAML. Fix it and run again.`);
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`${file} must have a mapping at the top level.`);
  }
  return { doc, original };
}

function planFile(file: string, keys: string[], edit: (doc: Document) => void): PlannedFile {
  const { doc, original } = readDocument(file);
  edit(doc);
  return { file, keys, text: String(doc), original };
}

function assertRuntimeValid(file: string, text: string): void {
  const result = RuntimeProviderFileSchema.safeParse(parse(text));
  if (!result.success) {
    throw new Error(`${file} would be invalid after setup: ${result.error.message}`);
  }
  if (result.data.mcp !== undefined) validateMcpSectionReferences(result.data.mcp);
}

function isNonSecureRemote(url: URL): boolean {
  return url.protocol !== 'https:' && !isLoopbackUrl(url.href);
}

/**
 * Registers the knowledge server: approves the url in the global config (the token destination),
 * optionally sets the project scope, and registers the http MCP server in the project runtime.yaml.
 * Only the name of the token environment variable is written, never its value. Without --token-env
 * (loopback url only) no token_env is kept and the MCP server gets no Authorization header.
 * Everything is validated and planned before any file is written.
 */
export function setupKnowledge(params: KnowledgeSetupParams): KnowledgeSetupResult {
  const parsedUrl = validateInput(params);
  const projectConfigPath = getProjectConfigPath(params.projectDir);
  const runtimePath = join(getProjectConfigDir(params.projectDir), RUNTIME_PROVIDER_FILENAME);

  const globalKeys = params.tokenEnv === undefined ? ['knowledge.url'] : ['knowledge.url', 'knowledge.token_env'];
  const planned: PlannedFile[] = [
    planFile(params.globalConfigPath, globalKeys, (doc) => {
      doc.setIn(['knowledge', 'url'], params.url);
      if (params.tokenEnv === undefined) doc.deleteIn(['knowledge', 'token_env']);
      else doc.setIn(['knowledge', 'token_env'], params.tokenEnv);
      // An existing capture value (including enabled: false) is the user's choice and is never overwritten.
      if (doc.getIn(['knowledge', 'capture']) == null) {
        doc.setIn(['knowledge', 'capture', 'enabled'], true);
        globalKeys.push('knowledge.capture.enabled');
      }
    }),
  ];
  if (params.scope !== undefined) {
    const { scope } = params;
    planned.push(planFile(projectConfigPath, ['knowledge.scope'], (doc) => {
      doc.setIn(['knowledge', 'scope'], scope);
    }));
  }
  planned.push(planFile(runtimePath, [`mcp.servers.${SERVER_NAME}`, 'mcp.defaults.servers'], (doc) => {
    if (!doc.has('version')) doc.set('version', 1);
    doc.setIn(['mcp', 'servers', SERVER_NAME], {
      type: 'http',
      url: params.url,
      ...(params.tokenEnv === undefined ? {} : { headers: { Authorization: `Bearer \${${params.tokenEnv}}` } }),
      guidance: KNOWLEDGE_MCP_GUIDANCE,
    });
    const defaults = doc.getIn(['mcp', 'defaults', 'servers']);
    if (isSeq(defaults)) {
      if (!(defaults.toJSON() as unknown[]).includes(SERVER_NAME)) defaults.add(SERVER_NAME);
    } else {
      doc.setIn(['mcp', 'defaults', 'servers'], [SERVER_NAME]);
    }
  }));
  const runtime = planned[planned.length - 1];
  if (runtime !== undefined) assertRuntimeValid(runtime.file, runtime.text);

  const pending = planned.filter((entry) => entry.text !== entry.original);
  if (!params.dryRun) {
    for (const entry of pending) {
      mkdirSync(dirname(entry.file), { recursive: true });
      writeFileSync(entry.file, entry.text, 'utf-8');
    }
  }

  return {
    warnings: isNonSecureRemote(parsedUrl)
      ? [`${parsedUrl.origin} is not https. The token is sent in clear text; use https unless the server is on localhost.`]
      : [],
    changes: pending.map(({ file, keys }) => ({ file, keys })),
  };
}
