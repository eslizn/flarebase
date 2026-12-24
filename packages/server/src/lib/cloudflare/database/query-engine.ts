/** Compile provider-neutral business queries to bound SQLite/D1 statements. */
import type { FilterOperator, SchemaField } from '@flarebase/shared';
import { FlareBaseError } from '@flarebase/shared';
import type { DatabaseQueryOptions, FilterTuple, PaginationOptions, SearchRelatedCursor, SearchRelatedOrder, SearchRelatedRelation, SearchRelatedWhere, SortOption } from './table-operations.js';
import { generateFTS5DDL, generateFTS5Triggers } from './schema-fts.js';

import { DATABASE_MAX_OR_FILTERS as MAX_OR_FILTERS } from './table-operations.js';

export interface SQLiteQueryOptions extends DatabaseQueryOptions {
  fields?: string[];
  search?: string;
}

export interface QueryResult {
  sql: string;
  params: unknown[];
  countSql?: string;
  countParams?: unknown[];
}

const SQLITE_TRIGRAM_MIN_CODE_POINTS = 3;

type SQLiteFtsArtifactType = 'table' | 'trigger';

function sqliteFtsArtifactContract(tableName: string): Array<{
  name: string;
  type: SQLiteFtsArtifactType;
  owner: string;
}> {
  return [
    { name: `${tableName}_fts`, type: 'table', owner: `${tableName}_fts` },
    { name: `${tableName}_ai`, type: 'trigger', owner: tableName },
    { name: `${tableName}_ad`, type: 'trigger', owner: tableName },
    { name: `${tableName}_au`, type: 'trigger', owner: tableName },
  ];
}

/**
 * Build an exact-name, eight-row-bounded FTS artifact health query.
 *
 * SQLite permits a trigger name to overlap a table/index/view name. Reading up
 * to two rows per reserved name is therefore required to detect a collision
 * instead of accidentally trusting whichever four rows the catalog returns.
 */
export function buildSqliteFtsArtifactQuery(tableName: string): {
  sql: string;
  params: string[];
} {
  const artifacts = sqliteFtsArtifactContract(tableName);
  return {
    sql: 'SELECT "type", "name", "tbl_name" AS "tableName", "sql" '
      + 'FROM "sqlite_master" WHERE "name" IN (?, ?, ?, ?) LIMIT 8',
    params: artifacts.map(({ name }) => name),
  };
}

