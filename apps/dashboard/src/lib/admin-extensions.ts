import { goto } from '$app/navigation';
import { api } from '$lib/api';
import { base } from '$lib/app-base';
import { toastError, toastSuccess } from '$lib/stores/toast.svelte';
import {
	getLocale,
	onLocaleChange,
	setLocale,
	t,
	tText,
	type LocalizedString,
	type TranslationParams,
} from '$lib/i18n';
import type {
	AdminActionCondition,
	AdminActionResult,
	AdminExtensionsMeta,
} from '$lib/stores/schema';

const MODULE_PATH_PATTERN = /^[a-zA-Z0-9._/-]+\.m?js$/;
const CUSTOM_ELEMENT_TAG_PATTERN = /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/;

export interface AdminExtensionHost {
	fetch: typeof api.fetch;
	runAction: (
		menuId: string,
		actionId: string,
		payload?: { ids?: string[]; input?: Record<string, unknown> },
	) => Promise<AdminActionResult>;
	toast: {
		success: (message: string) => void;
		error: (message: string) => void;
	};
	navigate: (href: string, options?: { openInNewTab?: boolean }) => void;
	refresh: () => Promise<void>;
	basePath: string;
	readonly locale: string;
	setLocale: (locale: string) => string;
	t: (key: string, params?: TranslationParams, fallback?: string) => string;
	tText: (value: LocalizedString | null | undefined, params?: TranslationParams) => string;
	onLocaleChange: (listener: (locale: string) => void) => () => void;
}

export function isValidExtensionModulePath(modulePath: string): boolean {
	if (!modulePath || modulePath.trim() !== modulePath) return false;
	if (modulePath.startsWith('/') || modulePath.includes('\\') || modulePath.includes('?') || modulePath.includes('#')) {
		return false;
	}
	const segments = modulePath.split('/');
	if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
		return false;
	}
	return MODULE_PATH_PATTERN.test(modulePath);
}

export function isValidCustomElementTag(tag: string): boolean {
	return CUSTOM_ELEMENT_TAG_PATTERN.test(tag);
}

export function isSafeNavigationUrl(url: string): boolean {
	const trimmed = url.trim();
	if (!trimmed) return false;
	if (trimmed.startsWith('/')) return !trimmed.startsWith('//') && !trimmed.startsWith('/\\');
	try {
		const parsed = new URL(trimmed);
		return parsed.protocol === 'https:' || parsed.protocol === 'http:';
	} catch {
		return false;
	}
}

export function isSafeIframeSrc(url: string): boolean {
	const trimmed = url.trim();
	if (!trimmed) return false;
	if (trimmed.startsWith('/')) return !trimmed.startsWith('//') && !trimmed.startsWith('/\\');
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol === 'https:') return true;
		if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

export function isSameOriginUrl(url: string): boolean {
	const trimmed = url.trim();
	if (!trimmed) return false;
	if (trimmed.startsWith('/')) return !trimmed.startsWith('//') && !trimmed.startsWith('/\\');
	if (typeof window === 'undefined' || !window.location?.origin || window.location.origin === 'null') {
		return false;
	}
	try {
		return new URL(trimmed, window.location.origin).origin === window.location.origin;
	} catch {
		return false;
	}
}

export function getIframeSandbox(url: string): string {
	// Omit allow-same-origin for same-origin iframes so they stay on an opaque
	// origin and cannot remove their sandbox attribute or read parent state.
	return isSameOriginUrl(url)
		? 'allow-scripts allow-forms allow-popups'
		: 'allow-scripts allow-forms allow-same-origin allow-popups';
}

export function isSafeMediaUrl(url: string): boolean {
	return isSafeNavigationUrl(url);
}

export function buildExtensionModuleUrl(basePath: string, modulePath: string): string {
	const cleanBase = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
	return `${cleanBase}/${modulePath}`;
}

const moduleLoadCache = new Map<string, Promise<void>>();

export function loadAdminExtensionModule(basePath: string, modulePath: string): Promise<void> {
	if (!isValidExtensionModulePath(modulePath)) {
		return Promise.reject(new Error(`Invalid extension module path: ${modulePath}`));
	}
	const url = buildExtensionModuleUrl(basePath, modulePath);
	const cached = moduleLoadCache.get(url);
	if (cached) return cached;

	const pending = import(/* @vite-ignore */ url)
		.then(() => undefined)
		.catch((error) => {
			moduleLoadCache.delete(url);
			throw error;
		});
	moduleLoadCache.set(url, pending);
	return pending;
}

export function createAdminExtensionHost(
	options: { refresh?: () => Promise<void> | void } = {},
): AdminExtensionHost {
	return {
		fetch: api.fetch,
		async runAction(menuId, actionId, payload = {}) {
			return api.fetch<AdminActionResult>(
				`data/menu/${encodeURIComponent(menuId)}/actions/${encodeURIComponent(actionId)}`,
				{
					method: 'POST',
					body: {
						...(payload.ids ? { ids: payload.ids } : {}),
						...(payload.input ? { input: payload.input } : {}),
					},
				},
			);
		},
		toast: {
			success: (message: string) => toastSuccess(message),
			error: (message: string) => toastError(message),
		},
		navigate(href: string, navOptions = {}) {
			if (!isSafeNavigationUrl(href)) return;
			if (navOptions.openInNewTab || href.startsWith('http://') || href.startsWith('https://')) {
				if (typeof window !== 'undefined') {
					window.open(href, '_blank', 'noopener,noreferrer');
				}
				return;
			}
			void goto(href);
		},
		async refresh() {
			await options.refresh?.();
		},
		basePath: base,
		get locale() {
			return getLocale();
		},
		setLocale,
		t,
		tText,
		onLocaleChange,
	};
}

export async function preloadAdminExtensionModules(extensions: AdminExtensionsMeta): Promise<void> {
	if (!extensions.enabled || extensions.modules.length === 0) return;
	await Promise.allSettled(
		extensions.modules.map((mod) => loadAdminExtensionModule(extensions.basePath, mod)),
	);
}

export function evaluateActionCondition(
	when: AdminActionCondition | undefined,
	row: Record<string, unknown>,
): boolean {
	if (!when) return true;
	const value = row[when.field];
	if (Object.hasOwn(when, 'equals') && value !== when.equals) {
		return false;
	}
	if (Object.hasOwn(when, 'notEquals') && value === when.notEquals) {
		return false;
	}
	if (Array.isArray(when.in) && !when.in.includes(value as string | number | boolean | null)) {
		return false;
	}
	return true;
}

export function interpolateHrefTemplate(
	template: string,
	row?: Record<string, unknown>,
): string {
	if (!row) return template;
	return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}|\{([a-zA-Z0-9_]+)\}/g, (_, doubleKey?: string, singleKey?: string) => {
		const key = doubleKey ?? singleKey ?? '';
		const value = row[key];
		return value === null || value === undefined ? '' : encodeURIComponent(String(value));
	});
}
