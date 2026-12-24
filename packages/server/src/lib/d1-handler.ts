import { requireRequestBackground } from './worker-bindings.js';
import type { WorkerBackground } from './cloudflare/runtime-types.js';
/** Business-table operations shared by the D1 and Durable Object stores. */
import { evaluatePrimaryTableRule, mayEvaluatePrimaryTableRule } from './primary-table-rules.js';
import type { Context } from 'hono';
import type { HonoEnv } from './hono.js';
import type { Env } from '../types.js';
import type {
  AuthContext,
  TableConfig,
  HookCtx,
  SchemaField,
} from '@flarebase/shared';
import { FlareBaseError, getTableAccess, getTableHooks, resolveDatabaseTables } from '@flarebase/shared';
import { resolveBusinessTableStorage } from './business-table-storage.js';
import { DatabaseWriteConflict, type DatabaseMutation, type DatabasePatch, type BusinessTableStorage, type DatabaseQuery, type DatabaseRecord } from './cloudflare/database/table-operations.js';
import {
  PRIMARY_BATCH_MAX_DATA_BYTES, PRIMARY_BATCH_MAX_RECORDS,
  type PrimaryBatchInput, type PrimaryFilterBatchInput,
} from './primary-batch-contract.js';
import { parseConfig } from './runtime-config.js';
import { parseQueryParams, type QueryOptions } from './query-engine.js';
import { summarizeValidationErrors, validateInsert, validateUpdate } from './validation.js';
import { buildEffectiveSchema } from '@flarebase/shared/database-schema';
import {
  createSearchRelatedCursor,
  validateSearchRelatedInput,
  type SearchRelatedInput,
} from './related-search-constraint.js';
import { generateId } from './uuid.js';
import { emitFlatLiveChanges, type FlatLiveChange } from './database-live-emitter.js';
import { isTrustedInternalContext } from './internal-request.js';
import { executeDbTriggerBatch, type DbTriggerBatchItem } from './functions.js';
import { forbiddenError, hookRejectedError, normalizeDatabaseError } from './errors.js';
import { buildTableHookRuntimeServices } from './table-hook-runtime.js';
import { buildConstraintCtx, resolveServiceKeyCandidate, validateKey } from './service-key.js';
import {
  buildBoundedPageResponse,
  prepareBoundedQuery,
} from './response-byte-limit.js';

// ─── Types ───

interface ResolvedTableStorage {
  tables: Record<string, TableConfig>;
  store: BusinessTableStorage;
}

// ─── Main Handler ───

type PrimaryTableOperation =
  | { kind: 'get' | 'update' | 'delete'; id: string }
  | { kind: 'insert' }
  | { kind: 'list' | 'count' | 'search' }
  | { kind: 'search-related'; input: unknown }
  | { kind: 'batch'; input: PrimaryBatchInput }
  | { kind: 'batch-by-filter'; input: PrimaryFilterBatchInput };

export async function handlePrimaryD1Table(
  c: Context<HonoEnv>,
  tableName: string,
  operation: PrimaryTableOperation,
): Promise<Response> {
  const url = new URL(c.req.url);
  if (url.searchParams.has('instance') || url.searchParams.has('dbKey')) {
    return c.json({ code: 400, message: 'instance and dbKey are no longer supported.' }, 400);
  }
  const upsert = url.searchParams.get('upsert') === 'true';
  if ((url.searchParams.has('upsert') || url.searchParams.has('conflictTarget'))
    && (!upsert || (operation.kind !== 'insert' && operation.kind !== 'batch'))) {
    return c.json({ code: 400, message: 'Use upsert=true on the insert or batch operation.' }, 400);
  }
  const config = parseConfig(c.env);
  const tables = resolveDatabaseTables(config);
  if (!Object.hasOwn(tables, tableName)) {
    return c.json({ code: 404, message: `Table '${tableName}' not found.` }, 404);
  }
  const table = tables[tableName];
  const kind = operation.kind;
  if (kind === 'search-related' && !isTrustedInternalContext(c)) {
    return c.json({ code: 403, message: 'Related search is available only to trusted server code.' }, 403);
  }
  const batch = kind === 'batch' || kind === 'batch-by-filter';
  const action = batch || kind === 'insert' || kind === 'update' || kind === 'delete' ? 'write' : 'read';
  let privileged = isTrustedInternalContext(c);
  let checkExpansionScope: ((target: string) => boolean) | undefined;
  if (!privileged) {
    const provided = resolveServiceKeyCandidate(c.req, c.get('serviceKeyToken') as string | null | undefined);
    const constraints = buildConstraintCtx(c.env, c.req);
    const { result, keymap } = validateKey(provided, `db:table:${tableName}:${action}`, config, c.env, undefined, constraints);
    if (provided !== undefined && result !== 'valid') {
      return c.json({ code: 401, message: 'Invalid Service Key for this table operation.' }, 401);
    }
    privileged = result === 'valid';
    if (privileged) {
      checkExpansionScope = target => target === tableName
        || validateKey(provided, `db:table:${target}:read`, config, c.env, keymap, constraints).result === 'valid';
    }
  }
  if (upsert && !privileged) {
    return c.json({ code: 403, message: 'Upsert requires trusted server code or a Service Key with table write permission.' }, 403);
  }
  const release = config.release === true;
  const access = getTableAccess(table);
  const rule = kind === 'insert' || kind === 'update' || kind === 'delete'
    ? access?.[kind]
    : access?.read;
  if (!batch && !privileged && !mayEvaluatePrimaryTableRule(rule, release)) {
    const ruleAction = kind === 'get' || kind === 'search-related' ? 'read' : kind;
    return c.json({ code: 403, message: d1RuleRejectedMessage(tableName, ruleAction) }, 403);
  }
  const expand = url.searchParams.getAll('expand');
  if (expand.length > 1 || (expand.length && kind !== 'get' && kind !== 'list' && kind !== 'search')) {
    throw new FlareBaseError(400, 'Use a single expand parameter on get, list or search.');
  }
  const expansion = planPrimaryExpansion(expand[0], tableName, table, tables, { privileged, release, checkExpansionScope });
  const database = resolveBusinessTableStorage(c.env, tables, tableName);
  if (table.storage !== 'do') {
    await database.schema.ensureReady();
  }
  const resolved: ResolvedTableStorage = { store: database, tables };
  const auth = c.get('auth') ?? null;
  if (upsert && (kind === 'insert' || kind === 'batch')) {
    return handlePrimaryUpsert(c, resolved, tableName, table, auth, operation,
      url.searchParams.get('conflictTarget') ?? 'id');
  }
  switch (operation.kind) {
    case 'get': return handleGet(c, resolved, tableName, table, operation.id, auth, privileged, release, expansion);
    case 'insert': return handleInsert(c, resolved, tableName, table, auth, privileged, release);
    case 'update':
    case 'delete': return handlePrimaryExistingWrite(c, resolved, tableName, table, { kind: operation.kind, id: operation.id }, auth, privileged, release);
    case 'batch':
    case 'batch-by-filter': return handlePrimaryBatch(c, resolved, tableName, table, { auth, privileged, release }, operation);
    case 'list':
    case 'search': return handlePrimaryList(c, resolved, tableName, table, auth, privileged, operation.kind, expansion);
    case 'search-related': return handleSearchRelated(c, resolved, tableName, table,
      validateSearchRelatedInput(operation.input, tableName, tables));
    case 'count': return c.json({
      total: await countPrimaryRows(
        resolved.store,
        tableName,
        table,
        primaryReadRule(table, privileged),
        auth,
        parsePrimaryQuery(Object.fromEntries(url.searchParams)),
      ),
    });
  }
}

