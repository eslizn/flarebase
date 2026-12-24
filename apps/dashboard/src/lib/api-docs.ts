function escapeInlineScriptChars(value: string): string {
	return value
		.replace(/</g, '\\u003c')
		.replace(/>/g, '\\u003e')
		.replace(/&/g, '\\u0026')
		.replace(/\u2028/g, '\\u2028')
		.replace(/\u2029/g, '\\u2029');
}

function escapeInlineJson(value: string): string {
	return escapeInlineScriptChars(value);
}

function serializeInlineScriptValue(value: unknown): string {
	return escapeInlineScriptChars(JSON.stringify(value));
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
export function buildScalarHtml(
	specJson: string,
	origin: string,
	options?: { bridgeNonce?: string; parentOrigin?: string },
): string {
	const escapedSpecJson = escapeInlineJson(specJson);
	const bridgeNonce = options?.bridgeNonce ?? '';
	const parentOrigin = options?.parentOrigin ?? '';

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
const FLAREBASE_ORIGIN = ${serializeInlineScriptValue(origin)};
const BRIDGE_NONCE = ${serializeInlineScriptValue(bridgeNonce)};
const PARENT_ORIGIN = ${serializeInlineScriptValue(parentOrigin)};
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
const bridgeChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;

function handleTokenMessage(data) {
\tadminAccessToken = typeof data.accessToken === 'string' ? data.accessToken : null;
\tif (pendingTokenRequest) {
\t\tconst active = pendingTokenRequest;
\t\tpendingTokenRequest = null;
\t\tclearTimeout(active.timer);
\t\tactive.resolve(adminAccessToken);
\t}
}

if (bridgeChannel) {
\tbridgeChannel.port1.onmessage = (event) => {
\t\tconst data = event.data;
\t\tif (!data || data.type !== MSG_TOKEN) return;
\t\thandleTokenMessage(data);
\t};
} else {
\twindow.addEventListener('message', (event) => {
\t\tif (event.source !== window.parent) return;
\t\tif (PARENT_ORIGIN && event.origin !== PARENT_ORIGIN) return;
\t\tconst data = event.data;
\t\tif (!data || data.type !== MSG_TOKEN) return;
\t\thandleTokenMessage(data);
\t});
}

function requestAdminToken(refresh) {
\tconst wantsRefresh = Boolean(refresh);
\tif (pendingTokenRequest && (!wantsRefresh || pendingTokenRequest.refresh)) {
\t\treturn pendingTokenRequest.promise;
\t}
\tconst priorEntry = pendingTokenRequest;
\tif (priorEntry) {
\t\tclearTimeout(priorEntry.timer);
\t}
\tconst entry = { resolve: null, promise: null, refresh: wantsRefresh, timer: null };
\tentry.promise = new Promise((r) => {
\t\tentry.resolve = (token) => {
\t\t\tr(token);
\t\t\tif (priorEntry && priorEntry.resolve) {
\t\t\t\tpriorEntry.resolve(token);
\t\t\t}
\t\t};
\t});
\tpendingTokenRequest = entry;
\tif (bridgeChannel) {
\t\tbridgeChannel.port1.postMessage({ type: MSG_REQUEST_TOKEN, refresh: wantsRefresh });
\t} else {
\t\twindow.parent.postMessage(
\t\t\t{ type: MSG_REQUEST_TOKEN, nonce: BRIDGE_NONCE, refresh: wantsRefresh },
\t\t\tPARENT_ORIGIN || '*',
\t\t);
\t}
\t// Fail open after a short wait so a silent parent cannot hang every request.
\tentry.timer = setTimeout(() => {
\t\tif (pendingTokenRequest === entry) {
\t\t\tpendingTokenRequest = null;
\t\t\tentry.resolve(adminAccessToken);
\t\t}
\t}, 5000);
\treturn entry.promise;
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
\tconst baseRequest = input instanceof Request && init === undefined ? input : new Request(input, init);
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
window.parent.postMessage(
\t{ type: MSG_READY, nonce: BRIDGE_NONCE },
\tPARENT_ORIGIN || '*',
\tbridgeChannel ? [bridgeChannel.port2] : undefined,
);
</script>
<script id="api-reference" type="application/json">${escapedSpecJson}<\/script>
<script src=${JSON.stringify(SCALAR_API_REFERENCE_SRC)} integrity="sha384-VPR3QD7bdyIR9EHf6dRrFXz7NO0yJV7/UCVTLQ6e7a0wgzot5WaxvciVrrYOKEpU" crossorigin="anonymous"><\/script>
</body>
</html>`;
}
