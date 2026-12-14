function escapeInlineJson(value: string): string {
	return value.replace(/<\/script/gi, '<\\/script');
}

/**
 * Pinned Scalar API Reference release.
 *
 * Never reference a floating "latest" build from a third-party CDN: that would let
 * the CDN ship arbitrary new code into the docs iframe on every deploy. Pin to an
 * exact version tag so the served bytes are stable and auditable.
 */
export const SCALAR_API_REFERENCE_VERSION = '1.25.0';
export const SCALAR_API_REFERENCE_SRC =
	`https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_API_REFERENCE_VERSION}`;

/**
 * Boot prelude for the sandboxed docs iframe.
 *
 * Scalar 1.25.0 reads `localStorage` while its root component is setting up, and
 * its vue-router history builds the next URL from `location.protocol`, `host`,
 * and `pathname`. An opaque blob document denies storage, and Chrome reports that
 * blob pathname without the inner scheme colon, so the router asks
 * `history.replaceState` for `blob://https//…`. The call throws, and the router
 * then assigns that malformed URL, which unloads the iframe.
 *
 * This prelude keeps the opaque origin. Storage that the sandbox rejects is
 * replaced with an in-memory view, and history or location updates that the
 * opaque origin rejects are ignored instead of navigating the frame away.
 */
const DOCS_SANDBOX_COMPAT_SCRIPT = `/* flarebase-docs-sandbox */
(function () {
	function isSecurityError(error) {
		return !!error && (error.name === 'SecurityError' || error.code === 18);
	}

	function createMemoryStorage() {
		var items = Object.create(null);
		return {
			get length() {
				return Object.keys(items).length;
			},
			key: function (index) {
				var keys = Object.keys(items);
				return index >= 0 && index < keys.length ? keys[index] : null;
			},
			getItem: function (key) {
				var name = String(key);
				return Object.prototype.hasOwnProperty.call(items, name) ? items[name] : null;
			},
			setItem: function (key, value) {
				items[String(key)] = String(value);
			},
			removeItem: function (key) {
				delete items[String(key)];
			},
			clear: function () {
				items = Object.create(null);
			},
		};
	}

	function storageDenied(name) {
		try {
			return window[name] == null;
		} catch (error) {
			return isSecurityError(error);
		}
	}

	function installMemoryStorage(name) {
		if (!storageDenied(name)) return;
		var storage = createMemoryStorage();
		try {
			Object.defineProperty(window, name, {
				configurable: true,
				enumerable: true,
				get: function () { return storage; },
			});
		} catch (error) {
			// The native accessor is not configurable. Scalar will still fail closed.
		}
	}

	installMemoryStorage('localStorage');
	installMemoryStorage('sessionStorage');

	function guardHistory(name) {
		var original = history[name];
		if (typeof original !== 'function') return;
		history[name] = function (state, title, url) {
			try {
				return original.call(history, state, title, url);
			} catch (error) {
				if (!isSecurityError(error)) throw error;
			}
		};
	}

	guardHistory('pushState');
	guardHistory('replaceState');

	function isMalformedBlobUrl(url) {
		if (url == null) return false;
		var value = typeof url === 'string' ? url : String(url);
		return value.indexOf('blob://') === 0;
	}

	function guardLocation(name) {
		var original = location[name];
		if (typeof original !== 'function') return;
		try {
			location[name] = function (url) {
				if (isMalformedBlobUrl(url)) return;
				try {
					return original.call(location, url);
				} catch (error) {
					if (!isSecurityError(error)) throw error;
				}
			};
		} catch (error) {
			// Location methods are not writable in every browser. The history guard
			// still stops the router from reaching this fallback.
		}
	}

	guardLocation('assign');
	guardLocation('replace');
})();`;

/**
 * Build the standalone HTML document rendered inside the docs iframe.
 *
 * Security model:
 * - The iframe is sandboxed WITHOUT `allow-same-origin`, so it runs on an opaque
 *   origin and cannot read the admin session even though the
 *   third-party Scalar bundle executes inside it.
 * - The short-lived admin access token is delivered on demand via `postMessage`
 *   from the parent window and kept in memory only. The long-lived refresh token
 *   stays in an HttpOnly cookie; refreshes are performed by the parent.
 */
