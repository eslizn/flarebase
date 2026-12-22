import { requireInternalKv } from '../lib/worker-bindings.js';
import { OpenAPIHono, createRoute, z, type HonoEnv } from '../lib/hono.js';
import {
  acquirePendingWebSocketSlot,
  getPendingWebSocketCount,
  releasePendingWebSocketSlot,
} from '../lib/websocket-pending.js';
import {
  DATABASE_LIVE_HUB_DO_NAME,
  parseFlatLiveChannel,
  publishFlatLiveBroadcast,
} from '../lib/database-live-emitter.js';
import { parseConfig } from '../lib/runtime-config.js';
import { resolveDatabaseTables } from '@flarebase/shared';
import { validateKey, buildConstraintCtx, resolveServiceKeyCandidate } from '../lib/service-key.js';
import { getTrustedClientIp } from '../lib/client-ip.js';
import {
  zodDefaultHook,
  broadcastBodySchema,
  jsonResponseSchema,
  errorResponseSchema,
} from '../lib/schemas.js';

export const databaseLiveRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

function invalidDatabaseLiveJsonMessage(): string {
  return 'Invalid JSON body for database-live broadcast. Send application/json with { channel, event, payload? }.';
}

const MAX_PENDING_PER_IP = 5;
const PENDING_TTL_SECONDS = 60;
const dbLiveQuerySchema = z.object({
  channel: z.string().optional().openapi({ description: 'Flat database Live channel or custom Live channel' }),
  table: z.string().optional().openapi({ description: 'Configured business table', example: 'posts' }),
  docId: z.string().optional().openapi({ description: 'Optional record ID; cannot contain a colon', example: 'post-1' }),
});

const dbConnectDiagnosticSchema = z.object({
  ok: z.boolean(),
  type: z.string(),
  category: z.string(),
  message: z.string(),
  channel: z.string().optional(),
  pendingCount: z.number().optional(),
  maxPending: z.number().optional(),
});

function resolveDatabaseLiveChannel(
  config: ReturnType<typeof parseConfig>,
  url: string,
): { ok: true; channel: string } | { ok: false; message: string } {
  const params = new URL(url).searchParams;
  if (['namespace', 'instanceId', 'instance', 'dbKey'].some(name => params.has(name))) {
    return { ok: false, message: 'Database Live no longer accepts namespace or instance parameters.' };
  }
  const table = params.get('table');
  const docId = params.get('docId');
  const explicit = params.get('channel');
  if (explicit !== null && (table !== null || docId !== null)) {
    return { ok: false, message: 'Provide channel or table with an optional docId, not both.' };
  }
  if (explicit === null && (!table || table.includes(':') || docId?.includes(':'))) {
    return { ok: false, message: 'Provide a valid table with an optional docId.' };
  }
  const channel = explicit ?? (docId !== null ? `dblive:${table}:${docId}` : `dblive:${table}`);
  const target = parseFlatLiveChannel(channel);
  if (!target || (explicit === null && target.kind !== 'records')) {
    return { ok: false, message: 'Invalid Database Live channel.' };
  }
  if (target.kind === 'records' && !Object.hasOwn(resolveDatabaseTables(config), target.table)) {
    return { ok: false, message: `Table '${target.table}' is not in the business catalog.` };
  }
  return { ok: true, channel };
}

function getPendingKey(ip: string): string {
  return `ws:pending:${ip}`;
}

const checkDatabaseConnection = createRoute({
  operationId: 'checkDatabaseSubscriptionConnection',
  method: 'get',
  path: '/connect-check',
  tags: ['client'],
  summary: 'Check database live subscription WebSocket prerequisites',
  request: {
    query: dbLiveQuerySchema,
  },
  responses: {
    200: { description: 'Database live connection looks ready', content: { 'application/json': { schema: dbConnectDiagnosticSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: dbConnectDiagnosticSchema } } },
    429: { description: 'Rate limited', content: { 'application/json': { schema: dbConnectDiagnosticSchema } } },
  },
});

databaseLiveRoute.openapi(checkDatabaseConnection, async (c) => {
  const config = parseConfig(c.env);
  const channelResult = resolveDatabaseLiveChannel(config, c.req.url);

  if (!channelResult.ok) {
    return c.json({
      ok: false,
      type: 'db_connect_invalid_request',
      category: 'request',
      message: channelResult.message,
    }, 400);
  }
  const channel = channelResult.channel;

  const ip = getTrustedClientIp(c.env, c.req) ?? 'unknown';
  const kvKey = getPendingKey(ip);
  const pendingCount = await getPendingWebSocketCount(requireInternalKv(c.env), kvKey).catch(() => 0);
  if (pendingCount >= MAX_PENDING_PER_IP) {
    return c.json({
      ok: false,
      type: 'db_connect_rate_limited',
      category: 'rate_limit',
      message: 'Too many pending WebSocket connections',
      channel,
      pendingCount,
      maxPending: MAX_PENDING_PER_IP,
    }, 429);
  }

  return c.json({
    ok: true,
    type: 'db_connect_ready',
    category: 'ready',
    message: 'Database live subscription preflight passed',
    channel,
    pendingCount,
    maxPending: MAX_PENDING_PER_IP,
  }, 200);
});

