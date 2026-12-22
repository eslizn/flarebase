<script lang="ts">
	import {
		createAdminExtensionHost,
		isSafeIframeSrc,
		isValidCustomElementTag,
		loadAdminExtensionModule,
		type AdminExtensionHost,
	} from '$lib/admin-extensions';
	import { schemaStore, type AdminUiMountConfig } from '$lib/stores/schema';

	interface FlareBaseElement extends HTMLElement {
		flarebase?: AdminExtensionHost;
		context?: Record<string, unknown>;
		props?: Record<string, unknown>;
	}

	let {
		mount,
		context = {},
		onRefresh,
		minHeight = '180px',
	}: {
		mount: AdminUiMountConfig;
		context?: Record<string, unknown>;
		onRefresh?: () => Promise<void> | void;
		minHeight?: string;
	} = $props();

	let containerEl = $state<HTMLDivElement | null>(null);
	let elementRef = $state<FlareBaseElement | null>(null);
	let loading = $state(false);
	let errorMessage = $state('');

	let host = $derived(createAdminExtensionHost({ refresh: onRefresh }));
	let safeIframeUrl = $derived(
		mount.iframeSrc && isSafeIframeSrc(mount.iframeSrc) ? mount.iframeSrc : null,
	);

	$effect(() => {
		if (mount.iframeSrc) {
			loading = false;
			errorMessage = safeIframeUrl ? '' : 'Blocked unsafe iframe URL.';
			return;
		}
		if (!mount.tag || !containerEl) return;

		const tag = mount.tag;
		const modulePath = mount.module;
		const basePath = $schemaStore.extensions?.basePath ?? '/admin/extensions';

		if (!isValidCustomElementTag(tag)) {
			errorMessage = `Invalid custom element tag "${tag}".`;
			return;
		}

		let cancelled = false;
		const container = containerEl;
		loading = Boolean(modulePath);
		errorMessage = '';

		const mountElement = async () => {
			try {
				if (modulePath) {
					await loadAdminExtensionModule(basePath, modulePath);
				}
				if (cancelled) return;
				const el = document.createElement(tag) as FlareBaseElement;
				el.flarebase = host;
				el.context = context;
				el.props = mount.props ?? {};

				const handleRefresh = () => {
					void onRefresh?.();
				};
				el.addEventListener('flarebase:refresh', handleRefresh);

				container.replaceChildren(el);
				elementRef = el;
				loading = false;

				return () => {
					el.removeEventListener('flarebase:refresh', handleRefresh);
					if (elementRef === el) elementRef = null;
					el.remove();
				};
			} catch (err) {
				if (cancelled) return;
				loading = false;
				errorMessage = err instanceof Error ? err.message : 'Failed to load extension module.';
				return undefined;
			}
		};

		let cleanup: (() => void) | undefined;
		void mountElement().then((fn) => {
			if (cancelled) fn?.();
			else cleanup = fn;
		});

		return () => {
			cancelled = true;
			cleanup?.();
		};
	});

	$effect(() => {
		if (!elementRef) return;
		elementRef.flarebase = host;
		elementRef.context = context;
		elementRef.props = mount.props ?? {};
	});
</script>

<div class="ext-mount" style={`min-height: ${minHeight};`}>
	{#if mount.iframeSrc}
		{#if safeIframeUrl}
			<iframe
				src={safeIframeUrl}
				title="Admin extension"
				sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
				class="ext-iframe"
				style={`min-height: ${minHeight};`}
			></iframe>
		{:else}
			<div class="ext-error">{errorMessage}</div>
		{/if}
	{:else}
		{#if loading}
			<div class="ext-status">Loading extension...</div>
		{/if}
		{#if errorMessage}
			<div class="ext-error">{errorMessage}</div>
		{/if}
		<div class="ext-host" bind:this={containerEl}></div>
	{/if}
</div>

<style>
	.ext-mount {
		display: flex;
		flex-direction: column;
		width: 100%;
	}

	.ext-host {
		width: 100%;
		flex: 1;
	}

	.ext-iframe {
		width: 100%;
		flex: 1;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-bg);
	}

	.ext-status {
		padding: var(--space-3);
		font-size: 13px;
		color: var(--color-text-secondary);
	}

	.ext-error {
		padding: var(--space-3);
		font-size: 13px;
		color: var(--color-danger, #b91c1c);
		background: color-mix(in srgb, var(--color-danger, #dc2626) 10%, transparent);
		border: 1px solid color-mix(in srgb, var(--color-danger, #dc2626) 25%, transparent);
		border-radius: var(--radius-md);
	}
</style>
