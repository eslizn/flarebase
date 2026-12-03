/** Room HTTP and WebSocket API; each room ID selects one actor. */
import { requireInternalKvPort, getRequestRuntime } from '../lib/request-ports.js';
import { OpenAPIHono, createRoute, z, type HonoEnv } from '../lib/hono.js';
import type { FlareBaseConfig, RoomHandlerContext, RoomConfig } from '@flarebase/shared';
import type { Context } from 'hono';
import type { ActorPort } from '@flarebase/ports';
import { cloudflareKv } from '@flarebase/platform-cloudflare';
import { parseConfig } from '../lib/runtime-config.js';
import { buildRoomHandlerContext } from '../lib/functions.js';
import { isRoomId, MAX_ROOM_ID_BYTES, resolveRoomRuntime, roomActorName } from '../lib/room-runtime.js';
import { zodDefaultHook, jsonResponseSchema, errorResponseSchema } from '../lib/schemas.js';
import { resolveRootServiceKey } from '../lib/service-key.js';
import {
  acquirePendingWebSocketSlot,
  getPendingWebSocketCount,
  releasePendingWebSocketSlot,
} from '../lib/websocket-pending.js';
import { getTrustedClientIp } from '../lib/client-ip.js';


export const roomRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

const MAX_PENDING_PER_IP = 5;
const PENDING_TTL_SECONDS = 60;
const roomIdSchema = z.string().refine(isRoomId, {
  message: 'Room ID must be non-empty, at most 120 UTF-8 bytes, with no control characters or surrounding whitespace.',
}).openapi({ description: 'Room ID, at most ' + MAX_ROOM_ID_BYTES + ' UTF-8 bytes' });
const roomQuerySchema = z.strictObject({ id: roomIdSchema });
const roomConnectDiagnosticSchema = z.object({
  ok: z.boolean(),
  type: z.string(),
  category: z.string(),
  message: z.string(),
  roomId: z.string().optional(),
  runtime: z.string().optional(),
  pendingCount: z.number().optional(),
  maxPending: z.number().optional(),
});
const roomSummarySchema = z.object({
  roomId: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  occupancy: z.object({
    activeMembers: z.number(),
    activeConnections: z.number(),
  }),
  updatedAt: z.string(),
});
const roomSummaryBatchBodySchema = z.strictObject({
  ids: z.array(roomIdSchema).min(1).max(100).openapi({ description: 'Room IDs to summarize' }),
});
const roomSummaryCollectionSchema = z.object({
  items: z.array(roomSummarySchema),
  deniedIds: z.array(z.string()),
  updatedAt: z.string(),
});

const ROOM_NOT_CONFIGURED = 'Room is not configured.';
const ROOM_RUNTIME_NOT_CONFIGURED = "Room runtime 'rooms' not configured";
let warnedMetadataFallback = false;

function isMetadataPublic(room: RoomConfig | undefined): boolean {
  return room?.public === true || Boolean(room?.public && room.public.metadata);
}

function getRoomAuthContext(
  auth: {
    id?: string;
    role?: string;
    email?: string | null;
    custom?: Record<string, unknown> | null;
    isAnonymous?: boolean;
    meta?: Record<string, unknown>;
  } | null | undefined,
) {
  if (!auth?.id) return null;
  return {
    id: auth.id,
    role: auth.role,
    email: auth.email ?? undefined,
    custom: auth.custom ?? undefined,
    isAnonymous: auth.isAnonymous,
    meta: auth.meta,
  };
}

function buildRoomRouteAccessContext(
  c: Context<HonoEnv>,
  config: FlareBaseConfig,
): RoomHandlerContext {
  return buildRoomHandlerContext({
    env: c.env,
    executionCtx: getRequestRuntime(c).background,
    serviceKey: resolveRootServiceKey(config, c.env),
  });
}

