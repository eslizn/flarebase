import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { SignJWT, jwtVerify } from 'jose';
import { renameBackingTable, startSidecar, type SidecarOptions } from '../src/lib/dev-sidecar.js';
import * as configEditor from '../src/lib/config-editor.js';

const realFetch = globalThis.fetch;

let projectDir: string;
let configPath: string;
let fetchMock: ReturnType<typeof vi.fn>;

function writeConfig(content: string): void {
  writeFileSync(configPath, content, 'utf-8');
}

function sidecarOptions(): SidecarOptions {
  return {
    port: 8788,
    workerPort: 8787,
    projectDir,
    configPath,
    adminSecret: 'secret',
  };
}

describe('renameBackingTable', () => {
  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'flarebase-sidecar-test-'));
    configPath = join(projectDir, 'flarebase.config.ts');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('signs one structured rename command rather than sending SQL', async () => {
    writeConfig(`import { defineConfig } from '@flarebase/shared';

export default defineConfig({
  database: {
    tables: {
      users: {
        schema: {
          name: { type: 'string' },
        },
      },
    },
  },
});
`);

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ renamed: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(renameBackingTable(sidecarOptions(), 'Bearer admin-token', 'users', 'accounts')).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8787/admin/api/data/dev/rename-table',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-token',
        }),
      }),
    );
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({ proof: expect.any(String) });
    const { payload } = await jwtVerify(body.proof, new TextEncoder().encode(sidecarOptions().adminSecret), {
      algorithms: ['HS256'],
      issuer: 'flarebase:dev-schema',
      audience: 'flarebase:rename-table',
      requiredClaims: ['iat', 'exp'],
    });
    expect(payload).toMatchObject({ oldName: 'users', newName: 'accounts', rollback: false });
  });

  it('treats a missing physical table as a no-op so config-only tables can still be renamed', async () => {
    writeConfig(`import { defineConfig } from '@flarebase/shared';

export default defineConfig({
  database: {
    tables: {
      drafts: {
        schema: {
          title: { type: 'string' },
        },
      },
    },
  },
});
`);

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ renamed: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      renameBackingTable(sidecarOptions(), 'Bearer admin-token', 'drafts', 'articles'),
    ).resolves.toBe(false);
  });

  it('fails closed for dynamic namespaces instead of pretending the rename is global', async () => {
    writeConfig(`import { defineConfig } from '@flarebase/shared';

export default defineConfig({
  databases: {
    workspace: {
      instance: true,
      tables: {
        members: {
          schema: {
            userId: { type: 'string' },
          },
        },
      },
    },
  },
});
`);

    await expect(
      renameBackingTable(sidecarOptions(), 'Bearer admin-token', 'members', 'accounts'),
    ).rejects.toThrow(/config.databases has been removed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses a second signed command to restore the backing table when config saving fails', async () => {
    writeConfig(`import { defineConfig } from '@flarebase/shared';
export default defineConfig({ database: { tables: { notes: {} } } });
`);
    const rename = vi.spyOn(configEditor, 'renameTable').mockRejectedValueOnce(new Error('Config write failed.'));
    fetchMock.mockImplementation(async (url: string) => url.endsWith('/data/dev-info')
      ? Response.json({ devMode: true }) : Response.json({ renamed: true }));
    const opts = sidecarOptions();
    const secret = new TextEncoder().encode(opts.adminSecret);
    const token = await new SignJWT({ sub: 'local-admin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('flarebase:admin')
      .setExpirationTime('1m')
      .sign(secret);
    const server = startSidecar({ ...opts, port: 0 });
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No HTTP listener');
      const res = await realFetch(`http://127.0.0.1:${address.port}/schema/tables/notes/rename`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ newName: 'articles' }),
      });
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ message: 'Config write failed.' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const [index, [, init]] of fetchMock.mock.calls.slice(1).entries()) {
        const { payload } = await jwtVerify(JSON.parse(String(init.body)).proof, secret, {
          issuer: 'flarebase:dev-schema', audience: 'flarebase:rename-table', algorithms: ['HS256'],
        });
        expect(payload).toMatchObject({
          oldName: 'notes', newName: 'articles', rollback: index === 1,
        });
      }
    } finally {
      rename.mockRestore();
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });
});

