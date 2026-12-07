import { env, runInDurableObject } from 'cloudflare:test';
import { getOAuthStateCoordinator } from '../../src/lib/worker-bindings.js';
import type { Env } from '../../src/types.js';

export const oauthStateFixture = () => getOAuthStateCoordinator(env as Env);

/** Read-only test inspection; using consume here would change the assertion's subject. */
export function readOAuthStateFixture(key: string): Promise<string | null> {
  const namespace = (env as Env).AUTH;
  const stub = namespace.get(namespace.idFromName(`flarebase-oauth-state-v1:${key}`));
  return runInDurableObject(stub, async (_actor: unknown, state: DurableObjectState) => {
    const record = await state.storage.get<{ value: string | null }>(`oauth:${key}`);
    return record?.value ?? null;
  });
}
