import { describe, expect, it, vi } from 'vitest';
import { getInternalKv, getNamedKv, requireInternalKv } from '../lib/worker-bindings.js';
import { kvRoute } from '../routes/kv.js';
import type { Env } from '../types.js';

function fixtureBinding() {
  return { get: vi.fn().mockResolvedValue(null), put: vi.fn(), delete: vi.fn(), list: vi.fn() };
}

describe('KV request composition', () => {
  it('uses only own namespace configuration and the explicitly selected runtime binding', async () => {
    const app = fixtureBinding();
    const internal = fixtureBinding();
    const bindings = { KV: internal, APP_CACHE: app } as unknown as Env;
    const catalog = { own: { binding: 'APP_CACHE' }, trusted: { binding: 'KV' } };
    const config = { kv: Object.assign(Object.create({ inherited: { binding: 'KV' } }), catalog) };

    expect(getNamedKv(config, bindings, 'inherited')).toBeUndefined();
    await getNamedKv(config, bindings, 'own')?.get('app-key');
    await requireInternalKv(bindings).get('internal-key');
    expect(app.get).toHaveBeenCalledExactlyOnceWith('app-key');
    expect(internal.get).toHaveBeenCalledExactlyOnceWith('internal-key');
    expect(getInternalKv(undefined)).toBeUndefined();
  });

  it('does not expose the internal namespace on the HTTP KV route even under a configured alias', async () => {
    const internal = fixtureBinding();
    const response = await kvRoute.request('/internal-alias', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FlareBase-Service-Key': 'fixture-root' },
      body: JSON.stringify({ action: 'get', key: 'fixture-key' }),
    }, {
      KV: internal,
      FIXTURE_KV_KEY: 'fixture-root',
      FLAREBASE_CONFIG: {
        kv: { 'internal-alias': { binding: 'KV' } },
        serviceKeys: { keys: [{ kid: 'root', tier: 'root', secretSource: 'dashboard', secretRef: 'FIXTURE_KV_KEY' }] },
      },
    } as unknown as Env);

    expect(response.status).toBe(404);
    expect(internal.get).not.toHaveBeenCalled();
  });
});
