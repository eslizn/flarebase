/**
 * Shared database live event emission helpers.
 *
 * Used by d1-handler.ts for background
 * event delivery to DatabaseLiveDO after successful CUD operations.
 */
import type { Env } from '../types.js';
import { cloudflareRealtime } from '@flarebase/platform-cloudflare';
import { getRuntimePort } from './request-ports.js';

export const DATABASE_LIVE_HUB_DO_NAME = 'database-live:hub';

export type FlatLiveChannel =
  | { kind: 'records'; table: string; docId?: string }
  | { kind: 'broadcast' | 'presence'; name: string };

export type FlatLiveChange = {
  type: 'added' | 'modified' | 'removed';
  docId: string;
  data: Record<string, unknown>;
  /** Private input to Live membership evaluation, never sent to a socket. */
  before?: Record<string, unknown>;
};

export function parseFlatLiveChannel(channel: unknown): FlatLiveChannel | null {
  if (typeof channel !== 'string') return null;
  const [prefix, subject, detail, ...rest] = channel.split(':');
  if (prefix !== 'dblive' || !subject || rest.length || detail === '') return null;
  if (subject === '$broadcast' || subject === '$presence') {
    return detail && /^[A-Za-z0-9_.-]{1,128}$/.test(detail)
      ? { kind: subject === '$broadcast' ? 'broadcast' : 'presence', name: detail }
      : null;
  }
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(subject)) return null;
  return { kind: 'records', table: subject, ...(detail !== undefined ? { docId: detail } : {}) };
}

async function publishFlatLive(env: Pick<Env, 'DATABASE_LIVE'>, topic: string, message: unknown): Promise<void> {
  if (!env.DATABASE_LIVE) return;
  const pubSub = cloudflareRealtime(env.DATABASE_LIVE, DATABASE_LIVE_HUB_DO_NAME, '/internal/primary-publish');
  await pubSub.publish({ topic, deliveryId: getRuntimePort(env).uuid(), message });
}

export async function emitFlatLiveChanges(
  env: Pick<Env, 'DATABASE_LIVE'>,
  table: string,
  changes: readonly FlatLiveChange[],
  batch = false,
): Promise<void> {
  if (changes.length === 0) return;
  const timestamp = new Date(getRuntimePort(env).now()).toISOString();
  await publishFlatLive(env, `dblive:${table}`, {
    type: 'changes',
    batch,
    changes: changes.map(change => ({ ...change, timestamp })),
  });
}

export async function publishFlatLiveBroadcast(
  env: Pick<Env, 'DATABASE_LIVE'>,
  channel: string,
  event: string,
  payload: unknown,
): Promise<void> {
  const target = parseFlatLiveChannel(channel);
  if (!target || target.kind === 'records') throw new Error('Broadcasts require a custom Live channel.');
  await publishFlatLive(env, channel, { type: 'broadcast', event, payload: payload ?? {} });
}
