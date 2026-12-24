import type { Env } from '../../types.js';
import { FlareBaseError, normalizeCaptchaHostname } from '@flarebase/shared';
import { resolveAuthDb, type AuthDb } from '../../lib/auth-db.js';

export interface MonitoringStats {
  subsystem?: string;
  activeConnections: number;
  authenticatedConnections?: number;
  channels: number;
  channelDetails?: Array<{ channel: string; subscribers: number }>;
}

export function emptyMonitoringStats(): MonitoringStats {
  return {
    activeConnections: 0,
    authenticatedConnections: 0,
    channels: 0,
    channelDetails: [],
  };
}

export async function fetchRecentLogsFromDo(
  env: Env,
  options: {
    limit: number;
    level?: string;
    pathFilter?: string;
    category?: string;
  },
): Promise<Array<Record<string, unknown>> | null> {
  if (!env.LOGS) return null;

  try {
    const logsId = env.LOGS.idFromName('logs:main');
    const logsDO = env.LOGS.get(logsId);
    const params = new URLSearchParams({
      limit: String(Math.max(1, Math.min(options.limit, 200))),
    });

    if (options.level) params.set('level', options.level);
    if (options.pathFilter) params.set('path', options.pathFilter);
    if (options.category) params.set('category', options.category);

    const resp = await logsDO.fetch(
      new Request(`http://internal/internal/logs/recent?${params.toString()}`),
    );
    if (!resp.ok) return [];

    const data = await resp.json<{ logs?: Array<Record<string, unknown>> }>();
    return data.logs ?? [];
  } catch {
    return [];
  }
}

export function getLogStatusCode(log: Record<string, unknown>): number {
  const status = log.status;
  if (typeof status === 'number') return status;
  if (typeof status === 'string') {
    const parsed = Number.parseInt(status, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function matchesLogLevel(status: number, level: string): boolean {
  const normalized = level.toLowerCase();
  if (normalized === 'error') return status >= 500;
  if (normalized === 'warn') return (status >= 300 && status < 500 && status !== 304);
  if (normalized === 'info') return (status >= 200 && status < 300) || status === 304;
  return true;
}

/** Resolve AuthDb from Hono context. Defaults to D1 (DB binding). */
export function getAuthDb(c: { env: Env }): AuthDb {
  return resolveAuthDb(c.env as unknown as Record<string, unknown>);
}

export function assertFlatAdminQuery(url: string): void {
  const query = new URL(url).searchParams;
  for (const selector of ['instance', 'dbKey', 'instanceId', 'namespace']) {
    if (query.has(selector)) {
      throw new FlareBaseError(400, `The '${selector}' parameter has been removed. This API uses the primary database.`);
    }
  }
}

export function normalizeCaptchaHostnameInput(entry: string): string {
  const normalized = normalizeCaptchaHostname(entry);
  if (!normalized) {
    throw new FlareBaseError(
      400,
      `Invalid CAPTCHA hostname '${entry}'. Provide an exact hostname without wildcards, schemes, ports, or paths.`,
      undefined,
      'validation-failed',
    );
  }
  return normalized;
}

export function normalizeNullableStringField(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