async function handleSearchRelated(
  c: Context<HonoEnv>,
  resolved: ResolvedTableStorage,
  tableName: string,
  tableConfig: TableConfig,
  input: SearchRelatedInput,
): Promise<Response> {
  const source = input.relation.ancestry?.grantSource;
  const related = [
    tableName, input.relation.table, source?.table,
    ...(source?.principalAny.map(branch => branch.groupMembership?.table) ?? []),
  ];
  if (related.some(name => name !== undefined && resolved.tables[name]?.storage === 'do')) {
    throw new FlareBaseError(400, 'Related search requires D1 tables.');
  }
  const { rows, total } = await withTableStorageErrors(() => resolved.store.searchRelated(tableName, input));
  const sourceItems = rows.map(row => normalizeRow(stripInternalFields(row), tableConfig));
  const hasMore = sourceItems.length > input.limit;
  const items = sourceItems.slice(0, input.limit);
  const cursor = hasMore && items.length > 0
    ? createSearchRelatedCursor(items[items.length - 1]!, input.order)
    : null;

  return c.json({
    items,
    total,
    hasMore,
    cursor,
    page: null,
    perPage: input.limit,
  });
}

function invalidD1BodyMessage(context: string): string {
  return `Invalid JSON body for ${context}. Send application/json with the expected fields.`;
}

function d1RuleRejectedMessage(
  tableName: string,
  action: 'read' | 'insert' | 'update' | 'delete' | 'list' | 'count' | 'search',
  id?: string,
): string {
  if (id) {
    return `Access denied. The '${action}' access rule for table '${tableName}' rejected record '${id}'.`;
  }
  return `Access denied. The '${action}' access rule for table '${tableName}' rejected this request.`;
}

// ─── D1 Query Helpers ───

async function withTableStorageErrors<T>(execute: () => Promise<T>): Promise<T> {
  try {
    return await execute();
  } catch (error) {
    const normalized = normalizeDatabaseError(error);
    if (normalized) throw normalized;
    throw error;
  }
}

// ─── Hook Context Builder ───

interface HookCallerMetadata {
  source?: 'api' | 'admin' | 'serviceKey';
  adminId?: string | null;
}

function buildHookCaller(c: Context<HonoEnv>, privileged: boolean): HookCallerMetadata {
  const adminId = (c.get('adminId' as never) as string | undefined) ?? null;
  const source = adminId ? 'admin' : privileged ? 'serviceKey' : 'api';
  return { source, adminId };
}

function buildHookCtx(
  env: Env,
  executionCtx: WorkerBackground | undefined,
  allowedTables: Record<string, TableConfig>,
  caller?: HookCallerMetadata,
): HookCtx {
  const runtimeServices = buildTableHookRuntimeServices(parseConfig(env), env);
  const getStore = async (table: string): Promise<BusinessTableStorage> => {
    const store = resolveBusinessTableStorage(env, allowedTables, table);
    if (allowedTables[table]?.storage !== 'do') {
      await store.schema.ensureReady();
    }
    return store;
  };

  return {
    db: {
      async get(table: string, id: string): Promise<Record<string, unknown> | null> {
        const store = await getStore(table);
        const row = await withTableStorageErrors(() => store.readRecord(table, id));
        return row ? normalizeRow(stripInternalFields(row), allowedTables[table]) : null;
      },
      async list(table: string, filter?: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
        const store = await getStore(table);
        const rows = await withTableStorageErrors(() => store.readEqualRecords(table, filter ?? {}, 100));
        return rows.map((row) => normalizeRow(stripInternalFields(row), allowedTables[table]));
      },
      async exists(table: string, filter: Record<string, unknown>): Promise<boolean> {
        const store = await getStore(table);
        const rows = await withTableStorageErrors(() => store.readEqualRecords(table, filter, 1));
        return rows.length > 0;
      },
    },
    ...runtimeServices,
    waitUntil(promise: Promise<unknown>): void {
      if (executionCtx) {
        executionCtx.waitUntil(promise);
      }
    },
    ...(caller ? { source: caller.source, adminId: caller.adminId } : {}),
  };
}

function scheduleDbLive(
  executionCtx: WorkerBackground,
  promise: Promise<void>,
  context: string,
): void {
  executionCtx.waitUntil(
    promise.catch((error) => {
      console.warn(`[db-live] ${context} failed`, error);
    }),
  );
}

// ─── Utility ───

export function stripInternalFields(row: Record<string, unknown>): Record<string, unknown> {
  const cleaned = { ...row };
  delete cleaned._fts;
  return cleaned;
}

/**
 * Normalize D1/SQLite row values:
 * - Boolean fields: 0/1 → true/false
 * - JSON fields: parse string → object
 * - Number fields: string → number (SQLite may return strings)
 * Mirrors database-do.ts normalizeRow().
 */
export function normalizeRow(
  row: Record<string, unknown>,
  tableConfig: TableConfig,
): Record<string, unknown> {
  if (!tableConfig.schema) return row;
  const result = { ...row };

  for (const [key, fieldDef] of Object.entries(tableConfig.schema)) {
    if (fieldDef === false) continue;
    const value = result[key];
    if (value === undefined) continue;

    if (fieldDef.type === 'boolean') {
      if (value === 1 || value === '1' || value === 'true' || value === true) {
        result[key] = true;
      } else if (value === 0 || value === '0' || value === 'false' || value === false) {
        result[key] = false;
      } else if (value === null) {
        result[key] = null;
      } else {
        result[key] = Boolean(value);
      }
    } else if (fieldDef.type === 'json') {
      if (typeof value === 'string' && value.length > 0) {
        try {
          result[key] = JSON.parse(value);
        } catch {
          // Keep as string if not valid JSON
        }
      }
    } else if (fieldDef.type === 'number') {
      if (typeof value === 'string') {
        const num = Number(value);
        if (!Number.isNaN(num)) result[key] = num;
      }
    }
  }

  return result;
}

