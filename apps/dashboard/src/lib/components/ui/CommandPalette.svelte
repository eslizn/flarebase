<script lang="ts">
	import { goto } from '$app/navigation';
	import { isSafeNavigationUrl } from '#lib/admin-extensions';
	import { BUILTIN_SECTION_TITLE_KEYS, isAdminBuiltinSection } from '#lib/admin-sections';
	import { base } from '#lib/app-base';
	import { isTopDialogLayer, registerDialogLayer, trapFocusInContainer } from '#lib/dialog-stack';
	import { schemaStore } from '#lib/stores/schema';
	import { tr, tt } from '#lib/i18n';

	let { open = $bindable(false) }: { open?: boolean } = $props();

	let query = $state('');
	let selectedIndex = $state(0);
	let inputEl: HTMLInputElement | undefined = $state();
	let dialogEl: HTMLDivElement | undefined = $state();
	let previouslyFocused: HTMLElement | null = null;
	const layerId = Symbol('command-palette');

	interface PaletteItem {
		id: string;
		label: string;
		description: string;
		href: string;
		category: string;
	}

	let navItems = $derived<PaletteItem[]>([
		{ id: `nav:${base}/`, label: $tr('nav.overview'), description: $tr('palette.desc.home'), href: `${base}/`, category: $tr('palette.group.navigation') },
		{ id: `nav:${base}/auth`, label: $tr('nav.users'), description: $tr('palette.desc.users'), href: `${base}/auth`, category: $tr('nav.group.auth') },
		{ id: `nav:${base}/auth/settings`, label: $tr('nav.authSettings'), description: $tr('palette.desc.authSettings'), href: `${base}/auth/settings`, category: $tr('nav.group.auth') },
		{ id: `nav:${base}/database/tables`, label: $tr('nav.tables'), description: $tr('palette.desc.tables'), href: `${base}/database/tables`, category: $tr('nav.group.database') },
		{ id: `nav:${base}/database/erd`, label: $tr('nav.erd'), description: $tr('palette.desc.erd'), href: `${base}/database/erd`, category: $tr('nav.group.database') },
		{ id: `nav:${base}/storage`, label: $tr('nav.storage'), description: $tr('palette.desc.storage'), href: `${base}/storage`, category: $tr('nav.group.storage') },
		{ id: `nav:${base}/functions`, label: $tr('nav.functions'), description: $tr('palette.desc.functions'), href: `${base}/functions`, category: $tr('nav.group.functions') },
		{ id: `nav:${base}/push`, label: $tr('nav.push'), description: $tr('palette.desc.push'), href: `${base}/push`, category: $tr('nav.group.push') },
		{ id: `nav:${base}/analytics`, label: $tr('nav.analytics'), description: $tr('palette.desc.analytics'), href: `${base}/analytics`, category: $tr('nav.group.analytics') },
		{ id: `nav:${base}/analytics/events`, label: $tr('nav.analyticsEvents'), description: $tr('palette.desc.events'), href: `${base}/analytics/events`, category: $tr('nav.group.analytics') },
		{ id: `nav:${base}/logs`, label: $tr('nav.logs'), description: $tr('palette.desc.logs'), href: `${base}/logs`, category: $tr('nav.group.monitoring') },
		{ id: `nav:${base}/monitoring`, label: $tr('nav.live'), description: $tr('palette.desc.live'), href: `${base}/monitoring`, category: $tr('nav.group.monitoring') },
		{ id: `nav:${base}/settings`, label: $tr('nav.projectInfo'), description: $tr('palette.desc.projectInfo'), href: `${base}/settings`, category: $tr('nav.group.system') },
	]);

	let menuItems = $derived<PaletteItem[]>(
		($schemaStore.menu ?? [])
			.filter((item) => {
				if ((item.kind ?? 'table') !== 'link') return true;
				const link = item as Extract<typeof item, { kind: 'link' }>;
				return !link.openInNewTab && isSafeNavigationUrl(link.href) && !/^https?:\/\//i.test(link.href.trim());
			})
			.map((item, idx) => {
				const section = item.section
					? $tt(item.section)
					: isAdminBuiltinSection(item.builtinSection)
						? $tr(BUILTIN_SECTION_TITLE_KEYS[item.builtinSection])
						: '';
				if ((item.kind ?? 'table') === 'page') {
					const href = `${base}/pages/${encodeURIComponent(item.id)}`;
					return {
						id: `menu:page:${item.id || idx}:${href}`,
						label: $tt(item.label),
						description: section ? $tr('palette.desc.sectionPage', { section }) : $tr('palette.desc.customPage'),
						href,
						category: section || $tr('nav.pages'),
					};
				}
				if ((item.kind ?? 'table') === 'link') {
					const link = item as Extract<typeof item, { kind: 'link' }>;
					return {
						id: `menu:link:${link.id || idx}:${link.href}`,
						label: $tt(link.label),
						description: section ? $tr('palette.desc.sectionLink', { section }) : $tr('palette.desc.link', { href: link.href }),
						href: link.href,
						category: section || $tr('nav.links'),
					};
				}
				const tbl = item as Extract<typeof item, { kind: 'table' }>;
				const href = `${base}/collections/${encodeURIComponent(tbl.id || tbl.table)}`;
				return {
					id: `menu:table:${tbl.id || idx}:${href}`,
					label: $tt(tbl.label),
					description: section
						? $tr('palette.desc.sectionTable', { section, table: tbl.table })
						: $tr('palette.desc.table', { table: tbl.table }),
					href,
					category: section || $tr('palette.group.menu'),
				};
			})
	);

	let tableItems = $derived<PaletteItem[]>(
		Object.keys($schemaStore.schema || {}).map((name) => ({
			id: `table:${name}`,
			label: name,
			description: $tr('palette.desc.table', { table: name }),
			href: `${base}/database/tables/${encodeURIComponent(name)}`,
			category: $tr('palette.group.tables'),
		}))
	);

	let allItems = $derived([...navItems, ...menuItems, ...tableItems]);

	let filtered = $derived(() => {
		if (!query.trim()) return allItems;
		const q = query.toLowerCase();
		return allItems.filter(
			(item) =>
				item.label.toLowerCase().includes(q) ||
				item.description.toLowerCase().includes(q) ||
				item.category.toLowerCase().includes(q)
		);
	});

	let results = $derived(filtered());

	$effect(() => {
		if (!open || typeof document === 'undefined') return;
		const unregister = registerDialogLayer(layerId);
		previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		query = '';
		selectedIndex = 0;
		requestAnimationFrame(() => inputEl?.focus());
		return () => {
			unregister();
			previouslyFocused?.focus?.();
			previouslyFocused = null;
		};
	});

	// Reset selection when query changes
	$effect(() => {
		query; // track
		selectedIndex = 0;
	});

	function handleKeydown(e: KeyboardEvent) {
		if (!isTopDialogLayer(layerId)) return;
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			selectedIndex = Math.min(selectedIndex + 1, Math.max(0, results.length - 1));
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			selectedIndex = Math.max(selectedIndex - 1, 0);
		} else if (e.key === 'Enter') {
			e.preventDefault();
			if (results[selectedIndex]) {
				navigate(results[selectedIndex].href);
			}
		} else if (e.key === 'Escape') {
			e.preventDefault();
			open = false;
		} else {
			trapFocusInContainer(dialogEl, e);
		}
	}

	function navigate(href: string) {
		open = false;
		goto(href);
	}

	function close() {
		open = false;
	}

	function stopPropagation(e: MouseEvent) {
		e.stopPropagation();
	}
