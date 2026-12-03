import {
  SCHEDULED_DELIVERY_CHUNK_SIZE,
  scheduledDeliveryKey,
  type ManagedScheduleLane,
  type RuntimeBackground,
  type ScheduledDeliveryClaim,
  type ScheduledDeliveryKey,
  type ScheduledDeliverySettlement,
  type ScheduledDeliveryStore,
} from '@flarebase/ports';
import {
  SYSTEM_MAINTENANCE_CRON,
  SYSTEM_MAINTENANCE_SCHEDULE_ID,
  appFunctionScheduleIdentity,
  extraCronScheduleIdentity,
  normalizeCronExpression,
  pluginFunctionScheduleIdentity,
  MAX_SELF_HOST_SCHEDULE_ERROR_UTF8_BYTES,
  truncateUtf8,
  type FunctionDefinition,
} from '@flarebase/shared';

export interface ManagedScheduledTarget {
  id: string;
  cron: string;
  lane: ManagedScheduleLane;
  name?: string;
  definition?: FunctionDefinition;
}

export interface ResolveManagedScheduledTargetsOptions {
  cron: string;
  functions: Array<{ name: string; definition: FunctionDefinition }>;
  pluginFunctions?: ReadonlyMap<string, { pluginName: string; functionName: string }>;
  extraCrons?: readonly string[];
}

/**
 * Resolve only targets owned by the exact provider/launcher cron identity.
 * Timestamp matching is deliberately absent: overlapping expressions are
 * separate managed wakes and must never cross-route.
 */
export function resolveManagedScheduledTargets(
  options: ResolveManagedScheduledTargetsOptions,
): ManagedScheduledTarget[] {
  const eventCron = normalizeCronExpression(options.cron);
  const targets: ManagedScheduledTarget[] = [];

  for (const { name, definition } of options.functions) {
    if (definition.trigger.type !== 'schedule') continue;
    const triggerCron = normalizeCronExpression(definition.trigger.cron);
    if (triggerCron !== eventCron) continue;

    const plugin = options.pluginFunctions?.get(name);
    if (plugin) {
      targets.push({
        id: pluginFunctionScheduleIdentity(plugin.pluginName, plugin.functionName),
        cron: eventCron,
        lane: 'plugin-function',
        name,
        definition,
      });
      continue;
    }

    const separator = name.lastIndexOf('#');
    const route = separator === -1 ? name : name.slice(0, separator);
    const exportName = separator === -1 ? 'default' : name.slice(separator + 1);
    targets.push({
      id: appFunctionScheduleIdentity(route, exportName),
      cron: eventCron,
      lane: 'app-function',
      name,
      definition,
    });
  }

  const extraCrons = new Set(
    (options.extraCrons ?? []).map((cron) => normalizeCronExpression(cron)),
  );
  if (extraCrons.has(eventCron)) {
    targets.push({
      id: extraCronScheduleIdentity(eventCron),
      cron: eventCron,
      lane: 'extra-cron',
    });
  }

  if (eventCron === SYSTEM_MAINTENANCE_CRON) {
    targets.push({
      id: SYSTEM_MAINTENANCE_SCHEDULE_ID,
      cron: eventCron,
      lane: 'system',
    });
  }

  targets.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  for (let index = 1; index < targets.length; index += 1) {
    if (targets[index - 1]?.id === targets[index]?.id) {
      throw new Error(`Duplicate runtime managed schedule identity '${targets[index]?.id}'.`);
    }
  }
  return targets;
}

export const SCHEDULED_DELIVERY_HANDLER_CONCURRENCY = 8;
export const MAX_COALESCED_SCHEDULE_IDENTITIES = 64;
export const MAX_TRACKED_SCHEDULE_WAIT_UNTIL = 256;

export interface ScheduledExecutionMetadata extends ScheduledDeliveryKey {
  attempt: number;
  deliveryId: string;
}

