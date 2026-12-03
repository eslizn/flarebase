/** Query builder and record references for the primary database. */
import type { GeneratedDbApi } from './generated/api-core.js';
import { serializeFieldOps } from './field-ops.js';
import { FlareBaseError } from './errors.js';
import type { IDatabaseLiveSubscriber, IDbChange, FilterMatchFn, Subscription } from './types.js';

/** Filter tuple: [field, operator, value] */
export type FilterTuple = [string, string, unknown];

/**
 * Query result — unified type for both offset and cursor pagination.
 *: SDK ListResult unification + cursor pagination support.
 *
 * Offset mode (default):  total/page/perPage are populated, hasMore/cursor are null.
 * Cursor mode (.after/.before): hasMore/cursor are populated, total/page/perPage are null.
 * Rules-filtered mode:    total is null, hasMore/cursor are populated.
 */
export interface ListResult<T> {
  items: T[];
  total: number | null;
  page: number | null;
  perPage: number | null;
  hasMore: boolean | null;
  cursor: string | null;
  /** Exact UTF-8 bytes of the serialized bounded response, including this field. */
  returnedBytes?: number;
  /** Expiry of the provider-owned keyset cursor returned by a bounded response. */
  cursorExpiresAt?: string;
  /** True when one item was too large to return and `cursor` resumes after it. */
  oversizedItem?: boolean;
}

/** Minimum legal maxResponseBytes value; reserves bounded continuation metadata. */
export const MIN_MAX_RESPONSE_BYTES = 512;
/** Prefix used only for provider-owned bounded keyset cursors. */
export const RESPONSE_CURSOR_PREFIX = '~flarebase-response-cursor-v1.';

/** Snapshot delivered by TableRef.onSnapshot() */
export interface TableSnapshot<T> {
  items: T[];
  changes: {
    added: T[];
    modified: T[];
    removed: T[];
  };
}

/** Upsert result */
export interface UpsertResult<T> {
  item: T;
  action: 'inserted' | 'updated';
}

/** Batch-by-filter result */
export interface BatchByFilterResult {
  totalProcessed: number;
  totalSucceeded: number;
  errors: Array<{ chunkIndex: number; chunkSize: number; error: FlareBaseError }>;
}

export type FlareBaseTableRecord = Record<string, unknown>;
export type FlareBaseTableMap = Record<string, FlareBaseTableRecord>;

/** Caller-supplied values for an insert request. This object is not the stored row. */
export type InsertInput<T> = Partial<T>;

/** The row materialized and returned by storage after an insert commits. */
export type CommittedRow<T> = T;

const warnedClientSideSnapshotFilters = new Set<string>();

function evaluateFilterCondition(
  fieldValue: unknown,
  operator: string,
  expected: unknown,
): boolean {
  switch (operator) {
    case '==':
      return fieldValue === expected;
    case '!=':
      return fieldValue !== expected;
    case '<':
      return (fieldValue as number) < (expected as number);
    case '>':
      return (fieldValue as number) > (expected as number);
    case '<=':
      return (fieldValue as number) <= (expected as number);
    case '>=':
      return (fieldValue as number) >= (expected as number);
    case 'contains':
      if (typeof fieldValue === 'string') return fieldValue.includes(expected as string);
      if (Array.isArray(fieldValue)) return fieldValue.includes(expected);
      return false;
    case 'contains-any':
      if (!Array.isArray(fieldValue) || !Array.isArray(expected)) return false;
      return expected.some((value) => fieldValue.includes(value));
    case 'in':
      return Array.isArray(expected) ? expected.includes(fieldValue) : false;
    case 'not in':
      return Array.isArray(expected) ? !expected.includes(fieldValue) : true;
    default:
      return false;
  }
}

function matchesAllFilters(
  data: Record<string, unknown>,
  filters: FilterTuple[],
  filterMatchFn?: FilterMatchFn,
): boolean {
  if (filters.length === 0) return true;
  if (filterMatchFn) {
    return filterMatchFn(data, filters);
  }
  return filters.every(([field, operator, value]) =>
    evaluateFilterCondition(data[field], operator, value),
  );
}

