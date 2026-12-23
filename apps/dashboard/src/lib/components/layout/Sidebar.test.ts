import { render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { resetLocaleForTests, setLocale, type LocalizedString } from '$lib/i18n';

const mocks = vi.hoisted(() => {
	type MenuItem = {
		kind?: 'table' | 'page' | 'link';
		id?: string;
		table?: string;
		href?: string;
		openInNewTab?: boolean;
		label: LocalizedString;
		section?: LocalizedString;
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
		resetLocaleForTests();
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

	afterEach(() => {
		resetLocaleForTests();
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

	it('updates LocalizedString menu sections and built-in nav live on locale change', async () => {
		mocks.schemaStore.set({
			schema: { orders: { fields: {} } },
			menu: [
				{
					table: 'orders',
					label: { en: 'Orders', 'zh-CN': '订单管理' },
					section: { en: 'Commerce', 'zh-CN': '交易中心' },
					icon: 'shoppingBag',
				},
			],
		});
		render(Sidebar);

		expect(screen.getByRole('link', { name: 'Tables' })).toBeInTheDocument();
		expect(screen.getAllByRole('link', { name: 'Overview' })[0]).toHaveAttribute('href', '/admin/');
		expect(screen.getByText('Commerce')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Orders' })).toBeInTheDocument();

		setLocale('zh-CN');
		await tick();

		expect(screen.getByRole('link', { name: '数据表' })).toBeInTheDocument();
		expect(screen.getAllByRole('link', { name: '概览' })[0]).toHaveAttribute('href', '/admin/');
		expect(screen.getByText('交易中心')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: '订单管理' })).toBeInTheDocument();
	});
});
