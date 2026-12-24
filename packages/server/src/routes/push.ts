import type { WorkerKv } from '../lib/cloudflare/binding-types.js';
/**
 * Push notification route — /api/push
 *
 * Endpoints:
 *   POST /api/push/register          — Client registers device token (JWT auth)
 *   POST /api/push/unregister        — Client unregisters device token (JWT auth)
 *   POST /api/push/send              — Server sends push to userId (Service Key)
 *   POST /api/push/send-many         — Server sends push to multiple userIds (Service Key)
 *   POST /api/push/send-to-token     — Server sends directly using FCM token (Service Key)
 *   POST /api/push/send-to-topic     — Server sends to FCM topic (Service Key)
 *   POST /api/push/broadcast         — Server broadcasts to all devices (Service Key)
 *   POST /api/push/topic/subscribe   — Client subscribes to topic via server (JWT, web용)
 *   POST /api/push/topic/unsubscribe — Client unsubscribes from topic (JWT, web용)
 *   GET  /api/push/tokens            — Server queries device tokens (Service Key)
 *   GET  /api/push/logs              — Server queries push logs (Service Key)
 *   PATCH /api/push/tokens           — Server updates device metadata (Service Key)
 *
 * All push delivery goes through FCM only. iOS/Android/Web all use FCM Registration Tokens.
 */
import type { WorkerBackground } from '../lib/cloudflare/runtime-types.js';
import { OpenAPIHono, createRoute, z, type HonoEnv } from '../lib/hono.js';
import { FlareBaseError, getPushAccess, getPushHandlers } from '@flarebase/shared';
import type { AuthContext, PushHookCtx, PushSendInput, PushSendOutput } from '@flarebase/shared';
import type { Env } from '../types.js';
import { parseConfig } from '../lib/runtime-config.js';
import { runtimeSettingsMiddleware } from '../lib/runtime-settings.js';
import { validateKey, buildConstraintCtx } from '../lib/service-key.js';
import { zodDefaultHook, jsonResponseSchema, errorResponseSchema } from '../lib/schemas.js';
import { resolveAuthDb, type AuthDb } from '../lib/auth-db.js';
import { storePushLog, getPushLogs, redactPushToken, type PushLogEntry } from '../lib/push-token.js';
import { requireInternalKv, getPushSender, getRequestBackground } from '../lib/worker-bindings.js';
import type { PushPayload, PushSender } from '../lib/cloudflare/push-types.js';
import { FCM_SEND_CONCURRENCY, mapSettledWithConcurrency } from '../lib/concurrency.js';


export const pushRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });
pushRoute.use('*', runtimeSettingsMiddleware);

/** Chunk size for token-based multicast (500 tokens per batch). */
const TOKEN_CHUNK_SIZE = 500;

/** Max metadata size in bytes. */
const MAX_METADATA_BYTES = 1024;
const utf8Encoder = new TextEncoder();

async function getPushDb(c: { env: Env }): Promise<AuthDb> {
  const db = resolveAuthDb(c.env as unknown as Record<string, unknown>);
  await db.ensureAuthSchema();
  return db;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0)
    ? value
    : undefined;
}

function asPushPayload(value: unknown): PushPayload | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const notification = raw.notification && typeof raw.notification === 'object'
    ? raw.notification as Record<string, unknown>
    : undefined;

  return {
    ...(raw as PushPayload),
    title: asNonEmptyString(raw.title) ?? asNonEmptyString(notification?.title),
    body: asNonEmptyString(raw.body) ?? asNonEmptyString(notification?.body),
    image: asNonEmptyString(raw.image) ?? asNonEmptyString(notification?.image),
  };
}

