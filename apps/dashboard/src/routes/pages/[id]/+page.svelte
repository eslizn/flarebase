<script lang="ts">
	import { page } from '$app/state';
	import { base } from '$lib/app-base';
	import AdminExtensionMount from '$lib/components/extensions/AdminExtensionMount.svelte';
	import ActionRunModal from '$lib/components/database/ActionRunModal.svelte';
	import { executeOrOpenAdminAction } from '$lib/components/database/action-runner';
	import Button from '$lib/components/ui/Button.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import {
		schemaStore,
		type AdminActionConfig,
		type AdminPageMenuItem,
	} from '$lib/stores/schema';
	import { tr, tt } from '$lib/i18n';

	let pageId = $derived(page.params.id ?? '');
	let menuItem = $derived(
		($schemaStore.menu ?? []).find(
			(item): item is AdminPageMenuItem => (item.kind ?? 'table') === 'page' && item.id === pageId,
		),
	);

	let attemptedPageId = '';
	let checkingPage = $state(false);
	let refreshTick = $state(0);

	let actionModalOpen = $state(false);
	let activeAction = $state<AdminActionConfig | null>(null);

	let lastActionPageId = '';
	$effect(() => {
		const current = pageId;
		if (lastActionPageId && current !== lastActionPageId) {
			actionModalOpen = false;
			activeAction = null;
		}
		lastActionPageId = current;
	});

	$effect(() => {
		const current = pageId;
		if (!current || menuItem || $schemaStore.error || attemptedPageId === current) return;
		attemptedPageId = current;
		checkingPage = true;
		void schemaStore.loadSchema({ silent: true }).finally(() => {
			if (pageId === current) {
				checkingPage = false;
			}
		});
	});

	function handlePageAction(action: AdminActionConfig) {
		if (!menuItem) return;
		void executeOrOpenAdminAction({
			menuId: menuItem.id,
			action,
			rows: [],
			openModal: (nextAction) => {
				activeAction = nextAction;
				actionModalOpen = true;
			},
			onComplete: () => {
				refreshTick += 1;
			},
		});
	}

	let mountContext = $derived({
		menuId: menuItem?.id ?? pageId,
		kind: 'page',
		refreshTick,
	});
</script>

<div class="custom-page">
	{#if !menuItem && ($schemaStore.loading || checkingPage)}
		<div class="custom-page__loading">{$tr('db.loadingPage')}</div>
	{:else if !menuItem}
		<EmptyState
			title={$tr('db.pageNotFound')}
			description={$tr('db.pageMissingDesc', { id: pageId })}
		>
			<a href="{base}/" class="custom-page__fallback-link">{$tr('error.goOverview')}</a>
		</EmptyState>
	{:else}
		<div class="custom-page__header">
			<h2 class="custom-page__title">{$tt(menuItem.label)}</h2>
			{#if menuItem.actions && menuItem.actions.length > 0}
				<div class="custom-page__actions">
					{#each menuItem.actions as action (action.id)}
						<Button
							variant={action.variant === 'primary' ? 'primary' : action.variant === 'danger' ? 'danger' : 'secondary'}
							size="sm"
							onclick={() => handlePageAction(action)}
						>
							{$tt(action.label)}
						</Button>
					{/each}
				</div>
			{/if}
		</div>

		<AdminExtensionMount
			mount={{
				module: menuItem.module,
				tag: menuItem.tag,
				iframeSrc: menuItem.iframeSrc,
				props: menuItem.props,
			}}
			context={mountContext}
			minHeight="calc(100vh - 160px)"
			onRefresh={() => {
				refreshTick += 1;
			}}
		/>

		<ActionRunModal
			bind:open={actionModalOpen}
			menuId={menuItem.id}
			action={activeAction}
			targetRows={[]}
			onComplete={() => {
				refreshTick += 1;
			}}
		/>
	{/if}
</div>

<style>
	.custom-page {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
		padding: var(--space-5);
		height: 100%;
		overflow-y: auto;
	}

	.custom-page__header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		flex-wrap: wrap;
	}

	.custom-page__title {
		margin: 0;
		font-size: 20px;
		font-weight: 600;
		color: var(--color-text);
	}

	.custom-page__actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
	}

	.custom-page__loading {
		padding: var(--space-8);
		text-align: center;
		font-size: 13px;
		color: var(--color-text-secondary);
	}

	.custom-page__fallback-link {
		display: inline-flex;
		align-items: center;
		padding: var(--space-2) var(--space-4);
		font-size: 13px;
		font-weight: 500;
		color: var(--color-primary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		text-decoration: none;
	}
</style>