function matchesAnyFilter(
  data: Record<string, unknown>,
  filters: FilterTuple[],
  filterMatchFn?: FilterMatchFn,
): boolean {
  if (filters.length === 0) return true;
  if (filterMatchFn) {
    return filters.some((filter) => filterMatchFn(data, [filter]));
  }
  return filters.some(([field, operator, value]) =>
    evaluateFilterCondition(data[field], operator, value),
  );
}

function matchesSnapshotFilters(
  data: Record<string, unknown>,
  filters: FilterTuple[],
  orFilters: FilterTuple[],
  filterMatchFn?: FilterMatchFn,
): boolean {
  if (!matchesAllFilters(data, filters, filterMatchFn)) {
    return false;
  }
  if (orFilters.length === 0) {
    return true;
  }
  return matchesAnyFilter(data, orFilters, filterMatchFn);
}

function shouldWarnForClientSideSnapshotFilters(): boolean {
  if (typeof process === 'undefined' || !process.env) return false;
  return process.env.NODE_ENV !== 'production' && process.env.VITEST !== 'false';
}

// ─── Core dispatch helpers ───

/** Namespace-free table transport, shared by HTTP clients and trusted in-process runtimes. */
export interface FlatTableTransport {
  requestTable<T>(
    table: string,
    kind: 'list' | 'get' | 'count' | 'search' | 'insert' | 'update' | 'delete' | 'batch' | 'batch-by-filter',
    args?: { id?: string; query?: Record<string, string>; body?: unknown },
  ): Promise<T>;
}

type TableBackend = GeneratedDbApi | FlatTableTransport;
type TableOperation = Parameters<FlatTableTransport['requestTable']>[1];
type TableArguments = Parameters<FlatTableTransport['requestTable']>[2];

function dispatchTable<T>(core: TableBackend, table: string, operation: TableOperation, args: TableArguments = {}): Promise<T> {
  if ('requestTable' in core) return core.requestTable<T>(table, operation, args);
  const name = encodeURIComponent(table);
  const id = args.id !== undefined ? encodeURIComponent(args.id) : '';
  const query = args.query ?? {};
  switch (operation) {
    case 'list': return core.dbListRecords(name, query) as Promise<T>;
    case 'get': return core.dbGetRecord(name, id, query) as Promise<T>;
    case 'count': return core.dbCountRecords(name, query) as Promise<T>;
    case 'search': return core.dbSearchRecords(name, query) as Promise<T>;
    case 'insert': return core.dbInsertRecord(name, args.body, query) as Promise<T>;
    case 'update': return core.dbUpdateRecord(name, id, args.body) as Promise<T>;
    case 'delete': return core.dbDeleteRecord(name, id) as Promise<T>;
    case 'batch': return core.dbBatchRecords(name, args.body, query) as Promise<T>;
    case 'batch-by-filter': return core.dbBatchByFilter(name, args.body) as Promise<T>;
  }
}

// ─── DocRef ───

/**
 * Document reference for single-record operations.
 * Created via `client.table('posts').doc('post-1')`
 */
export class DocRef<T = Record<string, unknown>> {
  constructor(
    private core: TableBackend,
    private tableName: string,
    private id: string,
    private databaseLiveClient?: IDatabaseLiveSubscriber,
  ) {}

  /** Get a single record */
  async get(): Promise<T> {
    return dispatchTable<T>(this.core, this.tableName, 'get', { id: this.id });
  }

  /** Update a record (supports increment, deleteField) */
  async update(data: Partial<T>): Promise<T> {
    const serialized = serializeFieldOps(data as Record<string, unknown>);
    return dispatchTable<T>(this.core, this.tableName, 'update', { id: this.id, body: serialized });
  }

  /** Delete a record */
  async delete(): Promise<void> {
    await dispatchTable(this.core, this.tableName, 'delete', { id: this.id });
  }

