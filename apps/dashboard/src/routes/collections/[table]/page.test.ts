import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	type MenuItem = {
		table: string;
		label: string;
		section?: string;
		icon: string;
		tabs: Array<'records' | 'schema' | 'rules' | 'sdk'>;
	};
	type SchemaState = {
		schema: Record<string, { fields: Record<string, unknown> }>;
		menu: MenuItem[];
		loading: boolean;
		error: string | null;
	};

	let pageState = {
		params: { table: 'posts' },
		url: new URL('http://localhost/admin/collections/posts'),
	};
	let schemaState: SchemaState = {
		schema: {},
		menu: [],
		loading: false,
		error: null,
	};
	const subscribers = new Set<(value: SchemaState) => void>();

	return {
		apiFetch: vi.fn(),
		toastSuccess: vi.fn(),
		toastError: vi.fn(),
		goto: vi.fn(),
		page: {
			get params() {
				return pageState.params;
			},
			get url() {
				return pageState.url;
			},
			set(table: string, url: string) {
				pageState = {
					params: { table },
					url: new URL(url),
				};
			},
		},
		schemaStore: {
			subscribe(run: (value: SchemaState) => void) {
				run(schemaState);
				subscribers.add(run);
				return () => subscribers.delete(run);
			},
			loadSchema: vi.fn().mockResolvedValue(null),
			set(next: SchemaState) {
				schemaState = next;
				for (const subscriber of subscribers) subscriber(schemaState);
			},
		},
	};
});

vi.mock('$app/navigation', () => ({
	goto: mocks.goto,
}));

vi.mock('$app/state', () => ({
	page: mocks.page,
}));

vi.mock('#lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('#lib/api', () => ({
	api: {
		fetch: mocks.apiFetch,
	},
}));

vi.mock('#lib/stores/toast.svelte', () => ({
	toastSuccess: mocks.toastSuccess,
	toastError: mocks.toastError,
}));

vi.mock('#lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

vi.mock('#lib/components/extensions/AdminExtensionMount.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('#lib/components/database/RecordsTab.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('#lib/components/database/SchemaTab.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('#lib/components/database/RulesTab.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('#lib/components/database/SdkSnippets.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

import CollectionDetailPage from './+page.svelte';

describe('collection detail page', () => {
	beforeEach(() => {
		mocks.apiFetch.mockReset();
		mocks.apiFetch.mockResolvedValue({ ok: true, message: 'Rebuilt', refresh: true });
		mocks.goto.mockReset();
		mocks.schemaStore.loadSchema.mockClear();
		mocks.page.set('posts', 'http://localhost/admin/collections/posts');
		mocks.schemaStore.set({
			schema: {
				posts: { fields: {} },
				tasks: { fields: {} },
				secret: { fields: {} },
			},
			menu: [
				{ table: 'posts', label: 'Articles', section: 'Content', icon: 'fileText', tabs: ['records'] },
				{ table: 'tasks', label: 'Tasks', icon: 'list', tabs: ['records', 'schema'] },
			],
			loading: false,
			error: null,
		});
	});

	it('renders records-only view without tab bar and shows Open in Tables link', () => {
		render(CollectionDetailPage);

		expect(screen.getByRole('heading', { name: 'Articles' })).toBeInTheDocument();
		expect(screen.getByText('posts')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Open in Tables' })).toHaveAttribute(
			'href',
			'/admin/database/tables/posts',
		);
		expect(screen.queryByRole('button', { name: 'Records' })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Schema' })).not.toBeInTheDocument();
		expect(screen.getByTestId('mock-database-section')).toBeInTheDocument();
	});

	it('renders only configured tabs when multiple tabs are enabled', async () => {
		mocks.page.set('tasks', 'http://localhost/admin/collections/tasks');
		render(CollectionDetailPage);

		expect(screen.getByRole('button', { name: 'Records' })).toHaveClass('tab-btn--active');
		expect(screen.getByRole('button', { name: 'Schema' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Rules' })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'SDK' })).not.toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: 'Schema' }));
		await waitFor(() => {
			expect(mocks.goto).toHaveBeenCalledWith(
				'/admin/collections/tasks?tab=schema',
				{ replaceState: true },
			);
		});
	});

	it('renders customTabs, page actions, and slots.header for extended collections', async () => {
		mocks.page.set('articles-ops', 'http://localhost/admin/collections/articles-ops');
		mocks.schemaStore.set({
			schema: { posts: { fields: {} } },
			menu: [
				{
					kind: 'table',
					id: 'articles-ops',
					table: 'posts',
					label: 'Editorial Queue',
					icon: 'fileText',
					tabs: ['records'],
					actions: [
						{ id: 'rebuild-index', label: 'Rebuild Index', scope: 'page', variant: 'primary', hasHandler: true },
					],
					customTabs: [
						{ id: 'insights', label: 'Insights', module: 'demo-widgets.js', tag: 'demo-insights' },
					],
					slots: {
						header: { module: 'demo-widgets.js', tag: 'demo-header' },
					},
				} as never,
			],
			loading: false,
			error: null,
		});

		render(CollectionDetailPage);

		// One mount for slots.header and one for RecordsTab
		expect(screen.getAllByTestId('mock-database-section').length).toBeGreaterThanOrEqual(2);

		await fireEvent.click(screen.getByRole('button', { name: 'Rebuild Index' }));
		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith(
				'data/menu/articles-ops/actions/rebuild-index',
				{
					method: 'POST',
					body: { input: {} },
				},
			);
		});

		await fireEvent.click(screen.getByRole('button', { name: 'Insights' }));
		await waitFor(() => {
			expect(mocks.goto).toHaveBeenCalledWith(
				'/admin/collections/articles-ops?tab=insights',
				{ replaceState: true },
			);
		});
	});

	it('shows an empty state with Open in Tables link when table is not registered in menu', () => {
		mocks.page.set('secret', 'http://localhost/admin/collections/secret');
		render(CollectionDetailPage);

		expect(screen.getByText('Collection not registered in menu')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Open in Tables' })).toHaveAttribute(
			'href',
			'/admin/database/tables/secret',
		);
	});
});