function serializeJsonFields(
  data: Record<string, unknown>,
  schema: Record<string, SchemaField>,
): void {
  for (const [key, field] of Object.entries(schema)) {
    if (field.type === 'json' && data[key] !== undefined && data[key] !== null) {
      data[key] = JSON.stringify(data[key]);
    } else if (field.type === 'boolean' && data[key] !== undefined && data[key] !== null) {
      data[key] = data[key] === true || data[key] === 'true' || data[key] === 1 || data[key] === '1'
        ? 1
        : 0;
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CRUD Operations
// ═══════════════════════════════════════════════════════════════════════════

// ─── PRIMARY QUERIES ───

function primaryReadRule(table: TableConfig, privileged: boolean) {
  const read = getTableAccess(table)?.read;
  return !privileged && typeof read === 'function' ? read : undefined;
}

type PrimaryReadRule = NonNullable<ReturnType<typeof primaryReadRule>>;

function parsePrimaryQuery(
  params: Record<string, string>,
  mode: 'list' | 'count' | 'search' = 'count',
): QueryOptions {
  if (mode !== 'search' && params.search !== undefined) {
    throw new FlareBaseError(400, 'The search parameter is not supported on this endpoint.');
  }
  return parseQueryParams(params);
}

const PRIMARY_POLICY_SCAN_CHUNK = 200;
const PRIMARY_POLICY_SCAN_LIMIT = 4_000;
const PRIMARY_POLICY_SCAN_TIME_MS = 5_000;

/** Apply a JS row rule before counting or paging, without materializing the full result. */
async function* authorizedPrimaryRows(
  query: DatabaseQuery,
  table: TableConfig,
  auth: AuthContext | null,
  rule: PrimaryReadRule,
  options: QueryOptions,
): AsyncGenerator<DatabaseRecord> {
  const backward = options.pagination?.before !== undefined;
  const sort = options.sort ?? [];
  const forwardIdSort = sort.length === 1 && sort[0].field === 'id' && sort[0].direction.toLowerCase() === 'asc';
  const keyset = backward || options.pagination?.after !== undefined || !sort.length || forwardIdSort;
  let cursor = options.pagination?.before ?? options.pagination?.after;
  let scanned = 0;
  const deadline = Date.now() + PRIMARY_POLICY_SCAN_TIME_MS;
  const budgetExceeded = () => new FlareBaseError(503, 'Could not evaluate every matching row within the read-rule budget. Narrow the filters and retry.');
  for (;;) {
    const pagination = keyset
      ? { limit: PRIMARY_POLICY_SCAN_CHUNK, [backward ? 'before' : 'after']: cursor }
      : { limit: PRIMARY_POLICY_SCAN_CHUNK, offset: scanned };
    const rows = await withTableStorageErrors(() => query.read({ ...options, pagination }));
    if (Date.now() >= deadline) throw budgetExceeded();
    for (const raw of rows) {
      if (++scanned > PRIMARY_POLICY_SCAN_LIMIT) throw budgetExceeded();
      const row = normalizeRow(stripInternalFields(raw), table);
      const allowed = await evaluatePrimaryTableRule(rule, true, 'read', auth, row);
      if (Date.now() >= deadline) throw budgetExceeded();
      if (allowed) yield row;
    }
    if (rows.length < PRIMARY_POLICY_SCAN_CHUNK) return;
    if (keyset) {
      const id = rows[rows.length - 1].id;
      if (typeof id !== 'string' || !id || id === cursor) {
        throw new FlareBaseError(500, 'Could not advance the read-rule scan.');
      }
      cursor = id;
    }
  }
}

async function countPrimaryRows(
  store: BusinessTableStorage,
  tableName: string,
  table: TableConfig,
  rule: PrimaryReadRule | undefined,
  auth: AuthContext | null,
  options: QueryOptions,
): Promise<number> {
  const query = await withTableStorageErrors(() => store.query(tableName));
  if (!rule) return withTableStorageErrors(() => query.count(options));
  let count = 0;
  const filters = { filters: options.filters, orFilters: options.orFilters };
  for await (const _row of authorizedPrimaryRows(query, table, auth, rule, filters)) count++;
  return count;
}

function projectPrimaryRow(row: DatabaseRecord, fields: string[] | undefined): DatabaseRecord {
  if (!fields?.length) return row;
  const selected = new Set(fields);
  return Object.fromEntries(Object.entries(row).filter(([field]) => selected.has(field)));
}

type PrimaryExpansion = {
  field: string;
  target?: { name: string; column: string; config: TableConfig; readRule?: PrimaryReadRule };
};

function planPrimaryExpansion(
  parameter: string | undefined,
  sourceName: string,
  source: TableConfig,
  tables: Record<string, TableConfig>,
  authority: { privileged: boolean; release: boolean; checkExpansionScope?: (target: string) => boolean },
): PrimaryExpansion[] {
  if (!parameter?.trim()) return [];
  const fields = [...new Set(parameter.split(',').map(field => field.trim()))];
  if (parameter.length > 1_024 || fields.length > 5 || fields.some(field => !field)) {
    throw new FlareBaseError(400, 'Expand accepts up to five declared reference fields.');
  }
  const schema = buildEffectiveSchema(source.schema);
  const plans: PrimaryExpansion[] = [];
  for (const field of fields) {
    const reference = Object.hasOwn(schema, field) ? schema[field].references : undefined;
    if (!reference) throw new FlareBaseError(400, 'Expand requires declared reference fields.');
    const plan: PrimaryExpansion = { field };
    plans.push(plan);
    const stringTarget = typeof reference === 'string' ? /^([^()\s]+)(?:\(([^()\s]+)\))?$/.exec(reference.trim()) : undefined;
    const name = typeof reference === 'string' ? stringTarget?.[1] : reference.table;
    const column = (typeof reference === 'string' ? stringTarget?.[2] : reference.column) ?? 'id';
    if (!name || !Object.hasOwn(tables, name) || authority.checkExpansionScope?.(name) === false) continue;

    const config = tables[name];
    if (name !== sourceName && (source.storage === 'do' || config.storage === 'do')) {
      throw new FlareBaseError(400, 'References cannot be expanded across storage boundaries.');
    }
    const targetSchema = buildEffectiveSchema(config.schema);
    if (!Object.hasOwn(targetSchema, column)) continue;
    const targetField = targetSchema[column];
    const sourceType = schema[field].type;
    const targetType = targetField.type;
    const text = (type: string) => type === 'string' || type === 'text';
    if (sourceType === 'json' || (sourceType !== targetType && !(text(sourceType) && text(targetType)))) continue;
    if (!targetField.unique && !targetField.primaryKey
      && !config.indexes?.some(index => index.unique && index.fields.length === 1 && index.fields[0] === column)) continue;
    const rule = getTableAccess(config)?.read;
    if (!authority.privileged && !mayEvaluatePrimaryTableRule(rule, authority.release)) continue;
    plan.target = { name, column, config, readRule: primaryReadRule(config, authority.privileged) };
  }
  return plans;
}

function expansionKey(value: unknown): string | number | undefined {
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return value;
  return undefined;
}

/** Authorize each distinct related row before placing it in a response. Never follow nested references. */
async function materializePrimaryExpansion(
  store: BusinessTableStorage,
  rows: readonly DatabaseRecord[],
  plans: readonly PrimaryExpansion[],
  projection: string[] | undefined,
  auth: AuthContext | null,
): Promise<Map<string, Map<string | number, DatabaseRecord>>> {
  const expanded = new Map<string, Map<string | number, DatabaseRecord>>();
  const deadline = Date.now() + PRIMARY_POLICY_SCAN_TIME_MS;
  const chunkSize = 100;
  const checkBudget = () => {
    if (Date.now() >= deadline) {
      throw new FlareBaseError(503, 'Could not expand related rows within the read budget. Narrow the query or request fewer fields.');
    }
  };
  for (const { field, target } of plans) {
    if (projection?.length && !projection.includes(field)) continue;
    const byKey = new Map<string | number, DatabaseRecord>();
    expanded.set(field, byKey);
    if (!target) continue;
    const keys = [...new Set(rows.map(row => expansionKey(row[field])))].filter(key => key !== undefined);
    for (let start = 0; start < keys.length; start += chunkSize) {
      const chunk = keys.slice(start, start + chunkSize);
      const found = await withTableStorageErrors(() => store.readRecordsByField(target.name, target.column, chunk));
      checkBudget();
      for (const stored of found) {
        const candidate = normalizeRow(stripInternalFields(stored), target.config);
        const key = expansionKey(candidate[target.column]);
        if (key === undefined) continue;
        const allowed = !target.readRule || await evaluatePrimaryTableRule(target.readRule, true, 'read', auth, candidate);
        checkBudget();
        if (allowed) byKey.set(key, candidate);
      }
    }
  }
  return expanded;
}

function expandedRelationFields(
  source: DatabaseRecord,
  expanded: Awaited<ReturnType<typeof materializePrimaryExpansion>>,
): DatabaseRecord {
  return Object.fromEntries(Array.from(expanded, ([field, byKey]) => {
    const key = expansionKey(source[field]);
    return [field, key === undefined ? null : byKey.get(key) ?? null];
  }));
}

async function handlePrimaryList(
  c: Context<HonoEnv>,
  resolved: ResolvedTableStorage,
  tableName: string,
  table: TableConfig,
  auth: AuthContext | null,
  privileged: boolean,
  mode: 'list' | 'search',
  expansion: readonly PrimaryExpansion[],
): Promise<Response> {
  const cursorStore = resolved.store.responseCursors;
  const bounded = await prepareBoundedQuery(Object.fromEntries(new URL(c.req.url).searchParams), tableName, cursorStore, {
    search: mode === 'search',
  });
  const options = parsePrimaryQuery(bounded.params, mode);
  const search = options.search?.trim();
  if (mode === 'search' && !search) throw new FlareBaseError(400, 'A non-empty search term is required.');
  const query = await withTableStorageErrors(() => resolved.store.query(tableName, search));
  const pagination = options.pagination ?? {};
  const keyset = pagination.after !== undefined || pagination.before !== undefined;
  const direction = pagination.before !== undefined ? 'desc' : 'asc';
  // Use record order for default search paging, not relevance over the full index.
  if (mode === 'search' && !options.sort?.length) options.sort = [{ field: 'id', direction }];
  const idOrder = !options.sort?.length || (options.sort.length === 1
    && options.sort[0].field === 'id' && options.sort[0].direction.toLowerCase() === direction);
  if (keyset && (!idOrder || (pagination.after !== undefined && pagination.before !== undefined))) {
    throw new FlareBaseError(400, `Use one cursor with sort=id:${direction} for keyset pagination.`);
  }

  const perPage = Math.min(pagination.limit ?? pagination.perPage ?? 100, 1_000);
  const page = pagination.page ?? 1;
  const offset = keyset ? 0 : pagination.offset ?? ((page - 1) * perPage);
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger(offset)) {
    throw new FlareBaseError(400, 'Page and offset must be safe integers.');
  }
  const rule = primaryReadRule(table, privileged);
  const includeTotal = options.includeTotal === true && !keyset;
  let rows: DatabaseRecord[] = [];
  let hasMore = false;
  let total: number | null = null;
  if (rule && (perPage || includeTotal)) {
    let visibleCount = 0;
    for await (const row of authorizedPrimaryRows(query, table, auth, rule, options)) {
      const index = visibleCount++;
      if (index < offset || perPage === 0) continue;
      if (rows.length < perPage) {
        rows.push(row);
      } else if (!includeTotal) {
        hasMore = true;
        break;
      }
    }
    if (includeTotal) total = visibleCount;
  } else if (!rule) {
    if (perPage) {
      const candidates = await withTableStorageErrors(() =>
        query.read({
          ...options,
          pagination: {
            ...options.pagination,
            limit: perPage,
            lookahead: !includeTotal,
          },
        }),
      );
      hasMore = candidates.length > perPage;
      rows = candidates
        .slice(0, perPage)
        .map(row => normalizeRow(stripInternalFields(row), table));
    }
    if (includeTotal) total = await withTableStorageErrors(() => query.count(options));
  }

  if (total !== null) hasMore = offset + rows.length < total && perPage > 0;
  const ids = rows.map(row => String(row.id ?? ''));
  const enrich = getTableHooks(table)?.onEnrich;
  const hookCtx = enrich ? buildHookCtx(c.env, requireRequestBackground(c), resolved.tables, buildHookCaller(c, privileged)) : undefined;
  const expanded = await materializePrimaryExpansion(resolved.store, rows, expansion, options.fields, auth);
  const items: DatabaseRecord[] = [];
  for (const row of rows) {
    const relations = expanded.size ? expandedRelationFields(row, expanded) : undefined;
    let output = row;
    if (enrich && hookCtx) {
      try {
        const extra = await enrich(auth, row, hookCtx);
        if (extra && typeof extra === 'object') output = { ...row, ...extra };
      } catch (err) {
        console.error(`[FlareBase] onEnrich hook error for table "${tableName}":`, err);
      }
    }
    items.push(projectPrimaryRow(relations ? { ...output, ...relations } : output, options.fields));
  }

  if (bounded.maxResponseBytes !== undefined) {
    return buildBoundedPageResponse({
      maxResponseBytes: bounded.maxResponseBytes,
      tableName,
      items,
      cursorRecordIds: ids,
      total,
      perPage,
      sourceHasMore: hasMore,
      cursorStore,
    });
  }
  return c.json({ items, total, hasMore, cursor: hasMore && idOrder ? ids.at(-1) ?? null : null, page, perPage });
}

// ─── GET ───

async function handleGet(
  c: Context<HonoEnv>,
  resolved: ResolvedTableStorage,
  tableName: string,
  tableConfig: TableConfig,
  id: string,
  auth: AuthContext | null,
  isServiceKey: boolean,
  release: boolean,
  expansion: readonly PrimaryExpansion[],
): Promise<Response> {
  const fieldsParam = new URL(c.req.url).searchParams.get('fields');
  const fields = fieldsParam ? fieldsParam.split(',').map(f => f.trim()) : undefined;

  const stored = await withTableStorageErrors(() => resolved.store.readRecord(tableName, id));
  if (!stored) {
    return c.json({ code: 404, message: `Record '${id}' not found in '${tableName}'.` }, 404);
  }

  const row = normalizeRow(stripInternalFields(stored), tableConfig);

  // Check read rule
  const tableAccess = getTableAccess(tableConfig);
  const tableHooks = getTableHooks(tableConfig);
  if (!isServiceKey) {
    const rule = tableAccess?.read;
    if (!(await evaluatePrimaryTableRule(rule, release, 'read', auth, row))) {
      return c.json({ code: 403, message: d1RuleRejectedMessage(tableName, 'read', id) }, 403);
    }
  }

  // Primary reads authorize the entire row, even when projecting fewer fields.
  const expanded = await materializePrimaryExpansion(resolved.store, [row], expansion, fields, auth);
  const relations = expanded.size ? expandedRelationFields(row, expanded) : undefined;
  const respond = (output: Record<string, unknown>) => c.json(
    projectPrimaryRow(relations ? { ...output, ...relations } : output, fields),
  );
  if (tableHooks?.onEnrich) {
    const hookCtx = buildHookCtx(c.env, requireRequestBackground(c), resolved.tables, buildHookCaller(c, isServiceKey));
    try {
      const enriched = await tableHooks.onEnrich(auth, row, hookCtx);
      if (enriched && typeof enriched === 'object') return respond({ ...row, ...enriched });
    } catch (err) {
      console.error(`[FlareBase] onEnrich hook error for table "${tableName}":`, err);
    }
  }

  return respond(row);
}

// ─── INSERT ───

function validatePrimaryRecordId(id: unknown): void {
  if (id === 'count' || id === 'search') {
    throw new FlareBaseError(400, 'Record IDs "count" and "search" are reserved.');
  }
  if (typeof id === 'string' && id.includes(':')) {
    throw new FlareBaseError(400, 'Record IDs cannot contain a colon.');
  }
}

async function preparePrimaryInsert(
  table: TableConfig,
  auth: AuthContext | null,
  request: DatabaseRecord,
  hookCtx: HookCtx,
): Promise<DatabaseRecord> {
  const validate = (values: DatabaseRecord) => {
    const result = validateInsert(values, table.schema);
    if (!result.valid) throw new FlareBaseError(400, summarizeValidationErrors(result.errors));
    if (values.id !== undefined && (typeof values.id !== 'string' || !values.id)) {
      throw new FlareBaseError(400, 'Record IDs must be non-empty strings.');
    }
    validatePrimaryRecordId(values.id);
  };
  validate(request);
  const schema = buildEffectiveSchema(table.schema);
  const now = new Date().toISOString();
  let body = { ...request, id: request.id ?? generateId() };
  const defaults = Object.entries(schema)
    .filter(([field, definition]) => !Object.hasOwn(body, field) && definition.default !== undefined)
    .map(([field, definition]) => [field, definition.default]);
  body = {
    ...Object.fromEntries(defaults),
    ...body,
    ...(schema.createdAt ? { createdAt: now } : {}),
    ...(schema.updatedAt ? { updatedAt: now } : {}),
  };
  try {
    const transformed = await getTableHooks(table)?.beforeInsert?.(auth, body, hookCtx);
    if (transformed) body = { ...body, ...transformed };
  } catch (error) {
    throw hookRejectedError(error, 'Insert rejected by beforeInsert hook.');
  }
  validate(body);
  if (typeof body.id !== 'string' || !Object.hasOwn(schema, 'id')) {
    throw new FlareBaseError(400, 'The table must have a string record ID.');
  }
  const data = Object.fromEntries(Object.entries(body).filter(([key]) => Object.hasOwn(schema, key)));
  serializeJsonFields(data, schema);
  return data;
}

async function handleInsert(
  c: Context<HonoEnv>,
  resolved: ResolvedTableStorage,
  tableName: string,
  tableConfig: TableConfig,
  auth: AuthContext | null,
  isServiceKey: boolean,
  release: boolean,
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return c.json({ code: 400, message: invalidD1BodyMessage(`inserting into table '${tableName}'`) }, 400);
  }

  // Check insert rule
  const tableAccess = getTableAccess(tableConfig);
  const tableHooks = getTableHooks(tableConfig);
  if (!isServiceKey) {
    const rule = tableAccess?.insert;
    if (!(await evaluatePrimaryTableRule(rule, release, 'insert', auth))) {
      return c.json({ code: 403, message: d1RuleRejectedMessage(tableName, 'insert') }, 403);
    }
  }
  const store = resolved.store;
  const hookCtx = buildHookCtx(c.env, requireRequestBackground(c), resolved.tables, buildHookCaller(c, isServiceKey));
  const data = await preparePrimaryInsert(tableConfig, auth, body, hookCtx);
  const committed = await withTableStorageErrors(() => store.insertRecord(tableName, data));
  const inserted = normalizeRow(stripInternalFields(committed), tableConfig);
  const hook = tableHooks?.afterInsert;
  if (hook) runPrimaryAfterWrite(hookCtx, tableName, () => hook(inserted, hookCtx));
  schedulePrimaryWriteEffects(c, tableName, [{ type: 'added', docId: String(inserted.id), data: inserted }]);
  return c.json(inserted, 201);
}

// ─── UPDATE ───

function buildPrimaryPatch(body: DatabaseRecord, table: TableConfig): DatabasePatch {
  const schema = buildEffectiveSchema(table.schema);
  const patch: DatabasePatch = Object.create(null);
  for (const [key, value] of Object.entries(body)) {
    if (key === 'id' || key === 'createdAt' || key === 'updatedAt' || !Object.hasOwn(schema, key)) continue;
    const field = schema[key];
    if (value && typeof value === 'object' && '$op' in value) {
      if (value.$op === 'deleteField') {
        patch[key] = { kind: 'unset' };
      } else if (value.$op === 'increment' && field.type === 'number'
        && 'value' in value && typeof value.value === 'number' && Number.isFinite(value.value)) {
        patch[key] = { kind: 'increment', value: value.value };
      } else {
        throw new FlareBaseError(400, `Invalid field operator for '${key}'.`);
      }
    } else {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new FlareBaseError(400, `Field '${key}' requires a finite number.`);
      }
      patch[key] = { kind: 'set', value: field.type === 'json' && value != null ? JSON.stringify(value)
        : field.type === 'boolean' && typeof value === 'boolean' ? Number(value)
          : value };
    }
  }
  if (Object.keys(patch).length && schema.updatedAt) {
    patch.updatedAt = { kind: 'set', value: new Date().toISOString() };
  }
  // Updates reserve two bindings for the row ID and the single snapshot parameter.
  if (Object.values(patch).filter(change => change.kind !== 'unset').length > 98) {
    throw new FlareBaseError(400, 'Update changes too many fields in a single record.');
  }
  return patch;
}

