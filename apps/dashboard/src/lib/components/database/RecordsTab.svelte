<script lang="ts">
	import { untrack } from 'svelte';
	import { base } from '#lib/app-base';
	import { api } from '#lib/api';
	import { describeActionError } from '#lib/error-messages';
	import {
		DATABASE_TABLES_OPERATIONS,
		schemaStore,
		type AdminActionConfig,
		type AdminColumnConfig,
		type AdminFilterTuple,
		type AdminTableMenuItem,
		type AdminTableOperations,
	} from '#lib/stores/schema';
	import { toastSuccess, toastError } from '#lib/stores/toast.svelte';
	import type { SchemaField, FkReference } from '#lib/constants';
	import { AUTO_FIELDS } from '#lib/constants';
	import { buildAdminRecordsPath, buildTableHref } from '#lib/database-target';
	import Button from '#lib/components/ui/Button.svelte';
	import Modal from '#lib/components/ui/Modal.svelte';
	import DataGrid, { type GridColumn } from '#lib/components/ui/DataGrid.svelte';
	import ActionRunModal from '#lib/components/database/ActionRunModal.svelte';
	import { executeOrOpenAdminAction } from '#lib/components/database/action-runner';
	import { buildRecordsQuery } from '#lib/components/database/records-query';
	import AdminExtensionMount from '#lib/components/extensions/AdminExtensionMount.svelte';
	import RowDetailPanel from '#lib/components/ui/RowDetailPanel.svelte';
	import { downloadBlob } from '#lib/download';
	import { generateCSV, parseCSV } from '#lib/csv';
	import { tr, tt } from '#lib/i18n';

	let {
		tableName,
		initialSearch = '',
		preferMenu,
		menuItem,
		refreshSignal = 0,
	}: {
		tableName: string;
		initialSearch?: string;
		preferMenu?: ReadonlyArray<{ kind?: string; id?: string; table?: string }>;
		menuItem?: AdminTableMenuItem;
		refreshSignal?: number;
	} = $props();

	// ── State ────────────────────────────────────────────
	let loading = $state(true);
	let records = $state<Record<string, unknown>[]>([]);
	let fields = $state<Record<string, SchemaField>>({});
	let totalCount = $state(0);

	// Pagination / search / views / filters
	let pageNum = $state(1);
	let pageSize = $state(20);
	let search = $state('');
	let searchInput = $state('');
	let sortKey = $state('');
	let sortDir = $state<'asc' | 'desc'>('asc');
	let activeViewId = $state<string | null>(null);
	let filterValues = $state<Record<string, string>>({});

	// DataGrid ref for duplicate
	let gridRef = $state<{ openCreateWithValues: (initial: Record<string, string>) => void } | null>(null);

	// Row Detail
	let detailRow = $state<Record<string, unknown> | null>(null);
	let detailOpen = $state(false);

	// Action modal
	let actionModalOpen = $state(false);
	let activeAction = $state<AdminActionConfig | null>(null);
	let activeActionRows = $state<Record<string, unknown>[]>([]);

	// CSV Import
	let csvModalOpen = $state(false);
	let csvFile = $state<File | null>(null);
	let csvPreviewHeaders = $state<string[]>([]);
	let csvPreviewRows = $state<string[][]>([]);
	let csvMapping = $state<Record<string, string>>({});
	let csvImporting = $state(false);
	let csvError = $state('');

	// ── Derived ──────────────────────────────────────────
	let ops = $derived<AdminTableOperations>(menuItem?.operations ?? DATABASE_TABLES_OPERATIONS);
	let menuId = $derived(menuItem ? (menuItem.id || menuItem.table) : undefined);
	let rowActions = $derived<AdminActionConfig[]>(
		(menuItem?.actions ?? []).filter((action) => action.scope === 'row'),
	);
	let bulkActions = $derived<AdminActionConfig[]>(
		(menuItem?.actions ?? []).filter((action) => action.scope === 'bulk'),
	);
	let fieldFilters = $derived(menuItem?.filters ?? []);
	let presetViews = $derived(menuItem?.views ?? []);
	let activeView = $derived(presetViews.find((view) => view.id === activeViewId) ?? null);
	let hasActiveFilters = $derived(
		Object.values(filterValues).some((value) => value.trim() !== ''),
	);

	let editableFields = $derived.by(() => {
		const readonlySet = new Set(
			(menuItem?.columns ?? []).filter((col) => col.readonly).map((col) => col.field),
		);
		return Object.entries(fields).filter(
			([name]) => !AUTO_FIELDS.includes(name as typeof AUTO_FIELDS[number]) && !readonlySet.has(name),
		);
	});

	function getFilterKey(filterCfg: { field: string; operator: string }, index: number): string {
		return `${filterCfg.field}:${filterCfg.operator}:${index}`;
	}

	function toDateTimeLocalValue(value: string): string {
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return value;
		const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
		return localDate.toISOString().slice(0, 16);
	}

	let gridColumns = $derived.by<GridColumn[]>(() => {
		const configuredColumns = menuItem?.columns ?? [];
		const configByField = new Map<string, AdminColumnConfig>();
		for (const col of configuredColumns) {
			configByField.set(col.field, col);
		}

		const orderedNames: string[] = [];
		const seen = new Set<string>();
		for (const col of configuredColumns) {
			if (!seen.has(col.field)) {
				orderedNames.push(col.field);
				seen.add(col.field);
			}
		}
		for (const name of Object.keys(fields)) {
			if (!seen.has(name)) {
				orderedNames.push(name);
				seen.add(name);
			}
		}

		return orderedNames.map((name) => {
			const field = fields[name];
			const colCfg = configByField.get(name);
			const isAuto = AUTO_FIELDS.includes(name as typeof AUTO_FIELDS[number]);
			const isVirtual = !field;

			let type: GridColumn['type'] = 'text';
			if (field?.type === 'number' || field?.type === 'integer' || field?.type === 'float') type = 'number';
			else if (field?.type === 'boolean') type = 'boolean';
			else if (field?.type === 'json') type = 'json';
			else if (field?.type === 'datetime' || field?.type === 'date') type = 'datetime';
			else if (field?.enum && field.enum.length > 0) type = 'enum';

			// FK navigation
			let linkFn: ((value: unknown) => string | null) | undefined;
			if (field?.references) {
				const ref = field.references;
				const targetTable = typeof ref === 'string' ? ref : (ref as FkReference).table;
				linkFn = (value: unknown) => {
					if (value == null || value === '') return null;
					return buildTableHref(base, targetTable, {
						search: String(value),
						preferMenu,
					});
				};
			}

			const defaultHidden =
				colCfg?.hidden !== undefined
					? colCfg.hidden
					: Boolean(menuItem?.hideUnspecifiedColumns) && !colCfg && name !== 'id';

			return {
				key: name,
				label: colCfg?.label ? $tt(colCfg.label) : name,
				type,
				editable: !isAuto && !isVirtual && name !== 'id' && !colCfg?.readonly,
				width: colCfg?.width ?? (name === 'id' ? 280 : type === 'json' ? 200 : 150),
				enumValues: field?.enum,
				format: colCfg?.format,
				badgeColors: colCfg?.badgeColors,
				currency: colCfg?.currency,
				widget: colCfg?.widget,
				placeholder: colCfg?.placeholder ? $tt(colCfg.placeholder) : undefined,
				helpText: colCfg?.helpText ? $tt(colCfg.helpText) : undefined,
				hideInForm: colCfg?.hideInForm,
				defaultHidden,
				linkFn,
			};
		});
	});

	// ── Data loading ─────────────────────────────────────
	function buildRecordPath(rowId?: string): string {
		const path = rowId
			? `data/tables/${encodeURIComponent(tableName)}/records/${encodeURIComponent(rowId)}`
			: `data/tables/${encodeURIComponent(tableName)}/records`;
		return menuId ? `${path}?menu=${encodeURIComponent(menuId)}` : path;
	}

	function buildImportPath(): string {
		const path = `data/tables/${encodeURIComponent(tableName)}/import`;
		return menuId ? `${path}?menu=${encodeURIComponent(menuId)}` : path;
	}

	function buildActiveFilters(): AdminFilterTuple[] {
		const combined: AdminFilterTuple[] = [];
		if (activeView?.filter) {
			combined.push(...activeView.filter);
		}
		for (const [idx, filterCfg] of fieldFilters.entries()) {
			const raw = (filterValues[getFilterKey(filterCfg, idx)] ?? '').trim();
			if (raw === '') continue;
			if (filterCfg.type === 'select') {
				const matchedOpt = (filterCfg.options ?? []).find((opt) => String(opt.value) === raw);
				combined.push([filterCfg.field, filterCfg.operator, matchedOpt ? matchedOpt.value : raw]);
			} else if (filterCfg.type === 'boolean') {
				combined.push([filterCfg.field, filterCfg.operator, raw === 'true']);
			} else if (filterCfg.type === 'number') {
				const num = Number(raw);
				if (Number.isFinite(num)) {
					combined.push([filterCfg.field, filterCfg.operator, num]);
				}
			} else {
				combined.push([filterCfg.field, filterCfg.operator, raw]);
			}
		}
		return combined;
	}

	let latestLoadRequest = 0;

	async function loadRecords() {
		const requestId = ++latestLoadRequest;
		loading = true;
		try {
			const offset = (pageNum - 1) * pageSize;
			const query = buildRecordsQuery({
				limit: pageSize,
				offset,
				search,
				sortKey,
				sortDir,
				includeTotal: true,
				filters: buildActiveFilters(),
				menuId,
			});

			const res = await api.fetch<{ items: Record<string, unknown>[]; total: number | null }>(
				buildAdminRecordsPath(tableName, {
					params: new URLSearchParams(query),
				})
			);
			// A newer load has superseded this one — drop the stale response.
			if (requestId !== latestLoadRequest) return;
			const nextRecords = res.items;
			records = nextRecords;
			totalCount = typeof res.total === 'number' ? res.total : records.length;
			if (detailOpen && detailRow) {
				const refreshedDetail = nextRecords.find((candidate) => String(candidate.id) === String(detailRow?.id));
				if (refreshedDetail) {
					detailRow = refreshedDetail;
				}
			}
		} catch (err) {
			if (requestId !== latestLoadRequest) return;
			toastError(describeActionError(err, $tr('records.loadFailed')));
			records = [];
		} finally {
			if (requestId === latestLoadRequest) {
				loading = false;
			}
		}
	}

	// Keep schema field definitions synchronized without resetting filters/pagination.
	$effect(() => {
		const table = tableName ? $schemaStore.schema[tableName] : undefined;
		fields = table ? (table.fields as Record<string, SchemaField>) : {};
	});

	// Reload and reset local view state only when tableName, menuId, or initialSearch changes.
	let lastContextKey = '';
	$effect(() => {
		const currentTableName = tableName;
		const currentMenuId = menuId ?? '';
		const currentInitialSearch = initialSearch;
		const contextKey = `${currentTableName}\0${currentMenuId}\0${currentInitialSearch}`;
		if (!currentTableName || contextKey === lastContextKey) return;
		lastContextKey = contextKey;

		detailOpen = false;
		detailRow = null;
		actionModalOpen = false;
		activeAction = null;
		activeActionRows = [];
		pageNum = 1;
		pageSize = menuItem?.pageSize ?? 20;
		search = currentInitialSearch;
		searchInput = currentInitialSearch;
		const initialView = menuItem?.views?.[0] ?? null;
		activeViewId = initialView?.id ?? null;
		filterValues = {};
		const initialSort = initialView?.sort ?? menuItem?.defaultSort;
		sortKey = initialSort?.field ?? '';
		sortDir = initialSort?.direction ?? 'asc';
		// Use untrack to prevent loadRecords' reactive reads (sortKey, pageSize, etc.)
		// from becoming dependencies of this effect
		untrack(() => loadRecords());
	});

	let lastRefreshSignal = 0;
	$effect(() => {
		const nextSignal = refreshSignal;
		if (nextSignal > 0 && nextSignal !== lastRefreshSignal) {
			lastRefreshSignal = nextSignal;
			untrack(() => loadRecords());
		}
	});

	// ── Search / Views / Filters ─────────────────────────
	function handleSearch() {
		search = searchInput;
		pageNum = 1;
		loadRecords();
	}

	function clearSearch() {
		searchInput = '';
		search = '';
		pageNum = 1;
		loadRecords();
	}

	function selectView(viewId: string | null) {
		activeViewId = viewId;
		pageNum = 1;
		const view = presetViews.find((item) => item.id === viewId);
		const nextSort = view?.sort ?? menuItem?.defaultSort;
		sortKey = nextSort?.field ?? '';
		sortDir = nextSort?.direction ?? 'asc';
		loadRecords();
	}

	function updateFilterValue(fieldName: string, value: string) {
		filterValues = { ...filterValues, [fieldName]: value };
		pageNum = 1;
		loadRecords();
	}

	function clearFilters() {
		filterValues = {};
		pageNum = 1;
		loadRecords();
	}

	// ── Export ───────────────────────────────────────────
	function getSanitizedExportRecords(): Record<string, unknown>[] {
		const maskedKeys = gridColumns.filter((col) => col.format === 'masked').map((col) => col.key);
		if (maskedKeys.length === 0) return records;
		const maskedLabel = $tr('records.maskedValue');
		return records.map((row) => {
			const clone: Record<string, unknown> = { ...row };
			for (const key of maskedKeys) {
				if (clone[key] !== null && clone[key] !== undefined) {
					clone[key] = maskedLabel;
				}
			}
			return clone;
		});
	}

	function exportCsv() {
		const columns = gridColumns.map((col) => col.key);
		const csv = generateCSV(columns, getSanitizedExportRecords());
		downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8;' }), `${tableName}.csv`);
	}

	function exportJson() {
		const json = JSON.stringify(getSanitizedExportRecords(), null, 2);
		downloadBlob(new Blob([json], { type: 'application/json;charset=utf-8;' }), `${tableName}.json`);
	}

	// ── Actions ──────────────────────────────────────────
	function handleActionClick(action: AdminActionConfig, rows: Record<string, unknown>[]) {
		const targetMenuId = menuId ?? tableName;
		void executeOrOpenAdminAction({
			menuId: targetMenuId,
			action,
			rows,
			openModal: (nextAction, nextRows) => {
				activeAction = nextAction;
				activeActionRows = nextRows;
				actionModalOpen = true;
			},
			onComplete: () => loadRecords(),
		});
	}

	// ── DataGrid callbacks ───────────────────────────────
	async function handleSave(rowId: string, changes: Record<string, unknown>) {
		await api.fetch(buildRecordPath(rowId), {
			method: 'PUT',
			body: changes,
		});
		if (detailRow && String(detailRow.id) === rowId) {
			detailRow = {
				...detailRow,
				...changes,
			};
		}
		toastSuccess($tr('records.updateSuccess'));
		await loadRecords();
	}

	async function handleDelete(rowIds: string[]) {
		const results = await Promise.allSettled(
			rowIds.map((id) => api.fetch(buildRecordPath(id), { method: 'DELETE' })),
		);
		const succeeded = results.filter((r) => r.status === 'fulfilled').length;
		const failedResults = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

		if (succeeded === 0 && failedResults.length > 0) {
			throw failedResults[0].reason;
		}
		if (failedResults.length > 0) {
			toastError($tr(succeeded === 1 ? 'records.deletedPartialOne' : 'records.deletedPartial', { succeeded, failed: failedResults.length }));
		} else {
			toastSuccess($tr(succeeded === 1 ? 'records.deletedCountOne' : 'records.deletedCount', { count: succeeded }));
		}
		await loadRecords();
	}

	async function handleCreate(data: Record<string, unknown>) {
		const params = menuId ? new URLSearchParams({ menu: menuId }) : undefined;
		await api.fetch(buildAdminRecordsPath(tableName, { params }), {
			method: 'POST',
			body: data,
		});
		toastSuccess($tr('records.createSuccess'));
		await loadRecords();
	}

	function handleDuplicate(row: Record<string, unknown>) {
		const initial: Record<string, string> = {};
		for (const col of gridColumns) {
			if (
				col.key === 'id'
				|| AUTO_FIELDS.includes(col.key as typeof AUTO_FIELDS[number])
				|| col.editable === false
				|| col.hideInForm
				|| col.format === 'masked'
			) {
				continue;
			}
			const val = row[col.key];
			if (val === undefined || val === null) continue;
			if (col.type === 'datetime' && typeof val === 'string') {
				initial[col.key] = toDateTimeLocalValue(val);
			} else if (typeof val === 'object') {
				initial[col.key] = JSON.stringify(val, null, 2);
			} else {
				initial[col.key] = String(val);
			}
		}
		gridRef?.openCreateWithValues(initial);
	}

	function handlePageChange(p: number) {
		pageNum = p;
		loadRecords();
	}

	function handlePageSizeChange(size: number) {
		pageSize = size;
		pageNum = 1;
		loadRecords();
	}

	function handleSort(key: string, dir: 'asc' | 'desc') {
		sortKey = key;
		sortDir = dir;
		loadRecords();
	}

	function handleRowInspect(row: Record<string, unknown>) {
		detailRow = row;
		detailOpen = true;
	}

	// ── CSV Import ───────────────────────────────────────
	function openCsvImport() {
		csvFile = null;
		csvPreviewHeaders = [];
		csvPreviewRows = [];
		csvMapping = {};
		csvError = '';
		csvModalOpen = true;
	}

	async function handleCsvFile(e: Event) {
		const input = e.target as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;

		csvFile = file;
		csvError = '';

		try {
			const text = await file.text();
			const parsed = parseCSV(text);
			csvPreviewHeaders = parsed.headers;
			csvPreviewRows = parsed.rows.slice(0, 5);

			const mapping: Record<string, string> = {};
			for (const header of parsed.headers) {
				const normalizedHeader = header.toLowerCase().trim();
				for (const [fieldName] of editableFields) {
					if (fieldName.toLowerCase() === normalizedHeader) {
						mapping[header] = fieldName;
						break;
					}
				}
			}
			csvMapping = mapping;
		} catch {
			csvError = $tr('records.csvParseFailed');
		}
	}

	async function executeCsvImport() {
		if (!csvFile) return;
		csvImporting = true;
		csvError = '';

		try {
			const text = await csvFile.text();
			const parsed = parseCSV(text);

			const importRecords: Record<string, unknown>[] = [];
			for (let ri = 0; ri < parsed.rows.length; ri++) {
				const row = parsed.rows[ri];
				const record: Record<string, unknown> = {};
				for (let ci = 0; ci < parsed.headers.length; ci++) {
					const csvHeader = parsed.headers[ci];
					const fieldName = csvMapping[csvHeader];
					if (!fieldName) continue;

					const val = row[ci];
					if (val === '' || val === undefined) continue;

					const fieldDef = fields[fieldName];
					if (fieldDef?.type === 'number' || fieldDef?.type === 'integer' || fieldDef?.type === 'float') {
						const num = Number(val);
						if (!Number.isFinite(num)) {
							csvError = $tr('records.csvInvalidNumber', { row: ri + 1, field: fieldName, value: val });
							return;
						}
						record[fieldName] = num;
					} else if (fieldDef?.type === 'boolean') {
						const normalized = val.trim().toLowerCase();
						if (normalized === 'true' || normalized === '1') {
							record[fieldName] = true;
						} else if (normalized === 'false' || normalized === '0') {
							record[fieldName] = false;
						} else {
							csvError = $tr('records.csvInvalidBoolean', { row: ri + 1, field: fieldName, value: val });
							return;
						}
					} else if (fieldDef?.type === 'json') {
						try {
							record[fieldName] = JSON.parse(val);
						} catch {
							csvError = $tr('records.csvInvalidJson', { row: ri + 1, field: fieldName, value: val });
							return;
						}
					} else {
						record[fieldName] = val;
					}
				}
				if (Object.keys(record).length > 0) {
					importRecords.push(record);
				}
			}

			if (importRecords.length === 0) {
				csvError = $tr('records.csvNoValid');
				return;
			}

			const res = await api.fetch<{ imported: number; errors: { row: number; message: string }[] }>(
				buildImportPath(), {
				method: 'POST',
				body: { records: importRecords, mode: 'create' },
			});

			if (res.errors && res.errors.length > 0) {
				toastError($tr('records.csvImportedErrors', { count: res.imported, errors: res.errors.length }));
			} else {
				toastSuccess($tr('records.csvImported', { count: res.imported }));
			}

			csvModalOpen = false;
			await loadRecords();
		} catch (err) {
			csvError = describeActionError(err, $tr('records.importFailed'));
		} finally {
			csvImporting = false;
		}
	}
