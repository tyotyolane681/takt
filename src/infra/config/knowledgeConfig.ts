import type { KnowledgeConfig } from '../../core/models/config-types.js';

type RawKnowledgeConfig = {
  url?: string;
  token_env?: string;
  scope?: string;
  disabled?: boolean;
  limit?: number;
  min_score?: number;
  timeout_ms?: number;
};

export function normalizeKnowledgeConfig(raw: RawKnowledgeConfig | undefined): KnowledgeConfig | undefined {
  if (!raw) return undefined;
  const config: KnowledgeConfig = {
    url: raw.url,
    tokenEnv: raw.token_env,
    scope: raw.scope,
    disabled: raw.disabled,
    limit: raw.limit,
    minScore: raw.min_score,
    timeoutMs: raw.timeout_ms,
  };
  return Object.values(config).some((value) => value !== undefined) ? config : undefined;
}

export function denormalizeKnowledgeConfig(config: KnowledgeConfig | undefined): Record<string, unknown> | undefined {
  if (!config) return undefined;
  const raw: Record<string, unknown> = {};
  if (config.url !== undefined) raw.url = config.url;
  if (config.tokenEnv !== undefined) raw.token_env = config.tokenEnv;
  if (config.scope !== undefined) raw.scope = config.scope;
  if (config.disabled !== undefined) raw.disabled = config.disabled;
  if (config.limit !== undefined) raw.limit = config.limit;
  if (config.minScore !== undefined) raw.min_score = config.minScore;
  if (config.timeoutMs !== undefined) raw.timeout_ms = config.timeoutMs;
  return Object.keys(raw).length > 0 ? raw : undefined;
}

/** Field-level merge: a project value wins over the same global field; other global fields remain. */
export function resolveKnowledgeConfig(
  project: KnowledgeConfig | undefined,
  global: KnowledgeConfig | undefined,
): KnowledgeConfig | undefined {
  return normalizeKnowledgeConfig({
    url: project?.url ?? global?.url,
    token_env: project?.tokenEnv ?? global?.tokenEnv,
    scope: project?.scope ?? global?.scope,
    disabled: project?.disabled ?? global?.disabled,
    limit: project?.limit ?? global?.limit,
    min_score: project?.minScore ?? global?.minScore,
    timeout_ms: project?.timeoutMs ?? global?.timeoutMs,
  });
}

/**
 * The token is sent to `url`, so the destination must be approved by the global config (the layer the
 * user controls). A shared project config may change other fields but cannot choose where the token goes.
 * `new URL().origin` ignores userinfo, so `https://approved.example@evil.example` does not match.
 */
export function isKnowledgeUrlApproved(url: string, approvedUrl: string | undefined): boolean {
  if (approvedUrl === undefined) return false;
  try {
    return new URL(url).origin === new URL(approvedUrl).origin;
  } catch {
    return false;
  }
}