function assertPrimaryUpdate(data: DatabaseRecord, table: TableConfig): void {
  const validation = validateUpdate(data, table.schema);
  if (!validation.valid) throw new FlareBaseError(400, summarizeValidationErrors(validation.errors));
}

type ExistingPrimaryMutation = Exclude<DatabaseMutation, { kind: 'insert' }>;

async function preparePrimaryExistingMutation(
  table: TableConfig,
  auth: AuthContext | null,
  operation: 'update' | 'delete',
  id: string,
  expected: DatabaseRecord,
  before: DatabaseRecord,
  body: DatabaseRecord,
  hookCtx: HookCtx,
): Promise<ExistingPrimaryMutation> {
  const hooks = getTableHooks(table);
  try {
    if (operation === 'update') {
      const change = await hooks?.beforeUpdate?.(auth, before, body, hookCtx);
      if (change) body = { ...body, ...change };
    } else {
      await hooks?.beforeDelete?.(auth, before, hookCtx);
    }
  } catch (error) {
    throw hookRejectedError(error, `${operation} rejected by table hook.`);
  }
  if (operation === 'delete') return { kind: 'delete', id, expected };
  assertPrimaryUpdate(body, table);
  return { kind: 'update', id, expected, patch: buildPrimaryPatch(body, table) };
}

