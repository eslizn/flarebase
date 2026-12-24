<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { base } from '#lib/app-base';
	import RecordsTab from '#lib/components/database/RecordsTab.svelte';
	import SchemaTab from '#lib/components/database/SchemaTab.svelte';
	import RulesTab from '#lib/components/database/RulesTab.svelte';
	import SdkSnippets from '#lib/components/database/SdkSnippets.svelte';
	import ActionRunModal from '#lib/components/database/ActionRunModal.svelte';
	import { executeOrOpenAdminAction } from '#lib/components/database/action-runner';
	import AdminExtensionMount from '#lib/components/extensions/AdminExtensionMount.svelte';
	import {
		schemaStore,
		type AdminActionConfig,
		type AdminCustomTabConfig,
		type AdminTableMenuItem,
		type AdminTableTab,
		type TableDef,
	} from '#lib/stores/schema';
	import { databaseDocs } from '#lib/docs-links';
	import { tr, tt } from '#lib/i18n';

	interface Props {
		tableName: string;
		title?: string;
		allowedTabs?: readonly AdminTableTab[];
		mode?: 'tables' | 'collection';
		menuItem?: AdminTableMenuItem;
	}

	let {
		tableName,
		title,
		allowedTabs,
		mode = 'tables',
		menuItem,
	}: Props = $props();

	let allTabs = $derived([
		{ id: 'records' as const, label: $tr('db.tab.records') },
		{ id: 'schema' as const, label: $tr('db.tab.schema') },
		{ id: 'rules' as const, label: $tr('db.tab.rules') },
		{ id: 'sdk' as const, label: $tr('db.tab.sdk') },
	]);

	let tableDef = $derived(($schemaStore.schema[tableName] as TableDef | undefined) ?? undefined);
	let visibleBuiltInTabs = $derived(
		mode === 'collection'
			? allTabs.filter((tab) => (allowedTabs ?? menuItem?.tabs ?? ['records']).includes(tab.id))
			: allTabs,
	);
	let customTabs = $derived<AdminCustomTabConfig[]>(
		mode === 'collection' ? (menuItem?.customTabs ?? []) : [],
	);
	let allVisibleTabs = $derived([
		...visibleBuiltInTabs.map((tab) => ({ id: tab.id, label: tab.label, custom: null as AdminCustomTabConfig | null })),
		...customTabs.map((tab) => ({ id: tab.id, label: $tt(tab.label), custom: tab })),
	]);
	let pageActions = $derived<AdminActionConfig[]>(
		mode === 'collection'
			? (menuItem?.actions ?? []).filter((action) => action.scope === 'page')
			: [],
	);
	let menuId = $derived(menuItem ? (menuItem.id || menuItem.table) : tableName);
	let effectiveTitle = $derived(mode === 'collection' ? (title ?? (menuItem ? $tt(menuItem.label) : tableName)) : tableName);
	let showTableSubtitle = $derived(mode === 'collection' && effectiveTitle !== tableName);
	let defaultTab = $derived(allVisibleTabs[0]?.id ?? 'records');
	let activeTab = $state('records');
	let activeCustomTab = $derived(customTabs.find((tab) => tab.id === activeTab) ?? null);

	let refreshSignal = $state(0);
	let actionModalOpen = $state(false);
	let activeAction = $state<AdminActionConfig | null>(null);

	function triggerRefresh() {
		refreshSignal += 1;
	}

	function handlePageAction(action: AdminActionConfig) {
		void executeOrOpenAdminAction({
			menuId,
			action,
			rows: [],
			openModal: (nextAction) => {
				activeAction = nextAction;
				actionModalOpen = true;
			},
			onComplete: () => {
				triggerRefresh();
			},
		});
	}

	function resolveTab(searchParams: { get(name: string): string | null }): string {
		const requested = searchParams.get('tab');
		if (mode === 'tables') {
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

		if (requested && allVisibleTabs.some((tab) => tab.id === requested)) {
			return requested;
		}
		return defaultTab;
	}

	let lastModalContext = '';
	$effect(() => {
		const nextContext = `${tableName}\0${menuId}`;
		if (lastModalContext && nextContext !== lastModalContext) {
			actionModalOpen = false;
			activeAction = null;
		}
		lastModalContext = nextContext;
	});

	$effect(() => {
		activeTab = resolveTab(page.url.searchParams);
	});

	async function updateSearchParams(mutator: (params: URLSearchParams) => void) {
		const url = new URL(page.url.href);
		mutator(url.searchParams);
		await goto(`${url.pathname}${url.search}`, {
			replaceState: true,
		});
	}

	function setTab(tab: string) {
		activeTab = tab;
		void updateSearchParams((params) => {
			if (tab === defaultTab) {
				params.delete('tab');
			} else {
				params.set('tab', tab);
			}
		});
	}
</script>

<div class="table-detail">
	<div class="table-header">
		<div class="table-header__meta">
			<div class="table-title-row">
				<h2 class="table-title" class:table-title--label={mode === 'collection'}>{effectiveTitle}</h2>
				{#if showTableSubtitle}
					<span class="table-subtitle">{tableName}</span>
				{/if}
			</div>
		</div>
		<div class="table-header__actions">
			{#if mode === 'collection'}
				{#each pageActions as action (action.id)}
					<button
						type="button"
						class="action-btn"
						class:action-btn--primary={action.variant === 'primary'}
						class:action-btn--danger={action.variant === 'danger'}
						onclick={() => handlePageAction(action)}
					>
						{$tt(action.label)}
					</button>
				{/each}
				<a
					href="{base}/database/tables/{encodeURIComponent(tableName)}"
					class="erd-link"
					title={$tr('db.openInTables')}
				>
					<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
						<rect x="2" y="2" width="12" height="12" rx="1.5" stroke="currentColor" stroke-width="1.5"/>
						<path d="M2 6H14M2 10H14M6 6V14" stroke="currentColor" stroke-width="1.5"/>
					</svg>
					{$tr('db.openInTables')}
				</a>
			{:else}
				<a href="{base}/database/erd" class="erd-link" title={$tr('db.viewErdTitle')}>
					<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
						<rect x="1" y="2" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.5"/>
						<rect x="10" y="10" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.5"/>
						<path d="M6 4H8.5V12H10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
					</svg>
					{$tr('db.erd')}
				</a>
				<a href={databaseDocs} class="erd-link" target="_blank" rel="noreferrer" title={$tr('db.openDocsTitle')}>
					<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
						<path d="M3 2H10L13 5V14H3V2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
						<path d="M10 2V5H13" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
						<path d="M6 8H10M6 10.5H9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
					</svg>
					{$tr('db.docs')}
				</a>
			{/if}
		</div>
	</div>

	{#if mode === 'collection' && menuItem?.slots?.header}
		<div class="header-slot">
			<AdminExtensionMount
				mount={menuItem.slots.header}
				context={{ table: tableName, menuId, tab: activeTab }}
				onRefresh={triggerRefresh}
				minHeight="80px"
			/>
		</div>
	{/if}

	{#if allVisibleTabs.length > 1}
		<div class="tab-bar">
			{#each allVisibleTabs as tab (tab.id)}
				<button
					class="tab-btn"
					class:tab-btn--active={activeTab === tab.id}
					onclick={() => setTab(tab.id)}
				>
					{tab.label}
				</button>
			{/each}
		</div>
	{/if}

	{#key `${tableName}:${mode === 'collection' ? menuId : 'tables'}`}
		<div class="tab-content">
			{#if activeTab === 'records'}
				<RecordsTab
					{tableName}
					initialSearch={page.url.searchParams.get('search') ?? ''}
					preferMenu={mode === 'collection' ? ($schemaStore.menu ?? []) : undefined}
					menuItem={mode === 'collection' ? menuItem : undefined}
					{refreshSignal}
				/>
			{:else if activeTab === 'schema'}
				<SchemaTab {tableName} />
			{:else if activeTab === 'rules'}
				<RulesTab {tableName} />
			{:else if activeTab === 'sdk'}
				<SdkSnippets {tableName} />
			{:else if activeCustomTab}
				<AdminExtensionMount
					mount={activeCustomTab}
					context={{ table: tableName, menuId, tab: activeCustomTab.id }}
					onRefresh={triggerRefresh}
					minHeight="320px"
				/>
			{/if}
		</div>
	{/key}
</div>

{#if mode === 'collection'}
	<ActionRunModal
		bind:open={actionModalOpen}
		{menuId}
		action={activeAction}
		targetRows={[]}
		onComplete={triggerRefresh}
	/>
{/if}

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

	.table-title-row {
		display: flex;
		align-items: baseline;
		gap: var(--space-2);
		flex-wrap: wrap;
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

	.table-title--label {
		font-family: var(--font-sans, inherit);
	}

	.table-subtitle {
		font-size: 12px;
		font-family: var(--font-mono);
		color: var(--color-text-secondary);
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		padding: 1px 6px;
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

	.action-btn {
		display: inline-flex;
		align-items: center;
		gap: var(--space-1);
		padding: var(--space-1) var(--space-3);
		font-size: 12px;
		font-weight: 500;
		font-family: inherit;
		color: var(--color-text);
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		cursor: pointer;
		transition: background-color 0.1s, border-color 0.1s;
	}

	.action-btn:hover {
		background: var(--color-bg-secondary);
	}

	.action-btn--primary {
		background: var(--color-primary);
		border-color: var(--color-primary);
		color: #fff;
	}

	.action-btn--primary:hover {
		background: var(--color-primary);
		filter: brightness(1.08);
	}

	.action-btn--danger {
		background: var(--color-danger);
		border-color: var(--color-danger);
		color: #fff;
	}

	.action-btn--danger:hover {
		background: var(--color-danger);
		filter: brightness(1.08);
	}

	.header-slot {
		margin-bottom: var(--space-4);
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
