import { getCloudflareRegion } from '../lib/cloudflare/runtime.js';
/**
 * Analytics API route — /api/analytics
 *
 * Endpoints:
 *   GET  /api/analytics/query  — Query request log metrics (Service Key required)
 *   POST /api/analytics/track  — Track custom events (JWT / Service Key / anonymous)
 *   GET  /api/analytics/events — Query custom events (Service Key required)
 *
 * This route is consumed by @flarebase/admin and @flarebase/web SDKs.
 * The admin dashboard uses /admin/api/data/analytics instead (separate auth).
 */
import { OpenAPIHono, createRoute, z, type HonoEnv } from '../lib/hono.js';
import type { AnalyticsEvent } from '../lib/cloudflare/analytics-data.js';
import type { Env } from '../types.js';
import { getAnalytics, getRequestBackground } from '../lib/worker-bindings.js';
import { parseConfig } from '../lib/runtime-config.js';
import { validateKey, buildConstraintCtx, resolveServiceKeyCandidate } from '../lib/service-key.js';
import { FlareBaseError } from '@flarebase/shared';
import { zodDefaultHook, trackEventsBodySchema, jsonResponseSchema, errorResponseSchema } from '../lib/schemas.js';
import { executeAnalyticsQuery, queryAnalyticsEvents, resolveAnalyticsGroupBy } from '../lib/analytics-query.js';


export const analyticsApi = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

// ─── Helpers ───

/** Require valid Service Key for admin-level endpoints */
function requireServiceKey(c: { env: Env; req: { header: (name: string) => string | undefined; raw: Request } }): void {
  const config = parseConfig(c.env);
  const provided = resolveServiceKeyCandidate(c.req);
  const constraintCtx = buildConstraintCtx(c.env as never, c.req);
  const { result } = validateKey(provided, 'analytics:*:*:*', config, c.env as never, undefined, constraintCtx);
  if (provided !== undefined && result !== 'valid') {
    throw new FlareBaseError(401, 'Invalid X-FlareBase-Service-Key for analytics queries.', undefined, 'unauthenticated');
  }
  if (result === 'missing') {
    throw new FlareBaseError(403, 'X-FlareBase-Service-Key is required for analytics queries.');
  }
  if (result === 'invalid') {
    throw new FlareBaseError(401, 'Invalid X-FlareBase-Service-Key for analytics queries.', undefined, 'unauthenticated');
  }
}

/** Max custom events per single POST request */
const MAX_EVENTS_PER_REQUEST = 100;
/** Max properties per event (keys) */
const MAX_PROPERTIES = 50;
/** Max total properties JSON size in bytes */
const MAX_PROPERTIES_BYTES = 4096;

// ─── GET /query — Request log metrics (Service Key required) ───

