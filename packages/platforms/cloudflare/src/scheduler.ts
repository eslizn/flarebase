import { D1ScheduledDeliveryStore, type SchedulerD1Binding } from '@flarebase/adapter-scheduler';
import type { ScheduledDeliveryStore, SchedulerAlarmPort, SchedulerPort } from '@flarebase/ports';
import { normalizeCronExpression } from '@flarebase/shared';

interface CloudflareCronWake {
  readonly cron: string;
  readonly scheduledTime: number;
}

/** Cloudflare registers cron triggers on deploy; Worker events use the original cron identity. */
export const cloudflareScheduler: SchedulerPort<{ crons: string[] }, CloudflareCronWake> = {
  registration(crons) {
    return { crons: [...new Set(crons.map(normalizeCronExpression))].sort() };
  },
  async dispatch(event, deliver) {
    if (!Number.isSafeInteger(event.scheduledTime) || event.scheduledTime < 0 || event.scheduledTime > 8.64e15) {
      throw new Error('Cloudflare scheduledTime must be a valid, non-negative integer epoch in milliseconds.');
    }
    return deliver({ cron: normalizeCronExpression(event.cron), scheduledTime: event.scheduledTime });
  },
};

/** Delivery claims and settlements use the single primary D1 database, never an actor cursor. */
export function cloudflareScheduleStore(db?: SchedulerD1Binding): ScheduledDeliveryStore {
  if (!db) throw new Error('DB D1 binding is required for durable scheduled delivery.');
  return new D1ScheduledDeliveryStore(db);
}

export function cloudflareScheduleAlarm(storage: {
  getAlarm(): Promise<number | null>;
  setAlarm(epochMs: number): Promise<void>;
}): SchedulerAlarmPort {
  return {
    next: () => storage.getAlarm(),
    scheduleAt: (epochMs) => storage.setAlarm(epochMs),
  };
}
