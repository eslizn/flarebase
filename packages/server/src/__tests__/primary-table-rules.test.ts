import { afterEach, expect, it, vi } from 'vitest';
import { evaluatePrimaryTableRule, mayEvaluatePrimaryTableRule } from '../lib/primary-table-rules.js';

afterEach(() => vi.useRealTimers());

it('uses the deployment mode only for missing rules', async () => {
  expect(mayEvaluatePrimaryTableRule(undefined, true)).toBe(false);
  expect(mayEvaluatePrimaryTableRule(undefined, false)).toBe(true);
  expect(mayEvaluatePrimaryTableRule(() => false, true)).toBe(true);
  for (const release of [false, true]) {
    await expect(evaluatePrimaryTableRule(true, release, 'read', null)).resolves.toBe(true);
    for (const invalid of [null, false, 'true', 1]) {
      await expect(evaluatePrimaryTableRule(invalid, release, 'read', null)).resolves.toBe(false);
    }
  }
});

it('passes fresh operation arguments and grants only literal true', async () => {
  const auth = { id: 'actor' };
  const row = { id: 'record' };
  const rule = vi.fn<(...args: unknown[]) => unknown>().mockResolvedValue(true);
  expect(await evaluatePrimaryTableRule(rule, true, 'insert', auth, row)).toBe(true);
  expect(rule).toHaveBeenLastCalledWith(auth);
  expect(await evaluatePrimaryTableRule(rule, true, 'update', auth, row)).toBe(true);
  expect(rule).toHaveBeenLastCalledWith(auth, row);
  for (const value of ['yes', { allow: true }, 1, undefined]) {
    expect(await evaluatePrimaryTableRule(() => value, true, 'delete', null)).toBe(false);
    expect(await evaluatePrimaryTableRule(async () => value, true, 'delete', null)).toBe(false);
  }
});

it('denies exceptions and timeouts and releases settled timers', async () => {
  vi.useFakeTimers();
  const fail = () => { throw new Error('rule failed'); };
  expect(await evaluatePrimaryTableRule(fail, true, 'read', null)).toBe(false);
  expect(await evaluatePrimaryTableRule(async () => fail(), true, 'read', null)).toBe(false);
  expect(await evaluatePrimaryTableRule(async () => true, true, 'read', null)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  const pending = evaluatePrimaryTableRule(() => new Promise(() => {}), true, 'read', null);
  await vi.advanceTimersByTimeAsync(50);
  await expect(pending).resolves.toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
