import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	type TableSchemaDef = { fields: Record<string, unknown> };
	type PageState = {
		params: { table: string };
		url: URL;
	};

	let pageState: PageState = {
		params: { table: 'members' },
		url: new URL('http://localhost/admin/database/tables/members'),
	};
	const pageSubscribers = new Set<(value: PageState) => void>();
	const schemaState: { schema: Record<string, TableSchemaDef> } = { schema: { members: { fields: {} } } };

	return {
		goto: vi.fn(),
		apiFetch: vi.fn(),
		page: {
			get url() { return pageState.url; },
			get params() { return pageState.params; },
			subscribe(run: (value: PageState) => void) {
				run(pageState);
				pageSubscribers.add(run);
				return () => pageSubscribers.delete(run);
			},
			set(url: string) {
				pageState = {
					params: { table: 'members' },
					url: new URL(url),
				};
				for (const run of pageSubscribers) run(pageState);
			},
		},
		schemaStore: {
			subscribe(run: (value: typeof schemaState) => void) {
				run(schemaState);
				return () => undefined;
			},
			loadSchema: vi.fn().mockResolvedValue(null),
			setTableDef(next: TableSchemaDef) {
				schemaState.schema.members = next;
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

vi.mock('$app/state', () => ({
	page: mocks.page,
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
	toastError: vi.fn(),
	toastSuccess: vi.fn(),
}));

vi.mock('$lib/components/database/RecordsTab.svelte', async () => ({
	default: (await import('../../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('$lib/components/database/SchemaTab.svelte', async () => ({
	default: (await import('../../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('$lib/components/database/RulesTab.svelte', async () => ({
	default: (await import('../../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('$lib/components/database/SdkSnippets.svelte', async () => ({
	default: (await import('../../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

import TableDetailPage from './+page.svelte';

describe('table detail page', () => {
	beforeEach(() => {
		mocks.goto.mockReset();
		mocks.apiFetch.mockReset();
		mocks.schemaStore.loadSchema.mockClear();
		mocks.page.set('http://localhost/admin/database/tables/members');
		mocks.schemaStore.setTableDef({ fields: {} });
	});

	it('opens records directly without discovering namespace targets', async () => {
		render(TableDetailPage);
		expect(await screen.findByTestId('mock-database-section')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Records' })).toHaveClass('tab-btn--active');
		expect(screen.queryByText('Choose Workspace')).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /^Query$/ })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Upgrade to Postgres' })).not.toBeInTheDocument();
		expect(mocks.apiFetch).not.toHaveBeenCalled();
	});

	it('preserves record searches when choosing schema or rules tabs', async () => {
		mocks.page.set('http://localhost/admin/database/tables/members?search=row-1');
		render(TableDetailPage);
		await fireEvent.click(screen.getByRole('button', { name: 'Rules' }));
		await waitFor(() => {
			expect(mocks.goto).toHaveBeenCalledWith(
				'/admin/database/tables/members?search=row-1&tab=rules',
				{ replaceState: true },
			);
		});
	});
});