export interface ScheduledDeliveryItem {
  id: string;
  lane: ManagedScheduleLane;
  mode?: 'execute' | 'reconcile';
  run(metadata: ScheduledExecutionMetadata): Promise<unknown>;
}

export interface ScheduledDeliveryEnvelope {
  cron: string;
  scheduledTime: number;
  items: ScheduledDeliveryItem[];
}

export type ScheduledDeliveryOutcomeStatus =
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'duplicate'
  | 'in_flight'
  | 'uncertain';

export interface ScheduledDeliveryOutcome extends ScheduledDeliveryKey {
  lane: ManagedScheduleLane;
  status: ScheduledDeliveryOutcomeStatus;
  attempt: number;
  executed: boolean;
  retryable: boolean;
  error?: string;
}

export interface ScheduledDeliveryReport {
  complete: boolean;
  outcomes: ScheduledDeliveryOutcome[];
}

export interface ExecuteScheduledDeliveriesOptions {
  store: ScheduledDeliveryStore;
  timeoutMs: number;
  leaseMs?: number;
  now?: () => number;
  /** Keep late settlement attached to the current Worker/ScheduledEvent lifetime. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface PendingDeliveryItem {
  ordinal: number;
  key: ScheduledDeliveryKey;
  item: ScheduledDeliveryItem;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return truncateUtf8(message, MAX_SELF_HOST_SCHEDULE_ERROR_UTF8_BYTES);
}

function deliveryId(key: ScheduledDeliveryKey): string {
  return `${key.scheduledTime}:${encodeURIComponent(key.cron)}:${key.itemId}`;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  limit: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next;
      next += 1;
      const value = values[index];
      if (value !== undefined) results[index] = await mapper(value);
    }
  });
  await Promise.all(workers);
  return results;
}

async function runClaimedItem(
  pending: PendingDeliveryItem,
  claim: ScheduledDeliveryClaim,
  timeoutMs: number,
  now: () => number,
): Promise<{
  outcome: ScheduledDeliveryOutcome;
  settlement?: ScheduledDeliverySettlement;
  lateSettlement?: Promise<ScheduledDeliverySettlement>;
}> {
  const metadata: ScheduledExecutionMetadata = {
    ...pending.key,
    attempt: claim.state.attempt,
    deliveryId: deliveryId(pending.key),
  };
  const work = Promise.resolve().then(() => pending.item.run(metadata));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ type: 'timeout' }>((resolve) => {
    timer = setTimeout(() => resolve({ type: 'timeout' }), timeoutMs);
  });
  const completion = work.then(
    () => ({ type: 'succeeded' as const }),
    (error) => ({ type: 'failed' as const, error }),
  );
  const result = await Promise.race([completion, timeout]);
  if (timer !== undefined) clearTimeout(timer);

  if (result.type === 'timeout') {
    // The platform cannot kill arbitrary user promises. Leave the durable
    // claim running and settle it only when the original promise terminates.
    // Reconciliation can observe running/succeeded/failed/uncertain state but
    // can never admit a second mutation while this attempt may still be live.
    const error = `Scheduled item '${pending.item.id}' timed out after ${timeoutMs}ms.`;
    return {
      outcome: {
        ...pending.key,
        lane: pending.item.lane,
        status: 'timed_out',
        attempt: claim.state.attempt,
        executed: true,
        retryable: true,
        error,
      },
      lateSettlement: work.then(
        () => ({
          ...pending.key,
          attempt: claim.state.attempt,
          status: 'succeeded' as const,
          settledAt: now(),
          error: null,
        }),
        (lateError) => ({
          ...pending.key,
          attempt: claim.state.attempt,
          status: 'failed' as const,
          settledAt: now(),
          error: describeError(lateError),
        }),
      ),
    };
  }

  if (result.type === 'failed') {
    const error = describeError(result.error);
    return {
      outcome: {
        ...pending.key,
        lane: pending.item.lane,
        status: 'failed',
        attempt: claim.state.attempt,
        executed: true,
        retryable: true,
        error,
      },
      settlement: {
        ...pending.key,
        attempt: claim.state.attempt,
        status: 'failed',
        settledAt: now(),
        error,
      },
    };
  }

  return {
    outcome: {
      ...pending.key,
      lane: pending.item.lane,
      status: 'succeeded',
      attempt: claim.state.attempt,
      executed: true,
      retryable: false,
    },
    settlement: {
      ...pending.key,
      attempt: claim.state.attempt,
      status: 'succeeded',
      settledAt: now(),
      error: null,
    },
  };
}

/**
 * Execute a bounded set of exact cron envelopes. Durable claims and settlements
 * are batched in bounded chunks; work beyond one chunk drains immediately.
 */
export async function executeScheduledDeliveries(
  envelopes: ScheduledDeliveryEnvelope[],
  options: ExecuteScheduledDeliveriesOptions,
): Promise<ScheduledDeliveryReport> {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error('Scheduled delivery timeoutMs must be a positive finite number.');
  }
  if (envelopes.length > MAX_COALESCED_SCHEDULE_IDENTITIES) {
    throw new Error(
      `Scheduled delivery contains ${envelopes.length} cron identities; maximum is ${MAX_COALESCED_SCHEDULE_IDENTITIES}.`,
    );
  }

