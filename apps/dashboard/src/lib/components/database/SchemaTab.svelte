<script lang="ts">
	import { schemaStore, type TableDef } from '$lib/stores/schema';
	import Tabs from '$lib/components/ui/Tabs.svelte';
	import Badge from '$lib/components/ui/Badge.svelte';
	import ColumnList from '$lib/components/schema/ColumnList.svelte';
	import type { IndexConfig } from '$lib/constants';
	import { tr } from '$lib/i18n';

	let { tableName }: { tableName: string } = $props();

	let tableDef = $state<TableDef | null>(null);
	let activeTab = $state('columns');

	let tabs = $derived([
		{ id: 'columns', label: $tr('common.columns') },
		{ id: 'indexes', label: $tr('schema.indexes') },
		{ id: 'fts', label: 'FTS' },
	]);

	// Sync tableDef from schema store (auto-subscribed via $schemaStore)
	$effect(() => {
		const state = $schemaStore;
		if (tableName && state.schema[tableName]) {
			tableDef = state.schema[tableName];
		} else {
			tableDef = null;
		}
	});

	let fields = $derived(tableDef?.fields ?? {});
	let indexes = $derived<IndexConfig[]>(tableDef?.indexes ?? []);
	let ftsFields = $derived(tableDef?.fts ?? []);
	let isDoTable = $derived(tableDef?.storage === 'do');
</script>

<div class="schema-tab">
	{#if $schemaStore.loading}
		<div class="schema-empty">{$tr('schema.loading')}</div>
	{:else if !tableDef}
		<div class="schema-empty">{$tr('schema.tableNotFound', { table: tableName })}</div>
	{:else}
		<div class="readonly-banner">
			{#if tableDef.managedByPlugin}
				{#if tableDef.pluginName}
					{$tr('schema.managedByPluginPrefix')} <code>{tableDef.pluginName}</code>{$tr('schema.managedByPluginSuffix')}
				{:else}
					{$tr('schema.managedByAPlugin')}
				{/if}
			{:else}
				{$tr('schema.codeFirstPrefix')} <code>flarebase.config.ts</code> {$tr('schema.codeFirstSuffix')}
			{/if}
		</div>

		{#if isDoTable}
			<p class="storage-note">{$tr('schema.storageDoNote')}</p>
		{/if}

		<Tabs {tabs} bind:activeTab>
			{#if activeTab === 'columns'}
				<ColumnList {fields} readonly />
			{:else if activeTab === 'indexes'}
				<div class="schema-list">
					{#if indexes.length === 0}
						<div class="schema-list__empty">{$tr('schema.noIndexesConfigured')}</div>
					{:else}
						{#each indexes as index, idx (idx)}
							<div class="schema-list__row">
								<div class="schema-list__fields">
									{#each index.fields as field, fIdx (field)}
										{#if fIdx > 0}
											<span class="schema-list__sep">,</span>
										{/if}
										<code>{field}</code>
									{/each}
								</div>
								{#if index.unique}
									<Badge variant="primary" text={$tr('schema.unique')} />
								{/if}
							</div>
						{/each}
					{/if}
				</div>
			{:else if activeTab === 'fts'}
				<div class="schema-list">
					{#if ftsFields.length === 0}
						<div class="schema-list__empty">{$tr('schema.ftsNotEnabled')}</div>
					{:else}
						{#each ftsFields as field (field)}
							<div class="schema-list__row">
								<code>{field}</code>
								<Badge variant="default" text="fts5" />
							</div>
						{/each}
					{/if}
				</div>
			{/if}
		</Tabs>
	{/if}
</div>

<style>
	.schema-tab {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}

	.schema-empty {
		padding: var(--space-7);
		text-align: center;
		color: var(--color-danger);
	}

	.readonly-banner {
		padding: var(--space-3) var(--space-4);
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		color: var(--color-text-secondary);
		font-size: 13px;
		border-radius: var(--radius-md);
	}

	.readonly-banner code {
		font-family: var(--font-mono);
		font-size: 12px;
	}

	.storage-note {
		margin: 0;
		font-size: 13px;
		color: var(--color-text-secondary);
	}

	.schema-list {
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow: hidden;
	}

	.schema-list__empty {
		padding: var(--space-5);
		text-align: center;
		font-size: 13px;
		color: var(--color-text-secondary);
	}

	.schema-list__row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		padding: var(--space-3) var(--space-4);
		border-bottom: 1px solid var(--color-border);
		font-size: 13px;
	}

	.schema-list__row:last-child {
		border-bottom: none;
	}

	.schema-list__fields {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px;
	}

	.schema-list__sep {
		color: var(--color-text-tertiary);
	}
</style>
