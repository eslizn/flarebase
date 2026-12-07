import type { WorkerBackground } from './cloudflare/runtime-types.js';
import { normalizeCronExpression } from '@flarebase/shared';
import { cloudflareScheduleStore } from './cloudflare/scheduler.js';
import type { Env } from '../types.js';
import { ensureServerStartup } from './runtime-startup.js';
import {
  buildFunctionContext,
  getFunctionsByTrigger,
  getFunctionPluginName,
} from './functions.js';
import {
  executeScheduledDeliveries,
  executeWithTrackedWaitUntil,
  resolveManagedScheduledTargets,
  type ScheduledDeliveryReport,
} from './scheduled-delivery.js';
import { parseDuration } from './jwt.js';
import { resolveAuthDb } from './auth-db.js';
import { resolveRootServiceKey } from './service-key.js';
import { parseConfig } from './runtime-config.js';
import { cleanupExpiredSignedUploadGrants } from './signed-upload-grants.js';
import { getObjectStorage } from './worker-storage.js';

export async function executeManagedScheduledEvent(
  event: Pick<ScheduledEvent, 'cron' | 'scheduledTime'>,
  env: Env,
  executionContext?: WorkerBackground,
): Promise<ScheduledDeliveryReport> {
  if (!Number.isSafeInteger(event.scheduledTime) || event.scheduledTime < 0 || event.scheduledTime > 8.64e15) {
    throw new Error('Cloudflare scheduledTime must be a valid, non-negative integer epoch in milliseconds.');
  }
  const cron = normalizeCronExpression(event.cron);
  await ensureServerStartup();
  const config = parseConfig(env);
  const scheduleFns = getFunctionsByTrigger('schedule');
  const pluginFunctions = new Map<string, { pluginName: string; functionName: string }>();
  for (const plugin of config.plugins ?? []) {
    for (const functionName of Object.keys(plugin.functions ?? {})) {
      pluginFunctions.set(functionName, {
        pluginName: plugin.name,
        functionName,
      });
    }
  }

  const targets = resolveManagedScheduledTargets({
    cron,
    functions: scheduleFns,
    pluginFunctions,
    extraCrons: config.cloudflare?.extraCrons,
  });
  if (targets.length === 0) {
    throw new Error(`No managed schedule owns triggering cron '${cron}'.`);
  }
  if (targets.length > 64) {
    throw new Error(`Managed schedule request contains ${targets.length} targets; maximum is 64.`);
  }
  const timeoutStr = config.functions?.scheduleFunctionTimeout ?? '10s';
  const timeoutMs = parseDuration(timeoutStr) * 1000;
  const store = cloudflareScheduleStore(env.DB);
  if (targets.some(target => target.lane === 'system')) await store.prune?.(Date.now());

  const scheduledDate = new Date(event.scheduledTime);
  const runSystemMaintenance = async (): Promise<void> => {
    const operations = [
      (async () => {
        const authDb = resolveAuthDb(env as unknown as Record<string, unknown>);
        await authDb.ensureAuthSchema();
        await authDb.cleanExpiredSessions();
        if (config.auth?.anonymousAuth) {
          const retentionDays = config.auth.anonymousRetentionDays ?? 30;
          const deletedIds = await authDb.cleanStaleAnonymousAccounts(retentionDays);
          for (const id of deletedIds) await authDb.deleteAnon(id).catch(() => {});
        }
      })(),
      (async () => {
        if (env.STORAGE) {
          await cleanupExpiredSignedUploadGrants(getObjectStorage(env), event.scheduledTime);
        }
      })(),
    ];
    const settled = await Promise.allSettled(operations);
    const failures = settled
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (failures.length > 0) {
      throw new AggregateError(failures, 'FlareBase scheduled system maintenance failed.');
    }
  };

  const envelope = {
    cron,
    scheduledTime: event.scheduledTime,
    items: targets.map(target => ({
      id: target.id,
      lane: target.lane,
      run: async (metadata: {
        cron: string;
        scheduledTime: number;
        itemId: string;
        attempt: number;
        deliveryId: string;
      }) => {
        if (target.lane === 'system') {
          await runSystemMaintenance();
          return;
        }
        const { definition, name } = target;
        if (!definition || !name) return;
        await executeWithTrackedWaitUntil(async (executionContext) => {
          const fnCtx = buildFunctionContext({
            request: new Request(`http://internal/schedule/${encodeURIComponent(name)}`),
            auth: null,
            env,
            executionCtx: executionContext,
            config,
            pluginName: getFunctionPluginName(config, name, definition),
            serviceKey: resolveRootServiceKey(config, env),
            data: {
              before: undefined,
              after: {
                scheduledTime: scheduledDate.toISOString(),
                cron: metadata.cron,
                scheduleIdentity: metadata.itemId,
                deliveryId: metadata.deliveryId,
                attempt: metadata.attempt,
              },
            },
          });
          await definition.handler(fnCtx);
        });
      },
    })),
  };

  const report = await executeScheduledDeliveries([envelope], {
    store,
    timeoutMs,
    ...(executionContext
      ? { waitUntil: (promise: Promise<unknown>) => executionContext.waitUntil(promise) }
      : {}),
  });
  console.info('[FlareBase] Scheduled delivery completion', JSON.stringify({
    complete: report.complete,
    outcomes: report.outcomes.map(({
      cron,
      scheduledTime,
      itemId,
      lane,
      status,
      attempt,
      executed,
      retryable,
      error,
    }) => ({
      cron,
      scheduledTime,
      itemId,
      lane,
      status,
      attempt,
      executed,
      retryable,
      ...(error ? { error } : {}),
    })),
  }));
  return report;
}