  const now = options.now ?? Date.now;
  const leaseMs = options.leaseMs ?? Math.max(60_000, options.timeoutMs * 2);
  if (!Number.isFinite(leaseMs) || leaseMs <= options.timeoutMs) {
    throw new Error('Scheduled delivery leaseMs must be finite and greater than timeoutMs.');
  }

  const pending: PendingDeliveryItem[] = [];
  const seen = new Set<string>();
  for (const envelope of envelopes) {
    const cron = normalizeCronExpression(envelope.cron);
    if (!Number.isSafeInteger(envelope.scheduledTime) || envelope.scheduledTime < 0) {
      throw new Error('Scheduled delivery scheduledTime must be a non-negative safe integer.');
    }
    for (const item of envelope.items) {
      const key: ScheduledDeliveryKey = {
        cron,
        scheduledTime: envelope.scheduledTime,
        itemId: item.id,
      };
      const serialized = scheduledDeliveryKey(key);
      if (seen.has(serialized)) {
        throw new Error(`Coalesced scheduled delivery repeats identity ${serialized}.`);
      }
      seen.add(serialized);
      pending.push({ ordinal: pending.length, key, item });
    }
  }

  const outcomes: Array<{ ordinal: number; outcome: ScheduledDeliveryOutcome }> = [];
  for (let offset = 0; offset < pending.length; offset += SCHEDULED_DELIVERY_CHUNK_SIZE) {
    const chunk = pending.slice(offset, offset + SCHEDULED_DELIVERY_CHUNK_SIZE);
    const reconciliation = chunk.filter(({ item }) => item.mode === 'reconcile');
    if (reconciliation.length > 0) {
      if (!options.store.inspectMany) {
        throw new Error('Scheduled delivery store does not support non-mutating reconciliation.');
      }
      const inspected = await options.store.inspectMany(reconciliation.map(({ key }) => ({
        ...key,
        now: now(),
      })));
      if (inspected.length !== reconciliation.length) {
        throw new Error('Scheduled delivery store returned a partial reconciliation result.');
      }
      inspected.forEach((state, index) => {
        const item = reconciliation[index];
        if (!item) return;
        if (!state) {
          throw new Error(`Scheduled delivery reconciliation has no durable claim for ${scheduledDeliveryKey(item.key)}.`);
        }
        const status: ScheduledDeliveryOutcomeStatus = state.status === 'succeeded'
          ? 'duplicate'
          : state.status === 'running'
            ? 'in_flight'
            : state.status;
        outcomes.push({
          ordinal: item.ordinal,
          outcome: {
            ...item.key,
            lane: item.item.lane,
            status,
            attempt: state.attempt,
            executed: false,
            retryable: status === 'failed' || status === 'timed_out' || status === 'uncertain',
            ...(state.lastError ? { error: state.lastError } : {}),
          },
        });
      });
    }

    const executable = chunk.filter(({ item }) => item.mode !== 'reconcile');
    if (executable.length === 0) continue;
    const claimNow = now();
    const claims = await options.store.claimMany(executable.map(({ key, item }) => ({
      ...key,
      lane: item.lane,
      now: claimNow,
      leaseExpiresAt: claimNow + leaseMs,
      retry: false,
    })));
    if (claims.length !== executable.length) {
      throw new Error('Scheduled delivery store returned a partial claim result.');
    }

    const claimed: Array<{ pending: PendingDeliveryItem; claim: ScheduledDeliveryClaim }> = [];
    claims.forEach((claim, index) => {
      const item = executable[index];
      if (!item) return;
      if (claim.claimed) {
        claimed.push({ pending: item, claim });
        return;
      }
      const status: ScheduledDeliveryOutcomeStatus = claim.state.status === 'succeeded'
        ? 'duplicate'
        : claim.state.status === 'running'
          ? 'in_flight'
          : claim.state.status;
      outcomes.push({
        ordinal: item.ordinal,
        outcome: {
          ...item.key,
          lane: item.item.lane,
          status,
          attempt: claim.state.attempt,
          executed: false,
          retryable: status === 'failed' || status === 'timed_out' || status === 'uncertain',
          ...(claim.state.lastError ? { error: claim.state.lastError } : {}),
        },
      });
    });

    const executed = await mapWithConcurrency(
      claimed,
      SCHEDULED_DELIVERY_HANDLER_CONCURRENCY,
      ({ pending: item, claim }) => runClaimedItem(item, claim, options.timeoutMs, now),
    );
    await options.store.settleMany(executed.flatMap(({ settlement }) => (
      settlement ? [settlement] : []
    )));
    for (const result of executed) {
      if (!result.lateSettlement) continue;
      const lateSettlement = result.lateSettlement
        .then((settlement) => options.store.settleMany([settlement]))
        .catch((error) => {
          console.error('[FlareBase] Late scheduled delivery settlement failed', describeError(error));
        });
      if (options.waitUntil) options.waitUntil(lateSettlement);
      else void lateSettlement;
    }
    executed.forEach(({ outcome }, index) => {
      const item = claimed[index]?.pending;
      if (item) outcomes.push({ ordinal: item.ordinal, outcome });
    });
  }

