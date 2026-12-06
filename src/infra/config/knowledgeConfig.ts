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

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * True only when the parsed hostname is exactly localhost, 127.0.0.1 or ::1. `new URL` drops userinfo
 * from `hostname` and normalizes IPv6 spellings, so `http://localhost@evil.example/` and
 * `http://localhost.evil.example/` are not loopback.
 */
export function isLoopbackUrl(url: string): boolean {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Whether knowledge auto-search may run for this config. A token_env is required, except for a loopback
 * url (a standalone local server needs no token). A non-loopback url without token_env is simply not enabled:
 * global and project configs merge per field, so a single layer cannot be rejected at load time.
 */
export function isKnowledgeEnabled(config: KnowledgeConfig | undefined): config is KnowledgeConfig & { url: string } {
  if (config === undefined || config.disabled === true || config.url === undefined) return false;
  return config.tokenEnv !== undefined || isLoopbackUrl(config.url);
}
