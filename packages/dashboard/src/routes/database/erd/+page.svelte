<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { base } from '$lib/app-base';
	import { schemaStore, type TableDef } from '$lib/stores/schema';
	import PageShell from '$lib/components/layout/PageShell.svelte';
	import { adminDashboardErdDocs } from '$lib/docs-links';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';

	interface TableField {
		name: string;
		type: string;
		pk?: boolean;
		fk?: string;
	}

	interface TableNode {
		name: string;
		fields: TableField[];
		x: number;
		y: number;
		height: number;
	}

	interface Relation {
		id: string;
		from: string;
		fromField: string;
		to: string;
		toField: string;
	}

	interface RelationGeometry {
		d: string;
		startX: number;
		startY: number;
		endX: number;
		endY: number;
		labelX: number;
		labelY: number;
	}

	type RawField = {
		type?: string;
		references?: string | { table: string; column?: string };
	};

	type LayeredTable = {
		name: string;
		fields: TableField[];
		height: number;
	};

	type VisualColumn = {
		level: number;
		tables: LayeredTable[];
		height: number;
	};

	const TABLE_W = 300;
	const TABLE_HEADER_H = 42;
	const TABLE_FIELD_H = 26;
	const TABLE_RADIUS = 3;
	const TABLE_OPEN_W = 54;
	const TABLE_OPEN_H = 22;

	const BLOCK_LEVEL_GAP = 72;
	const BLOCK_LAYER_WRAP_GAP = 24;
	const BLOCK_TABLE_GAP_Y = 28;
	const BLOCK_TOP_Y = 20;
	const BLOCK_SIDE_X = 24;
	const BLOCK_MAX_COLUMN_H = 900;

	const VIEWPORT_BASE_W = 1220;
	const VIEWPORT_BASE_H = 760;
	const VIEWPORT_MIN_W = 980;
	const VIEWPORT_MIN_H = 680;
	const MIN_ZOOM = 0.6;
	const MAX_ZOOM = 2.25;
	const DEFAULT_ZOOM = 1.1;

	let tables = $state<TableNode[]>([]);
	let relations = $state<Relation[]>([]);
	let canvas = $state({ w: VIEWPORT_BASE_W, h: VIEWPORT_BASE_H });
	let defaultViewBox = $state({ x: 0, y: 0, w: VIEWPORT_BASE_W, h: VIEWPORT_BASE_H });
	let viewBox = $state({ x: 0, y: 0, w: VIEWPORT_BASE_W, h: VIEWPORT_BASE_H });
	let zoom = $state(DEFAULT_ZOOM);
	let isPanning = $state(false);
	let panStart = $state({ x: 0, y: 0 });
	let containerEl: HTMLDivElement | null = $state(null);

	function relationLabelWidth(label: string): number {
		return Math.max(44, label.length * 7 + 14);
	}

	function resolveReference(ref: RawField['references']) {
		if (!ref) return null;
		if (typeof ref === 'string') return { table: ref, column: 'id' };
		return {
			table: ref.table,
			column: ref.column ?? 'id',
		};
	}

	function buildFields(rawFields: Record<string, RawField>): TableField[] {
		const fields: TableField[] = [{ name: 'id', type: 'uuid', pk: true }];

		for (const [fieldName, fieldDef] of Object.entries(rawFields || {})) {
			const reference = resolveReference(fieldDef.references);
			fields.push({
				name: fieldName,
				type: fieldDef.type ?? 'text',
				fk: reference?.table,
			});
		}

		return fields;
	}

	function buildTableHeight(fields: TableField[]): number {
		return TABLE_HEADER_H + fields.length * TABLE_FIELD_H + 8;
	}

	function clampViewBox(box: { x: number; y: number; w: number; h: number }) {
		const width = Math.min(box.w, canvas.w);
		const height = Math.min(box.h, canvas.h);
		const maxX = Math.max(0, canvas.w - width);
		const maxY = Math.max(0, canvas.h - height);
		return {
			x: Math.min(Math.max(box.x, 0), maxX),
			y: Math.min(Math.max(box.y, 0), maxY),
			w: width,
			h: height,
		};
	}

	function applyZoom(nextZoom: number, origin?: { clientX: number; clientY: number }) {
		const clampedZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
		const nextW = defaultViewBox.w / clampedZoom;
		const nextH = defaultViewBox.h / clampedZoom;

		if (origin && containerEl) {
			const rect = containerEl.getBoundingClientRect();
			const focusRatioX = rect.width > 0 ? (origin.clientX - rect.left) / rect.width : 0.5;
			const focusRatioY = rect.height > 0 ? (origin.clientY - rect.top) / rect.height : 0.5;
			const focusX = viewBox.x + focusRatioX * viewBox.w;
			const focusY = viewBox.y + focusRatioY * viewBox.h;
			viewBox = clampViewBox({
				x: focusX - focusRatioX * nextW,
				y: focusY - focusRatioY * nextH,
				w: nextW,
				h: nextH,
			});
		} else {
			const centerX = viewBox.x + viewBox.w / 2;
			const centerY = viewBox.y + viewBox.h / 2;
			viewBox = clampViewBox({
				x: centerX - nextW / 2,
				y: centerY - nextH / 2,
				w: nextW,
				h: nextH,
			});
		}

		zoom = clampedZoom;
	}

	function computeViewportSize() {
		const width = containerEl?.clientWidth ? Math.max(VIEWPORT_MIN_W, containerEl.clientWidth) : VIEWPORT_BASE_W;
		const height = containerEl?.clientHeight ? Math.max(VIEWPORT_MIN_H, containerEl.clientHeight) : VIEWPORT_BASE_H;
		return {
			w: Math.min(canvas.w, width),
			h: Math.min(canvas.h, height),
		};
	}

	function syncViewport(resetPosition = false) {
		const nextFrame = computeViewportSize();
		defaultViewBox = {
			x: 0,
			y: 0,
			w: nextFrame.w,
			h: nextFrame.h,
		};

		if (resetPosition) {
			zoom = DEFAULT_ZOOM;
			viewBox = clampViewBox({
				x: 0,
				y: 0,
				w: nextFrame.w / DEFAULT_ZOOM,
				h: nextFrame.h / DEFAULT_ZOOM,
			});
			return;
		}

		const nextW = nextFrame.w / zoom;
		const nextH = nextFrame.h / zoom;
		const centerX = viewBox.x + viewBox.w / 2;
		const centerY = viewBox.y + viewBox.h / 2;
		viewBox = clampViewBox({
			x: centerX - nextW / 2,
			y: centerY - nextH / 2,
			w: nextW,
			h: nextH,
		});
	}

	function resetView() {
		syncViewport(true);
	}

	function onWheel(event: WheelEvent) {
		event.preventDefault();
		const containerWidth = Math.max(containerEl?.clientWidth ?? 1, 1);
		const containerHeight = Math.max(containerEl?.clientHeight ?? 1, 1);
		const scaleX = viewBox.w / containerWidth;
		const scaleY = viewBox.h / containerHeight;

		let nextX = viewBox.x + event.deltaX * scaleX;
		let nextY = viewBox.y + event.deltaY * scaleY;

		if (event.shiftKey && Math.abs(event.deltaX) < Math.abs(event.deltaY)) {
			nextX = viewBox.x + event.deltaY * scaleX;
			nextY = viewBox.y;
		}

		viewBox = clampViewBox({
			...viewBox,
			x: nextX,
			y: nextY,
		});
	}

	function onMouseDown(event: MouseEvent) {
		if (event.button !== 0) return;
		const target = event.target;
		if (
			target instanceof Element
			&& target.closest('a, button, input, textarea, select, [data-no-pan]')
		) {
			return;
		}
		isPanning = true;
		panStart = { x: event.clientX, y: event.clientY };
	}

	function onMouseMove(event: MouseEvent) {
		if (!isPanning) return;
		const dx = (event.clientX - panStart.x) * (viewBox.w / Math.max(containerEl?.clientWidth ?? 1, 1));
		const dy = (event.clientY - panStart.y) * (viewBox.h / Math.max(containerEl?.clientHeight ?? 1, 1));
		viewBox = clampViewBox({
			...viewBox,
			x: viewBox.x - dx,
			y: viewBox.y - dy,
		});
		panStart = { x: event.clientX, y: event.clientY };
	}

	function onMouseUp() {
		isPanning = false;
	}

	function buildInternalReferenceMap(tableDefs: Array<[string, TableDef]>): Map<string, string[]> {
		const names = new Set(tableDefs.map(([name]) => name));
		const refs = new Map<string, string[]>();

		for (const [tableName, tableDef] of tableDefs) {
			const nextRefs: string[] = [];
			for (const fieldDef of Object.values(tableDef.fields || {})) {
				const reference = resolveReference(fieldDef.references as RawField['references']);
				if (reference && names.has(reference.table)) {
					nextRefs.push(reference.table);
				}
			}
			refs.set(tableName, nextRefs);
		}

		return refs;
	}

	function buildTableLevels(tableDefs: Array<[string, TableDef]>): Map<string, number> {
		const refs = buildInternalReferenceMap(tableDefs);
		const memo = new Map<string, number>();
		const visiting = new Set<string>();

		function visit(tableName: string): number {
			if (memo.has(tableName)) return memo.get(tableName)!;
			if (visiting.has(tableName)) return 0;

			visiting.add(tableName);
			let level = 0;
			for (const ref of refs.get(tableName) ?? []) {
				level = Math.max(level, visit(ref) + 1);
			}
			visiting.delete(tableName);
			memo.set(tableName, level);
			return level;
		}

		for (const [tableName] of tableDefs) {
			visit(tableName);
		}

		return memo;
	}

	function buildTableWeights(tableDefs: Array<[string, TableDef]>): Map<string, number> {
		const refs = buildInternalReferenceMap(tableDefs);
		const weights = new Map<string, number>();

		for (const [tableName] of tableDefs) {
			weights.set(tableName, 0);
		}

		for (const [tableName, targets] of refs) {
			weights.set(tableName, (weights.get(tableName) ?? 0) + targets.length);
			for (const target of targets) {
				weights.set(target, (weights.get(target) ?? 0) + 1);
			}
		}

		return weights;
	}

	function buildRelations(schema: Record<string, TableDef>): Relation[] {
		const relationsFromSchema: Relation[] = [];
		for (const [tableName, tableDef] of Object.entries(schema)) {
			for (const [fieldName, fieldDef] of Object.entries(tableDef.fields || {})) {
				const reference = resolveReference(fieldDef.references as RawField['references']);
				if (!reference || !Object.hasOwn(schema, reference.table)) continue;

				relationsFromSchema.push({
					id: `${tableName}.${fieldName}->${reference.table}.${reference.column}`,
					from: tableName,
					fromField: fieldName,
					to: reference.table,
					toField: reference.column,
				});
			}
		}
		return relationsFromSchema;
	}

	function wrapLayerTables(layer: LayeredTable[], level: number): VisualColumn[] {
		const columns: VisualColumn[] = [];
		let currentTables: LayeredTable[] = [];
		let currentHeight = 0;

		for (const table of layer) {
			const nextHeight = currentTables.length === 0
				? table.height
				: currentHeight + BLOCK_TABLE_GAP_Y + table.height;

			if (currentTables.length > 0 && nextHeight > BLOCK_MAX_COLUMN_H) {
				columns.push({
					level,
					tables: currentTables,
					height: currentHeight,
				});
				currentTables = [table];
				currentHeight = table.height;
				continue;
			}

			currentTables.push(table);
			currentHeight = nextHeight;
		}

		if (currentTables.length > 0) {
			columns.push({
				level,
				tables: currentTables,
				height: currentHeight,
			});
		}

		return columns;
	}

	function getTableNode(name: string): TableNode | undefined {
		return tables.find((table) => table.name === name);
	}

	function getFieldY(table: TableNode, fieldName: string): number {
		const index = table.fields.findIndex((field) => field.name === fieldName);
		return table.y + TABLE_HEADER_H + (index >= 0 ? index : 0) * TABLE_FIELD_H + TABLE_FIELD_H / 2;
	}

	function relationGeometry(relation: Relation, index: number): RelationGeometry | null {
		const fromNode = getTableNode(relation.from);
		const toNode = getTableNode(relation.to);
		if (!fromNode || !toNode) return null;

		const startY = getFieldY(fromNode, relation.fromField);
		const endY = getFieldY(toNode, relation.toField);
		const laneOffset = 28 + (index % 5) * 10;

		if (toNode.x >= fromNode.x + TABLE_W) {
			const startX = fromNode.x + TABLE_W;
			const endX = toNode.x;
			const laneX = startX + (endX - startX) / 2;
			return {
				d: `M ${startX} ${startY} L ${laneX} ${startY} L ${laneX} ${endY} L ${endX} ${endY}`,
				startX,
				startY,
				endX,
				endY,
				labelX: laneX,
				labelY: (startY + endY) / 2,
			};
		}

		if (toNode.x + TABLE_W <= fromNode.x) {
			const startX = fromNode.x;
			const endX = toNode.x + TABLE_W;
			const laneX = endX + (startX - endX) / 2;
			return {
				d: `M ${startX} ${startY} L ${laneX} ${startY} L ${laneX} ${endY} L ${endX} ${endY}`,
				startX,
				startY,
				endX,
				endY,
				labelX: laneX,
				labelY: (startY + endY) / 2,
			};
		}

		const routeRight = toNode.y >= fromNode.y;
		const startX = routeRight ? fromNode.x + TABLE_W : fromNode.x;
		const endX = routeRight ? toNode.x + TABLE_W : toNode.x;
		const laneX = routeRight
			? Math.max(startX, endX) + laneOffset
			: Math.min(startX, endX) - laneOffset;

		return {
			d: `M ${startX} ${startY} L ${laneX} ${startY} L ${laneX} ${endY} L ${endX} ${endY}`,
			startX,
			startY,
			endX,
			endY,
			labelX: laneX,
			labelY: (startY + endY) / 2,
		};
	}

	onMount(() => {
		void schemaStore.loadSchema();

		const unsubscribe = schemaStore.subscribe(({ schema }) => {
			const defs = Object.entries(schema).sort(([a], [b]) => a.localeCompare(b));
			const levels = buildTableLevels(defs);
			const weights = buildTableWeights(defs);
			const layers = Array.from({ length: Math.max(...levels.values(), 0) + 1 }, () => [] as LayeredTable[]);
			for (const [name, definition] of defs) {
				const fields = buildFields(definition.fields as Record<string, RawField>);
				layers[levels.get(name) ?? 0].push({ name, fields, height: buildTableHeight(fields) });
			}
			for (const layer of layers) {
				layer.sort((a, b) => (weights.get(b.name) ?? 0) - (weights.get(a.name) ?? 0) || a.name.localeCompare(b.name));
			}
			const columns = layers.flatMap((layer, index) => wrapLayerTables(layer, index));
			const height = Math.max(...columns.map(column => column.height), 0);
			let x = BLOCK_SIDE_X + 55;
			const nodes: TableNode[] = [];
			for (const [index, column] of columns.entries()) {
				let y = BLOCK_TOP_Y + (height - column.height) / 2;
				for (const table of column.tables) {
					nodes.push({ ...table, x, y });
					y += table.height + BLOCK_TABLE_GAP_Y;
				}
				const next = columns[index + 1];
				x += TABLE_W + (next?.level === column.level ? BLOCK_LAYER_WRAP_GAP : BLOCK_LEVEL_GAP);
			}
			tables = nodes;
			relations = buildRelations(schema);
			canvas = { w: Math.max(x, VIEWPORT_BASE_W), h: Math.max(height + BLOCK_TOP_Y * 2, VIEWPORT_BASE_H) };
			void tick().then(() => syncViewport(true));
		});

		return unsubscribe;
	});

	$effect(() => {
		if (!containerEl || typeof window === 'undefined') return;
		const resizeObserver = typeof ResizeObserver !== 'undefined'
			? new ResizeObserver(() => {
				syncViewport(false);
			})
			: null;

		const handleMouseUp = () => onMouseUp();
		const handleMouseLeave = () => onMouseUp();

		containerEl.addEventListener('wheel', onWheel, { passive: false });
		containerEl.addEventListener('mousedown', onMouseDown);
		containerEl.addEventListener('mousemove', onMouseMove);
		containerEl.addEventListener('mouseleave', handleMouseLeave);
		window.addEventListener('mouseup', handleMouseUp);
		resizeObserver?.observe(containerEl);

		return () => {
			containerEl?.removeEventListener('wheel', onWheel);
			containerEl?.removeEventListener('mousedown', onMouseDown);
			containerEl?.removeEventListener('mousemove', onMouseMove);
			containerEl?.removeEventListener('mouseleave', handleMouseLeave);
			window.removeEventListener('mouseup', handleMouseUp);
			resizeObserver?.disconnect();
		};
	});
