import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLocaleForTests, type LocalizedString } from '#lib/i18n';

const mocks = vi.hoisted(() => {
	type MenuItem = {
		kind?: 'table' | 'page' | 'link';
		id?: string;
		table?: string;
		label: LocalizedString;
		section?: LocalizedString;
		builtinSection?: string;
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

vi.mock('#lib/app-base', () => ({
	base: '/admin',
}));

vi.mock('#lib/stores/auth', () => ({
	authStore: mocks.authStore,
}));

vi.mock('#lib/stores/schema', () => ({
	schemaStore: mocks.schemaStore,
}));

vi.mock('#lib/login-redirect', () => ({
	markManualLogout: vi.fn(),
}));

vi.mock('#lib/components/ui/ThemeToggle.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

vi.mock('#lib/components/ui/NotificationCenter.svelte', async () => ({
	default: (await import('../../../test/fixtures/MockDatabaseSection.svelte')).default,
}));

import Header from './Header.svelte';

describe('Header collection breadcrumbs', () => {
	beforeEach(() => {
		resetLocaleForTests();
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

	afterEach(() => {
		resetLocaleForTests();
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

	it('switches breadcrumbs and Logout label live via LocaleSwitcher', async () => {
		mocks.schemaStore.set({
			schema: { posts: { fields: {} } },
			menu: [
				{
					table: 'posts',
					label: { en: 'Articles', 'zh-CN': '文章管理' },
					section: { en: 'Content', 'zh-CN': '内容中心' },
				},
			],
		});
		mocks.page.setPath('/admin/collections/posts');
		render(Header);

		expect(screen.getByRole('button', { name: 'Logout' })).toBeInTheDocument();
		const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
		expect(within(breadcrumb).getByText('Content')).toBeInTheDocument();
		expect(within(breadcrumb).getByText('Articles')).toBeInTheDocument();

		const switcher = screen.getByTestId('locale-switcher');
		await fireEvent.change(switcher, { target: { value: 'zh-CN' } });

		expect(screen.getByRole('button', { name: '退出登录' })).toBeInTheDocument();
		expect(within(breadcrumb).getByText('内容中心')).toBeInTheDocument();
		expect(within(breadcrumb).getByText('文章管理')).toBeInTheDocument();
	});

	it('renders localized built-in section titles in breadcrumbs for builtinSection items', async () => {
		mocks.schemaStore.set({
			schema: { user_prefs: { fields: {} } },
			menu: [
				{
					table: 'user_prefs',
					label: { en: 'User Prefs', 'zh-CN': '用户偏好' },
					builtinSection: 'auth',
				},
				{
					kind: 'page',
					id: 'health-check',
					label: { en: 'Health Check', 'zh-CN': '健康检查' },
					builtinSection: 'monitoring',
				},
			],
		});
		mocks.page.setPath('/admin/collections/user_prefs');
		render(Header);

		const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
		expect(within(breadcrumb).getByText('Auth')).toBeInTheDocument();
		expect(within(breadcrumb).getByText('User Prefs')).toBeInTheDocument();

		const switcher = screen.getByTestId('locale-switcher');
		await fireEvent.change(switcher, { target: { value: 'zh-CN' } });

		expect(within(breadcrumb).getByText('认证')).toBeInTheDocument();
		expect(within(breadcrumb).getByText('用户偏好')).toBeInTheDocument();
	});
});
