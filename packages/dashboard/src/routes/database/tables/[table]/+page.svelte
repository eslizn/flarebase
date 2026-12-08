<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/stores';
	import { base } from '$app/paths';
	import RecordsTab from '$lib/components/database/RecordsTab.svelte';
	import SchemaTab from '$lib/components/database/SchemaTab.svelte';
	import RulesTab from '$lib/components/database/RulesTab.svelte';
	import SdkSnippets from '$lib/components/database/SdkSnippets.svelte';
	import { schemaStore, type TableDef } from '$lib/stores/schema';
	import { databaseDocs } from '$lib/docs-links';

	type TableTab = 'records' | 'schema' | 'rules' | 'sdk';
	let tableName = $derived($page.params.table ?? '');
	let tableDef = $derived(($schemaStore.schema[tableName] as TableDef | undefined) ?? undefined);
	let activeTab = $state<TableTab>('records');

	function resolveTab(searchParams: URLSearchParams): TableTab {
		const requested = searchParams.get('tab');
		if (!tableDef) return 'schema';
		if (
			requested === 'records' ||
			requested === 'schema' ||
			requested === 'rules' ||
			requested === 'sdk'
		) {
			return requested;
		}
		return 'records';
	}

	$effect(() => {
		activeTab = resolveTab($page.url.searchParams);
	});
	async function updateSearchParams(mutator: (params: URLSearchParams) => void) {
		const url = new URL($page.url);
		mutator(url.searchParams);
		await goto(`${url.pathname}${url.search}`, {
			replaceState: true,
			keepFocus: true,
			noScroll: true,
		});
	}

	function setTab(tab: TableTab) {
		activeTab = tab;
		void updateSearchParams((params) => {
			if (tab === 'records') {
				params.delete('tab');
			} else {
				params.set('tab', tab);
			}
		});
	}

	const tabs = [
		{ id: 'records', label: 'Records' },
		{ id: 'schema', label: 'Schema' },
		{ id: 'rules', label: 'Rules' },
		{ id: 'sdk', label: 'SDK' },
	] as const;
</script>

<div class="table-detail">
	<div class="table-header">
		<div class="table-header__meta">
			<h2 class="table-title">{tableName}</h2>

		</div>
		<div class="table-header__actions">
			<a href="{base}/database/erd" class="erd-link" title="View ERD Diagram">
				<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
					<rect x="1" y="2" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.5"/>
					<rect x="10" y="10" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.5"/>
					<path d="M6 4H8.5V12H10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
				</svg>
				ERD
			</a>
			<a href={databaseDocs} class="erd-link" target="_blank" rel="noreferrer" title="Open database docs">
				<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
					<path d="M3 2H10L13 5V14H3V2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
					<path d="M10 2V5H13" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
					<path d="M6 8H10M6 10.5H9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
				</svg>
				Docs
			</a>
		</div>
	</div>

	<div class="tab-bar">
		{#each tabs as tab}
			<button
				class="tab-btn"
				class:tab-btn--active={activeTab === tab.id}
				onclick={() => setTab(tab.id)}
			>
				{tab.label}
			</button>
		{/each}
	</div>

	{#key tableName}
		<div class="tab-content">
			{#if activeTab === 'records'}
				<RecordsTab {tableName} initialSearch={$page.url.searchParams.get('search') ?? ''} />
			{:else if activeTab === 'schema'}
				<SchemaTab {tableName} />
			{:else if activeTab === 'rules'}
				<RulesTab {tableName} />
			{:else if activeTab === 'sdk'}
				<SdkSnippets {tableName} />
			{/if}
		</div>
	{/key}
</div>

<style>
	.table-detail {
		display: flex;
		flex-direction: column;
		gap: 0;
	}

	.table-header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-4);
		margin-bottom: var(--space-4);
	}

	.table-header__meta {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.table-header__actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
		justify-content: flex-end;
	}

	.table-title {
		margin: 0;
		font-size: 20px;
		font-weight: 600;
		font-family: var(--font-mono);
		color: var(--color-text);
	}

	.erd-link {
		display: inline-flex;
		align-items: center;
		gap: var(--space-1);
		padding: var(--space-1) var(--space-3);
		font-size: 12px;
		color: var(--color-text-secondary);
		text-decoration: none;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		transition: background-color 0.1s, color 0.1s;
	}

	.erd-link:hover {
		background: var(--color-bg-secondary);
		color: var(--color-text);
	}

	.tab-bar {
		display: flex;
		gap: 0;
		border-bottom: 1px solid var(--color-border);
		margin-bottom: var(--space-4);
		overflow-x: auto;
		overflow-y: hidden;
	}

	.tab-btn {
		padding: var(--space-2) var(--space-4);
		font-size: 13px;
		font-weight: 500;
		color: var(--color-text-secondary);
		background: none;
		border: none;
		border-bottom: 2px solid transparent;
		cursor: pointer;
		transition: color 0.1s, border-color 0.1s;
		margin-bottom: -1px;
		white-space: nowrap;
	}

	.tab-btn:hover {
		color: var(--color-text);
	}

	.tab-btn.tab-btn--active {
		color: var(--color-primary);
		border-bottom-color: var(--color-primary);
	}

	.tab-content {
		flex: 1;
	}

	@media (max-width: 900px) {
		.table-header {
			flex-direction: column;
			align-items: stretch;
		}
	}
</style>
