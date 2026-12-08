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
    fetchMock.mockImplementation(async (url: string) => url.endsWith('/data/config-info')
      ? Response.json({ release: false }) : Response.json({ renamed: true }));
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

describe('removed auth and email sidecar routes', () => {
  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'flarebase-sidecar-removed-test-'));
    configPath = join(projectDir, 'flarebase.config.ts');
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('returns 404 for /auth/settings and /email/templates on the dev sidecar', async () => {
    const config = 'export default { database: { tables: {} } };\n';
    writeConfig(config);
    const server = startSidecar({
      ...sidecarOptions(),
      port: 0,
    });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port.');
    try {
      const jwt = await new SignJWT({ sub: 'local-admin' }).setProtectedHeader({ alg: 'HS256' })
        .setIssuer('flarebase:admin').setExpirationTime('1m').sign(new TextEncoder().encode('secret'));
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        expect(url).toContain('/admin/api/data/config-info');
        return Response.json({ release: false });
      }));
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}` };

      expect((await realFetch(`http://127.0.0.1:${address.port}/auth/settings`, { headers })).status).toBe(404);
      expect((await realFetch(`http://127.0.0.1:${address.port}/auth/settings`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ anonymousAuth: true }),
      })).status).toBe(404);
      expect((await realFetch(`http://127.0.0.1:${address.port}/email/templates`, { headers })).status).toBe(404);
      expect((await realFetch(`http://127.0.0.1:${address.port}/email/templates`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ type: 'verification', subject: 'Hi' }),
      })).status).toBe(404);
      expect(readFileSync(configPath, 'utf-8')).toBe(config);
    } finally {
      vi.unstubAllGlobals();
      server.close();
      await once(server, 'close');
    }
  });
});
