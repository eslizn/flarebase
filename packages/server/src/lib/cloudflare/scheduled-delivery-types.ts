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
}

/**
 * A settled handler failure is known not to be running and is safe to reclaim
 * on ordinary provider redelivery. Timeout and lease-loss outcomes
 * remain ambiguous and must not start a new attempt on redelivery.
 */
export function shouldRetryScheduledDelivery(
  status: ScheduledDeliveryStateStatus,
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
  prune?(now: number): Promise<void>;
}

export function scheduledDeliveryKey(key: ScheduledDeliveryKey): string {
  return JSON.stringify([key.cron, key.scheduledTime, key.itemId]);
}
