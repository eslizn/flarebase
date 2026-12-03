/** The nine primary business-table operations. */
import { OpenAPIHono, createRoute, z, type HonoEnv } from '../lib/hono.js';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  queryParamsSchema, listResponseSchema, recordResponseSchema,
  errorResponseSchema, zodDefaultHook,
} from '../lib/schemas.js';
import { handlePrimaryD1Table } from '../lib/d1-handler.js';
import {
  PRIMARY_BATCH_MAX_BODY_BYTES, primaryBatchBody, primaryFilterBatchBody,
  type PrimaryBatchInput, type PrimaryFilterBatchInput,
} from '../lib/primary-batch-contract.js';


export const tablesRoute = new OpenAPIHono<HonoEnv>({ defaultHook: zodDefaultHook });

const primaryTableParams = z.object({
  table: z.string().openapi({ description: 'Business table name', example: 'posts' }),
});
const primaryTableIdParams = primaryTableParams.extend({
  id: z.string().openapi({ description: 'Record ID' }),
});
const primaryTableErrors = {
  400: { description: 'Invalid request', content: { 'application/json': { schema: errorResponseSchema } } },
  401: { description: 'Unauthorized', content: { 'application/json': { schema: errorResponseSchema } } },
  403: { description: 'Forbidden', content: { 'application/json': { schema: errorResponseSchema } } },
  404: { description: 'Not found', content: { 'application/json': { schema: errorResponseSchema } } },
};
const primaryReadBudgetError = {
  description: 'Read-rule evaluation budget exceeded; narrow the filters and retry',
  content: { 'application/json': { schema: errorResponseSchema } },
};
const primaryExpand = z.string().max(1_024).optional().openapi({
  description: 'Comma-separated reference fields (up to five). Requires permission to read each related row.',
  example: 'categoryId',
});
const primaryListParams = queryParamsSchema.omit({ search: true }).extend({
  expand: primaryExpand,
  includeTotal: z.string().optional().openapi({
    description: 'Request the exact authorized count in offset mode; otherwise total is null',
    example: 'true',
  }),
});

