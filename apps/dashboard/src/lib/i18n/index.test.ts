import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import {
	LOCALE_STORAGE_KEY,
	applyServerI18n,
	detectBrowserLocale,
	getLocale,
	initLocale,
	localeStore,
	onLocaleChange,
	resetLocaleForTests,
	setLocale,
	t,
	tText,
	tr,
	tt,
} from './index';

function setNavigatorLanguages(languages: string[], language = languages[0] ?? 'en-US') {
	Object.defineProperty(window.navigator, 'languages', {
		configurable: true,
		value: languages,
	});
	Object.defineProperty(window.navigator, 'language', {
		configurable: true,
		value: language,
	});
}

describe('dashboard i18n', () => {
	const originalLanguages = Object.getOwnPropertyDescriptor(window.navigator, 'languages');
	const originalLanguage = Object.getOwnPropertyDescriptor(window.navigator, 'language');

	beforeEach(() => {
		resetLocaleForTests();
		setNavigatorLanguages(['en-US'], 'en-US');
	});

	afterEach(() => {
		resetLocaleForTests();
		if (originalLanguages) Object.defineProperty(window.navigator, 'languages', originalLanguages);
		if (originalLanguage) Object.defineProperty(window.navigator, 'language', originalLanguage);
	});

	it('detects browser locales including Simplified Chinese aliases and unsupported fallback', () => {
		setNavigatorLanguages(['zh-CN']);
		expect(detectBrowserLocale(['en', 'zh-CN'])).toBe('zh-CN');

		setNavigatorLanguages(['zh-Hans-SG']);
		expect(detectBrowserLocale(['en', 'zh-CN'])).toBe('zh-CN');

		setNavigatorLanguages(['en-GB']);
		expect(detectBrowserLocale(['en', 'zh-CN'])).toBe('en');

		setNavigatorLanguages(['de-DE']);
		expect(detectBrowserLocale(['en', 'zh-CN'])).toBe('en');
	});

	it('prioritizes persisted localStorage locale over browser locale in initLocale', () => {
		setNavigatorLanguages(['en-US']);
		window.localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
		expect(initLocale()).toBe('zh-CN');
		expect(getLocale()).toBe('zh-CN');
		expect(document.documentElement.lang).toBe('zh-CN');

		resetLocaleForTests();
		setNavigatorLanguages(['zh-Hans']);
		expect(initLocale()).toBe('zh-CN');
		expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();
	});

	it('applies server defaultLocale only when user has not selected a locale and overrides built-in keys', () => {
		applyServerI18n({
			defaultLocale: 'zh-CN',
			locales: ['en', 'zh-CN'],
			messages: {
				'zh-CN': {
					'nav.overview': '控制台首页',
					'orders.title': '订单中心',
				},
				en: {
					'orders.title': 'Order Center',
				},
			},
		});

		expect(getLocale()).toBe('zh-CN');
		expect(t('nav.overview')).toBe('控制台首页');
		expect(t('orders.title')).toBe('订单中心');

		// Explicit user selection persists and is not clobbered by subsequent applyServerI18n
		setLocale('en');
		expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
		applyServerI18n({
			defaultLocale: 'zh-CN',
			locales: ['en', 'zh-CN'],
			messages: {
				en: {
					'orders.title': 'Order Hub',
				},
			},
		});
		expect(getLocale()).toBe('en');
		expect(t('orders.title')).toBe('Order Hub');
	});

	it('persists setLocale changes, syncs html lang, notifies listeners and dispatches window event', () => {
		const listener = vi.fn();
		const unsubscribe = onLocaleChange(listener);
		const eventListener = vi.fn();
		window.addEventListener('flarebase:locale-change', eventListener);

		setLocale('zh-CN');
		expect(getLocale()).toBe('zh-CN');
		expect(get(localeStore)).toBe('zh-CN');
		expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN');
		expect(document.documentElement.lang).toBe('zh-CN');
		expect(listener).toHaveBeenCalledWith('zh-CN');
		expect(eventListener).toHaveBeenCalledTimes(1);
		expect((eventListener.mock.calls[0][0] as CustomEvent).detail).toEqual({ locale: 'zh-CN' });

		unsubscribe();
		setLocale('en');
		expect(listener).toHaveBeenCalledTimes(1);
		expect(eventListener).toHaveBeenCalledTimes(2);
		window.removeEventListener('flarebase:locale-change', eventListener);
	});

	it('supports interpolation, fallback, inline maps, $t: keys, and bare custom keys', () => {
		applyServerI18n({
			locales: ['en', 'zh-CN'],
			messages: {
				en: {
					'custom.greeting': 'Hello {name}',
					'bare.label': 'Bare Label EN',
				},
				'zh-CN': {
					'custom.greeting': '你好 {name}',
					'bare.label': '裸键文案',
				},
			},
		});

		setLocale('en');
		expect(t('custom.greeting', { name: 'Ada' })).toBe('Hello Ada');
		expect(t('missing.key', undefined, 'Fallback Text')).toBe('Fallback Text');
		expect(tText({ en: 'Orders ({count})', 'zh-CN': '订单 ({count})' }, { count: 5 })).toBe('Orders (5)');
		expect(tText('$t:custom.greeting', { name: 'Grace' })).toBe('Hello Grace');
		expect(tText('bare.label')).toBe('Bare Label EN');
		expect(tText('Literal Text')).toBe('Literal Text');

		setLocale('zh-CN');
		expect(get(tr)('custom.greeting', { name: 'Ada' })).toBe('你好 Ada');
		expect(get(tt)({ en: 'Orders ({count})', 'zh-CN': '订单 ({count})' }, { count: 5 })).toBe('订单 (5)');
		expect(get(tt)('$t:custom.greeting', { name: 'Grace' })).toBe('你好 Grace');
		expect(get(tt)('bare.label')).toBe('裸键文案');
		expect(get(tt)('Literal Text')).toBe('Literal Text');
	});

	it('keeps identical translation keys and placeholder sets between en and zh-CN', async () => {
		const { en } = await import('./locales/en');
		const { zhCN } = await import('./locales/zh-CN');
		const enKeys = Object.keys(en).sort();
		const zhKeys = Object.keys(zhCN).sort();
		expect(zhKeys).toEqual(enKeys);

		const extractPlaceholders = (text: string) =>
			[...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]))].sort();

		const mismatches: string[] = [];
		for (const key of enKeys) {
			const ep = extractPlaceholders(en[key as keyof typeof en]);
			const zp = extractPlaceholders(zhCN[key as keyof typeof zhCN]);
			if (ep.join(',') !== zp.join(',')) {
				mismatches.push(`${key}: en=[${ep.join(',')}] zh-CN=[${zp.join(',')}]`);
			}
		}
		expect(mismatches).toEqual([]);
	});
});
