export interface SchedulerWake {
  readonly cron: string;
  readonly scheduledTime: number;
}

/** Plan provider registration and dispatch a single provider wake to the scheduler. */
export interface SchedulerPort<Registration, NativeWake> {
  registration(crons: readonly string[]): Registration;
  dispatch<Result>(event: NativeWake, deliver: (wake: SchedulerWake) => Promise<Result>): Promise<Result>;
}

/** A durable actor owns one alarm; application scheduling policy stays in the caller. */
export interface SchedulerAlarmPort {
  next(): Promise<number | null>;
  scheduleAt(epochMs: number): Promise<void>;
}

export const SCHEDULED_DELIVERY_CHUNK_SIZE = 64;

export type ManagedScheduleLane =
  | 'app-function'
  | 'plugin-function'
  | 'extra-cron'
  | 'system';

export type ScheduledDeliveryStateStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'uncertain';

export interface ScheduledDeliveryKey {
  cron: string;
  scheduledTime: number;
  itemId: string;
}

export interface ScheduledDeliveryState extends ScheduledDeliveryKey {
  lane: ManagedScheduleLane;
  status: ScheduledDeliveryStateStatus;
  attempt: number;
  startedAt: number;
  leaseExpiresAt: number | null;
  settledAt: number | null;
  lastError: string | null;
}

export interface ScheduledDeliveryClaimRequest extends ScheduledDeliveryKey {
  lane: ManagedScheduleLane;
  now: number;
  leaseExpiresAt: number;
  /** Protocol marker; ambiguous timeout/uncertain outcomes never authorize a new mutation. */
  retry: boolean;
}

/**
 * A settled handler failure is known not to be running and is safe to reclaim
 * on ordinary provider/self-host redelivery. Timeout and lease-loss outcomes
 * remain ambiguous and require an explicit reconciliation decision.
 */
export function shouldRetryScheduledDelivery(
  status: ScheduledDeliveryStateStatus,
  _explicitRetry: boolean,
): boolean {
  return status === 'failed';
}

export interface ScheduledDeliveryClaim {
  request: ScheduledDeliveryClaimRequest;
  state: ScheduledDeliveryState;
  claimed: boolean;
  reason:
    | 'new'
    | 'retry'
    | 'succeeded'
    | 'in_flight'
    | 'failed'
    | 'timed_out'
    | 'uncertain';
}

export interface ScheduledDeliverySettlement extends ScheduledDeliveryKey {
  attempt: number;
  status: 'succeeded' | 'failed' | 'timed_out';
  settledAt: number;
  error: string | null;
}

export interface ScheduledDeliveryStore {
  claimMany(requests: ScheduledDeliveryClaimRequest[]): Promise<ScheduledDeliveryClaim[]>;
  settleMany(settlements: ScheduledDeliverySettlement[]): Promise<void>;
  inspectMany?(requests: ScheduledDeliveryInspectionRequest[]): Promise<Array<ScheduledDeliveryState | null>>;
  prune?(now: number): Promise<void>;
}

export interface ScheduledDeliveryInspectionRequest extends ScheduledDeliveryKey {
  now: number;
}

export function scheduledDeliveryKey(key: ScheduledDeliveryKey): string {
  return JSON.stringify([key.cron, key.scheduledTime, key.itemId]);
}
