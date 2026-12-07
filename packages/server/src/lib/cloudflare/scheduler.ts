import { D1ScheduledDeliveryStore, type SchedulerD1Binding } from './scheduled-delivery-store.js';
import type { ScheduledDeliveryStore } from './scheduled-delivery-types.js';

/** Delivery claims and settlements use the single primary D1 database, never an actor cursor. */
export function cloudflareScheduleStore(db?: SchedulerD1Binding): ScheduledDeliveryStore {
  if (!db) throw new Error('DB D1 binding is required for durable scheduled delivery.');
  return new D1ScheduledDeliveryStore(db);
}
