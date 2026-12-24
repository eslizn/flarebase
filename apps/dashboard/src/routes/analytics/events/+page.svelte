<script lang="ts">
	/**
	 * Event Timeline — browsable timeline of auth and custom events.
	 * Uses the analytics events API to display events chronologically.
	 */
	import { onMount } from 'svelte';
	import { api } from '#lib/api';
	import { describeActionError } from '#lib/error-messages';
	import { toastError } from '#lib/stores/toast.svelte';
	import PageShell from '#lib/components/layout/PageShell.svelte';
	import { adminDashboardAnalyticsDocs } from '#lib/docs-links';
	import Button from '#lib/components/ui/Button.svelte';
	import Select from '#lib/components/ui/Select.svelte';
	import Input from '#lib/components/ui/Input.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import { localeStore, t, tr } from '#lib/i18n';

	// ── Types ────────────────────────────────────────
	interface TimelineEvent {
		id?: string;
		type?: string;
		eventName?: string;
		category?: string;
		userId?: string;
		userEmail?: string;
		timestamp: string | number;
		metadata?: Record<string, unknown>;
		properties?: Record<string, unknown> | null;
		[key: string]: unknown;
	}

	// ── State ────────────────────────────────────────
	let loading = $state(true);
	let events = $state<TimelineEvent[]>([]);
	let eventType = $state('all');
	let eventFilter = $state('');
	let range = $state('24h');
	let userFilter = $state('');
	let expandedSet = $state<Set<number>>(new Set());
	let latestFetchRequest = 0;

	const typeOptions = $derived([
		{ value: 'all', label: $tr('analytics.eventTypeAll') },
		{ value: 'signup', label: $tr('analytics.eventTypeSignup') },
		{ value: 'signin', label: $tr('analytics.eventTypeSignin') },
		{ value: 'signout', label: $tr('analytics.eventTypeSignout') },
		{ value: 'password_reset', label: $tr('analytics.eventTypePasswordReset') },
		{ value: 'oauth', label: $tr('analytics.eventTypeOAuth') },
		{ value: 'custom', label: $tr('analytics.eventTypeCustom') },
	]);

	const rangeOptions = $derived([
		{ value: '1h', label: $tr('analytics.last1h') },
		{ value: '6h', label: $tr('analytics.last6h') },
		{ value: '24h', label: $tr('analytics.last24h') },
		{ value: '7d', label: $tr('analytics.last7d') },
		{ value: '30d', label: $tr('analytics.last30d') },
	]);

	// ── Data ─────────────────────────────────────────
	async function fetchEvents() {
		const requestId = ++latestFetchRequest;
		loading = true;
		try {
			let url = `data/analytics/events?range=${range}&limit=100`;
			if (eventType !== 'all') {
				url += `&type=${encodeURIComponent(eventType)}`;
			}
			if (eventFilter.trim()) {
				url += `&event=${encodeURIComponent(eventFilter.trim())}`;
			}
			if (userFilter.trim()) {
				url += `&userId=${encodeURIComponent(userFilter.trim())}`;
			}

			const res = await api.fetch<{ events?: TimelineEvent[]; data?: TimelineEvent[] }>(url);
			if (requestId !== latestFetchRequest) return;
			events = res.events ?? res.data ?? [];
		} catch (err) {
			if (requestId !== latestFetchRequest) return;
			toastError(describeActionError(err, t('analytics.eventsLoadFailed')));
			events = [];
		} finally {
			if (requestId === latestFetchRequest) {
				loading = false;
			}
		}
	}

	function handleSearch() {
		expandedSet = new Set();
		fetchEvents();
	}

	function toggleExpand(idx: number) {
		const next = new Set(expandedSet);
		if (next.has(idx)) {
			next.delete(idx);
		} else {
			next.add(idx);
		}
		expandedSet = next;
	}

	onMount(() => {
		fetchEvents();
		return () => {
			latestFetchRequest++;
		};
	});

	// ── Helpers ──────────────────────────────────────
	function getEventType(event: TimelineEvent): string {
		return String(event.eventName ?? event.type ?? 'unknown');
	}

	function getEventDetail(event: TimelineEvent): unknown {
		return event.properties ?? event.metadata ?? event;
	}

	function formatTimestamp(ts: string | number, locale: string): string {
		try {
			const date = new Date(ts);
			if (Number.isNaN(date.getTime())) return String(ts);
			return date.toLocaleString(locale);
		} catch {
			return String(ts);
		}
	}

	function relativeTime(ts: string | number): string {
		try {
			const ms = new Date(ts).getTime();
			if (!Number.isFinite(ms)) return '';
			const diff = Date.now() - ms;
			if (diff < 60_000) return $tr('analytics.justNow');
			if (diff < 3_600_000) return $tr('analytics.minutesAgo', { count: Math.floor(diff / 60_000) });
			if (diff < 86_400_000) return $tr('analytics.hoursAgo', { count: Math.floor(diff / 3_600_000) });
			return $tr('analytics.daysAgo', { count: Math.floor(diff / 86_400_000) });
		} catch {
			return '';
		}
	}

	function eventBadgeVariant(type: string): 'default' | 'primary' | 'success' | 'warning' | 'danger' {
		switch (type) {
			case 'signup': return 'success';
			case 'signin': return 'primary';
			case 'signout': return 'default';
			case 'password_reset': return 'warning';
			case 'oauth': return 'primary';
			case 'error':
			case 'failed': return 'danger';
			default: return 'default';
		}
	}

	function eventIcon(type: string): string {
		switch (type) {
			case 'signup': return '\u2795';
			case 'signin': return '\u2192';
			case 'signout': return '\u2190';
			case 'password_reset': return '\uD83D\uDD11';
			case 'oauth': return '\uD83D\uDD17';
			default: return '\u25CB';
		}
	}
