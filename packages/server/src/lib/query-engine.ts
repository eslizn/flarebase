/** Parse the public REST query grammar; SQL compilation belongs to the adapter. */
import type { SortDirection } from '@flarebase/shared';
import { FlareBaseError } from '@flarebase/shared';
import type { DatabaseQueryOptions, FilterTuple } from '@flarebase/ports';
import { DATABASE_MAX_OR_FILTERS as MAX_OR_FILTERS } from '@flarebase/ports';

export interface QueryOptions extends DatabaseQueryOptions {
  fields?: string[];
  search?: string;
  /** Request metadata consumed by list/search handlers, not SQL builders. */
  includeTotal?: boolean;
  maxResponseBytes?: number;
  responseAfter?: string;
  responseBefore?: string;
}

// ─── Query Parameter Keys ───

/** All query parameter keys that parseQueryParams() handles.
 *  Used by admin proxy as whitelist — adding a key here auto-forwards it. */
export const QUERY_PARAM_KEYS = [
  'limit', 'offset', 'page', 'perPage',
  'after', 'before',
  'sort', 'filter', 'orFilter',
  'fields', 'search',
  'includeTotal',
  'maxResponseBytes', 'responseAfter', 'responseBefore',
] as const;

// ─── Parse Query Parameters ───

function parseFilterParam(value: string, param: 'filter' | 'orFilter'): FilterTuple[] {
  const invalid = () => new FlareBaseError(
    400, `Invalid ${param}: expected a JSON array of [field, operator, value] tuples.`,
    undefined, 'validation-failed',
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid();
  }

  if (!Array.isArray(parsed)) throw invalid();
  if (param === 'orFilter' && parsed.length > MAX_OR_FILTERS) {
    throw new FlareBaseError(400, `OR_FILTER_LIMIT_EXCEEDED: maximum ${MAX_OR_FILTERS} conditions in OR group`);
  }
  const isScalar = (operand: unknown) => operand === null || typeof operand === 'string'
    || typeof operand === 'boolean' || (typeof operand === 'number' && Number.isFinite(operand));
  for (const tuple of parsed) {
    if (!Array.isArray(tuple) || tuple.length !== 3) throw invalid();
    const [field, operator, operand] = tuple;
    if (typeof field !== 'string' || !field.trim() || typeof operator !== 'string' || !operator) throw invalid();
    const isSet = operator === 'in' || operator === 'not in' || operator === 'not-in' || operator === 'contains-any';
    if (isSet ? !Array.isArray(operand) || !operand.every(isScalar) : !isScalar(operand)) throw invalid();
  }
  return parsed as FilterTuple[];
}

/**
 * Parse REST API query parameters into QueryOptions.
 */
export function parseQueryParams(params: Record<string, string>): QueryOptions {
  const options: QueryOptions = {};

  if (params.filter !== undefined) {
    options.filters = parseFilterParam(params.filter, 'filter');
  }
  if (params.orFilter !== undefined) {
    options.orFilters = parseFilterParam(params.orFilter, 'orFilter');
  }

  // Parse sort: "field:asc,field2:desc"
  if (params.sort) {
    options.sort = params.sort.split(',').map(s => {
      const [field, dir] = s.split(':');
      return { field, direction: (dir as SortDirection) || 'asc' };
    });
  }

  // Parse pagination — validate numeric types to prevent SQLITE_MISMATCH
  options.pagination = {};
  if (params.limit) {
    const n = parseInt(params.limit, 10);
    if (isNaN(n)) throw new FlareBaseError(400, 'Invalid limit parameter: must be a number');
    if (n < 0) throw new FlareBaseError(400, 'Invalid limit parameter: must be non-negative');
    options.pagination.limit = Math.min(n, 1000);
  }
  if (params.offset) {
    const n = parseInt(params.offset, 10);
    if (isNaN(n)) throw new FlareBaseError(400, 'Invalid offset parameter: must be a number');
    if (n < 0) throw new FlareBaseError(400, 'Invalid offset parameter: must be non-negative');
    options.pagination.offset = n;
  }
  if (params.page) {
    const n = parseInt(params.page, 10);
    if (isNaN(n) || n < 1) throw new FlareBaseError(400, 'Invalid page parameter: must be a positive number');
    options.pagination.page = n;
  }
  if (params.perPage) {
    const n = parseInt(params.perPage, 10);
    if (isNaN(n)) throw new FlareBaseError(400, 'Invalid perPage parameter: must be a number');
    if (n < 0) throw new FlareBaseError(400, 'Invalid perPage parameter: must be non-negative');
    options.pagination.perPage = n;
  }
  if (params.after) options.pagination.after = params.after;
  if (params.before) options.pagination.before = params.before;

  // Parse fields: "field1,field2"
  if (params.fields) {
    options.fields = params.fields.split(',').map(f => f.trim());
  }

  // Parse search
  if (params.search) {
    options.search = params.search;
  }

  // List/search response metadata. Providers consume these around the SQL
  // query, but keeping them parsed preserves the public query-key invariant.
  if (params.includeTotal !== undefined) {
    options.includeTotal = !['0', 'false'].includes(params.includeTotal.toLowerCase());
  }
  if (params.maxResponseBytes !== undefined) {
    const maxResponseBytes = Number(params.maxResponseBytes);
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 512) {
      throw new FlareBaseError(400, 'Invalid maxResponseBytes parameter: must be a safe integer of at least 512');
    }
    options.maxResponseBytes = maxResponseBytes;
  }
  if (params.responseAfter) options.responseAfter = params.responseAfter;
  if (params.responseBefore) options.responseBefore = params.responseBefore;

  return options;
}
