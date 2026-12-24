<script lang="ts">
	import { untrack } from 'svelte';
	import {
		createAdminExtensionHost,
		getIframeSandbox,
		isSafeIframeSrc,
		isValidCustomElementTag,
		loadAdminExtensionModule,
		type AdminExtensionHost,
	} from '$lib/admin-extensions';
	import { localeStore, tr } from '$lib/i18n';
	import { schemaStore, type AdminUiMountConfig } from '$lib/stores/schema';

	interface FlareBaseElement extends HTMLElement {
		flarebase?: AdminExtensionHost;
		context?: Record<string, unknown>;
		props?: Record<string, unknown>;
	}

	type MountError =
		| { key: 'ext.blockedIframe' | 'ext.loadFailed' }
		| { key: 'ext.invalidTag'; tag: string }
		| { raw: string }
		| null;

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
	let mountError = $state<MountError>(null);
	let lastDispatchedLocale = '';

	let host = $derived(createAdminExtensionHost({ refresh: onRefresh }));
	let mergedContext = $derived({ ...context, locale: $localeStore });
	let safeIframeUrl = $derived(
		mount.iframeSrc && isSafeIframeSrc(mount.iframeSrc) ? mount.iframeSrc : null,
	);
	let iframeSandbox = $derived(
		safeIframeUrl ? getIframeSandbox(safeIframeUrl) : 'allow-scripts allow-forms allow-popups',
	);
	let errorMessage = $derived.by(() => {
		if (!mountError) return '';
		if ('raw' in mountError) return mountError.raw;
		if (mountError.key === 'ext.invalidTag') {
			return $tr('ext.invalidTag', { tag: mountError.tag });
		}
		return $tr(mountError.key);
	});

	$effect(() => {
		if (mount.iframeSrc) {
			loading = false;
			mountError = safeIframeUrl ? null : { key: 'ext.blockedIframe' };
			return;
		}
		if (!mount.tag || !containerEl) return;

		const tag = mount.tag;
		const modulePath = mount.module;
		const basePath = $schemaStore.extensions?.basePath ?? '/admin/extensions';

		if (!isValidCustomElementTag(tag)) {
			mountError = { key: 'ext.invalidTag', tag };
			return;
		}

		let cancelled = false;
		const container = containerEl;
		loading = Boolean(modulePath);
		mountError = null;

		const mountElement = async () => {
			try {
				if (modulePath) {
					await loadAdminExtensionModule(basePath, modulePath);
				}
				if (cancelled) return;
				const el = document.createElement(tag) as FlareBaseElement;
				untrack(() => {
					el.flarebase = host;
					el.context = mergedContext;
					el.props = mount.props ?? {};
					lastDispatchedLocale = $localeStore;
				});

				const handleRefresh = () => {
					void onRefresh?.();
				};
				el.addEventListener('flarebase:refresh', handleRefresh);

				container.replaceChildren(el);
				elementRef = el;
				loading = false;

				return () => {
					el.removeEventListener('flarebase:refresh', handleRefresh);
					if (elementRef === el) {
						elementRef = null;
						lastDispatchedLocale = '';
					}
					el.remove();
				};
			} catch (err) {
				if (cancelled) return;
				loading = false;
				mountError = err instanceof Error ? { raw: err.message } : { key: 'ext.loadFailed' };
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
		elementRef.context = mergedContext;
		elementRef.props = mount.props ?? {};
		if (lastDispatchedLocale && lastDispatchedLocale !== $localeStore) {
			lastDispatchedLocale = $localeStore;
			elementRef.dispatchEvent(
				new CustomEvent('flarebase:locale-change', {
					detail: { locale: $localeStore },
					bubbles: true,
				}),
			);
		}
	});
</script>

<div class="ext-mount" style={`min-height: ${minHeight};`}>
	{#if mount.iframeSrc}
		{#if safeIframeUrl}
			<iframe
				src={safeIframeUrl}
				title={$tr('ext.iframeTitle')}
				sandbox={iframeSandbox}
				class="ext-iframe"
				style={`min-height: ${minHeight};`}
			></iframe>
		{:else}
			<div class="ext-error">{errorMessage}</div>
		{/if}
	{:else}
		{#if loading}
			<div class="ext-status">{$tr('ext.loading')}</div>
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
