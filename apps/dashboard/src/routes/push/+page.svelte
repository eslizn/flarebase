<script lang="ts">
	import { onMount } from 'svelte';
	import { api } from '#lib/api';
	import { describeActionError } from '#lib/error-messages';
	import { toastSuccess, toastError } from '#lib/stores/toast.svelte';
	import PageShell from '#lib/components/layout/PageShell.svelte';
	import { pushDocs } from '#lib/docs-links';
	import Tabs from '#lib/components/ui/Tabs.svelte';
	import Input from '#lib/components/ui/Input.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import { localeStore, t, tr } from '#lib/i18n';

	let activeTab = $state('tokens');
	const tabs = $derived([
		{ id: 'tokens', label: $tr('push.tabTokens') },
		{ id: 'send', label: $tr('push.tabSend') },
		{ id: 'logs', label: $tr('push.tabLogs') },
	]);

	// ─── Tokens Tab ───
	let tokenUserId = $state('');
	let tokens = $state<Array<Record<string, unknown>>>([]);
	let tokensLoading = $state(false);
	let latestTokensRequest = 0;

	async function fetchTokens() {
		const requestId = ++latestTokensRequest;
		if (!tokenUserId.trim()) {
			tokens = [];
			tokensLoading = false;
			return;
		}
		tokensLoading = true;
		try {
			const res = await api.fetch<{ items: Array<Record<string, unknown>> }>(`data/push/tokens?userId=${encodeURIComponent(tokenUserId.trim())}`);
			if (requestId !== latestTokensRequest) return;
			tokens = res.items;
		} catch (err) {
			if (requestId !== latestTokensRequest) return;
			toastError(describeActionError(err, t('push.loadTokensFailed')));
			tokens = [];
		} finally {
			if (requestId === latestTokensRequest) {
				tokensLoading = false;
			}
		}
	}

	// ─── Send Tab ───
	let sendUserId = $state('');
	let sendTitle = $state('');
	let sendBody = $state('');
	let sendData = $state('');
	let sending = $state(false);
	let sendResult = $state<Record<string, unknown> | null>(null);
	const sendDataId = `push-send-data-${Math.random().toString(36).slice(2, 9)}`;

	async function handleSend() {
		if (!sendUserId.trim() || !sendTitle.trim()) return;
		sending = true;
		sendResult = null;
		try {
			const payload: Record<string, unknown> = {
				userId: sendUserId.trim(),
				title: sendTitle.trim(),
				body: sendBody.trim(),
			};
			if (sendData.trim()) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(sendData.trim());
				} catch {
					toastError(t('push.invalidJson'));
					sending = false;
					return;
				}
				if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
					toastError(t('push.dataMustBeObject'));
					sending = false;
					return;
				}
				payload.data = parsed;
			}
			const res = await api.fetch<Record<string, unknown>>('data/push/test-send', {
				method: 'POST',
				body: payload,
			});
			sendResult = res;
			toastSuccess(t('push.sentToast', { count: String(res.sent ?? 0) }));
		} catch (err) {
			toastError(describeActionError(err, t('push.sendFailed')));
		} finally {
			sending = false;
		}
	}

	// ─── Logs Tab ───
	let logUserId = $state('');
	let logs = $state<Array<Record<string, unknown>>>([]);
	let logsLoading = $state(false);
	let latestLogsRequest = 0;

	async function fetchLogs() {
		const requestId = ++latestLogsRequest;
		logsLoading = true;
		try {
			let path = 'data/push/logs?limit=50';
			if (logUserId.trim()) path += `&userId=${encodeURIComponent(logUserId.trim())}`;
			const res = await api.fetch<{ items: Array<Record<string, unknown>> }>(path);
			if (requestId !== latestLogsRequest) return;
			logs = res.items;
		} catch (err) {
			if (requestId !== latestLogsRequest) return;
			toastError(describeActionError(err, t('push.loadLogsFailed')));
			logs = [];
		} finally {
			if (requestId === latestLogsRequest) {
				logsLoading = false;
			}
		}
	}

	onMount(() => {
		fetchLogs();
		return () => {
			latestTokensRequest++;
			latestLogsRequest++;
		};
	});

	function formatDate(d: unknown, locale: string): string {
		if (!d) return '-';
		try {
			const date = new Date(d as string);
			return Number.isNaN(date.getTime()) ? String(d) : date.toLocaleString(locale);
		} catch {
			return String(d);
		}
	}

	function logStatusVariant(status: unknown): 'success' | 'warning' | 'danger' {
		if (status === 'sent' || status === 'success') return 'success';
		if (status === 'partial' || status === 'removed') return 'warning';
		return 'danger';
	}

	function formatLogPayload(log: Record<string, unknown>): string {
		if (log.payload !== undefined) return JSON.stringify(log.payload);
		const summary: Record<string, unknown> = {};
		for (const key of ['title', 'body', 'topic', 'target', 'error', 'collapseId']) {
			if (log[key] !== undefined) summary[key] = log[key];
		}
		return JSON.stringify(summary);
	}

	function truncate(s: string, len = 24): string {
		return s.length > len ? s.slice(0, len) + '...' : s;
	}
</script>

