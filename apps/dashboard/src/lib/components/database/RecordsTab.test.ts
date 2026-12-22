import { render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	const schemaState = {
		schema: {
			posts: {
				fields: {
					id: { type: 'string' },
					title: { type: 'string' },
				},
			},
		},
	};

	return {
		apiFetch: vi.fn(),
		toastError: vi.fn(),
		toastSuccess: vi.fn(),
		toastWarning: vi.fn(),
		downloadBlob: vi.fn(),
		schemaStore: {
			subscribe(run: (value: typeof schemaState) => void) {
				run(schemaState);
				return () => undefined;
			},
		},
	};
});

vi.mock('$lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('$lib/api', () => ({
	api: {
		fetch: mocks.apiFetch,
	},
}));

vi.mock('$lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

vi.mock('$lib/stores/toast.svelte', () => ({
	toastError: mocks.toastError,
	toastSuccess: mocks.toastSuccess,
	toastWarning: mocks.toastWarning,
}));

vi.mock('$lib/download', () => ({
	downloadBlob: mocks.downloadBlob,
}));

vi.mock('$lib/components/ui/DataGrid.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDataGrid.svelte')).default,
}));

vi.mock('$lib/components/ui/RowDetailPanel.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

import RecordsTab from './RecordsTab.svelte';

describe('RecordsTab', () => {
	beforeEach(() => {
		mocks.apiFetch.mockReset();
		mocks.toastError.mockReset();
		mocks.toastSuccess.mockReset();
		mocks.downloadBlob.mockReset();
		mocks.apiFetch.mockResolvedValue({
			items: [],
			total: 0,
		});
	});

	it('shows the record browser without embedded query mode tabs', async () => {
		render(RecordsTab, {
			props: {
				tableName: 'posts',
			},
		});

		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalled();
		});

		expect(screen.getByPlaceholderText('Search records...')).toBeInTheDocument();
		expect(screen.queryByRole('tab', { name: 'Browse' })).not.toBeInTheDocument();
		expect(screen.queryByRole('tab', { name: 'Query' })).not.toBeInTheDocument();
	});

	it('honors disabled import/write operations and exports CSV/JSON via downloadBlob', async () => {
		const { fireEvent } = await import('@testing-library/svelte');
		mocks.apiFetch.mockResolvedValue({
			items: [{ id: 'p1', title: 'Alpha' }],
			total: 1,
		});

		render(RecordsTab, {
			props: {
				tableName: 'posts',
				menuItem: {
					kind: 'table',
					id: 'articles-ops',
					table: 'posts',
					label: 'Articles',
					icon: 'fileText',
					tabs: ['records'],
					operations: {
						create: false,
						update: false,
						delete: false,
						import: false,
						export: true,
						duplicate: false,
					},
				},
			},
		});

		await waitFor(() => {
			expect(screen.getByTestId('mock-data-grid-rows')).toBeInTheDocument();
		});

		expect(screen.queryByRole('button', { name: 'Import CSV' })).not.toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Export JSON' }));
		expect(mocks.downloadBlob).toHaveBeenCalledTimes(2);
		expect(mocks.downloadBlob.mock.calls[0]?.[1]).toBe('posts.csv');
		expect(mocks.downloadBlob.mock.calls[1]?.[1]).toBe('posts.json');
	});

	it('sends preset view and field filter tuples along with menu query param', async () => {
		const { fireEvent } = await import('@testing-library/svelte');
		render(RecordsTab, {
			props: {
				tableName: 'posts',
				menuItem: {
					kind: 'table',
					id: 'articles-ops',
					table: 'posts',
					label: 'Articles',
					icon: 'fileText',
					tabs: ['records'],
					operations: {
						create: true,
						update: true,
						delete: true,
						import: true,
						export: true,
						duplicate: false,
					},
					views: [
						{ id: 'published', label: 'Published', filter: [['title', 'contains', 'Pub']] },
					],
					filters: [
						{
							field: 'title',
							label: 'Title Filter',
							type: 'text',
							operator: 'contains',
						},
					],
				},
			},
		});

		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalled();
		});

		const firstCall = String(mocks.apiFetch.mock.calls[0]?.[0] ?? '');
		expect(firstCall).toContain('menu=articles-ops');
		expect(decodeURIComponent(firstCall)).toContain('filter=[["title","contains","Pub"]]');

		await fireEvent.change(screen.getByPlaceholderText('Title Filter'), { target: { value: 'News' } });
		await waitFor(() => {
			expect(mocks.apiFetch.mock.calls.length).toBeGreaterThanOrEqual(2);
		});
		const secondCall = decodeURIComponent(String(mocks.apiFetch.mock.calls.at(-1)?.[0] ?? ''));
		expect(secondCall).toContain('menu=articles-ops');
		expect(secondCall).toContain('["title","contains","News"]');
	});

	it('executes row actions via POST data/menu/{menuId}/actions/{actionId}', async () => {
		const { fireEvent } = await import('@testing-library/svelte');
		mocks.apiFetch
			.mockResolvedValueOnce({
				items: [{ id: 'p1', title: 'Alpha' }],
				total: 1,
			})
			.mockResolvedValue({ ok: true, message: 'Published', refresh: false });

		render(RecordsTab, {
			props: {
				tableName: 'posts',
				menuItem: {
					kind: 'table',
					id: 'articles-ops',
					table: 'posts',
					label: 'Articles',
					icon: 'fileText',
					tabs: ['records'],
					operations: {
						create: true,
						update: true,
						delete: true,
						import: true,
						export: true,
						duplicate: false,
					},
					actions: [
						{
							id: 'publish',
							label: 'Publish',
							scope: 'row',
							variant: 'primary',
							hasHandler: true,
						},
					],
				},
			},
		});

		const btn = await screen.findByRole('button', { name: 'Publish' });
		await fireEvent.click(btn);
		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith(
				'data/menu/articles-ops/actions/publish',
				{
					method: 'POST',
					body: { ids: ['p1'], input: {} },
				},
			);
		});
	});
});
