/**
 * API client for the FlareBase admin dashboard.
 *
 * Calls the Worker server at {apiOrigin}/admin/api/{path}
 *
 * Features:
 * - JWT auto-attach from auth store
 * - Auto-refresh on 401 within the original admin session
 * - Structured error parsing: server returns { code, message }
 */

import { get } from 'svelte/store';
import { authStore } from '$lib/stores/auth';
import { addToast } from '$lib/stores/toast.svelte';
import { getAdminApiUrl } from '$lib/runtime-config';
import { describeActionError } from '$lib/error-messages';
import { getLocale } from '$lib/i18n';

// ── Error type ──────────────────────────────────────────

export class ApiError extends Error {
	code: number | string;
	status: number;
	data?: unknown;

	constructor(status: number, code: number | string, message: string, data?: unknown) {
		super(message);
		this.name = 'ApiError';
		this.status = status;
		this.code = code;
		this.data = data;
	}
}

// ── Internal helpers ────────────────────────────────────

interface RequestOpts {
	method?: string;
	body?: unknown;
	headers?: Record<string, string>;
}

// Restrict request bodies to types that can be replayed after a rejected 401.
type ReplayableRequest = Omit<RequestOpts, 'body'> & { body?: string | FormData };

async function parseErrorBody(res: Response): Promise<{ code: string; message: string; data?: unknown }> {
	try {
		const json = await res.json();
		return {
			code: json.code ?? 'UNKNOWN',
			message: json.message ?? (res.statusText || `Request failed with HTTP ${res.status}`),
			data: json.data
		};
	} catch {
		return {
			code: 'UNKNOWN',
			message: res.statusText || `Request failed with HTTP ${res.status}`,
		};
	}
}

async function fetchAdminResponse(path: string, opts: ReplayableRequest = {}): Promise<Response> {
	const url = getAdminApiUrl(path);
	const auth = get(authStore);
	const sessionGeneration = authStore.getSessionGeneration();

	const send = (accessToken: string | null) => {
		const headers: Record<string, string> = {
			'X-FlareBase-Locale': getLocale(),
			...opts.headers,
		};
		if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
		return fetch(url, { method: opts.method ?? 'GET', headers, body: opts.body });
	};
	let res = await send(auth.accessToken);

	// ── 401 auto-refresh ────────────────────────────────
	if (res.status === 401) {
		const sameSession = () => authStore.getSessionGeneration() === sessionGeneration
			&& get(authStore).admin?.id === auth.admin?.id;
		const token = get(authStore).accessToken;
		const refreshed = auth.admin && sameSession() && (
			(!!token && token !== auth.accessToken) || await authStore.refresh()
		);
		if (refreshed && sameSession()) {
			res = await send(get(authStore).accessToken);
		} else if (auth.admin && sameSession() && get(authStore).accessToken) {
			throw new ApiError(503, 'REFRESH_UNAVAILABLE', 'Could not refresh the admin session. Please retry.');
		} else {
			throw new ApiError(401, 'UNAUTHORIZED', 'Admin session changed or expired. Sign in again if needed.');
		}
	}

	if (!res.ok) {
		const err = await parseErrorBody(res);
		throw new ApiError(res.status, err.code, err.message, err.data);
	}

	return res;
}

// ── Public API ──────────────────────────────────────────

/**
 * Call the Worker server API.
 * Path is relative — e.g. `api.fetch<Schema>('data/schema')`
 * resolves to `{apiOrigin}/admin/api/data/schema`.
 */
async function apiFetch<T = unknown>(path: string, opts: RequestOpts = {}): Promise<T> {
	const res = await fetchAdminResponse(path, {
		method: opts.method,
		headers: { 'Content-Type': 'application/json', ...opts.headers },
		body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
	});
	return res.status === 204 ? undefined as T : res.json() as Promise<T>;
}

/**
 * Convenience wrapper that catches ApiError and shows a toast.
 * Returns `null` on failure instead of throwing.
 */
async function safeFetch<T = unknown>(
	fetcher: () => Promise<T>,
	errorLabel?: string
): Promise<T | null> {
	try {
		return await fetcher();
	} catch (err) {
		addToast({
			type: 'error',
			message: describeActionError(err, errorLabel ?? 'Request failed.'),
		});
		return null;
	}
}

export const api = {
	fetch: apiFetch,
	fetchResponse: fetchAdminResponse,
	safeFetch
} as const;
