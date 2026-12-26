import { render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { resetLocaleForTests, setLocale, type LocalizedString } from '#lib/i18n';

const mocks = vi.hoisted(() => {
	type MenuItem = {
		kind?: 'table' | 'page' | 'link';
		id?: string;
		table?: string;
		href?: string;
		openInNewTab?: boolean;
		label: LocalizedString;
		section?: LocalizedString;
		builtinSection?: string;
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

vi.mock('#lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('#lib/stores/schema', () => ({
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

	it('merges table, page, and external link items into built-in sections without duplicating them', async () => {
		mocks.page.setPath('/admin/collections/user_prefs');
		mocks.schemaStore.set({
			schema: { user_prefs: { fields: {} }, schedule_runs: { fields: {} } },
			menu: [
				{
					table: 'user_prefs',
					label: { en: 'User Prefs', 'zh-CN': '用户偏好' },
					builtinSection: 'auth',
					icon: 'settings',
					tabs: ['records'],
				},
				{
					kind: 'page',
					id: 'health-check',
					label: { en: 'Health Check', 'zh-CN': '健康检查' },
					builtinSection: 'monitoring',
					icon: 'live',
				},
				{
					kind: 'link',
					id: 'ops-runbook',
					label: { en: 'Runbook', 'zh-CN': '运维手册' },
					href: 'https://example.com/runbook',
					builtinSection: 'system',
					icon: 'apiDocs',
					openInNewTab: true,
				},
				{
					table: 'schedule_runs',
					label: { en: 'Schedule Runs', 'zh-CN': '调度日志' },
					builtinSection: 'monitoring',
					icon: 'logs',
					tabs: ['records'],
				},
			],
		});

		const { container } = render(Sidebar);
		expect(screen.queryByTestId('custom-menu-ungrouped')).not.toBeInTheDocument();
		expect(screen.queryByTestId('custom-menu-section')).not.toBeInTheDocument();

		const authSection = container.querySelector('[data-section-id="auth"]') as HTMLElement;
		const monitoringSection = container.querySelector('[data-section-id="monitoring"]') as HTMLElement;
		const systemSection = container.querySelector('[data-section-id="system"]') as HTMLElement;

		const prefsLink = within(authSection).getByRole('link', { name: 'User Prefs' });
		expect(prefsLink).toHaveAttribute('href', '/admin/collections/user_prefs');
		expect(prefsLink).toHaveClass('sidebar__link--active');

		const emailTemplatesLink = within(authSection).getByRole('link', { name: 'Email Templates' });
		expect(emailTemplatesLink.compareDocumentPosition(prefsLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		const monitoringLinks = within(monitoringSection).getAllByRole('link').map((el) => el.textContent?.trim());
		expect(monitoringLinks).toEqual(['Logs', 'Live', 'Health Check', 'Schedule Runs']);

		const runbookLink = within(systemSection).getByRole('link', { name: 'Runbook' });
		expect(runbookLink).toHaveAttribute('href', 'https://example.com/runbook');
		expect(runbookLink).toHaveAttribute('target', '_blank');
		expect(runbookLink).toHaveAttribute('rel', 'noopener noreferrer');
		expect(runbookLink).not.toHaveClass('sidebar__link--active');

		setLocale('zh-CN');
		await tick();

		expect(within(authSection).getByText('认证')).toBeInTheDocument();
		expect(within(authSection).getByRole('link', { name: '用户偏好' })).toBeInTheDocument();
		expect(within(monitoringSection).getByText('监控')).toBeInTheDocument();
		expect(within(monitoringSection).getByRole('link', { name: '健康检查' })).toBeInTheDocument();
		expect(within(monitoringSection).getByRole('link', { name: '调度日志' })).toBeInTheDocument();
	});
});
