import { z } from './hono.js';

export const PRIMARY_BATCH_MAX_RECORDS = 100;
export const PRIMARY_BATCH_MAX_BODY_BYTES = 1024 * 1024;
export const PRIMARY_BATCH_MAX_DATA_BYTES = 8 * 1024 * 1024;

const record = z.record(z.string(), z.unknown());
const id = z.string().min(1);
const filter = z.tuple([z.string().min(1), z.string().min(1), z.unknown()]);

export const primaryBatchBody = z.strictObject({
  inserts: z.array(record).max(PRIMARY_BATCH_MAX_RECORDS).optional(),
  updates: z.array(z.strictObject({ id, data: record })).max(PRIMARY_BATCH_MAX_RECORDS).optional(),
  deletes: z.array(id).max(PRIMARY_BATCH_MAX_RECORDS).optional(),
}).superRefine(({ inserts, updates, deletes }, c) => {
  const count = (inserts?.length ?? 0) + (updates?.length ?? 0) + (deletes?.length ?? 0);
  if (count === 0) {
    c.addIssue({ code: 'custom', message: 'A batch requires at least one change.' });
  } else if (count > PRIMARY_BATCH_MAX_RECORDS) {
    c.addIssue({ code: 'custom', message: `A batch accepts at most ${PRIMARY_BATCH_MAX_RECORDS} changes.` });
  }
}).openapi({
  description: `1 to ${PRIMARY_BATCH_MAX_RECORDS} inserts, updates and deletes combined, committed atomically. IDs cannot repeat within a batch. The combined materialized data and row snapshots cannot exceed 8 MiB.`,
});

const predicates = {
  filter: z.array(filter).min(1),
  orFilter: z.array(filter).max(5).optional(),
};

export const primaryFilterBatchBody = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('update'), ...predicates, update: record }),
  z.strictObject({ action: z.literal('delete'), ...predicates }),
]).openapi({
  description: `All authorized matches commit together; more than ${PRIMARY_BATCH_MAX_RECORDS} authorized matches or 8 MiB of materialized data and row snapshots reject the request. No limit, truncation or continuation.`,
});

export type PrimaryBatchInput = z.infer<typeof primaryBatchBody>;
export type PrimaryFilterBatchInput = z.infer<typeof primaryFilterBatchBody>;