async function handlePrimaryExistingWrite(
  c: Context<HonoEnv>,
  resolved: ResolvedTableStorage,
  tableName: string,
  table: TableConfig,
  { kind: operation, id }: { kind: 'update' | 'delete'; id: string },
  auth: AuthContext | null,
  privileged: boolean,
  release: boolean,
): Promise<Response> {
  const store = resolved.store;
  validatePrimaryRecordId(id);
  let body: DatabaseRecord = {};
  if (operation === 'update') {
    const message = invalidD1BodyMessage(`updating table '${tableName}'`);
    let request: unknown;
    try {
      request = await c.req.json();
    } catch {
      throw new FlareBaseError(400, message);
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new FlareBaseError(400, message);
    }
    body = request as DatabaseRecord;
    assertPrimaryUpdate(body, table);
  }

  const expected = await withTableStorageErrors(() => store.readRecord(tableName, id));
  if (!expected) return c.json({ code: 404, message: `Record '${id}' not found in '${tableName}'.` }, 404);
  const before = normalizeRow(stripInternalFields(expected), table);
  const rule = getTableAccess(table)?.[operation];
  if (!privileged && !(await evaluatePrimaryTableRule(rule, release, operation, auth, before))) {
    return c.json({ code: 403, message: d1RuleRejectedMessage(tableName, operation, id) }, 403);
  }
  const hooks = getTableHooks(table);
  const hookCtx = buildHookCtx(c.env, requireRequestBackground(c), resolved.tables, buildHookCaller(c, privileged));
  const command = await preparePrimaryExistingMutation(table, auth, operation, id, expected, before, body, hookCtx);

  const conflict = () => new FlareBaseError(409, 'Record changed after authorization. Read again and retry.');
  if (command.kind === 'delete') {
    const deleted = await withTableStorageErrors(() => store.deleteRecord(tableName, id, expected));
    if (!deleted) throw conflict();
    const hook = hooks?.afterDelete;
    if (hook) runPrimaryAfterWrite(hookCtx, tableName, () => hook(before, hookCtx));
    schedulePrimaryWriteEffects(c, tableName, [{ type: 'removed', docId: id, data: normalizeRow(stripInternalFields(deleted), table) }]);
    return c.json({ deleted: true });
  }

  const { patch } = command;
  const updated = await withTableStorageErrors(() => store.updateRecord(tableName, id, expected, patch));
  if (!updated) throw conflict();
  const after = normalizeRow(stripInternalFields(updated), table);
  const hook = hooks?.afterUpdate;
  if (Object.keys(patch).length) {
    if (hook) runPrimaryAfterWrite(hookCtx, tableName, () => hook(before, after, hookCtx));
    schedulePrimaryWriteEffects(c, tableName, [{
      type: 'modified', docId: id, data: after, before: normalizeRow(stripInternalFields(expected), table),
    }]);
  }
  return c.json(after);
}

