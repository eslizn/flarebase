import { createRoute, z, type HonoEnv, type RelaxedInstance } from '../../lib/hono.js';
import { resolveDatabaseTables } from '@flarebase/shared';
import { executeAdminMenuAction, executeAdminMenuCrud } from '../../lib/admin-menu-runtime.js';
import { parseConfig } from '../../lib/runtime-config.js';
import { handlePrimaryD1Table } from '../../lib/d1-handler.js';
import { jsonResponseSchema, errorResponseSchema } from '../../lib/schemas.js';
import { assertFlatAdminQuery } from './shared.js';

function adminD1Record(
  c: Parameters<typeof handlePrimaryD1Table>[0],
  operation: Parameters<typeof handlePrimaryD1Table>[2],
): Promise<Response> {
  assertFlatAdminQuery(c.req.url);
  // The admin sub-app already checked administrative authority. This is not a
  // public table Service Key lookup and cannot be enabled by a request header.
  c.set('isInternalRequest' as never, true);
  return handlePrimaryD1Table(c, c.req.param('name')!, operation);
}

export function registerAdminTablesRoutes(api: RelaxedInstance<HonoEnv>): void {
  // GET /admin/api/data/tables — list all tables from config
  const adminListTables = createRoute({
    operationId: 'adminListTables',
    method: 'get',
    path: '/tables',
    tags: ['admin'],
    summary: 'List all tables from config',
    responses: {
      400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
      200: { description: 'Tables list', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminListTables, (c) => {
    assertFlatAdminQuery(c.req.url);
    const tables = resolveDatabaseTables(parseConfig(c.env));
    return c.json({ tables: Object.entries(tables).map(([name, table]) => ({
      name,
      fieldCount: Object.keys(table.schema ?? {}).length,
      storage: table.storage ?? 'd1',
    })) });
  });

  // GET /admin/api/data/tables/:name/records — list records with pagination (#133 §32)
  const adminGetTableRecords = createRoute({
    operationId: 'adminGetTableRecords',
    method: 'get',
    path: '/tables/{name}/records',
    tags: ['admin'],
    summary: 'List table records with pagination',
    request: {
      params: z.object({ name: z.string() }),
      query: z.object({ search: z.string().optional().openapi({ description: 'Optional search term' }) }),
    },
    responses: {
      404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
      400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
      200: { description: 'Records list', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminGetTableRecords, (c) => {
    const tableName = c.req.param('name')!;
    return executeAdminMenuCrud(
      c,
      tableName,
      'list',
      (ctxOverride) => adminD1Record(ctxOverride, {
        kind: ctxOverride.req.query('search') === undefined ? 'list' : 'search',
      }),
    );
  });

  // POST /admin/api/data/tables/:name/records — create record (#133 §32)
  // Admin requests are already authenticated — bypass row-level rules via X-Is-Service-Key.
  const adminCreateTableRecord = createRoute({
    operationId: 'adminCreateTableRecord',
    method: 'post',
    path: '/tables/{name}/records',
    tags: ['admin'],
    summary: 'Create a table record',
    request: {
      params: z.object({ name: z.string() }),
      body: {
        content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
        required: true,
      },
    },
    responses: {
      404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
      400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Operation disabled for this admin menu', content: { 'application/json': { schema: errorResponseSchema } } },
      201: { description: 'Record created', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminCreateTableRecord, (c) => {
    const tableName = c.req.param('name')!;
    return executeAdminMenuCrud(
      c,
      tableName,
      'create',
      (ctxOverride) => adminD1Record(ctxOverride, { kind: 'insert' }),
    );
  });

  // PUT /admin/api/data/tables/:name/records/:id — update record (#133 §32)
  // An admin PUT updates only the fields provided in the request.
  const adminUpdateTableRecord = createRoute({
    operationId: 'adminUpdateTableRecord',
    method: 'put',
    path: '/tables/{name}/records/{id}',
    tags: ['admin'],
    summary: 'Update a table record',
    request: {
      params: z.object({ name: z.string(), id: z.string() }),
      body: {
        content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
        required: true,
      },
    },
    responses: {
      404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
      400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Operation disabled for this admin menu', content: { 'application/json': { schema: errorResponseSchema } } },
      200: { description: 'Record updated', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminUpdateTableRecord, (c) => {
    const tableName = c.req.param('name')!;
    const id = c.req.param('id')!;
    return executeAdminMenuCrud(
      c,
      tableName,
      'update',
      (ctxOverride) => adminD1Record(ctxOverride, { kind: 'update', id }),
    );
  });

  // DELETE /admin/api/data/tables/:name/records/:id — delete record (#133 §32)
  const adminDeleteTableRecord = createRoute({
    operationId: 'adminDeleteTableRecord',
    method: 'delete',
    path: '/tables/{name}/records/{id}',
    tags: ['admin'],
    summary: 'Delete a table record',
    request: {
      params: z.object({ name: z.string(), id: z.string() }),
    },
    responses: {
      404: { description: 'Configured table or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
      400: { description: 'Invalid query or input', content: { 'application/json': { schema: errorResponseSchema } } },
      403: { description: 'Operation disabled for this admin menu', content: { 'application/json': { schema: errorResponseSchema } } },
      200: { description: 'Record deleted', content: { 'application/json': { schema: jsonResponseSchema } } },
    },
  });

  api.openapi(adminDeleteTableRecord, (c) => {
    const tableName = c.req.param('name')!;
    const id = c.req.param('id')!;
    return executeAdminMenuCrud(
      c,
      tableName,
      'delete',
      (ctxOverride) => adminD1Record(ctxOverride, { kind: 'delete', id }),
    );
  });

  // POST /admin/api/data/menu/:menuId/actions/:actionId — execute a configured admin menu action
  const adminExecuteMenuAction = createRoute({
    operationId: 'adminExecuteMenuAction',
    method: 'post',
    path: '/menu/{menuId}/actions/{actionId}',
    tags: ['admin'],
    summary: 'Execute a configured admin menu action',
    request: {
      params: z.object({ menuId: z.string(), actionId: z.string() }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              ids: z.array(z.string()).max(100).optional(),
              input: z.record(z.string(), z.unknown()).optional(),
            }).strict(),
          },
        },
        required: true,
      },
    },
    responses: {
      200: { description: 'Action executed', content: { 'application/json': { schema: jsonResponseSchema } } },
      400: { description: 'Invalid action input or scope', content: { 'application/json': { schema: errorResponseSchema } } },
      404: { description: 'Menu item, action, or record not found', content: { 'application/json': { schema: errorResponseSchema } } },
    },
  });

  api.openapi(adminExecuteMenuAction, async (c) => {
    const menuId = c.req.param('menuId')!;
    const actionId = c.req.param('actionId')!;
    const body = await c.req.json<{ ids?: string[]; input?: Record<string, unknown> }>();
    return await executeAdminMenuAction(c, menuId, actionId, body);
  });
}
