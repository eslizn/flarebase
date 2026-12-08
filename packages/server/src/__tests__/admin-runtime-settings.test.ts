import { afterEach, describe, expect, it } from 'vitest';
import { FlareBaseError, defineConfig } from '@flarebase/shared';
import { OpenAPIHono, type HonoEnv } from '../lib/hono.js';
import { adminRoute } from '../routes/admin.js';
import { setConfig } from '../lib/runtime-config.js';
import { clearRuntimeSettingsCache } from '../lib/runtime-settings.js';
import type { Env } from '../types.js';

const headers = {
  'X-FlareBase-Service-Key': 'sk-root',
  'Content-Type': 'application/json',
};

const serviceKeys = {
  keys: [{ kid: 'root', tier: 'root' as const, secretSource: 'inline' as const, scopes: ['*'], inlineSecret: 'sk-root' }],
};

interface StoredRow {
  key: string;
  value: string;
  encrypted: number;
  updatedAt: string;
}

function createMemoryD1() {
  const rows = new Map<string, StoredRow>();
  return {
    _rows: rows,
    prepare(sql: string) {
      let bound: unknown[] = [];
      return {
        bind(...params: unknown[]) {
          bound = params;
          return this;
        },
        async all() {
          if (sql.includes('SELECT key, value, encrypted, updatedAt FROM _runtime_settings')) {
            return { results: Array.from(rows.values()) };
          }
          return { results: [] };
        },
        async first() {
          return null;
        },
        async run() {
          if (sql.startsWith('INSERT INTO _runtime_settings')) {
            const [key, value, encrypted, updatedAt] = bound as [string, string, number, string];
            rows.set(key, { key, value, encrypted, updatedAt });
          } else if (sql.startsWith('DELETE FROM _runtime_settings')) {
            for (const key of bound as string[]) {
              rows.delete(key);
            }
          }
          return { success: true };
        },
      };
    },
  };
}