<PageShell title={$tr('push.title')} description={$tr('push.desc')} docsHref={pushDocs}>
	<Tabs {tabs} bind:activeTab />

	<div class="tab-content">
		{#if activeTab === 'tokens'}
			<div class="search-bar">
				<Input placeholder={$tr('push.userIdPlaceholder')} bind:value={tokenUserId} />
				<Button variant="primary" onclick={fetchTokens} loading={tokensLoading}>{$tr('common.search')}</Button>
			</div>

			{#if tokens.length === 0}
				<EmptyState title={$tr('push.noTokensTitle')} description={$tr('push.noTokensDesc')} />
			{:else}
				<div class="table-wrapper">
					<table class="data-table">
						<thead>
							<tr>
								<th>{$tr('push.colDeviceId')}</th>
								<th>{$tr('push.colPlatform')}</th>
								<th>{$tr('push.colToken')}</th>
								<th>{$tr('push.colRegistered')}</th>
							</tr>
						</thead>
						<tbody>
							{#each tokens as t, idx (t.deviceId ? `${String(t.deviceId)}-${idx}` : idx)}
								<tr>
									<td class="mono">{truncate(String(t.deviceId ?? ''), 16)}</td>
									<td><Badge variant="primary" text={String(t.platform ?? $tr('common.unknown'))} /></td>
									<td class="mono" title={String(t.token ?? '')}>{truncate(String(t.token ?? ''), 30)}</td>
									<td class="secondary">{formatDate(t.updatedAt ?? t.registeredAt, $localeStore)}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}

		{:else if activeTab === 'send'}
			<div class="send-form">
					<Input label={$tr('push.userIdLabel')} bind:value={sendUserId} placeholder={$tr('push.targetUserIdPlaceholder')} required />
					<Input label={$tr('push.titleLabel')} bind:value={sendTitle} placeholder={$tr('push.titlePlaceholder')} required />
					<Input label={$tr('push.bodyLabel')} bind:value={sendBody} placeholder={$tr('push.bodyPlaceholder')} />
					<div class="form-field">
						<label class="form-label" for={sendDataId}>{$tr('push.customDataLabel')}</label>
						<textarea
							id={sendDataId}
							class="form-textarea"
							bind:value={sendData}
							placeholder={'{"key": "value"}'}
						rows="3"
					></textarea>
				</div>
				<Button variant="primary" onclick={handleSend} loading={sending} disabled={!sendUserId.trim() || !sendTitle.trim()}>
					{$tr('push.sendTestBtn')}
				</Button>

				{#if sendResult}
					<div class="send-result">
						<Badge variant="success" text={$tr('push.sentBadge')} />
						<span>{$tr('push.sendResultSummary', { sent: String(sendResult.sent ?? 0), failed: String(sendResult.failed ?? 0), total: String(sendResult.total ?? 0) })}</span>
					</div>
				{/if}
			</div>

		{:else if activeTab === 'logs'}
			<div class="search-bar">
				<Input placeholder={$tr('push.filterUserPlaceholder')} bind:value={logUserId} />
				<Button variant="primary" onclick={fetchLogs} loading={logsLoading}>{$tr('common.refresh')}</Button>
			</div>

			{#if logs.length === 0}
				<EmptyState title={$tr('push.noLogsTitle')} description={$tr('push.noLogsDesc')} />
			{:else}
				<div class="table-wrapper">
					<table class="data-table">
						<thead>
							<tr>
								<th>{$tr('push.colTime')}</th>
								<th>{$tr('push.colUser')}</th>
								<th>{$tr('push.colStatus')}</th>
								<th>{$tr('push.colPlatformCount')}</th>
								<th>{$tr('push.colPayload')}</th>
							</tr>
						</thead>
						<tbody>
							{#each logs as log, idx (`${String(log.sentAt ?? '')}-${String(log.userId ?? '')}-${idx}`)}
								<tr>
									<td class="secondary">{formatDate(log.sentAt, $localeStore)}</td>
									<td class="mono">{truncate(String(log.userId ?? ''), 16)}</td>
									<td>
										<Badge
											variant={logStatusVariant(log.status)}
											text={String(log.status ?? '-')}
										/>
									</td>
									<td>{log.tokensSent !== undefined || log.tokensFailed !== undefined ? `${log.tokensSent ?? 0} / ${log.tokensFailed ?? 0}` : String(log.platform ?? '-')}</td>
									<td class="secondary">{truncate(formatLogPayload(log), 40)}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		{/if}
	</div>
</PageShell>

<style>
	.tab-content { margin-top: var(--space-4); }

	.search-bar {
		display: flex;
		gap: var(--space-2);
		align-items: flex-end;
		max-width: 500px;
		margin-bottom: var(--space-4);
	}

	.send-form {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		max-width: 480px;
	}

	.form-field { display: flex; flex-direction: column; gap: var(--space-1); }
	.form-label { font-size: 0.8125rem; font-weight: 500; color: var(--color-text-secondary); }

	.form-textarea {
		padding: var(--space-2) var(--space-3);
		font-size: 13px;
		font-family: var(--font-mono);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-bg);
		resize: vertical;
		outline: none;
	}
	.form-textarea:focus { border-color: var(--color-primary); }

	.send-result {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-3);
		background: var(--color-bg-secondary);
		border-radius: var(--radius-md);
		font-size: 0.8125rem;
	}

	.table-wrapper {
		overflow-x: auto;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.data-table {
		width: 100%;
		border-collapse: collapse;
		font-size: 13px;
	}
	.data-table thead { background: var(--color-bg-secondary); }
	.data-table th {
		padding: var(--space-2) var(--space-3);
		text-align: left;
		font-size: 12px;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.03em;
		color: var(--color-text-secondary);
		border-bottom: 1px solid var(--color-border);
		white-space: nowrap;
	}
	.data-table td {
		padding: var(--space-2) var(--space-3);
		border-bottom: 1px solid var(--color-border);
		color: var(--color-text);
	}
	.data-table tbody tr:last-child td { border-bottom: none; }
	.data-table tbody tr:hover { background: var(--color-bg-secondary); }

	.mono { font-family: var(--font-mono); font-size: 12px; }
	.secondary { color: var(--color-text-secondary); font-size: 12px; }
</style>