function extractPushTraceValue(
  payload: PushPayload,
  key: 'runId' | 'probeId',
): string | undefined {
  const value = payload.data?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function waitUntilSafe(
  c: { env?: unknown; executionCtx?: WorkerBackground },
  promise: Promise<unknown>,
): void {
  const background = getRequestBackground(c);
  if (background) {
    try {
      background.waitUntil(promise);
      return;
    } catch {
      // Observe already-started work if the runtime cannot extend the request lifetime.
    }
  }
  void promise.catch((err) => {
    console.error('[Push] background task failed:', err);
  });
}

function metadataExceedsByteLimit(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false;
  return utf8Encoder.encode(JSON.stringify(metadata)).length > MAX_METADATA_BYTES;
}

function invalidPushJsonMessage(context: string): string {
  return `Invalid JSON body for ${context}. Send application/json with the expected fields.`;
}

function pushAuthRequiredMessage(context: string): string {
  return `Authentication required. Sign in before trying to ${context}.`;
}

function pushServiceKeyRequiredMessage(context: string): string {
  return `X-FlareBase-Service-Key is required to ${context}.`;
}

function pushInvalidServiceKeyMessage(context: string): string {
  return `Invalid X-FlareBase-Service-Key for ${context}.`;
}

function validatePushServiceKey(
  c: {
    req: { header: (name: string) => string | undefined; raw: Request };
    env: Env;
    json: (data: { code: number; message: string }, status: 401 | 403) => Response;
  },
  scope: string,
  requiredContext: string,
  invalidContext: string,
): Response | null {
  const providedKey = c.req.header('X-FlareBase-Service-Key');
  const { result: skResult } = validateKey(
    providedKey,
    scope,
    parseConfig(c.env),
    c.env,
    undefined,
    buildConstraintCtx(c.env, c.req),
  );
  if (providedKey !== undefined && skResult !== 'valid') {
    return c.json({ code: 401, message: pushInvalidServiceKeyMessage(invalidContext) }, 401);
  }
  if (skResult === 'missing') {
    return c.json({ code: 403, message: pushServiceKeyRequiredMessage(requiredContext) }, 403);
  }
  if (skResult === 'invalid') {
    return c.json({ code: 401, message: pushInvalidServiceKeyMessage(invalidContext) }, 401);
  }
  return null;
}

function pushNotConfiguredMessage(action: string): string {
  return `Push notifications are not configured. Add push.fcm config with FCM credentials before trying to ${action}.`;
}

function pushRequiredFieldMessage(field: string, context: string): string {
  return `Missing required field '${field}' for ${context}.`;
}

function pushMetadataTooLargeMessage(context: string): string {
  return `metadata exceeds the ${MAX_METADATA_BYTES}-byte limit for ${context}.`;
}

function pushRuleRejectedMessage(context: string): string {
  return `Push send denied by push access rules for ${context}.`;
}

async function runBeforeSendHook(
  c: { env: Env; executionCtx: WorkerBackground; req: { raw: Request } },
  auth: AuthContext | null,
  input: PushSendInput,
): Promise<PushSendInput> {
  const hook = getPushHandlers(parseConfig(c.env)?.push)?.hooks?.beforeSend;
  if (!hook) return input;

  const hookCtx: PushHookCtx = {
    request: c.req.raw,
    waitUntil: (promise: Promise<unknown>) => waitUntilSafe(c, promise),
  };

  try {
    const result = await Promise.resolve(hook(auth, input, hookCtx));
    return result ?? input;
  } catch (err) {
    if (err instanceof FlareBaseError) throw err;
    throw new FlareBaseError(
      403,
      err instanceof Error && err.message ? err.message : 'Push notification rejected by beforeSend hook.',
      undefined,
      'hook-rejected',
    );
  }
}

function runAfterSendHook(
  c: { env: Env; executionCtx: WorkerBackground; req: { raw: Request } },
  auth: AuthContext | null,
  input: PushSendInput,
  output: PushSendOutput,
): void {
  const hook = getPushHandlers(parseConfig(c.env)?.push)?.hooks?.afterSend;
  if (!hook) return;

  const hookCtx: PushHookCtx = {
    request: c.req.raw,
    waitUntil: (promise: Promise<unknown>) => waitUntilSafe(c, promise),
  };

  waitUntilSafe(c, Promise.resolve(hook(auth, input, output, hookCtx)).catch((err) => {
    console.error('[Push] afterSend hook failed:', err);
  }));
}

// ─── POST /register — Client device token registration ───

const pushRegister = createRoute({
  operationId: 'pushRegister',
  method: 'post',
  path: '/register',
  tags: ['client'],
  summary: 'Register push token',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      deviceId: z.string(),
      token: z.string(),
      platform: z.string(),
      deviceInfo: z.object({
        name: z.string().optional(),
        osVersion: z.string().optional(),
        appVersion: z.string().optional(),
        locale: z.string().optional(),
      }).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Token registered', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushRegister, async (c) => {
  const auth = c.get('auth' as never) as { id: string } | null | undefined;
  if (!auth?.id) {
    return c.json({ code: 401, message: pushAuthRequiredMessage('register a push token') }, 401);
  }

  let body: {
    deviceId?: string;
    token?: string;
    platform?: string;
    deviceInfo?: { name?: string; osVersion?: string; appVersion?: string; locale?: string };
    metadata?: Record<string, unknown>;
  };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('push token registration') }, 400);
  }

  const { deviceId, token, platform } = body;
  if (!deviceId || typeof deviceId !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('deviceId', 'push token registration') }, 400);
  }
  if (!token || typeof token !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('token', 'push token registration') }, 400);
  }
  if (!platform || typeof platform !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('platform', 'push token registration') }, 400);
  }

  // Validate metadata size (≤1KB)
  if (metadataExceedsByteLimit(body.metadata)) {
    return c.json({ code: 400, message: pushMetadataTooLargeMessage('push token registration') }, 400);
  }

  // All tokens are FCM Registration Tokens — store directly
  await (await getPushDb(c)).registerToken(auth.id, deviceId, token, platform, body.deviceInfo, body.metadata);

  // Auto-subscribe token to 'all' topic for broadcast() support (FCM 일원화)
  const config = parseConfig(c.env);
  const provider = getPushSender(config.push, c.env);
  if (provider) {
    // Best-effort — don't fail registration if topic subscription fails
    await provider.subscribeTokenToTopic(token, 'all').catch(() => {});
  }

  return c.json({ ok: true }, 200);
});