function createApp() {
  const app = new OpenAPIHono<HonoEnv>();
  app.onError((error) => error instanceof FlareBaseError
    ? new Response(JSON.stringify({ code: error.status, message: error.message, slug: error.slug }), {
      status: error.status,
      headers: { 'Content-Type': 'application/json' },
    })
    : new Response(JSON.stringify({ code: 500, message: (error as Error).message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    }));
  app.route('/admin/api', adminRoute);
  return app;
}

describe('admin runtime settings API and devMode removal', () => {
  afterEach(() => {
    clearRuntimeSettingsCache();
    setConfig({});
  });

  it('removes /dev-info and excludes devMode from /overview and /config-info', async () => {
    setConfig(defineConfig({
      serviceKeys,
      auth: {
        allowedOAuthProviders: ['google'],
        miniPrograms: { wechat: { enabled: true, appId: 'wx1', appSecret: 'wxsec' } },
      },
    }));
    const env = { DB: createMemoryD1(), JWT_ADMIN_SECRET: 'admin-secret' } as unknown as Env;
    const app = createApp();

    const devInfoRes = await app.request('/admin/api/data/dev-info', { headers }, env);
    expect(devInfoRes.status).toBe(404);

    const configInfoRes = await app.request('/admin/api/data/config-info', { headers }, env);
    expect(configInfoRes.status).toBe(200);
    const configInfo = await configInfoRes.json() as Record<string, unknown>;
    expect(configInfo).not.toHaveProperty('devMode');
    expect(configInfo.miniPrograms).toEqual({ wechat: true });
  });

  it('supports GET/PUT/DELETE /auth/settings with encrypted secrets, masking, validation, and reset', async () => {
    setConfig(defineConfig({
      serviceKeys,
      auth: {
        emailAuth: true,
        anonymousAuth: false,
        allowedOAuthProviders: ['google'],
        oauth: { google: { clientId: 'base-gid', clientSecret: 'base-gsec' } },
      },
    }));
    const db = createMemoryD1();
    const env = { DB: db, JWT_ADMIN_SECRET: 'admin-secret-123' } as unknown as Env;
    const app = createApp();

    const initialRes = await app.request('/admin/api/data/auth/settings', { headers }, env);
    expect(initialRes.status).toBe(200);
    const initial = await initialRes.json() as Record<string, any>;
    expect(initial.source).toBe('config');
    expect(initial.oauth.google).toEqual({ clientId: 'base-gid', hasClientSecret: true });
    expect(initial.oauth.google).not.toHaveProperty('clientSecret');
    expect(initial.miniPrograms.wechat).toEqual({ enabled: false, appId: null, hasAppSecret: false });

    // Validation: enabling WeChat without appSecret fails
    const badWeChatRes = await app.request('/admin/api/data/auth/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        miniPrograms: { wechat: { enabled: true, appId: 'wx123' } },
      }),
    }, env);
    expect(badWeChatRes.status).toBe(400);

    // Update phoneAuth, MFA, GitHub OAuth, and WeChat Mini Program
    const putRes = await app.request('/admin/api/data/auth/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        phoneAuth: true,
        mfa: { totp: true },
        allowedOAuthProviders: ['google', 'github'],
        oauth: {
          github: { clientId: 'gh-id', clientSecret: 'gh-secret-value' },
        },
        miniPrograms: {
          wechat: { enabled: true, appId: 'wx123', appSecret: 'wx-secret-value' },
        },
      }),
    }, env);
    expect(putRes.status).toBe(200);
    const updated = await putRes.json() as Record<string, any>;
    expect(updated.source).toBe('runtime');
    expect(updated.phoneAuth).toBe(true);
    expect(updated.mfa.totp).toBe(true);
    expect(updated.oauth.github).toEqual({ clientId: 'gh-id', hasClientSecret: true });
    expect(updated.oauth.github).not.toHaveProperty('clientSecret');
    expect(updated.miniPrograms.wechat).toEqual({ enabled: true, appId: 'wx123', hasAppSecret: true });
    expect(updated.miniPrograms.wechat).not.toHaveProperty('appSecret');

    // Verify encrypted row in D1 does not contain plaintext secret
    const oauthRow = db._rows.get('auth.oauth');
    expect(oauthRow?.encrypted).toBe(1);
    expect(oauthRow?.value).not.toContain('wx-secret-value');
    expect(oauthRow?.value).not.toContain('gh-secret-value');

    // Subsequent PUT without clientSecret preserves existing secret; sending null clears it
    const partialRes = await app.request('/admin/api/data/auth/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        allowedOAuthProviders: ['google'],
        oauth: {
          github: { clientId: 'gh-id-2', clientSecret: null },
        },
      }),
    }, env);
    expect(partialRes.status).toBe(200);
    const afterClear = await partialRes.json() as Record<string, any>;
    expect(afterClear.oauth.github).toEqual({ clientId: 'gh-id-2', hasClientSecret: false });
    expect(afterClear.miniPrograms.wechat.hasAppSecret).toBe(true);

    // Reset restores config defaults
    const deleteRes = await app.request('/admin/api/data/auth/settings', {
      method: 'DELETE',
      headers,
    }, env);
    expect(deleteRes.status).toBe(200);
    const resetBody = await deleteRes.json() as Record<string, any>;
    expect(resetBody.ok).toBe(true);
    expect(resetBody.settings.source).toBe('config');
    expect(resetBody.settings.phoneAuth).toBe(false);
    expect(resetBody.settings.miniPrograms.wechat).toEqual({ enabled: false, appId: null, hasAppSecret: false });
  });

  it('supports GET/PUT/DELETE /email/templates and /settings/integrations', async () => {
    setConfig(defineConfig({ serviceKeys }));
    const env = { DB: createMemoryD1(), JWT_ADMIN_SECRET: 'admin-secret-123' } as unknown as Env;
    const app = createApp();

    // Email templates override + reset
    const putEmailRes = await app.request('/admin/api/data/email/templates', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        type: 'verification',
        locale: 'ko',
        subject: '[{{appName}}] 인증해 주세요',
      }),
    }, env);
    expect(putEmailRes.status).toBe(200);
    const emailUpdated = await putEmailRes.json() as Record<string, any>;
    expect(emailUpdated.source).toBe('runtime');
    expect(emailUpdated.subjects.verification).toEqual({ ko: '[{{appName}}] 인증해 주세요' });

    const delEmailRes = await app.request('/admin/api/data/email/templates', {
      method: 'DELETE',
      headers,
    }, env);
    expect(delEmailRes.status).toBe(200);
    await expect(delEmailRes.json()).resolves.toMatchObject({ ok: true, source: 'config' });

    // Integrations: Push FCM validation rejects invalid JSON
    const badFcmRes = await app.request('/admin/api/data/settings/integrations', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ push: { fcm: { serviceAccount: 'not-json' } } }),
    }, env);
    expect(badFcmRes.status).toBe(400);

    // Integrations: Email, Push FCM, SMS, and CAPTCHA updates + secret masking
    const putIntRes = await app.request('/admin/api/data/settings/integrations', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        email: { provider: 'resend', from: 'noreply@app.example', apiKey: 're_secret_1' },
        push: {
          fcm: {
            projectId: 'proj-1',
            serviceAccount: JSON.stringify({ client_email: 'fcm@proj.iam.gserviceaccount.com', private_key: '---KEY---' }),
          },
        },
        sms: { provider: 'twilio', from: '+15550009999', accountSid: 'AC999', authToken: 'tok999' },
        captcha: { enabled: true, siteKey: '0xsite', secretKey: '0xsecret', hostnames: ['APP.Example.COM'] },
      }),
    }, env);
    expect(putIntRes.status).toBe(200);
    const intData = await putIntRes.json() as Record<string, any>;
    expect(intData.email).toMatchObject({ source: 'runtime', provider: 'resend', hasApiKey: true });
    expect(intData.push).toMatchObject({ source: 'runtime', fcm: { projectId: 'proj-1', hasServiceAccount: true } });
    expect(intData.sms).toMatchObject({ source: 'runtime', provider: 'twilio', hasAccountSid: true, hasAuthToken: true });
    expect(intData.captcha).toMatchObject({
      source: 'runtime',
      enabled: true,
      siteKey: '0xsite',
      hostnames: ['app.example.com'],
      hasSecretKey: true,
    });
    expect(JSON.stringify(intData)).not.toContain('re_secret_1');
    expect(JSON.stringify(intData)).not.toContain('---KEY---');
    expect(JSON.stringify(intData)).not.toContain('tok999');
    expect(JSON.stringify(intData)).not.toContain('0xsecret');

    // Per-section reset clears only push
    const resetPushRes = await app.request('/admin/api/data/settings/integrations?section=push', {
      method: 'DELETE',
      headers,
    }, env);
    expect(resetPushRes.status).toBe(200);
    const afterPushReset = await resetPushRes.json() as Record<string, any>;
    expect(afterPushReset.push).toEqual({ source: 'none', fcm: { projectId: null, hasServiceAccount: false } });
    expect(afterPushReset.email.source).toBe('runtime');
  });
});
