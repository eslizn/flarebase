import { derived, get, writable } from 'svelte/store';
import { en } from './locales/en';
import { zhCN } from './locales/zh-CN';
import type { AdminI18nMeta, LocalizedString, MessageDict, TranslationParams } from './types';

export type { AdminI18nMeta, BuiltinLocale, LocalizedString, MessageDict, TranslationParams } from './types';
export type { TranslationKey } from './locales/en';

export const LOCALE_STORAGE_KEY = 'flarebase_admin_locale';
export const BUILTIN_LOCALES = ['en', 'zh-CN'] as const;

export const DEFAULT_ADMIN_I18N: AdminI18nMeta = {
	locales: [...BUILTIN_LOCALES],
	messages: {},
};

const BUILTIN_MESSAGES: Record<string, MessageDict> = {
	en,
	'zh-CN': zhCN,
};

const LOCALE_LABELS: Record<string, string> = {
	en: 'English',
	'zh-CN': '简体中文',
	'zh-TW': '繁體中文',
	'zh-HK': '繁體中文 (香港)',
	ja: '日本語',
	ko: '한국어',
	fr: 'Français',
	de: 'Deutsch',
	es: 'Español',
	pt: 'Português',
	'pt-BR': 'Português (Brasil)',
	ru: 'Русский',
};

let currentLocale = 'en';
let currentConfig: AdminI18nMeta = { ...DEFAULT_ADMIN_I18N, locales: [...BUILTIN_LOCALES], messages: {} };
let hasUserSelection = false;
const localeListeners = new Set<(locale: string) => void>();

export const localeStore = writable<string>(currentLocale);
export const i18nConfigStore = writable<AdminI18nMeta>(currentConfig);
export const availableLocales = derived(i18nConfigStore, ($cfg) => $cfg.locales);

function normalizeTag(code: string): string {
	return code.trim().toLowerCase().replace(/_/g, '-');
}

function getZhAlias(lower: string): string | null {
	if (
		lower === 'zh' ||
		lower === 'zh-cn' ||
		lower === 'zh-sg' ||
		lower === 'zh-hans' ||
		lower.startsWith('zh-hans-')
	) {
		return 'zh-CN';
	}
	return null;
}

function matchLocale(candidate: string | null | undefined, supported: readonly string[]): string | null {
	if (!candidate || supported.length === 0) return null;
	const lower = normalizeTag(candidate);
	if (!lower) return null;

	// 1. Exact case-insensitive match
	for (const code of supported) {
		if (normalizeTag(code) === lower) return code;
	}

	// 2. Simplified Chinese aliases
	const zhAlias = getZhAlias(lower);
	if (zhAlias) {
		for (const code of supported) {
			if (normalizeTag(code) === normalizeTag(zhAlias) || normalizeTag(code) === 'zh') {
				return code;
			}
		}
	}

	// 3. Base language prefix match (e.g. en-US -> en, fr-CA -> fr)
	const base = lower.split('-')[0];
	if (base) {
		for (const code of supported) {
			if (normalizeTag(code) === base) return code;
		}
		for (const code of supported) {
			if (normalizeTag(code).startsWith(`${base}-`)) return code;
		}
	}

	return null;
}

function lookupDictForLocale(
	dicts: Record<string, Record<string, string>> | undefined,
	locale: string,
): Record<string, string> | undefined {
	if (!dicts) return undefined;
	const keys = Object.keys(dicts);
	if (keys.length === 0) return undefined;
	const matched = matchLocale(locale, keys);
	return matched ? dicts[matched] : undefined;
}

function lookupLocalizedCandidate(
	map: Record<string, string>,
	locale: string,
): string | undefined {
	const keys = Object.keys(map);
	const matched = matchLocale(locale, keys);
	if (matched) {
		const value = map[matched];
		if (typeof value === 'string' && value.length > 0) return value;
	}
	return undefined;
}

function interpolate(template: string, params?: TranslationParams): string {
	if (!params) return template;
	return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
		if (!Object.hasOwn(params, key)) return match;
		const val = params[key];
		return val === null || val === undefined ? '' : String(val);
	});
}

