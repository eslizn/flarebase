import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	apiFetch: vi.fn(),
	goto: vi.fn(),
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
}));

vi.mock('$app/navigation', () => ({
	goto: mocks.goto,
}));

vi.mock('$lib/api', () => ({
	api: {
		fetch: mocks.apiFetch,
	},
}));

vi.mock('$lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('$lib/stores/toast.svelte', () => ({
	toastSuccess: mocks.toastSuccess,
	toastError: mocks.toastError,
}));

import { applyServerI18n, resetLocaleForTests } from '$lib/i18n';
import {
	createAdminExtensionHost,
	evaluateActionCondition,
	getIframeSandbox,
	interpolateHrefTemplate,
	isSameOriginUrl,
	isSafeIframeSrc,
	isSafeMediaUrl,
	isSafeNavigationUrl,
	isValidCustomElementTag,
	isValidExtensionModulePath,
	preloadAdminExtensionModules,
} from './admin-extensions';

describe('admin-extensions helpers', () => {
	beforeEach(() => {
		resetLocaleForTests();
		mocks.apiFetch.mockReset();
		mocks.goto.mockReset();
		mocks.toastSuccess.mockReset();
		mocks.toastError.mockReset();
	});

	it('validates extension module paths strictly', () => {
		expect(isValidExtensionModulePath('demo-widgets.js')).toBe(true);
		expect(isValidExtensionModulePath('nested/panel.mjs')).toBe(true);
		expect(isValidExtensionModulePath('/abs.js')).toBe(false);
		expect(isValidExtensionModulePath('../escape.js')).toBe(false);
		expect(isValidExtensionModulePath('a/../b.js')).toBe(false);
		expect(isValidExtensionModulePath('remote.js?x=1')).toBe(false);
		expect(isValidExtensionModulePath('styles.css')).toBe(false);
		expect(isValidExtensionModulePath('a\\b.js')).toBe(false);
	});

	it('validates custom element tag names', () => {
		expect(isValidCustomElementTag('demo-ops-board')).toBe(true);
		expect(isValidCustomElementTag('x-panel')).toBe(true);
		expect(isValidCustomElementTag('panel')).toBe(false);
		expect(isValidCustomElementTag('Demo-Panel')).toBe(false);
		expect(isValidCustomElementTag('1-panel')).toBe(false);
	});

	it('validates navigation, media, and iframe URLs', () => {
		expect(isSafeNavigationUrl('/admin/collections/posts')).toBe(true);
		expect(isSafeNavigationUrl('https://example.com/path')).toBe(true);
		expect(isSafeNavigationUrl('http://example.com')).toBe(true);
		expect(isSafeNavigationUrl('//evil.example')).toBe(false);
		expect(isSafeNavigationUrl('/\\evil.example')).toBe(false);
		expect(isSafeNavigationUrl('javascript:alert(1)')).toBe(false);
		expect(isSafeMediaUrl('data:image/svg+xml,<svg/>')).toBe(false);

		expect(isSafeIframeSrc('/embed/report')).toBe(true);
		expect(isSafeIframeSrc('/\\evil.example')).toBe(false);
		expect(isSafeIframeSrc('https://app.example.com/view')).toBe(true);
		expect(isSafeIframeSrc('http://localhost:3000/embed')).toBe(true);
		expect(isSafeIframeSrc('http://127.0.0.1:4173/embed')).toBe(true);
		expect(isSafeIframeSrc('http://example.com/insecure')).toBe(false);
		expect(isSafeIframeSrc('javascript:alert(1)')).toBe(false);
	});

	it('omits allow-same-origin for same-origin iframes and keeps it for cross-origin iframes', () => {
		expect(isSameOriginUrl('/embed/report')).toBe(true);
		expect(isSameOriginUrl(`${window.location.origin}/embed/report`)).toBe(true);
		expect(isSameOriginUrl('/\\evil.example')).toBe(false);
		expect(isSameOriginUrl('https://app.example.com/view')).toBe(false);

		expect(getIframeSandbox('/embed/report')).toBe('allow-scripts allow-forms allow-popups');
		expect(getIframeSandbox(`${window.location.origin}/embed/report`)).toBe('allow-scripts allow-forms allow-popups');
		expect(getIframeSandbox('https://app.example.com/view')).toBe(
			'allow-scripts allow-forms allow-same-origin allow-popups',
		);
	});

	it('does not attach window.__FLAREBASE_ADMIN__ when preloading extension modules', async () => {
		const win = window as unknown as Record<string, unknown>;
		delete win.__FLAREBASE_ADMIN__;
		await preloadAdminExtensionModules({
			enabled: false,
			basePath: '/admin/extensions',
			modules: [],
		});
		expect('__FLAREBASE_ADMIN__' in win).toBe(false);
	});

	it('evaluates action conditions accurately', () => {
		const row = { status: 'pending', tier: 'pro' };
		expect(evaluateActionCondition(undefined, row)).toBe(true);
		expect(evaluateActionCondition({ field: 'status', equals: 'pending' }, row)).toBe(true);
		expect(evaluateActionCondition({ field: 'status', equals: 'approved' }, row)).toBe(false);
		expect(evaluateActionCondition({ field: 'status', notEquals: 'archived' }, row)).toBe(true);
		expect(evaluateActionCondition({ field: 'status', notEquals: 'pending' }, row)).toBe(false);
		expect(evaluateActionCondition({ field: 'tier', in: ['free', 'pro'] }, row)).toBe(true);
		expect(evaluateActionCondition({ field: 'tier', in: ['enterprise'] }, row)).toBe(false);
	});

	it('interpolates href templates with encoded values', () => {
		const url = interpolateHrefTemplate('/admin/logs?id={{id}}&q={title}', {
			id: 'post/1',
			title: 'hello world',
		});
		expect(url).toBe('/admin/logs?id=post%2F1&q=hello%20world');
	});

	it('creates extension host that runs actions via API without exposing refresh tokens', async () => {
		mocks.apiFetch.mockResolvedValue({ ok: true, message: 'Synced' });
		const refresh = vi.fn();
		const host = createAdminExtensionHost({ refresh });

		expect('refreshToken' in host).toBe(false);
		expect('accessToken' in host).toBe(false);
		expect(host.basePath).toBe('/admin');

		await host.runAction('ops-board', 'sync-now', { ids: ['1'], input: { mode: 'fast' } });
		expect(mocks.apiFetch).toHaveBeenCalledWith(
			'data/menu/ops-board/actions/sync-now',
			{
				method: 'POST',
				body: { ids: ['1'], input: { mode: 'fast' } },
			},
		);

		await host.refresh();
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it('exposes live i18n APIs on the extension host', () => {
		applyServerI18n({
			locales: ['en', 'zh-CN'],
			messages: {
				en: { 'widget.title': 'Widget ({n})' },
				'zh-CN': { 'widget.title': '插件面板 ({n})' },
			},
		});
		const host = createAdminExtensionHost();
		const changed = vi.fn();
		const unsubscribe = host.onLocaleChange(changed);

		expect(host.locale).toBe('en');
		expect(host.t('widget.title', { n: 2 })).toBe('Widget (2)');
		expect(host.tText({ en: 'Summary', 'zh-CN': '汇总' })).toBe('Summary');

		host.setLocale('zh-CN');
		expect(host.locale).toBe('zh-CN');
		expect(changed).toHaveBeenCalledWith('zh-CN');
		expect(host.t('widget.title', { n: 2 })).toBe('插件面板 (2)');
		expect(host.tText({ en: 'Summary', 'zh-CN': '汇总' })).toBe('汇总');

		unsubscribe();
		host.setLocale('en');
		expect(changed).toHaveBeenCalledTimes(1);
	});
});