tablesRoute.openapi(createRoute({
  operationId: 'dbListRecords',
  method: 'get',
  path: '/tables/{table}',
  tags: ['client'],
  summary: 'List business table records the caller is allowed to read',
  request: {
    params: primaryTableParams,
    query: primaryListParams,
  },
  responses: {
    200: { description: 'Authorized records', content: { 'application/json': { schema: listResponseSchema } } },
    ...primaryTableErrors,
    413: { description: 'Byte limit cannot fit the page metadata', content: { 'application/json': { schema: errorResponseSchema } } },
    503: primaryReadBudgetError,
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, { kind: 'list' }));

tablesRoute.openapi(createRoute({
  operationId: 'dbCountRecords',
  method: 'get',
  path: '/tables/{table}/count',
  tags: ['client'],
  summary: 'Count business table records the caller is allowed to read',
  request: {
    params: primaryTableParams,
    query: queryParamsSchema.pick({ filter: true, orFilter: true }),
  },
  responses: {
    200: {
      description: 'Authorized count',
      content: { 'application/json': { schema: z.object({ total: z.number().int().nonnegative() }) } },
    },
    ...primaryTableErrors,
    503: primaryReadBudgetError,
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, { kind: 'count' }));

tablesRoute.openapi(createRoute({
  operationId: 'dbSearchRecords',
  method: 'get',
  path: '/tables/{table}/search',
  tags: ['client'],
  summary: 'Search business table records the caller is allowed to read',
  request: {
    params: primaryTableParams,
    query: primaryListParams.extend({
      search: z.string().trim().min(1).max(4_096).openapi({
        description: 'Search term. Results default to ID order, not full-index relevance order.',
      }),
    }),
  },
  responses: {
    200: { description: 'Authorized matching records', content: { 'application/json': { schema: listResponseSchema } } },
    ...primaryTableErrors,
    413: { description: 'Byte limit cannot fit the page metadata', content: { 'application/json': { schema: errorResponseSchema } } },
    503: {
      description: 'Search index unavailable or read-rule evaluation budget exceeded',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, { kind: 'search' }));

const primaryWriteConflict = {
  description: 'The row changed after authorization or a unique constraint was violated',
  content: { 'application/json': { schema: errorResponseSchema } },
};
const primaryUpsertQuery = z.object({
  upsert: z.enum(['true']).optional().openapi({ description: 'Insert or update. Requires trusted server code or table-write Service Key.' }),
  conflictTarget: z.string().min(1).optional().openapi({ description: 'Unique scalar field used for upsert; defaults to id.' }),
});
const primaryUpsertResult = z.object({
  item: recordResponseSchema,
  action: z.enum(['inserted', 'updated']),
});

tablesRoute.openapi(createRoute({
  operationId: 'dbInsertRecord',
  method: 'post',
  path: '/tables/{table}',
  tags: ['client'],
  summary: 'Insert a business table record',
  request: {
    params: primaryTableParams,
    query: primaryUpsertQuery,
    body: {
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()).openapi({
        description: 'Record values. Explicit IDs cannot contain a colon or equal count or search.',
      }) } },
      required: true,
    },
  },
  responses: {
    200: { description: 'Upsert updated a record', content: { 'application/json': { schema: primaryUpsertResult } } },
    201: { description: 'Created', content: { 'application/json': { schema: z.union([recordResponseSchema, primaryUpsertResult]) } } },
    409: primaryWriteConflict,
    ...primaryTableErrors,
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, { kind: 'insert' }));

tablesRoute.openapi(createRoute({
  operationId: 'dbGetRecord',
  method: 'get',
  path: '/tables/{table}/{id}',
  tags: ['client'],
  summary: 'Get a business table record',
  request: {
    params: primaryTableIdParams,
    query: z.object({
      fields: z.string().optional().openapi({ description: 'Comma-separated fields to return' }),
      expand: primaryExpand,
    }),
  },
  responses: {
    200: { description: 'Record found', content: { 'application/json': { schema: recordResponseSchema } } },
    ...primaryTableErrors,
    503: primaryReadBudgetError,
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, {
  kind: 'get', id: c.req.param('id')!,
}));

const primaryBatchPayloadError = {
  description: 'The request body exceeds 1 MiB',
  content: { 'application/json': { schema: errorResponseSchema } },
};
const primaryBatchBodyLimit = bodyLimit({
  maxSize: PRIMARY_BATCH_MAX_BODY_BYTES,
  onError: (c) => c.json({ code: 413, message: 'Batch request body exceeds 1 MiB.' }, 413),
});

tablesRoute.openapi(createRoute({
  operationId: 'dbUpdateRecord',
  method: 'patch',
  path: '/tables/{table}/{id}',
  tags: ['client'],
  summary: 'Update a business table record',
  request: {
    params: primaryTableIdParams,
    body: { content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } }, required: true },
  },
  responses: {
    200: { description: 'Updated record', content: { 'application/json': { schema: recordResponseSchema } } },
    ...primaryTableErrors,
    409: primaryWriteConflict,
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, {
  kind: 'update', id: c.req.param('id')!,
}));

tablesRoute.openapi(createRoute({
  operationId: 'dbDeleteRecord',
  method: 'delete',
  path: '/tables/{table}/{id}',
  tags: ['client'],
  summary: 'Delete a business table record',
  request: { params: primaryTableIdParams },
  responses: {
    200: {
      description: 'Deleted record',
      content: { 'application/json': { schema: z.object({ deleted: z.literal(true) }) } },
    },
    ...primaryTableErrors,
    409: primaryWriteConflict,
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, {
  kind: 'delete', id: c.req.param('id')!,
}));

tablesRoute.openapi(createRoute({
  operationId: 'dbBatchRecords',
  method: 'post',
  path: '/tables/{table}/batch',
  tags: ['client'],
  summary: 'Commit a mixed batch on one business table',
  middleware: [primaryBatchBodyLimit],
  request: {
    params: primaryTableParams,
    query: primaryUpsertQuery,
    body: { content: { 'application/json': { schema: primaryBatchBody } }, required: true },
  },
  responses: {
    200: {
      description: 'Committed changes, or upsert results in request order',
      content: { 'application/json': { schema: z.union([z.object({
        inserted: z.array(recordResponseSchema),
        updated: z.array(recordResponseSchema),
        deleted: z.number().int().nonnegative(),
      }), z.object({ results: z.array(primaryUpsertResult) })]) } },
    },
    ...primaryTableErrors,
    409: primaryWriteConflict,
    413: primaryBatchPayloadError,
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, {
  kind: 'batch', input: c.req.valid('json') as PrimaryBatchInput,
}));

tablesRoute.openapi(createRoute({
  operationId: 'dbBatchByFilter',
  method: 'post',
  path: '/tables/{table}/batch-by-filter',
  tags: ['client'],
  summary: 'Commit a filtered batch on the records the caller may change',
  middleware: [primaryBatchBodyLimit],
  request: {
    params: primaryTableParams,
    body: { content: { 'application/json': { schema: primaryFilterBatchBody } }, required: true },
  },
  responses: {
    200: {
      description: 'Authorized changes only; does not report skipped rows',
      content: { 'application/json': { schema: z.object({
        processed: z.number().int().nonnegative(),
        succeeded: z.number().int().nonnegative(),
      }) } },
    },
    ...primaryTableErrors,
    409: primaryWriteConflict,
    413: primaryBatchPayloadError,
  },
}), (c) => handlePrimaryD1Table(c as unknown as Context<HonoEnv>, c.req.param('table')!, {
  kind: 'batch-by-filter', input: c.req.valid('json') as PrimaryFilterBatchInput,
}));
