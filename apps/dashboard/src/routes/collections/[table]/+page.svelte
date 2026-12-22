<script lang="ts">
	import { page } from '$app/state';
	import { base } from '$lib/app-base';
	import TableDetailView from '$lib/components/database/TableDetailView.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import {
		schemaStore,
		type AdminTableMenuItem,
		type TableDef,
	} from '$lib/stores/schema';

	let routeParam = $derived(page.params.table ?? '');
	let menuItem = $derived(
		($schemaStore.menu ?? []).find(
			(item): item is AdminTableMenuItem => {
				if (item.kind && item.kind !== 'table') return false;
				const tableItem = item as AdminTableMenuItem;
				return tableItem.id === routeParam || tableItem.table === routeParam;
			},
		),
	);
	let tableName = $derived(menuItem?.table ?? routeParam);
	let tableDef = $derived(($schemaStore.schema[tableName] as TableDef | undefined) ?? undefined);
	let attemptedParam = '';
	let checkingTable = $state(false);

	$effect(() => {
		const current = routeParam;
		if (!current || tableDef || $schemaStore.error || attemptedParam === current) return;
		attemptedParam = current;
		checkingTable = true;
		void schemaStore.loadSchema({ silent: true }).finally(() => {
			if (routeParam === current) {
				checkingTable = false;
			}
		});
	});
</script>

<div class="collection-page">
	{#if !tableDef && ($schemaStore.loading || checkingTable)}
		<div class="collection-loading">Loading collection...</div>
	{:else if !menuItem || !tableDef}
		<EmptyState
			title={tableDef ? 'Collection not registered in menu' : 'Collection not found'}
			description={tableDef
				? `Table "${tableName}" is not registered in config.admin.menu.`
				: `Table "${tableName}" could not be found in the current schema.`}
		>
			<a
				href={tableDef
					? `${base}/database/tables/${encodeURIComponent(tableName)}`
					: `${base}/database/tables`}
				class="collection-fallback-link"
			>
				{tableDef ? 'Open in Tables' : 'Go to Tables'}
			</a>
		</EmptyState>
	{:else}
		<TableDetailView
			{tableName}
			title={menuItem.label}
			allowedTabs={menuItem.tabs}
			{menuItem}
			mode="collection"
		/>
	{/if}
</div>

<style>
	.collection-page {
		padding: var(--space-5);
		height: 100%;
		overflow-y: auto;
	}

	.collection-loading {
		padding: var(--space-8);
		text-align: center;
		font-size: 13px;
		color: var(--color-text-secondary);
	}

	.collection-fallback-link {
		display: inline-flex;
		align-items: center;
		padding: var(--space-2) var(--space-4);
		font-size: 13px;
		font-weight: 500;
		color: var(--color-primary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		text-decoration: none;
		transition: background-color 0.1s;
	}

	.collection-fallback-link:hover {
		background: var(--color-bg-secondary);
	}
</style>
