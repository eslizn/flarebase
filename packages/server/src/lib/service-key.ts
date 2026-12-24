/**
 * Service Key utility — config-driven scope engine.
 *
 * Service Keys are defined in config.serviceKeys and resolved against Worker
 * secrets via secretRef or inlineSecret. No separate env-only validation path.
 *
 * The keymap uses the current config and environment bindings, without D1/KV reads.
 */

import type { FlareBaseConfig, ServiceKeyEntry } from '@flarebase/shared';
import type { Env } from '../types.js';
import { isIpInCidr } from './cidr.js';
import { getTrustedClientIp } from './client-ip.js';

type HeaderReader = Request | { header: (name: string) => string | undefined; raw?: Request };

function readHeader(reader: HeaderReader, name: string): string | undefined {
  if (reader instanceof Request) {
    return reader.headers.get(name) ?? undefined;
  }
  const direct = reader.header(name);
  if (direct !== undefined) {
    return direct;
  }
  return reader.raw?.headers.get(name) ?? undefined;
}

function firstDefinedValue(
  ...values: Array<string | null | undefined>
): string | undefined {
  for (const value of values) {
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

/**
 * Read the explicit Service Key header from a request-like object.
 *
 * Header names accepted:
 * - X-FlareBase-Service-Key
 * - x-flarebase-service-key
 */
export function extractServiceKeyHeader(reader: HeaderReader): string | undefined {
  return firstDefinedValue(
    readHeader(reader, 'X-FlareBase-Service-Key'),
    readHeader(reader, 'x-flarebase-service-key'),
  );
}

/**
 * Resolve the first explicitly provided Service Key candidate.
 *
 * If a dedicated Service Key header is present, it wins even when the value is
 * the empty string. This prevents explicit-but-empty headers from being treated
 * as "missing" and silently falling back to public access or Bearer tokens.
 */
export function resolveServiceKeyCandidate(
  reader: HeaderReader,
  ...fallbacks: Array<string | null | undefined>
): string | undefined {
  const header = extractServiceKeyHeader(reader);
  if (header !== undefined) {
    return header;
  }
  return firstDefinedValue(...fallbacks);
}

/**
 * Read the raw Bearer token payload from Authorization.
 *
 * Returns `null` when the header is missing or does not use the Bearer scheme.
 * Returns the raw token payload as-is, including the empty string for `Bearer `.
 */
export function extractBearerToken(reader: HeaderReader): string | null {
  const authHeader = readHeader(reader, 'authorization') || readHeader(reader, 'Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  return authHeader.slice(7);
}

/**
 * Reject different lengths up front; compare all code units of equal-length
 * strings without a content-dependent early exit or encoding allocations.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;

  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return diff === 0;
}

// ─── Constraint Context ───

/** Request-level context needed for constraint evaluation */
export interface ConstraintContext {
  /** Server environment name from ENVIRONMENT env var */
  env?: string;
  /** Client IP from the runtime-authorized forwarding source */
  ip?: string;
}

/**
 * Build a ConstraintContext from a minimal request-like object and env.
 * Works with Hono's c.req or any object with a `.header()` method.
 *
 * @param env    - The Worker Env (for ENVIRONMENT var)
 * @param req    - Request object with .header() method (optional)
 */
export function buildConstraintCtx(
  env: {
    ENVIRONMENT?: string;
    FLAREBASE_CONFIG?: unknown;
    FLAREBASE_RUNTIME_MODE?: string;
  },
  req?: { header: (name: string) => string | undefined },
): ConstraintContext {
  const ctx: ConstraintContext = {
    env: env.ENVIRONMENT,
  };
  if (req) {
    ctx.ip = getTrustedClientIp(env, req);
  }
  return ctx;
}

// ─── Scoped Key Engine ───

/** In-memory resolved key entry: the entry + its resolved secret */
interface ResolvedKeyEntry {
  entry: ServiceKeyEntry;
  secret: string;
}

/** Scope string: "{domain}:{resourceType}:{resourceName}:{action}" */
export type ScopeString = string;

/**
 * Build an in-memory keymap from config.serviceKeys and env secrets.
 * Returns null if config.serviceKeys is not defined.
 *
 * Each resolved entry stores the entry metadata and the resolved secret.
 * 'dashboard' mode: reads env[secretRef] dynamically.
 * 'inline' mode: uses inlineSecret directly.
 */
export function buildKeymap(
  config: FlareBaseConfig,
  env: Env,
): Map<string, ResolvedKeyEntry> | null {
  if (!config.serviceKeys?.keys?.length) return null;

  const keymap = new Map<string, ResolvedKeyEntry>();

  for (const entry of config.serviceKeys.keys) {
    // Skip disabled entries
    if (entry.enabled === false) continue;

    // Resolve secret
    let secret: string | undefined;
    if (entry.secretSource === 'inline') {
      secret = entry.inlineSecret;
    } else {
      // 'dashboard': read from env by secretRef name
      if (entry.secretRef) {
        secret = (env as unknown as Record<string, string | undefined>)[entry.secretRef];
      }
    }

    // Skip entries with no resolvable secret (misconfigured)
    if (!secret) continue;

    keymap.set(entry.kid, { entry, secret });
  }

  return keymap.size > 0 ? keymap : null;
}

/**
 * Returns true when the provided value exactly matches any configured Service Key
 * secret, ignoring scope/constraint checks. Used by auth middleware to classify
 * Bearer tokens as Service Key candidates before route-specific validation runs.
 */
export function matchesConfiguredSecret(
  provided: string | null | undefined,
  keymap: Map<string, ResolvedKeyEntry> | null,
): boolean {
  if (provided == null || provided === '') return false;
  if (!keymap || keymap.size === 0) return false;

  for (const [, resolved] of keymap) {
    if (timingSafeEqual(provided, resolved.secret)) {
      return true;
    }
  }

  return false;
}

/**
 * Resolve the internal-use root-tier Service Key secret for Worker self-calls.
 *
 * Selection rules:
 * - only root-tier keys are eligible
 * - keys must be usable without a client IP
 * - if present, the canonical `secretRef: 'SERVICE_KEY'` root key wins
 * - otherwise, the first usable root-tier key in config order is used
 *
 * Returns undefined when no eligible root-tier key is configured or resolvable.
 */
export function resolveRootServiceKey(
  config: FlareBaseConfig,
  env: Env,
): string | undefined {
  const keymap = buildKeymap(config, env);
  if (!keymap) return undefined;

  let fallback: string | undefined;
  for (const { entry, secret } of keymap.values()) {
    if (entry.tier !== 'root') continue;
    if (!checkConstraints(entry, { env: env.ENVIRONMENT })) continue;
    if (entry.secretSource === 'dashboard' && entry.secretRef === 'SERVICE_KEY') {
      return secret;
    }
    fallback ??= secret;
  }

  return fallback;
}

/**
 * Check if an entry's scopes satisfy a required scope.
 *
 * Root tier entries always pass.
 * Scoped entries: each scope segment is compared allowing '*' wildcard.
 * Scope format: "domain:resourceType:resourceName:action"
 *
 * Examples:
 *   required = "storage:bucket:avatars:write"
 *   passes with: ["*"], ["storage:*:*:*"], ["storage:bucket:avatars:write"], ["storage:bucket:avatars:*"]
 *   fails with:  ["storage:bucket:photos:write"], ["db:table:posts:read"]
 */
export function matchesScope(required: ScopeString, entry: ServiceKeyEntry): boolean {
  // Root tier: always passes
  if (entry.tier === 'root') return true;

  const requiredParts = required.split(':');

  for (const scope of entry.scopes) {
    // Global wildcard
    if (scope === '*') return true;

    const scopeParts = scope.split(':');

    // Must have same segment count
    if (scopeParts.length !== requiredParts.length) continue;

    let matches = true;
    for (let i = 0; i < scopeParts.length; i++) {
      if (scopeParts[i] !== '*' && scopeParts[i] !== requiredParts[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }

  return false;
}

/**
 * Check entry constraints: expiry, environment and client IP.
 * Returns true if constraints pass (or no constraints defined).
 * Fail-closed: if a constraint is defined but the corresponding context value
 * is missing, the constraint fails (deny). This prevents bypassing constraints
 * by omitting context information.
 */
function checkConstraints(entry: ServiceKeyEntry, ctx?: ConstraintContext): boolean {
  const { constraints } = entry;
  if (constraints === undefined) return true;
  if (!constraints || typeof constraints !== 'object' || Array.isArray(constraints)) return false;
  const { expiresAt, env, ipCidr, ...unsupported } = constraints;
  // An unrecognized restriction from an untyped config cannot authorize a request.
  if (Object.keys(unsupported).length) return false;

  // 1. Expiry check (fail-closed on malformed timestamps)
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== 'string' || !expiresAt.trim()) return false;
    const deadline = new Date(expiresAt).getTime();
    if (!Number.isFinite(deadline) || Date.now() >= deadline) return false;
  }

  // 2. Environment check — ENVIRONMENT env var must be in allowed list
  if (env?.length) {
    if (!ctx?.env || !env.includes(ctx.env)) return false;
  }

  // 3. IP CIDR check — client IP must be in at least one allowed range
  if (ipCidr?.length) {
    if (!ctx?.ip || !ipCidr.some(cidr => isIpInCidr(ctx.ip!, cidr))) return false;
  }

  return true;
}

/**
 * Validate a scoped service key against a keymap.
 *
 * Key format: "jb_{kid}_{secret}" (recommended) or plain root-tier secret.
 *
 * Validation order:
 *   1. Extract kid from "jb_{kid}_{...}" format
 *   2. Look up entry in keymap by kid
 *   3. timing-safe compare full provided key against stored secret
 *   4. Check constraints (expiry, env)
 *   5. Check scope match
 *
 * If key doesn't have "jb_" prefix, iterate root-tier entries and compare directly.
 *
 * Returns 'valid' | 'invalid' | 'missing'
 */
export function validateScopedKey(
  provided: string | null | undefined,
  requiredScope: ScopeString,
  keymap: Map<string, ResolvedKeyEntry>,
  ctx?: ConstraintContext,
): 'valid' | 'invalid' | 'missing' {
  if (provided == null) return 'missing';
  if (provided === '') return 'invalid';
  if (keymap.size === 0) return 'missing';

  // Try structured "jb_{kid}_{...}" format
  if (provided.startsWith('jb_')) {
    const secondUnderscore = provided.indexOf('_', 3);
    if (secondUnderscore > 3) {
      const kid = provided.substring(3, secondUnderscore);
      const resolved = keymap.get(kid);
      if (!resolved) return 'invalid';

      if (!timingSafeEqual(provided, resolved.secret)) return 'invalid';
      if (!checkConstraints(resolved.entry, ctx)) return 'invalid';
      if (!matchesScope(requiredScope, resolved.entry)) return 'invalid';
      return 'valid';
    }
  }

  // Plain key format: iterate all root-tier entries directly
  // (scoped entries are skipped because they require a kid)
  let foundRootEntry = false;
  for (const [, resolved] of keymap) {
    if (resolved.entry.tier !== 'root') continue;
    foundRootEntry = true;
    if (timingSafeEqual(provided, resolved.secret)) {
      if (!checkConstraints(resolved.entry, ctx)) return 'invalid';
      // Root tier: scope always passes
      return 'valid';
    }
  }

  return foundRootEntry ? 'invalid' : 'missing';
}

/**
 * Validate that a provided key matches any configured Service Key, without
 * enforcing a route-specific scope check. Used by auth middleware to detect
 * Service Key requests before endpoint-level scope validation runs.
 */
export function validateConfiguredKey(
  provided: string | null | undefined,
  keymap: Map<string, ResolvedKeyEntry> | null,
  ctx?: ConstraintContext,
): 'valid' | 'invalid' | 'missing' {
  if (provided == null) return 'missing';
  if (provided === '') return 'invalid';
  if (!keymap || keymap.size === 0) return 'missing';

  for (const [, resolved] of keymap) {
    if (!timingSafeEqual(provided, resolved.secret)) continue;
    if (!checkConstraints(resolved.entry, ctx)) return 'invalid';
    return 'valid';
  }

  return 'invalid';
}

// ─── Unified Validator ───

/**
 * Primary entry point for Service Key validation.
 *
 * Strategy:
 *   1. If config.serviceKeys is defined → use scoped engine (validateScopedKey)
 *   2. Otherwise → return missing
 */
export function validateKey(
  provided: string | null | undefined,
  requiredScope: ScopeString,
  config: FlareBaseConfig,
  env: Env,
  keymapCache?: Map<string, ResolvedKeyEntry> | null,
  ctx?: ConstraintContext,
): { result: 'valid' | 'invalid' | 'missing'; keymap: Map<string, ResolvedKeyEntry> | null } {
  const keymap = keymapCache !== undefined ? keymapCache : buildKeymap(config, env);
  if (keymap !== null) {
    const result = validateScopedKey(provided, requiredScope, keymap, ctx);
    return { result, keymap };
  }
  return { result: 'missing', keymap: null };
}

export type ResolvedServiceKeyResult =
  | {
      status: 'valid';
      key: { kid: string; tier: 'root' | 'scoped'; scopes: string[] };
    }
  | { status: 'missing' | 'invalid' | 'forbidden' };

/**
 * Validate a Service Key against `config.serviceKeys` and return structured metadata
 * (`kid`, `tier`, `scopes`) for HTTP App Functions. Distinguishes authentication
 * failure (`missing`/`invalid` -> 401) from authorization failure (`forbidden` -> 403).
 */
export function resolveValidatedServiceKey(
  provided: string | null | undefined,
  requiredScope: ScopeString,
  config: FlareBaseConfig,
  env: Env,
  ctx?: ConstraintContext,
): ResolvedServiceKeyResult {
  if (provided == null) return { status: 'missing' };
  if (provided === '') return { status: 'invalid' };
  const keymap = buildKeymap(config, env);
  if (!keymap || keymap.size === 0) return { status: 'missing' };

  let matchedEntry: ResolvedKeyEntry | null = null;
  if (provided.startsWith('jb_')) {
    const secondUnderscore = provided.indexOf('_', 3);
    if (secondUnderscore > 3) {
      const kid = provided.substring(3, secondUnderscore);
      const candidate = keymap.get(kid);
      if (candidate && timingSafeEqual(provided, candidate.secret)) {
        matchedEntry = candidate;
      }
    }
  } else {
    for (const [, resolved] of keymap) {
      if (resolved.entry.tier !== 'root') continue;
      if (timingSafeEqual(provided, resolved.secret)) {
        matchedEntry = resolved;
        break;
      }
    }
  }

  if (!matchedEntry) return { status: 'invalid' };
  if (!checkConstraints(matchedEntry.entry, ctx)) return { status: 'forbidden' };
  if (!matchesScope(requiredScope, matchedEntry.entry)) return { status: 'forbidden' };

  return {
    status: 'valid',
    key: {
      kid: matchedEntry.entry.kid,
      tier: matchedEntry.entry.tier,
      scopes: Array.isArray(matchedEntry.entry.scopes)
        ? [...matchedEntry.entry.scopes]
        : matchedEntry.entry.tier === 'root'
          ? ['*']
          : [],
    },
  };
}

/**
 * Resolve the required domain-scoped Service Key permission for `/admin/api/data/*`.
 * Keeps `auth:admin:*:*` keys confined to `/api/auth/admin/*` instead of granting
 * blanket control-plane access over tables, SQL/schema, settings, and admin accounts.
 */
export function resolveAdminDataScope(pathname: string, method: string): ScopeString {
  const action = method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD' ? 'read' : 'write';
  let subPath = pathname;
  if (subPath === '/admin/api/data') {
    subPath = '/';
  } else if (subPath.startsWith('/admin/api/data/')) {
    subPath = subPath.slice('/admin/api/data'.length);
  }
  if (!subPath.startsWith('/')) subPath = `/${subPath}`;

  if (/^\/menu\/[^/]+\/actions\/[^/]+(?:\/|$)/.test(subPath)) {
    return 'admin:data:menu:actions:execute';
  }
  if (
    subPath === '/tables' || subPath.startsWith('/tables/')
    || subPath === '/menu' || subPath.startsWith('/menu/')
    || subPath === '/schema'
    || subPath === '/rules-test'
    || subPath === '/dev' || subPath.startsWith('/dev/')
  ) {
    return `admin:data:tables:${action}`;
  }
  if (subPath === '/users' || subPath.startsWith('/users/') || subPath === '/cleanup-anon') {
    return `admin:data:users:${action}`;
  }
  if (subPath === '/storage' || subPath.startsWith('/storage/')) {
    return `admin:data:storage:${action}`;
  }
  if (subPath === '/push' || subPath.startsWith('/push/')) {
    return `admin:data:push:${action}`;
  }
  if (
    subPath === '/logs' || subPath.startsWith('/logs/')
    || subPath === '/monitoring'
    || subPath === '/analytics' || subPath.startsWith('/analytics/')
    || subPath === '/overview'
  ) {
    return `admin:data:observability:${action}`;
  }
  if (subPath === '/functions' || subPath === '/config-info') {
    return `admin:data:config:${action}`;
  }
  if (
    subPath === '/auth/settings' || subPath.startsWith('/auth/settings/')
    || subPath === '/email/templates' || subPath.startsWith('/email/templates/')
    || subPath === '/settings/integrations' || subPath.startsWith('/settings/integrations/')
  ) {
    return `admin:settings:*:${action}`;
  }
  if (subPath === '/admins' || subPath.startsWith('/admins/')) {
    return `admin:admins:*:${action}`;
  }
  return `admin:control-plane:*:${action}`;
}