// ─── POST /unregister — Client device token removal ───

const pushUnregister = createRoute({
  operationId: 'pushUnregister',
  method: 'post',
  path: '/unregister',
  tags: ['client'],
  summary: 'Unregister push token',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      deviceId: z.string(),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Token unregistered', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushUnregister, async (c) => {
  const auth = c.get('auth' as never) as { id: string } | null | undefined;
  if (!auth?.id) {
    return c.json({ code: 401, message: pushAuthRequiredMessage('unregister a push token') }, 401);
  }

  let body: { deviceId?: string };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('push token unregistration') }, 400);
  }

  if (!body.deviceId || typeof body.deviceId !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('deviceId', 'push token unregistration') }, 400);
  }

  // Get the FCM token from user's device array BEFORE removing
  const db = await getPushDb(c);
  const devices = await db.getDevicesForUser(auth.id);
  const device = devices.find(d => d.deviceId === body.deviceId);
  if (device?.token) {
    const config = parseConfig(c.env);
    const provider = getPushSender(config.push, c.env);
    if (provider) {
      // Best-effort — don't fail unregister if topic unsubscription fails
      await provider.unsubscribeTokenFromTopic(device.token, 'all').catch(() => {});
    }
  }

  await db.unregisterToken(auth.id, body.deviceId);
  return c.json({ ok: true });
});

// ─── POST /send — Send push to a single user ───

const pushSend = createRoute({
  operationId: 'pushSend',
  method: 'post',
  path: '/send',
  tags: ['admin'],
  summary: 'Send push notification to user',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      userId: z.string(),
      payload: z.record(z.string(), z.unknown()),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Push result', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    503: { description: 'Push not configured', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushSend, async (c) => {
  const auth = (c.get('auth' as never) as AuthContext | null | undefined) ?? null;

  const skError = validatePushServiceKey(
    c,
    'push:notification:*:send',
    'send a push notification',
    'push notification send',
  );
  if (skError) return skError;
  const config = parseConfig(c.env);

  const provider = getPushSender(config.push, c.env);
  if (!provider) {
    return c.json({ code: 503, message: pushNotConfiguredMessage('send a push notification') }, 503);
  }

  let body: { userId?: string; payload?: PushPayload };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('push send') }, 400);
  }

  let { userId, payload } = body;
  if (!userId || typeof userId !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('userId', 'push send') }, 400);
  }
  if (!payload || typeof payload !== 'object') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('payload', 'push send') }, 400);
  }

  ({ userId, payload } = await runBeforeSendHook(c, auth, {
    kind: 'user',
    userId,
    payload: payload as Record<string, unknown>,
  }));
  userId = asNonEmptyString(userId);
  payload = asPushPayload(payload);
  if (!userId || !payload) {
    return c.json({ code: 400, message: 'push.hooks.beforeSend must return a valid userId and payload when overriding send-by-user delivery.' }, 400);
  }

  const payloadStr = JSON.stringify(payload);
  if (payloadStr.length > 4096) {
    return c.json({ code: 400, message: 'Push payload exceeds the 4KB FCM limit for send-by-user delivery.' }, 400);
  }

  // Evaluate push send rule (if defined)
  const sendRule = getPushAccess(config.push)?.send;
  if (sendRule) {
    try {
      if (!sendRule(auth, { userId })) {
        return c.json({ code: 403, message: pushRuleRejectedMessage(`user '${userId}'`) }, 403);
      }
    } catch {
      return c.json({ code: 403, message: pushRuleRejectedMessage(`user '${userId}'`) }, 403);
    }
  }

  const result = await sendToUser(await getPushDb(c), provider, userId, payload, requireInternalKv(c.env));
  runAfterSendHook(c, auth, { kind: 'user', userId, payload: payload as Record<string, unknown> }, { ...result, raw: result });
  return c.json(result);
});

// ─── POST /send-many — Send push to multiple users (token-based chunking) ───

