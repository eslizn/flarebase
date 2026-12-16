import { bindCloudflareDeploy } from '../src/lib/bind-cloudflare-deploy.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeCloudflareDeployManifest,
} from '../src/lib/cloudflare-deploy-manifest.js';
import { parseWranglerResourceConfig } from '../src/lib/cloudflare-wrangler-resources.js';
import { buildManagedD1DatabaseName } from '../src/lib/managed-resource-names.js';
import { _internals as destroyInternals } from '../src/commands/destroy.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseWranglerResourceConfig', () => {
  it('extracts worker name and R2 bucket metadata', () => {
    const config = parseWranglerResourceConfig(`
name = "room-realtime-suite-flarebase"
account_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

[[r2_buckets]]
binding = "STORAGE"
bucket_name = "room-realtime-suite-flarebase-storage"
jurisdiction = "eu"
`);

    expect(config.workerName).toBe('room-realtime-suite-flarebase');
    expect(config.accountId).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(config.r2Buckets).toEqual([
      {
        binding: 'STORAGE',
        bucketName: 'room-realtime-suite-flarebase-storage',
        jurisdiction: 'eu',
      },
    ]);
  });

  it('accepts an indented TOML literal string for the top-level Worker name', () => {
    const config = parseWranglerResourceConfig([
      "   name = 'literal-worker'",
      '[env.staging]',
      'name = "must-not-shadow-root"',
    ].join('\n'));

    expect(config.workerName).toBe('literal-worker');
  });

  it('extracts vectorize indexes from wrangler.toml', () => {
    const config = parseWranglerResourceConfig(`
name = "my-worker"

[[vectorize]]
binding = "VECTORIZE_EMBEDDINGS"
index_name = "flarebase-embeddings"

[[vectorize]]
binding = "VECTORIZE_SEARCH"
index_name = "flarebase-search"
`);

    expect(config.vectorizeIndexes).toEqual([
      { binding: 'VECTORIZE_EMBEDDINGS', indexName: 'flarebase-embeddings' },
      { binding: 'VECTORIZE_SEARCH', indexName: 'flarebase-search' },
    ]);
  });


});

describe('normalizeCloudflareDeployManifest', () => {
  it('upgrades legacy v1 manifests to v2 resource records', () => {
    const manifest = normalizeCloudflareDeployManifest({
      version: 1,
      deployedAt: '2026-03-10T00:00:00.000Z',
      accountId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      worker: {
        name: 'example-worker',
        url: 'https://example-worker.workers.dev',
      },
      resources: [
        { type: 'kv_namespace', name: 'internal', binding: 'KV', id: 'ns-1' },
      ],
    });

    expect(manifest).toEqual({
      version: 2,
      deployedAt: '2026-03-10T00:00:00.000Z',
      accountId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      worker: {
        name: 'example-worker',
        url: 'https://example-worker.workers.dev',
      },
      resources: [
        {
          type: 'kv_namespace',
          name: 'internal',
          binding: 'KV',
          id: 'ns-1',
          managed: false,
          source: 'existing',
          metadata: { legacyOwnershipUnverified: true },
        },
      ],
    });
  });

  it('rejects corrupted ownership metadata instead of defaulting it to managed', () => {
    const base = {
      version: 2,
      deployedAt: '2026-03-10T00:00:00.000Z',
      accountId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      worker: { name: 'example-worker', url: 'https://example-worker.workers.dev' },
    };
    expect(normalizeCloudflareDeployManifest({
      ...base,
      resources: [{ type: 'r2_bucket', name: 'storage', managed: 'false' }],
    })).toBeNull();
    expect(normalizeCloudflareDeployManifest({
      ...base,
      resources: [{ type: 'r2_bucket', name: 'storage', source: 'guessed' }],
    })).toBeNull();
    expect(normalizeCloudflareDeployManifest({
      ...base,
      resources: [{ type: 'unknown', name: 'storage' }],
    })).toBeNull();
  });
});

