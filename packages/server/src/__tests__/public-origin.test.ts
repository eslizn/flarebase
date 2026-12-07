import { afterEach, describe, expect, it } from 'vitest';
import { defineConfig, FlareBaseError } from '@flarebase/shared';
import { setConfig } from '../lib/runtime-config.js';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { resolvePublicRequestOrigin } from '../lib/public-origin.js';
import { storageRoute } from '../routes/storage.js';
import type { Env } from '../types.js';

afterEach(() => setConfig({}));

describe('public request origin trust boundary', () => {



  it('uses the Cloudflare request origin for a signed upload URL', async () => {
    setConfig(defineConfig({
      release: true,
      storage: {
        buckets: {
          files: { access: { write: () => true } },
        },
      },
    }));
    const app = new OpenAPIHono<HonoEnv>();
    app.onError((error, c) => error instanceof FlareBaseError
      ? c.json(error.toJSON(), error.code as 403)
      : c.json({ code: 500, message: 'Internal server error.' }, 500));
    app.route('/api/storage', storageRoute);
    const response = await app.fetch(new Request(
      'https://files.example.com/api/storage/files/signed-upload-url',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'ignored.example.com',
        },
        body: JSON.stringify({ key: 'folder/report ?#1.pdf' }),
      },
    ), {
      FLAREBASE_RUNTIME_MODE: 'cloudflare',
      JWT_USER_SECRET: 'signed-url-secret',
    } as unknown as Env);

    expect(response.status).toBe(200);
    const payload = await response.json() as { url: string };
    const signed = new URL(payload.url);
    expect(signed.origin).toBe('https://files.example.com');
    expect(signed.pathname).toBe('/api/storage/files/upload');
    expect(signed.searchParams.get('key')).toBe('folder/report ?#1.pdf');
    expect(signed.searchParams.get('token')).toMatch(/^v3\./);
  });

  it('ignores forged forwarded scheme and host in Cloudflare', () => {
    const request = new Request('https://edge.example.com/api/storage/files/signed-url', {
      headers: {
        'X-Forwarded-Proto': 'http',
        'X-Forwarded-Host': 'attacker.example',
      },
    });

    expect(resolvePublicRequestOrigin(request)).toBe('https://edge.example.com');
  });

  it('ignores forwarded headers on localhost', () => {
    const request = new Request('http://localhost:8787/api/storage/files/signed-url', {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'attacker.example',
      },
    });

    expect(resolvePublicRequestOrigin(request))
      .toBe('http://localhost:8787');
  });

  it('ignores protocol-relative and credential-bearing forwarded hosts', () => {
    for (const host of ['//attacker.example', 'user@attacker.example', 'attacker.example/path']) {
      const request = new Request('http://upstream.internal:8787/api/storage/files/signed-url', {
        headers: {
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': host,
        },
      });
      expect(resolvePublicRequestOrigin(request)).toBe('http://upstream.internal:8787');
    }
  });
});
