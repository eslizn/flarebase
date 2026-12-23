<script lang="ts">
	import { base } from '$lib/app-base';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import { databaseDocs } from '$lib/docs-links';
	import { tr } from '$lib/i18n';
</script>

<div class="tables-welcome">
	<EmptyState
		title={$tr('db.selectTable')}
		description={$tr('db.selectTableDesc')}
	/>

	<div class="tables-hint">
		<a href="{base}/database/erd" class="hint-link">
			<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
				<rect x="1" y="2" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.5"/>
				<rect x="10" y="10" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.5"/>
				<path d="M6 4H8.5V12H10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
			{$tr('db.viewErdTitle')}
		</a>
		<a href={databaseDocs} class="hint-link" target="_blank" rel="noreferrer">
			<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
				<path d="M3 2H10L13 5V14H3V2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
				<path d="M10 2V5H13" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
				<path d="M6 8H10M6 10.5H9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
			</svg>
			{$tr('db.openDocs')}
		</a>
	</div>
</div>

<style>
	.tables-welcome {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		min-height: 400px;
		gap: var(--space-4);
	}

	.tables-hint {
		display: flex;
		gap: var(--space-3);
	}

	.hint-link {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-2) var(--space-3);
		font-size: 13px;
		color: var(--color-primary);
		text-decoration: none;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		transition: background-color 0.1s;
	}

	.hint-link:hover {
		background: var(--color-bg-secondary);
	}
</style>
