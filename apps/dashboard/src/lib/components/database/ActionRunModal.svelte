<script lang="ts">
	import Modal from '$lib/components/ui/Modal.svelte';
	import Button from '$lib/components/ui/Button.svelte';
	import {
		navigateSafeActionUrl,
		runAdminActionRequest,
	} from '$lib/components/database/action-runner';
	import { describeActionError } from '$lib/error-messages';
	import { tr, tt } from '$lib/i18n';
	import { toastSuccess } from '$lib/stores/toast.svelte';
	import type { AdminActionConfig, AdminActionResult } from '$lib/stores/schema';

	let {
		open = $bindable(false),
		menuId,
		action,
		targetRows = [],
		onComplete,
	}: {
		open?: boolean;
		menuId: string;
		action: AdminActionConfig | null;
		targetRows?: Record<string, unknown>[];
		onComplete?: (result: AdminActionResult) => Promise<void> | void;
	} = $props();

	let values = $state<Record<string, string>>({});
	let errorMessage = $state('');
	let submitting = $state(false);

	let lastMenuId = '';

	$effect(() => {
		const currentMenuId = menuId;
		if (lastMenuId && currentMenuId !== lastMenuId) {
			open = false;
			errorMessage = '';
			submitting = false;
		}
		lastMenuId = currentMenuId;
	});

	$effect(() => {
		if (!open || !action) return;
		const nextValues: Record<string, string> = {};
		for (const field of action.fields ?? []) {
			if (field.defaultValue === undefined || field.defaultValue === null) {
				nextValues[field.name] = '';
			} else if (field.type === 'json' && typeof field.defaultValue === 'object') {
				nextValues[field.name] = JSON.stringify(field.defaultValue, null, 2);
			} else {
				nextValues[field.name] = String(field.defaultValue);
			}
		}
		values = nextValues;
		errorMessage = '';
	});

	async function handleSubmit() {
		if (!action || submitting) return;
		errorMessage = '';
		const input: Record<string, unknown> = {};

		for (const field of action.fields ?? []) {
			const raw = values[field.name] ?? '';
			const fieldLabel = $tt(field.label);
			if (raw.trim() === '') {
				if (field.required) {
					errorMessage = $tr('action.fieldRequired', { field: fieldLabel });
					return;
				}
				continue;
			}
			if (field.type === 'number') {
				const num = Number(raw);
				if (!Number.isFinite(num)) {
					errorMessage = $tr('action.invalidNumberField', { field: fieldLabel });
					return;
				}
				input[field.name] = num;
			} else if (field.type === 'boolean') {
				input[field.name] = raw === 'true';
			} else if (field.type === 'select') {
				const matched = (field.options ?? []).find((opt) => String(opt.value) === raw);
				input[field.name] = matched ? matched.value : raw;
			} else if (field.type === 'json') {
				try {
					input[field.name] = JSON.parse(raw);
				} catch {
					errorMessage = $tr('action.invalidJsonField', { field: fieldLabel });
					return;
				}
			} else {
				input[field.name] = raw;
			}
		}

		const actionLabel = $tt(action.label);
		submitting = true;
		try {
			const result = await runAdminActionRequest(menuId, action, targetRows, input);
			toastSuccess(result.message ? $tt(result.message) : $tr('action.completedLabel', { label: actionLabel }));
			open = false;
			if (result.redirectUrl) {
				navigateSafeActionUrl(result.redirectUrl, false);
			}
			if (result.refresh !== false) {
				await onComplete?.(result);
			}
		} catch (err) {
			errorMessage = describeActionError(err, $tr('action.failedLabel', { label: actionLabel }));
		} finally {
			submitting = false;
		}
	}
</script>

