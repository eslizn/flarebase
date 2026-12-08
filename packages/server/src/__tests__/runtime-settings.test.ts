import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineConfig } from '@flarebase/shared';
import {
  RUNTIME_SETTING_KEYS,
  clearRuntimeSettingsCache,
  decryptSettingPayload,
  deleteRuntimeSettings,
  encryptSettingPayload,
  ensureRuntimeSettingsTable,
  getCachedRuntimeSettings,
  getMergedRuntimeConfig,
  hydrateRuntimeSettings,
  mergeRuntimeSettings,
  runtimeSettingsMiddleware,
  saveRuntimeSetting,
  type RuntimeSettingsSnapshot,
} from '../lib/runtime-settings.js';
import { parseBaseConfig, setConfig } from '../lib/runtime-config.js';
import { resolveCaptchaConfig } from '../middleware/captcha-verify.js';
import type { Env } from '../types.js';

interface StoredRow {
  key: string;
  value: string;
  encrypted: number;
  updatedAt: string;
}

function createMemoryD1(options: { missingTableInitially?: boolean } = {}) {
  const rows = new Map<string, StoredRow>();
  let tableExists = !options.missingTableInitially;
  let readCount = 0;

  const db = {
    get _readCount() {
      return readCount;
    },
    get _rows() {
      return rows;
    },
    prepare(sql: string) {
      let bound: unknown[] = [];
      return {
        bind(...params: unknown[]) {
          bound = params;
          return this;
        },
        async all() {
          if (sql.includes('SELECT key, value, encrypted, updatedAt FROM _runtime_settings')) {
            readCount += 1;
            if (!tableExists) {
              throw new Error('D1_ERROR: no such table: _runtime_settings');
            }
            return { results: Array.from(rows.values()) };
          }
          return { results: [] };
        },
        async run() {
          if (sql.startsWith('CREATE TABLE IF NOT EXISTS _runtime_settings')) {
            tableExists = true;
            return { success: true };
          }
          if (sql.startsWith('INSERT INTO _runtime_settings')) {
            if (!tableExists) {
              throw new Error('D1_ERROR: no such table: _runtime_settings');
            }
            const [key, value, encrypted, updatedAt] = bound as [string, string, number, string];
            rows.set(key, { key, value, encrypted, updatedAt });
            return { success: true };
          }
          if (sql.startsWith('DELETE FROM _runtime_settings')) {
            if (!tableExists) {
              throw new Error('D1_ERROR: no such table: _runtime_settings');
            }
            for (const key of bound as string[]) {
              rows.delete(key);
            }
            return { success: true };
          }
          return { success: true };
        },
      };
    },
  };

  return db;
}