describe('destroy account continuity', () => {
  it('refuses to target manifest resources through a different authenticated account', () => {
    const manifest = normalizeCloudflareDeployManifest({
      version: 2,
      deployedAt: '2026-03-10T00:00:00.000Z',
      accountId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      worker: { name: 'example-worker', url: 'https://example-worker.workers.dev' },
      resources: [],
    });
    expect(manifest).not.toBeNull();
    expect(() => destroyInternals.assertCloudflareAccountContinuity(
      manifest,
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      'destroy',
    )).toThrow(/target unrelated resources.*Authenticate to the recorded account/is);
  });

  it('requires a completed manifest even for a dry-run', () => {
    expect(() => destroyInternals.assertDestroyManifestAuthority(
      null,
      '/synthetic/.flarebase/cloudflare-deploy-manifest.json',
    )).toThrow(/requires a trusted Cloudflare deploy manifest/i);
  });

  describe('primary D1 destroy preflight', () => {
    const accountId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const databaseId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
    const databaseName = 'example-worker-primary';

    it('verifies the account-bound exact ID and name using a read-only request', async () => {
      const fetchMock = vi.fn().mockResolvedValue(Response.json({
        success: true, result: { uuid: databaseId, name: databaseName },
      }));
      vi.stubGlobal('fetch', fetchMock);
      await bindCloudflareDeploy({ accountId, apiToken: 'synthetic-token' }).database.verifyOwned({ id: databaseId, name: databaseName });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}?fields=uuid,name`,
      );
      expect(fetchMock.mock.calls[0][1].method ?? 'GET').toBe('GET');
    });

    it.each([
      { success: true, result: { uuid: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb', name: databaseName } },
      { success: true, result: { uuid: databaseId, name: 'unrelated-db' } },
      { success: false, result: { uuid: databaseId, name: databaseName } },
      null,
    ])('fails closed on unverified response %j', async (body) => {
      const fetchMock = vi.fn().mockResolvedValue(Response.json(body));
      vi.stubGlobal('fetch', fetchMock);
      await expect(bindCloudflareDeploy({ accountId, apiToken: 'synthetic-token' }).database.verifyOwned({ id: databaseId, name: databaseName }))
        .rejects.toThrow(/cannot verify the owned primary DB/i);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('refuses deletion when the account cannot see the recorded ID', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
      vi.stubGlobal('fetch', fetchMock);
      await expect(bindCloudflareDeploy({ accountId, apiToken: 'synthetic-token' }).database.verifyOwned({ id: databaseId, name: databaseName }))
        .rejects.toThrow(/HTTP 404/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('percent-encodes D1 IDs in deletion API paths and confirms success', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    const accountId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    await bindCloudflareDeploy({ accountId, apiToken: 'synthetic-token' }).database.deleteVerified('db/../escape?#');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/db%2F..%2Fescape%3F%23`,
    );

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: false })));
    await expect(bindCloudflareDeploy({ accountId, apiToken: 'synthetic-token' }).database.deleteVerified('db-id'))
      .rejects.toThrow(/did not confirm success/i);
  });
});

describe('listOwnedDestroyResources', () => {
  it('treats Cloudflare "could not be found" responses as already deleted for the older resource API', () => {
    expect(destroyInternals.isAlreadyDeletedError('A request to the Cloudflare API failed: could not be found')).toBe(true);
  });

  it('never turns unmarked storage records, external resources or retired databases into deletion targets', () => {
    const resources = destroyInternals.listOwnedDestroyResources({
      version: 2,
      deployedAt: '2026-03-10T00:00:00.000Z',
      accountId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      worker: { name: 'example-worker', url: 'https://example-worker.workers.dev' },
      resources: [
        { type: 'r2_bucket', name: 'old-storage', id: 'old-storage', binding: 'STORAGE', managed: false, source: 'existing' },
        { type: 'hyperdrive', name: 'legacy', binding: 'POSTGRES', id: 'legacy-id', managed: true, source: 'created' },
        { type: 'd1_database', name: 'auth', binding: 'AUTH_DB', id: '11111111-2222-4333-8444-555555555555', managed: true, source: 'created' },
        { type: 'd1_database', name: 'primary', binding: 'DB', id: '22222222-2222-4333-8444-555555555555', managed: true, source: 'created' },
        { type: 'kv_namespace', name: 'external', binding: 'EXTERNAL', managed: false, source: 'manual' },
        { type: 'vectorize', name: 'search', binding: 'SEARCH', id: 'search-index', managed: false, source: 'manual' },
      ],
    });
    expect(resources).toEqual([]);
  });

  it('keeps a marked primary D1 without using any names from Wrangler', () => {
    const primary = {
      type: 'd1_database' as const, name: 'primary', binding: 'DB', id: 'a'.repeat(32),
      managed: true, source: 'created' as const,
      metadata: { primaryD1Ownership: 'lean-core-v1', resourceName: buildManagedD1DatabaseName('example-worker', 'primary') },
    };
    expect(destroyInternals.listOwnedDestroyResources({
      version: 2, deployedAt: '2026-03-10T00:00:00.000Z', accountId: 'a'.repeat(32),
      worker: { name: 'example-worker', url: '' }, resources: [primary],
    })).toEqual([primary]);
  });
});
