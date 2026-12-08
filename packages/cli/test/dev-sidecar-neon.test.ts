import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import { expect, it, vi } from 'vitest';
import { startSidecar } from '../src/lib/dev-sidecar.js';

it('does not restore the removed Neon provisioner for an active local admin', async () => {
  const projectDir = mkdtempSync(join(tmpdir(), 'flarebase-sidecar-retired-neon-'));
  const configPath = join(projectDir, 'flarebase.config.ts');
  const config = 'export default { database: { tables: {} } };\n';
  const adminSecret = 'sidecar-test-admin-secret';
  writeFileSync(configPath, config);
  const realFetch = globalThis.fetch;
  const server = startSidecar({ port: 0, workerPort: 8787, projectDir, configPath, adminSecret });
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port.');
    const token = await new SignJWT({ sub: 'local-admin' }).setProtectedHeader({ alg: 'HS256' })
      .setIssuer('flarebase:admin').setExpirationTime('1m').sign(new TextEncoder().encode(adminSecret));
    const verifySession = vi.fn(async () => Response.json({ release: false }));
    vi.stubGlobal('fetch', verifySession);

    const result = await realFetch(`http://127.0.0.1:${address.port}/integrations/neon/databases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'must-not-create', mode: 'create' }),
    });
    expect(result.status).toBe(404);
    expect(verifySession.mock.calls).toHaveLength(1);
    expect(readFileSync(configPath, 'utf8')).toBe(config);
    expect(readdirSync(projectDir)).toEqual(['flarebase.config.ts']);
  } finally {
    vi.unstubAllGlobals();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(projectDir, { recursive: true, force: true });
  }
});
