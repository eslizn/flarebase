<script lang="ts">
	import { onMount } from 'svelte';
	import { api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { toastSuccess, toastError, toastInfo, toastWarning } from '$lib/stores/toast.svelte';
	import { downloadBlob } from '$lib/download';
	import PageShell from '$lib/components/layout/PageShell.svelte';
	import { backupDocs } from '$lib/docs-links';
	import Button from '$lib/components/ui/Button.svelte';
	import Badge from '$lib/components/ui/Badge.svelte';
	import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';

	interface DOInfo {
		doName: string;
		type: string;
		namespace: string;
	}

	type TableDump = Record<string, Array<Record<string, unknown>>>;
	type DurableObjectDump =
		| { doName: string; type: 'auth' | 'database'; tables: TableDump }
		| { doName: string; error: string };

	interface DashboardBackup {
		timestamp?: string;
		dos: DurableObjectDump[];
		d1?: { tables: TableDump };
		d1Failed?: boolean;
	}

	function isRecord(value: unknown): value is Record<string, unknown> {
		return !!value && typeof value === 'object' && !Array.isArray(value);
	}

	function isTableDump(value: unknown): value is TableDump {
		return isRecord(value) && Object.values(value).every(
			(rows) => Array.isArray(rows) && rows.every(isRecord),
		);
	}

	function isDurableObjectDump(value: unknown): value is DurableObjectDump {
		return isRecord(value) && typeof value.doName === 'string' && !!value.doName
			&& (typeof value.error === 'string'
				|| ((value.type === 'database' || value.type === 'auth') && isTableDump(value.tables)));
	}

	function parseDashboardBackup(value: unknown): DashboardBackup | null {
		if (!isRecord(value)) return null;
		const timestamp = typeof value.timestamp === 'string' ? value.timestamp : undefined;
		if (value.type === 'd1' && isTableDump(value.tables)) {
			return { timestamp, dos: [], d1: { tables: value.tables } };
		}
		const dos = value.dos ?? [];
		if (!Array.isArray(dos) || !dos.every(isDurableObjectDump)) return null;
		const d1 = isRecord(value.d1) && isTableDump(value.d1.tables)
			? { tables: value.d1.tables }
			: undefined;
		// Older partial exports contain an empty D1 placeholder.
		if (value.d1 !== undefined && !d1 && (!isRecord(value.d1) || Object.keys(value.d1).length > 0)) {
			return null;
		}
		if (!d1 && !dos.some((dump) => 'tables' in dump)) return null;
		return { timestamp, dos, d1, d1Failed: value.d1 !== undefined && !d1 };
	}

	let loading = $state(true);
	let dos = $state<DOInfo[] | null>(null);
	let dumpingAll = $state(false);
	let dumpingD1 = $state(false);

	// Restore
	let restoreFile = $state<File | null>(null);
	let restoreData = $state<DashboardBackup | null>(null);
	let restoring = $state(false);
	let restoreConfirmOpen = $state(false);

	onMount(async () => {
		try {
			const res = await api.fetch<{ dos: DOInfo[] }>('data/backup/list-dos', { method: 'POST' });
			dos = res.dos;
		} catch (err) {
			toastError(describeActionError(err, 'Failed to load the backup Durable Object list.'));
		} finally {
			loading = false;
		}
	});

	async function dumpAll() {
		if (!dos) return;
		dumpingAll = true;
		try {
			const backup: Record<string, unknown> = { version: 1, timestamp: new Date().toISOString(), dos: [] };
			const doDumps: Array<Record<string, unknown>> = [];
			let failed = 0;

			for (const doInfo of dos) {
				try {
					const data = await api.fetch<Record<string, unknown>>('data/backup/dump-do', {
						method: 'POST',
						body: { doName: doInfo.doName, type: doInfo.type },
					});
					doDumps.push(data);
				} catch {
					failed++;
					doDumps.push({ doName: doInfo.doName, type: doInfo.type, error: 'Failed to dump' });
				}
			}

			// D1 dump
			let d1Data: Record<string, unknown> = {};
			try {
				d1Data = await api.fetch<Record<string, unknown>>('data/backup/dump-d1', { method: 'POST' });
			} catch {
				failed++;
			}

			backup.dos = doDumps;
			backup.d1 = d1Data;

			// Download JSON
			const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
			downloadBlob(blob, `flarebase-backup-${new Date().toISOString().slice(0, 10)}.json`);

			toastSuccess('Backup downloaded');
			if (failed) toastWarning(`Backup is incomplete. ${failed} component(s) failed to export.`);
		} catch (err) {
			toastError(describeActionError(err, 'Backup failed.'));
		} finally {
			dumpingAll = false;
		}
	}

	async function dumpD1Only() {
		dumpingD1 = true;
		try {
			const data = await api.fetch<Record<string, unknown>>('data/backup/dump-d1', { method: 'POST' });
			const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
			downloadBlob(blob, `flarebase-d1-backup-${new Date().toISOString().slice(0, 10)}.json`);
			toastSuccess('D1 backup downloaded');
		} catch (err) {
			toastError(describeActionError(err, 'D1 backup failed.'));
		} finally {
			dumpingD1 = false;
		}
	}

	async function handleRestoreFile(e: Event) {
		const input = e.target as HTMLInputElement;
		const file = input.files?.[0] ?? null;
		restoreFile = file;
		restoreData = null;
		restoreConfirmOpen = false;
		if (!file) return;
		try {
			const text = await file.text();
			if (restoreFile !== file) return;
			const backup = parseDashboardBackup(JSON.parse(text));
			if (!backup) throw new Error('Invalid dashboard backup.');
			restoreData = backup;
			toastInfo(`Backup loaded: ${file.name}`);
		} catch {
			if (restoreFile !== file) return;
			toastError('Invalid backup file. Please select a valid FlareBase JSON backup file.');
			restoreFile = null;
			restoreData = null;
		}
	}

	async function handleRestore() {
		restoreConfirmOpen = false;
		if (!restoreData || restoring) return;
		restoring = true;

		try {
			const backup = restoreData;
			let restoredCount = 0;
			const failures: string[] = [];
			if (backup.d1Failed) failures.push('D1: missing from backup');

			// Restore DOs
			for (const dump of backup.dos) {
				if ('error' in dump) {
					failures.push(`${dump.doName}: missing from backup`);
					continue;
				}
				try {
					await api.fetch('data/backup/restore-do', {
						method: 'POST',
						body: { doName: dump.doName, type: dump.type, tables: dump.tables },
					});
					restoredCount++;
				} catch (err) {
					failures.push(`${dump.doName}: ${describeActionError(err, 'Restore failed.')}`);
				}
			}

			// Restore D1
			if (backup.d1) {
				try {
					await api.fetch('data/backup/restore-d1', {
						method: 'POST',
						body: { tables: backup.d1.tables },
					});
					restoredCount++;
				} catch (err) {
					failures.push(`D1: ${describeActionError(err, 'Restore failed.')}`);
				}
			}

			if (failures.length > 0) {
				toastError(`Restored ${restoredCount} component(s). ${failures.length} failed or were skipped. ${failures[0]}`);
				return;
			}
			toastSuccess(`Restored ${restoredCount} components`);
			restoreFile = null;
			restoreData = null;
		} catch (err) {
			toastError(describeActionError(err, 'Restore failed.'));
		} finally {
			restoring = false;
		}
	}
</script>

<PageShell title="Backup & Restore" description="Create backups and restore data" docsHref={backupDocs}>
	<div class="backup-layout">
		<!-- Create Backup -->
		<div class="card">
			<div class="card__header"><h3 class="card__title">Create Backup</h3></div>
			<div class="card__body">
				<p class="card__desc">Download a full backup of all Durable Objects and Auth data.</p>

				{#if loading}
					<p class="card__loading">Loading DO list...</p>
				{:else}
					<div class="do-list">
						{#each dos ?? [] as doInfo (doInfo.doName)}
							<div class="do-item">
								<Badge variant={doInfo.type === 'auth' ? 'warning' : 'primary'} text={doInfo.type} />
								<span class="do-item__name">{doInfo.doName}</span>
							</div>
						{/each}
					</div>

					<div class="card__actions">
						<Button variant="primary" onclick={dumpAll} loading={dumpingAll} disabled={!dos}>
							Download Full Backup ({dos?.length ?? 0} DOs + D1)
						</Button>
						<Button variant="secondary" onclick={dumpD1Only} loading={dumpingD1}>
							D1 Only
						</Button>
					</div>
				{/if}
			</div>
		</div>

		<!-- Restore -->
		<div class="card">
			<div class="card__header"><h3 class="card__title">Restore from Backup</h3></div>
			<div class="card__body">
				<p class="card__desc">Upload a backup JSON file to restore. This will <strong>overwrite existing data</strong>.</p>

				<div class="restore-upload">
					<input type="file" accept=".json" onchange={handleRestoreFile} class="restore-input" disabled={restoring} />
				</div>

				{#if restoreData}
					<div class="restore-preview">
						<p class="restore-preview__label">Backup Contents:</p>
						<ul class="restore-preview__list">
							<li>DOs: {restoreData.dos.length} components</li>
							<li>D1: {restoreData.d1 ? 'Included' : 'Not included'}</li>
							<li>Timestamp: {String(restoreData.timestamp ?? 'Unknown')}</li>
						</ul>
					</div>

					<div class="card__actions">
						<Button variant="danger" onclick={() => (restoreConfirmOpen = true)} loading={restoring}>
							Restore Backup
						</Button>
					</div>
				{/if}
			</div>
		</div>
	</div>
</PageShell>

<ConfirmDialog
	bind:open={restoreConfirmOpen}
	title="Confirm Restore"
	message="This will overwrite existing data with the backup contents. This action cannot be undone. Are you sure?"
	confirmLabel="Restore"
	confirmVariant="danger"
	onconfirm={handleRestore}
/>

<style>
	.backup-layout {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}

	.card {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-bg);
	}

	.card__header {
		padding: var(--space-3) var(--space-4);
		border-bottom: 1px solid var(--color-border);
		background-color: var(--color-bg-secondary);
	}

	.card__title {
		margin: 0;
		font-size: 0.8125rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.03em;
	}

	.card__body {
		padding: var(--space-4);
	}

	.card__desc {
		margin: 0 0 var(--space-3);
		font-size: 0.875rem;
		color: var(--color-text-secondary);
	}

	.card__loading {
		color: var(--color-text-tertiary);
		font-size: 0.875rem;
	}

	.card__actions {
		display: flex;
		gap: var(--space-2);
		margin-top: var(--space-4);
	}

	.do-list {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
		margin-bottom: var(--space-3);
	}

	.do-item {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-1) var(--space-2);
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		font-size: 12px;
	}

	.do-item__name {
		font-family: var(--font-mono);
		font-size: 12px;
	}

	.restore-upload {
		margin-bottom: var(--space-3);
	}

	.restore-input {
		font-size: 13px;
	}

	.restore-preview {
		padding: var(--space-3);
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
	}

	.restore-preview__label {
		margin: 0 0 var(--space-2);
		font-size: 0.8125rem;
		font-weight: 500;
	}

	.restore-preview__list {
		margin: 0;
		padding-left: var(--space-4);
		font-size: 0.8125rem;
		color: var(--color-text-secondary);
	}
</style>