  /**
   * Subscribe to database-live changes for this document.
   * Returns an unsubscribe function.
   *
   * @example
   * const unsub = client.table('posts').doc('post-1').onSnapshot((post) => {
   *   console.log('Post updated:', post);
   * });
   */
  onSnapshot(callback: (data: T | null, change: IDbChange<T>) => void): Subscription {
    if (!this.databaseLiveClient) {
      throw new FlareBaseError(
        500,
        'Database live subscriptions are unavailable on this client. Use @flarebase/web or pass a configured database-live subscriber.',
      );
    }

    const channel = `dblive:${this.tableName}:${this.id}`;
    return this.databaseLiveClient.onSnapshot<T>(channel, (change) => {
      callback(change.data as T | null, change);
    });
  }
}

// ─── TableRef ───

/**
 * Collection reference with query builder (immutable chaining).
 * Created via `client.table('posts')`
 *
 * @example
 * const result = await client.table('posts')
 *   .where('status', '==', 'published')
 *   .orderBy('createdAt', 'desc')
 *   .limit(20)
 *   .getList();
 */
export class TableRef<T = Record<string, unknown>> {
  private filters: FilterTuple[] = [];
  private orFilters: FilterTuple[] = []; //: OR conditions
  private sorts: [string, 'asc' | 'desc'][] = [];
  private limitValue?: number;
  private offsetValue?: number;
  private pageValue?: number;
  private includeTotalValue?: boolean;
  private maxResponseBytesValue?: number;
  private searchQuery?: string;
  private selectedFields?: string[];
  private afterCursor?: string;
  private beforeCursor?: string;

  constructor(
    private core: TableBackend,
    private name: string,
    private databaseLiveClient?: IDatabaseLiveSubscriber,
    private filterMatchFn?: FilterMatchFn,
  ) {}

  /** Create a clone with current state (for immutable chaining) */
  private clone(): TableRef<T> {
    const ref = new TableRef<T>(
      this.core,
      this.name,
      this.databaseLiveClient,
      this.filterMatchFn,
    );
    ref.filters = [...this.filters];
    ref.orFilters = [...this.orFilters];
    ref.sorts = [...this.sorts];
    ref.limitValue = this.limitValue;
    ref.offsetValue = this.offsetValue;
    ref.pageValue = this.pageValue;
    ref.includeTotalValue = this.includeTotalValue;
    ref.maxResponseBytesValue = this.maxResponseBytesValue;
    ref.searchQuery = this.searchQuery;
    ref.selectedFields = this.selectedFields ? [...this.selectedFields] : undefined;
    ref.afterCursor = this.afterCursor;
    ref.beforeCursor = this.beforeCursor;
    return ref;
  }

  /** Add a filter condition */
  where(field: string, operator: string, value: unknown): TableRef<T> {
    const ref = this.clone();
    ref.filters.push([field, operator, value]);
    return ref;
  }

  /**
   * Add OR conditions.
   * Conditions inside the builder are joined with OR.
   *
   * @example
   * client.table('posts')
   *   .where('createdAt', '>', '2025-01-01') // AND
   *   .or(q => q.where('status', '==', 'draft').where('status', '==', 'archived')) // OR
   *   .getList()
   */
  or(builder: (q: OrBuilder) => OrBuilder): TableRef<T> {
    const ref = this.clone();
    const orBuilder = new OrBuilder();
    builder(orBuilder);
    ref.orFilters = [...ref.orFilters, ...orBuilder.getFilters()];
    return ref;
  }