const pushSendMany = createRoute({
  operationId: 'pushSendMany',
  method: 'post',
  path: '/send-many',
  tags: ['admin'],
  summary: 'Send push to multiple users',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      userIds: z.array(z.string()),
      payload: z.record(z.string(), z.unknown()),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Push results', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    503: { description: 'Push not configured', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushSendMany, async (c) => {
  const auth = (c.get('auth' as never) as AuthContext | null | undefined) ?? null;

  const skError = validatePushServiceKey(
    c,
    'push:notification:*:send',
    'send push notifications to multiple users',
    'multi-user push send',
  );
  if (skError) return skError;
  const config = parseConfig(c.env);

  const provider = getPushSender(config.push, c.env);
  if (!provider) {
    return c.json({ code: 503, message: pushNotConfiguredMessage('send push notifications to multiple users') }, 503);
  }

  let body: { userIds?: string[]; payload?: PushPayload };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('multi-user push send') }, 400);
  }

  let { userIds, payload } = body;
  if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
    return c.json({ code: 400, message: "Missing required field 'userIds' for multi-user push send, or the array was empty." }, 400);
  }
  if (userIds.length > 10000) {
    return c.json({ code: 400, message: 'userIds for multi-user push send must not exceed 10,000 entries.' }, 400);
  }
  if (!payload || typeof payload !== 'object') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('payload', 'multi-user push send') }, 400);
  }

  ({ userIds, payload } = await runBeforeSendHook(c, auth, {
    kind: 'users',
    userIds,
    payload: payload as Record<string, unknown>,
  }));
  userIds = asStringArray(userIds);
  payload = asPushPayload(payload);
  if (!userIds || userIds.length === 0 || !payload) {
    return c.json({ code: 400, message: 'push.hooks.beforeSend must return a non-empty userIds array and payload when overriding multi-user delivery.' }, 400);
  }

  const payloadStr = JSON.stringify(payload);
  if (payloadStr.length > 4096) {
    return c.json({ code: 400, message: 'Push payload exceeds the 4KB FCM limit for multi-user delivery.' }, 400);
  }

  // Evaluate push send rule per userId (if defined)
  const sendRule = getPushAccess(config.push)?.send;
  let allowedUserIds = userIds;
  if (sendRule) {
    allowedUserIds = userIds.filter((uid) => {
      try {
        return sendRule(auth, { userId: uid });
      } catch {
        return false; // fail-closed
      }
    });
    if (allowedUserIds.length === 0) {
      return c.json({ code: 403, message: pushRuleRejectedMessage('the requested user set') }, 403);
    }
  }

  // Step 1: Collect all tokens from all userIds
  const pushDb = await getPushDb(c);
  const allTokens: Array<{ userId: string; deviceId: string; token: string; platform: string }> = [];
  if (typeof pushDb.getDevicesForUsers === 'function') {
    const USER_CHUNK_SIZE = 100;
    for (let i = 0; i < allowedUserIds.length; i += USER_CHUNK_SIZE) {
      const chunk = allowedUserIds.slice(i, i + USER_CHUNK_SIZE);
      const devices = await pushDb.getDevicesForUsers(chunk);
      for (const d of devices) {
        allTokens.push({ userId: d.userId, deviceId: d.deviceId, token: d.token, platform: d.platform });
      }
    }
  } else {
    for (const uid of allowedUserIds) {
      const devices = await pushDb.getDevicesForUser(uid);
      for (const d of devices) {
        allTokens.push({ userId: uid, deviceId: d.deviceId, token: d.token, platform: d.platform });
      }
    }
  }

  if (allTokens.length === 0) {
    return c.json({ sent: 0, failed: 0, removed: 0 });
  }

  // Step 2: Chunk by TOKEN_CHUNK_SIZE (500) tokens and send sequentially
  let sent = 0;
  let failed = 0;
  let removed = 0;
  const logPromises: Array<Promise<unknown>> = [];
  const kv = requireInternalKv(c.env);

  for (let i = 0; i < allTokens.length; i += TOKEN_CHUNK_SIZE) {
    const chunk = allTokens.slice(i, i + TOKEN_CHUNK_SIZE);
    const results = await mapSettledWithConcurrency(
      chunk,
      FCM_SEND_CONCURRENCY,
      async (entry) => {
        const result = await provider.send({ token: entry.token, platform: entry.platform, payload });
        return { ...entry, result };
      },
    );

    for (const settled of results) {
      if (settled.status === 'rejected') {
        failed++;
        continue;
      }

      const { userId, deviceId, token, platform, result } = settled.value;
      const wasRemoved = !result.success && result.remove && await pushDb.removeInvalidToken(userId, deviceId, token);

      if (result.success) {
        sent++;
      } else if (wasRemoved) {
        removed++;
      } else {
        failed++;
      }

      const logEntry: PushLogEntry = {
        sentAt: new Date().toISOString(),
        userId,
        platform,
        status: result.success ? 'sent' : (wasRemoved ? 'removed' : 'failed'),
        collapseId: payload.collapseId,
        error: result.error,
        runId: extractPushTraceValue(payload, 'runId'),
        probeId: extractPushTraceValue(payload, 'probeId'),
        title: payload.title,
        body: payload.body,
        target: deviceId,
      };
      logPromises.push(storePushLog(kv, userId, logEntry));
    }
  }

  if (logPromises.length > 0) {
    waitUntilSafe(c, Promise.allSettled(logPromises));
  }

  runAfterSendHook(
    c,
    auth,
    { kind: 'users', userIds: allowedUserIds, payload: payload as Record<string, unknown> },
    { sent, failed, removed, raw: { sent, failed, removed } },
  );
  return c.json({ sent, failed, removed });
});

// ─── POST /send-to-token — Send push directly using FCM token (Service Key) ───

