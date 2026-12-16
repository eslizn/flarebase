import type { FilterOperator, SortDirection, TableConfig } from '@flarebase/shared';

export type DatabaseRecord = Record<string, unknown>;

export type DatabasePatch = Record<string,
  | { kind: 'set'; value: unknown }
  | { kind: 'increment'; value: number }
  | { kind: 'unset' }
>;

export type DatabaseMutation =
  | { kind: 'insert'; values: DatabaseRecord }
  | { kind: 'update'; id: string; expected: DatabaseRecord; patch: DatabasePatch }
  | { kind: 'delete'; id: string; expected: DatabaseRecord };

export class DatabaseWriteConflict extends Error {
  constructor() {
    super('A record changed before the mutation could be committed.');
    this.name = 'DatabaseWriteConflict';
  }
}

export const DATABASE_MAX_OR_FILTERS = 5;

export type FilterTuple = [string, FilterOperator, unknown];

export interface SortOption {
  field: string;
  direction: SortDirection;
}

export interface PaginationOptions {
  limit?: number;
  offset?: number;
  after?: string;
  before?: string;
  page?: number;
  perPage?: number;
  lookahead?: boolean;
}

/** Query only for candidate selection. Consumers apply row rules before projection or totals. */
export interface DatabaseQueryOptions {
  filters?: FilterTuple[];
  orFilters?: FilterTuple[];
  sort?: SortOption[];
  pagination?: PaginationOptions;
}

export type DatabaseCatalog = Readonly<Record<string, Pick<TableConfig, 'schema' | 'fts' | 'indexes' | 'migrations' | 'storage'>>>;

export interface DatabaseQuery {
  read(options: DatabaseQueryOptions): Promise<DatabaseRecord[]>;
  /** Count all matching candidates; pagination and sort do not affect the count. */
  count(options: Pick<DatabaseQueryOptions, 'filters' | 'orFilters'>): Promise<number>;
}

export interface DatabaseRelatedResult {
  rows: DatabaseRecord[];
  total: number | null;
}

export type SearchRelatedWhere =
  | [field: string, op: '==' | 'in', value: unknown]
  | [field: string, op: 'is-not-true'];

export type SearchRelatedGroupMembership = {
  table: string;
  grantPrincipalField: string;
  membershipGroupField: string;
  whereAll: SearchRelatedWhere[];
};

export type SearchRelatedPrincipalBranch = {
  whereAll: SearchRelatedWhere[];
  groupMembership?: SearchRelatedGroupMembership;
};

export type SearchRelatedGrantSource = {
  table: string;
  ancestorField: string;
  whereAll: SearchRelatedWhere[];
  principalAny: SearchRelatedPrincipalBranch[];
};

export type SearchRelatedAncestry = {
  parentField: string;
  parentTypeField: string;
  stopParentType: string;
  maxDepth: number;
  whereAll: SearchRelatedWhere[];
  requiredAncestorIds?: string[];
  grantSource?: SearchRelatedGrantSource;
};

export type SearchRelatedRelation = {
  localField: string;
  table: string;
  whereAll: SearchRelatedWhere[];
  ancestry?: SearchRelatedAncestry;
};

export type SearchRelatedOrder =
  | [{ field: 'id'; direction: 'asc' }]
  | [
      { field: string; direction: 'asc' },
      { field: 'id'; direction: 'asc' },
    ];

export type SearchRelatedCursor = {
  values: string[];
};

export type SearchRelatedInput = {
  query: string;
  queryVariants?: string[];
  order: SearchRelatedOrder;
  after?: SearchRelatedCursor;
  limit: number;
  includeTotal: boolean;
  relation: SearchRelatedRelation;
};

export interface ResponseCursorRecord {
  token: string;
  tableName: string;
  recordId: string;
  expiresAt: number;
}

export interface ResponseCursorStore {
  ensureReady(): Promise<void>;
  findByToken(token: string): Promise<ResponseCursorRecord | null>;
  findByRecord(tableName: string, recordId: string): Promise<ResponseCursorRecord | null>;
  create(record: ResponseCursorRecord): Promise<'inserted' | 'token-conflict' | 'record-conflict'>;
  touch(token: string, expiresAt: number): Promise<void>;
  deleteByToken(token: string): Promise<void>;
  deleteExpired(now: number, limit: number): Promise<number>;
}

/** Schema for the configured catalog, including the trusted local editor operation. */
export interface TableSchema {
  ensureReady(): Promise<void>;
  findReferencingTable(table: string): string | undefined;
  /** Rename a configured table, or restore its original name after a rejected change. */
  renameTable(table: string, target: string, options?: { rollback?: boolean }): Promise<boolean>;
}

/** Table storage for the configured business catalog, independent of HTTP and access policy. */
export interface BusinessTableStorage {
  readonly schema: TableSchema;
  readonly responseCursors: ResponseCursorStore;
  readonly capabilities: { readonly search: boolean; readonly relations: boolean };
  /** Open an ordinary or indexed candidate scan without exposing SQL. */
  query(table: string, search?: string): Promise<DatabaseQuery>;
  /** The application validates the relation graph and controls access to this trusted operation. */
  searchRelated(table: string, input: SearchRelatedInput): Promise<DatabaseRelatedResult>;
  readRecordsByField(table: string, field: string, values: readonly (string | number)[]): Promise<DatabaseRecord[]>;
  /** Exact equality selection used by trusted table hooks; no implicit ordering. */
  readEqualRecords(table: string, criteria: DatabaseRecord, limit: number): Promise<DatabaseRecord[]>;
  /** Commit all rows in one admin import, optionally updating existing IDs. */
  importRecords(table: string, values: readonly DatabaseRecord[], upsert: boolean): Promise<void>;
  readRecord(table: string, id: string): Promise<DatabaseRecord | null>;
  readRecords(table: string, ids: readonly string[]): Promise<DatabaseRecord[]>;
  insertRecord(table: string, values: DatabaseRecord): Promise<DatabaseRecord>;
  /** Commit only if the stored row still matches the previously read snapshot; otherwise return null. */
  updateRecord(table: string, id: string, expected: DatabaseRecord, patch: DatabasePatch): Promise<DatabaseRecord | null>;
  deleteRecord(table: string, id: string, expected: DatabaseRecord): Promise<DatabaseRecord | null>;
  /** Commit every mutation or none. Return committed/deleted rows in mutation order. */
  commitBatch(table: string, mutations: readonly DatabaseMutation[]): Promise<DatabaseRecord[]>;
}
