import { getCloudflareRegion } from '../lib/cloudflare/runtime.js';
/**
 * Request logging middleware.
 *
 * Records method, path, status, duration, userId, and enriched analytics
 * fields (category, subcategory, target, operation, region, sizes) for
 * every request. Uses LogWriter adapter for environment-aware storage.
 */
import type { MiddlewareHandler } from 'hono';
import type { Env } from '../types.js';
import { createLogWriter } from '../lib/log-writer.js';
import { parseRoute } from '../lib/route-parser.js';
import { parseConfig } from '../lib/runtime-config.js';
import { getRequestBackground } from '../lib/worker-bindings.js';

type HonoEnv = { Bindings: Env };
type LogFieldOverrides = Partial<{
  category: string;
  subcategory: string;
  target1: string;
  target2: string;
  operation: string;
  region: string;
  requestSize: number;
  responseSize: number;
  resultCount: number;
  userId: string;
}>;

function resolveRequestPath(c: {
  req: {
    path?: string;
    url: string;
  };
}): string {
  if (typeof c.req.path === 'string' && c.req.path.length > 0) {
    return c.req.path;
  }

  try {
    return new URL(c.req.url, 'http://flarebase.local').pathname;
  } catch {
    return '/';
  }
}

export const loggerMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const logsMode = parseConfig(c.env).analytics?.logs ?? 'auto';
  if (logsMode === 'off') {
    await next();
    return;
  }

  const background = getRequestBackground(c);
  const start = Date.now();

  // Pre-compute route classification before response
  const path = resolveRequestPath(c);
  const method = c.req.method;
  const route = parseRoute(method, path);

  // Capture request size from Content-Length header
  const requestSize = parseInt(c.req.header('content-length') || '0', 10) || 0;

  await next();

  const duration = Date.now() - start;
  const auth = c.get('auth' as never) as { id: string } | null | undefined;

  // Capture response size from Content-Length header
  const responseSize = parseInt(c.res.headers.get('content-length') || '0', 10) || 0;
  const overrides = (c.get('logFields' as never) ?? {}) as LogFieldOverrides;

  const logger = logsMode === 'auto'
    ? createLogWriter(c.env ?? {}, background)
    : createLogWriter(c.env ?? {}, background, { mode: logsMode });

  const entry = {
    method,
    path,
    status: c.res.status,
    duration,
    userId: overrides.userId ?? auth?.id,
    timestamp: Date.now(),
    // Enriched analytics fields
    category: overrides.category ?? route.category,
    subcategory: overrides.subcategory ?? route.subcategory,
    target1: overrides.target1 ?? route.target1,
    target2: overrides.target2 ?? route.target2,
    operation: overrides.operation ?? route.operation,
    region: overrides.region ?? getCloudflareRegion(c.env, c.req) ?? '',
    requestSize: overrides.requestSize ?? requestSize,
    responseSize: overrides.responseSize ?? responseSize,
    resultCount: overrides.resultCount ?? 0,
  };

  // Fire-and-forget — don't block response
  if (background) {
    background.waitUntil(
      Promise.resolve().then(() => logger.write(entry)),
    );
  } else {
    // Unit test environment or no execution context — write synchronously
    logger.write(entry);
  }
};
