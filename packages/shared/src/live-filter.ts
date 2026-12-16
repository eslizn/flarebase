import type { FilterOperator } from './types.js';

const operators: ReadonlySet<string> = new Set<FilterOperator>([
  '==', '!=', '<', '<=', '>', '>=', 'in', 'not in', 'not-in', 'contains', 'contains-any',
]);

export function isLiveFilterOperator(value: unknown): value is FilterOperator {
  return typeof value === 'string' && operators.has(value);
}

/** Wire semantics shared by the Live actor and SDK snapshot filters (not SQL). */
export function matchesLiveCondition(fieldValue: unknown, op: string, value: unknown): boolean {
  switch (op) {
    case '==':
      return fieldValue === value;
    case '!=':
      return fieldValue !== value;
    case '<':
      return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue < value;
    case '<=':
      return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue <= value;
    case '>':
      return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue > value;
    case '>=':
      return typeof fieldValue === 'number' && typeof value === 'number' && fieldValue >= value;
    case 'in':
      return Array.isArray(value) && value.includes(fieldValue);
    case 'contains':
      if (typeof fieldValue === 'string') return typeof value === 'string' && fieldValue.includes(value);
      return Array.isArray(fieldValue) && fieldValue.includes(value);
    case 'contains-any':
      return Array.isArray(fieldValue) && Array.isArray(value)
        ? value.some((entry) => fieldValue.includes(entry))
        : false;
    case 'not-in':
    case 'not in':
      return Array.isArray(value) && !value.includes(fieldValue);
    default:
      return false;
  }
}