function lookupMessageRaw(
	key: string,
	locale: string,
	config: AdminI18nMeta,
): string | undefined {
	// Business/server dictionary overrides built-in strings for the active locale
	const customDict = lookupDictForLocale(config.messages, locale);
	if (customDict && Object.hasOwn(customDict, key)) return customDict[key];

	const builtinDict = lookupDictForLocale(BUILTIN_MESSAGES, locale);
	if (builtinDict && Object.hasOwn(builtinDict, key)) return builtinDict[key];

	if (config.defaultLocale && normalizeTag(config.defaultLocale) !== normalizeTag(locale)) {
		const fallbackCustom = lookupDictForLocale(config.messages, config.defaultLocale);
		if (fallbackCustom && Object.hasOwn(fallbackCustom, key)) return fallbackCustom[key];

		const fallbackBuiltin = lookupDictForLocale(BUILTIN_MESSAGES, config.defaultLocale);
		if (fallbackBuiltin && Object.hasOwn(fallbackBuiltin, key)) return fallbackBuiltin[key];
	}

	if (normalizeTag(locale) !== 'en') {
		const enCustom = lookupDictForLocale(config.messages, 'en');
		if (enCustom && Object.hasOwn(enCustom, key)) return enCustom[key];
		if (Object.hasOwn(en, key)) return en[key as keyof typeof en];
	}

	return undefined;
}

function translateWithState(
	key: string,
	params: TranslationParams | undefined,
	fallback: string | undefined,
	locale: string,
	config: AdminI18nMeta,
): string {
	const found = lookupMessageRaw(key, locale, config);
	return interpolate(found ?? fallback ?? key, params);
}

function hasCustomKey(key: string, locale: string, config: AdminI18nMeta): boolean {
	const customDict = lookupDictForLocale(config.messages, locale);
	if (customDict && Object.hasOwn(customDict, key)) return true;
	if (config.defaultLocale) {
		const fallbackCustom = lookupDictForLocale(config.messages, config.defaultLocale);
		if (fallbackCustom && Object.hasOwn(fallbackCustom, key)) return true;
	}
	const enCustom = lookupDictForLocale(config.messages, 'en');
	return Boolean(enCustom && Object.hasOwn(enCustom, key));
}

function resolveTextWithState(
	value: LocalizedString | null | undefined,
	params: TranslationParams | undefined,
	locale: string,
	config: AdminI18nMeta,
): string {
	if (value === null || value === undefined) return '';
	if (typeof value === 'object' && !Array.isArray(value)) {
		const resolved =
			lookupLocalizedCandidate(value, locale) ??
			(config.defaultLocale ? lookupLocalizedCandidate(value, config.defaultLocale) : undefined) ??
			lookupLocalizedCandidate(value, 'en') ??
			Object.values(value).find((v) => typeof v === 'string' && v.length > 0) ??
			'';
		return interpolate(resolved, params);
	}
	if (typeof value !== 'string') return '';

	if (value.startsWith('$t:')) {
		const key = value.slice(3).trim();
		if (!key) return '';
		return translateWithState(key, params, key, locale, config);
	}

	if (hasCustomKey(value, locale, config)) {
		return translateWithState(value, params, value, locale, config);
	}

	return interpolate(value, params);
}

function syncDocumentLang(locale: string): void {
	if (typeof document !== 'undefined' && document.documentElement) {
		document.documentElement.lang = locale;
	}
}

function notifyLocaleChange(locale: string): void {
	for (const listener of localeListeners) {
		try {
			listener(locale);
		} catch {
			// Ignore listener errors so other subscribers still run.
		}
	}
	if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
		window.dispatchEvent(new CustomEvent('flarebase:locale-change', { detail: { locale } }));
	}
}

export function getLocale(): string {
	return currentLocale;
}

export function formatLocaleLabel(code: string): string {
	if (Object.hasOwn(LOCALE_LABELS, code)) return LOCALE_LABELS[code];
	const lower = normalizeTag(code);
	for (const [k, label] of Object.entries(LOCALE_LABELS)) {
		if (normalizeTag(k) === lower) return label;
	}
	try {
		if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
			const display = new Intl.DisplayNames([code], { type: 'language' }).of(code);
			if (display) return display;
		}
	} catch {
		// Fall back to raw code
	}
	return code;
}

export function detectBrowserLocale(supported: readonly string[] = currentConfig.locales): string {
	if (typeof navigator === 'undefined') return supported[0] ?? 'en';
	const candidates: string[] = [];
	if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
	if (navigator.language) candidates.push(navigator.language);

	for (const candidate of candidates) {
		const matched = matchLocale(candidate, supported);
		if (matched) return matched;
	}
	return matchLocale('en', supported) ?? supported[0] ?? 'en';
}

