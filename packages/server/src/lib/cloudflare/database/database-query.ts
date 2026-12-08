import { FlareBaseError } from '@flarebase/shared';
import type { DatabaseCatalog, BusinessTableStorage, DatabaseRecord, FilterTuple, SearchRelatedInput } from './table-operations.js';
import { identifier } from './record-statements.js';
import type { D1RecordBinding } from './d1-database.js';
import {
  buildListQuery, buildSearchQuery, buildSubstringSearchQuery, buildSqliteFtsArtifactQuery,
  normalizeSQLiteBooleanQueryOptions, sqliteFtsArtifactsAreHealthy, sqliteFtsNeedsSubstringFallback,
  type QueryResult, type SQLiteQueryOptions,
} from './query-engine.js';

type TableDefinition = DatabaseCatalog[string];

function textFields({ schema }: TableDefinition): string[] {
  const fields = Object.entries(schema ?? {}).filter(([, field]) =>
    field && (field.type === 'string' || field.type === 'text'),
  ).map(([name]) => name);
  return fields.length ? fields : ['id'];
}

export function createD1DatabaseQueries(
  db: D1RecordBinding,
  definition: (table: string) => TableDefinition,
): Pick<BusinessTableStorage, 'query' | 'searchRelated' | 'readEqualRecords'> {
  return createSQLiteDatabaseQueries(async (sql, params) => {
    const { results } = await db.prepare(sql).bind(...params).all<DatabaseRecord>();
    return results ?? [];
  }, definition);
}

export function createSQLiteDatabaseQueries(
  execute: (sql: string, params: unknown[]) => Promise<DatabaseRecord[]>,
  definition: (table: string) => TableDefinition,
): Pick<BusinessTableStorage, 'query' | 'searchRelated' | 'readEqualRecords'> {

  async function requireHealthyIndex(table: string, fields: string[]) {
    const { sql, params } = buildSqliteFtsArtifactQuery(table);
    if (!sqliteFtsArtifactsAreHealthy(table, fields, await execute(sql, params))) {
      throw new FlareBaseError(503, `Indexed search for table '${table}' is unavailable because its FTS artifacts are unhealthy.`);
    }
  }

  async function executeSearch(table: string, indexed: boolean, sql: string, params: unknown[]) {
    try {
      return await execute(sql, params);
    } catch (error) {
      if (!indexed || (error instanceof FlareBaseError && error.status < 500)) throw error;
      throw new FlareBaseError(503, `Indexed search for table '${table}' failed; refusing an unindexed full-table fallback.`);
    }
  }

  function requireRelationTables({ relation }: SearchRelatedInput) {
    definition(relation.table);
    const source = relation.ancestry?.grantSource;
    if (source) {
      definition(source.table);
      for (const { groupMembership } of source.principalAny) {
        if (groupMembership) definition(groupMembership.table);
      }
    }
  }

  return {
    async readEqualRecords(table, criteria, limit) {
      const { schema } = definition(table);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new FlareBaseError(400, 'Exact selection limit must be 1–100.');
      const { filters } = normalizeSQLiteBooleanQueryOptions({
        filters: Object.entries(criteria).map(([field, value]): FilterTuple => [field, '==', value]),
      }, schema);
      // SQLite IS performs null-safe equality without changing non-null comparisons.
      const where = filters.length ? ` WHERE ${filters.map(([field]) => `${identifier(field)} IS ?`).join(' AND ')}` : '';
      return execute(`SELECT * FROM ${identifier(table)}${where} LIMIT ${limit}`, filters.map(([, , value]) => value));
    },

    async query(table, search) {
      const config = definition(table);
      const ftsFields = config.fts?.length ? config.fts : undefined;
      let indexed = false;
      let build: (options: SQLiteQueryOptions) => QueryResult = options => buildListQuery(table, options);
      if (search !== undefined) {
        indexed = !!ftsFields && !sqliteFtsNeedsSubstringFallback(search);
        if (indexed && ftsFields) {
          await requireHealthyIndex(table, ftsFields);
          // Relevance metadata is computed over the entire index, before row rules.
          build = options => buildSearchQuery(table, search, { ...options, includeFtsMetadata: false });
        } else {
          const fields = ftsFields ?? textFields(config);
          build = options => buildSubstringSearchQuery(table, search, { ...options, fields });
        }
      }
      return {
        async read(options) {
          // Keep the complete candidate row for policy evaluation in the application.
          const { sql, params } = build(normalizeSQLiteBooleanQueryOptions({
            filters: options.filters, orFilters: options.orFilters, sort: options.sort, pagination: options.pagination,
          }, config.schema));
          return executeSearch(table, indexed, sql, params);
        },
        async count(options) {
          const { countSql, countParams } = build(normalizeSQLiteBooleanQueryOptions({
            filters: options.filters, orFilters: options.orFilters,
          }, config.schema));
          if (!countSql) throw new FlareBaseError(500, 'Could not build a total count query.');
          const rows = await executeSearch(table, indexed, countSql, countParams ?? []);
          return Number(rows[0]?.total ?? 0);
        },
      };
    },

    async searchRelated(table, input) {
      const config = definition(table);
      requireRelationTables(input);
      const ftsFields = config.fts?.length ? config.fts : undefined;
      const indexed = !!ftsFields && ![input.query, ...(input.queryVariants ?? [])].some(sqliteFtsNeedsSubstringFallback);
      if (indexed && ftsFields) await requireHealthyIndex(table, ftsFields);
      const options = {
        // Read one overflow row so a full terminal page cannot invent a continuation.
        pagination: { limit: input.limit + 1 },
        sort: input.order,
        queryVariants: input.queryVariants,
        searchRelatedKeyset: { order: input.order, after: input.after },
        relatedSearch: input.relation,
      };
      const query = indexed
        ? buildSearchQuery(table, input.query, { ...options, ftsFields })
        : buildSubstringSearchQuery(table, input.query, { ...options, fields: ftsFields ?? textFields(config) });
      const rows = await executeSearch(table, indexed, query.sql, query.params);
      let total: number | null = null;
      if (input.includeTotal && query.countSql) {
        const counts = await execute(query.countSql, query.countParams ?? []);
        total = Number(counts[0]?.total ?? rows.length);
      }
      return { rows, total };
    },
  };
}