</script>

{#if open}
	<div class="palette-layer">
		<button
			type="button"
			class="palette-backdrop"
			aria-label={$tr('palette.close')}
			onclick={close}
		></button>
		<div
			bind:this={dialogEl}
			class="palette"
			role="dialog"
			aria-modal="true"
			aria-label={$tr('palette.aria')}
			tabindex="-1"
			onclick={stopPropagation}
			onkeydown={handleKeydown}
		>
			<div class="palette__search">
				<svg class="palette__search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
					<circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
				</svg>
				<input
					bind:this={inputEl}
					class="palette__input"
					type="text"
					bind:value={query}
					placeholder={$tr('palette.searchPlaceholder')}
				/>
				<kbd class="palette__kbd">ESC</kbd>
			</div>
			<div class="palette__results">
				{#if results.length === 0}
					<div class="palette__empty">{$tr('palette.empty')}</div>
				{:else}
					{#each results as item, i (item.id)}
						<button
							class="palette__item"
							class:palette__item--selected={i === selectedIndex}
							onclick={() => navigate(item.href)}
							onmouseenter={() => (selectedIndex = i)}
						>
							<span class="palette__item-label">{item.label}</span>
							<span class="palette__item-desc">{item.description}</span>
							<span class="palette__item-cat">{item.category}</span>
						</button>
					{/each}
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	.palette-layer {
		position: fixed;
		inset: 0;
		z-index: 9999;
		display: flex;
		align-items: flex-start;
		justify-content: center;
		padding-top: 20vh;
	}

	.palette-backdrop {
		position: absolute;
		inset: 0;
		border: none;
		padding: 0;
		background: rgba(0, 0, 0, 0.4);
		cursor: pointer;
	}

	.palette {
		max-width: min(560px, calc(100vw - 2rem));
		position: relative;
		z-index: 1;
		width: 560px;
		max-height: 420px;
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		box-shadow: 0 16px 48px rgba(0, 0, 0, 0.2);
		overflow: hidden;
		display: flex;
		flex-direction: column;
	}

	.palette__search {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-3) var(--space-4);
		border-bottom: 1px solid var(--color-border);
	}

	.palette__search-icon {
		color: var(--color-text-tertiary);
		flex-shrink: 0;
	}

	.palette__input {
		flex: 1;
		border: none;
		background: transparent;
		font-size: 15px;
		outline: none;
		color: var(--color-text);
	}

	.palette__input::placeholder {
		color: var(--color-text-tertiary);
	}

	.palette__kbd {
		padding: 2px 6px;
		font-size: 11px;
		font-family: var(--font-mono);
		color: var(--color-text-tertiary);
		background: var(--color-bg-tertiary);
		border: 1px solid var(--color-border);
		border-radius: 3px;
	}

	.palette__results {
		flex: 1;
		overflow-y: auto;
		padding: var(--space-1) 0;
	}

	.palette__empty {
		padding: var(--space-5);
		text-align: center;
		font-size: 0.875rem;
		color: var(--color-text-tertiary);
	}

	.palette__item {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		width: 100%;
		padding: var(--space-2) var(--space-4);
		border: none;
		background: transparent;
		cursor: pointer;
		text-align: left;
		transition: background 0.05s;
	}

	.palette__item--selected {
		background: var(--color-bg-tertiary);
	}

	.palette__item-label {
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-text);
	}

	.palette__item-desc {
		flex: 1;
		font-size: 0.75rem;
		color: var(--color-text-tertiary);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.palette__item-cat {
		font-size: 0.6875rem;
		padding: 1px 6px;
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: 9999px;
		color: var(--color-text-secondary);
		white-space: nowrap;
	}
</style>
