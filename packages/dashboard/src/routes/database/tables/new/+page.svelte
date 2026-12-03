<script lang="ts">
	import { goto } from '$app/navigation';
	import { base } from '$app/paths';
	import { onMount } from 'svelte';
	import { schemaStore } from '$lib/stores/schema';
	import { devInfoStore } from '$lib/stores/devInfo';
	import { api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { toastSuccess, toastError } from '$lib/stores/toast.svelte';
	import { LIMITS, type SchemaField } from '$lib/constants';
	import Button from '$lib/components/ui/Button.svelte';
	import Input from '$lib/components/ui/Input.svelte';
	import ColumnList from '$lib/components/schema/ColumnList.svelte';
	import SchemaFieldEditor from '$lib/components/schema/SchemaFieldEditor.svelte';

	let tableName = $state('');
	let schema = $state<Record<string, SchemaField>>({});
	let saving = $state(false);
	let error = $state('');
	let isDevMode = $derived($devInfoStore.devMode);

	// Field editor modal state
	let editorOpen = $state(false);
	let editorMode = $state<'create' | 'edit'>('create');
	let editorColumn = $state('');
	let editorField = $state<SchemaField>({ type: 'string' });
	onMount(() => { void schemaStore.loadSchema(); });

	function openAddColumn() {
		editorMode = 'create';
		editorColumn = '';
		editorField = { type: 'string' };
		editorOpen = true;
	}

	function openEditColumn(name: string, field: SchemaField) {
		editorMode = 'edit';
		editorColumn = name;
		editorField = { ...field };
		editorOpen = true;
	}

	function handleFieldSave(name: string, field: SchemaField) {
		schema = { ...schema, [name]: field };
	}

	function handleFieldDelete(name: string) {
		const { [name]: _, ...rest } = schema;
		schema = rest;
	}

	function validate(): boolean {
		const nextTableName = tableName.trim();
		if (!nextTableName) {
			error = 'Table name is required.';
			return false;
		}
		if (nextTableName.length > LIMITS.TABLE_NAME_MAX) {
			error = `Table name must be ${LIMITS.TABLE_NAME_MAX} chars or less.`;
			return false;
		}
		if (!/^[a-z][a-z0-9_]*$/i.test(nextTableName) || nextTableName.toLowerCase().startsWith('sqlite_')) {
			error = 'Table names start with a letter; sqlite_ is reserved.';
			return false;
		}
		return true;
	}

	async function handleCreate() {
		if (!isDevMode) {
			error = 'Creating tables requires dev mode with the schema sidecar. Start `pnpm dev` and try again.';
			toastError(error);
			return;
		}
		if (!validate()) return;

		saving = true;
		error = '';
		const nextTableName = tableName.trim();

		try {
			await api.schemaMutation(`schema/tables`, {
				method: 'POST',
				body: { name: nextTableName, schema },
			});
			toastSuccess(`Table "${nextTableName}" created`);
			await schemaStore.waitForTableReady(nextTableName);
			goto(`${base}/database/tables/${encodeURIComponent(nextTableName)}`);
		} catch (err) {
			error = describeActionError(err, 'Failed to create the table.');
			toastError(error);
		} finally {
			saving = false;
		}
	}
</script>

<div class="create-page">
	<h2 class="create-title">Create Table</h2>
	<p class="create-desc">Add a table to the primary database</p>

	<div class="create-form">
		{#if error}
			<div class="create-error">{error}</div>
		{/if}

		{#if !isDevMode}
			<div class="readonly-banner">
				Creating tables requires dev mode. Start <code>pnpm dev</code> to enable schema edits.
			</div>
		{/if}

		<div class="create-section">
			<div class="create-row">
				<div class="create-field">
					<Input label="Table Name" bind:value={tableName} placeholder="my_table" />
				</div>
			</div>
		</div>

		<div class="create-section">
			<div class="auto-fields-info">
				Auto-managed fields (id, createdAt, updatedAt) are automatically included.
			</div>

			<ColumnList
				fields={schema}
				readonly={!isDevMode}
				onaddclick={openAddColumn}
				oneditclick={openEditColumn}
				ondeleteclick={handleFieldDelete}
			/>
		</div>

		<div class="create-actions">
			<a href="{base}/database/tables">
				<Button variant="secondary">Cancel</Button>
			</a>
			<Button variant="primary" loading={saving} disabled={!isDevMode} onclick={handleCreate}>
				Create Table
			</Button>
		</div>
	</div>

	<SchemaFieldEditor
		bind:open={editorOpen}
		mode={editorMode}
		columnName={editorColumn}
		field={editorField}
		existingColumns={Object.keys(schema)}
		onsave={handleFieldSave}
	/>
</div>

<style>
	.create-page {
		max-width: 800px;
	}

	.create-title {
		margin: 0;
		font-size: 20px;
		font-weight: 600;
	}

	.create-desc {
		margin: var(--space-1) 0 var(--space-5);
		font-size: 13px;
		color: var(--color-text-secondary);
	}

	.create-form {
		display: flex;
		flex-direction: column;
		gap: var(--space-5);
	}

	.create-error {
		padding: var(--space-3) var(--space-4);
		background: #fee2e2;
		color: #991b1b;
		font-size: 13px;
		border-radius: var(--radius-md);
	}

	.readonly-banner {
		padding: var(--space-3) var(--space-4);
		background: #fef3c7;
		color: #92400e;
		font-size: 13px;
		line-height: 1.6;
		border-radius: var(--radius-md);
	}

	.readonly-banner code {
		font-family: var(--font-mono);
	}

	.create-section {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}

	.create-row {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: var(--space-4);
	}

	.create-field {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
	}



	.auto-fields-info {
		padding: var(--space-3) var(--space-4);
		background: #eff6ff;
		color: #1e40af;
		font-size: 13px;
		border-radius: var(--radius-md);
	}

	.create-actions {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: var(--space-3);
		padding-top: var(--space-4);
		border-top: 1px solid var(--color-border);
	}
</style>
