/**
 * Admin Dashboard routes — M12
 *
 * Two sections:
 *  1. Auth routes (no JWT required): setup status, setup, login, refresh
 *  2. Internal route (Service Key required): reset-password
 *  3. Admin API routes (Admin JWT required): tables, users, storage, schema, logs, monitoring
 *
 * Admin accounts are managed in the primary D1 database.
 */
import { jwtVerify } from 'jose';
import { OpenAPIHono, z, type HonoEnv } from '../lib/hono.js';
import type { Env } from '../types.js';
import { createD1TableStorage } from '../lib/cloudflare/database/d1-database.js';
import { FlareBaseError, resolveDatabaseTables } from '@flarebase/shared';
import { validateKey, resolveAdminDataScope, buildConstraintCtx, extractBearerToken, resolveServiceKeyCandidate } from '../lib/service-key.js';
import { handleRouteError } from '../lib/errors.js';
import { parseConfig } from '../lib/runtime-config.js';
import { runtimeSettingsMiddleware } from '../lib/runtime-settings.js';
import { zodDefaultHook } from '../lib/schemas.js';
import { DATABASE_LIVE_HUB_DO_NAME } from '../lib/database-live-emitter.js';
import { fetchRoomMonitoringStatsFromKv } from '../lib/room-monitoring.js';
import { resolveAdminJwtAuthority } from '../lib/admin-auth-authority.js';
import { getInternalKv } from '../lib/worker-bindings.js';
import {
  type MonitoringStats,
  assertFlatAdminQuery,
  emptyMonitoringStats,
  getAuthDb,
} from './admin/shared.js';
import { registerAdminAuthRoutes } from './admin/auth.js';
import { registerAdminTablesRoutes } from './admin/tables.js';
import { registerAdminUsersRoutes } from './admin/users.js';
import { registerAdminStorageRoutes, registerAdminStorageUploadRoute } from './admin/storage.js';
import { registerAdminObservabilityRoutes } from './admin/observability.js';
import { registerAdminDataToolsRoutes } from './admin/data-tools.js';
import { registerAdminAuthSettingsRoutes } from './admin/auth-settings.js';
import { registerAdminIntegrationsSettingsRoutes } from './admin/integrations-settings.js';
import {
  registerAdminPushAndAccountsRoutes,
  registerAdminUserManagementRoutes,
} from './admin/management.js';

async function fetchMonitoringStatsFromActor(
  actor: DurableObjectNamespace | undefined,
  hubName: string,
): Promise<MonitoringStats> {
  if (!actor) return emptyMonitoringStats();

  try {
    const stub = actor.get(actor.idFromName(hubName));
    const resp = await stub.fetch(new Request('http://internal/internal/stats', {
      headers: { 'X-DO-Name': hubName },
    }));
    if (!resp.ok) return emptyMonitoringStats();
    const stats = await resp.json() as MonitoringStats;
    return {
      ...emptyMonitoringStats(),
      ...stats,
      channelDetails: Array.isArray(stats.channelDetails) ? stats.channelDetails : [],
    };
  } catch {
    return emptyMonitoringStats();
  }
}

async function fetchUnifiedMonitoringStats(env: Env): Promise<MonitoringStats & {
  databaseLive: MonitoringStats;
  rooms: MonitoringStats;
}> {
  const [databaseLive, rooms] = await Promise.all([
    fetchMonitoringStatsFromActor(env.DATABASE_LIVE, DATABASE_LIVE_HUB_DO_NAME),
    fetchRoomMonitoringStatsFromKv(getInternalKv(env)),
  ]);

  const channelDetails = [
    ...(databaseLive.channelDetails ?? []),
    ...(rooms.channelDetails ?? []),
  ].sort((a, b) => b.subscribers - a.subscribers);

  return {
    activeConnections: databaseLive.activeConnections + rooms.activeConnections,
    authenticatedConnections:
      (databaseLive.authenticatedConnections ?? 0) + (rooms.authenticatedConnections ?? 0),
    channels: new Set(channelDetails.map((detail) => detail.channel)).size,
    channelDetails,
    databaseLive,
    rooms,
  };
}

export const adminRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

// Error handler
adminRoute.onError((err, c) => handleRouteError(err, c, {
  logLabel: 'Admin Dashboard unhandled error:',
  fallbackMessage: 'Admin dashboard request failed unexpectedly. Check the worker logs for the original exception.',
}));

registerAdminAuthRoutes(adminRoute);

// ─────────────────────────────────────────────
// 3. Admin API Routes — Admin JWT required
// ─────────────────────────────────────────────

// Sub-app for JWT-protected routes
const api = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });
api.use('*', runtimeSettingsMiddleware);