<Modal bind:open title={action?.confirm?.title ? $tt(action.confirm.title) : action ? $tt(action.label) : $tr('action.execute')}>
	{#if action}
		<form
			class="action-form"
			onsubmit={(event) => {
				event.preventDefault();
				void handleSubmit();
			}}
		>
			{#if action.confirm?.message}
				<p class="action-message">{$tt(action.confirm.message)}</p>
			{/if}
			{#if action.scope !== 'page' && targetRows.length > 0}
				<div class="action-target-meta">
					{$tr(targetRows.length === 1 ? 'action.applyingToOne' : 'action.applyingTo', { count: targetRows.length })}
				</div>
			{/if}
			{#if errorMessage}
				<div class="action-error">{errorMessage}</div>
			{/if}
			{#each action.fields ?? [] as field (field.name)}
				<div class="action-field">
					<label class="action-label" for={`action-field-${field.name}`}>
						{$tt(field.label)}
						{#if field.required}
							<span class="action-req">*</span>
						{/if}
					</label>
					{#if field.type === 'textarea'}
						<textarea
							id={`action-field-${field.name}`}
							class="action-input action-input--textarea"
							placeholder={field.placeholder ? $tt(field.placeholder) : undefined}
							bind:value={values[field.name]}
							disabled={submitting}
						></textarea>
					{:else if field.type === 'json'}
						<textarea
							id={`action-field-${field.name}`}
							class="action-input action-input--mono"
							placeholder={field.placeholder ? $tt(field.placeholder) : '{ "key": "value" }'}
							bind:value={values[field.name]}
							disabled={submitting}
						></textarea>
					{:else if field.type === 'boolean'}
						<select
							id={`action-field-${field.name}`}
							class="action-input"
							bind:value={values[field.name]}
							disabled={submitting}
						>
							<option value="">{$tr('action.selectValue')}</option>
							<option value="true">true</option>
							<option value="false">false</option>
						</select>
					{:else if field.type === 'select'}
						<select
							id={`action-field-${field.name}`}
							class="action-input"
							bind:value={values[field.name]}
							disabled={submitting}
						>
							<option value="">{$tr('action.selectOption')}</option>
							{#each field.options ?? [] as opt}
								<option value={String(opt.value)}>{$tt(opt.label)}</option>
							{/each}
						</select>
					{:else}
						<input
							id={`action-field-${field.name}`}
							class="action-input"
							type={field.type === 'number' ? 'number' : 'text'}
							placeholder={field.placeholder ? $tt(field.placeholder) : undefined}
							bind:value={values[field.name]}
							disabled={submitting}
						/>
					{/if}
				</div>
			{/each}
		</form>
	{/if}

	{#snippet footer()}
		<Button variant="secondary" disabled={submitting} onclick={() => (open = false)}>{$tr('common.cancel')}</Button>
		<Button
			variant={action?.variant === 'danger' ? 'danger' : 'primary'}
			loading={submitting}
			onclick={() => void handleSubmit()}
		>
			{action?.confirm?.confirmLabel ? $tt(action.confirm.confirmLabel) : action ? $tt(action.label) : $tr('common.run')}
		</Button>
	{/snippet}
</Modal>

<style>
	.action-form {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}

	.action-message {
		margin: 0;
		font-size: 13px;
		color: var(--color-text-secondary);
		line-height: 1.5;
	}

	.action-target-meta {
		font-size: 12px;
		color: var(--color-text-tertiary);
	}

	.action-error {
		padding: var(--space-2) var(--space-3);
		font-size: 12px;
		color: var(--color-danger);
		background: color-mix(in srgb, var(--color-danger) 10%, transparent);
		border: 1px solid color-mix(in srgb, var(--color-danger) 25%, transparent);
		border-radius: var(--radius-md);
	}

	.action-field {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
	}

	.action-label {
		font-size: 12px;
		font-weight: 500;
		color: var(--color-text);
	}

	.action-req {
		color: var(--color-danger, #dc2626);
		margin-left: 2px;
	}

	.action-input {
		width: 100%;
		padding: var(--space-2) var(--space-3);
		font-size: 13px;
		font-family: inherit;
		color: var(--color-text);
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		box-sizing: border-box;
	}

	.action-input:focus {
		outline: none;
		border-color: var(--color-primary);
	}

	.action-input--textarea {
		min-height: 84px;
		resize: vertical;
	}

	.action-input--mono {
		min-height: 96px;
		font-family: var(--font-mono);
		font-size: 12px;
		resize: vertical;
	}
</style>
