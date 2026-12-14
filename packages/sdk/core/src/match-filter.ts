import { isLiveFilterOperator, matchesLiveCondition, type FilterOperator } from '@flarebase/shared';
import type { FilterTuple } from './table.js';

export type { FilterOperator } from '@flarebase/shared';

export interface FilterEntry {
  field: string;
  operator: FilterOperator;
  value: unknown;
}

/** Match wire tuples or legacy objects with an optional "field.operator" suffix. */
export function matchesFilter(
  data: Record<string, unknown>,
  filters: Record<string, unknown> | FilterTuple[],
): boolean {
  if (Array.isArray(filters)) {
    return filters.every(([field, op, value]) => matchesLiveCondition(data[field], op, value));
  }
  return Object.entries(filters).every(([key, value]) => {
    const split = key.lastIndexOf('.');
    const suffix = key.slice(split + 1);
    return split > 0 && isLiveFilterOperator(suffix)
      ? matchesLiveCondition(data[key.slice(0, split)], suffix, value)
      : matchesLiveCondition(data[key], '==', value);
  });
}