const connectDatabaseSubscription = createRoute({
  operationId: 'connectDatabaseSubscription',
  method: 'get',
  path: '/subscribe',
  tags: ['client'],
  summary: 'Connect to database live subscriptions WebSocket',
  description: 'Database-owned WebSocket entrypoint for onSnapshot subscriptions. Requires Upgrade: websocket header.',
  request: {
    query: dbLiveQuerySchema,
  },
  responses: {
    101: { description: 'WebSocket upgrade successful' },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    429: { description: 'Rate limited', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

/**
 * POST /broadcast
 * Server-side broadcast to a database-live channel.
 * Service Key required AND validated.
 * Body: { channel: string, event: string, payload?: Record<string, unknown> }
 */
const databaseLiveBroadcast = createRoute({
  operationId: 'databaseLiveBroadcast',
  method: 'post',
  path: '/broadcast',
  tags: ['admin'],
  summary: 'Broadcast to a custom Live channel',
  description: 'Accepts dblive:$broadcast:<name> or dblive:$presence:<name>, never a table channel.',
  request: {
    body: { content: { 'application/json': { schema: broadcastBodySchema } }, required: true },
  },
  responses: {
    200: { description: 'Broadcast sent', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    503: { description: 'Live hub unavailable', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

databaseLiveRoute.openapi(databaseLiveBroadcast, async (c) => {
  let body: { channel?: string; event?: string; payload?: Record<string, unknown> };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidDatabaseLiveJsonMessage() }, 400);
  }

  const { channel, event, payload } = body;
  if (!channel || typeof channel !== 'string') {
    return c.json({ code: 400, message: "Missing required field 'channel' for database-live broadcast." }, 400);
  }
  if (!event || typeof event !== 'string') {
    return c.json({ code: 400, message: "Missing required field 'event' for database-live broadcast." }, 400);
  }

  const target = parseFlatLiveChannel(channel);
  if (!target || target.kind === 'records') {
    return c.json({ code: 400, message: 'Broadcasts require a custom Live channel.' }, 400);
  }
  const config = parseConfig(c.env);
  const key = resolveServiceKeyCandidate(c.req, c.get('serviceKeyToken'));
  if (key === undefined) {
    return c.json({ code: 403, message: 'A Service Key is required for Live broadcasts.' }, 403);
  }
  const { result } = validateKey(
    key,
    `db:channel:${target.kind}/${target.name}:broadcast`,
    config,
    c.env,
    undefined,
    buildConstraintCtx(c.env, c.req),
  );
  if (result !== 'valid') {
    return c.json({ code: 401, message: 'Invalid Service Key for this Live broadcast.' }, 401);
  }
  if (!c.env.DATABASE_LIVE) return c.json({ code: 503, message: 'Database Live is unavailable.' }, 503);

  try {
    await publishFlatLiveBroadcast(c.env, channel, event, payload);
  } catch (error) {
    console.warn('[db-live] custom broadcast failed', error);
    return c.json({ code: 503, message: 'Database Live is unavailable.' }, 503);
  }

  return c.json({ ok: true });
});

databaseLiveRoute.openapi(connectDatabaseSubscription, async (c) => {
  const upgradeHeader = c.req.header('Upgrade');
  if (upgradeHeader !== 'websocket') {
    return c.json({ code: 400, message: 'Expected WebSocket upgrade' }, 400);
  }

  const config = parseConfig(c.env);
  if (!c.env.DATABASE_LIVE) {
    return c.json({ code: 503, message: 'Database Live is unavailable.' }, 503);
  }
  const channelResult = resolveDatabaseLiveChannel(config, c.req.url);
  if (!channelResult.ok) {
    return c.json({ code: 400, message: channelResult.message }, 400);
  }
  const channel = channelResult.channel;

  const ip = getTrustedClientIp(c.env, c.req) ?? 'unknown';
  const kvKey = getPendingKey(ip);
  const kv = requireInternalKv(c.env);
  let pendingTracked = false;

  try {
    pendingTracked = await acquirePendingWebSocketSlot(
      kv,
      kvKey,
      MAX_PENDING_PER_IP,
      PENDING_TTL_SECONDS,
    );
    if (!pendingTracked) {
      return c.json({
        code: 429,
        message: 'Too many pending WebSocket connections',
      }, 429);
    }
  } catch {
    // KV failure shouldn't block legitimate connections
  }

  const doId = c.env.DATABASE_LIVE.idFromName(DATABASE_LIVE_HUB_DO_NAME);
  const doStub = c.env.DATABASE_LIVE.get(doId);

  const url = new URL(c.req.url);
  url.pathname = '/primary/websocket';
  url.search = '';
  url.searchParams.set('channel', channel);
  const doRequest = new Request(url.toString(), {
    headers: c.req.raw.headers,
  });

  try {
    return await doStub.fetch(doRequest);
  } finally {
    if (pendingTracked) {
      try {
        await releasePendingWebSocketSlot(kv, kvKey, PENDING_TTL_SECONDS);
      } catch {
        // KV failure shouldn't break an already accepted connection.
      }
    }
  }
});