</script>

<PageShell title={$tr('analytics.eventsTitle')} description={$tr('analytics.eventsDesc')} docsHref={adminDashboardAnalyticsDocs}>
	<div class="controls">
		<div class="controls__fields">
			<Select
				label={$tr('analytics.eventTypeLabel')}
				bind:value={eventType}
				options={typeOptions}
			/>
			<Select
				label={$tr('analytics.timeRangeLabel')}
				bind:value={range}
				options={rangeOptions}
			/>
			<Input
				label={$tr('analytics.eventNameLabel')}
				placeholder={$tr('analytics.eventNamePlaceholder')}
				bind:value={eventFilter}
			/>
			<Input
				label={$tr('analytics.userIdLabel')}
				placeholder={$tr('analytics.userIdPlaceholder')}
				bind:value={userFilter}
			/>
		</div>
		<div class="controls__actions">
			<Button variant="primary" onclick={handleSearch}>{$tr('common.search')}</Button>
		</div>
	</div>

	{#if loading}
		<div class="loading-state">{$tr('analytics.loadingEvents')}</div>
	{:else if events.length === 0}
		<EmptyState
			title={$tr('analytics.noEventsTitle')}
			description={$tr('analytics.noEventsDesc')}
		/>
	{:else}
		<div class="timeline">
			{#each events as event, idx (event.id ?? idx)}
				{@const expanded = expandedSet.has(idx)}
				{@const eventTypeLabel = getEventType(event)}
				{@const eventDetail = getEventDetail(event)}

				<button
					class="timeline-item"
					class:timeline-item--expanded={expanded}
					onclick={() => toggleExpand(idx)}
					type="button"
				>
					<div class="timeline-item__connector">
						<span class="timeline-item__icon">{eventIcon(eventTypeLabel)}</span>
						{#if idx < events.length - 1}
							<span class="timeline-item__line"></span>
						{/if}
					</div>

					<div class="timeline-item__content">
						<div class="timeline-item__header">
							<Badge variant={eventBadgeVariant(eventTypeLabel)}>{eventTypeLabel}</Badge>
							{#if event.userEmail}
								<span class="timeline-item__user">{event.userEmail}</span>
							{:else if event.userId}
								<span class="timeline-item__user">{event.userId}</span>
							{/if}
							<span class="timeline-item__time" title={formatTimestamp(event.timestamp, $localeStore)}>
								{relativeTime(event.timestamp)}
							</span>
						</div>

						{#if expanded}
							<pre class="timeline-item__detail">{JSON.stringify(eventDetail, null, 2)}</pre>
						{/if}
					</div>
				</button>
			{/each}
		</div>
	{/if}
</PageShell>

<style>
	.controls {
		display: flex;
		align-items: flex-end;
		gap: var(--space-3);
		margin-bottom: var(--space-4);
		flex-wrap: wrap;
	}

	.controls__fields {
		display: flex;
		gap: var(--space-3);
		flex: 1;
		min-width: 0;
	}

	.controls__actions {
		flex-shrink: 0;
	}

	.loading-state {
		padding: var(--space-7);
		text-align: center;
		color: var(--color-text-secondary);
	}

	.timeline {
		display: flex;
		flex-direction: column;
	}

	.timeline-item {
		display: flex;
		gap: var(--space-3);
		padding: 0;
		border: none;
		background: none;
		text-align: left;
		cursor: pointer;
		font-family: inherit;
		color: inherit;
		width: 100%;
	}

	.timeline-item:hover .timeline-item__content {
		background: var(--color-bg-secondary);
	}

	.timeline-item__connector {
		display: flex;
		flex-direction: column;
		align-items: center;
		width: 28px;
		flex-shrink: 0;
	}

	.timeline-item__icon {
		width: 28px;
		height: 28px;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 12px;
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: 50%;
		flex-shrink: 0;
	}

	.timeline-item__line {
		width: 1px;
		flex: 1;
		min-height: 16px;
		background: var(--color-border);
	}

	.timeline-item__content {
		flex: 1;
		min-width: 0;
		padding: var(--space-2) var(--space-3);
		border-radius: var(--radius-md);
		transition: background 0.1s;
		margin-bottom: var(--space-1);
	}

	.timeline-item__header {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
	}

	.timeline-item__user {
		font-size: 12px;
		font-family: var(--font-mono);
		color: var(--color-text-secondary);
	}

	.timeline-item__time {
		font-size: 11px;
		color: var(--color-text-tertiary);
		margin-left: auto;
	}

	.timeline-item__detail {
		margin: var(--space-2) 0 0;
		padding: var(--space-3);
		font-family: var(--font-mono);
		font-size: 11px;
		line-height: 1.5;
		color: var(--color-text-secondary);
		background: var(--color-bg-tertiary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow-x: auto;
		white-space: pre-wrap;
		word-break: break-all;
	}
</style>
