import { describe, expect, it } from 'vitest';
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
});
