import {
  createDurableActorPort,
  type DurableActorBinding,
} from '@flarebase/adapter-realtime';
import type { OAuthStatePort } from '@flarebase/ports';

const ACTOR_PREFIX = 'flarebase-oauth-state-v1:';
const COORDINATOR = 'https://oauth-state.internal/internal';

/** Bind the strongly consistent coordinator; no KV authority or fallback. */
export function cloudflareOAuthState<Id>(
  binding: DurableActorBinding<Id, Request, Response>,
  now: () => number = () => Date.now(),
): OAuthStatePort {
  const actors = createDurableActorPort(binding);
  async function request(
    key: string,
    path: string,
    method: 'POST' | 'DELETE',
    fields: Record<string, unknown>,
    operation: string,
  ): Promise<Response> {
    const result = await actors.fetch(ACTOR_PREFIX + key, new Request(`${COORDINATOR}/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, ...fields }),
    }));
    if (!result.ok) throw new Error(`OAuth ${operation} failed: ${result.status}`);
    return result;
  }

  return {
    async put(key, value, ttlSeconds) {
      await request(key, 'oauth-state', 'POST', { value, expiresAt: now() + ttlSeconds * 1000 }, 'state coordinator write');
    },
    async consume(key) {
      const result = await request(key, 'oauth-state', 'DELETE', {}, 'state coordinator consume');
      const body = await result.json() as { value?: unknown };
      return typeof body.value === 'string' ? body.value : null;
    },
    async claim(key, claimId, leaseMs = 30_000) {
      const result = await request(key, 'oauth-completion/claim', 'POST', { claimId, leaseMs }, 'completion claim');
      const body = await result.json() as { status?: unknown; value?: unknown };
      if (body.status === 'claimed' && typeof body.value === 'string') {
        return { status: 'claimed', value: body.value, claimId };
      }
      if (body.status === 'completed' && typeof body.value === 'string') {
        return { status: 'completed', value: body.value };
      }
      if (body.status === 'in-progress') return { status: 'in-progress' };
      return { status: 'missing' };
    },
    async renew(key, claimId, leaseMs = 30_000) {
      const result = await request(key, 'oauth-completion/renew', 'POST', { claimId, leaseMs }, 'completion claim renewal');
      const body = await result.json() as { renewed?: unknown };
      return body.renewed === true;
    },
    async checkpoint(key, claimId, value) {
      await request(key, 'oauth-completion/checkpoint', 'POST', { claimId, value }, 'completion checkpoint');
    },
    async complete(key, claimId, value, ttlSeconds) {
      await request(key, 'oauth-completion/complete', 'POST',
        { claimId, value, expiresAt: now() + ttlSeconds * 1000 }, 'completion result write');
    },
    async release(key, claimId) {
      await request(key, 'oauth-completion/release', 'POST', { claimId }, 'completion claim release');
    },
  };
}