const pushSendToToken = createRoute({
  operationId: 'pushSendToToken',
  method: 'post',
  path: '/send-to-token',
  tags: ['admin'],
  summary: 'Send push to specific token',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      token: z.string(),
      platform: z.string().optional(),
      payload: z.record(z.string(), z.unknown()),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Push result', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    503: { description: 'Push not configured', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushSendToToken, async (c) => {
  const auth = (c.get('auth' as never) as AuthContext | null | undefined) ?? null;

  const skError = validatePushServiceKey(
    c,
    'push:notification:*:send',
    'send a push notification to a token',
    'direct token push send',
  );
  if (skError) return skError;
  const config = parseConfig(c.env);

  const provider = getPushSender(config.push, c.env);
  if (!provider) {
    return c.json({ code: 503, message: pushNotConfiguredMessage('send a push notification to a token') }, 503);
  }

  let body: { token?: string; platform?: string; payload?: PushPayload };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('direct token push send') }, 400);
  }

  if (!body.token || typeof body.token !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('token', 'direct token push send') }, 400);
  }
  if (!body.payload || typeof body.payload !== 'object') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('payload', 'direct token push send') }, 400);
  }

  const hookInput = await runBeforeSendHook(c, auth, {
    kind: 'token',
    token: body.token,
    platform: body.platform || 'web',
    payload: body.payload as Record<string, unknown>,
  });
  const token = asNonEmptyString(hookInput.token);
  const platform = asNonEmptyString(hookInput.platform) ?? 'web';
  const payload = asPushPayload(hookInput.payload);
  if (!token || !payload) {
    return c.json({ code: 400, message: 'push.hooks.beforeSend must return a token and payload when overriding direct token delivery.' }, 400);
  }

  const payloadStr = JSON.stringify(payload);
  if (payloadStr.length > 4096) {
    return c.json({ code: 400, message: 'Push payload exceeds the 4KB FCM limit for direct token delivery.' }, 400);
  }

  const result = await provider.send({
    token,
    platform,
    payload,
  });

  const directLogEntry: PushLogEntry = {
    sentAt: new Date().toISOString(),
    userId: '__direct-token__',
    platform,
    status: result.success ? 'sent' : (result.remove ? 'removed' : 'failed'),
    collapseId: payload.collapseId,
    error: result.error,
    runId: extractPushTraceValue(payload, 'runId'),
    probeId: extractPushTraceValue(payload, 'probeId'),
    title: payload.title,
    body: payload.body,
    target: await redactPushToken(token),
  };
  await storePushLog(requireInternalKv(c.env), '__direct-token__', directLogEntry);

  runAfterSendHook(
    c,
    auth,
    {
      kind: 'token',
      token,
      platform,
      payload: payload as Record<string, unknown>,
    },
    {
      sent: result.success ? 1 : 0,
      failed: result.success ? 0 : 1,
      ...(result.error ? { error: result.error } : {}),
      raw: result,
    },
  );

  return c.json({
    sent: result.success ? 1 : 0,
    failed: result.success ? 0 : 1,
    ...(result.error ? { error: result.error } : {}),
  });
});

// ─── POST /send-to-topic — Send push to FCM topic (Service Key) ───

const pushSendToTopic = createRoute({
  operationId: 'pushSendToTopic',
  method: 'post',
  path: '/send-to-topic',
  tags: ['admin'],
  summary: 'Send push to topic',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      topic: z.string(),
      payload: z.record(z.string(), z.unknown()),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Push result', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    503: { description: 'Push not configured', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushSendToTopic, async (c) => {
  const auth = (c.get('auth' as never) as AuthContext | null | undefined) ?? null;

  const skError = validatePushServiceKey(
    c,
    'push:notification:*:send',
    'send a push notification to a topic',
    'topic push send',
  );
  if (skError) return skError;
  const config = parseConfig(c.env);

  const provider = getPushSender(config.push, c.env);
  if (!provider) {
    return c.json({ code: 503, message: pushNotConfiguredMessage('send a push notification to a topic') }, 503);
  }

  let body: { topic?: string; payload?: PushPayload };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('topic push send') }, 400);
  }

  if (!body.topic || typeof body.topic !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('topic', 'topic push send') }, 400);
  }
  if (!body.payload || typeof body.payload !== 'object') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('payload', 'topic push send') }, 400);
  }

  const hookInput = await runBeforeSendHook(c, auth, {
    kind: 'topic',
    topic: body.topic,
    payload: body.payload as Record<string, unknown>,
  });
  const topic = asNonEmptyString(hookInput.topic);
  const payload = asPushPayload(hookInput.payload);
  if (!topic || !payload) {
    return c.json({ code: 400, message: 'push.hooks.beforeSend must return a topic and payload when overriding topic delivery.' }, 400);
  }
  const topicInput: PushSendInput = { kind: 'topic', topic, payload: payload as Record<string, unknown> };
  const result = await provider.sendToTopic(topic, payload);
  const topicLogEntry: PushLogEntry = {
    sentAt: new Date().toISOString(),
    userId: `topic:${topic}`,
    platform: 'topic',
    status: result.success ? 'sent' : 'failed',
    collapseId: payload.collapseId,
    error: result.error,
    runId: extractPushTraceValue(payload, 'runId'),
    probeId: extractPushTraceValue(payload, 'probeId'),
    title: payload.title,
    body: payload.body,
    topic,
  };
  await storePushLog(requireInternalKv(c.env), `topic:${topic}`, topicLogEntry);
  runAfterSendHook(c, auth, topicInput, { raw: result });
  return c.json(result);
});

