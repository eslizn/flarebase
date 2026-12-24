import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CURRENT_PLUGIN_API_VERSION,
  defineConfig,
  deleteOwnedTurnstile,
  resolveAdminMenu,
  resolveLocalizedString,
  verifyTurnstileWidget,
  type PluginInstance,
} from '../src/index.js';

function makePlugin(overrides: Partial<PluginInstance> & { name: string }): PluginInstance {
  return {
    pluginApiVersion: CURRENT_PLUGIN_API_VERSION,
    config: {},
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Batch 2 shared audit fixes', () => {
  it('resolves simplified and traditional Chinese locale variants', () => {
    const dict = { en: 'Users', 'zh-CN': '用户', 'zh-TW': '使用者' };
    expect(resolveLocalizedString(dict, 'zh-SG')).toBe('用户');
    expect(resolveLocalizedString(dict, 'zh-Hans-SG')).toBe('用户');
    expect(resolveLocalizedString(dict, 'zh-HK')).toBe('使用者');
    expect(resolveLocalizedString(dict, 'zh-Hant-MO')).toBe('使用者');
  });

  it('rejects prototype-pollution keys in i18n messages, filters, plugin functions, and tables', () => {
    expect(() => defineConfig({
      admin: {
        i18n: {
          messages: {
            en: JSON.parse('{"__proto__":"bad"}'),
          },
        },
      },
    })).toThrow(/invalid message key/i);

    expect(() => defineConfig({
      database: { tables: { posts: { schema: { title: { type: 'string' } } } } },
      admin: {
        menu: [{
          table: 'posts',
          views: [{ id: 'v1', label: 'V1', filter: [['constructor', '==', 'x']] }],
        }],
      },
    })).toThrow(/valid field name/i);

    expect(() => defineConfig({
      database: { tables: { posts: { schema: { title: { type: 'string' } } } } },
      admin: {
        menu: [{
          table: 'posts',
          views: [{ id: 'v1', label: 'V1', filter: [['title', 'invalid-op' as '==', 'x']] }],
        }],
      },
    })).toThrow(/supported filter operator/i);

    expect(() => defineConfig({
      plugins: [makePlugin({
        name: 'test-plugin',
        functions: {
          '__proto__/evil': {
            trigger: { type: 'http', method: 'GET', path: '/evil' },
            handler: async () => new Response('nope'),
          },
        },
      })],
    })).toThrow(/invalid or reserved function name/i);

    expect(() => defineConfig({
      database: { tables: JSON.parse('{"constructor":{"schema":{}}}') },
    })).toThrow(/invalid or reserved table name/i);
  });

  it('namespaces default link IDs per plugin to avoid collisions with app links', () => {
    const config = defineConfig({
      admin: {
        menu: [{ kind: 'link', label: 'App Docs', href: 'https://example.com/app' }],
      },
      plugins: [
        makePlugin({
          name: 'billing',
          adminMenu: [{ kind: 'link', label: 'Billing', href: 'https://example.com/billing' }],
        }),
        makePlugin({
          name: 'audit',
          adminMenu: [{ kind: 'link', label: 'Audit', href: 'https://example.com/audit' }],
        }),
      ],
    });
    const menu = resolveAdminMenu(config);
    expect(menu.map((item) => item.id)).toEqual([
      'link-0',
      'plugin-billing-link-0',
      'plugin-audit-link-0',
    ]);
  });

  it('supports allowMissing for Turnstile verify only on structured Cloudflare 404 envelopes', async () => {
    const accountId = 'a'.repeat(32);
    const proof = {
      siteKey: '0x4AAAAAAATestSiteKey',
      name: 'my-worker-captcha',
      createdOn: '2026-01-01T00:00:00.000Z',
      workerId: 'b'.repeat(32),
    };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      Response.json({ success: false, errors: [{ code: 10001, message: 'not found' }] }, { status: 404 }),
    ));
    await expect(verifyTurnstileWidget(accountId, 'tok', proof, { allowMissing: true })).resolves.toBe(false);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      Response.json({ success: false, errors: [{ code: 10000, message: 'forbidden' }] }, { status: 403 }),
    ));
    await expect(verifyTurnstileWidget(accountId, 'tok', proof, { allowMissing: true })).rejects.toThrow(/HTTP 403/);

    const deleteMock = vi.fn().mockResolvedValueOnce(
      Response.json({ success: false, errors: [{ code: 10001, message: 'not found' }] }, { status: 404 }),
    );
    vi.stubGlobal('fetch', deleteMock);
    await expect(deleteOwnedTurnstile(accountId, 'tok', proof)).resolves.toBeUndefined();
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });
});
