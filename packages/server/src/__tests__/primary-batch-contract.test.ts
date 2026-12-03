import { describe, expect, it } from 'vitest';
import {
  PRIMARY_BATCH_MAX_BODY_BYTES, PRIMARY_BATCH_MAX_DATA_BYTES, PRIMARY_BATCH_MAX_RECORDS,
  primaryBatchBody, primaryFilterBatchBody,
} from '../lib/primary-batch-contract.js';

describe('primary batch request contract', () => {
  it('fixes public limits by operation count and UTF-8 body/working-set bytes', () => {
    expect(PRIMARY_BATCH_MAX_RECORDS).toBe(100);
    expect(PRIMARY_BATCH_MAX_BODY_BYTES).toBe(1_048_576);
    expect(PRIMARY_BATCH_MAX_DATA_BYTES).toBe(8_388_608);
  });

  it('checks the combined number of writes rather than limiting each array independently', () => {
    const input = {
      inserts: Array.from({ length: 33 }, () => ({})),
      updates: Array.from({ length: 33 }, (_, index) => ({ id: `u-${index}`, data: {} })),
      deletes: Array.from({ length: 34 }, (_, index) => `d-${index}`),
    };
    expect(primaryBatchBody.safeParse(input).success).toBe(true);
    expect(primaryBatchBody.safeParse({ ...input, inserts: [...input.inserts, {}] }).success).toBe(false);
    expect(primaryBatchBody.safeParse({ inserts: [] }).success).toBe(false);
  });

  it('requires a filter and accepts no limit or pagination fields', () => {
    const valid = { action: 'delete', filter: [['owner', '==', 'people']] };
    expect(primaryFilterBatchBody.safeParse(valid).success).toBe(true);
    expect(primaryFilterBatchBody.safeParse({ ...valid, limit: 1 }).success).toBe(false);
    expect(primaryFilterBatchBody.safeParse({ ...valid, filter: [] }).success).toBe(false);
    expect(primaryFilterBatchBody.safeParse({ ...valid, action: 'update' }).success).toBe(false);
  });
});