// ─── POST /broadcast — Broadcast to all devices via /topics/all (Service Key) ───

const pushBroadcast = createRoute({
  operationId: 'pushBroadcast',
  method: 'post',
  path: '/broadcast',
  tags: ['admin'],
  summary: 'Broadcast push to all devices',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      payload: z.record(z.string(), z.unknown()),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Broadcast result', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    503: { description: 'Push not configured', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushBroadcast, async (c) => {
  const auth = (c.get('auth' as never) as AuthContext | null | undefined) ?? null;

  const skError = validatePushServiceKey(
    c,
    'push:notification:*:send',
    'broadcast a push notification',
    'push broadcast',
  );
  if (skError) return skError;
  const config = parseConfig(c.env);

  const provider = getPushSender(config.push, c.env);
  if (!provider) {
    return c.json({ code: 503, message: pushNotConfiguredMessage('broadcast a push notification') }, 503);
  }

  let body: { payload?: PushPayload };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('push broadcast') }, 400);
  }

  if (!body.payload || typeof body.payload !== 'object') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('payload', 'push broadcast') }, 400);
  }

  const hookInput = await runBeforeSendHook(c, auth, {
    kind: 'broadcast',
    payload: body.payload as Record<string, unknown>,
  });
  const payload = asPushPayload(hookInput.payload);
  if (!payload) {
    return c.json({ code: 400, message: 'push.hooks.beforeSend must return a payload object when overriding broadcast delivery.' }, 400);
  }
  const broadcastInput: PushSendInput = { kind: 'broadcast', payload: payload as Record<string, unknown> };
  const result = await provider.broadcast(payload);
  const broadcastLogEntry: PushLogEntry = {
    sentAt: new Date().toISOString(),
    userId: 'broadcast:all',
    platform: 'broadcast',
    status: result.success ? 'sent' : 'failed',
    collapseId: payload.collapseId,
    error: result.error,
    runId: extractPushTraceValue(payload, 'runId'),
    probeId: extractPushTraceValue(payload, 'probeId'),
    title: payload.title,
    body: payload.body,
    topic: 'all',
  };
  await storePushLog(requireInternalKv(c.env), 'broadcast:all', broadcastLogEntry);
  runAfterSendHook(c, auth, broadcastInput, { raw: result });
  return c.json(result);
});

// ─── POST /topic/subscribe — Subscribe user's tokens to FCM topic (JWT, web용) ───

const pushTopicSubscribe = createRoute({
  operationId: 'pushTopicSubscribe',
  method: 'post',
  path: '/topic/subscribe',
  tags: ['client'],
  summary: 'Subscribe token to topic',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      topic: z.string(),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Subscribed', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    503: { description: 'Push not configured', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushTopicSubscribe, async (c) => {
  const auth = c.get('auth' as never) as AuthContext | null | undefined;
  if (!auth?.id) {
    return c.json({ code: 401, message: pushAuthRequiredMessage('subscribe push tokens to a topic') }, 401);
  }

  const config = parseConfig(c.env);
  const provider = getPushSender(config.push, c.env);
  if (!provider) {
    return c.json({ code: 503, message: pushNotConfiguredMessage('subscribe push tokens to a topic') }, 503);
  }

  let body: { topic?: string };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('push topic subscription') }, 400);
  }

  if (!body.topic || typeof body.topic !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('topic', 'push topic subscription') }, 400);
  }
  if (!/^[a-zA-Z0-9-_.~%]{1,900}$/.test(body.topic)) {
    return c.json({ code: 400, message: "Invalid 'topic' for push topic subscription." }, 400);
  }

  const subscribeRule = getPushAccess(config.push)?.subscribeTopic;
  if (!subscribeRule && config.release === true) {
    return c.json({ code: 403, message: 'Push topic subscription requires push.access.subscribeTopic in release mode.' }, 403);
  }
  if (subscribeRule) {
    let allowed: boolean;
    try {
      allowed = Boolean(await Promise.resolve(subscribeRule(auth, { topic: body.topic })));
    } catch {
      allowed = false;
    }
    if (!allowed) {
      return c.json({ code: 403, message: `Push topic subscription denied by push access rules for topic '${body.topic}'.` }, 403);
    }
  }

  // Get user's devices and subscribe all tokens to the topic
  const devices = await (await getPushDb(c)).getDevicesForUser(auth.id);
  if (devices.length === 0) {
    // Topic subscription is a user-level operation — succeeds even with no devices registered.
    // Devices will be subscribed to the topic when they register later.
    return c.json({ ok: true, subscribedDevices: 0 }, 200);
  }

  const results = await Promise.allSettled(
    devices.map(d => provider.subscribeTokenToTopic(d.token, body.topic!)),
  );

  const succeeded = results.filter(r => r.status === 'fulfilled' && r.value.success).length;
  const failedCount = results.length - succeeded;

  return c.json({ ok: true, subscribed: succeeded, failed: failedCount });
});

