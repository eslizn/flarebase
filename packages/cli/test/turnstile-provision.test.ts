import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  finalizeTurnstileProvision,
  injectCaptchaSiteKey,
  provisionTurnstile as provision,
} from '../src/lib/turnstile-provision.js';

import { deleteOwnedTurnstile } from '@flarebase/shared';
import { finalizeTurnstileOwnership, openTurnstileOwnership, ownedTurnstileFromManifest, turnstileManifestRecord } from '../src/lib/cloudflare-turnstile-ownership.js';
import { writeCloudflareDeployManifest, type CloudflareDeployManifest } from '../src/lib/cloudflare-deploy-manifest.js';
import { resolveProjectWorkerName } from '../src/lib/project-runtime.js';

const createdOn = '2026-12-03T00:02:03.123456Z';
const accountId = '0123456789abcdef0123456789abcdef';
const workerId = 'a'.repeat(32);
let ownedSiteKey: string | undefined;
const identity = (siteKey: string, workerName = 'synthetic-app') => ({
  name: workerName + '-captcha', siteKey, createdOn, workerId,
});
const makeManifest = (resources: CloudflareDeployManifest['resources'], workerName = 'synthetic-app'): CloudflareDeployManifest => ({
  version: 2, deployedAt: '2026-12-03T00:02:03.123Z', accountId,
  worker: { name: workerName, url: '', ownership: { format: 'lean-core-v1', id: workerId, createdOn } }, resources,
});
const provisionTurnstile = (
  captcha: Parameters<typeof provision>[0], dir: string, config: Record<string, unknown>,
  account?: string, beforeMutation?: () => Promise<void>,
) => {
  const workerName = resolveProjectWorkerName(dir);
  const context = captcha === true ? openTurnstileOwnership(
    dir, { accountId, workerId, workerName },
    ownedSiteKey ? makeManifest([turnstileManifestRecord(identity(ownedSiteKey, workerName), ['api.example.test'])], workerName) : null,
    true,
  ) : undefined;
  if (account !== undefined && account !== accountId) throw new Error('Unexpected synthetic account');
  return provision(captcha, config, context, beforeMutation);
};

let projectDir: string;
let originalApiToken: string | undefined;
let originalAccountId: string | undefined;
let originalTurnstileSecret: string | undefined;

const absentWorkerResponse = () => new Response(JSON.stringify({
  success: false,
  errors: [{ code: 10090, message: 'Worker not found' }],
}), { status: 404 });

const noDeploymentResponse = () => new Response(JSON.stringify({
  success: true,
  result: { deployments: [] },
}));

const deploymentResponse = (
  versions: Array<{ version_id: string; percentage: number }>,
) => new Response(JSON.stringify({
  success: true,
  result: { deployments: [{ versions }] },
}));

const captchaBindingsResponse = (siteKey: string, hostnames: string[]) => new Response(JSON.stringify({
  success: true,
  result: {
    resources: { bindings: [
      { name: 'CAPTCHA_SITE_KEY', type: 'plain_text', text: siteKey },
      { name: 'CAPTCHA_HOSTNAMES', type: 'plain_text', text: hostnames.join(',') },
    ] },
  },
}));