function runPrimaryAfterWrite(ctx: HookCtx, table: string, run: () => void | Promise<void>): void {
  ctx.waitUntil(Promise.resolve().then(run).catch((error) => {
    console.error(`[FlareBase] Post-commit hook failed for table "${table}":`, error);
  }));
}

type PrimaryCommittedChange = FlatLiveChange;

function schedulePrimaryWriteEffects(
  c: Context<HonoEnv>,
  table: string,
  changes: readonly PrimaryCommittedChange[],
  batch = false,
): void {
  if (!changes.length) return;
  if (c.env.DATABASE_LIVE) {
    scheduleDbLive(requireRequestBackground(c), emitFlatLiveChanges(c.env, table, changes, batch), `emit DB changes for "${table}"`);
  }
  const depth = (c.get('dbTriggerDepth' as never) as number | undefined) ?? 0;
  if (depth >= 8) {
    console.warn(`[FlareBase] DB trigger depth exceeded for table "${table}".`);
    return;
  }
  const items = changes.map((change): DbTriggerBatchItem => {
    switch (change.type) {
      case 'added': return { table, event: 'insert', data: { after: change.data } };
      case 'modified': return { table, event: 'update', data: { before: change.before, after: change.data } };
      case 'removed': return { table, event: 'delete', data: { before: change.data } };
    }
  });
  requireRequestBackground(c).waitUntil(executeDbTriggerBatch(items, {

    config: parseConfig(c.env),

    env: c.env,
    executionCtx: requireRequestBackground(c),
    dbTriggerDepth: depth + 1,
  }));
}

async function handlePrimaryUpsert(
  c: Context<HonoEnv>,
  resolved: ResolvedTableStorage,
  tableName: string,
  table: TableConfig,
  auth: AuthContext | null,
  operation: Extract<PrimaryTableOperation, { kind: 'insert' | 'batch' }>,
  target: string,
): Promise<Response> {
  const field = Object.hasOwn(table.schema ?? {}, target) ? table.schema![target] : undefined;
  if (target !== 'id' && (!field || !field.unique || field.type === 'json' || target === 'createdAt' || target === 'updatedAt')) {
    throw new FlareBaseError(400, 'The conflict target must be id or a unique scalar field.');
  }
  let inputs: unknown[];
  if (operation.kind === 'batch') {
    const { inserts, updates, deletes } = operation.input;
    if (!inserts?.length || updates !== undefined || deletes !== undefined || inserts.length > PRIMARY_BATCH_MAX_RECORDS) {
      throw new FlareBaseError(400, 'Upsert batches require only inserts, with 1 to 100 records.');
    }
    inputs = inserts;
  } else {
    try {
      inputs = [await c.req.json()];
    } catch {
      throw new FlareBaseError(400, 'A record object is required for upsert.');
    }
  }
  const store = resolved.store;
  const hooks = getTableHooks(table);
  const ctx = buildHookCtx(c.env, requireRequestBackground(c), resolved.tables, buildHookCaller(c, true));
  const keys = new Set<string | number>();
  const ids = new Set<string>();
  const prepared: PreparedPrimaryMutation[] = [];
  const bytes = new TextEncoder();
  let dataBytes = 0;
  for (const input of inputs) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new FlareBaseError(400, 'A record object is required for upsert.');
    }
    const body = input as DatabaseRecord;
    if (body.id !== undefined && (typeof body.id !== 'string' || !body.id)) {
      throw new FlareBaseError(400, 'Record IDs must be non-empty strings.');
    }
    validatePrimaryRecordId(body.id);
    const value = Object.hasOwn(body, target) ? body[target] : undefined;
    const key = typeof value === 'boolean' ? Number(value) : value;
    if (target !== 'id') {
      if (typeof key !== 'string' && (typeof key !== 'number' || !Number.isFinite(key))) {
        throw new FlareBaseError(400, 'Upsert requires a non-null scalar conflict target value.');
      }
      assertPrimaryUpdate({ [target]: value }, table);
    }
    if (typeof key === 'string' || typeof key === 'number') {
      if (keys.has(key)) throw new FlareBaseError(400, 'Conflict target values cannot repeat within a batch.');
      keys.add(key);
    }
    const expected = target === 'id'
      ? typeof value === 'string' ? await withTableStorageErrors(() => store.readRecord(tableName, value)) : null
      : (await withTableStorageErrors(() => store.readEqualRecords(tableName, { [target]: key }, 1)))[0] ?? null;
    let entry: PreparedPrimaryMutation;
    if (expected) {
      const id = expected.id;
      if (typeof id !== 'string') throw new FlareBaseError(500, 'Upsert requires string record IDs.');
      validatePrimaryRecordId(id);
      if (body.id !== undefined && body.id !== id) {
        throw new FlareBaseError(409, 'The supplied ID does not match the existing record.');
      }
      const data = { ...body };
      delete data.id;
      delete data[target];
      assertPrimaryUpdate(data, table);
      const before = normalizeRow(stripInternalFields(expected), table);
      const op = await preparePrimaryExistingMutation(table, auth, 'update', id, expected, before, data, ctx);
      if (op.kind !== 'update' || Object.hasOwn(op.patch, target)) {
        throw new FlareBaseError(400, 'An upsert hook cannot modify the conflict target.');
      }
      entry = { op, before };
    } else {
      const values = await preparePrimaryInsert(table, auth, body, ctx);
      if (key !== undefined && values[target] !== key) {
        throw new FlareBaseError(400, 'An upsert hook cannot modify the conflict target.');
      }
      entry = { op: { kind: 'insert', values } };
    }
    const id = entry.op.kind === 'insert' ? String(entry.op.values.id) : entry.op.id;
    if (ids.has(id)) throw new FlareBaseError(400, 'Record IDs cannot repeat within a batch.');
    ids.add(id);
    if (operation.kind === 'batch') {
      dataBytes += bytes.encode(JSON.stringify(entry.op)).byteLength;
      if (dataBytes > PRIMARY_BATCH_MAX_DATA_BYTES) {
        throw new FlareBaseError(400, 'Batch data exceeds 8 MiB. Reduce the batch size.');
      }
    }
    prepared.push(entry);
  }
  // A race on an absent key fails on the unique constraint. Existing rows are
  // guarded by their pre-write snapshots. Neither case switches hook branches.
  const committed = await withTableStorageErrors(async () => {
    try {
      return await store.commitBatch(tableName, prepared.map(({ op }) => op));
    } catch (error) {
      if (error instanceof DatabaseWriteConflict) {
        throw new FlareBaseError(409, 'A record changed during upsert. No upsert changes were committed.');
      }
      throw error;
    }
  });
  const changes: PrimaryCommittedChange[] = [];
  const results = prepared.map(({ op, before }, index) => {
    const item = normalizeRow(stripInternalFields(committed[index]), table);
    if (op.kind === 'insert') {
      if (hooks?.afterInsert) runPrimaryAfterWrite(ctx, tableName, () => hooks.afterInsert!(item, ctx));
      changes.push({ type: 'added', docId: String(item.id), data: item });
      return { item, action: 'inserted' as const };
    }
    if (op.kind === 'update' && Object.keys(op.patch).length) {
      if (hooks?.afterUpdate) runPrimaryAfterWrite(ctx, tableName, () => hooks.afterUpdate!(before!, item, ctx));
      changes.push({ type: 'modified', docId: op.id, before: normalizeRow(stripInternalFields(op.expected), table), data: item });
    }
    return { item, action: 'updated' as const };
  });
  schedulePrimaryWriteEffects(c, tableName, changes, operation.kind === 'batch');
  return operation.kind === 'batch' ? c.json({ results })
    : c.json(results[0], results[0].action === 'inserted' ? 201 : 200);
}