function readStoredLocale(): string | null {
	if (typeof window === 'undefined') return null;
	try {
		return window.localStorage.getItem(LOCALE_STORAGE_KEY);
	} catch {
		return null;
	}
}

export function setLocale(locale: string, options: { persist?: boolean } = {}): string {
	const matched = (matchLocale(locale, currentConfig.locales) ?? locale.trim()) || 'en';
	const changed = matched !== currentLocale;
	currentLocale = matched;
	if (options.persist !== false) {
		hasUserSelection = true;
		if (typeof window !== 'undefined') {
			try {
				window.localStorage.setItem(LOCALE_STORAGE_KEY, matched);
			} catch {
				// Ignore storage access errors.
			}
		}
	}
	localeStore.set(matched);
	syncDocumentLang(matched);
	if (changed) {
		notifyLocaleChange(matched);
	}
	return matched;
}

export function initLocale(): string {
	const stored = readStoredLocale();
	if (stored) {
		const matched = matchLocale(stored, currentConfig.locales);
		if (matched) {
			hasUserSelection = true;
			return setLocale(matched, { persist: false });
		}
	}
	if (currentConfig.defaultLocale) {
		const matched = matchLocale(currentConfig.defaultLocale, currentConfig.locales);
		if (matched) {
			return setLocale(matched, { persist: false });
		}
	}
	return setLocale(detectBrowserLocale(currentConfig.locales), { persist: false });
}

export function applyServerI18n(meta?: Partial<AdminI18nMeta> | null): void {
	const locales = Array.isArray(meta?.locales) && meta.locales.length > 0
		? meta.locales.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
		: [...BUILTIN_LOCALES];
	const nextLocales = locales.length > 0 ? locales : [...BUILTIN_LOCALES];
	const nextConfig: AdminI18nMeta = {
		...(typeof meta?.defaultLocale === 'string' && meta.defaultLocale.trim()
			? { defaultLocale: meta.defaultLocale.trim() }
			: {}),
		locales: nextLocales,
		messages: meta?.messages && typeof meta.messages === 'object' ? meta.messages : {},
	};
	currentConfig = nextConfig;
	i18nConfigStore.set(nextConfig);

	const stored = readStoredLocale();
	if (stored) {
		const matched = matchLocale(stored, nextLocales);
		if (matched) {
			hasUserSelection = true;
			setLocale(matched, { persist: false });
			return;
		}
	}
	if (!hasUserSelection && nextConfig.defaultLocale) {
		const matched = matchLocale(nextConfig.defaultLocale, nextLocales);
		if (matched) {
			setLocale(matched, { persist: false });
			return;
		}
	}
	const fallbackMatched = matchLocale(currentLocale, nextLocales) ?? detectBrowserLocale(nextLocales);
	setLocale(fallbackMatched, { persist: false });
}

export function onLocaleChange(listener: (locale: string) => void): () => void {
	localeListeners.add(listener);
	return () => {
		localeListeners.delete(listener);
	};
}

export function t(key: string, params?: TranslationParams, fallback?: string): string {
	return translateWithState(key, params, fallback, get(localeStore), get(i18nConfigStore));
}

export function tText(value: LocalizedString | null | undefined, params?: TranslationParams): string {
	return resolveTextWithState(value, params, get(localeStore), get(i18nConfigStore));
}

/** Reactive translation function for Svelte templates: `$tr('nav.overview')` */
export const tr = derived([localeStore, i18nConfigStore], ([$locale, $config]) => {
	return (key: string, params?: TranslationParams, fallback?: string) =>
		translateWithState(key, params, fallback, $locale, $config);
});

/** Reactive localized string resolver for Svelte templates: `$tt(item.label)` */
export const tt = derived([localeStore, i18nConfigStore], ([$locale, $config]) => {
	return (value: LocalizedString | null | undefined, params?: TranslationParams) =>
		resolveTextWithState(value, params, $locale, $config);
});

export function resetLocaleForTests(): void {
	currentLocale = 'en';
	currentConfig = { locales: [...BUILTIN_LOCALES], messages: {} };
	hasUserSelection = false;
	localeListeners.clear();
	localeStore.set(currentLocale);
	i18nConfigStore.set(currentConfig);
	if (typeof window !== 'undefined') {
		try {
			window.localStorage.removeItem(LOCALE_STORAGE_KEY);
		} catch {
			// Ignore storage errors.
		}
	}
	syncDocumentLang(currentLocale);
}