// Admin JWT or Service Key middleware — verifies Admin JWT with separate signing key,
// OR accepts a Service Key with domain scope for programmatic/server admin access
api.use('*', async (c, next) => {
  const config = parseConfig(c.env);

  // 1. Try service key first (allows admin SDK to access /admin/api/data/*)
  const explicitServiceKey =
    c.req.header('X-FlareBase-Service-Key') ??
    c.req.header('x-flarebase-service-key') ??
    c.req.raw.headers.get('X-FlareBase-Service-Key') ??
    c.req.raw.headers.get('x-flarebase-service-key');
  const provided = explicitServiceKey ?? resolveServiceKeyCandidate(c.req, extractBearerToken(c.req));

  if (provided !== undefined) {
    const requiredScope = resolveAdminDataScope(new URL(c.req.url).pathname, c.req.method);
    const { result } = validateKey(provided, requiredScope, config, c.env, undefined, buildConstraintCtx(c.env, c.req));
    if (result === 'valid') {
      // Valid service key — allow access
      await next();
      return;
    }

    // 2. Try Admin JWT
    const authHeader = c.req.header('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      const secret = c.env.JWT_ADMIN_SECRET;
      if (secret) {
        const adminId = await resolveAdminJwtAuthority(getAuthDb(c), {
          token,
          secret,
          oldSecret: c.env.JWT_ADMIN_SECRET_OLD,
          oldSecretRotatedAt: c.env.JWT_ADMIN_SECRET_OLD_AT,
        });
        if (adminId) {
          c.set('adminId' as never, adminId);
          await next();
          return;
        }
      }
    }
  }

  throw new FlareBaseError(401, 'Admin authentication required. Provide Admin JWT or Service Key.', undefined, 'unauthenticated');
});

registerAdminTablesRoutes(api);
registerAdminUsersRoutes(api);
registerAdminStorageRoutes(api);
registerAdminObservabilityRoutes(api, { fetchUnifiedMonitoringStats });

// Local schema sidecar only. The signed command carries names, never a query.
const devTableName = z.string().regex(/^[a-z][a-z0-9_]*$/i).refine(
  (name) => !name.toLowerCase().startsWith('sqlite_'),
);
const devRenameClaims = z.strictObject({
  iss: z.literal('flarebase:dev-schema'),
  aud: z.literal('flarebase:rename-table'),
  iat: z.number(),
  exp: z.number(),
  oldName: devTableName,
  newName: devTableName,
  rollback: z.boolean(),
});

api.post('/dev/rename-table', async (c) => {
  const config = parseConfig(c.env);
  const secret = c.env.JWT_ADMIN_SECRET;
  if (config.release === true || c.env.FLAREBASE_RUNTIME_MODE !== 'local-development'
    || !c.env.FLAREBASE_DEV_SIDECAR_PORT || !secret) {
    throw new FlareBaseError(404, 'Not found.');
  }
  if (!c.get('adminId' as never)) {
    throw new FlareBaseError(401, 'An active admin session is required.');
  }
  const body = z.strictObject({ proof: z.string().max(4096) })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) {
    throw new FlareBaseError(400, 'Expected a signed table rename command.');
  }

  let claims: unknown;
  try {
    ({ payload: claims } = await jwtVerify(body.data.proof, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
      issuer: 'flarebase:dev-schema',
      audience: 'flarebase:rename-table',
      requiredClaims: ['iat', 'exp'],
      maxTokenAge: '30s',
    }));
  } catch {
    throw new FlareBaseError(401, 'Invalid or expired table rename command.');
  }
  const command = devRenameClaims.safeParse(claims);
  if (!command.success) throw new FlareBaseError(400, 'Invalid table rename command.');
  assertFlatAdminQuery(c.req.url);
  const { oldName, newName, rollback } = command.data;
  const configTables = config.database?.tables ?? {};
  if (!Object.hasOwn(configTables, oldName)) {
    throw new FlareBaseError(404, 'Only a configured application table can be renamed.');
  }
  if (configTables[oldName].storage === 'do') {
    throw new FlareBaseError(400, 'DO tables cannot be renamed.');
  }
  const tables = resolveDatabaseTables(config);
  if (Object.keys(tables).some(name => name.toLowerCase() === newName.toLowerCase())) {
    throw new FlareBaseError(409, 'The new table name is already configured.');
  }
  const db = c.env.DB;
  if (!db) throw new FlareBaseError(500, 'Local DB binding is unavailable.');
  const { schema } = createD1TableStorage(db, tables);
  const referencedBy = schema.findReferencingTable(oldName);
  if (referencedBy) {
    throw new FlareBaseError(409, `Table '${referencedBy}' has a foreign key to this table. Use a coordinated schema migration.`);
  }
  try {
    const renamedCatalog = Object.fromEntries(Object.entries(tables).map(([name, table]) => [
      name === oldName ? newName : name, table,
    ]));
    resolveDatabaseTables({ database: { tables: renamedCatalog } });
  } catch {
    throw new FlareBaseError(409, 'The new name collides with reserved objects in the table catalog.');
  }
  try {
    const renamed = await schema.renameTable(oldName, newName, { rollback });
    if (!renamed && rollback) throw new FlareBaseError(409, 'The rollback source table does not exist.');
    return c.json({ renamed });
  } catch (error) {
    if (error instanceof FlareBaseError) throw error;
    throw new FlareBaseError(409, 'Could not rename the backing table.');
  }
});

registerAdminDataToolsRoutes(api);
registerAdminAuthSettingsRoutes(api);
registerAdminIntegrationsSettingsRoutes(api);
registerAdminUserManagementRoutes(api);
registerAdminStorageUploadRoute(api);
registerAdminPushAndAccountsRoutes(api);

// Mount JWT-protected sub-app under /data/
adminRoute.route('/data', api);
