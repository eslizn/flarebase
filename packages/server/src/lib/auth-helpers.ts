import { FlareBaseError, getAuthAccess, type AuthAccess } from '@flarebase/shared';
import type { AuthContext } from '../middleware/auth.js';
import type { Env } from '../types.js';
import { getTrustedClientIp } from './client-ip.js';
import { parseConfig } from './runtime-config.js';

export type AuthAccessAction = Extract<keyof AuthAccess, string>;

export function normalizeOptionalRole(role: unknown, errorSlug?: string): string | undefined {
  if (role === undefined) return undefined;
  if (typeof role !== 'string') {
    throw new FlareBaseError(400, 'Role must be a non-empty string.', undefined, errorSlug);
  }
  const normalized = role.trim();
  if (!normalized) {
    throw new FlareBaseError(400, 'Role must be a non-empty string.', undefined, errorSlug);
  }
  if (normalized.length > 100) {
    throw new FlareBaseError(400, 'Role must not exceed 100 characters.', undefined, errorSlug);
  }
  return normalized;
}

/**
 * E.164 phone number normalization.
 * Strips whitespace, dashes, and parentheses. Must start with '+'.
 */
export function normalizePhone(phone: string, errorSlug?: string): string {
  const cleaned = phone.replace(/[\s\-()]/g, '');
  if (!/^\+[1-9]\d{6,14}$/.test(cleaned)) {
    throw new FlareBaseError(
      400,
      'Invalid phone number. Must be in E.164 format (e.g. +15551234567).',
      undefined,
      errorSlug,
    );
  }
  return cleaned;
}

export async function ensureAuthActionAllowed(
  c: { env: Env; req: { raw: Request }; get(name: string): unknown },
  action: AuthAccessAction,
  input: Record<string, unknown> | null,
): Promise<void> {
  const config = parseConfig(c.env);
  const rule = getAuthAccess(config.auth)?.[action];
  if (!rule) return;

  const auth = (c.get('auth') as Partial<AuthContext> | null | undefined) ?? null;
  const allowed = await Promise.resolve(rule(input, {
    request: c.req.raw,
    auth: auth && typeof auth.id === 'string' ? {
      id: auth.id,
      role: auth.role,
      email: auth.email ?? undefined,
      isAnonymous: auth.isAnonymous,
      custom: auth.custom ?? undefined,
      meta: auth.meta,
    } : null,
    ip: getTrustedClientIp(c.env, c.req.raw) ?? '0.0.0.0',
  }));

  if (!allowed) {
    throw new FlareBaseError(403, `Auth action '${action}' is not allowed.`, undefined, 'action-not-allowed');
  }
}