</script>

<PageShell
	title="Schema ERD"
	description="Configured tables and their relationships in the primary database."
	docsHref={adminDashboardErdDocs}
>
	{#if tables.length === 0}
		<EmptyState title="No tables" description="Define tables in database.tables or add a plugin with tables." />
	{:else}
		<div class="erd-toolbar">
			<div class="erd-counts">
				<span class="erd-count">{tables.length} Tables</span>
				<span class="erd-count">{relations.length} Relations</span>
			</div>
			<div class="erd-controls">
				<button type="button" class="erd-control erd-control--wide" onclick={resetView}>Reset</button>
				<button type="button" class="erd-control" onclick={() => applyZoom(zoom * 1.12)}>+</button>
				<span class="erd-controls__zoom">{Math.round(zoom * 100)}%</span>
				<button type="button" class="erd-control" onclick={() => applyZoom(zoom / 1.12)}>-</button>
			</div>
		</div>

		<div
			bind:this={containerEl}
			class="erd-container"
			role="region"
			aria-label="Entity relationship diagram. Use the mouse wheel to scroll, drag to pan, and use the controls to zoom or reset the view."
		>
			<svg
				class="erd-svg"
				viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`}
				preserveAspectRatio="xMinYMin meet"
			>
				<rect x="0" y="0" width={canvas.w} height={canvas.h} fill="#f5f5f4" />

				{#each relations as relation, index (relation.id)}
					{@const geometry = relationGeometry(relation, index)}
					{#if geometry}
						<path
							d={geometry.d}
							fill="none"
							stroke="#f8fafc"
							stroke-width="5.6"
							stroke-linecap="square"
							stroke-linejoin="miter"
						/>
						<path
							d={geometry.d}
							fill="none"
							stroke="#52525b"
							stroke-width="2.2"
							stroke-linecap="square"
							stroke-linejoin="miter"
						/>
						<circle cx={geometry.startX} cy={geometry.startY} r="2.6" fill="#44403c" />
						<circle cx={geometry.endX} cy={geometry.endY} r="2.6" fill="#44403c" />

						{#if zoom >= 0.95}
							{@const labelWidth = relationLabelWidth(relation.fromField)}
							<rect
								x={geometry.labelX - labelWidth / 2}
								y={geometry.labelY - 10}
								width={labelWidth}
								height="18"
								rx="3"
								fill="#ffffff"
								stroke="#d4d4d8"
								stroke-width="1"
							/>
							<text
								x={geometry.labelX}
								y={geometry.labelY + 2}
								class="erd-svg__relation-label"
								text-anchor="middle"
							>
								{relation.fromField}
							</text>
						{/if}
					{/if}
				{/each}

				{#each tables as table (table.name)}
					{@const openX = table.x + TABLE_W - TABLE_OPEN_W - 12}
					{@const openY = table.y + 10}

					<g>
						<rect
							x={table.x}
							y={table.y}
							width={TABLE_W}
							height={table.height}
							rx={TABLE_RADIUS}
							fill="#ffffff"
							stroke="#585858"
							stroke-width="1.3"
						/>
						<rect
							x={table.x}
							y={table.y}
							width={TABLE_W}
							height={TABLE_HEADER_H}
							rx={TABLE_RADIUS}
							fill="#dddddd"
						/>
						<line x1={table.x} y1={table.y + TABLE_HEADER_H} x2={table.x + TABLE_W} y2={table.y + TABLE_HEADER_H} stroke="#585858" stroke-width="1.1" />
						<text x={table.x + 14} y={table.y + 26} class="erd-svg__table-title">{table.name}</text>

						<foreignObject x={openX} y={openY} width={TABLE_OPEN_W} height={TABLE_OPEN_H}>
							<a class="erd-open" href={`${base}/database/tables/${table.name}`}
								aria-label={`Open table ${table.name}`}>Open</a>
						</foreignObject>

						{#each table.fields as field, index}
							{@const rowY = table.y + TABLE_HEADER_H + index * TABLE_FIELD_H}
							{#if index > 0}
								<line
									x1={table.x}
									y1={rowY}
									x2={table.x + TABLE_W}
									y2={rowY}
									stroke="#d6d6d6"
									stroke-width="1"
								/>
							{/if}

							{#if field.pk}
								<text x={table.x + 12} y={rowY + 17} class="erd-svg__field-flag" fill="#111827">PK</text>
							{:else if field.fk}
								<text x={table.x + 12} y={rowY + 17} class="erd-svg__field-flag" fill="#2563eb">FK</text>
							{/if}

							<text
								x={table.x + (field.pk || field.fk ? 36 : 12)}
								y={rowY + 17}
								class="erd-svg__field-name"
								class:erd-svg__field-name--key={field.pk || field.fk}
							>
								{field.name}
							</text>
							<text
								x={table.x + TABLE_W - 12}
								y={rowY + 17}
								class="erd-svg__field-type"
								text-anchor="end"
							>
								{field.type}
							</text>
						{/each}
					</g>
				{/each}
			</svg>

			<div class="erd-hint">
				<span>Readable first</span>
				<span>Wheel to scroll</span>
				<span>Drag to pan</span>
				<span>Use the buttons to zoom</span>
			</div>
		</div>
	{/if}
</PageShell>

<style>
	.erd-toolbar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		margin-bottom: var(--space-3);
	}

	.erd-counts {
		display: flex;
		gap: var(--space-2);
	}

	.erd-count {
		padding: 4px 10px;
		border: 1px solid var(--color-border);
		border-radius: 999px;
		background: #f8fafc;
		font-size: 12px;
		font-weight: 700;
		color: var(--color-text-secondary);
	}

	.erd-container {
		position: relative;
		border: 1px solid var(--color-border);
		border-radius: calc(var(--radius-md) + 2px);
		background: #f5f5f4;
		overflow: hidden;
		min-height: 760px;
		cursor: grab;
		user-select: none;
	}

	.erd-container:active {
		cursor: grabbing;
	}

	.erd-svg {
		display: block;
		width: 100%;
		height: 760px;
	}

	.erd-controls {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 6px;
		background: rgba(255, 255, 255, 0.92);
		border: 1px solid rgba(148, 163, 184, 0.24);
		border-radius: 12px;
		box-shadow: 0 10px 20px rgba(15, 23, 42, 0.08);
	}

	.erd-control {
		width: 30px;
		height: 30px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		border: 1px solid var(--color-border);
		border-radius: 8px;
		background: #ffffff;
		font-size: 16px;
		font-weight: 700;
		color: var(--color-text-secondary);
		cursor: pointer;
	}

	.erd-control--wide {
		width: auto;
		padding: 0 12px;
		font-size: 13px;
	}

	.erd-control:hover {
		background: #f8fafc;
		color: var(--color-text);
	}

	.erd-controls__zoom {
		min-width: 46px;
		font-size: 12px;
		font-weight: 700;
		text-align: center;
		color: var(--color-text-secondary);
	}

	.erd-hint {
		position: absolute;
		left: var(--space-3);
		bottom: var(--space-3);
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		padding: 8px 10px;
		background: rgba(255, 255, 255, 0.94);
		border: 1px solid rgba(148, 163, 184, 0.24);
		border-radius: 12px;
		box-shadow: 0 10px 20px rgba(15, 23, 42, 0.08);
		font-size: 12px;
		color: var(--color-text-secondary);
	}

	.erd-svg__table-title {
		font-size: 14px;
		font-weight: 700;
		fill: #18181b;
	}

	.erd-open {
		display: grid;
		box-sizing: border-box;
		height: 100%;
		place-items: center;
		background: #ffffff;
		border: 1px solid rgba(37, 99, 235, 0.45);
		border-radius: 3px;
		font-size: 11px;
		font-weight: 700;
		color: #18181b;
		text-decoration: none;
	}

	.erd-open:focus-visible {
		outline: 2px solid #2563eb;
		outline-offset: -2px;
	}

	.erd-svg__field-flag {
		font-size: 10px;
		font-weight: 800;
		letter-spacing: 0.05em;
	}

	.erd-svg__field-name {
		font-size: 12px;
		font-weight: 500;
		fill: #18181b;
	}

	.erd-svg__field-name--key {
		font-weight: 700;
		text-decoration: underline;
	}

	.erd-svg__field-type {
		font-size: 11px;
		fill: #71717a;
		font-family: var(--font-mono);
	}

	.erd-svg__relation-label {
		font-size: 10px;
		font-weight: 700;
		fill: #334155;
	}

	@media (max-width: 900px) {
		.erd-svg {
			height: 680px;
		}

		.erd-container {
			min-height: 680px;
		}

		.erd-hint {
			position: static;
			margin: var(--space-3);
		}
	}
</style>