  /** Add sort order (supports multiple — chained calls accumulate) */
  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): TableRef<T> {
    const ref = this.clone();
    ref.sorts.push([field, direction]);
    return ref;
  }

  /** Set result limit */
  limit(n: number): TableRef<T> {
    const ref = this.clone();
    ref.limitValue = n;
    return ref;
  }

  /** Set result offset */
  offset(n: number): TableRef<T> {
    const ref = this.clone();
    ref.offsetValue = n;
    return ref;
  }

  /** Set page number for offset pagination (1-based) */
  page(n: number): TableRef<T> {
    const ref = this.clone();
    ref.pageValue = n;
    return ref;
  }

  /**
   * Choose whether list/search responses calculate the total matching count.
   * Exact totals are opt-in. Omission or false skips the COUNT and returns
   * `total: null`; pass true only when the numeric total is required.
   */
  includeTotal(include: boolean): TableRef<T> {
    if (typeof include !== 'boolean') {
      throw new FlareBaseError(400, 'includeTotal() requires a boolean.');
    }
    const ref = this.clone();
    ref.includeTotalValue = include;
    return ref;
  }

  /**
   * Bound the exact serialized UTF-8 list/search response size.
   *
   * Bounded queries use provider-owned keyset cursors and therefore require
   * id projection, id ordering, and cursor pagination rather than offsets.
   * Omitting this option preserves the existing response and read-only path.
   */
  maxResponseBytes(maxBytes: number): TableRef<T> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < MIN_MAX_RESPONSE_BYTES) {
      throw new FlareBaseError(
        400,
        `maxResponseBytes() requires a safe integer of at least ${MIN_MAX_RESPONSE_BYTES}.`,
      );
    }
    const ref = this.clone();
    ref.maxResponseBytesValue = maxBytes;
    return ref;
  }

  /** Set full-text search query */
  search(query: string): TableRef<T> {
    const ref = this.clone();
    ref.searchQuery = query;
    return ref;
  }

  /**
   * Return only the selected fields from list/search queries.
   *
   * @example
   * const summaries = await client.table<Post>('posts')
   *   .select('id', 'title')
   *   .getList();
   */
  select<K extends Extract<keyof T, string>>(...fields: K[]): TableRef<Pick<T, K>> {
    const normalized = Array.from(new Set(fields.map((field) => field.trim())));
    if (normalized.length === 0 || normalized.some((field) => !field || field.includes(','))) {
      throw new FlareBaseError(400, 'select() requires one or more valid field names.');
    }
    const ref = this.clone();
    ref.selectedFields = normalized;
    return ref as unknown as TableRef<Pick<T, K>>;
  }

  /**
   * Set cursor for forward pagination.
   * Fetches records with id > cursor. Mutually exclusive with page()/offset().
   */
  after(cursor: string): TableRef<T> {
    const ref = this.clone();
    ref.afterCursor = cursor;
    ref.beforeCursor = undefined;
    return ref;
  }

  /**
   * Set cursor for backward pagination.
   * Fetches records with id < cursor. Mutually exclusive with page()/offset().
   */
  before(cursor: string): TableRef<T> {
    const ref = this.clone();
    ref.beforeCursor = cursor;
    ref.afterCursor = undefined;
    return ref;
  }

  /** Build query parameters from current state */
  private buildQueryParams(): Record<string, string> {
    //: offset/cursor mutual exclusion
    const hasCursor = this.afterCursor !== undefined || this.beforeCursor !== undefined;
    const hasOffset = this.offsetValue !== undefined || this.pageValue !== undefined;
    if (hasCursor && hasOffset) {
      throw new FlareBaseError(
        400,
        'Cannot use page()/offset() with after()/before(). Choose either offset pagination or cursor pagination for this query.',
      );
    }

    if (this.maxResponseBytesValue !== undefined) {
      if (hasOffset) {
        throw new FlareBaseError(
          400,
          'maxResponseBytes() requires keyset pagination; page() and offset() are not supported.',
        );
      }
      if (this.selectedFields && !this.selectedFields.includes('id')) {
        throw new FlareBaseError(
          400,
          'maxResponseBytes() projections must include id so the provider can resume by keyset.',
        );
      }
      const expectedDirection = this.beforeCursor !== undefined ? 'desc' : 'asc';
      if (
        this.sorts.length > 1
        || (this.sorts.length === 1
          && (this.sorts[0]![0] !== 'id' || this.sorts[0]![1] !== expectedDirection))
      ) {
        throw new FlareBaseError(
          400,
          `maxResponseBytes() requires orderBy('id', '${expectedDirection}') for stable keyset continuation.`,
        );
      }
    }

    const query: Record<string, string> = {};
    if (this.filters.length > 0) {
      query.filter = JSON.stringify(this.filters);
    }
    if (this.orFilters.length > 0) {
      query.orFilter = JSON.stringify(this.orFilters);
    }
    if (this.sorts.length > 0) {
      query.sort = this.sorts.map(([f, d]) => `${f}:${d}`).join(',');
    } else if (this.maxResponseBytesValue !== undefined && this.searchQuery) {
      query.sort = this.beforeCursor !== undefined ? 'id:desc' : 'id:asc';
    }
    if (this.selectedFields?.length) {
      query.fields = this.selectedFields.join(',');
    }
    if (this.limitValue !== undefined) {
      query.limit = String(this.limitValue);
    }
    if (this.pageValue !== undefined) {
      query.page = String(this.pageValue);
    }
    if (this.includeTotalValue !== undefined) {
      query.includeTotal = String(this.includeTotalValue);
    }
    if (this.maxResponseBytesValue !== undefined) {
      query.maxResponseBytes = String(this.maxResponseBytesValue);
    }
    if (this.offsetValue !== undefined) {
      query.offset = String(this.offsetValue);
    }
    if (this.afterCursor !== undefined) {
      query[this.afterCursor.startsWith(RESPONSE_CURSOR_PREFIX) ? 'responseAfter' : 'after'] = this.afterCursor;
    }
    if (this.beforeCursor !== undefined) {
      query[this.beforeCursor.startsWith(RESPONSE_CURSOR_PREFIX) ? 'responseBefore' : 'before'] = this.beforeCursor;
    }
    return query;
  }

  /** Get a document reference for single-record operations */
  doc(id: string): DocRef<T> {
    return new DocRef<T>(this.core, this.name, id, this.databaseLiveClient);
  }

  // ─── CRUD Methods ───

  /**
   * List records with filters, sorting, and pagination.
   * Parses server response into unified ListResult with both offset and cursor fields.
   */
  async getList(): Promise<ListResult<T>> {
    const query = this.buildQueryParams();
    if (this.searchQuery) query.search = this.searchQuery;
    const data = await dispatchTable<Record<string, unknown>>(this.core, this.name, this.searchQuery ? 'search' : 'list', { query });
    return {
      items: (data.items ?? []) as T[],
      total: data.total !== undefined ? (data.total as number | null) : null,
      page: data.page !== undefined ? (data.page as number) : null,
      perPage: data.perPage !== undefined ? (data.perPage as number) : null,
      hasMore: data.hasMore !== undefined ? (data.hasMore as boolean) : null,
      cursor: data.cursor !== undefined ? (data.cursor as string) : null,
      ...(data.returnedBytes !== undefined ? { returnedBytes: data.returnedBytes as number } : {}),
      ...(data.cursorExpiresAt !== undefined
        ? { cursorExpiresAt: data.cursorExpiresAt as string }
        : {}),
      ...(data.oversizedItem !== undefined
        ? { oversizedItem: data.oversizedItem as boolean }
        : {}),
    };
  }

  /** Get a single record by ID. Use getList() for listing records. */
  async getOne(id: string): Promise<T> {
    return dispatchTable<T>(this.core, this.name, 'get', { id });
  }

  /**
   * Get the first record matching the current query conditions.
   * Returns null if no records match.
   *
   * @example
   * const user = await client.table('users')
   *   .where('email', '==', 'june@example.com')
   *   .getFirst();
   */
  async getFirst(): Promise<T | null> {
    const result = await this.limit(1).getList();
    return result.items[0] ?? null;
  }

  /**
   * Insert a new record and return the committed row materialized by storage.
   * The input is request data only; use the return value as canonical state.
   */
  async insert(data: InsertInput<T>): Promise<CommittedRow<T>> {
    return dispatchTable<T>(this.core, this.name, 'insert', { body: data });
  }

  /** Update a record by ID (supports increment, deleteField) */
  async update(id: string, data: Partial<T>): Promise<T> {
    const serialized = serializeFieldOps(data as Record<string, unknown>);
    return dispatchTable<T>(this.core, this.name, 'update', { id, body: serialized });
  }

  /** Delete a record by ID */
  async delete(id: string): Promise<void> {
    await dispatchTable(this.core, this.name, 'delete', { id });
  }

  // ─── Special Methods ───

  /** Insert or update using trusted server credentials or a table-write Service Key. */
  async upsert(
    data: Partial<T>,
    options?: { conflictTarget?: string },
  ): Promise<UpsertResult<T>> {
    const query = { upsert: 'true', ...(options?.conflictTarget === undefined ? {} : { conflictTarget: options.conflictTarget }) };
    return dispatchTable<UpsertResult<T>>(this.core, this.name, 'insert', { body: data, query });
  }

  /** Commit one atomic upsert batch and return rows in input order. */
  async upsertMany(items: Array<Partial<T>>, options?: { conflictTarget?: string }): Promise<T[]> {
    if (!items.length) return [];
    const query = { upsert: 'true', ...(options?.conflictTarget === undefined ? {} : { conflictTarget: options.conflictTarget }) };
    const { results } = await dispatchTable<{ results: UpsertResult<T>[] }>(this.core, this.name, 'batch', { body: { inserts: items }, query });
    return results.map(result => result.item);
  }

  /** Count records matching filters */
  async count(): Promise<number> {
    const query = this.buildQueryParams();
    const result = await dispatchTable<{ total: number }>(this.core, this.name, 'count', { query });
    return result.total;
  }

  /** Insert one atomic batch. Oversized batches are rejected, never split. */
  async insertMany(items: Array<InsertInput<T>>): Promise<Array<CommittedRow<T>>> {
    if (items.length === 0) return [];
    const result = await dispatchTable<{ inserted: T[] }>(this.core, this.name, 'batch', { body: { inserts: items } });
    return result.inserted;
  }

  /**
   * Batch update matching records.
   * Commits one atomic request. Excess matches are rejected by the server.
   */
  async updateMany(data: Partial<T>): Promise<BatchByFilterResult> {
    const filter = this.filters;
    if (filter.length === 0) {
      throw new FlareBaseError(400, 'updateMany requires at least one where() filter');
    }

    const serialized = serializeFieldOps(data as Record<string, unknown>);
    return this.batchByFilter('update', filter, serialized);
  }

  /**
   * Batch delete matching records.
   * Commits one atomic request. Excess matches are rejected by the server.
   */
  async deleteMany(): Promise<BatchByFilterResult> {
    const filter = this.filters;
    if (filter.length === 0) {
      throw new FlareBaseError(400, 'deleteMany requires at least one where() filter');
    }

    return this.batchByFilter('delete', filter);
  }

  /** Internal: batch-by-filter calls */
  private async batchByFilter(
    action: 'update' | 'delete',
    filter: FilterTuple[],
    update?: Record<string, unknown>,
  ): Promise<BatchByFilterResult> {
    const result = await dispatchTable<{ processed: number; succeeded: number }>(this.core, this.name, 'batch-by-filter', {
      body: { action, filter, ...(this.orFilters.length ? { orFilter: this.orFilters } : {}), ...(update ? { update } : {}) },
    });
    return { totalProcessed: result.processed, totalSucceeded: result.succeeded, errors: [] };
  }

  // ─── Database Live ───

  /**
   * Subscribe to table changes via database-live.
   * By default, filtered subscriptions use server-side filtering for where()/or() conditions.
   * Pass `{ serverFilter: false }` to force client-side filtering instead.
   * Returns an unsubscribe function.
   *
   * @example
   * // Server-side filtering (default for filtered subscriptions)
   * const unsub = client.table('posts')
   *   .where('status', '==', 'published')
   *   .onSnapshot((snapshot) => {
   *     console.log('Updated posts:', snapshot.items);
   *   });
   */
  onSnapshot(
    callback: (snapshot: TableSnapshot<T>) => void,
    options?: { serverFilter?: boolean },
  ): Subscription {
    if (!this.databaseLiveClient) {
      throw new FlareBaseError(
        500,
        'Database live subscriptions are unavailable on this client. Use @flarebase/web or pass a configured database-live subscriber.',
      );
    }

    const channel = `dblive:${this.name}`;
    const currentFilters = [...this.filters];
    const currentOrFilters = [...this.orFilters];
    const hasFilterConstraints = currentFilters.length > 0 || currentOrFilters.length > 0;
    const useServerFilter = hasFilterConstraints
      ? options?.serverFilter !== false
      : false;

    if (hasFilterConstraints && options?.serverFilter === false && shouldWarnForClientSideSnapshotFilters()) {
      const warningKey = this.name;
      if (!warnedClientSideSnapshotFilters.has(warningKey)) {
        warnedClientSideSnapshotFilters.add(warningKey);
        console.warn(
          `[FlareBase] ${warningKey} onSnapshot() is using client-side filtering. ` +
          'Remove { serverFilter: false } to use server-side filtering by default.',
        );
      }
    }

    // Accumulate state locally
    const items = new Map<string, T>();
    const pendingChanges: { added: T[]; modified: T[]; removed: T[] } = {
      added: [],
      modified: [],
      removed: [],
    };
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flush = () => {
      if (
        pendingChanges.added.length ||
        pendingChanges.modified.length ||
        pendingChanges.removed.length
      ) {
        callback({
          items: Array.from(items.values()),
          changes: { ...pendingChanges },
        });
        pendingChanges.added = [];
        pendingChanges.modified = [];
        pendingChanges.removed = [];
      }
      flushTimer = null;
    };

    const scheduleFlush = () => {
      if (!flushTimer) {
        flushTimer = setTimeout(flush, 0);
      }
    };

    return this.databaseLiveClient.onSnapshot<T>(
      channel,
      (change) => {
        const data = change.data as Record<string, unknown> | null;
        const docId = change.docId;
        const hadItem = items.has(docId);

        // Client-side filtering — always applied as safety net, even when server filter is active
        if (hasFilterConstraints) {
          if (change.changeType === 'removed') {
            if (!hadItem) return;
          } else if (
            !data ||
            !matchesSnapshotFilters(data, currentFilters, currentOrFilters, this.filterMatchFn)
          ) {
            if (hadItem) {
              const lastKnown = items.get(docId);
              items.delete(docId);
              pendingChanges.removed.push((data ?? lastKnown ?? { id: docId }) as T);
              scheduleFlush();
            }
            return;
          }
        }

        switch (change.changeType) {
          case 'added':
            if (data) items.set(docId, data as T);
            pendingChanges[hadItem ? 'modified' : 'added'].push(data as T);
            break;
          case 'modified':
            if (data) items.set(docId, data as T);
            pendingChanges[hadItem ? 'modified' : 'added'].push(data as T);
            break;
          case 'removed': {
            const lastKnown = items.get(docId);
            items.delete(docId);
            pendingChanges.removed.push((data ?? lastKnown ?? { id: docId }) as T);
            break;
          }
        }

        scheduleFlush();
      },
      undefined, // client-side filters (not used for server-side)
      useServerFilter ? currentFilters : undefined, // server-side filters
      useServerFilter ? currentOrFilters : undefined, // server-side OR filters
    );
  }

}

// ─── OrBuilder ───

/**
 * Builder for OR conditions.
 * Used with .or() method on TableRef.
 *
 * @example
 * client.table('posts')
 *   .or(q => q.where('status', '==', 'draft').where('authorId', '==', 'user-123'))
 *   .getList()
 */
export class OrBuilder {
  private filters: FilterTuple[] = [];

  where(field: string, operator: string, value: unknown): OrBuilder {
    this.filters.push([field, operator, value]);
    return this;
  }

  getFilters(): FilterTuple[] {
    return [...this.filters];
  }
}
