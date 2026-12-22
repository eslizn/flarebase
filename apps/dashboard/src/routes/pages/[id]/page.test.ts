import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	let pageState = {
		params: { id: 'ops-board' },
		url: new URL('http://localhost/admin/pages/ops-board'),
	};
	let schemaState: {
		schema: Record<string, unknown>;
		menu: Array<Record<string, unknown>>;
		extensions: { enabled: boolean; basePath: string; modules: string[] };
		loading: boolean;
		error: string | null;
	} = {
		schema: {},
		menu: [],
		extensions: { enabled: true, basePath: '/admin/extensions', modules: ['demo-widgets.js'] },
		loading: false,
		error: null,
	};
	const subscribers = new Set<(value: typeof schemaState) => void>();

	return {
		apiFetch: vi.fn(),
		toastSuccess: vi.fn(),
		toastError: vi.fn(),
		page: {
			get params() {
				return pageState.params;
			},
			get url() {
				return pageState.url;
			},
			set(id: string) {
				pageState = {
					params: { id },
					url: new URL(`http://localhost/admin/pages/${id}`),
				};
			},
		},
		schemaStore: {
			subscribe(run: (value: typeof schemaState) => void) {
				run(schemaState);
				subscribers.add(run);
				return () => subscribers.delete(run);
			},
			loadSchema: vi.fn().mockResolvedValue(null),
			set(next: typeof schemaState) {
				schemaState = next;
				for (const sub of subscribers) sub(schemaState);
			},
		},
	};
});

vi.mock('$app/state', () => ({
	page: mocks.page,
}));

vi.mock('$lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('$lib/api', () => ({
	api: {
		fetch: mocks.apiFetch,
	},
}));

vi.mock('$lib/stores/toast.svelte', () => ({
	toastSuccess: mocks.toastSuccess,
	toastError: mocks.toastError,
}));

vi.mock('$lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

vi.mock('$lib/components/extensions/AdminExtensionMount.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

import CustomPage from './+page.svelte';

describe('custom admin page route', () => {
	beforeEach(() => {
		mocks.apiFetch.mockReset();
		mocks.toastSuccess.mockReset();
		mocks.toastError.mockReset();
		mocks.schemaStore.loadSchema.mockClear();
		mocks.apiFetch.mockResolvedValue({ ok: true, message: 'Synced', refresh: true });
		mocks.page.set('ops-board');
		mocks.schemaStore.set({
			schema: {},
			menu: [
				{
					kind: 'page',
					id: 'ops-board',
					label: 'Operations Board',
					icon: 'activity',
					module: 'demo-widgets.js',
					tag: 'demo-ops-board',
					actions: [
						{
							id: 'sync-now',
							label: 'Sync Now',
							scope: 'page',
							variant: 'primary',
							hasHandler: true,
						},
					],
				},
			],
			extensions: { enabled: true, basePath: '/admin/extensions', modules: ['demo-widgets.js'] },
			loading: false,
			error: null,
		});
	});

	it('renders heading, page actions, and extension mount container', async () => {
		render(CustomPage);

		expect(screen.getByRole('heading', { name: 'Operations Board' })).toBeInTheDocument();
		expect(screen.getByTestId('mock-database-section')).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: 'Sync Now' }));
		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith(
				'data/menu/ops-board/actions/sync-now',
				{
					method: 'POST',
					body: { input: {} },
				},
			);
		});
	});

	it('shows not-found state when page id is not registered', async () => {
		mocks.page.set('missing-page');
		render(CustomPage);

		expect(await screen.findByText('Page not found')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Go to Overview' })).toHaveAttribute('href', '/admin/');
	});
});