// ─── POST /topic/unsubscribe — Unsubscribe user's tokens from FCM topic (JWT, web용) ───

const pushTopicUnsubscribe = createRoute({
  operationId: 'pushTopicUnsubscribe',
  method: 'post',
  path: '/topic/unsubscribe',
  tags: ['client'],
  summary: 'Unsubscribe token from topic',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      topic: z.string(),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Unsubscribed', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    503: { description: 'Push not configured', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushTopicUnsubscribe, async (c) => {
  const auth = c.get('auth' as never) as AuthContext | null | undefined;
  if (!auth?.id) {
    return c.json({ code: 401, message: pushAuthRequiredMessage('unsubscribe push tokens from a topic') }, 401);
  }

  const config = parseConfig(c.env);
  const provider = getPushSender(config.push, c.env);
  if (!provider) {
    return c.json({ code: 503, message: pushNotConfiguredMessage('unsubscribe push tokens from a topic') }, 503);
  }

  let body: { topic?: string };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('push topic unsubscription') }, 400);
  }

  if (!body.topic || typeof body.topic !== 'string') {
    return c.json({ code: 400, message: pushRequiredFieldMessage('topic', 'push topic unsubscription') }, 400);
  }
  if (!/^[a-zA-Z0-9-_.~%]{1,900}$/.test(body.topic)) {
    return c.json({ code: 400, message: "Invalid 'topic' for push topic unsubscription." }, 400);
  }

  const unsubscribeRule = getPushAccess(config.push)?.unsubscribeTopic;
  if (unsubscribeRule) {
    let allowed: boolean;
    try {
      allowed = Boolean(await Promise.resolve(unsubscribeRule(auth, { topic: body.topic })));
    } catch {
      allowed = false;
    }
    if (!allowed) {
      return c.json({ code: 403, message: `Push topic unsubscription denied by push access rules for topic '${body.topic}'.` }, 403);
    }
  }

  const devices = await (await getPushDb(c)).getDevicesForUser(auth.id);
  if (devices.length === 0) {
    // Topic unsubscription is a user-level operation — succeeds even with no devices registered.
    return c.json({ ok: true, subscribedDevices: 0 }, 200);
  }

  const results = await Promise.allSettled(
    devices.map(d => provider.unsubscribeTokenFromTopic(d.token, body.topic!)),
  );

  const succeeded = results.filter(r => r.status === 'fulfilled' && r.value.success).length;
  const failedCount = results.length - succeeded;

  return c.json({ ok: true, unsubscribed: succeeded, failed: failedCount });
});

// ─── GET /logs — Query push send logs ───