describe('runtime settings store, encryption, caching, and merge', () => {
  afterEach(() => {
    clearRuntimeSettingsCache();
    setConfig({});
  });

  it('encrypts secrets with AES-GCM, hides plaintext in D1, and supports JWT_ADMIN_SECRET_OLD rotation', async () => {
    const db = createMemoryD1();
    const env = { DB: db, JWT_ADMIN_SECRET: 'current-secret-value-1' };

    await saveRuntimeSetting(env, 'auth.oauth', {
      oauth: {
        google: { clientId: 'gid', clientSecret: 'super-secret-oauth' },
      },
      miniPrograms: {
        wechat: { appSecret: 'wechat-super-secret' },
      },
    }, true);

    const stored = db._rows.get('auth.oauth');
    expect(stored).toBeDefined();
    expect(stored!.encrypted).toBe(1);
    expect(stored!.value.startsWith('v1:')).toBe(true);
    expect(stored!.value).not.toContain('super-secret-oauth');
    expect(stored!.value).not.toContain('wechat-super-secret');

    // Rotate secret and verify JWT_ADMIN_SECRET_OLD fallback still decrypts
    clearRuntimeSettingsCache();
    const rotatedEnv = {
      DB: db,
      JWT_ADMIN_SECRET: 'new-rotated-secret-2',
      JWT_ADMIN_SECRET_OLD: 'current-secret-value-1',
    };
    const snapshot = await hydrateRuntimeSettings(rotatedEnv);
    expect(snapshot.authOAuth?.oauth?.google).toEqual({
      clientId: 'gid',
      clientSecret: 'super-secret-oauth',
    });
    expect(snapshot.authOAuth?.miniPrograms?.wechat?.appSecret).toBe('wechat-super-secret');

    // AAD binds ciphertext to key name: copying encrypted blob to another key fails to decrypt
    const tamperedDb = createMemoryD1();
    tamperedDb._rows.set('sms', { ...stored!, key: 'sms' });
    const tamperedSnap = await hydrateRuntimeSettings({ DB: tamperedDb, JWT_ADMIN_SECRET: 'current-secret-value-1' });
    expect(tamperedSnap.sms).toBeUndefined();
  });

  it('caches snapshots per D1 binding and invalidates on save and delete', async () => {
    const db = createMemoryD1();
    const env = { DB: db, JWT_ADMIN_SECRET: 'secret-1' };

    await hydrateRuntimeSettings(env);
    await hydrateRuntimeSettings(env);
    expect(db._readCount).toBe(1);

    await saveRuntimeSetting(env, 'auth', { phoneAuth: true }, false);
    expect(db._readCount).toBe(2);
    expect(getCachedRuntimeSettings(env)?.auth?.phoneAuth).toBe(true);

    await deleteRuntimeSettings(env, ['auth']);
    expect(db._readCount).toBe(3);
    expect(getCachedRuntimeSettings(env)?.auth).toBeUndefined();
  });

  it('handles missing _runtime_settings table gracefully without throwing', async () => {
    const db = createMemoryD1({ missingTableInitially: true });
    const env = { DB: db, JWT_ADMIN_SECRET: 'secret-1' };

    const snap = await hydrateRuntimeSettings(env);
    expect(snap).toEqual({ updatedAtByKey: {} });

    // Saving creates the table lazily in the mock and succeeds
    const afterSave = await saveRuntimeSetting(env, 'push', {
      fcm: { projectId: 'proj-1', serviceAccount: '{"client_email":"a@b","private_key":"k"}' },
    }, true);
    expect(afterSave.push?.fcm?.projectId).toBe('proj-1');
  });

  it('exercises low-level encryption helpers, table creation, middleware, and parseBaseConfig', async () => {
    expect(RUNTIME_SETTING_KEYS).toContain('auth');
    expect(RUNTIME_SETTING_KEYS).toContain('captcha');

    const envelope = await encryptSettingPayload('{"secret":"abc"}', 'key-1', 'sms');
    await expect(decryptSettingPayload(envelope, 'key-1', 'sms')).resolves.toBe('{"secret":"abc"}');
    await expect(decryptSettingPayload(envelope, 'key-2', 'sms', 'key-1')).resolves.toBe('{"secret":"abc"}');

    const db = createMemoryD1({ missingTableInitially: true });
    await ensureRuntimeSettingsTable(db as unknown as Env['DB']);
    await ensureRuntimeSettingsTable(db as unknown as Env['DB']);

    const env = { DB: db, JWT_ADMIN_SECRET: 'key-1' } as unknown as Env;
    await saveRuntimeSetting(env, 'auth', { phoneAuth: true }, false);
    clearRuntimeSettingsCache();

    const next = vi.fn(async () => undefined);
    await runtimeSettingsMiddleware({ env } as never, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(getCachedRuntimeSettings(env)?.auth?.phoneAuth).toBe(true);

    setConfig({ cors: { origin: ['https://static.example.com'] } });
    expect(parseBaseConfig().cors?.origin).toEqual(['https://static.example.com']);
  });

  it('merges Layer A runtime overrides while preserving Layer B code-first config and release captcha rules', async () => {
    const baseConfig = defineConfig({
      release: true,
      cors: { origin: ['https://prod.example.com'] },
      database: { tables: { posts: { schema: { title: { type: 'string' } } } } },
      auth: {
        emailAuth: true,
        anonymousAuth: false,
        allowedOAuthProviders: ['google'],
        oauth: { google: { clientId: 'base-gid', clientSecret: 'base-gsec' } },
        miniPrograms: { wechat: { enabled: false, appId: 'base-wx', appSecret: 'base-wx-sec' } },
      },
      captcha: {
        siteKey: 'static-site-key',
        hostnames: ['app.example.com'],
      },
    });

    const snapshot: RuntimeSettingsSnapshot = {
      auth: {
        anonymousAuth: true,
        phoneAuth: true,
        allowedOAuthProviders: ['google', 'github'],
        mfa: { totp: true },
        miniPrograms: { wechat: { enabled: true, appId: 'rt-wx-id' } },
      },
      authOAuth: {
        oauth: {
          github: { clientId: 'rt-gh-id', clientSecret: 'rt-gh-sec' },
        },
        miniPrograms: {
          wechat: { appSecret: 'rt-wx-sec' },
        },
      },
      emailTemplates: {
        appName: 'Runtime App',
        subjects: { verification: 'Verify {{appName}}' },
      },
      emailProvider: {
        provider: 'resend',
        from: 'hi@rt.example',
        apiKey: 're_rt_123',
      },
      sms: {
        provider: 'twilio',
        from: '+15550001111',
        accountSid: 'AC123',
        authToken: 'tok',
      },
      captcha: {
        enabled: true,
        siteKey: 'rt-site-key',
        secretKey: 'rt-turnstile-secret',
        hostnames: ['rt.example.com'],
      },
      updatedAtByKey: {},
    };

    const merged = mergeRuntimeSettings(baseConfig, snapshot);
    // Layer B untouched
    expect(merged.release).toBe(true);
    expect(merged.database?.tables).toHaveProperty('posts');
    expect(merged.cors?.origin).toEqual(['https://prod.example.com']);

    // Layer A overridden cleanly
    expect(merged.auth?.anonymousAuth).toBe(true);
    expect(merged.auth?.phoneAuth).toBe(true);
    expect(merged.auth?.mfa?.totp).toBe(true);
    expect(merged.auth?.allowedOAuthProviders).toEqual(['google', 'github']);
    expect(merged.auth?.oauth?.google).toEqual({ clientId: 'base-gid', clientSecret: 'base-gsec' });
    expect(merged.auth?.oauth?.github).toEqual({ clientId: 'rt-gh-id', clientSecret: 'rt-gh-sec' });
    expect(merged.auth?.miniPrograms?.wechat).toEqual({
      enabled: true,
      appId: 'rt-wx-id',
      appSecret: 'rt-wx-sec',
    });
    expect(merged.email?.provider).toBe('resend');
    expect(merged.email?.subjects?.verification).toBe('Verify {{appName}}');
    expect(merged.sms?.provider).toBe('twilio');

    // Static config secret is never injected into merged.captcha, and missing runtime secret throws in release: true
    expect((merged.captcha as Record<string, unknown> | undefined)?.secretKey).toBeUndefined();
    setConfig(baseConfig);
    const envWithDb = { DB: createMemoryD1(), JWT_ADMIN_SECRET: 's1' } as unknown as Env;
    expect(() => resolveCaptchaConfig(envWithDb)).toThrow(/CAPTCHA is enabled/);

    // Captcha secret from encrypted D1 works even in release: true mode
    await saveRuntimeSetting(envWithDb, 'captcha', snapshot.captcha, true);
    const resolvedWithRuntime = resolveCaptchaConfig(envWithDb);
    expect(resolvedWithRuntime?.secretKey).toBe('rt-turnstile-secret');
    expect(resolvedWithRuntime?.siteKey).toBe('rt-site-key');

    // Verify getMergedRuntimeConfig returns cached merge cleanly for unhydrated DB
    const db2 = createMemoryD1();
    const envUnhydrated = { DB: db2, JWT_ADMIN_SECRET: 's1' };
    expect(getMergedRuntimeConfig(baseConfig, envUnhydrated)).toBe(baseConfig);
  });
});
