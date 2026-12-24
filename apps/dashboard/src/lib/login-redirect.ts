import { base } from '#lib/app-base';

const APP_ORIGIN = 'http://flarebase.local';
const LOGIN_PATH = `${base}/login`;
const MANUAL_LOGOUT_FLAG = 'flarebase_admin_manual_logout';

export interface RedirectUrlLike {
	pathname: string;
	search: string;
	hash: string;
}

function toPath(url: RedirectUrlLike): string {
	return `${url.pathname}${url.search}${url.hash}`;
}

function isAppPath(pathname: string): boolean {
	if (!base) return pathname.startsWith('/');
	return pathname === base || pathname.startsWith(`${base}/`);
}

export function normalizePostLoginPath(input: string | RedirectUrlLike | null | undefined): string | null {
	if (!input) return null;

	try {
		let url: RedirectUrlLike;
		if (typeof input === 'string') {
			if (!input.startsWith('/') || input.startsWith('//') || input.includes('\\') || /[\r\n\t]/.test(input)) {
				return null;
			}
			const parsed = new URL(input, APP_ORIGIN);
			if (parsed.origin !== APP_ORIGIN || parsed.pathname.startsWith('//')) return null;
			url = parsed;
		} else {
			if (input.pathname.startsWith('//') || input.pathname.includes('\\')) return null;
			url = input;
		}
		if (!isAppPath(url.pathname)) return null;
		if (url.pathname === LOGIN_PATH || url.pathname === `${LOGIN_PATH}/`) return null;
		return toPath(url);
	} catch {
		return null;
	}
}

export function buildLoginPath(input: string | RedirectUrlLike | null | undefined): string {
	const next = normalizePostLoginPath(input);
	if (!next) return LOGIN_PATH;

	const url = new URL(LOGIN_PATH, APP_ORIGIN);
	url.searchParams.set('next', next);
	return toPath(url);
}

export function getPostLoginPath(url: { searchParams: { get(name: string): string | null } }): string {
	return (
		normalizePostLoginPath(url.searchParams.get('next'))
		?? normalizePostLoginPath(url.searchParams.get('returnTo'))
		?? `${base}/`
	);
}

export function markManualLogout(): void {
	if (typeof sessionStorage === 'undefined') return;
	try {
		sessionStorage.setItem(MANUAL_LOGOUT_FLAG, '1');
	} catch {
		// Ignore storage errors and fall back to the standard redirect.
	}
}

export function consumeManualLogout(): boolean {
	if (typeof sessionStorage === 'undefined') return false;
	try {
		const flagged = sessionStorage.getItem(MANUAL_LOGOUT_FLAG) === '1';
		sessionStorage.removeItem(MANUAL_LOGOUT_FLAG);
		return flagged;
	} catch {
		return false;
	}
}
