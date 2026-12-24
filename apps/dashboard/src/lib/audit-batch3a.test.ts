import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLocaleForTests, setLocale } from '$lib/i18n';

const mocks = vi.hoisted(() => {
	type SchemaState = {
		schema: Record<string, unknown>;
		menu?: Array<Record<string, unknown>>;
	};
	let schemaState: SchemaState = { schema: {}, menu: [] };
	const subscribers = new Set<(value: SchemaState) => void>();

	return {
		goto: vi.fn(),
		toastError: vi.fn(),
		toastSuccess: vi.fn(),
		apiFetch: vi.fn(),
		schemaStore: {
			subscribe(run: (value: SchemaState) => void) {
				run(schemaState);
				subscribers.add(run);
				return () => subscribers.delete(run);
			},
			set(value: SchemaState) {
				schemaState = value;
				for (const sub of subscribers) sub(schemaState);
			},
		},
	};
});

vi.mock('$app/navigation', () => ({
	goto: mocks.goto,
}));

vi.mock('$lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('$lib/api', () => ({
	api: {
		fetch: mocks.apiFetch,
	},
	ApiError: class ApiError extends Error {
		status: number;
		data?: unknown;
		constructor(status: number, message: string, data?: unknown) {
			super(message);
			this.status = status;
			this.data = data;
		}
	},
}));

vi.mock('$lib/stores/toast.svelte', () => ({
	toastError: mocks.toastError,
	toastSuccess: mocks.toastSuccess,
}));

