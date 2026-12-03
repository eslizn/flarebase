import {
  SCHEDULED_DELIVERY_CHUNK_SIZE,
  scheduledDeliveryKey,
  shouldRetryScheduledDelivery,
  type ManagedScheduleLane,
  type ScheduledDeliveryClaim,
  type ScheduledDeliveryClaimRequest,
  type ScheduledDeliveryInspectionRequest,
  type ScheduledDeliveryKey,
  type ScheduledDeliverySettlement,
  type ScheduledDeliveryState,
  type ScheduledDeliveryStateStatus,
  type ScheduledDeliveryStore,
} from '@flarebase/ports';

interface SchedulerD1Statement {
  bind(...values: unknown[]): SchedulerD1Statement;
}

/** Primary D1 operations used by the scheduler's internal delivery ledger. */
export interface SchedulerD1Binding {
  prepare(sql: string): SchedulerD1Statement;
  batch(statements: SchedulerD1Statement[]): Promise<Array<{ results?: unknown[] }>>;
}

interface ScheduledDeliveryRow {
  cron: string;
  scheduled_time: number;
  item_id: string;
  lane: ManagedScheduleLane;
  status: ScheduledDeliveryStateStatus;
  attempt: number;
  started_at: number;
  lease_expires_at: number | null;
  settled_at: number | null;
  last_error: string | null;
}

const SCHEDULED_DELIVERY_TABLE = '_scheduled_delivery_items';
export const SCHEDULED_DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const SCHEDULED_DELIVERY_PRUNE_LIMIT = 5_000;

export const SCHEDULED_DELIVERY_SCHEMA = `
CREATE TABLE IF NOT EXISTS ${SCHEDULED_DELIVERY_TABLE} (
  cron TEXT NOT NULL,
  scheduled_time INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('app-function', 'plugin-function', 'extra-cron', 'system')),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'timed_out', 'uncertain')),
  attempt INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  lease_expires_at INTEGER,
  settled_at INTEGER,
  last_error TEXT,
  PRIMARY KEY (cron, scheduled_time, item_id)
);
CREATE INDEX IF NOT EXISTS _scheduled_delivery_items_settled_idx
  ON ${SCHEDULED_DELIVERY_TABLE} (settled_at, status);
`;

const scheduledSchemaPromises = new WeakMap<object, Promise<void>>();

function preparedStatement(
  db: SchedulerD1Binding,
  sql: string,
  params: unknown[] = [],
): SchedulerD1Statement {
  const statement = db.prepare(sql);
  return params.length > 0 ? statement.bind(...params) : statement;
}

async function ensureScheduledDeliverySchema(db: SchedulerD1Binding): Promise<void> {
  const existing = scheduledSchemaPromises.get(db as object);
  if (existing) return existing;

  const statements = SCHEDULED_DELIVERY_SCHEMA.split(/;\s*\n/)
    .map((sql) => sql.trim())
    .filter(Boolean)
    .map((sql) => preparedStatement(db, sql));
  const pending = db.batch(statements).then(() => undefined).catch((error) => {
    scheduledSchemaPromises.delete(db as object);
    throw error;
  });
  scheduledSchemaPromises.set(db as object, pending);
  return pending;
}

function rowToState(row: ScheduledDeliveryRow): ScheduledDeliveryState {
  return {
    cron: row.cron,
    scheduledTime: Number(row.scheduled_time),
    itemId: row.item_id,
    lane: row.lane,
    status: row.status,
    attempt: Number(row.attempt),
    startedAt: Number(row.started_at),
    leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
    settledAt: row.settled_at === null ? null : Number(row.settled_at),
    lastError: row.last_error,
  };
}

function rowFromResult(result: unknown): ScheduledDeliveryRow | undefined {
  return (result as { results?: ScheduledDeliveryRow[] }).results?.[0];
}

function claimFromExisting(
  request: ScheduledDeliveryClaimRequest,
  state: ScheduledDeliveryState,
): ScheduledDeliveryClaim {
  const reason = state.status === 'running'
    ? 'in_flight'
    : state.status;
  return { request, state, claimed: false, reason };
}

interface D1ScheduledDeliveryStoreOptions {
  ensureSchema?: (db: SchedulerD1Binding) => Promise<void>;
}

/** Durable item cursor backed by the primary DB. */
export class D1ScheduledDeliveryStore implements ScheduledDeliveryStore {
  private readonly ensureSchema: (db: SchedulerD1Binding) => Promise<void>;

  constructor(
    private readonly db: SchedulerD1Binding,
    options: D1ScheduledDeliveryStoreOptions = {},
  ) {
    this.ensureSchema = options.ensureSchema ?? ensureScheduledDeliverySchema;
  }

