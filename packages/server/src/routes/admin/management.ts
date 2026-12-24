import {
  getInternalKv,
  requireInternalKv,
  getPushSender,
  getRequestBackground,
  requireRequestBackground,
} from '../../lib/worker-bindings.js';
import {
  FCM_SEND_CONCURRENCY,
  KV_READ_CONCURRENCY,
  mapSettledWithConcurrency,
  mapWithConcurrency,
} from '../../lib/concurrency.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { normalizeOptionalRole } from '../../lib/auth-helpers.js';
import { hashPassword } from '../../lib/password.js';
import { generateId } from '../../lib/uuid.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { mayReturnAuthDebugSecret } from '../../lib/auth-debug.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import * as authView from '../../lib/auth-view.js';
import { getPushLogs } from '../../lib/push-token.js';
import { createManagedAdminUser, deleteManagedAdminUser } from '../../lib/admin-user-management.js';
import { dispatchAdminPasswordResetEmail } from '../auth/shared.js';
import { getAuthDb } from './shared.js';

export function registerAdminUserManagementRoutes(api: RelaxedInstance<HonoEnv>): void {
  // ─── User Create / Delete / MFA (Admin JWT proxied from admin-auth) ───

  // POST /admin/api/data/users — create a new user
  const adminCreateUser = createRoute({
    operationId: 'adminCreateUser',
    method: 'post',
    path: '/users',
    tags: ['admin'],
    summary: 'Create a new user',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              email: z.string(),
              password: z.string(),
              displayName: z.string().optional(),
              role: z.string().optional(),
            }).passthrough(),
          },
        },
        required: true,
      },
    },
    responses: {
      201: { description: 'User created', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      409: { description: 'Conflict', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminCreateUser, async (c) => {
    const body = await c.req.json<{ email: string; password: string; displayName?: string; role?: string }>();
    if (!body.email || !body.password) throw new FlareBaseError(400, 'Email and password are required.', undefined, 'validation-failed');
    body.email = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    if (body.password.length < 8) throw new FlareBaseError(400, 'Password must be at least 8 characters.', undefined, 'password-too-short');
    if (body.password.length > 256) throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
    body.role = normalizeOptionalRole(body.role, 'validation-failed');
    if (body.displayName && body.displayName.length > 200) throw new FlareBaseError(400, 'Display name must not exceed 200 characters.', undefined, 'display-name-too-long');

    await getAuthDb(c).ensureAuthSchema();
    const user = await createManagedAdminUser(
      getAuthDb(c),
      {
        userId: generateId(),
        email: body.email,
        passwordHash: await hashPassword(body.password),
        displayName: body.displayName,
        role: body.role || 'user',
        verified: true,
      },
      {
        executionCtx: requireRequestBackground(c),
        kv: getInternalKv(c.env),
      },
    );

    return c.json({ user: authView.sanitizeUser(user, { includeAppMetadata: true }) }, 201);
  });

  // DELETE /admin/api/data/users/:id — delete a user completely
  const adminDeleteUser = createRoute({
    operationId: 'adminDeleteUser',
    method: 'delete',
    path: '/users/{id}',
    tags: ['admin'],
    summary: 'Delete a user completely',
    request: {
      params: z.object({ id: z.string() }),
    },
    responses: {
      200: { description: 'User deleted', content: { 'application/json': { schema: jsonResponseSchema } } },
      404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminDeleteUser, async (c) => {
    const userId = c.req.param('id')!;
    await getAuthDb(c).ensureAuthSchema();
    const deleted = await deleteManagedAdminUser(getAuthDb(c), userId, {
      executionCtx: requireRequestBackground(c),
      kv: getInternalKv(c.env),
    });
    if (!deleted) {
      return c.json({ code: 404, message: 'User not found.' }, 404);
    }

    return c.json({ ok: true });
  });

  // DELETE /admin/api/data/users/:id/mfa — disable MFA for a user
  const adminDeleteUserMfa = createRoute({
    operationId: 'adminDeleteUserMfa',
    method: 'delete',
    path: '/users/{id}/mfa',
    tags: ['admin'],
    summary: 'Disable MFA for a user',
    request: {
      params: z.object({ id: z.string() }),
    },
    responses: {
      200: { description: 'MFA disabled', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminDeleteUserMfa, async (c) => {
    const userId = c.req.param('id')!;
    await getAuthDb(c).disableMfa(userId);
    return c.json({ ok: true, message: 'MFA disabled.' });
  });

  // POST /admin/api/data/users/:id/send-password-reset — send password reset email for a user
  const adminSendPasswordReset = createRoute({
    operationId: 'adminSendPasswordReset',
    method: 'post',
    path: '/users/{id}/send-password-reset',
    tags: ['admin'],
    summary: 'Send password reset email for a user',
    request: {
      params: z.object({ id: z.string() }),
    },
    responses: {
      200: { description: 'Reset email sent', content: { 'application/json': { schema: jsonResponseSchema } } },
      404: { description: 'User not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminSendPasswordReset, async (c) => {
    const userId = c.req.param('id')!;
    const user = await getAuthDb(c).getUserById(userId);
    if (!user) throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    if (!user.email) throw new FlareBaseError(400, 'User has no email address.', undefined, 'validation-failed');

    // Create email token in D1
    const token = generateId();
    const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString(); // 1 hour
    await getAuthDb(c).replaceEmailToken({
      token,
      userId,
      type: 'password-reset',
      expiresAt,
    });

    const delivered = await dispatchAdminPasswordResetEmail(
      c.env,
      getRequestBackground(c) ?? { waitUntil: () => {} },
      user,
      token,
      c.req.header('x-flarebase-locale') || c.req.header('accept-language'),
    );

    const body = { ok: true, message: 'Password reset token created.' };
    const debug = parseConfig(c.env).release !== true && mayReturnAuthDebugSecret(c.env, c.req.raw, !delivered);
    return c.json(debug ? { ...body, token } : body);
  });
}

export function registerAdminPushAndAccountsRoutes(api: RelaxedInstance<HonoEnv>): void {
  // ─── Push Management (Admin JWT) ───

  // GET /admin/api/data/push/tokens — list push tokens for a user
  const adminGetPushTokens = createRoute({
    operationId: 'adminGetPushTokens',
    method: 'get',
    path: '/push/tokens',
    tags: ['admin'],
    summary: 'List push tokens for a user',
    responses: {
      200: { description: 'Push tokens', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  function maskPushToken(token: unknown): string {
    if (typeof token !== 'string' || token.length === 0) return '****';
    if (token.length <= 12) return '****';
    return `${token.slice(0, 6)}...${token.slice(-4)}`;
  }

  api.openapi(adminGetPushTokens, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const userId = c.req.query('userId');
    if (!userId) throw new FlareBaseError(400, 'userId query parameter is required.', undefined, 'validation-failed');
    const devices = await getAuthDb(c).getDevicesForUser(userId);
    return c.json({
      items: devices.map((device) => ({
        ...device,
        token: maskPushToken(device.token),
      })),
    });
  });

  // GET /admin/api/data/push/logs — get push notification logs
  const adminGetPushLogs = createRoute({
    operationId: 'adminGetPushLogs',
    method: 'get',
    path: '/push/logs',
    tags: ['admin'],
    summary: 'Get push notification logs',
    responses: {
      200: { description: 'Push logs', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetPushLogs, async (c) => {
    const userId = c.req.query('userId');
    const limit = parseInt(c.req.query('limit') || '50', 10);

    if (userId) {
      const logs = await getPushLogs(requireInternalKv(c.env), userId, limit);
      return c.json({ items: logs });
    }

    // List all recent push logs across all users
    const kv = requireInternalKv(c.env);
    const result = await kv.list({ prefix: 'push:log:', limit: Math.min(limit, 200) });
    const fetched = await mapWithConcurrency(
      result.keys,
      KV_READ_CONCURRENCY,
      (key) => kv.getJson(key),
    );
    const items: Array<Record<string, unknown>> = fetched.filter(
      (raw): raw is Record<string, unknown> => Boolean(raw),
    );
    return c.json({ items });
  });

  // POST /admin/api/data/push/test-send — test send push notification
  const adminTestPushSend = createRoute({
    operationId: 'adminTestPushSend',
    method: 'post',
    path: '/push/test-send',
    tags: ['admin'],
    summary: 'Test send push notification',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              userId: z.string(),
              title: z.string(),
              body: z.string(),
              data: z.record(z.string(), z.string()).optional(),
            }).passthrough(),
          },
        },
        required: true,
      },
    },
    responses: {
      200: { description: 'Push sent', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Bad request', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'No tokens', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminTestPushSend, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const body = await c.req.json<{ userId: string; title: string; body: string; data?: Record<string, string> }>();
    if (!body.userId || !body.title) throw new FlareBaseError(400, 'userId and title are required.', undefined, 'validation-failed');

    const devices = await getAuthDb(c).getDevicesForUser(body.userId);
    if (devices.length === 0) throw new FlareBaseError(404, 'No push tokens registered for this user.', undefined, 'not-found');

    // Forward to internal push send logic via the push route
    const config = parseConfig(c.env);
    if (!config.push?.fcm) throw new FlareBaseError(400, 'Push notifications not configured. Set push.fcm in config.', undefined, 'feature-not-enabled');

    const { storePushLog } = await import('../../lib/push-token.js');
    const provider = getPushSender(config.push, c.env);
    if (!provider) throw new FlareBaseError(400, 'Push provider could not be initialized. Check push.fcm config and PUSH_FCM_SERVICE_ACCOUNT env.', undefined, 'internal-error');

    let sent = 0;
    let failed = 0;

    const results = await mapSettledWithConcurrency(
      devices,
      FCM_SEND_CONCURRENCY,
      (device) => provider.send({
        token: device.token,
        platform: device.platform,
        payload: {
          title: body.title,
          body: body.body,
          data: body.data,
        },
      }),
    );
    for (const settled of results) {
      if (settled.status === 'fulfilled') sent++;
      else failed++;
    }

    await storePushLog(requireInternalKv(c.env), body.userId, {
      sentAt: new Date().toISOString(),
      userId: body.userId,
      platform: 'admin-test',
      status: failed === 0 ? 'sent' : 'failed',
    });

    return c.json({ ok: true, sent, failed, total: devices.length });
  });

  // ─── Admin Account Management ───

  // GET /admin/api/data/admins — list all admin accounts
  const adminListAdmins = createRoute({
    operationId: 'adminListAdmins',
    method: 'get',
    path: '/admins',
    tags: ['admin'],
    summary: 'List admin accounts',
    responses: {
      200: { description: 'Admin list', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminListAdmins, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const admins = await getAuthDb(c).listAdmins();
    return c.json({ admins });
  });

  // POST /admin/api/data/admins — create a new admin account
  const adminCreateAdmin = createRoute({
    operationId: 'adminCreateAdmin',
    method: 'post',
    path: '/admins',
    tags: ['admin'],
    summary: 'Create an admin account',
    request: {
      body: {
        content: { 'application/json': { schema: z.object({ email: z.string().email(), password: z.string().min(8).max(256) }) } },
        required: true,
      },
    },
    responses: {
      200: { description: 'Admin created', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminCreateAdmin, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const body = await c.req.json<{ email: string; password: string }>();
    const email = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new FlareBaseError(400, 'Invalid email format.', undefined, 'invalid-email');
    }
    if (body.password.length > 256) {
      throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
    }

    const existing = await getAuthDb(c).getAdminByEmail(email);
    if (existing) {
      return c.json({ code: 409, message: 'An admin with this email already exists' }, 409);
    }

    const id = generateId();
    const hash = await hashPassword(body.password);
    await getAuthDb(c).createAdmin(id, email, hash);
    return c.json({ id, email });
  });

  // DELETE /admin/api/data/admins/:id — delete an admin account
  const adminDeleteAdmin = createRoute({
    operationId: 'adminDeleteAdmin',
    method: 'delete',
    path: '/admins/{id}',
    tags: ['admin'],
    summary: 'Delete an admin account',
    request: { params: z.object({ id: z.string() }) },
    responses: {
      200: { description: 'Admin deleted', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminDeleteAdmin, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const id = c.req.param('id')!;
    const currentAdminId = (c as unknown as { get(key: string): string }).get('adminId');

    if (id === currentAdminId) {
      return c.json({ code: 403, message: 'Cannot delete your own admin account' }, 403);
    }

    const admins = await getAuthDb(c).listAdmins();
    if (admins.length <= 1) {
      return c.json({ code: 403, message: 'Cannot delete the last admin account' }, 403);
    }

    const deleted = await getAuthDb(c).deleteAdmin(id);
    if (!deleted) {
      return c.json({ code: 403, message: 'Cannot delete the last admin account' }, 403);
    }
    return c.json({ success: true });
  });

  // PUT /admin/api/data/admins/:id/password — change admin password
  const adminChangePassword = createRoute({
    operationId: 'adminChangePassword',
    method: 'put',
    path: '/admins/{id}/password',
    tags: ['admin'],
    summary: 'Change admin password',
    request: {
      params: z.object({ id: z.string() }),
      body: {
        content: { 'application/json': { schema: z.object({ password: z.string().min(8).max(256) }) } },
        required: true,
      },
    },
    responses: {
      200: { description: 'Password updated', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminChangePassword, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const id = c.req.param('id')!;
    const body = await c.req.json<{ password: string }>();
    if (body.password.length > 256) {
      throw new FlareBaseError(400, 'Password must not exceed 256 characters.', undefined, 'password-too-long');
    }
    const hash = await hashPassword(body.password);
    await getAuthDb(c).updateAdminPassword(id, hash);
    return c.json({ success: true });
  });
}