export function buildScalarHtml(specJson: string, origin: string): string {
	const escapedSpecJson = escapeInlineJson(specJson);

	return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>body { margin: 0; }</style>
<script>
${DOCS_SANDBOX_COMPAT_SCRIPT}
</script>
</head>
<body>
<script>
const FLAREBASE_ORIGIN = ${JSON.stringify(origin)};
const ADMIN_API_PREFIX = '/admin/api/';
const ADMIN_AUTH_SKIP_PATHS = new Set([
\t'/admin/api/auth/login',
\t'/admin/api/auth/refresh',
\t'/admin/api/setup',
\t'/admin/api/setup/status'
]);

const MSG_READY = 'flarebase-docs-ready';
const MSG_REQUEST_TOKEN = 'flarebase-docs-request-token';
const MSG_TOKEN = 'flarebase-admin-token';

// In-memory only. The iframe never touches localStorage, so a compromised Scalar
// bundle cannot exfiltrate the admin session.
let adminAccessToken = null;
let pendingTokenRequest = null;

window.addEventListener('message', (event) => {
\tif (event.source !== window.parent) return;
\tconst data = event.data;
\tif (!data || data.type !== MSG_TOKEN) return;
\tadminAccessToken = typeof data.accessToken === 'string' ? data.accessToken : null;
\tif (pendingTokenRequest) {
\t\tpendingTokenRequest.resolve(adminAccessToken);
\t\tpendingTokenRequest = null;
\t}
});

function requestAdminToken(refresh) {
\tif (pendingTokenRequest) return pendingTokenRequest.promise;
\tlet resolve;
\tconst promise = new Promise((r) => { resolve = r; });
\tpendingTokenRequest = { resolve, promise };
\twindow.parent.postMessage({ type: MSG_REQUEST_TOKEN, refresh: Boolean(refresh) }, '*');
\t// Fail open after a short wait so a silent parent cannot hang every request.
\tsetTimeout(() => {
\t\tif (pendingTokenRequest) {
\t\t\tpendingTokenRequest.resolve(adminAccessToken);
\t\t\tpendingTokenRequest = null;
\t\t}
\t}, 5000);
\treturn promise;
}

function hasExplicitAuthorization(headers) {
\tconst authorization = headers.get('authorization');
\tif (!authorization) return false;
\treturn !/^Bearer\\s*$/i.test(authorization);
}

function hasExplicitServiceKey(headers) {
\treturn Boolean(headers.get('x-flarebase-service-key'));
}

function shouldAttachAdminAuth(url, headers) {
\tif (url.origin !== FLAREBASE_ORIGIN) return false;
\tif (!url.pathname.startsWith(ADMIN_API_PREFIX)) return false;
\tif (ADMIN_AUTH_SKIP_PATHS.has(url.pathname)) return false;
\tif (hasExplicitAuthorization(headers)) return false;
\tif (hasExplicitServiceKey(headers)) return false;
\treturn true;
}

function withAdminToken(request, accessToken) {
\tconst headers = new Headers(request.headers);
\theaders.set('Authorization', \`Bearer \${accessToken}\`);
\treturn new Request(request, { headers });
}

const originalFetch = window.fetch.bind(window);

window.fetch = async (input, init) => {
\tconst baseRequest = input instanceof Request ? input : new Request(input, init);
\tconst requestUrl = new URL(baseRequest.url, FLAREBASE_ORIGIN);
\tif (!shouldAttachAdminAuth(requestUrl, baseRequest.headers)) {
\t\treturn originalFetch(baseRequest);
\t}

\tlet token = adminAccessToken ?? (await requestAdminToken(false));
\tif (!token) return originalFetch(baseRequest);

\tlet response = await originalFetch(withAdminToken(baseRequest.clone(), token));
\tif (response.status !== 401) return response;

\tconst refreshedToken = await requestAdminToken(true);
\tif (!refreshedToken) return response;
\treturn originalFetch(withAdminToken(baseRequest.clone(), refreshedToken));
};

// Let the parent know the iframe is ready to receive the initial access token.
window.parent.postMessage({ type: MSG_READY }, '*');
</script>
<script id="api-reference" data-proxy-url="https://proxy.scalar.com" type="application/json">${escapedSpecJson}<\/script>
<script src=${JSON.stringify(SCALAR_API_REFERENCE_SRC)}><\/script>
</body>
</html>`;
}
