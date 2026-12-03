import type { AuthContext } from '@flarebase/shared';

type TableAction = 'read' | 'insert' | 'update' | 'delete';
type RecordData = Record<string, unknown>;

const TABLE_RULE_TIMEOUT_MS = 50;

/** Static admission before reading a row; functions still need evaluation. */
export function mayEvaluatePrimaryTableRule(rule: unknown, release: boolean): boolean {
  return rule === true || typeof rule === 'function' || (rule === undefined && !release);
}

/** One decision for public table access and admin simulation. No provider or admin bypass. */
export async function evaluatePrimaryTableRule(
  rule: unknown,
  release: boolean,
  action: TableAction,
  auth: AuthContext | null,
  row: RecordData = {},
): Promise<boolean> {
  if (!mayEvaluatePrimaryTableRule(rule, release)) return false;
  if (typeof rule !== 'function') return true;

  const evaluate = rule as (principal: AuthContext | null, row?: RecordData) => unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = action === 'insert' ? evaluate(auth) : evaluate(auth, row);
    if (typeof result === 'boolean') return result;
    const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), TABLE_RULE_TIMEOUT_MS); });
    return (await Promise.race([result, timeout])) === true;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