beforeEach(() => {
  ownedSiteKey = undefined;
  projectDir = mkdtempSync(join(tmpdir(), 'flarebase-turnstile-'));
  writeFileSync(join(projectDir, 'wrangler.toml'), 'name = "synthetic-app"\n[vars]\nEXISTING = "yes"\n');
  originalApiToken = process.env.CLOUDFLARE_API_TOKEN;
  originalAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  originalTurnstileSecret = process.env.TURNSTILE_SECRET;
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
  if (originalApiToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
  else process.env.CLOUDFLARE_API_TOKEN = originalApiToken;
  if (originalAccountId === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
  else process.env.CLOUDFLARE_ACCOUNT_ID = originalAccountId;
  if (originalTurnstileSecret === undefined) delete process.env.TURNSTILE_SECRET;
  else process.env.TURNSTILE_SECRET = originalTurnstileSecret;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Turnstile deployment contract', () => {
  it('requires exact hostnames even with manual keys', async () => {
    await expect(provisionTurnstile(
      { siteKey: 'site', secretKey: 'secret' },
      projectDir,
      { release: true, captcha: { siteKey: 'site', secretKey: 'secret' } },
    )).rejects.toThrow(/1-10 exact hostnames/i);
  });

  it('returns manual keys with hostnames derived from public origins', async () => {
    process.env.TURNSTILE_SECRET = 'secret';
    const result = await provisionTurnstile(
      { siteKey: 'site' },
      projectDir,
      {
        baseUrl: 'https://api.example.test',
        cors: { origin: ['https://app.example.test'] },
        captcha: { siteKey: 'site' },
      },
    );

    expect(result).toMatchObject({
      siteKey: 'site',
      secretKey: 'secret',
      hostnames: ['api.example.test', 'app.example.test'],
      managed: false,
    });
  });

  it('uses the selected manual CAPTCHA secret without mutating process.env', async () => {
    delete process.env.TURNSTILE_SECRET;
    await expect(provision(
      { siteKey: 'site' }, { baseUrl: 'https://api.example.test' },
      undefined, undefined, 'explicit-fixture',
    )).resolves.toMatchObject({ siteKey: 'site', secretKey: 'explicit-fixture', managed: false });
    expect(process.env.TURNSTILE_SECRET).toBeUndefined();
  });

  it('never reclassifies an owned widget as a manual key', async () => {
    const managed = identity('site-live');
    const owned = openTurnstileOwnership(projectDir, { accountId, workerId, workerName: 'synthetic-app' },
      makeManifest([turnstileManifestRecord(managed, ['api.example.test'])]), false);
    await expect(provision({ siteKey: managed.siteKey, secretKey: 'test-secret' }, {
      baseUrl: 'https://api.example.test',
    }, owned)).rejects.toThrow(/cannot be reclassified as manual/);
  });

  it('creates a managed widget with exact domains instead of an Any Hostname wildcard', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [] })))
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          name: 'synthetic-app-captcha',
          sitekey: 'managed-site',
          created_on: createdOn,
          secret: 'managed-secret',
          domains: ['api.example.test'],
        },
      })))
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [] })));
    vi.stubGlobal('fetch', fetchMock);

    const result = await provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    });

    expect(result?.hostnames).toEqual(['api.example.test']);
    const createRequest = fetchMock.mock.calls[4]![1] as RequestInit;
    expect(JSON.parse(String(createRequest.body))).toEqual({
      name: 'synthetic-app-captcha',
      domains: ['api.example.test'],
      mode: 'managed',
    });
  });

  it('keeps its recorded widget and stops if a same-name widget is created concurrently', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const own = {
      name: 'synthetic-app-captcha',
      sitekey: 'site-own',
      created_on: createdOn,
      secret: 'secret-own',
      domains: ['api.example.test'],
      mode: 'managed',
    };
    const other = { ...own, sitekey: 'site-other', secret: undefined };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [] })))
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: own })))
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: [other, own],
      })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    })).rejects.toThrow(/same-name Turnstile widget appeared.*without deleting/i);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    expect(JSON.parse(readFileSync(join(projectDir, '.flarebase', 'cloudflare-turnstile.pending.json'), 'utf8')))
      .toMatchObject({ state: 'pending', widget: { siteKey: 'site-own' } });
  });

  it('treats an existing Worker script with no deployment as a safe first-live path', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(noDeploymentResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [] })))
      .mockResolvedValueOnce(noDeploymentResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          name: 'synthetic-app-captcha',
          sitekey: 'stable-site',
          created_on: createdOn,
          secret: 'stable-secret',
          domains: ['api.example.test'],
        },
      })))
      .mockResolvedValueOnce(noDeploymentResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [] })));
    vi.stubGlobal('fetch', fetchMock);
    const beforeManagedMutation = vi.fn().mockResolvedValue(undefined);

    const result = await provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    }, undefined, beforeManagedMutation);

    expect(result).toMatchObject({
      siteKey: 'stable-site',
      secretKey: 'stable-secret',
      widgetName: 'synthetic-app-captcha',
    });
    expect(beforeManagedMutation).toHaveBeenCalledTimes(2);
    const createBody = JSON.parse(String((fetchMock.mock.calls[4]![1] as RequestInit).body));
    expect(createBody.name).toBe('synthetic-app-captcha');
  });

  it('uses the canonical literal Worker name and follows paginated widget listings', async () => {
    ownedSiteKey = 'managed-site';
    writeFileSync(
      join(projectDir, 'wrangler.toml'),
      "   name = 'literal-app'\n[vars]\nEXISTING = 'yes'\n",
    );
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const target = {
      name: 'literal-app-captcha',
      sitekey: 'managed-site',
      created_on: createdOn,
      domains: ['api.example.test'],
      mode: 'managed',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: [],
        result_info: { page: 1, per_page: 1000, total_count: 1001 },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: [target],
        result_info: { page: 2, per_page: 1000, total_count: 1001 },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...target, secret: 'managed-secret' },
      })));
    vi.stubGlobal('fetch', fetchMock);

    const result = await provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    });

    expect(result).toMatchObject({
      source: 'existing',
      widgetName: 'literal-app-captcha',
      siteKey: 'managed-site',
    });
    expect(String(fetchMock.mock.calls[1]![0])).toContain('filter=name%3Aliteral-app-captcha');
    expect(String(fetchMock.mock.calls[1]![0])).toContain('page=1');
    expect(String(fetchMock.mock.calls[2]![0])).toContain('page=2');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('preserves a concurrently pre-staged stable domain before a first live deployment', async () => {
    ownedSiteKey = 'managed-site';
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const existing = {
      name: 'synthetic-app-captcha',
      sitekey: 'managed-site',
      created_on: createdOn,
      secret: 'managed-secret',
      domains: ['old.example.test'],
      mode: 'managed',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [existing] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: existing,
      })))
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...existing, domains: ['future.example.test', 'old.example.test'] },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          ...existing,
          domains: ['api.example.test', 'future.example.test', 'old.example.test'],
        },
      })))
      .mockResolvedValueOnce(absentWorkerResponse());
    vi.stubGlobal('fetch', fetchMock);

    const result = await provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    });

    expect(result).toMatchObject({
      source: 'existing',
      siteKey: 'managed-site',
      secretKey: 'managed-secret',
      widgetName: 'synthetic-app-captcha',
      hostnames: ['api.example.test'],
      managedFinalize: {
        desiredHostnames: ['api.example.test'],
        stagedHostnames: ['api.example.test', 'future.example.test', 'old.example.test'],
      },
    });
    expect((fetchMock.mock.calls[5]![1] as RequestInit).method).toBe('PUT');
    expect(JSON.parse(String((fetchMock.mock.calls[5]![1] as RequestInit).body))).toEqual({
      name: 'synthetic-app-captcha',
      domains: ['api.example.test', 'future.example.test', 'old.example.test'],
      mode: 'managed',
    });
    expect(fetchMock.mock.calls.some((call) =>
      (call[1] as RequestInit | undefined)?.method === 'POST',
    )).toBe(false);
  });

  it('bounds a hung Turnstile Management API request', async () => {
    vi.useFakeTimers();
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })));

    const pending = provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    });
    const assertion = expect(pending).rejects.toThrow(/timed out after 10000ms/i);
    await vi.advanceTimersByTimeAsync(10_001);
    await assertion;
  });

  it('rejects an oversized Turnstile Management API response', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('x', {
      headers: { 'Content-Length': String(256 * 1024 + 1) },
    })));

    await expect(provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    })).rejects.toThrow(/exceeded 256 KiB/i);
  });

  it('reuses the stable exact tuple on a first-live deploy', async () => {
    ownedSiteKey = 'managed-site';
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const listItem = {
      name: 'synthetic-app-captcha',
      sitekey: 'managed-site',
      created_on: createdOn,
      domains: ['api.example.test'],
      mode: 'managed',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(absentWorkerResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [listItem] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...listItem, secret: 'managed-secret' },
      })));
    vi.stubGlobal('fetch', fetchMock);

    const result = await provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    });

    expect(result).toMatchObject({
      source: 'existing',
      siteKey: 'managed-site',
      secretKey: 'managed-secret',
      hostnames: ['api.example.test'],
    });
    expect((fetchMock.mock.calls[2]![1] as RequestInit | undefined)?.method).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('stages old∪new on the live widget and finalizes exact only for its own live Worker version', async () => {
    ownedSiteKey = 'site-live';
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const live = {
      name: 'synthetic-app-captcha',
      sitekey: 'site-live',
      created_on: createdOn,
      domains: ['old.example.test'],
      mode: 'managed',
    };
    const oldVersion = '11111111-1111-4111-8111-111111111111';
    const newVersion = '22222222-2222-4222-8222-222222222222';
    const fetchMock = vi.fn()
      // Lease-held authoritative state, immutable bindings, then widget list/detail.
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: oldVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(captchaBindingsResponse('site-live', ['old.example.test']))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: [live],
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...live, secret: 'same-secret' },
      })))
      // Recheck ownership and latest widget immediately before the exact PUT.
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: oldVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...live, secret: 'same-secret' },
      })))
      // Stage old∪new before Worker publish.
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          ...live,
          name: 'synthetic-app-captcha',
          domains: ['new.example.test', 'old.example.test'],
        },
      })))
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: oldVersion, percentage: 100,
      }]))
      // Finalizer ownership check and exact-hostname update.
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: newVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          ...live,
          name: 'synthetic-app-captcha',
          domains: ['new.example.test', 'old.example.test'],
        },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...live, name: 'synthetic-app-captcha', domains: ['new.example.test'] },
      })))
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: newVersion, percentage: 100,
      }]));
    vi.stubGlobal('fetch', fetchMock);
    const beforeManagedMutation = vi.fn().mockResolvedValue(undefined);

    const result = await provisionTurnstile(true, projectDir, {
      baseUrl: 'https://new.example.test',
      captcha: true,
    }, undefined, beforeManagedMutation);

    expect(result).toMatchObject({
      siteKey: 'site-live',
      secretKey: 'same-secret',
      hostnames: ['new.example.test'],
      managedFinalize: {
        workerName: 'synthetic-app',
        desiredHostnames: ['new.example.test'],
        stagedHostnames: ['new.example.test', 'old.example.test'],
      },
    });
    const stageBody = JSON.parse(String((fetchMock.mock.calls[6]![1] as RequestInit).body));
    expect(stageBody).toMatchObject({
      name: 'synthetic-app-captcha',
      domains: ['new.example.test', 'old.example.test'],
      mode: 'managed',
    });
    expect(beforeManagedMutation).toHaveBeenCalledTimes(2);

    await finalizeTurnstileProvision(
      result,
      '0123456789abcdef0123456789abcdef',
      newVersion,
    );
    const finalizeBody = JSON.parse(String((fetchMock.mock.calls[10]![1] as RequestInit).body));
    expect(finalizeBody.domains).toEqual(['new.example.test']);
    expect(fetchMock).toHaveBeenCalledTimes(12);
  });

  it('aborts before staging when the live Worker changes after the lease renewal', async () => {
    ownedSiteKey = 'site-live';
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const oldVersion = '11111111-1111-4111-8111-111111111111';
    const replacementVersion = '22222222-2222-4222-8222-222222222222';
    const live = {
      name: 'synthetic-app-captcha',
      sitekey: 'site-live',
      created_on: createdOn,
      secret: 'same-secret',
      domains: ['old.example.test'],
      mode: 'managed',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: oldVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(captchaBindingsResponse('site-live', ['old.example.test']))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [live] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: live })))
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: replacementVersion, percentage: 100,
      }]));
    vi.stubGlobal('fetch', fetchMock);
    const renewLease = vi.fn().mockResolvedValue(undefined);

    await expect(provisionTurnstile(true, projectDir, {
      baseUrl: 'https://new.example.test',
      captcha: true,
    }, undefined, renewLease)).rejects.toThrow(/changed before Turnstile staging.*no widget mutation/i);
    expect(renewLease).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.some((call) =>
      (call[1] as RequestInit | undefined)?.method === 'PUT',
    )).toBe(false);
  });

  it('restores replacement live hostnames when ownership changes during staging', async () => {
    ownedSiteKey = 'site-live';
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const oldVersion = '11111111-1111-4111-8111-111111111111';
    const replacementVersion = '22222222-2222-4222-8222-222222222222';
    const live = {
      name: 'synthetic-app-captcha',
      sitekey: 'site-live',
      created_on: createdOn,
      secret: 'same-secret',
      domains: ['old.example.test'],
      mode: 'managed',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: oldVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(captchaBindingsResponse('site-live', ['old.example.test']))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [live] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: live })))
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: oldVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: live })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...live, domains: ['new.example.test', 'old.example.test'] },
      })))
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: replacementVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(captchaBindingsResponse(
        'site-live',
        ['replacement.example.test'],
      ))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...live, domains: ['new.example.test', 'old.example.test'] },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          ...live,
          domains: ['new.example.test', 'old.example.test', 'replacement.example.test'],
        },
      })))
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: replacementVersion, percentage: 100,
      }]));
    vi.stubGlobal('fetch', fetchMock);

    await expect(provisionTurnstile(true, projectDir, {
      baseUrl: 'https://new.example.test',
      captcha: true,
    })).rejects.toThrow(/changed during Turnstile staging.*replacement live hostname set was restored/i);
    const restoreBody = JSON.parse(String((fetchMock.mock.calls[10]![1] as RequestInit).body));
    expect(restoreBody.domains).toContain('replacement.example.test');
  });

  it('does not adopt an unregistered widget even when a live deployment refers to its site key', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    const version = '11111111-1111-4111-8111-111111111111';
    const mock = vi.fn().mockResolvedValueOnce(deploymentResponse([{ version_id: version, percentage: 100 }]))
      .mockResolvedValueOnce(captchaBindingsResponse('unowned-live', ['api.example.test']));
    vi.stubGlobal('fetch', mock);
    await expect(provisionTurnstile(true, projectDir, { baseUrl: 'https://api.example.test' }))
      .rejects.toThrow(/without recorded ownership/);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('rejects an old∪new hostname transition above ten before mutating the widget', async () => {
    ownedSiteKey = 'site-live';
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const live = {
      name: 'synthetic-app-captcha',
      sitekey: 'site-live',
      created_on: createdOn,
      domains: Array.from({ length: 10 }, (_, index) => `old-${index}.example.test`),
      mode: 'managed',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: 'version-old', percentage: 100,
      }]))
      .mockResolvedValueOnce(captchaBindingsResponse(
        'site-live',
        Array.from({ length: 10 }, (_, index) => `old-${index}.example.test`),
      ))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: [live] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...live, secret: 'same-secret' },
      })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(provisionTurnstile(true, projectDir, {
      baseUrl: 'https://new.example.test',
      captcha: true,
    })).rejects.toThrow(/old∪new.*limit of 10|transition.*exceed/i);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.some((call) =>
      (call[1] as RequestInit | undefined)?.method === 'PUT',
    )).toBe(false);
  });

  it('leaves the staged union when a different Worker version is live at finalize time', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      success: true,
      result: { deployments: [{ versions: [{
        version_id: '33333333-3333-4333-8333-333333333333',
        percentage: 100,
      }] }] },
    })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(finalizeTurnstileProvision({
      siteKey: 'site-live',
      secretKey: 'same-secret',
      widgetName: 'synthetic-app-captcha',
      hostnames: ['new.example.test'],
      managed: true,
      source: 'existing',
      ownership: identity('site-live'),
      managedFinalize: {
        workerName: 'synthetic-app',
        widgetName: 'synthetic-app-captcha',
        widgetMode: 'managed',
        desiredHostnames: ['new.example.test'],
        stagedHostnames: ['new.example.test', 'old.example.test'],
      },
    }, '0123456789abcdef0123456789abcdef', 'expected-version'))
      .rejects.toThrow(/different or gradual Worker deployment.*staged.*left in place/i);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not exact-finalize when the owner-conditional lease renewal is lost', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    const expectedVersion = '11111111-2222-4333-8444-555555555555';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: expectedVersion,
        percentage: 100,
      }]))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          name: 'synthetic-app-captcha',
          sitekey: 'site-live',
          created_on: createdOn,
          mode: 'managed',
          domains: ['new.example.test', 'old.example.test'],
        },
      })));
    vi.stubGlobal('fetch', fetchMock);
    const renewLease = vi.fn().mockRejectedValue(new Error('deploy lease ownership was lost'));

    await expect(finalizeTurnstileProvision({
      siteKey: 'site-live',
      secretKey: 'same-secret',
      widgetName: 'synthetic-app-captcha',
      hostnames: ['new.example.test'],
      managed: true,
      source: 'existing',
      ownership: identity('site-live'),
      managedFinalize: {
        workerName: 'synthetic-app',
        widgetName: 'synthetic-app-captcha',
        widgetMode: 'managed',
        desiredHostnames: ['new.example.test'],
        stagedHostnames: ['new.example.test', 'old.example.test'],
      },
    }, '0123456789abcdef0123456789abcdef', expectedVersion, renewLease))
      .rejects.toThrow(/lease ownership was lost/i);
    expect(renewLease).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not exact-finalize over an unknown hostname staged by another deploy', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    const expectedVersion = '11111111-2222-4333-8444-555555555555';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: expectedVersion,
        percentage: 100,
      }]))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          name: 'synthetic-app-captcha',
          sitekey: 'site-live',
          created_on: createdOn,
          mode: 'managed',
          domains: ['new.example.test', 'old.example.test', 'other.example.test'],
        },
      })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(finalizeTurnstileProvision({
      siteKey: 'site-live',
      secretKey: 'same-secret',
      widgetName: 'synthetic-app-captcha',
      hostnames: ['new.example.test'],
      managed: true,
      source: 'existing',
      ownership: identity('site-live'),
      managedFinalize: {
        workerName: 'synthetic-app',
        widgetName: 'synthetic-app-captcha',
        widgetMode: 'managed',
        desiredHostnames: ['new.example.test'],
        stagedHostnames: ['new.example.test', 'old.example.test'],
      },
    }, '0123456789abcdef0123456789abcdef', expectedVersion))
      .rejects.toThrow(/widget changed after this deploy staged it.*left untouched/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.some((call) =>
      (call[1] as RequestInit | undefined)?.method === 'PUT',
    )).toBe(false);
  });

  it('restores the replacement live binding if ownership changes after exact finalization', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    const expectedVersion = '11111111-2222-4333-8444-555555555555';
    const widget = {
      name: 'synthetic-app-captcha',
      sitekey: 'site-live',
      created_on: createdOn,
      mode: 'managed',
    };
    const replacementVersion = '99999999-8888-4777-8666-555555555555';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: expectedVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...widget, domains: ['new.example.test', 'old.example.test'] },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...widget, domains: ['new.example.test'] },
      })))
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: replacementVersion, percentage: 100,
      }]))
      // The replacement actor staged `replacement`, but our exact PUT above
      // already erased it. Recovery must derive it from the live binding.
      .mockResolvedValueOnce(captchaBindingsResponse(
        'site-live',
        ['replacement.example.test'],
      ))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...widget, domains: ['new.example.test'] },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: {
          ...widget,
          domains: ['new.example.test', 'replacement.example.test'],
        },
      })))
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: replacementVersion, percentage: 100,
      }]));
    vi.stubGlobal('fetch', fetchMock);

    await expect(finalizeTurnstileProvision({
      siteKey: 'site-live',
      secretKey: 'same-secret',
      widgetName: widget.name,
      hostnames: ['new.example.test'],
      managed: true,
      source: 'existing',
      ownership: identity('site-live'),
      managedFinalize: {
        workerName: 'synthetic-app',
        widgetName: widget.name,
        widgetMode: 'managed',
        desiredHostnames: ['new.example.test'],
        stagedHostnames: ['new.example.test', 'old.example.test'],
      },
    }, '0123456789abcdef0123456789abcdef', expectedVersion))
      .rejects.toThrow(/ownership changed.*active Worker CAPTCHA hostname set was restored/i);
    const exactBody = JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body));
    const restoreBody = JSON.parse(String((fetchMock.mock.calls[6]![1] as RequestInit).body));
    expect(exactBody.domains).toEqual(['new.example.test']);
    expect(restoreBody.domains).toEqual([
      'new.example.test',
      'replacement.example.test',
    ]);
  });

  it('restores its live site-key slice during a replacement gradual deployment', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    const expectedVersion = '11111111-2222-4333-8444-555555555555';
    const gradualA = '33333333-3333-4333-8333-333333333333';
    const gradualB = '44444444-4444-4444-8444-444444444444';
    const widget = {
      name: 'synthetic-app-captcha',
      sitekey: 'site-live',
      created_on: createdOn,
      mode: 'managed',
    };
    const gradualDeployment = [
      { version_id: gradualA, percentage: 50 },
      { version_id: gradualB, percentage: 50 },
    ];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(deploymentResponse([{
        version_id: expectedVersion, percentage: 100,
      }]))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...widget, domains: ['new.example.test', 'old.example.test'] },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...widget, domains: ['new.example.test'] },
      })))
      .mockResolvedValueOnce(deploymentResponse(gradualDeployment))
      .mockResolvedValueOnce(captchaBindingsResponse('site-live', ['old.example.test']))
      .mockResolvedValueOnce(captchaBindingsResponse('site-other', ['other.example.test']))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...widget, domains: ['new.example.test'] },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        result: { ...widget, domains: ['new.example.test', 'old.example.test'] },
      })))
      .mockResolvedValueOnce(deploymentResponse(gradualDeployment));
    vi.stubGlobal('fetch', fetchMock);

    await expect(finalizeTurnstileProvision({
      siteKey: 'site-live',
      secretKey: 'same-secret',
      widgetName: widget.name,
      hostnames: ['new.example.test'],
      managed: true,
      source: 'existing',
      ownership: identity('site-live'),
      managedFinalize: {
        workerName: 'synthetic-app',
        widgetName: widget.name,
        widgetMode: 'managed',
        desiredHostnames: ['new.example.test'],
        stagedHostnames: ['new.example.test', 'old.example.test'],
      },
    }, '0123456789abcdef0123456789abcdef', expectedVersion))
      .rejects.toThrow(/ownership changed.*active Worker CAPTCHA hostname set was restored/i);
    const restoreBody = JSON.parse(String((fetchMock.mock.calls[7]![1] as RequestInit).body));
    expect(restoreBody.domains).toEqual(['new.example.test', 'old.example.test']);
  });

  it('refuses to mutate while a gradual deployment serves different CAPTCHA site keys', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-api-token';
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    const widgets = ['site-a', 'site-b'].map((sitekey) => ({
      name: `synthetic-app-captcha-${sitekey}`,
      sitekey,
      domains: ['old.example.test'],
      mode: 'managed',
    }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(deploymentResponse([
        { version_id: 'version-a', percentage: 50 },
        { version_id: 'version-b', percentage: 50 },
      ]))
      .mockResolvedValueOnce(captchaBindingsResponse('site-a', ['old.example.test']))
      .mockResolvedValueOnce(captchaBindingsResponse('site-b', ['new.example.test']))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: widgets })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(provisionTurnstile(true, projectDir, {
      baseUrl: 'https://new.example.test',
      captcha: true,
    })).rejects.toThrow(/multiple CAPTCHA site keys.*gradual deployment/i);
    expect(fetchMock.mock.calls.some((call) =>
      (call[1] as RequestInit | undefined)?.method === 'PUT',
    )).toBe(false);
  });

  it('does not claim an unregistered same-name widget from a first-live listing', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    const mock = vi.fn().mockResolvedValueOnce(noDeploymentResponse()).mockResolvedValueOnce(Response.json({
      success: true, result: [{ name: 'synthetic-app-captcha', sitekey: 'external-site' }],
    }));
    vi.stubGlobal('fetch', mock);
    await expect(provisionTurnstile(true, projectDir, { baseUrl: 'https://api.example.test' }))
      .rejects.toThrow(/exists without ownership proof/);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('keeps the exact returned identity durably without persisting the widget secret', () => {
    const target = { accountId, workerId, workerName: 'synthetic-app' };
    const state = join(projectDir, '.flarebase', 'cloudflare-turnstile.pending.json');
    const candidate = openTurnstileOwnership(projectDir, target, null, true);
    candidate.beginCreation();
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ ...target, version: 1, state: 'creating' });
    expect(() => openTurnstileOwnership(projectDir, target, null, true)).toThrow(/creation result is unknown/);
    const providerWidget = { name: identity('site-live').name, sitekey: 'site-live', created_on: createdOn, secret: 'not-persisted' };
    const proof = candidate.recordCreation({ name: providerWidget.name, siteKey: providerWidget.sitekey, createdOn: providerWidget.created_on });
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ ...target, version: 1, state: 'pending', widget: proof });
    expect(readFileSync(state, 'utf8')).not.toContain(providerWidget.secret);
    expect(openTurnstileOwnership(projectDir, target, null, true, true).proof).toEqual(proof);
    expect(() => openTurnstileOwnership(projectDir, { ...target, workerId: 'c'.repeat(32) }, null, true)).toThrow(/another account or Worker/);
    expect(() => openTurnstileOwnership(projectDir, target, null, false)).toThrow(/Restore managed CAPTCHA/);
    expect(() => finalizeTurnstileOwnership(projectDir, target, proof)).toThrow(/matching manifest/);
    const record = turnstileManifestRecord(proof, ['api.example.test']);
    writeCloudflareDeployManifest(projectDir, makeManifest([record]));
    finalizeTurnstileOwnership(projectDir, target, proof);
    expect(existsSync(state)).toBe(false);
    expect(() => openTurnstileOwnership(projectDir, target, null, true, true)).toThrow(/without its Turnstile ownership record/);
    expect(ownedTurnstileFromManifest(makeManifest([record]), { id: workerId, name: target.workerName })).toEqual(proof);
    expect(() => ownedTurnstileFromManifest(makeManifest([{ ...record, metadata: { siteKey: proof.siteKey } }]),
      { id: workerId, name: target.workerName })).toThrow(/unverified/);
  });

  it('verifies the exact widget before DELETE and stops on a mismatched generation', async () => {
    const proof = identity('site-live');
    const widget = (created_on: string) => Response.json({ success: true, result: {
      name: proof.name, sitekey: proof.siteKey, created_on, secret: 'never-used-for-deletion',
    } });
    const mock = vi.fn().mockResolvedValueOnce(widget('2026-12-03T00:02:03.123457Z'))
      .mockResolvedValueOnce(widget(createdOn)).mockResolvedValueOnce(Response.json({ success: true }));
    vi.stubGlobal('fetch', mock);
    await expect(deleteOwnedTurnstile(accountId, 'test-token', proof)).rejects.toThrow(/recorded Turnstile widget identity/);
    await deleteOwnedTurnstile(accountId, 'test-token', proof);
    const path = `https://api.cloudflare.com/client/v4/accounts/${accountId}/challenges/widgets/site-live`;
    expect(mock.mock.calls.map(([url, init]) => [url, init.method ?? 'GET'])).toEqual([[path, 'GET'], [path, 'GET'], [path, 'DELETE']]);
    await expect(deleteOwnedTurnstile(accountId, 'test-token', { ...proof, siteKey: 'unsafe/other' })).rejects.toThrow(/Invalid account or ownership/);
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('fails instead of continuing when managed provisioning credentials are absent', async () => {
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;

    await expect(provisionTurnstile(true, projectDir, {
      baseUrl: 'https://api.example.test',
      captcha: true,
    })).rejects.toThrow(/credentials are missing/i);
  });

  it('injects and replaces both the site key and hostname allowlist', () => {
    const wranglerPath = join(projectDir, 'wrangler.toml');

    injectCaptchaSiteKey(wranglerPath, 'site-one', ['api.example.test']);
    injectCaptchaSiteKey(wranglerPath, 'site-two', ['api.example.test', 'app.example.test']);

    const content = readFileSync(wranglerPath, 'utf8');
    expect(content.match(/^CAPTCHA_SITE_KEY\s*=/gm)).toHaveLength(1);
    expect(content.match(/^CAPTCHA_HOSTNAMES\s*=/gm)).toHaveLength(1);
    expect(content).toContain('CAPTCHA_SITE_KEY = "site-two"');
    expect(content).toContain('CAPTCHA_HOSTNAMES = "api.example.test,app.example.test"');
  });

  it('upserts only root vars when an environment table contains similarly named keys', () => {
    const wranglerPath = join(projectDir, 'wrangler.toml');
    writeFileSync(wranglerPath, [
      'name = "synthetic-app"',
      '[vars]',
      'EXISTING = "yes"',
      '',
      '[env.staging.vars]',
      'CAPTCHA_SITE_KEY = "staging-site"',
      'CAPTCHA_HOSTNAMES = "staging.example.test"',
      '',
    ].join('\n'));

    injectCaptchaSiteKey(wranglerPath, 'production-site', ['api.example.test']);

    const content = readFileSync(wranglerPath, 'utf8');
    const rootVars = content.match(/\[vars\]\n([\s\S]*?)\n\[env\.staging\.vars\]/)?.[1] ?? '';
    expect(rootVars).toContain('CAPTCHA_SITE_KEY = "production-site"');
    expect(rootVars).toContain('CAPTCHA_HOSTNAMES = "api.example.test"');
    expect(content).toContain('[env.staging.vars]\nCAPTCHA_SITE_KEY = "staging-site"');
    expect(content).toContain('CAPTCHA_HOSTNAMES = "staging.example.test"');
  });

  it('fails before mutation when top-level vars use an inline table', () => {
    const wranglerPath = join(projectDir, 'wrangler.toml');
    const original = [
      'name = "synthetic-app"',
      'vars = { EXISTING = "yes" }',
      '',
    ].join('\n');
    writeFileSync(wranglerPath, original);

    expect(() => injectCaptchaSiteKey(
      wranglerPath,
      'production-site',
      ['api.example.test'],
    )).toThrow(/top-level inline\/dotted `vars`.*\[vars\]/i);
    expect(readFileSync(wranglerPath, 'utf8')).toBe(original);
  });
});