const connectRoom = createRoute({
  operationId: 'connectRoom',
  method: 'get',
  path: '/',
  tags: ['client'],
  summary: 'Connect to room WebSocket',
  description: 'WebSocket upgrade endpoint for Room connections. Requires Upgrade: websocket header.',
  request: {
    query: roomQuerySchema,
  },
  responses: {
    101: { description: 'WebSocket upgrade successful' },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    429: { description: 'Rate limited', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

const roomConnectCheck = createRoute({
  operationId: 'checkRoomConnection',
  method: 'get',
  path: '/connect-check',
  tags: ['client'],
  summary: 'Check room WebSocket connection prerequisites',
  request: {
    query: roomQuerySchema,
  },
  responses: {
    200: { description: 'Room connection looks ready', content: { 'application/json': { schema: roomConnectDiagnosticSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: roomConnectDiagnosticSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: roomConnectDiagnosticSchema } } },
    404: { description: 'Room feature not configured', content: { 'application/json': { schema: roomConnectDiagnosticSchema } } },
    429: { description: 'Rate limited', content: { 'application/json': { schema: roomConnectDiagnosticSchema } } },
  },
});

roomRoute.openapi(roomConnectCheck, async (c) => {
  const { id: roomId } = (c.req.valid('query') as z.infer<typeof roomQuerySchema>);
  const config = parseConfig(c.env);
  if (config.release && !config.room) {
    return c.json({
      ok: false, type: 'room_not_configured', category: 'config',
      message: ROOM_NOT_CONFIGURED, roomId,
    }, 403);
  }

  const runtime = resolveRoomRuntime(c.env);
  if (!runtime.actor?.capabilities.webSocket) {
    return c.json({
      ok: false, type: 'room_runtime_unconfigured', category: 'config',
      message: ROOM_RUNTIME_NOT_CONFIGURED, roomId, runtime: runtime.target,
    }, 404);
  }

  const ip = getTrustedClientIp(c.env, c.req) ?? 'unknown';
  const kvKey = 'ws:room:pending:' + ip;
  const pendingCount = await getPendingWebSocketCount(requireInternalKvPort(c.env), kvKey).catch(() => 0);
  const details = { roomId, runtime: runtime.target, pendingCount, maxPending: MAX_PENDING_PER_IP };
  if (pendingCount >= MAX_PENDING_PER_IP) {
    return c.json({
      ok: false, type: 'room_connect_rate_limited', category: 'rate_limit',
      message: 'Too many pending Room connections', ...details,
    }, 429);
  }

  return c.json({
    ok: true, type: 'room_connect_ready', category: 'ready',
    message: 'Room WebSocket preflight passed', ...details,
  }, 200);
});

function fetchRoomActor(
  actor: ActorPort<Request, Response>,
  roomId: string,
  path: '/websocket' | '/metadata' | '/summary',
  headers: Headers,
): Promise<Response> {
  const url = new URL(path, 'http://room.internal');
  url.searchParams.set('id', roomId);
  return actor.fetch(roomActorName(roomId), new Request(url, { headers }));
}

roomRoute.openapi(connectRoom, async (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.json({ code: 400, message: 'Expected WebSocket upgrade' }, 400);
  }
  const { id: roomId } = (c.req.valid('query') as z.infer<typeof roomQuerySchema>);
  const config = parseConfig(c.env);
  if (config.release && !config.room) {
    return c.json({ code: 403, message: ROOM_NOT_CONFIGURED }, 403);
  }

  const runtime = resolveRoomRuntime(c.env);
  if (!runtime.actor?.capabilities.webSocket) {
    return c.json({ code: 404, message: ROOM_RUNTIME_NOT_CONFIGURED }, 404);
  }

  const ip = getTrustedClientIp(c.env, c.req) ?? 'unknown';
  const kvKey = 'ws:room:pending:' + ip;
  const kv = requireInternalKvPort(c.env);
  let pendingTracked = false;

  try {
    pendingTracked = await acquirePendingWebSocketSlot(
      kv, kvKey, MAX_PENDING_PER_IP, PENDING_TTL_SECONDS,
    );
    if (!pendingTracked) {
      return c.json({ code: 429, message: 'Too many pending Room connections' }, 429);
    }
  } catch {
    // KV failure shouldn't block legitimate connections.
  }

  try {
    return await fetchRoomActor(runtime.actor, roomId, '/websocket', c.req.raw.headers);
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

/**
 * GET /api/room/metadata?id={roomId}
 * HTTP endpoint to query room metadata without joining.
 * In release mode, metadata requires either an explicit access rule or public.metadata opt-in.
 */
const getRoomMetadata = createRoute({
  operationId: 'getRoomMetadata',
  method: 'get',
  path: '/metadata',
  tags: ['client'],
  summary: 'Get room metadata',
  request: {
    query: roomQuerySchema,
  },
  responses: {
    200: { description: 'Room metadata', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

const getRoomSummary = createRoute({
  operationId: 'getRoomSummary',
  method: 'get',
  path: '/summary',
  tags: ['client'],
  summary: 'Get room summary',
  description: 'Returns lobby-safe room metadata plus current occupancy without joining the room.',
  request: {
    query: roomQuerySchema,
  },
  responses: {
    200: { description: 'Room summary', content: { 'application/json': { schema: roomSummarySchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

const getRoomSummaries = createRoute({
  operationId: 'getRoomSummaries',
  method: 'post',
  path: '/summaries',
  tags: ['client'],
  summary: 'Get summaries for multiple rooms',
  description: 'Returns lobby-safe room metadata plus current occupancy for multiple room IDs.',
  request: {
    body: { content: { 'application/json': { schema: roomSummaryBatchBodySchema } }, required: true },
  },
  responses: {
    200: { description: 'Room summaries', content: { 'application/json': { schema: roomSummaryCollectionSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Room feature not configured', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

function createMetadataPolicy(c: Context<HonoEnv>, label: string) {
  const config = parseConfig(c.env);
  if (config.release && !config.room) return { reason: ROOM_NOT_CONFIGURED } as const;
  const rule = config.room?.access?.metadata;
  if (!rule) {
    if (config.release && !isMetadataPublic(config.room)) {
      return { reason: label + ' requires access.metadata or public.metadata in release mode' } as const;
    }
    if (!config.release && !warnedMetadataFallback) {
      warnedMetadataFallback = true;
      console.warn('[Room] Metadata rule is unset in local development. Set room.access.metadata or room.public.metadata to make the behavior explicit.');
    }
    return { allows: async () => true } as const;
  }

  const auth = getRoomAuthContext(c.get('auth'));
  const accessCtx = buildRoomRouteAccessContext(c, config);
  return {
    async allows(roomId: string) {
      try {
        return await rule(auth, roomId, accessCtx) === true;
      } catch {
        return false;
      }
    },
  } as const;
}

async function fetchAuthorizedRoom(
  c: Context<HonoEnv>,
  id: string,
  path: '/metadata' | '/summary',
  label: string,
) {
  const policy = createMetadataPolicy(c, label);
  if ('reason' in policy) {
    return c.json({ code: 403, message: policy.reason }, 403);
  }
  if (!(await policy.allows(id))) {
    return c.json({ code: 403, message: 'Denied by room metadata access rule' }, 403);
  }
  const { actor } = resolveRoomRuntime(c.env);
  if (!actor) return c.json({ code: 404, message: ROOM_RUNTIME_NOT_CONFIGURED }, 404);
  return fetchRoomActor(actor, id, path, c.req.raw.headers);
}

roomRoute.openapi(getRoomMetadata, (c) =>
  fetchAuthorizedRoom(c, (c.req.valid('query') as z.infer<typeof roomQuerySchema>).id, '/metadata', 'Room metadata'));

roomRoute.openapi(getRoomSummary, (c) =>
  fetchAuthorizedRoom(c, (c.req.valid('query') as z.infer<typeof roomQuerySchema>).id, '/summary', 'Room summary'));

roomRoute.openapi(getRoomSummaries, async (c) => {
  const roomIds = [...new Set((c.req.valid('json') as z.infer<typeof roomSummaryBatchBodySchema>).ids)];
  const policy = createMetadataPolicy(c, 'Room summaries');
  if ('reason' in policy) return c.json({ code: 403, message: policy.reason }, 403);
  const { actor } = resolveRoomRuntime(c.env);
  if (!actor) return c.json({ code: 404, message: ROOM_RUNTIME_NOT_CONFIGURED }, 404);

  const allowedIds: string[] = [];
  const deniedIds: string[] = [];
  for (const roomId of roomIds) {
    (await policy.allows(roomId) ? allowedIds : deniedIds).push(roomId);
  }
  const items = await Promise.all(allowedIds.map(async (roomId) => {
    const res = await fetchRoomActor(actor, roomId, '/summary', c.req.raw.headers);
    if (!res.ok) throw new Error('Failed to load a room summary.');
    return res.json() as Promise<z.infer<typeof roomSummarySchema>>;
  }));

  return c.json({ items, deniedIds, updatedAt: new Date().toISOString() });
});