  private async loadMany(
    requests: ScheduledDeliveryClaimRequest[],
  ): Promise<Map<string, ScheduledDeliveryState>> {
    if (requests.length === 0) return new Map();
    const results = await this.db.batch(requests.map((request) => preparedStatement(
      this.db,
      `SELECT cron, scheduled_time, item_id, lane, status, attempt, started_at,
              lease_expires_at, settled_at, last_error
       FROM ${SCHEDULED_DELIVERY_TABLE}
       WHERE cron = ? AND scheduled_time = ? AND item_id = ?`,
      [request.cron, request.scheduledTime, request.itemId],
    )));
    const states = new Map<string, ScheduledDeliveryState>();
    results.forEach((result, index) => {
      const row = rowFromResult(result);
      const request = requests[index];
      if (row && request) states.set(scheduledDeliveryKey(request), rowToState(row));
    });
    return states;
  }

  async claimMany(requests: ScheduledDeliveryClaimRequest[]): Promise<ScheduledDeliveryClaim[]> {
    if (requests.length === 0) return [];
    await this.ensureSchema(this.db);

    const seen = new Set<string>();
    for (const request of requests) {
      const key = scheduledDeliveryKey(request);
      if (seen.has(key)) throw new Error(`Duplicate scheduled delivery claim ${key}.`);
      seen.add(key);
    }

    const allClaims: ScheduledDeliveryClaim[] = [];
    for (let offset = 0; offset < requests.length; offset += SCHEDULED_DELIVERY_CHUNK_SIZE) {
      const chunk = requests.slice(offset, offset + SCHEDULED_DELIVERY_CHUNK_SIZE);
      const inserted = await this.db.batch(chunk.map((request) => preparedStatement(
        this.db,
        `INSERT OR IGNORE INTO ${SCHEDULED_DELIVERY_TABLE}
          (cron, scheduled_time, item_id, lane, status, attempt, started_at,
           lease_expires_at, settled_at, last_error)
         VALUES (?, ?, ?, ?, 'running', 1, ?, ?, NULL, NULL)
         RETURNING cron, scheduled_time, item_id, lane, status, attempt, started_at,
                   lease_expires_at, settled_at, last_error`,
        [
          request.cron,
          request.scheduledTime,
          request.itemId,
          request.lane,
          request.now,
          request.leaseExpiresAt,
        ],
      )));

      const claimsByKey = new Map<string, ScheduledDeliveryClaim>();
      const unresolved: ScheduledDeliveryClaimRequest[] = [];
      inserted.forEach((result, index) => {
        const request = chunk[index];
        const row = rowFromResult(result);
        if (!request) return;
        if (!row) {
          unresolved.push(request);
          return;
        }
        const state = rowToState(row);
        claimsByKey.set(scheduledDeliveryKey(request), {
          request,
          state,
          claimed: true,
          reason: 'new',
        });
      });

      let existing = await this.loadMany(unresolved);
      const expired: Array<{ request: ScheduledDeliveryClaimRequest; state: ScheduledDeliveryState }> = [];
      const retries: Array<{ request: ScheduledDeliveryClaimRequest; state: ScheduledDeliveryState }> = [];

      for (const request of unresolved) {
        const state = existing.get(scheduledDeliveryKey(request));
        if (!state) throw new Error(`Scheduled delivery cursor disappeared for ${scheduledDeliveryKey(request)}.`);
        if (
          state.status === 'running'
          && state.leaseExpiresAt !== null
          && state.leaseExpiresAt <= request.now
        ) {
          expired.push({ request, state });
        } else if (shouldRetryScheduledDelivery(state.status, request.retry)) {
          retries.push({ request, state });
        } else {
          claimsByKey.set(scheduledDeliveryKey(request), claimFromExisting(request, state));
        }
      }

      if (expired.length > 0) {
        const results = await this.db.batch(expired.map(({ request, state }) => preparedStatement(
          this.db,
          `UPDATE ${SCHEDULED_DELIVERY_TABLE}
           SET status = 'uncertain', settled_at = ?, lease_expires_at = NULL,
               last_error = 'lease_expired_without_settlement'
           WHERE cron = ? AND scheduled_time = ? AND item_id = ?
             AND status = 'running' AND attempt = ? AND lease_expires_at <= ?
           RETURNING cron, scheduled_time, item_id, lane, status, attempt, started_at,
                     lease_expires_at, settled_at, last_error`,
          [
            request.now,
            request.cron,
            request.scheduledTime,
            request.itemId,
            state.attempt,
            request.now,
          ],
        )));
        const raced: ScheduledDeliveryClaimRequest[] = [];
        results.forEach((result, index) => {
          const candidate = expired[index];
          if (!candidate) return;
          const row = rowFromResult(result);
          if (!row) {
            raced.push(candidate.request);
            return;
          }
          claimsByKey.set(
            scheduledDeliveryKey(candidate.request),
            claimFromExisting(candidate.request, rowToState(row)),
          );
        });
        if (raced.length > 0) {
          const current = await this.loadMany(raced);
          for (const request of raced) {
            const state = current.get(scheduledDeliveryKey(request));
            if (!state) throw new Error(`Scheduled delivery cursor disappeared for ${scheduledDeliveryKey(request)}.`);
            claimsByKey.set(scheduledDeliveryKey(request), claimFromExisting(request, state));
          }
        }
      }

      if (retries.length > 0) {
        const results = await this.db.batch(retries.map(({ request, state }) => preparedStatement(
          this.db,
          `UPDATE ${SCHEDULED_DELIVERY_TABLE}
           SET status = 'running', attempt = attempt + 1, started_at = ?,
               lease_expires_at = ?, settled_at = NULL, last_error = NULL
           WHERE cron = ? AND scheduled_time = ? AND item_id = ?
             AND attempt = ? AND status IN ('failed', 'timed_out', 'uncertain')
           RETURNING cron, scheduled_time, item_id, lane, status, attempt, started_at,
                     lease_expires_at, settled_at, last_error`,
          [
            request.now,
            request.leaseExpiresAt,
            request.cron,
            request.scheduledTime,
            request.itemId,
            state.attempt,
          ],
        )));
        const raced: ScheduledDeliveryClaimRequest[] = [];
        results.forEach((result, index) => {
          const candidate = retries[index];
          if (!candidate) return;
          const row = rowFromResult(result);
          if (!row) {
            raced.push(candidate.request);
            return;
          }
          claimsByKey.set(scheduledDeliveryKey(candidate.request), {
            request: candidate.request,
            state: rowToState(row),
            claimed: true,
            reason: 'retry',
          });
        });
        if (raced.length > 0) {
          existing = await this.loadMany(raced);
          for (const request of raced) {
            const state = existing.get(scheduledDeliveryKey(request));
            if (!state) throw new Error(`Scheduled delivery cursor disappeared for ${scheduledDeliveryKey(request)}.`);
            claimsByKey.set(scheduledDeliveryKey(request), claimFromExisting(request, state));
          }
        }
      }

      for (const request of chunk) {
        const claim = claimsByKey.get(scheduledDeliveryKey(request));
        if (!claim) throw new Error(`Scheduled delivery claim was not resolved for ${scheduledDeliveryKey(request)}.`);
        allClaims.push(claim);
      }
    }
    return allClaims;
  }

