<script lang="ts">
	import { onDestroy } from 'svelte';
	import { api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { toastSuccess, toastError } from '$lib/stores/toast.svelte';
	import Modal from '$lib/components/ui/Modal.svelte';
	import Button from '$lib/components/ui/Button.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import { getWorkerUrl } from '$lib/runtime-config';
	import { t, tr } from '$lib/i18n';

	interface Props {
		open?: boolean;
		bucket: string;
		fileKey: string;
	}

	let {
		open = $bindable(false),
		bucket,
		fileKey,
	}: Props = $props();

	let expiresIn = $state('1h');
	let signedUrl = $state('');
	let loading = $state(false);
	let copied = $state<'public' | 'signed' | null>(null);
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;
	let latestSignRequest = 0;

	const expiryOptions = $derived([
		{ value: '1h', label: $tr('storage.expiry1h') },
		{ value: '1d', label: $tr('storage.expiry1d') },
		{ value: '7d', label: $tr('storage.expiry7d') },
		{ value: '30d', label: $tr('storage.expiry30d') },
	]);

	let publicUrl = $derived(
		getWorkerUrl(`/api/storage/${encodeURIComponent(bucket)}/${fileKey.split('/').map(encodeURIComponent).join('/')}`)
	);

	let displayName = $derived(
		fileKey.includes('/') ? fileKey.split('/').pop() ?? fileKey : fileKey
	);

	function clearCopiedTimer() {
		if (copiedTimer) {
			clearTimeout(copiedTimer);
			copiedTimer = null;
		}
	}

	async function generateSignedUrl() {
		const requestId = ++latestSignRequest;
		loading = true;
		signedUrl = '';
		try {
			const res = await api.fetch<{ url: string; expiresAt: string }>(
				`data/storage/buckets/${encodeURIComponent(bucket)}/signed-url`,
				{
					method: 'POST',
					body: { key: fileKey, expiresIn },
				},
			);
			if (requestId !== latestSignRequest) return;
			signedUrl = res.url;
		} catch (err) {
			if (requestId !== latestSignRequest) return;
			toastError(describeActionError(err, t('storage.signedUrlFailed')));
		} finally {
			if (requestId === latestSignRequest) {
				loading = false;
			}
		}
	}

	async function copyToClipboard(url: string, type: 'public' | 'signed') {
		try {
			await navigator.clipboard.writeText(url);
			clearCopiedTimer();
			copied = type;
			toastSuccess(t('storage.urlCopied'));
			copiedTimer = setTimeout(() => {
				copied = null;
				copiedTimer = null;
			}, 2000);
		} catch {
			toastError(t('storage.copyUrlFailed'));
		}
	}

	// Reset state when dialog target or visibility changes
	$effect(() => {
		const _open = open;
		const _bucket = bucket;
		const _fileKey = fileKey;
		latestSignRequest++;
		clearCopiedTimer();
		if (_open || _bucket || _fileKey) {
			signedUrl = '';
			copied = null;
			loading = false;
		}
	});

	onDestroy(() => {
		latestSignRequest++;
		clearCopiedTimer();
	});
</script>

<Modal bind:open title={$tr('storage.shareFileTitle')}>
	<div class="share">
		<p class="share__filename">{displayName}</p>

		<!-- Public URL Section -->
		<div class="share__section">
			<div class="share__label">
				<span class="share__label-text">{$tr('storage.publicUrl')}</span>
				<span class="share__hint">{$tr('storage.publicUrlHint')}</span>
			</div>
			<div class="share__url-row">
				<input
					class="share__url-input"
					type="text"
					readonly
					value={publicUrl}
					onclick={(e) => (e.currentTarget as HTMLInputElement).select()}
				/>
				<Button
					variant={copied === 'public' ? 'primary' : 'secondary'}
					size="sm"
					onclick={() => copyToClipboard(publicUrl, 'public')}
				>
					{copied === 'public' ? $tr('storage.copied') : $tr('storage.copy')}
				</Button>
			</div>
		</div>

		<!-- Signed URL Section -->
		<div class="share__section">
			<div class="share__label">
				<span class="share__label-text">{$tr('storage.signedUrl')}</span>
				<span class="share__hint">{$tr('storage.signedUrlHint')}</span>
			</div>
			<div class="share__signed-row">
				<Select
					bind:value={expiresIn}
					options={expiryOptions}
				/>
				<Button
					variant="primary"
					size="sm"
					{loading}
					onclick={generateSignedUrl}
				>
					{$tr('storage.generate')}
				</Button>
			</div>
			{#if signedUrl}
				<div class="share__url-row">
					<input
						class="share__url-input"
						type="text"
						readonly
						value={signedUrl}
						onclick={(e) => (e.currentTarget as HTMLInputElement).select()}
					/>
					<Button
						variant={copied === 'signed' ? 'primary' : 'secondary'}
						size="sm"
						onclick={() => copyToClipboard(signedUrl, 'signed')}
					>
						{copied === 'signed' ? $tr('storage.copied') : $tr('storage.copy')}
					</Button>
				</div>
			{/if}
		</div>

		<!-- Usage hint -->
		<div class="share__usage">
			<p class="share__usage-title">{$tr('storage.usageInHtml')}</p>
			<code class="share__code">&lt;img src="<span class="share__code-url">{$tr('storage.copiedUrlPlaceholder')}</span>" /&gt;</code>
		</div>
	</div>
</Modal>

<style>
	.share {
		display: flex;
		flex-direction: column;
		gap: var(--space-5);
	}

	.share__filename {
		margin: 0;
		font-family: var(--font-mono);
		font-size: 13px;
		font-weight: 600;
		color: var(--color-text);
		padding: var(--space-2) var(--space-3);
		background: var(--color-bg-secondary);
		border-radius: var(--radius-sm);
		word-break: break-all;
	}

	.share__section {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.share__label {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.share__label-text {
		font-size: 0.8125rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.share__hint {
		font-size: 0.75rem;
		color: var(--color-text-tertiary);
	}

	.share__url-row {
		display: flex;
		gap: var(--space-2);
		align-items: stretch;
	}

	.share__url-input {
		flex: 1;
		min-width: 0;
		padding: var(--space-2) var(--space-3);
		font-size: 12px;
		font-family: var(--font-mono);
		color: var(--color-text-secondary);
		background-color: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		outline: none;
		cursor: text;
	}

	.share__url-input:focus {
		border-color: var(--color-primary);
	}

	.share__signed-row {
		display: flex;
		gap: var(--space-2);
		align-items: flex-end;
	}

	.share__signed-row :global(.field) {
		flex: 1;
	}

	.share__usage {
		padding: var(--space-3);
		background: var(--color-bg-secondary);
		border-radius: var(--radius-sm);
		border: 1px solid var(--color-border);
	}

	.share__usage-title {
		margin: 0 0 var(--space-2);
		font-size: 0.75rem;
		font-weight: 500;
		color: var(--color-text-secondary);
	}

	.share__code {
		display: block;
		font-size: 12px;
		font-family: var(--font-mono);
		color: var(--color-text-secondary);
		word-break: break-all;
		line-height: 1.5;
	}

	.share__code-url {
		color: var(--color-primary);
	}
</style>
