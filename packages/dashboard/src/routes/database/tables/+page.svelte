<script lang="ts">
	import { base } from '$app/paths';
	import { devInfoStore } from '$lib/stores/devInfo';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import { databaseDocs } from '$lib/docs-links';
</script>

<div class="tables-welcome">
	<EmptyState
		title="Select a table"
		description="Choose a table from the sidebar to browse its records, inspect its schema, or test its access rules."
	/>

	<div class="tables-hint">
		{#if $devInfoStore.devMode}
			<a href="{base}/database/tables/new" class="hint-link hint-link--primary">
				<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
					<path d="M8 3V13M3 8H13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
				</svg>
				Create Table
			</a>
		{:else}
			<span class="hint-note">
				Table creation and schema edits require dev mode. Start <code>pnpm dev</code>.
			</span>
		{/if}

		<a href="{base}/database/erd" class="hint-link">
			<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
				<rect x="1" y="2" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.5"/>
				<rect x="10" y="10" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.5"/>
				<path d="M6 4H8.5V12H10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
			View ERD Diagram
		</a>
		<a href={databaseDocs} class="hint-link" target="_blank" rel="noreferrer">
			<svg width="16" height="16" viewBox="0 0 16 16" fill="none">
				<path d="M3 2H10L13 5V14H3V2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
				<path d="M10 2V5H13" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
				<path d="M6 8H10M6 10.5H9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
			</svg>
			Open Docs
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

	.hint-link--primary {
		background: color-mix(in srgb, var(--color-primary) 10%, transparent);
		border-color: color-mix(in srgb, var(--color-primary) 25%, transparent);
		color: var(--color-primary);
	}

	.hint-note {
		display: inline-flex;
		align-items: center;
		padding: var(--space-2) var(--space-3);
		font-size: 13px;
		color: var(--color-text-tertiary);
		border: 1px dashed var(--color-border);
		border-radius: var(--radius-md);
	}

	.hint-note code {
		margin-left: 4px;
		font-family: var(--font-mono);
	}
</style>
