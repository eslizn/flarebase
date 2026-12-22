import { render, screen, within } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	type MenuItem = {
		kind?: 'table' | 'page' | 'link';
		id?: string;
		table?: string;
		label: string;
		section?: string;
	};
	let pageState = { url: new URL('http://localhost/admin/collections/posts') };
	let schemaState: { schema: Record<string, unknown>; menu?: MenuItem[] } = {
		schema: {},
		menu: [],
	};
	const schemaSubscribers = new Set<(value: typeof schemaState) => void>();

	return {
		page: {
			get url() {
				return pageState.url;
			},
			setPath(pathname: string) {
				pageState = { url: new URL(`http://localhost${pathname}`) };
			},
		},
		authStore: {
			subscribe(run: (value: { admin: { email: string } }) => void) {
				run({ admin: { email: 'admin@example.com' } });
				return () => undefined;
			},
			logout: vi.fn(),
		},
		schemaStore: {
			subscribe(run: (value: typeof schemaState) => void) {
				run(schemaState);
				schemaSubscribers.add(run);
				return () => schemaSubscribers.delete(run);
			},
			set(value: typeof schemaState) {
				schemaState = value;
				for (const subscriber of schemaSubscribers) subscriber(schemaState);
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

vi.mock('$lib/stores/auth', () => ({
	authStore: mocks.authStore,
}));

vi.mock('$lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

vi.mock('$lib/login-redirect', () => ({
	markManualLogout: vi.fn(),
}));

vi.mock('$lib/components/ui/ThemeToggle.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('$lib/components/ui/NotificationCenter.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

import Header from './Header.svelte';

describe('Header collection breadcrumbs', () => {
	beforeEach(() => {
		mocks.schemaStore.set({
			schema: { posts: { fields: {} }, tasks: { fields: {} } },
			menu: [
				{ table: 'posts', label: 'Articles', section: 'Content' },
				{ kind: 'table', id: 'articles-ops', table: 'posts', label: 'Editorial Queue', section: 'Ops' },
				{ table: 'tasks', label: 'Tasks' },
				{ kind: 'page', id: 'ops-board', label: 'Ops Board', section: 'Ops' },
				{ kind: 'page', id: 'reports', label: 'Reports' },
			],
		});
	});

	it('renders section and label without linking to /admin/collections', () => {
		mocks.page.setPath('/admin/collections/posts');
		render(Header);

		const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
		expect(within(breadcrumb).getByText('Content').tagName).toBe('SPAN');
		expect(within(breadcrumb).getByText('Articles')).toBeInTheDocument();
		expect(within(breadcrumb).queryByRole('link', { name: 'Content' })).not.toBeInTheDocument();
		expect(within(breadcrumb).queryByRole('link', { name: 'collections' })).not.toBeInTheDocument();
	});

	it('renders only the label for ungrouped collections', () => {
		mocks.page.setPath('/admin/collections/tasks');
		render(Header);

		const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
		expect(within(breadcrumb).getByText('Tasks')).toBeInTheDocument();
		expect(within(breadcrumb).queryByText('collections')).not.toBeInTheDocument();
	});

	it('resolves collection breadcrumbs by menu id distinct from table name', () => {
		mocks.page.setPath('/admin/collections/articles-ops');
		render(Header);

		const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
		expect(within(breadcrumb).getByText('Ops')).toBeInTheDocument();
		expect(within(breadcrumb).getByText('Editorial Queue')).toBeInTheDocument();
	});

	it('renders grouped and ungrouped custom page breadcrumbs without linking to /admin/pages', () => {
		mocks.page.setPath('/admin/pages/ops-board');
		const grouped = render(Header);
		const groupedBreadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
		expect(within(groupedBreadcrumb).getByText('Ops').tagName).toBe('SPAN');
		expect(within(groupedBreadcrumb).getByText('Ops Board')).toBeInTheDocument();
		expect(within(groupedBreadcrumb).queryByRole('link', { name: 'pages' })).not.toBeInTheDocument();
		grouped.unmount();

		mocks.page.setPath('/admin/pages/reports');
		render(Header);
		const ungroupedBreadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
		expect(within(ungroupedBreadcrumb).getByText('Reports')).toBeInTheDocument();
		expect(within(ungroupedBreadcrumb).queryByText('pages')).not.toBeInTheDocument();
	});
});