const queryAnalytics = createRoute({
  operationId: 'queryAnalytics',
  method: 'get',
  path: '/query',
  tags: ['admin'],
  summary: 'Query request log metrics',
  request: {
    query: z.object({
      range: z.string().optional().openapi({ description: 'Time range (e.g. 24h, 7d, 30d)', example: '24h' }),
      category: z.string().optional().openapi({ description: 'Filter by category' }),
      metric: z.string().optional().openapi({ description: 'Metric type (overview, detailed)', example: 'overview' }),
      groupBy: z.string().optional().openapi({ description: 'Group by interval (minute, tenMinute, hour, day)', example: 'hour' }),
      start: z.string().optional().openapi({ description: 'Custom ISO start time' }),
      end: z.string().optional().openapi({ description: 'Custom ISO end time' }),
      excludeCategory: z.string().optional().openapi({ description: 'Exclude a category from the result set', example: 'admin' }),
    }),
  },
  responses: {
    200: { description: 'Analytics data', content: { 'application/json': { schema: jsonResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

analyticsApi.openapi(queryAnalytics, async (c) => {
  requireServiceKey(c);

  const range = c.req.query('range') || '24h';
  const category = c.req.query('category') || '';
  const metric = c.req.query('metric') || 'overview';
  const start = c.req.query('start') || undefined;
  const end = c.req.query('end') || undefined;
  const excludeCategory = c.req.query('excludeCategory') || undefined;
  const categoryPattern = /^[a-zA-Z0-9_-]{1,64}$/;
  if (category && !categoryPattern.test(category)) {
    throw new FlareBaseError(400, 'Invalid category filter.', undefined, 'validation-failed');
  }
  if (excludeCategory && !categoryPattern.test(excludeCategory)) {
    throw new FlareBaseError(400, 'Invalid excludeCategory filter.', undefined, 'validation-failed');
  }
  const groupBy = resolveAnalyticsGroupBy(range, start, end, c.req.query('groupBy') || undefined);

  const result = await executeAnalyticsQuery(getAnalytics(c.env), { range, category, metric, groupBy, start, end, excludeCategory });
  return c.json(result);
});

// ─── POST /track — Custom event ingestion (JWT / Service Key / anonymous) ───

const trackEvents = createRoute({
  operationId: 'trackEvents',
  method: 'post',
  path: '/track',
  tags: ['client'],
  summary: 'Track custom events',
  request: {
    body: { content: { 'application/json': { schema: trackEventsBodySchema } }, required: true },
  },
  responses: {
    200: { description: 'Events tracked', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

analyticsApi.openapi(trackEvents, async (c) => {
  // Parse body
  let body: { events: Array<Record<string, unknown>> };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    throw new FlareBaseError(400, 'Invalid JSON body for analytics tracking. Send application/json with { events: [...] }.');
  }

  const events = body.events;
  if (!Array.isArray(events) || events.length === 0) {
    throw new FlareBaseError(400, 'Request body must contain a non-empty "events" array.');
  }
  if (events.length > MAX_EVENTS_PER_REQUEST) {
    throw new FlareBaseError(400, `Maximum ${MAX_EVENTS_PER_REQUEST} events per request.`);
  }

  // Determine userId from auth context
  const auth = c.get('auth' as never) as { id: string } | null | undefined;
  // Check if caller has Service Key (for userId override)
  let isServiceKey = false;
  try {
    const config = parseConfig(c.env);
    const provided = resolveServiceKeyCandidate(c.req);
    if (provided !== undefined) {
      const constraintCtx = buildConstraintCtx(c.env as never, c.req);
      const { result } = validateKey(provided, 'analytics:*:*:*', config, c.env as never, undefined, constraintCtx);
      isServiceKey = result === 'valid';
    }
  } catch { /* not a service key call */ }

  const background = getRequestBackground(c);
  const region = getCloudflareRegion(c.env, c.req) ?? '';

  // Validate and normalize events
  const validatedEvents: AnalyticsEvent[] = [];

  for (const e of events) {
    const name = e.name ?? e.eventName;
    if (typeof name !== 'string' || !name.trim()) {
      throw new FlareBaseError(400, 'Each event must have a non-empty "name" string.');
    }

    // Properties validation
    let properties: Record<string, unknown> | null = null;
    if (e.properties != null) {
      if (typeof e.properties !== 'object' || Array.isArray(e.properties)) {
        throw new FlareBaseError(400, 'Event "properties" must be a plain object.');
      }
      const propKeys = Object.keys(e.properties as Record<string, unknown>);
      if (propKeys.length > MAX_PROPERTIES) {
        throw new FlareBaseError(400, `Event properties limited to ${MAX_PROPERTIES} keys.`);
      }
      const jsonStr = JSON.stringify(e.properties);
      if (new TextEncoder().encode(jsonStr).length > MAX_PROPERTIES_BYTES) {
        throw new FlareBaseError(400, `Event properties limited to ${MAX_PROPERTIES_BYTES} bytes.`);
      }
      properties = e.properties as Record<string, unknown>;
    }

    // userId: JWT → auth.id, Service Key → body.userId, else null
    let userId: string | null = null;
    if (auth?.id) {
      userId = auth.id;
    } else if (isServiceKey && typeof e.userId === 'string') {
      userId = e.userId;
    }

    const now = Date.now();
    let eventTimestamp = now;
    if (e.timestamp !== undefined) {
      if (typeof e.timestamp !== 'number' || !Number.isFinite(e.timestamp)) {
        throw new FlareBaseError(400, 'Each event "timestamp" must be a finite number.');
      }
      if (isServiceKey) {
        const minServiceTs = Date.UTC(2020, 0, 1);
        const maxServiceTs = now + 24 * 3600_000;
        eventTimestamp = Math.min(Math.max(e.timestamp, minServiceTs), maxServiceTs);
      } else {
        const minClientTs = now - 24 * 3600_000;
        const maxClientTs = now + 5 * 60_000;
        eventTimestamp = Math.min(Math.max(e.timestamp, minClientTs), maxClientTs);
      }
    }

    validatedEvents.push({
      timestamp: eventTimestamp,
      userId,
      eventName: name.trim(),
      properties,
      region,
    });
  }

  const store = getAnalytics(c.env)?.events;
  if (!store) {
    console.warn('[Analytics] Custom event storage unavailable; events dropped.');
    return c.json({ ok: true, count: 0 });
  }
  const writePromise = store.append(validatedEvents).catch(error => {
    console.error('[Analytics] Events write failed:', error);
  });

  try {
    if (background) background.waitUntil(writePromise);
    else await writePromise;
  } catch {
    // A host that refuses lifetime extension must still finish recording the events.
    await writePromise;
  }

  return c.json({ ok: true, count: validatedEvents.length });
});

// ─── GET /events — Query custom events (Service Key required) ───

const queryCustomEvents = createRoute({
  operationId: 'queryCustomEvents',
  method: 'get',
  path: '/events',
  tags: ['admin'],
  summary: 'Query custom events',
  request: {
    query: z.object({
      range: z.string().optional().openapi({ description: 'Time range (e.g. 24h, 7d, 30d)', example: '24h' }),
      event: z.string().optional().openapi({ description: 'Filter by event name' }),
      userId: z.string().optional().openapi({ description: 'Filter by user ID' }),
      metric: z.string().optional().openapi({ description: 'Metric type (list, count, timeSeries, topEvents)', example: 'list' }),
      groupBy: z.string().optional().openapi({ description: 'Group by interval (minute, tenMinute, hour, day)', example: 'hour' }),
      limit: z.string().optional().openapi({ description: 'Max items to return', example: '50' }),
      cursor: z.string().optional().openapi({ description: 'Pagination cursor' }),
    }),
  },
  responses: {
    200: { description: 'Custom events', content: { 'application/json': { schema: jsonResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

analyticsApi.openapi(queryCustomEvents, async (c) => {
  requireServiceKey(c);

  const range = c.req.query('range') || '24h';
  const event = c.req.query('event') || '';
  const userId = c.req.query('userId') || '';
  const metric = c.req.query('metric') || 'list';
  const groupBy = c.req.query('groupBy') || 'hour';
  const limit = c.req.query('limit') || '50';
  const cursor = c.req.query('cursor') || '';

  const result = await queryAnalyticsEvents(getAnalytics(c.env), {
    range, event, userId, metric, groupBy, limit, cursor,
  });
  return c.json(result);
});
