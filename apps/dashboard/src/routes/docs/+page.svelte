<script lang="ts">
	import { onMount } from 'svelte';
	import { get } from 'svelte/store';
	import PageShell from '$lib/components/layout/PageShell.svelte';
	import { describeActionError } from '$lib/error-messages';
	import { buildScalarHtml } from '$lib/api-docs';
	import { authStore } from '$lib/stores/auth';
	import { getAdminApiOrigin } from '$lib/runtime-config';

	let iframeSrc = $state('');
	let iframeEl = $state<HTMLIFrameElement | null>(null);
	let loading = $state(true);
	let error = $state('');

	let disposed = false;
	let bridgePort: MessagePort | null = null;
	let bridgeNonce = '';

	// The docs iframe runs on an opaque origin (no `allow-same-origin`) and cannot
	// read the admin session. It receives the short-lived access token strictly
	// over a transferred MessageChannel port after presenting a per-mount nonce;
	// the long-lived refresh token stays in the server-issued HttpOnly cookie.
	async function respondWithToken(port: MessagePort, refresh: boolean) {
		if (refresh) {
			await authStore.refresh();
		}
		if (disposed || bridgePort !== port) return;
		const accessToken = get(authStore).accessToken ?? null;
		port.postMessage({ type: 'flarebase-admin-token', accessToken });
	}

	function handleIframeMessage(event: MessageEvent) {
		const frameWindow = iframeEl?.contentWindow;
		if (!frameWindow || event.source !== frameWindow || event.origin !== 'null') return;
		const data = event.data as { type?: unknown; nonce?: unknown } | null;
		if (!data || data.type !== 'flarebase-docs-ready' || data.nonce !== bridgeNonce) {
			return;
		}
		const port = event.ports?.[0];
		if (!port) return;
		if (bridgePort && bridgePort !== port) {
			bridgePort.close();
		}
		bridgePort = port;
		port.onmessage = (portEvent: MessageEvent) => {
			const msg = portEvent.data as { type?: unknown; refresh?: unknown } | null;
			if (!msg || msg.type !== 'flarebase-docs-request-token') return;
			void respondWithToken(port, msg.refresh === true);
		};
		void respondWithToken(port, false);
	}

	onMount(() => {
		disposed = false;
		bridgeNonce = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
			? crypto.randomUUID()
			: Math.random().toString(36).slice(2);
		window.addEventListener('message', handleIframeMessage);

		let objectUrl = '';
		(async () => {
			try {
				let accessToken = get(authStore).accessToken;
				if (!accessToken) {
					await authStore.refresh();
					accessToken = get(authStore).accessToken;
				}
				if (disposed) return;
				if (!accessToken) {
					loading = false;
					error = 'Admin session expired. Sign in again to load API docs.';
					return;
				}

				const apiOrigin = getAdminApiOrigin();
				const specRes = await fetch(`${apiOrigin}/openapi.json`);
				if (!specRes.ok) throw new Error(`Failed to fetch OpenAPI spec (${specRes.status})`);
				const specJson = await specRes.text();
				if (disposed) return;

				const html = buildScalarHtml(specJson, apiOrigin, {
					bridgeNonce,
					parentOrigin: window.location.origin,
				});

				const blob = new Blob([html], { type: 'text/html' });
				objectUrl = URL.createObjectURL(blob);
				if (disposed) {
					URL.revokeObjectURL(objectUrl);
					objectUrl = '';
					return;
				}
				iframeSrc = objectUrl;
				loading = false;
			} catch (err) {
				if (disposed) return;
				loading = false;
				error = describeActionError(err, 'Failed to initialize API docs.');
			}
		})();

		return () => {
			disposed = true;
			window.removeEventListener('message', handleIframeMessage);
			bridgePort?.close();
			bridgePort = null;
			if (objectUrl) URL.revokeObjectURL(objectUrl);
		};
	});
</script>

<PageShell title="API Docs" description="Interactive OpenAPI documentation for your FlareBase instance">
	<div class="api-docs">
		{#if loading}
			<div class="loading-state">Loading API documentation...</div>
		{/if}
		{#if error}
			<div class="error-state">{error}</div>
		{/if}
		{#if iframeSrc}
			<iframe
				bind:this={iframeEl}
				src={iframeSrc}
				class="scalar-frame"
				title="API Documentation"
				sandbox="allow-scripts allow-popups"
			></iframe>
		{/if}
	</div>
</PageShell>

<style>
	.api-docs {
		min-height: 70vh;
		display: flex;
		flex-direction: column;
	}

	.loading-state {
		padding: var(--space-7);
		text-align: center;
		color: var(--color-text-secondary);
	}

	.error-state {
		padding: var(--space-5);
		text-align: center;
		color: var(--color-danger);
		background: color-mix(in srgb, var(--color-danger) 8%, transparent);
		border-radius: var(--radius-md);
		font-size: 13px;
	}

	.scalar-frame {
		flex: 1;
		width: 100%;
		min-height: 80vh;
		border: none;
		border-radius: var(--radius-md);
	}
</style>