const pushLogsRoute = createRoute({
  operationId: 'getPushLogs',
  method: 'get',
  path: '/logs',
  tags: ['admin'],
  summary: 'Get push notification logs',
  request: {
    query: z.object({
      userId: z.string().openapi({ description: 'User ID to query logs for' }),
      limit: z.string().optional().openapi({ description: 'Max items to return (default 50, max 100)' }),
    }),
  },
  responses: {
    200: { description: 'Push logs', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushLogsRoute, async (c) => {
  const skError = validatePushServiceKey(
    c,
    'push:log:*:read',
    'read push notification logs',
    'push log reads',
  );
  if (skError) return skError;

  const userId = c.req.query('userId');
  if (!userId) {
    return c.json({ code: 400, message: "Missing required query parameter 'userId' for push log reads." }, 400);
  }

  const limitStr = c.req.query('limit');
  const limit = limitStr ? Math.min(parseInt(limitStr, 10) || 50, 100) : 50;

  const logs = await getPushLogs(requireInternalKv(c.env), userId, limit);
  return c.json({ items: logs });
});

// ─── GET /tokens — Query device tokens for a user ───

const pushTokensRoute = createRoute({
  operationId: 'getPushTokens',
  method: 'get',
  path: '/tokens',
  tags: ['admin'],
  summary: 'Get registered push tokens',
  request: {
    query: z.object({
      userId: z.string().openapi({ description: 'User ID to query tokens for' }),
    }),
  },
  responses: {
    200: { description: 'Push tokens', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(pushTokensRoute, async (c) => {
  const skError = validatePushServiceKey(
    c,
    'push:token:*:read',
    'read registered push tokens',
    'push token reads',
  );
  if (skError) return skError;

  const userId = c.req.query('userId');
  if (!userId) {
    return c.json({ code: 400, message: "Missing required query parameter 'userId' for push token reads." }, 400);
  }

  const devices = await (await getPushDb(c)).getDevicesForUser(userId);
  return c.json({ items: devices });
});

// ─── PUT /tokens — Upsert a device token (Admin) ───

const putPushTokens = createRoute({
  operationId: 'putPushTokens',
  method: 'put',
  path: '/tokens',
  tags: ['admin'],
  summary: 'Upsert a device token',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      userId: z.string(),
      deviceId: z.string(),
      token: z.string(),
      platform: z.string(),
      deviceInfo: z.object({
        name: z.string().optional(),
        osVersion: z.string().optional(),
        appVersion: z.string().optional(),
        locale: z.string().optional(),
      }).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Token upserted', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(putPushTokens, async (c) => {
  const skError = validatePushServiceKey(
    c,
    'push:token:*:write',
    'upsert a push token',
    'push token upsert',
  );
  if (skError) return skError;

  let body: {
    userId?: string;
    deviceId?: string;
    token?: string;
    platform?: string;
    deviceInfo?: { name?: string; osVersion?: string; appVersion?: string; locale?: string };
    metadata?: Record<string, unknown>;
  };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('push token upsert') }, 400);
  }
  if (!body.userId || !body.deviceId || !body.token || !body.platform) {
    return c.json({ code: 400, message: "Missing required fields for push token upsert. Expected 'userId', 'deviceId', 'token', and 'platform'." }, 400);
  }

  if (metadataExceedsByteLimit(body.metadata)) {
    return c.json({ code: 400, message: pushMetadataTooLargeMessage('push token upsert') }, 400);
  }

  await (await getPushDb(c)).registerToken(
    body.userId,
    body.deviceId,
    body.token,
    body.platform,
    body.deviceInfo,
    body.metadata,
  );

  const provider = getPushSender(parseConfig(c.env).push, c.env);
  if (provider) {
    await provider.subscribeTokenToTopic(body.token, 'all').catch(() => {});
  }

  return c.json({ ok: true });
});

// ─── PATCH /tokens — Update metadata for a device token (Admin) ───

const patchPushTokens = createRoute({
  operationId: 'patchPushTokens',
  method: 'patch',
  path: '/tokens',
  tags: ['admin'],
  summary: 'Update device metadata',
  request: {
    body: { content: { 'application/json': { schema: z.object({
      userId: z.string(),
      deviceId: z.string(),
      metadata: z.record(z.string(), z.unknown()),
    }) } }, required: true },
  },
  responses: {
    200: { description: 'Metadata updated', content: { 'application/json': { schema: jsonResponseSchema } } },
    400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Device not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

pushRoute.openapi(patchPushTokens, async (c) => {
  const skError = validatePushServiceKey(
    c,
    'push:token:*:write',
    'update push token metadata',
    'push token metadata updates',
  );
  if (skError) return skError;

  let body: { userId?: string; deviceId?: string; metadata?: Record<string, unknown> };
  try {
    body = await c.req.json<typeof body>();
  } catch {
    return c.json({ code: 400, message: invalidPushJsonMessage('push token metadata update') }, 400);
  }
  if (!body.userId || !body.deviceId) {
    return c.json({ code: 400, message: "Missing required fields for push token metadata update. Expected 'userId' and 'deviceId'." }, 400);
  }
  if (!body.metadata) {
    return c.json({ code: 400, message: pushRequiredFieldMessage('metadata', 'push token metadata update') }, 400);
  }

  if (metadataExceedsByteLimit(body.metadata)) {
    return c.json({ code: 400, message: pushMetadataTooLargeMessage('push token metadata update') }, 400);
  }

  if (!await (await getPushDb(c)).updateDeviceMetadata(body.userId, body.deviceId, body.metadata)) {
    return c.json({ code: 404, message: `Push device '${body.deviceId}' for user '${body.userId}' was not found.` }, 404);
  }

  return c.json({ ok: true });
});

// ─── Internal: Send to a single user's devices ───

async function sendToUser(
  db: AuthDb,
  provider: PushSender,
  userId: string,
  payload: PushPayload,
  kv: WorkerKv,
): Promise<{ sent: number; failed: number; removed: number }> {
  const devices = await db.getDevicesForUser(userId);

  if (devices.length === 0) {
    return { sent: 0, failed: 0, removed: 0 };
  }

  let sent = 0;
  let failed = 0;
  let removed = 0;

  // Send to all devices in parallel via FCM
  const sendResults = await mapSettledWithConcurrency(
    devices,
    FCM_SEND_CONCURRENCY,
    async (device) => {
      const result = await provider.send({
        token: device.token,
        platform: device.platform,
        payload,
      });
      return { device, result };
    },
  );

  // Process results
  for (const settled of sendResults) {
    if (settled.status === 'rejected') {
      failed++;
      continue;
    }

    const { device: { deviceId, token, platform }, result } = settled.value;
    const wasRemoved = !result.success && result.remove && await db.removeInvalidToken(userId, deviceId, token);

    if (result.success) {
      sent++;
    } else if (wasRemoved) {
      removed++;
    } else {
      failed++;
    }

    const logEntry: PushLogEntry = {
      sentAt: new Date().toISOString(),
      userId,
      platform,
      status: result.success ? 'sent' : (wasRemoved ? 'removed' : 'failed'),
      collapseId: payload.collapseId,
      error: result.error,
      runId: extractPushTraceValue(payload, 'runId'),
      probeId: extractPushTraceValue(payload, 'probeId'),
      title: payload.title,
      body: payload.body,
      target: deviceId,
    };
    await storePushLog(kv, userId, logEntry);
  }

  return { sent, failed, removed };
}