function normalizeSqliteSchemaSql(sql: string): string {
  return sql
    .replace(/\bIF\s+NOT\s+EXISTS\b/gi, '')
    .replace(/;\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function expectedSqliteFtsArtifacts(
  tableName: string,
  fields: readonly string[],
): Map<string, string> {
  const ddls = [
    generateFTS5DDL(tableName, [...fields]),
    ...generateFTS5Triggers(tableName, [...fields]),
  ];
  return new Map(sqliteFtsArtifactContract(tableName).map((artifact, index) => [
    artifact.name,
    normalizeSqliteSchemaSql(ddls[index]!),
  ]));
}

export interface SQLiteFtsArtifactInspection {
  /** Every configured artifact exists with the desired definition. */
  healthy: boolean;
  /** Every present reserved-name object is provably generated for this table. */
  rebuildSafe: boolean;
}

/**
 * Distinguish a repairable managed definition from a reserved-name collision.
 * Field drift is repairable when the current FTS table and triggers all match
 * the generator for the physically observed field list. A wrong owner, wrong
 * kind, duplicate name, or modified/no-op body fails closed before any DROP.
 */
export function inspectSqliteFtsArtifacts(
  tableName: string,
  desiredFields: readonly string[],
  actualFields: readonly string[] | null,
  rows: Array<Record<string, unknown>>,
): SQLiteFtsArtifactInspection {
  const contract = sqliteFtsArtifactContract(tableName);
  const rowsByName = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const name = String(row.name ?? '');
    const matchingRows = rowsByName.get(name) ?? [];
    matchingRows.push(row);
    rowsByName.set(name, matchingRows);
  }

  const ftsTablePresent = (rowsByName.get(`${tableName}_fts`)?.length ?? 0) > 0;
  if (ftsTablePresent && actualFields === null) {
    return { healthy: false, rebuildSafe: false };
  }

  const ownershipFields = ftsTablePresent ? actualFields! : desiredFields;
  const ownershipSql = expectedSqliteFtsArtifacts(tableName, ownershipFields);
  const desiredSql = expectedSqliteFtsArtifacts(tableName, desiredFields);
  let rebuildSafe = true;
  let healthy = true;

  for (const artifact of contract) {
    const matchingRows = rowsByName.get(artifact.name) ?? [];
    if (matchingRows.length !== 1) {
      healthy = false;
      if (matchingRows.length > 1) rebuildSafe = false;
      continue;
    }

    const row = matchingRows[0]!;
    const owner = String(row.tableName ?? row.tbl_name ?? '');
    const sql = typeof row.sql === 'string' ? normalizeSqliteSchemaSql(row.sql) : '';
    const hasManagedShape = String(row.type ?? '') === artifact.type
      && owner === artifact.owner
      && sql === ownershipSql.get(artifact.name);
    if (!hasManagedShape) rebuildSafe = false;

    const hasDesiredShape = String(row.type ?? '') === artifact.type
      && owner === artifact.owner
      && sql === desiredSql.get(artifact.name);
    if (!hasDesiredShape) healthy = false;
  }

  if (
    actualFields !== null
    && (actualFields.length !== desiredFields.length
      || actualFields.some((field, index) => field !== desiredFields[index]))
  ) {
    healthy = false;
  }

  return { healthy, rebuildSafe };
}

/** Validate exact ownership and generated SQL so a corrupt trigger is never trusted. */
export function sqliteFtsArtifactsAreHealthy(
  tableName: string,
  ftsFields: readonly string[],
  rows: Array<Record<string, unknown>>,
): boolean {
  return inspectSqliteFtsArtifacts(tableName, ftsFields, ftsFields, rows).healthy;
}

/**
 * SQLite stores schema-declared booleans as INTEGER 0/1. Keep the public
 * filter contract boolean-shaped while translating only those authoritative
 * schema fields before any SQLite SQL builder consumes the options.
 *
 * Schemaless/unknown fields and already numeric values are deliberately left
 * unchanged.
 */
export function normalizeSQLiteBooleanQueryOptions<T extends DatabaseQueryOptions>(
  options: T,
  schema?: Record<string, SchemaField | false>,
): T {
  if (!schema) return options;

  const normalizeTuple = (tuple: FilterTuple): FilterTuple => {
    const [field, operator, value] = tuple;
    const fieldSchema = schema[field];
    if (fieldSchema === undefined || fieldSchema === false || fieldSchema.type !== 'boolean') {
      return tuple;
    }

    if (typeof value === 'boolean') {
      return [field, operator, value ? 1 : 0];
    }

    if (Array.isArray(value)) {
      let changed = false;
      const normalized = value.map((entry) => {
        if (typeof entry !== 'boolean') return entry;
        changed = true;
        return entry ? 1 : 0;
      });
      return changed ? [field, operator, normalized] : tuple;
    }

    return tuple;
  };

  const filters = options.filters?.map(normalizeTuple);
  const orFilters = options.orFilters?.map(normalizeTuple);
  const changed = filters?.some((tuple, index) => tuple !== options.filters?.[index])
    || orFilters?.some((tuple, index) => tuple !== options.orFilters?.[index]);

  if (!changed) return options;
  return { ...options, filters, orFilters };
}

type RelatedWhereCompilation = {
  sql: string;
  params: unknown[];
};

export type SearchRelatedKeyset = {
  order: SearchRelatedOrder;
  after?: SearchRelatedCursor;
};

function qualified(alias: string, field: string): string {
  return `${esc(alias)}.${esc(field)}`;
}

function compileSearchRelatedKeyset(
  tableName: string,
  keyset: SearchRelatedKeyset | undefined,
): RelatedWhereCompilation | null {
  if (!keyset?.after) return null;

  const { order } = keyset;
  const values = keyset.after.values;
  if (order.length !== values.length || (order.length !== 1 && order.length !== 2)) {
    throw new FlareBaseError(400, 'Related-search cursor must align exactly with its order.');
  }

  if (order.length === 1) {
    return {
      sql: `${qualified(tableName, order[0].field)} > ?`,
      params: [values[0]],
    };
  }

  const firstColumn = qualified(tableName, order[0].field);
  const idColumn = qualified(tableName, order[1].field);
  return {
    sql: `(${firstColumn} > ? OR (${firstColumn} = ? AND ${idColumn} > ?))`,
    params: [values[0], values[0], values[1]],
  };
}

function compileRelatedWhereAll(
  alias: string,
  whereAll: readonly SearchRelatedWhere[],
): RelatedWhereCompilation {
  const conditions: string[] = [];
  const params: unknown[] = [];

  for (const where of whereAll) {
    const [field, operator] = where;
    const column = qualified(alias, field);
    if (operator === 'is-not-true') {
      conditions.push(`${column} IS NOT 1`);
      continue;
    }

    const value = where[2];
    if (operator === '==') {
      conditions.push(`${column} = ?`);
      params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
      continue;
    }

    const values = (value as unknown[]).map(v => (typeof v === 'boolean' ? (v ? 1 : 0) : v));
    conditions.push(`${column} IN (${Array(values.length).fill('?').join(', ')})`);
    params.push(...values);
  }

  return {
    sql: conditions.length > 0 ? conditions.join(' AND ') : '1 = 1',
    params,
  };
}

/**
 * Compile the trusted server-only relation constraint used by indexed search.
 *
 * The correlated EXISTS deliberately sits in the main WHERE clause so target,
 * ancestry, and grant authority are resolved before ORDER BY / LIMIT. The
 * recursive CTE follows only rows in the configured related table; a missing
 * parent terminates normally, while a resolvable foreign parent, cycle, or
 * depth overflow invalidates the entire chain before any grant can authorize
 * the source row.
 */
function compileRelatedSearchConstraint(
  sourceTable: string,
  relation: SearchRelatedRelation,
): RelatedWhereCompilation {
  const params: unknown[] = [];
  const targetAlias = '__flarebase_related_target';
  const targetWhere = compileRelatedWhereAll(targetAlias, relation.whereAll);
  params.push(...targetWhere.params);
  const targetJoin = `${qualified(targetAlias, 'id')} = ${qualified(sourceTable, relation.localField)}`;

  if (!relation.ancestry) {
    return {
      sql: `EXISTS (SELECT 1 FROM ${esc(relation.table)} AS ${esc(targetAlias)} WHERE ${targetJoin} AND (${targetWhere.sql}))`,
      params,
    };
  }

  const ancestry = relation.ancestry;
  const ancestryAlias = '__flarebase_anc';
  const parentAlias = '__flarebase_parent';
  const chainAlias = '__flarebase_chain_row';
  const currentAlias = '__flarebase_current';
  const nextAlias = '__flarebase_next';
  const grantAlias = '__flarebase_grant';
  params.push(ancestry.stopParentType);
  params.push(ancestry.maxDepth);
  const ancestryWhere = compileRelatedWhereAll(chainAlias, ancestry.whereAll);
  params.push(...ancestryWhere.params);
  params.push(ancestry.stopParentType);
  params.push(ancestry.maxDepth);

  const authorityClauses: string[] = [];
  if (ancestry.requiredAncestorIds) {
    params.push(JSON.stringify(ancestry.requiredAncestorIds));
    authorityClauses.push(
      `EXISTS (SELECT 1 FROM ${esc(ancestryAlias)}`
        + ` WHERE CAST(${qualified(ancestryAlias, 'id')} AS TEXT)`
        + ' IN (SELECT CAST(value AS TEXT) FROM json_each(?)))',
    );
  }

  if (ancestry.grantSource) {
    const grantWhere = compileRelatedWhereAll(
      grantAlias,
      ancestry.grantSource.whereAll,
    );
    params.push(...grantWhere.params);

    const principalBranches: string[] = [];
    for (let branchIndex = 0; branchIndex < ancestry.grantSource.principalAny.length; branchIndex++) {
      const branch = ancestry.grantSource.principalAny[branchIndex]!;
      const branchWhere = compileRelatedWhereAll(grantAlias, branch.whereAll);
      params.push(...branchWhere.params);
      const branchParts = [`(${branchWhere.sql})`];
      if (branch.groupMembership) {
        const membershipAlias = `__flarebase_membership_${branchIndex}`;
        const membershipWhere = compileRelatedWhereAll(
          membershipAlias,
          branch.groupMembership.whereAll,
        );
        params.push(...membershipWhere.params);
        branchParts.push(
          `EXISTS (SELECT 1 FROM ${esc(branch.groupMembership.table)} AS ${esc(membershipAlias)}`
          + ` WHERE ${qualified(membershipAlias, branch.groupMembership.membershipGroupField)}`
          + ` = ${qualified(grantAlias, branch.groupMembership.grantPrincipalField)}`
          + ` AND (${membershipWhere.sql}))`,
        );
      }
      principalBranches.push(`(${branchParts.join(' AND ')})`);
    }
    authorityClauses.push(
      `EXISTS (
    SELECT 1 FROM ${esc(ancestry.grantSource.table)} AS ${esc(grantAlias)}
    JOIN ${esc(ancestryAlias)} ON ${qualified(grantAlias, ancestry.grantSource.ancestorField)} = ${qualified(ancestryAlias, 'id')}
    WHERE (${grantWhere.sql})
      AND (${principalBranches.join(' OR ')})
  )`,
    );
  }
  if (authorityClauses.length === 0) {
    throw new Error('Related search ancestry requires at least one authority constraint.');
  }
  const authoritySql = authorityClauses.map((clause) => `  AND ${clause}`).join('\n');

  const initialPath = `json_array(CAST(${qualified(targetAlias, 'id')} AS TEXT))`;
  const extendedPath = `json_insert(${qualified(ancestryAlias, 'path')}, '$[#]', CAST(${qualified(parentAlias, 'id')} AS TEXT))`;
  const parentAlreadyVisited = `EXISTS (SELECT 1 FROM json_each(${qualified(ancestryAlias, 'path')})`
    + ` WHERE CAST(value AS TEXT) = CAST(${qualified(parentAlias, 'id')} AS TEXT))`;
  const nextAlreadyVisited = `EXISTS (SELECT 1 FROM json_each(${qualified(currentAlias, 'path')})`
    + ` WHERE CAST(value AS TEXT) = CAST(${qualified(nextAlias, 'id')} AS TEXT))`;

  const sql = `EXISTS (
WITH RECURSIVE ${esc(ancestryAlias)} (${esc('id')}, ${esc('parent_id')}, ${esc('parent_type')}, ${esc('depth')}, ${esc('path')}) AS (
  SELECT ${qualified(targetAlias, 'id')}, ${qualified(targetAlias, ancestry.parentField)}, ${qualified(targetAlias, ancestry.parentTypeField)}, 0, ${initialPath}
  FROM ${esc(relation.table)} AS ${esc(targetAlias)}
  WHERE ${targetJoin} AND (${targetWhere.sql})
  UNION ALL
  SELECT ${qualified(parentAlias, 'id')}, ${qualified(parentAlias, ancestry.parentField)}, ${qualified(parentAlias, ancestry.parentTypeField)}, ${qualified(ancestryAlias, 'depth')} + 1, ${extendedPath}
  FROM ${esc(relation.table)} AS ${esc(parentAlias)}
  JOIN ${esc(ancestryAlias)} ON ${qualified(parentAlias, 'id')} = ${qualified(ancestryAlias, 'parent_id')}
  WHERE ${qualified(ancestryAlias, 'parent_id')} IS NOT NULL
    AND CAST(${qualified(ancestryAlias, 'parent_id')} AS TEXT) <> ''
    AND ${qualified(ancestryAlias, 'parent_type')} IS NOT ?
    AND ${qualified(ancestryAlias, 'depth')} < ?
    AND NOT (${parentAlreadyVisited})
)
SELECT 1
WHERE EXISTS (SELECT 1 FROM ${esc(ancestryAlias)})
  AND NOT EXISTS (
    SELECT 1 FROM ${esc(ancestryAlias)}
    JOIN ${esc(relation.table)} AS ${esc(chainAlias)}
      ON ${qualified(chainAlias, 'id')} = ${qualified(ancestryAlias, 'id')}
    WHERE NOT (${ancestryWhere.sql})
  )
  AND NOT EXISTS (
    SELECT 1 FROM ${esc(ancestryAlias)} AS ${esc(currentAlias)}
    JOIN ${esc(relation.table)} AS ${esc(nextAlias)}
      ON ${qualified(nextAlias, 'id')} = ${qualified(currentAlias, 'parent_id')}
    WHERE ${qualified(currentAlias, 'parent_id')} IS NOT NULL
      AND CAST(${qualified(currentAlias, 'parent_id')} AS TEXT) <> ''
      AND ${qualified(currentAlias, 'parent_type')} IS NOT ?
      AND (${qualified(currentAlias, 'depth')} >= ? OR ${nextAlreadyVisited})
  )
${authoritySql}
)`;

  return { sql, params };
}

// ─── Query Builder ───

/**
 * Build a SELECT query from query options.
 */
export function buildListQuery(
  tableName: string,
  options: SQLiteQueryOptions,
): QueryResult {
  const params: unknown[] = [];

  // ── FTS5 search integration (SQLite) ──
  // When options.search is provided, JOIN with the FTS5 table for full-text filtering.
  const hasSearch = !!options.search;
  const ftsTable = `${tableName}_fts`;

  // SELECT clause
  const selectFields = options.fields?.length
    ? options.fields.map(f => `${esc(tableName)}.${esc(f)}`).join(', ')
    : `${esc(tableName)}.*`;

  let sql: string;
  if (hasSearch) {
    const escapedTerm = `"${options.search!.replace(/"/g, '""')}"`;
    sql = `SELECT ${selectFields} FROM ${esc(ftsTable)} JOIN ${esc(tableName)} ON ${esc(tableName)}.rowid = ${esc(ftsTable)}.rowid WHERE ${esc(ftsTable)} MATCH ?`;
    params.push(escapedTerm);
  } else {
    sql = `SELECT ${selectFields} FROM ${esc(tableName)}`;
  }

  // WHERE clause (filters + cursor pagination)
  const sqliteSearchQualifier = hasSearch ? tableName : undefined;
  const { whereClause, whereParams } = buildWhereClause(
    options.filters,
    options.pagination,
    options.orFilters,
    sqliteSearchQualifier,
  );
  if (whereClause) {
    sql += hasSearch ? ` AND (${whereClause})` : ` WHERE ${whereClause}`;
    params.push(...whereParams);
  }

  // ORDER BY clause — FTS5 search defaults to rank ordering when no explicit sort
  const orderBy = buildOrderByClause(options.sort, options.pagination, sqliteSearchQualifier);
  if (orderBy) {
    sql += ` ORDER BY ${orderBy}`;
  } else if (hasSearch) {
    sql += ` ORDER BY ${esc(ftsTable)}.rank`;
  }

  // LIMIT / OFFSET
  const { limitClause, limitParams } = buildLimitClause(options.pagination);
  if (limitClause) {
    sql += ` ${limitClause}`;
    params.push(...limitParams);
  }

  // COUNT query (for offset pagination)
  let countSql: string | undefined;
  let countParams: unknown[] | undefined;
  if (!options.pagination?.after && !options.pagination?.before) {
    const { whereClause: cw, whereParams: cp } = buildWhereClause(
      options.filters,
      undefined,
      options.orFilters,
      sqliteSearchQualifier,
    );

    if (hasSearch) {
      const escapedTerm = `"${options.search!.replace(/"/g, '""')}"`;
      countSql = `SELECT COUNT(*) as total FROM ${esc(ftsTable)} JOIN ${esc(tableName)} ON ${esc(tableName)}.rowid = ${esc(ftsTable)}.rowid WHERE ${esc(ftsTable)} MATCH ?`;
      countParams = [escapedTerm];
      if (cw) {
        countSql += ` AND (${cw})`;
        countParams.push(...cp);
      }
    } else {
      countSql = `SELECT COUNT(*) as total FROM ${esc(tableName)}`;
      countParams = [];
      if (cw) {
        countSql += ` WHERE ${cw}`;
        countParams = cp;
      }
    }
  }

  return { sql, params, countSql, countParams };
}

/**
 * Build a COUNT query for a table.
 */
export function buildCountQuery(
  tableName: string,
  filters?: FilterTuple[],
  orFilters?: FilterTuple[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  let sql = `SELECT COUNT(*) as total FROM ${esc(tableName)}`;

  const { whereClause, whereParams } = buildWhereClause(filters, undefined, orFilters);
  if (whereClause) {
    sql += ` WHERE ${whereClause}`;
    params.push(...whereParams);
  }

  return { sql, params };
}

/**
 * Build a single-record GET query.
 */
export function buildGetQuery(
  tableName: string,
  id: string,
  fields?: string[],
): { sql: string; params: unknown[] } {
  const selectFields = fields?.length
    ? fields.map(esc).join(', ')
    : '*';

  return {
    sql: `SELECT ${selectFields} FROM ${esc(tableName)} WHERE "id" = ?`,
    params: [id],
  };
}

/**
 * Build a FTS5 search query with highlight support.
 */
export function buildSearchQuery(
  tableName: string,
  searchTerm: string,
  options?: {
    pagination?: PaginationOptions;
    filters?: FilterTuple[];
    orFilters?: FilterTuple[];
    sort?: SortOption[];
    limit?: number;
    offset?: number;
    ftsFields?: string[];  // FTS field names for highlight
    includeFtsMetadata?: boolean;
    highlightPre?: string;
    highlightPost?: string;
    relatedSearch?: SearchRelatedRelation;
    queryVariants?: string[];
    searchRelatedKeyset?: SearchRelatedKeyset;
  },
): QueryResult {
  const pagination: PaginationOptions | undefined = options?.pagination || options?.limit !== undefined || options?.offset !== undefined
    ? {
      ...options?.pagination,
      limit: options?.pagination?.limit ?? options?.limit,
      offset: options?.pagination?.offset ?? options?.offset,
    }
    : options?.pagination;
  const searchTerms = [...new Set([searchTerm, ...(options?.queryVariants ?? [])])];

  // SQLite: FTS5 with highlight support
  const ftsTable = `${tableName}_fts`;
  const params: unknown[] = [];

  // Build highlight SELECT columns
  const highlightPre = options?.highlightPre ?? '<mark>';
  const highlightPost = options?.highlightPost ?? '</mark>';
  const highlightColumns: string[] = [];

  if (options?.includeFtsMetadata !== false && options?.ftsFields?.length) {
    for (let i = 0; i < options.ftsFields.length; i++) {
      const fieldName = options.ftsFields[i];
      highlightColumns.push(
        `highlight(${esc(ftsTable)}, ${i}, '${highlightPre.replace(/'/g, "''")}', '${highlightPost.replace(/'/g, "''")}') as "${fieldName}_highlighted"`,
      );
    }
  }

  const selectCols = [
    `${esc(tableName)}.*`,
    ...(options?.includeFtsMetadata === false ? [] : [`${esc(ftsTable)}.rank`]),
    ...highlightColumns,
  ].join(', ');

  const escapedTerms = searchTerms.map(buildSqliteFtsMatch);
  const combinedFtsMatch = escapedTerms.length === 1
    ? escapedTerms[0]!
    : escapedTerms.map((term) => `(${term})`).join(' OR ');
  params.push(combinedFtsMatch);
  const { whereClause, whereParams } = buildWhereClause(
    options?.filters,
    pagination,
    options?.orFilters,
    tableName,
  );
  params.push(...whereParams);
  const keyset = compileSearchRelatedKeyset(tableName, options?.searchRelatedKeyset);
  if (keyset) params.push(...keyset.params);
  const relatedWhere = options?.relatedSearch
    ? compileRelatedSearchConstraint(tableName, options.relatedSearch)
    : null;
  if (relatedWhere) params.push(...relatedWhere.params);
  const orderBy = options?.sort?.length
    ? buildOrderByClause(options.sort, pagination, tableName)
    : `${esc(ftsTable)}.rank, ${qualified(tableName, 'id')} ASC`;
  const { limitClause, limitParams } = buildLimitClause(
    pagination,
    !!options?.searchRelatedKeyset,
    options?.searchRelatedKeyset ? 1_001 : 1_000,
  );
  params.push(...limitParams);

  const countParams: unknown[] = [combinedFtsMatch];
  const { whereClause: countWhere, whereParams: countWhereParams } = buildWhereClause(
    options?.filters,
    undefined,
    options?.orFilters,
    tableName,
  );
  countParams.push(...countWhereParams);
  const countRelatedWhere = options?.relatedSearch
    ? compileRelatedSearchConstraint(tableName, options.relatedSearch)
    : null;
  if (countRelatedWhere) countParams.push(...countRelatedWhere.params);

  return {
    sql: `SELECT ${selectCols}
FROM ${esc(ftsTable)}
JOIN ${esc(tableName)} ON ${esc(tableName)}.rowid = ${esc(ftsTable)}.rowid
WHERE ${esc(ftsTable)} MATCH ?
${whereClause ? `AND (${whereClause})` : ''}
${keyset ? `AND (${keyset.sql})` : ''}
${relatedWhere ? `AND (${relatedWhere.sql})` : ''}
ORDER BY ${orderBy}
${limitClause}`,
    params,
    countSql: `SELECT COUNT(*) as total
FROM ${esc(ftsTable)}
JOIN ${esc(tableName)} ON ${esc(tableName)}.rowid = ${esc(ftsTable)}.rowid
WHERE ${esc(ftsTable)} MATCH ?
${countWhere ? `AND (${countWhere})` : ''}
${countRelatedWhere ? `AND (${countRelatedWhere.sql})` : ''}`,
    countParams,
  };
}

export function buildSubstringSearchQuery(
  tableName: string,
  searchTerm: string,
  options?: {
    pagination?: PaginationOptions;
    filters?: FilterTuple[];
    orFilters?: FilterTuple[];
    sort?: SortOption[];
    limit?: number;
    offset?: number;
    fields?: string[];
    relatedSearch?: SearchRelatedRelation;
    queryVariants?: string[];
    searchRelatedKeyset?: SearchRelatedKeyset;
  },
): QueryResult {
  const pagination: PaginationOptions | undefined = options?.pagination || options?.limit !== undefined || options?.offset !== undefined
    ? {
      ...options?.pagination,
      limit: options?.pagination?.limit ?? options?.limit,
      offset: options?.pagination?.offset ?? options?.offset,
    }
    : options?.pagination;
  const fields = options?.fields?.length ? options.fields : ['id'];
  const searchTerms = [...new Set([searchTerm, ...(options?.queryVariants ?? [])])];

  const params: unknown[] = [];
  const conditions = fields.flatMap((field) => searchTerms.map((term) => {
    params.push(term);
    return `instr(lower(CAST(${esc(field)} AS TEXT)), lower(?)) > 0`;
  }));
  const { whereClause, whereParams } = buildWhereClause(
    options?.filters,
    pagination,
    options?.orFilters,
  );
  if (whereClause) {
    params.push(...whereParams);
  }
  const keyset = compileSearchRelatedKeyset(tableName, options?.searchRelatedKeyset);
  if (keyset) params.push(...keyset.params);
  const relatedWhere = options?.relatedSearch
    ? compileRelatedSearchConstraint(tableName, options.relatedSearch)
    : null;
  if (relatedWhere) params.push(...relatedWhere.params);
  const orderBy = buildOrderByClause(options?.sort, pagination);
  const { limitClause, limitParams } = buildLimitClause(
    pagination,
    !!options?.searchRelatedKeyset,
    options?.searchRelatedKeyset ? 1_001 : 1_000,
  );
  params.push(...limitParams);

  const countParams: unknown[] = [];
  const countConditions = fields.flatMap((field) => searchTerms.map((term) => {
    countParams.push(term);
    return `instr(lower(CAST(${esc(field)} AS TEXT)), lower(?)) > 0`;
  }));
  const { whereClause: countWhere, whereParams: countWhereParams } = buildWhereClause(
    options?.filters,
    undefined,
    options?.orFilters,
  );
  if (countWhere) {
    countParams.push(...countWhereParams);
  }
  const countRelatedWhere = options?.relatedSearch
    ? compileRelatedSearchConstraint(tableName, options.relatedSearch)
    : null;
  if (countRelatedWhere) countParams.push(...countRelatedWhere.params);

  return {
    sql: `SELECT * FROM ${esc(tableName)} WHERE (${conditions.join(' OR ')})${whereClause ? ` AND (${whereClause})` : ''}${keyset ? ` AND (${keyset.sql})` : ''}${relatedWhere ? ` AND (${relatedWhere.sql})` : ''} ORDER BY ${orderBy} ${limitClause}`,
    params,
    countSql: `SELECT COUNT(*) as total FROM ${esc(tableName)} WHERE (${countConditions.join(' OR ')})${countWhere ? ` AND (${countWhere})` : ''}${countRelatedWhere ? ` AND (${countRelatedWhere.sql})` : ''}`,
    countParams,
  };
}

function sqliteFtsTerms(searchTerm: string): string[] {
  return searchTerm
    .trim()
    .split(/\s+/)
    .map((term) => term.replace(/^"+|"+$/g, '').trim())
    .filter((term) => term.length > 0);
}

/**
 * FTS5's trigram tokenizer cannot produce a match for a token shorter than
 * three Unicode code points. Callers preserve legacy substring semantics for
 * that compatibility lane instead of treating the indexed zero as terminal.
 */
export function sqliteFtsNeedsSubstringFallback(searchTerm: string): boolean {
  const terms = sqliteFtsTerms(searchTerm);
  if (terms.length === 0) {
    return true;
  }
  return terms.some(
    (term) => [...term].length < SQLITE_TRIGRAM_MIN_CODE_POINTS,
  );
}

function buildSqliteFtsMatch(searchTerm: string): string {
  const terms = sqliteFtsTerms(searchTerm)
    .map((term) => `"${term.replace(/"/g, '""')}"*`);

  if (terms.length === 0) {
    return '""';
  }

  return terms.join(' ');
}

// ─── WHERE Clause Builder ───

function buildWhereClause(
  filters?: FilterTuple[],
  pagination?: PaginationOptions,
  orFilters?: FilterTuple[],
  tableQualifier?: string,
): { whereClause: string; whereParams: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];

  // Filter tuples → WHERE conditions (AND)
  if (filters?.length) {
    for (const [field, op, value] of filters) {
      const { condition, condParams } = buildFilterCondition(
        field,
        op,
        value,
        tableQualifier,
      );
      conditions.push(condition);
      params.push(...condParams);
    }
  }

  // OR filter group — conditions joined with OR
  if (orFilters?.length) {
    if (orFilters.length > MAX_OR_FILTERS) {
      throw new FlareBaseError(400, `OR_FILTER_LIMIT_EXCEEDED: maximum ${MAX_OR_FILTERS} conditions in OR group`);
    }
    const orClauses: string[] = [];
    for (const [field, op, value] of orFilters) {
      const { condition, condParams } = buildFilterCondition(
        field,
        op,
        value,
        tableQualifier,
      );
      orClauses.push(condition);
      params.push(...condParams);
    }
    conditions.push(`(${orClauses.join(' OR ')})`);
  }

  // Cursor pagination → WHERE id > ? or id < ?
  const idColumn = tableQualifier ? qualified(tableQualifier, 'id') : esc('id');
  if (pagination?.after) {
    conditions.push(`${idColumn} > ?`);
    params.push(pagination.after);
  }
  if (pagination?.before) {
    conditions.push(`${idColumn} < ?`);
    params.push(pagination.before);
  }

  return {
    whereClause: conditions.length ? conditions.join(' AND ') : '',
    whereParams: params,
  };
}

function buildFilterCondition(
  field: string,
  op: FilterOperator,
  value: unknown,
  tableQualifier?: string,
): { condition: string; condParams: unknown[] } {
  const col = tableQualifier ? qualified(tableQualifier, field) : esc(field);

  switch (op) {
    case '==':
      if (value === null) {
        return { condition: `${col} IS NULL`, condParams: [] };
      }
      return { condition: `${col} = ?`, condParams: [value] };
    case '!=':
      if (value === null) {
        return { condition: `${col} IS NOT NULL`, condParams: [] };
      }
      return { condition: `${col} != ?`, condParams: [value] };
    case '>':
      return { condition: `${col} > ?`, condParams: [value] };
    case '<':
      return { condition: `${col} < ?`, condParams: [value] };
    case '>=':
      return { condition: `${col} >= ?`, condParams: [value] };
    case '<=':
      return { condition: `${col} <= ?`, condParams: [value] };
    case 'contains':
      return { condition: `INSTR(${col}, ?) > 0`, condParams: [value] };
    case 'in':
      return {
        condition: `${col} IN (SELECT value FROM json_each(?))`,
        condParams: [JSON.stringify(value)],
      };
    case 'not in':
    case 'not-in':
      return {
        condition: `${col} NOT IN (SELECT value FROM json_each(?))`,
        condParams: [JSON.stringify(value)],
      };
    case 'contains-any':
      // One JSON bind keeps the statement inside D1's parameter budget.
      return {
        condition: `CASE WHEN json_valid(${col}) THEN EXISTS (SELECT 1 FROM json_each(${col}) WHERE value IN (SELECT value FROM json_each(?))) ELSE 0 END`,
        condParams: [JSON.stringify(value)],
      };
    default:
      throw new FlareBaseError(400, `Unsupported filter operator: ${op}`);
  }
}

// ─── ORDER BY Clause Builder ───

function buildOrderByClause(
  sort?: SortOption[],
  pagination?: PaginationOptions,
  tableQualifier?: string,
): string {
  const parts: string[] = [];
  const column = (field: string) => tableQualifier ? qualified(tableQualifier, field) : esc(field);

  if (sort?.length) {
    for (const s of sort) {
      const upper = typeof s.direction === 'string' ? s.direction.toUpperCase() : '';
      if (upper !== 'ASC' && upper !== 'DESC') {
        throw new FlareBaseError(400, `Invalid sort direction: ${String(s.direction)}. Expected ASC or DESC.`);
      }
      parts.push(`${column(s.field)} ${upper}`);
    }
  }

  // Default sort by id for cursor pagination or if no explicit sort
  if (!parts.length) {
    if (pagination?.before) {
      parts.push(`${column('id')} DESC`);
    } else {
      parts.push(`${column('id')} ASC`);
    }
  }

  // When using custom sort, add "id" as tiebreaker to ensure deterministic
  // ordering. Without this, non-unique sort keys (e.g. createdAt) produce
  // non-deterministic row order, causing offset pagination to return
  // overlapping results across pages. For cursor pagination, "id" is also
  // required because WHERE "id" > ? depends on ORDER BY ending with "id".
  if (sort?.length) {
    const hasIdSort = sort.some(s => s.field === 'id');
    if (!hasIdSort) {
      parts.push(`${column('id')} ${pagination?.before ? 'DESC' : 'ASC'}`);
    }
  }

  return parts.join(', ');
}

// ─── LIMIT Clause Builder ───

function buildLimitClause(
  pagination?: PaginationOptions,
  forceCursorMode = false,
  maximum = 1_000,
): { limitClause: string; limitParams: unknown[] } {

  if (!pagination) {
    return { limitClause: `LIMIT ?`, limitParams: [100] }; // Default limit
  }

  const limit = Math.min(pagination.limit ?? pagination.perPage ?? 100, maximum);
  const sqlLimit = pagination.lookahead ? limit + 1 : limit;

  // Cursor-based: no offset
  if (forceCursorMode || pagination.after || pagination.before) {
    return { limitClause: `LIMIT ?`, limitParams: [sqlLimit] };
  }

  // Offset-based
  const offset = pagination.offset ?? ((pagination.page ?? 1) - 1) * limit;
  return { limitClause: `LIMIT ? OFFSET ?`, limitParams: [sqlLimit, offset] };
}

// ─── Utility ───

function esc(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
