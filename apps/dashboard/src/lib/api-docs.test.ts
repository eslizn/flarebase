import { describe, expect, it, vi } from 'vitest';
import { buildScalarHtml, SCALAR_API_REFERENCE_SRC } from './api-docs';

function securityError(message: string): DOMException {
	return new DOMException(message, 'SecurityError');
}

function shimSource(html: string): string {
	const marker = '/* flarebase-docs-sandbox */';
	const start = html.indexOf(marker);
	const end = html.indexOf('</script>', start);
	if (start === -1 || end === -1) throw new Error('docs sandbox prelude was not emitted');
	return html.slice(start, end);
}

function bridgeSource(html: string): string {
	const marker = 'const FLAREBASE_ORIGIN =';
	const start = html.indexOf(marker);
	const end = html.indexOf('</script>', start);
	if (start === -1 || end === -1) throw new Error('docs bridge script was not emitted');
	return html.slice(start, end);
}

function installDeniedStorage(name: 'localStorage' | 'sessionStorage'): void {
	Object.defineProperty(window, name, {
		configurable: true,
		enumerable: true,
		get() {
			throw securityError(
				`Failed to read the '${name}' property from 'Window': The document is sandboxed and lacks the 'allow-same-origin' flag.`,
			);
		},
	});
}

describe('sandboxed API docs document', () => {
	it('installs the opaque-origin prelude before the pinned Scalar bundle', () => {
		const html = buildScalarHtml('{"openapi":"3.1.0"}', 'https://clicker.eslizn.com');
		const prelude = html.indexOf('/* flarebase-docs-sandbox */');
		const bundle = html.indexOf(SCALAR_API_REFERENCE_SRC);

		expect(prelude).toBeGreaterThan(-1);
		expect(bundle).toBeGreaterThan(prelude);
		expect(html).not.toContain('allow-same-origin');
		expect(html).not.toContain('data-proxy-url');
		expect(html).not.toContain('proxy.scalar.com');
		expect(html).toContain('integrity="sha384-VPR3QD7bdyIR9EHf6dRrFXz7NO0yJV7/UCVTLQ6e7a0wgzot5WaxvciVrrYOKEpU"');
		expect(html).toContain('crossorigin="anonymous"');
	});

	it('keeps a working storage implementation when the sandbox allows it', () => {
		const replaceState = history.replaceState;
		const pushState = history.pushState;
		try {
			localStorage.setItem('keep', '1');
			new Function(shimSource(buildScalarHtml('{}', 'https://clicker.eslizn.com')))();
			expect(localStorage.getItem('keep')).toBe('1');
		} finally {
			history.replaceState = replaceState;
			history.pushState = pushState;
		}
	});

	it('gives Scalar memory storage and ignores the blob history rewrite', () => {
		const localStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
		const sessionStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
		const replaceState = history.replaceState;
		const pushState = history.pushState;
		try {
			installDeniedStorage('localStorage');
			installDeniedStorage('sessionStorage');

			const navigated: string[] = [];
			history.replaceState = () => {
				throw securityError(
					"Failed to execute 'replaceState' on 'History': A history state object with URL 'blob://https//clicker.eslizn.com/id' cannot be created.",
				);
			};
			history.pushState = () => {
				throw securityError("Failed to execute 'pushState' on 'History'.");
			};

			new Function(shimSource(buildScalarHtml('{}', 'https://clicker.eslizn.com')))();

			localStorage.setItem('isDark', 'true');
			expect(localStorage.getItem('isDark')).toBe('true');
			expect(sessionStorage.getItem('isDark')).toBeNull();
			localStorage.clear();
			expect(localStorage.getItem('isDark')).toBeNull();
			expect(localStorage.length).toBe(0);
			localStorage.setItem('sidebarWidth', '280px');
			expect(localStorage.key(0)).toBe('sidebarWidth');

			const malformed = 'blob://https//clicker.eslizn.com/f0764877-721a-423d-8eb0-22c8c73bc152';
			expect(() => history.replaceState({}, '', malformed)).not.toThrow();
			expect(() => history.pushState({}, '', malformed)).not.toThrow();

			// vue-router only assigns the bad URL when replaceState throws.
			try {
				history.replaceState({}, '', malformed);
			} catch {
				navigated.push(malformed);
			}
			expect(navigated).toEqual([]);
		} finally {
			if (localStorageDescriptor) Object.defineProperty(window, 'localStorage', localStorageDescriptor);
			if (sessionStorageDescriptor) Object.defineProperty(window, 'sessionStorage', sessionStorageDescriptor);
			history.replaceState = replaceState;
			history.pushState = pushState;
		}
	});

	it('still surfaces history failures that are not caused by the opaque origin', () => {
		const replaceState = history.replaceState;
		try {
			history.replaceState = () => {
				throw new Error('history backend failed');
			};
			new Function(shimSource(buildScalarHtml('{}', 'https://clicker.eslizn.com')))();
			expect(() => history.replaceState({}, '', '/docs')).toThrow(/history backend failed/);
		} finally {
			history.replaceState = replaceState;
		}
	});

	it('uses MessageChannel handshake, preserves init overrides on Request inputs, and upgrades refresh=false requests', async () => {
		const originalFetch = window.fetch;
		const originalPostMessage = window.parent.postMessage;
		const postedToParent: Array<{ data: unknown; targetOrigin: string; transferCount: number }> = [];
		const postedPorts: MessagePort[] = [];

		window.parent.postMessage = ((data: unknown, targetOrigin: string, transfer?: Transferable[]) => {
			postedToParent.push({
				data,
				targetOrigin,
				transferCount: transfer?.length ?? 0,
			});
			if (transfer?.[0]) {
				postedPorts.push(transfer[0] as MessagePort);
			}
		}) as typeof window.parent.postMessage;

		const observedRequests: Array<{ url: string; method: string; auth: string | null; custom: string | null }> = [];
		let requestCount = 0;
		window.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const req = input as Request;
			requestCount += 1;
			observedRequests.push({
				url: req.url,
				method: req.method,
				auth: req.headers.get('authorization'),
				custom: req.headers.get('x-custom'),
			});
			if (requestCount === 1) {
				return new Response(null, { status: 401 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as typeof window.fetch;

		try {
			const html = buildScalarHtml('{}', 'https://clicker.eslizn.com', {
				bridgeNonce: 'nonce-123',
				parentOrigin: 'https://admin.example.com',
			});
			new Function(bridgeSource(html))();

			expect(postedToParent[0]).toEqual({
				data: { type: 'flarebase-docs-ready', nonce: 'nonce-123' },
				targetOrigin: 'https://admin.example.com',
				transferCount: typeof MessageChannel === 'function' ? 1 : 0,
			});

			const parentMessages: unknown[] = [];
			if (postedPorts[0]) {
				postedPorts[0].onmessage = (ev) => {
					parentMessages.push(ev.data);
					const msg = ev.data as { type?: string; refresh?: boolean };
					if (msg.type === 'flarebase-docs-request-token') {
						postedPorts[0].postMessage({
							type: 'flarebase-admin-token',
							accessToken: msg.refresh ? 'refreshed-jwt' : 'initial-jwt',
						});
					}
				};
			}

			const response = await window.fetch(
				new Request('https://clicker.eslizn.com/admin/api/data/schema', { method: 'GET' }),
				{ method: 'POST', headers: { 'X-Custom': 'override-val' } },
			);

			expect(response.status).toBe(200);
			expect(observedRequests[0]).toEqual({
				url: 'https://clicker.eslizn.com/admin/api/data/schema',
				method: 'POST',
				auth: 'Bearer initial-jwt',
				custom: 'override-val',
			});
			expect(observedRequests[1]).toEqual({
				url: 'https://clicker.eslizn.com/admin/api/data/schema',
				method: 'POST',
				auth: 'Bearer refreshed-jwt',
				custom: 'override-val',
			});
			expect(parentMessages).toEqual([
				{ type: 'flarebase-docs-request-token', refresh: false },
				{ type: 'flarebase-docs-request-token', refresh: true },
			]);
		} finally {
			postedPorts.forEach((port) => port.close());
			window.fetch = originalFetch;
			window.parent.postMessage = originalPostMessage;
		}
	});

	it('escapes inline script delimiters and line separators in specJson and constants', () => {
		const html = buildScalarHtml(
			'{"title":"</script><img src=x onerror=1>&\u2028\u2029"}',
			'https://api.example.com?a=1&b=2</script>',
			{
				bridgeNonce: 'n<1>&\u2028',
				parentOrigin: 'https://parent.example.com>\u2029',
			},
		);

		expect(html).not.toContain('</script><img');
		expect(html).toContain('\\u003c/script\\u003e');
		expect(html).toContain('\\u0026');
		expect(html).toContain('\\u2028');
		expect(html).toContain('\\u2029');
	});
});