  outcomes.sort((left, right) => left.ordinal - right.ordinal);
  const ordered = outcomes.map(({ outcome }) => outcome);
  return {
    complete: ordered.every(({ status }) => status === 'succeeded' || status === 'duplicate'),
    outcomes: ordered,
  };
}

type TrackedWaitUntilResult =
  | { ok: true }
  | { ok: false; error: unknown };

/** Await a function handler and every waitUntil promise it registered. */
export async function executeWithTrackedWaitUntil(
  handler: (executionContext: RuntimeBackground) => Promise<unknown>,
): Promise<void> {
  const tracked: Array<Promise<TrackedWaitUntilResult>> = [];
  const executionContext: RuntimeBackground = {
    waitUntil(promise: Promise<unknown>) {
      if (tracked.length >= MAX_TRACKED_SCHEDULE_WAIT_UNTIL) {
        throw new Error(
          `A scheduled function registered more than ${MAX_TRACKED_SCHEDULE_WAIT_UNTIL} waitUntil promises.`,
        );
      }
      tracked.push(Promise.resolve(promise).then(
        () => ({ ok: true as const }),
        (error) => ({ ok: false as const, error }),
      ));
    },
  };

  const failures: unknown[] = [];
  try {
    await handler(executionContext);
  } catch (error) {
    failures.push(error);
  }

  let offset = 0;
  while (offset < tracked.length) {
    const current = tracked.slice(offset);
    offset = tracked.length;
    const settled = await Promise.all(current);
    for (const result of settled) {
      if (!result.ok) failures.push(result.error);
    }
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, 'Scheduled function or waitUntil work failed.');
  }
}
