/**
 * GET /api/schema — Table meta endpoint.
 * Default: disabled. Enable via config `api.schemaEndpoint: true | 'authenticated'`.
 */
import { OpenAPIHono, createRoute, z, type HonoEnv } from '../lib/hono.js';
import { parseConfig } from '../lib/runtime-config.js';
import { validateKey, buildConstraintCtx, resolveServiceKeyCandidate } from '../lib/service-key.js';
import { FlareBaseError, resolveDatabaseTables } from '@flarebase/shared';
import { zodDefaultHook, errorResponseSchema } from '../lib/schemas.js';


export const schemaRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

const getSchema = createRoute({
  operationId: 'getSchema',
  method: 'get',
  path: '/',
  tags: ['client'],
  summary: 'Get table schema',
  responses: {
    200: {
      description: 'Configured business-table metadata, without database namespaces',
      content: { 'application/json': { schema: z.object({
        tables: z.record(z.string(), z.object({ fts: z.boolean() })),
      }) } },
    },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
    404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
  },
});

schemaRoute.openapi(getSchema, async (c) => {
  const config = parseConfig(c.env);

  // Check if endpoint is enabled
  const setting = config.api?.schemaEndpoint;
  if (!setting) {
    throw new FlareBaseError(404, 'Schema endpoint is disabled.');
  }

  const provided = resolveServiceKeyCandidate(c.req, c.get('serviceKeyToken'));
  if (provided !== undefined) {
    const { result } = validateKey(
      provided,
      'schema:endpoint:*:read',
      config,
      c.env,
      undefined,
      buildConstraintCtx(c.env, c.req),
    );
    if (result !== 'valid') throw new FlareBaseError(401, 'Invalid Service Key for schema reads.');
  } else if (setting === 'authenticated' && !c.get('auth')) {
    throw new FlareBaseError(401, 'Authentication required to read the schema endpoint.');
  }

  const tables = Object.fromEntries(Object.entries(resolveDatabaseTables(config)).map(([name, table]) => [
    name, { fts: !!table.fts?.length },
  ]));
  return c.json({ tables });
});
