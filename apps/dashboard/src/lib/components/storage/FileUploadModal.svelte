<script lang="ts">
	import { api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { toastSuccess, toastError } from '$lib/stores/toast.svelte';
	import Modal from '$lib/components/ui/Modal.svelte';
	import Input from '$lib/components/ui/Input.svelte';
	import Button from '$lib/components/ui/Button.svelte';
	import { t, tr } from '$lib/i18n';

	let { open = $bindable(false), bucket, prefix = '', onUploaded = () => {} }: {
		open?: boolean;
		bucket: string;
		prefix?: string;
		onUploaded?: () => void;
	} = $props();

	let files = $state<File[]>([]);
	let customKey = $state('');
	let uploading = $state(false);
	let dragOver = $state(false);
	const fileInputId = `file-upload-${Math.random().toString(36).slice(2, 9)}`;

	function previewImage(file: File) {
		return (image: HTMLImageElement) => {
			const url = URL.createObjectURL(file);
			image.src = url;
			return () => URL.revokeObjectURL(url);
		};
	}

	function reset() {
		files = [];
		customKey = '';
		dragOver = false;
	}

	function handleDrop(e: DragEvent) {
		e.preventDefault();
		dragOver = false;
		if (e.dataTransfer?.files) {
			files = [...files, ...Array.from(e.dataTransfer.files)];
		}
	}

	function handleFileInput(e: Event) {
		const input = e.target as HTMLInputElement;
		if (input.files) {
			files = [...files, ...Array.from(input.files)];
		}
		input.value = '';
	}

	function removeFile(index: number) {
		files = files.filter((_, i) => i !== index);
	}

	async function handleUpload() {
		if (files.length === 0) return;
		uploading = true;

		const failedFiles: File[] = [];
		let successCount = 0;

		for (const file of files) {
			try {
				const formData = new FormData();
				formData.append('file', file);
				const key = (files.length === 1 && customKey.trim()) || prefix + file.name;
				formData.append('key', key);

				await api.fetchResponse(`data/storage/buckets/${encodeURIComponent(bucket)}/upload`, {
					method: 'POST',
					body: formData,
				});
				successCount++;
			} catch (err) {
				failedFiles.push(file);
				toastError(describeActionError(err, t('storage.uploadFailed', { name: file.name }), {
					prefixKnownMessage: t('storage.uploadFailed', { name: file.name }),
				}));
			}
		}

		uploading = false;
		if (successCount > 0) {
			toastSuccess(t(successCount === 1 ? 'storage.uploadedFilesOne' : 'storage.uploadedFiles', { count: successCount }));
			onUploaded();
		}
		if (failedFiles.length === 0 && successCount > 0) {
			open = false;
			reset();
		} else if (failedFiles.length > 0 && successCount > 0) {
			files = failedFiles;
			customKey = '';
		}
	}

	function formatSize(bytes: number): string {
		if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
		const units = ['B', 'KB', 'MB', 'GB', 'TB'];
		const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
		return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
	}
</script>

<Modal bind:open title={$tr('storage.uploadFiles')} onclose={reset}>
	<label
		class="dropzone"
		class:dropzone--active={dragOver}
		ondragover={(e) => { e.preventDefault(); dragOver = true; }}
		ondragleave={() => { dragOver = false; }}
		ondrop={handleDrop}
		for={fileInputId}
	>
		<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
			<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
			<polyline points="17 8 12 3 7 8" />
			<line x1="12" y1="3" x2="12" y2="15" />
		</svg>
		<p class="dropzone__text">{$tr('storage.dragDrop')}</p>
		<p class="dropzone__hint">{$tr('storage.clickToBrowse')}</p>
		<input id={fileInputId} type="file" multiple class="dropzone__input" onchange={handleFileInput} />
	</label>

	{#if files.length === 1}
		<div class="key-input">
			<Input label={$tr('storage.customKeyOptional')} bind:value={customKey} placeholder={prefix + files[0].name} />
		</div>
	{/if}

	{#if files.length > 0}
		<div class="file-list">
			{#each files as file, i (`${file.name}-${file.size}-${file.lastModified}-${i}`)}
				<div class="file-item">
					{#if file.type.startsWith('image/')}
						<img {@attach previewImage(file)} alt={file.name} class="file-item__thumb" />
					{:else}
						<div class="file-item__icon">
							<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
								<path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
								<polyline points="14 2 14 8 20 8" />
							</svg>
						</div>
					{/if}
					<div class="file-item__info">
						<span class="file-item__name">{file.name}</span>
						<span class="file-item__meta">{formatSize(file.size)} &middot; {file.type || $tr('storage.unknownType')}</span>
					</div>
					<button class="file-item__remove" onclick={() => removeFile(i)} aria-label={$tr('storage.remove')}>
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
							<line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
						</svg>
					</button>
				</div>
			{/each}
		</div>
	{/if}

	{#snippet footer()}
		<Button variant="secondary" onclick={() => { open = false; reset(); }}>{$tr('common.cancel')}</Button>
		<Button variant="primary" onclick={handleUpload} loading={uploading} disabled={files.length === 0}>
			{files.length > 0 ? $tr('storage.uploadCountBtn', { count: files.length }) : $tr('storage.uploadBtn')}
		</Button>
	{/snippet}
</Modal>

<style>
	.dropzone {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: var(--space-2);
		padding: var(--space-6);
		border: 2px dashed var(--color-border);
		border-radius: var(--radius-md);
		text-align: center;
		color: var(--color-text-secondary);
		cursor: pointer;
		transition: border-color 0.15s, background 0.15s;
	}

	.dropzone:hover,
	.dropzone--active {
		border-color: var(--color-primary);
		background: color-mix(in srgb, var(--color-primary) 5%, transparent);
	}

	.dropzone__text {
		margin: 0;
		font-size: 0.875rem;
		font-weight: 500;
	}

	.dropzone__hint {
		margin: 0;
		font-size: 0.75rem;
		color: var(--color-text-tertiary);
	}

	.dropzone__input {
		position: absolute;
		inset: 0;
		opacity: 0;
		cursor: pointer;
	}

	.key-input {
		margin-top: var(--space-3);
	}

	.file-list {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		margin-top: var(--space-3);
		max-height: 240px;
		overflow-y: auto;
	}

	.file-item {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: var(--space-2) var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		background: var(--color-bg-secondary);
	}

	.file-item__thumb {
		width: 36px;
		height: 36px;
		object-fit: cover;
		border-radius: var(--radius-sm);
		flex-shrink: 0;
	}

	.file-item__icon {
		width: 36px;
		height: 36px;
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--color-text-tertiary);
		flex-shrink: 0;
	}

	.file-item__info {
		flex: 1;
		min-width: 0;
	}

	.file-item__name {
		display: block;
		font-size: 0.8125rem;
		font-weight: 500;
		color: var(--color-text);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.file-item__meta {
		font-size: 0.75rem;
		color: var(--color-text-secondary);
	}

	.file-item__remove {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 24px;
		height: 24px;
		border: none;
		background: transparent;
		color: var(--color-text-tertiary);
		cursor: pointer;
		border-radius: var(--radius-sm);
		flex-shrink: 0;
	}

	.file-item__remove:hover {
		background: var(--color-bg-tertiary);
		color: var(--color-danger);
	}
</style>
