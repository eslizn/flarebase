import { getInternalKv, requireRequestBackground } from '../../lib/worker-bindings.js';
import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { FlareBaseError } from '@flarebase/shared';
import { parseConfig } from '../../lib/runtime-config.js';
import { parsePagination } from '../../lib/pagination.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import * as authView from '../../lib/auth-view.js';
import { getPublicProfileWithCache } from '../users.js';
import { normalizeAdminUserUpdates, updateManagedAdminUser } from '../../lib/admin-user-management.js';
import { getAuthDb } from './shared.js';

export function registerAdminUsersRoutes(api: RelaxedInstance<HonoEnv>): void {
  // ─── Users API ───

  // GET /admin/api/data/users — list users via D1 index
  const adminListUsers = createRoute({
    operationId: 'adminListUsers',
    method: 'get',
    path: '/users',
    tags: ['admin'],
    summary: 'List users via D1 index',
    responses: {
      200: { description: 'Users list', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminListUsers, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const { limit, offset } = parsePagination(c.req.query('limit'), c.req.query('cursor'));
    const emailQuery = c.req.query('email') || '';

    let result;
    if (emailQuery) {
      result = await getAuthDb(c).searchUserMappingsByEmail(emailQuery, limit, offset);
    } else {
      result = await getAuthDb(c).listUserMappings(limit, offset);
    }
    const { mappings, total } = result;

    if (mappings.length === 0) return c.json({ users: [], cursor: null, total: 0 });

    // Fetch full user details from D1 directly
    const userIds = mappings.map(m => m.userId);
    const users = await getAuthDb(c).batchGetUsers(userIds);
    const usersById = new Map(users.map((user) => [String(user.id ?? ''), user]));
    const sanitized = userIds
      .map((userId) => usersById.get(userId))
      .filter((user): user is Record<string, unknown> => !!user)
      .map((user) => authView.sanitizeUser(user, { includeAppMetadata: true }));

    const hasMore = total > offset + limit;
    return c.json({ users: sanitized, cursor: hasMore ? String(offset + limit) : null, total });
  });

  // GET /admin/api/data/users/:id — fetch a single user's auth info
  const adminGetUser = createRoute({
    operationId: 'adminGetUser',
    method: 'get',
    path: '/users/{id}',
    tags: ['admin'],
    summary: 'Fetch a single user by ID',
    request: {
      params: z.object({ id: z.string() }),
    },
    responses: {
      200: { description: 'User data', content: { 'application/json': { schema: jsonResponseSchema } } },
      404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminGetUser, async (c) => {
    const userId = c.req.param('id')!;
    const user = await getAuthDb(c).getUserById(userId);
    if (!user) return c.json({ code: 404, message: 'User not found.' }, 404);
    return c.json({ user: authView.sanitizeUser(user, { includeAppMetadata: true }) });
  });

  // PUT /admin/api/data/users/:id — update user status/role
  const adminUpdateUser = createRoute({
    operationId: 'adminUpdateUser',
    method: 'put',
    path: '/users/{id}',
    tags: ['admin'],
    summary: 'Update user status or role',
    request: {
      params: z.object({ id: z.string() }),
      body: {
        content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
        required: true,
      },
    },
    responses: {
      200: { description: 'User updated', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminUpdateUser, async (c) => {
    const userId = c.req.param('id')!;
    const body = await c.req.json() as Record<string, unknown>;
    const normalized = await normalizeAdminUserUpdates(body);
    const user = await updateManagedAdminUser(getAuthDb(c), userId, normalized as Record<string, unknown>, {
      executionCtx: requireRequestBackground(c),
      kv: getInternalKv(c.env),
    });
    if (!user) return c.json({ code: 404, message: 'User not found.' }, 404);
    return c.json({ user: authView.sanitizeUser(user, { includeAppMetadata: true }) });
  });

  // GET /admin/api/data/users/:id/profile — fetch any user profile with 3-tier cache
  const adminGetUserProfile = createRoute({
    operationId: 'adminGetUserProfile',
    method: 'get',
    path: '/users/{id}/profile',
    tags: ['admin'],
    summary: 'Fetch user profile with cache',
    request: {
      params: z.object({ id: z.string() }),
    },
    responses: {
      200: { description: 'User profile', content: { 'application/json': { schema: jsonResponseSchema } } },
      404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminGetUserProfile, async (c) => {
    const userId = c.req.param('id');
    if (!userId) {
      throw new FlareBaseError(400, 'User ID is required.', undefined, 'validation-failed');
    }

    const profile = await getPublicProfileWithCache(userId, c.env, requireRequestBackground(c));

    if (!profile) {
      throw new FlareBaseError(404, 'User not found.', undefined, 'user-not-found');
    }

    return c.json(profile);
  });

  // DELETE /admin/api/data/users/:id/sessions — revoke all user sessions
  const adminDeleteUserSessions = createRoute({
    operationId: 'adminDeleteUserSessions',
    method: 'delete',
    path: '/users/{id}/sessions',
    tags: ['admin'],
    summary: 'Revoke all user sessions',
    request: {
      params: z.object({ id: z.string() }),
    },
    responses: {
      200: { description: 'Sessions revoked', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminDeleteUserSessions, async (c) => {
    const userId = c.req.param('id')!;
    await getAuthDb(c).deleteAllUserSessions(userId);
    return c.json({ ok: true, message: 'All sessions revoked.' });
  });

  // ─── Anon Index D1 Cleanup ───

  // POST /admin/api/data/cleanup-anon — process KV-signaled _anon_index D1 cleanup
  const adminCleanupAnon = createRoute({
    operationId: 'adminCleanupAnon',
    method: 'post',
    path: '/cleanup-anon',
    tags: ['admin'],
    summary: 'Cleanup anonymous user index',
    responses: {
      200: { description: 'Cleanup result', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminCleanupAnon, async (c) => {
    await getAuthDb(c).ensureAuthSchema();
    const config = parseConfig(c.env);
    const retentionDays = config?.auth?.anonymousRetentionDays ?? 30;

    const deletedIds = await getAuthDb(c).cleanStaleAnonymousAccounts(retentionDays);

    // Clean D1 indexes
    for (const id of deletedIds) {
      await getAuthDb(c).deleteAnon(id).catch(() => {});
    }

    return c.json({ ok: true, cleaned: deletedIds.length });
  });
}
