<script lang="ts">
	import { onMount } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import { base } from '#lib/app-base';
	import { api } from '#lib/api';
	import { describeActionError } from '#lib/error-messages';
	import { toastError } from '#lib/stores/toast.svelte';
	import PageShell from '#lib/components/layout/PageShell.svelte';
	import { storageDocs } from '#lib/docs-links';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { t, tr } from '#lib/i18n';

	interface BucketStats {
		totalObjects: number;
		totalSize: number;
	}

	type StatsState =
		| { status: 'loading' }
		| { status: 'ready'; stats: BucketStats }
		| { status: 'error'; message: string };

	let loading = $state(true);
	let buckets = $state<string[]>([]);
	const statsByBucket = new SvelteMap<string, StatsState>();
	const statsLabels = $derived({
		loading: $tr('storage.calculating'),
		error: $tr('storage.retryStats'),
		ready: $tr('storage.refreshStats'),
	});

	function formatSize(bytes: number): string {
		if (bytes === 0) return '0 B';
		const units = ['B', 'KB', 'MB', 'GB', 'TB'];
		const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
		const val = bytes / Math.pow(1024, i);
		return `${val < 10 ? val.toFixed(1) : Math.round(val)} ${units[i]}`;
	}

	async function loadStats(bucket: string) {
		if (statsByBucket.get(bucket)?.status === 'loading') return;
		statsByBucket.set(bucket, { status: 'loading' });
		try {
			const stats = await api.fetch<BucketStats>(`data/storage/buckets/${encodeURIComponent(bucket)}/stats`);
			statsByBucket.set(bucket, { status: 'ready', stats });
		} catch (err) {
			statsByBucket.set(bucket, { status: 'error', message: describeActionError(err, t('storage.calcStatsFailed')) });
		}
	}

	onMount(async () => {
		try {
			const res = await api.fetch<{ buckets: string[] }>('data/storage/buckets');
			buckets = res.buckets;
		} catch (err) {
			toastError(describeActionError(err, t('storage.loadBucketsFailed'), {
				hint: t('storage.loadBucketsHint'),
			}));
		} finally {
			loading = false;
		}
	});
</script>

<PageShell title={$tr('storage.title')} description={$tr('storage.desc')} docsHref={storageDocs}>
	{#if loading}
		<div class="loading-state">
			<div class="loading-spinner"></div>
			<span>{$tr('storage.loadingBuckets')}</span>
		</div>
	{:else if buckets.length === 0}
		<EmptyState
			title={$tr('storage.noBucketsTitle')}
			description={$tr('storage.noBucketsDesc')}
		/>
	{:else}
		<div class="bucket-grid">
			{#each buckets as bucket (bucket)}
				{@const state = statsByBucket.get(bucket)}
				<div class="bucket-card" role="group" aria-label={bucket}>
					<a href="{base}/storage/{encodeURIComponent(bucket)}" class="bucket-card__link">
						<div class="bucket-card__icon" aria-hidden="true">
							<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
								<ellipse cx="12" cy="5" rx="9" ry="3" />
								<path d="M3 5V19C3 20.66 7.03 22 12 22C16.97 22 21 20.66 21 19V5" />
								<path d="M3 12C3 13.66 7.03 15 12 15C16.97 15 21 13.66 21 12" />
							</svg>
						</div>
						<div class="bucket-card__name">{bucket}</div>
						<div class="bucket-card__hint">{$tr('storage.browseFiles')}</div>
					</a>
					<Button variant="secondary" size="sm" onclick={() => loadStats(bucket)} disabled={state?.status === 'loading'}>
						{state ? statsLabels[state.status] : $tr('storage.calculateStats')}
					</Button>
					<div aria-live="polite">
						{#if state?.status === 'ready'}
							<div class="bucket-card__stats">
								<span>{$tr(state.stats.totalObjects === 1 ? 'storage.fileCountOne' : 'storage.fileCount', { count: state.stats.totalObjects })}</span>
								<span class="bucket-card__dot" aria-hidden="true">&middot;</span>
								<span title={$tr('storage.bytesTitle', { bytes: state.stats.totalSize })}>{formatSize(state.stats.totalSize)}</span>
							</div>
						{:else if state?.status === 'error'}
							<span class="bucket-card__error">{state.message}</span>
						{/if}
					</div>
				</div>
			{/each}
		</div>
	{/if}
</PageShell>

<style>
	.loading-state {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-3);
		padding: var(--space-7);
		text-align: center;
		color: var(--color-text-secondary);
	}

	.loading-spinner {
		width: 20px;
		height: 20px;
		border: 2px solid var(--color-border);
		border-top-color: var(--color-primary);
		border-radius: 50%;
		animation: spin 0.6s linear infinite;
	}

	@keyframes spin {
		to { transform: rotate(360deg); }
	}

	.bucket-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
		gap: var(--space-3);
	}

	.bucket-card {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-5) var(--space-4);
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		transition: border-color 0.15s, box-shadow 0.15s;
	}

	.bucket-card:hover, .bucket-card:focus-within {
		border-color: var(--color-primary);
		box-shadow: var(--shadow-sm);
	}

	.bucket-card__link {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: var(--space-2);
		width: 100%;
		text-decoration: none;
	}

	.bucket-card__error {
		color: var(--color-danger);
		font-size: 12px;
	}

	.bucket-card__icon {
		color: var(--color-primary);
		opacity: 0.7;
	}

	.bucket-card__name {
		font-size: 14px;
		font-weight: 600;
		color: var(--color-text);
		font-family: var(--font-mono);
	}

	.bucket-card__stats {
		display: flex;
		align-items: center;
		gap: var(--space-1);
		font-size: 12px;
		color: var(--color-text-secondary);
		font-family: var(--font-mono);
	}

	.bucket-card__dot {
		color: var(--color-text-tertiary);
	}

	.bucket-card__hint {
		font-size: 12px;
		color: var(--color-text-tertiary);
	}
</style>
