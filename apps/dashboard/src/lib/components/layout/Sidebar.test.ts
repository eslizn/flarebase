import { render, screen, within } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	type MenuItem = {
		kind?: 'table' | 'page' | 'link';
		id?: string;
		table?: string;
		href?: string;
		openInNewTab?: boolean;
		label: string;
		section?: string;
		icon: string;
		tabs?: Array<'records' | 'schema' | 'rules' | 'sdk'>;
	};
	type SchemaState = {
		schema: Record<string, unknown>;
		menu?: MenuItem[];
	};
	type PageState = {
		url: URL;
	};

	let schemaState: SchemaState = { schema: {}, menu: [] };
	let pageState: PageState = { url: new URL('http://localhost/admin/') };
	const schemaSubscribers = new Set<(value: SchemaState) => void>();

	return {
		page: {
			get url() {
				return pageState.url;
			},
			setPath(pathname: string) {
				pageState = { url: new URL(`http://localhost${pathname}`) };
			},
		},
		schemaStore: {
			subscribe(run: (value: SchemaState) => void) {
				run(schemaState);
				schemaSubscribers.add(run);
				return () => schemaSubscribers.delete(run);
			},
			set(value: SchemaState) {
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

vi.mock('$lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

import Sidebar from './Sidebar.svelte';

describe('Sidebar admin.menu rendering', () => {
	beforeEach(() => {
		mocks.page.setPath('/admin/');
		mocks.schemaStore.set({
			schema: {
				order: { fields: {} },
				orders: { fields: {} },
				tasks: { fields: {} },
			},
			menu: [
				{ table: 'tasks', label: 'Tasks', icon: 'list', tabs: ['records'] },
				{ table: 'order', label: 'Order', section: 'Sales', icon: 'tag', tabs: ['records'] },
				{ table: 'orders', label: 'Orders', section: 'Sales', icon: 'shoppingBag', tabs: ['records'] },
				{ kind: 'page', id: 'ops-board', label: 'Ops Board', section: 'Ops', icon: 'activity' },
				{ kind: 'link', id: 'ext-docs', label: 'External Docs', section: 'Ops', href: 'https://example.com/docs', icon: 'globe', openInNewTab: true },
			],
		});
	});

	it('renders ungrouped and sectioned custom items above Auth while keeping Tables intact', () => {
		render(Sidebar);

		const ungrouped = screen.getByTestId('custom-menu-ungrouped');
		const salesSections = screen.getAllByTestId('custom-menu-section');
		const salesSection = salesSections[0];
		const authHeading = screen.getByText('Auth', { selector: '.sidebar__section-title' });
		const tablesLink = screen.getByRole('link', { name: 'Tables' });

		expect(within(ungrouped).getByRole('link', { name: 'Tasks' })).toHaveAttribute('href', '/admin/collections/tasks');
		expect(within(salesSection).getByText('Sales')).toBeInTheDocument();
		expect(within(salesSection).getByRole('link', { name: 'Orders' })).toHaveAttribute('href', '/admin/collections/orders');
		expect(tablesLink).toHaveAttribute('href', '/admin/database/tables');

		expect(
			ungrouped.compareDocumentPosition(salesSection) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(
			salesSection.compareDocumentPosition(authHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it('uses boundary-safe active matching for similar collection names and Tables', () => {
		mocks.page.setPath('/admin/collections/orders');
		render(Sidebar);

		expect(screen.getByRole('link', { name: 'Orders' })).toHaveClass('sidebar__link--active');
		expect(screen.getByRole('link', { name: 'Order' })).not.toHaveClass('sidebar__link--active');
		expect(screen.getByRole('link', { name: 'Tables' })).not.toHaveClass('sidebar__link--active');
	});

	it('renders page items with active matching and external links with safe new-tab attributes', () => {
		mocks.page.setPath('/admin/pages/ops-board');
		render(Sidebar);

		const pageLink = screen.getByRole('link', { name: 'Ops Board' });
		expect(pageLink).toHaveAttribute('href', '/admin/pages/ops-board');
		expect(pageLink).toHaveClass('sidebar__link--active');

		const extLink = screen.getByRole('link', { name: 'External Docs' });
		expect(extLink).toHaveAttribute('href', 'https://example.com/docs');
		expect(extLink).toHaveAttribute('target', '_blank');
		expect(extLink).toHaveAttribute('rel', 'noopener noreferrer');
		expect(extLink).not.toHaveClass('sidebar__link--active');
	});
});