</script>

<div class="records-tab">
	{#if presetViews.length > 0}
		<div class="view-tabs" role="tablist" aria-label={$tr('records.presetViews')}>
			<button
				type="button"
				role="tab"
				aria-selected={activeViewId === null}
				class="view-tab"
				class:view-tab--active={activeViewId === null}
				onclick={() => selectView(null)}
			>
				{$tr('records.allView')}
			</button>
			{#each presetViews as view (view.id)}
				<button
					type="button"
					role="tab"
					aria-selected={activeViewId === view.id}
					class="view-tab"
					class:view-tab--active={activeViewId === view.id}
					onclick={() => selectView(view.id)}
				>
					{$tt(view.label)}
				</button>
			{/each}
		</div>
	{/if}

	<div class="toolbar">
		<form class="search-bar" onsubmit={(e) => { e.preventDefault(); handleSearch(); }}>
			<input
				class="search-input"
				type="text"
				placeholder={$tr('records.searchPlaceholder')}
				bind:value={searchInput}
			/>
			<Button variant="secondary" size="sm" type="submit">{$tr('common.search')}</Button>
			{#if search}
				<Button variant="ghost" size="sm" onclick={clearSearch}>{$tr('common.clear')}</Button>
			{/if}
		</form>
		<div class="toolbar__right">
			<div class="toolbar__meta">
				{$tr(totalCount === 1 ? 'records.countLabelOne' : 'records.countLabel', { count: totalCount })}
			</div>
			{#if ops.export}
				<Button variant="ghost" size="sm" onclick={exportCsv}>{$tr('records.exportCsv')}</Button>
				<Button variant="ghost" size="sm" onclick={exportJson}>{$tr('records.exportJson')}</Button>
			{/if}
			{#if ops.import}
				<Button variant="ghost" size="sm" onclick={openCsvImport}>{$tr('records.importCsv')}</Button>
			{/if}
		</div>
	</div>

	{#if fieldFilters.length > 0}
		<div class="filters-bar">
			{#each fieldFilters as filterCfg, idx (getFilterKey(filterCfg, idx))}
				{@const filterKey = getFilterKey(filterCfg, idx)}
				<label class="filter-item">
					<span class="filter-item__label">{$tt(filterCfg.label)}</span>
					{#if filterCfg.type === 'select'}
						<select
							class="filter-input"
							value={filterValues[filterKey] ?? ''}
							onchange={(e) => updateFilterValue(filterKey, e.currentTarget.value)}
						>
							<option value="">{$tr('common.all')}</option>
							{#each filterCfg.options ?? [] as option (String(option.value))}
								<option value={String(option.value)}>{$tt(option.label)}</option>
							{/each}
						</select>
					{:else if filterCfg.type === 'boolean'}
						<select
							class="filter-input"
							value={filterValues[filterKey] ?? ''}
							onchange={(e) => updateFilterValue(filterKey, e.currentTarget.value)}
						>
							<option value="">{$tr('common.all')}</option>
							<option value="true">{$tr('records.boolTrueLabel')}</option>
							<option value="false">{$tr('records.boolFalseLabel')}</option>
						</select>
					{:else}
						<input
							class="filter-input"
							type={filterCfg.type === 'number' ? 'number' : 'text'}
							placeholder={$tt(filterCfg.label)}
							value={filterValues[filterKey] ?? ''}
							onchange={(e) => updateFilterValue(filterKey, e.currentTarget.value)}
						/>
					{/if}
				</label>
			{/each}
			{#if hasActiveFilters}
				<Button variant="ghost" size="sm" onclick={clearFilters}>{$tr('records.resetFilters')}</Button>
			{/if}
		</div>
	{/if}

	<DataGrid
		bind:this={gridRef}
		columns={gridColumns}
		rows={records}
		{tableName}
		storageKey={menuId ? `menu_${menuId}` : tableName}
		selectionResetKey={`${tableName}\0${menuId ?? ''}\0${activeViewId ?? ''}\0${search}\0${JSON.stringify(filterValues)}\0${sortKey}\0${sortDir}\0${pageNum}\0${pageSize}`}
		canCreate={ops.create}
		canUpdate={ops.update}
		canDelete={ops.delete}
		{rowActions}
		{bulkActions}
		onRunAction={handleActionClick}
		{loading}
		{totalCount}
		page={pageNum}
		{pageSize}
		emptyMessage={search || hasActiveFilters || activeView ? $tr('records.noMatchFilters') : $tr('records.emptyTable')}
		onSave={ops.update ? handleSave : undefined}
		onDelete={ops.delete ? handleDelete : undefined}
		onCreate={ops.create ? handleCreate : undefined}
		onDuplicate={ops.duplicate && ops.create ? handleDuplicate : undefined}
		onPageChange={handlePageChange}
		onPageSizeChange={handlePageSizeChange}
		onSort={handleSort}
		onRowInspect={handleRowInspect}
	/>

<!-- CSV Import Modal -->
{#if ops.import}
	<Modal bind:open={csvModalOpen} title={$tr('records.importCsv')}>
		<div class="csv-import">
			{#if csvError}
				<div class="csv-error">{csvError}</div>
			{/if}

			<div class="csv-upload">
				<label class="csv-upload-label">
					<span>{$tr('records.csvChooseFile')}</span>
					<input type="file" accept=".csv,text/csv" onchange={handleCsvFile} class="csv-file-input" />
				</label>
				{#if csvFile}
					<span class="csv-filename">{csvFile.name}</span>
				{/if}
			</div>

			{#if csvPreviewHeaders.length > 0}
				<div class="csv-section">
					<h4 class="csv-section-title">{$tr('records.csvMapping')}</h4>
					<div class="csv-mappings">
						{#each csvPreviewHeaders as header}
							<div class="csv-map-row">
								<span class="csv-map-from">{header}</span>
								<span class="csv-map-arrow">&rarr;</span>
								<select class="csv-map-select" bind:value={csvMapping[header]}>
									<option value="">{$tr('records.csvSkip')}</option>
									{#each editableFields as [name]}
										<option value={name}>{name}</option>
									{/each}
								</select>
							</div>
						{/each}
					</div>
				</div>

				<div class="csv-section">
					<h4 class="csv-section-title">{$tr('records.csvPreview')}</h4>
					<div class="csv-preview-wrap">
						<table class="csv-preview-table">
							<thead>
								<tr>
									{#each csvPreviewHeaders as header}
										<th class="csv-preview-th">{header}</th>
									{/each}
								</tr>
							</thead>
							<tbody>
								{#each csvPreviewRows as row}
									<tr>
										{#each row as cell}
											<td class="csv-preview-td">{cell}</td>
										{/each}
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				</div>
			{/if}
		</div>

		{#snippet footer()}
			<Button variant="secondary" onclick={() => (csvModalOpen = false)}>{$tr('common.cancel')}</Button>
			<Button
				variant="primary"
				disabled={!csvFile || csvPreviewHeaders.length === 0}
				loading={csvImporting}
				onclick={executeCsvImport}
			>
				{$tr('common.import')}
			</Button>
		{/snippet}
	</Modal>
{/if}

<RowDetailPanel
	bind:open={detailOpen}
	row={detailRow}
	columns={gridColumns}
	onSave={ops.update ? handleSave : undefined}
	{rowActions}
	onRunAction={(action, row) => handleActionClick(action, [row])}
	onClose={() => { detailOpen = false; }}
>
	{#snippet footerSlot()}
		{#if menuItem?.slots?.detailFooter}
			<AdminExtensionMount
				mount={menuItem.slots.detailFooter}
				context={{ table: tableName, menuId: menuId ?? tableName, row: detailRow }}
				onRefresh={loadRecords}
				minHeight="80px"
			/>
		{/if}
	{/snippet}
</RowDetailPanel>

<ActionRunModal
	bind:open={actionModalOpen}
	menuId={menuId ?? tableName}
	action={activeAction}
	targetRows={activeActionRows}
	onComplete={loadRecords}
/>
</div>

<style>
	.records-tab {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}

	.view-tabs {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
	}

	.view-tab {
		padding: 5px 12px;
		font-size: 12px;
		font-weight: 500;
		font-family: inherit;
		color: var(--color-text-secondary);
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: 999px;
		cursor: pointer;
	}

	.view-tab:hover {
		color: var(--color-text);
	}

	.view-tab--active {
		color: var(--color-primary);
		border-color: var(--color-primary);
		background: color-mix(in srgb, var(--color-primary) 10%, transparent);
	}

	.toolbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		flex-wrap: wrap;
	}

	.search-bar {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}

	.search-input {
		padding: var(--space-2) var(--space-3);
		font-size: 13px;
		font-family: inherit;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-bg);
		color: var(--color-text);
		outline: none;
		min-width: 200px;
	}

	.search-input:focus { border-color: var(--color-primary); }

	.toolbar__right {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		flex-wrap: wrap;
	}

	.toolbar__meta {
		font-size: 12px;
		color: var(--color-text-tertiary);
	}

	.filters-bar {
		display: flex;
		align-items: flex-end;
		gap: var(--space-3);
		flex-wrap: wrap;
		padding: var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-bg-secondary);
	}

	.filter-item {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.filter-item__label {
		font-size: 11px;
		font-weight: 600;
		color: var(--color-text-secondary);
	}

	.filter-input {
		padding: 5px 8px;
		font-size: 12px;
		font-family: inherit;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		background: var(--color-bg);
		color: var(--color-text);
		min-width: 140px;
	}

	/* ── CSV Import ────────────────── */
	.csv-import { display: flex; flex-direction: column; gap: var(--space-4); }
	.csv-error { padding: var(--space-3); background: #fee2e2; color: #991b1b; font-size: 13px; border-radius: var(--radius-md); }
	.csv-upload { display: flex; align-items: center; gap: var(--space-3); }
	.csv-upload-label { display: inline-flex; align-items: center; padding: var(--space-2) var(--space-3); font-size: 13px; border: 1px solid var(--color-border); border-radius: var(--radius-md); cursor: pointer; background: var(--color-bg-secondary); color: var(--color-text); }
	.csv-upload-label:hover { background: var(--color-bg-tertiary); }
	.csv-file-input { display: none; }
	.csv-filename { font-size: 12px; color: var(--color-text-secondary); font-family: var(--font-mono); }
	.csv-section { display: flex; flex-direction: column; gap: var(--space-2); }
	.csv-section-title { margin: 0; font-size: 13px; font-weight: 600; }
	.csv-mappings { display: flex; flex-direction: column; gap: var(--space-2); }
	.csv-map-row { display: flex; align-items: center; gap: var(--space-2); }
	.csv-map-from { min-width: 120px; font-size: 12px; font-family: var(--font-mono); color: var(--color-text-secondary); }
	.csv-map-arrow { font-size: 12px; color: var(--color-text-tertiary); }
	.csv-map-select { padding: var(--space-1) var(--space-2); font-size: 12px; border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-bg); color: var(--color-text); min-width: 140px; }
	.csv-preview-wrap { overflow-x: auto; border: 1px solid var(--color-border); border-radius: var(--radius-md); }
	.csv-preview-table { width: 100%; border-collapse: collapse; font-size: 12px; }
	.csv-preview-th { padding: var(--space-1) var(--space-2); text-align: left; font-weight: 600; font-family: var(--font-mono); font-size: 11px; background: var(--color-bg-secondary); border-bottom: 1px solid var(--color-border); white-space: nowrap; }
	.csv-preview-td { padding: var(--space-1) var(--space-2); border-bottom: 1px solid var(--color-border); font-family: var(--font-mono); font-size: 11px; max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