const PRIMARY_BATCH_READ_WINDOW = 16;

type PreparedPrimaryMutation = { op: DatabaseMutation; before?: DatabaseRecord };
type PrimaryWriteAuthority = { auth: AuthContext | null; privileged: boolean; release: boolean };

async function* filterBatchCandidates(
  store: BusinessTableStorage,
  tableName: string,
  input: PrimaryFilterBatchInput,
): AsyncGenerator<DatabaseRecord> {
  const options = parseQueryParams({
    filter: JSON.stringify(input.filter),
    ...(input.orFilter ? { orFilter: JSON.stringify(input.orFilter) } : {}),
  });
  const query = await withTableStorageErrors(() => store.query(tableName));
  let after: string | undefined;
  let scanned = 0;
  const deadline = Date.now() + PRIMARY_POLICY_SCAN_TIME_MS;
  const budgetExceeded = () => new FlareBaseError(
    503,
    'Could not evaluate every matching row within the mutation budget. Narrow the filters and retry.',
  );
  for (;;) {
    const rows = await withTableStorageErrors(() => query.read({
      ...options,
      pagination: { limit: PRIMARY_POLICY_SCAN_CHUNK, after },
    }));
    if (Date.now() >= deadline) throw budgetExceeded();
    for (const row of rows) {
      if (++scanned > PRIMARY_POLICY_SCAN_LIMIT) throw budgetExceeded();
      yield row;
      if (Date.now() >= deadline) throw budgetExceeded();
    }
    if (rows.length < PRIMARY_POLICY_SCAN_CHUNK) return;
    const id = rows.at(-1)?.id;
    if (typeof id !== 'string' || !id || id === after) {
      throw new FlareBaseError(500, 'Could not advance filtered mutation scan.');
    }
    after = id;
  }
}