vi.mock('$lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

import DataGrid, { type GridColumn } from './components/ui/DataGrid.svelte';
import RowDetailPanel from './components/ui/RowDetailPanel.svelte';
import ActionRunModal from './components/database/ActionRunModal.svelte';
import CommandPalette from './components/ui/CommandPalette.svelte';
import Modal from './components/ui/Modal.svelte';
import ConfirmDialog from './components/ui/ConfirmDialog.svelte';
import { generateCSV } from './csv';
import { findTableMenuItem } from './database-target';
import { describeActionError } from './error-messages';
import { validateCustomRecordId } from './record-id';

describe('Audit Batch 3a dashboard regressions', () => {
	beforeEach(() => {
		resetLocaleForTests();
		mocks.goto.mockReset();
		mocks.toastError.mockReset();
		mocks.toastSuccess.mockReset();
		mocks.apiFetch.mockReset();
		mocks.schemaStore.set({ schema: {}, menu: [] });
	});

	afterEach(() => {
		resetLocaleForTests();
	});

	it('clears stale selectedRows on page change and only deletes currently visible rows', async () => {
		const onDelete = vi.fn().mockResolvedValue(undefined);
		const columns: GridColumn[] = [
			{ key: 'id', label: 'ID', type: 'text', editable: false },
			{ key: 'title', label: 'Title', type: 'text' },
		];

		const view = render(DataGrid, {
			props: {
				columns,
				rows: [{ id: 'r1', title: 'Row 1' }],
				totalCount: 2,
				page: 1,
				pageSize: 1,
				onDelete,
			},
		});

		await fireEvent.click(screen.getAllByRole('checkbox')[1]!);
		expect(screen.getByRole('button', { name: 'Delete 1 row' })).toBeInTheDocument();

		await view.rerender({
			columns,
			rows: [{ id: 'r2', title: 'Row 2' }],
			totalCount: 2,
			page: 2,
			pageSize: 1,
			onDelete,
		});

		await waitFor(() => {
			expect(screen.queryByRole('button', { name: /Delete \d+ row/ })).not.toBeInTheDocument();
		});
	});

	it('ignores readonly, hideInForm, and masked fields on create/duplicate and masks copyCell', async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText },
		});

		const onCreate = vi.fn().mockResolvedValue(undefined);
		const columns: GridColumn[] = [
			{ key: 'id', label: 'ID', type: 'text', editable: false, hideInForm: true },
			{ key: 'title', label: 'Title', type: 'text' },
			{ key: 'readonlyField', label: 'RO', type: 'text', editable: false },
			{ key: 'hiddenField', label: 'Hidden', type: 'text', hideInForm: true },
			{ key: 'secret', label: 'Secret', type: 'text', format: 'masked' },
			{ key: 'status', label: 'Status', type: 'text', format: 'badge', badgeColors: { ok: 'success' } },
		];

		let gridInstance: { openCreateWithValues: (initial: Record<string, string>) => void } | undefined;
		const { component } = render(DataGrid, {
			props: {
				columns,
				rows: [{ id: 'r1', title: 'A', readonlyField: 'sys', hiddenField: 'h', secret: 'top-secret', status: 'toString' }],
				onCreate,
			},
		});
		gridInstance = component as unknown as { openCreateWithValues: (initial: Record<string, string>) => void };

		// Prototype key in badgeColors must safely fall back to neutral
		const badge = screen.getByText('toString');
		expect(badge).toHaveClass('dg-badge--neutral');

		// Masked cell must not expose raw value via copyCell or aria-label
		const secretBtn = screen.getByRole('button', { name: 'Secret: ••••••' });
		await fireEvent.focus(secretBtn);
		await fireEvent.keyDown(secretBtn, { key: 'c', ctrlKey: true });
		await waitFor(() => expect(writeText).toHaveBeenCalledWith('••••••'));
		expect(writeText).not.toHaveBeenCalledWith('top-secret');

		// openCreateWithValues + saveNewRow must drop id(hideInForm), readonlyField, hiddenField, and secret
		gridInstance.openCreateWithValues({
			id: 'forced-id',
			title: 'Copy',
			readonlyField: 'sys',
			hiddenField: 'h',
			secret: 'top-secret',
		});
		await fireEvent.click(await screen.findByRole('button', { name: 'Create Row' }));
		await waitFor(() => {
			expect(onCreate).toHaveBeenCalledWith({ title: 'Copy' });
		});
	});

	it('preserves unsaved drafts in RowDetailPanel on same-row refresh and masks read-only fields', async () => {
		const columns: GridColumn[] = [
			{ key: 'id', label: 'ID', type: 'text', editable: false },
			{ key: 'title', label: 'Title', type: 'text' },
			{ key: 'apiKey', label: 'API Key', type: 'text', editable: false, format: 'masked' },
		];

		const view = render(RowDetailPanel, {
			props: {
				open: true,
				row: { id: 'row-1', title: 'initial', apiKey: 'sk-live-secret' },
				columns,
				onClose: vi.fn(),
				onSave: vi.fn().mockResolvedValue(undefined),
			},
		});

		expect(screen.queryByText('sk-live-secret')).not.toBeInTheDocument();
		expect(screen.getByText('••••••')).toBeInTheDocument();

		const input = screen.getByLabelText('Title') as HTMLInputElement;
		await fireEvent.input(input, { target: { value: 'unsaved-edit' } });
		expect(input.value).toBe('unsaved-edit');

		// Background refresh sends a new row object for the same row id
		await view.rerender({
			open: true,
			row: { id: 'row-1', title: 'server-refreshed', apiKey: 'sk-live-secret' },
			columns,
			onClose: vi.fn(),
			onSave: vi.fn().mockResolvedValue(undefined),
		});

		expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('unsaved-edit');
	});

	it('guards ActionRunModal against double submit, preserves select types, and closes on menuId change', async () => {
		let resolveRequest!: (val: unknown) => void;
		mocks.apiFetch.mockImplementation(
			() => new Promise((resolve) => {
				resolveRequest = resolve;
			}),
		);

		const action = {
			id: 'set-tier',
			label: 'Set Tier',
			scope: 'row' as const,
			variant: 'primary' as const,
			hasHandler: true,
			fields: [
				{
					name: 'level',
					label: 'Level',
					type: 'select' as const,
					required: true,
					defaultValue: 2,
					options: [
						{ label: 'One', value: 1 },
						{ label: 'Two', value: 2 },
					],
				},
				{
					name: 'notify',
					label: 'Notify',
					type: 'select' as const,
					defaultValue: true,
					options: [
						{ label: 'Yes', value: true },
						{ label: 'No', value: false },
					],
				},
			],
		};

		const view = render(ActionRunModal, {
			props: {
				open: true,
				menuId: 'orders-main',
				action,
				targetRows: [{ id: 'o1' }],
			},
		});

		expect(screen.getByText('Applying to 1 record.')).toBeInTheDocument();

		const runBtn = screen.getByRole('button', { name: 'Set Tier' });
		await fireEvent.click(runBtn);
		await fireEvent.click(runBtn);
		expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
		expect(mocks.apiFetch).toHaveBeenCalledWith('data/menu/orders-main/actions/set-tier', {
			method: 'POST',
			body: { ids: ['o1'], input: { level: 2, notify: true } },
		});

		resolveRequest({ ok: true, refresh: false });
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

		// Re-open and switch menuId: modal should auto-close
		await view.rerender({
			open: true,
			menuId: 'orders-main',
			action,
			targetRows: [{ id: 'o1' }],
		});
		expect(await screen.findByRole('dialog')).toBeInTheDocument();
		await view.rerender({
			open: true,
			menuId: 'orders-archive',
			action,
			targetRows: [{ id: 'o1' }],
		});
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
	});

	it('renders CommandPalette without duplicate key errors when menu links share hrefs', () => {
		mocks.schemaStore.set({
			schema: { posts: {} },
			menu: [
				{ kind: 'link', id: 'l1', label: 'Duplicate Nav 1', href: '/admin/auth', icon: 'list' },
				{ kind: 'link', id: 'l2', label: 'Duplicate Nav 2', href: '/admin/auth', icon: 'list' },
				{ kind: 'link', id: 'bad', label: 'Unsafe Link', href: '/\\evil.example', icon: 'list' },
			],
		});

		expect(() => render(CommandPalette, { props: { open: true } })).not.toThrow();
		expect(screen.getByText('Duplicate Nav 1')).toBeInTheDocument();
		expect(screen.getByText('Duplicate Nav 2')).toBeInTheDocument();
		expect(screen.queryByText('Unsafe Link')).not.toBeInTheDocument();
	});

	it('prioritizes exact id match over earlier table match in findTableMenuItem', () => {
		const menu = [
			{ kind: 'table', id: 'posts-ops', table: 'posts', label: 'Ops' },
			{ kind: 'table', id: 'posts', table: 'posts', label: 'All Posts' },
		];
		expect(findTableMenuItem(menu, 'posts')?.id).toBe('posts');
		expect(findTableMenuItem(menu, 'posts-ops')?.id).toBe('posts-ops');
	});

	it('neutralizes form feed, vertical tab, and non-breaking space formula prefixes in CSV', () => {
		const csv = generateCSV(['a', 'b', 'c'], [{ a: '\f=1+1', b: '\v+1', c: '\u00a0=SUM(A1)' }]);
		expect(csv).toContain("'\f=1+1");
		expect(csv).toContain("'\v+1");
		expect(csv).toContain("'\u00a0=SUM(A1)");
	});

	it('closes only the topmost dialog layer when Escape is pressed on stacked dialogs', async () => {
		const modalClose = vi.fn();
		const confirmCancel = vi.fn();

		render(Modal, { props: { open: true, title: 'Outer Modal', onclose: modalClose } });
		render(ConfirmDialog, { props: { open: true, title: 'Inner Confirm', oncancel: confirmCancel } });

		await fireEvent.keyDown(window, { key: 'Escape' });
		expect(confirmCancel).toHaveBeenCalledTimes(1);
		expect(modalClose).not.toHaveBeenCalled();

		await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
		await fireEvent.keyDown(window, { key: 'Escape' });
		expect(modalClose).toHaveBeenCalledTimes(1);
	});

	it('localizes error-messages and record-id validation in zh-CN', () => {
		setLocale('zh-CN');
		expect(describeActionError(new TypeError('Failed to fetch'), '加载失败。')).toContain('无法连接到 FlareBase 服务端');
		expect(describeActionError({ status: 403 }, '操作失败。')).toContain('没有执行此操作的权限');
		expect(validateCustomRecordId('中文-id')).toContain('记录 ID 只能包含英文字母');
	});
});