describe('auth settings sidecar', () => {
  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'flarebase-sidecar-auth-test-'));
    configPath = join(projectDir, 'flarebase.config.ts');
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('omits process-managed credentials and rejects OAuth writes without an env file', async () => {
    const config = `export default { auth: { allowedOAuthProviders: ['google'], oauth: { google: {
      clientId: 'fixture', clientSecret: process.env.FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET,
    } } } };`;
    writeConfig(config);
    const server = startSidecar({
      ...sidecarOptions(),
      port: 0,
      readRuntimeEnv: () => ({ FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET: 'process-only' }),
    });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port.');
    try {
      const jwt = await new SignJWT({ sub: 'local-admin' }).setProtectedHeader({ alg: 'HS256' })
        .setIssuer('flarebase:admin').setExpirationTime('1m').sign(new TextEncoder().encode('secret'));
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ devMode: true })));
      const url = `http://127.0.0.1:${address.port}/auth/settings`;
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}` };
      const settings = await realFetch(url, { headers });
      expect(settings.status).toBe(200);
      const result = await settings.json();
      expect(result).toMatchObject({ oauthEditable: false, providers: ['google'] });
      expect(result).not.toHaveProperty('oauth');
      const denied = await realFetch(url, {
        method: 'PUT', headers, body: JSON.stringify({ allowedOAuthProviders: [] }),
      });
      expect(denied.status).toBe(400);
      expect(readFileSync(configPath, 'utf-8')).toBe(config);
    } finally {
      vi.unstubAllGlobals();
      server.close();
      await once(server, 'close');
    }
  });

  it('writes enabled oauth providers to the targeted env file', async () => {
    writeConfig(`import { defineConfig } from '@flarebase/shared';

export default defineConfig({
  auth: {
    oauth: {
      google: {
        clientId: process.env.FLAREBASE_OAUTH_GOOGLE_CLIENT_ID ?? '',
        clientSecret: process.env.FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET ?? '',
      },
      discord: {
        clientId: process.env.FLAREBASE_OAUTH_DISCORD_CLIENT_ID ?? '',
        clientSecret: process.env.FLAREBASE_OAUTH_DISCORD_CLIENT_SECRET ?? '',
      },
    },
    allowedOAuthProviders: Array.from(
      new Set(
        (process.env.FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean),
      ),
    ),
  },
});
`);

    const envFile = join(projectDir, '.env.instance');
    writeFileSync(envFile, [
      '# FlareBase local development secrets',
      '',
      'JWT_ADMIN_SECRET=secret',
      'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=google',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_ID=gid',
      'FLAREBASE_OAUTH_GOOGLE_CLIENT_SECRET=gsecret',
      '',
    ].join('\n'), 'utf-8');
    const ignored = join(projectDir, '.env.release');
    const ignoredContent = 'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=github\n';
    writeFileSync(ignored, ignoredContent);

    const server = startSidecar({
      ...sidecarOptions(),
      envFile,
      port: 0,
    });
    await once(server, 'listening');

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected sidecar to listen on a TCP port.');
    }

    try {
      const token = await new SignJWT({ sub: 'local-admin' }).setProtectedHeader({ alg: 'HS256' })
        .setIssuer('flarebase:admin').setExpirationTime('1m').sign(new TextEncoder().encode('secret'));
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ devMode: true })));
      const response = await realFetch(`http://127.0.0.1:${address.port}/auth/settings`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          emailAuth: true,
          anonymousAuth: false,
          allowedOAuthProviders: ['google', 'discord'],
          allowedRedirectUrls: [],
          session: {
            accessTokenTTL: '15m',
            refreshTokenTTL: '7d',
            maxActiveSessions: null,
          },
          magicLink: {
            enabled: false,
            autoCreate: true,
            tokenTTL: null,
          },
          emailOtp: {
            enabled: false,
            autoCreate: true,
          },
          passkeys: {
            enabled: false,
            rpName: null,
            rpID: null,
            origin: [],
          },
          oauth: {
            google: {
              clientId: 'gid',
              clientSecret: 'gsecret',
            },
            discord: {
              clientId: 'did',
              clientSecret: 'dsecret',
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(readFileSync(envFile, 'utf-8')).toContain(
        'FLAREBASE_AUTH_ALLOWED_OAUTH_PROVIDERS=google,discord',
      );
      expect(readFileSync(envFile, 'utf-8')).toContain(
        'FLAREBASE_OAUTH_DISCORD_CLIENT_ID=did',
      );
      expect(readFileSync(ignored, 'utf-8')).toBe(ignoredContent);
      const blocked = await realFetch(`http://127.0.0.1:${address.port}/auth/settings?target=release`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(blocked.status).toBe(400);
    } finally {
      vi.unstubAllGlobals();
      server.close();
      await once(server, 'close');
    }
  });
});