  async inspectMany(
    requests: ScheduledDeliveryInspectionRequest[],
  ): Promise<Array<ScheduledDeliveryState | null>> {
    if (requests.length === 0) return [];
    await this.ensureSchema(this.db);
    await this.prune(Math.max(...requests.map(({ now }) => now)));
    const states = await this.loadMany(requests.map((request) => ({
      ...request,
      lane: 'system',
      leaseExpiresAt: request.now + 1,
      retry: false,
    })));
    return requests.map((request) => states.get(scheduledDeliveryKey(request)) ?? null);
  }

  async settleMany(settlements: ScheduledDeliverySettlement[]): Promise<void> {
    if (settlements.length === 0) return;
    await this.ensureSchema(this.db);

    const stale: string[] = [];
    for (let offset = 0; offset < settlements.length; offset += SCHEDULED_DELIVERY_CHUNK_SIZE) {
      const chunk = settlements.slice(offset, offset + SCHEDULED_DELIVERY_CHUNK_SIZE);
      const results = await this.db.batch(chunk.map((settlement) => preparedStatement(
        this.db,
        `UPDATE ${SCHEDULED_DELIVERY_TABLE}
         SET status = ?, settled_at = ?, lease_expires_at = NULL, last_error = ?
         WHERE cron = ? AND scheduled_time = ? AND item_id = ?
           AND status IN ('running', 'uncertain') AND attempt = ?
         RETURNING cron, scheduled_time, item_id, lane, status, attempt, started_at,
                   lease_expires_at, settled_at, last_error`,
        [
          settlement.status,
          settlement.settledAt,
          settlement.error,
          settlement.cron,
          settlement.scheduledTime,
          settlement.itemId,
          settlement.attempt,
        ],
      )));
      results.forEach((result, index) => {
        if (!rowFromResult(result) && chunk[index]) {
          stale.push(scheduledDeliveryKey(chunk[index] as ScheduledDeliverySettlement));
        }
      });
    }
    if (stale.length > 0) {
      throw new Error(`Scheduled delivery settlement lost its running claim: ${stale.join(', ')}.`);
    }
  }

  async prune(now: number): Promise<void> {
    await this.ensureSchema(this.db);
    const cutoff = now - SCHEDULED_DELIVERY_RETENTION_MS;
    await this.db.batch([
      preparedStatement(
        this.db,
        `UPDATE ${SCHEDULED_DELIVERY_TABLE}
         SET status = 'uncertain', settled_at = ?, lease_expires_at = NULL,
             last_error = 'lease_expired_without_settlement'
         WHERE rowid IN (
           SELECT rowid FROM ${SCHEDULED_DELIVERY_TABLE}
           WHERE status = 'running' AND lease_expires_at <= ?
           ORDER BY lease_expires_at ASC
           LIMIT ?
         )`,
        [now, now, SCHEDULED_DELIVERY_PRUNE_LIMIT],
      ),
      preparedStatement(
        this.db,
        `DELETE FROM ${SCHEDULED_DELIVERY_TABLE}
         WHERE rowid IN (
           SELECT rowid FROM ${SCHEDULED_DELIVERY_TABLE}
           WHERE status <> 'running' AND settled_at < ?
           ORDER BY settled_at ASC
           LIMIT ?
         )`,
        [cutoff, SCHEDULED_DELIVERY_PRUNE_LIMIT],
      ),
    ]);
  }
}