async function handlePrimaryBatch(
  c: Context<HonoEnv>,
  resolved: ResolvedTableStorage,
  tableName: string,
  table: TableConfig,
  { auth, privileged, release }: PrimaryWriteAuthority,
  operation: Extract<PrimaryTableOperation, { kind: 'batch' | 'batch-by-filter' }>,
): Promise<Response> {
  const store = resolved.store;
  const access = getTableAccess(table);
  const hooks = getTableHooks(table);
  const ctx = buildHookCtx(c.env, requireRequestBackground(c), resolved.tables, buildHookCaller(c, privileged));
  const prepared: PreparedPrimaryMutation[] = [];
  const bytes = new TextEncoder();
  let dataBytes = 0;
  const measure = (value: unknown) => bytes.encode(JSON.stringify(value)).byteLength;
  const bound = (size: number) => {
    if (size > PRIMARY_BATCH_MAX_DATA_BYTES) {
      throw new FlareBaseError(400, 'Batch data exceeds 8 MiB. Narrow the filters or reduce the batch size.');
    }
  };
  function append(value: PreparedPrimaryMutation) {
    dataBytes += measure(value.op);
    bound(dataBytes);
    prepared.push(value);
  }
  async function allows(kind: 'update' | 'delete', row: DatabaseRecord) {
    const rule = access?.[kind];
    return privileged || evaluatePrimaryTableRule(rule, release, kind, auth, row);
  }

  if (operation.kind === 'batch-by-filter') {
    const { input: filterInput } = operation;
    const { action } = filterInput;
    const body = action === 'update' ? filterInput.update : {};
    if (action === 'update') assertPrimaryUpdate(body, table);
    if (!privileged && !mayEvaluatePrimaryTableRule(access?.[action], release)) return c.json({ processed: 0, succeeded: 0 });
    const allowed: Array<{ expected: DatabaseRecord; before: DatabaseRecord; id: string }> = [];
    let snapshotBytes = 0;
    for await (const expected of filterBatchCandidates(store, tableName, filterInput)) {
      const before = normalizeRow(stripInternalFields(expected), table);
      if (!(await allows(action, before))) continue;
      if (allowed.length === PRIMARY_BATCH_MAX_RECORDS) {
        throw new FlareBaseError(400, `More than ${PRIMARY_BATCH_MAX_RECORDS} authorized records match. Narrow the filters and retry.`);
      }
      const id = expected.id;
      if (typeof id !== 'string') throw new FlareBaseError(500, 'Filtered mutation requires string record IDs.');
      validatePrimaryRecordId(id);
      snapshotBytes += measure(expected);
      bound(snapshotBytes);
      allowed.push({ expected, before, id });
    }
    for (const { id, expected, before } of allowed) {
      const op = await preparePrimaryExistingMutation(table, auth, action, id, expected, before, structuredClone(body), ctx);
      append({ op, before });
    }
  } else {
    const { inserts = [], updates = [], deletes = [] } = operation.input;
    if (inserts.length + updates.length + deletes.length > PRIMARY_BATCH_MAX_RECORDS) {
      throw new FlareBaseError(400, `A batch accepts at most ${PRIMARY_BATCH_MAX_RECORDS} changes.`);
    }
    const inputIds = new Set<string>();
    const recordIdOnce = (id: string) => {
      validatePrimaryRecordId(id);
      if (inputIds.has(id)) throw new FlareBaseError(400, 'Record IDs cannot repeat within a batch.');
      inputIds.add(id);
    };
    const existing = [
      ...updates.map(({ id, data }) => ({ kind: 'update' as const, id, data })),
      ...deletes.map(id => ({ kind: 'delete' as const, id, data: {} })),
    ];
    for (const { id, kind, data } of existing) {
      recordIdOnce(id);
      if (kind === 'update') assertPrimaryUpdate(data, table);
      if (!privileged && !mayEvaluatePrimaryTableRule(access?.[kind], release)) {
        throw forbiddenError(d1RuleRejectedMessage(tableName, kind));
      }
    }
    for (const values of inserts) {
      if (typeof values.id === 'string') recordIdOnce(values.id);
    }
    if (inserts.length && !privileged && !(await evaluatePrimaryTableRule(access?.insert, release, 'insert', auth))) {
      throw forbiddenError(d1RuleRejectedMessage(tableName, 'insert'));
    }
    // Hook-transformed/generated IDs must also not collide with any other requested write.
    inputIds.clear();
    for (const { id } of existing) inputIds.add(id);
    for (const values of inserts) {
      const data = await preparePrimaryInsert(table, auth, values, ctx);
      recordIdOnce(data.id as string);
      append({ op: { kind: 'insert', values: data } });
    }
    for (let start = 0; start < existing.length; start += PRIMARY_BATCH_READ_WINDOW) {
      const group = existing.slice(start, start + PRIMARY_BATCH_READ_WINDOW);
      const found = await withTableStorageErrors(() => store.readRecords(tableName, group.map(item => item.id)));
      const records = new Map(found.map(row => [row.id, row]));
      for (const { id, kind, data } of group) {
        const expected = records.get(id);
        if (!expected) throw new FlareBaseError(404, `Record '${id}' not found in '${tableName}'.`);
        const before = normalizeRow(stripInternalFields(expected), table);
        if (!(await allows(kind, before))) throw forbiddenError(d1RuleRejectedMessage(tableName, kind, id));
        const op = await preparePrimaryExistingMutation(table, auth, kind, id, expected, before, data, ctx);
        append({ op, before });
      }
    }
  }

  const committed = prepared.length ? await withTableStorageErrors(async () => {
    try {
      return await store.commitBatch(tableName, prepared.map(({ op }) => op));
    } catch (error) {
      if (error instanceof DatabaseWriteConflict) {
        throw new FlareBaseError(409, 'A record changed after authorization. No batch changes were committed.');
      }
      throw error;
    }
  }) : [];
  const inserted: DatabaseRecord[] = [];
  const updated: DatabaseRecord[] = [];
  const changes: PrimaryCommittedChange[] = [];
  let deleted = 0;
  for (const [index, { op, before }] of prepared.entries()) {
    const after = normalizeRow(stripInternalFields(committed[index]), table);
    if (op.kind === 'insert') {
      inserted.push(after);
      changes.push({ type: 'added', docId: String(after.id), data: after });
      if (hooks?.afterInsert) runPrimaryAfterWrite(ctx, tableName, () => hooks.afterInsert!(after, ctx));
    } else if (op.kind === 'update') {
      updated.push(after);
      if (Object.keys(op.patch).length) {
        changes.push({ type: 'modified', docId: op.id, data: after, before: normalizeRow(stripInternalFields(op.expected), table) });
        if (hooks?.afterUpdate) runPrimaryAfterWrite(ctx, tableName, () => hooks.afterUpdate!(before!, after, ctx));
      }
    } else {
      deleted++;
      changes.push({ type: 'removed', docId: op.id, data: after });
      if (hooks?.afterDelete) runPrimaryAfterWrite(ctx, tableName, () => hooks.afterDelete!(after, ctx));
    }
  }
  schedulePrimaryWriteEffects(c, tableName, changes, true);
  return operation.kind === 'batch-by-filter'
    ? c.json({ processed: committed.length, succeeded: committed.length })
    : c.json({ inserted, updated, deleted });
}

// ─── Catalog-scoped bulk import for authenticated admins ───

export async function importPrimaryD1Records(
  env: Env,
  tableName: string,
  records: Record<string, unknown>[],
  upsertMode: boolean,
): Promise<{ imported: number; errors: Array<{ row: number; message: string }> }> {
  const tables = resolveDatabaseTables(parseConfig(env));
  if (!Object.hasOwn(tables, tableName)) {
    throw new FlareBaseError(404, `Table '${tableName}' not found.`);
  }

  const database = resolveBusinessTableStorage(env, tables, tableName);
  const tableConfig = tables[tableName];
  if (tableConfig.storage !== 'do') {
    await database.schema.ensureReady();
  }
  const effectiveSchema = buildEffectiveSchema(tableConfig.schema);
  const now = new Date().toISOString();

  const values: DatabaseRecord[] = [];
  const errors: Array<{ row: number; message: string }> = [];

  for (let i = 0; i < records.length; i++) {
    const item = records[i];
    const validation = validateInsert(item, tableConfig.schema);
    if (!validation.valid) {
      errors.push({ row: i, message: Object.values(validation.errors).join('; ') });
      continue;
    }

    const id = item.id === undefined ? generateId() : item.id;
    try {
      if (typeof id !== 'string' || !id) throw new FlareBaseError(400, 'Record IDs must be non-empty strings.');
      validatePrimaryRecordId(id);
    } catch (error) {
      if (!(error instanceof FlareBaseError)) throw error;
      errors.push({ row: i, message: error.message });
      continue;
    }
    const record: Record<string, unknown> = { ...item, id };
    if (effectiveSchema.createdAt) record.createdAt = now;
    if (effectiveSchema.updatedAt) record.updatedAt = now;

    for (const [fname, field] of Object.entries(effectiveSchema)) {
      if (record[fname] === undefined && field.default !== undefined) {
        record[fname] = field.default;
      }
    }

    const data = Object.fromEntries(Object.entries(record).filter(([name]) => Object.hasOwn(effectiveSchema, name)));
    serializeJsonFields(data, effectiveSchema);

    values.push(data);
  }

  if (!values.length) return { imported: 0, errors };
  try {
    await withTableStorageErrors(() => database.importRecords(tableName, values, upsertMode));
    return { imported: values.length, errors };
  } catch (error) {
    if (error instanceof FlareBaseError && error.status < 500) {
      return { imported: 0, errors: [...errors, { row: -1, message: 'The import violated a table constraint; no records were written.' }] };
    }
    throw error;
  }
}
