import { expect, test } from '@playwright/test';

import { bootstrapAdminApp, signIn } from './support/adminApp';
import { monitorBrowserDiagnostics } from './support/browserDiagnostics';

test('renders registered admin.menu tables as top-level collections while keeping Tables intact', async ({ page }) => {
	const diagnostics = monitorBrowserDiagnostics(page);
	const mock = await bootstrapAdminApp(page, {
		menu: [
			{
				table: 'posts',
				label: 'Articles',
				section: 'Content',
				icon: 'fileText',
				tabs: ['records'],
			},
			{
				table: 'tasks',
				label: 'Tasks',
				icon: 'list',
				tabs: ['records', 'schema'],
			},
		],
	});

	await signIn(page);

	const sidebar = page.locator('aside.sidebar');
	await expect(sidebar.getByTestId('custom-menu-section').getByText('Content')).toBeVisible();
	await expect(sidebar.getByRole('link', { name: 'Articles' })).toBeVisible();
	await expect(sidebar.getByTestId('custom-menu-ungrouped').getByRole('link', { name: 'Tasks' })).toBeVisible();
	await expect(sidebar.getByRole('link', { name: 'Tables' })).toBeVisible();

	await sidebar.getByRole('link', { name: 'Articles' }).click();
	await expect(page).toHaveURL(/\/admin\/collections\/posts$/);
	await expect(page.getByRole('heading', { name: 'Articles' })).toBeVisible();
	await expect(page.locator('.tables-sidebar')).toHaveCount(0);
	await expect(page.getByText('Hello world')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Schema' })).toHaveCount(0);
	await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Content');
	await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Articles');
	await expect(sidebar.getByRole('link', { name: 'Tables' })).not.toHaveClass(/sidebar__link--active/);
	await expect(sidebar.getByRole('link', { name: 'Articles' })).toHaveClass(/sidebar__link--active/);

	await page.getByRole('link', { name: 'Open in Tables' }).click();
	await expect(page).toHaveURL(/\/admin\/database\/tables\/posts$/);
	await expect(page.locator('.tables-sidebar')).toBeVisible();
	await expect(page.locator('.tables-sidebar').getByRole('link', { name: 'posts' })).toBeVisible();
	await expect(page.locator('.tables-sidebar').getByRole('link', { name: 'tasks' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Records' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Schema' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Rules' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'SDK' })).toBeVisible();

	await sidebar.getByRole('link', { name: 'Tasks' }).click();
	await expect(page).toHaveURL(/\/admin\/collections\/tasks$/);
	await expect(page.getByRole('button', { name: 'Records' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Schema' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Rules' })).toHaveCount(0);
	await page.getByRole('button', { name: 'Schema' }).click();
	await expect(page).toHaveURL(/\/admin\/collections\/tasks\?tab=schema$/);

	diagnostics.assertNoUnexpectedErrors();
	mock.assertNoUnhandled();
});

test('supports declarative collection views/actions/slots, custom pages with Web Components, and external links', async ({ page }) => {
	const diagnostics = monitorBrowserDiagnostics(page);

	await page.route(/\/admin\/extensions\/demo-widgets\.js(\?.*)?$/, async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/javascript',
			body: `
				class DemoHeaderBanner extends HTMLElement {
					connectedCallback() {
						this.render();
					}
					set context(value) {
						this._ctx = value;
						this.render();
					}
					set props(value) {
						this._props = value;
						this.render();
					}
					render() {
						const title = (this._props && this._props.title) || 'Banner';
						const menuId = (this._ctx && this._ctx.menuId) || '';
						this.textContent = title + ' [' + menuId + ']';
						this.setAttribute('data-testid', 'demo-header-banner');
					}
				}
				class DemoDetailFooter extends HTMLElement {
					connectedCallback() {
						this.render();
					}
					set context(value) {
						this._ctx = value;
						this.render();
					}
					render() {
						const rowId = (this._ctx && this._ctx.row && this._ctx.row.id) || '';
						this.textContent = 'Footer for ' + rowId;
						this.setAttribute('data-testid', 'demo-detail-footer');
					}
				}
				class DemoInsightsTab extends HTMLElement {
					connectedCallback() {
						this.textContent = 'Custom Insights Tab Ready';
						this.setAttribute('data-testid', 'demo-insights-tab');
					}
				}
				class DemoOpsBoard extends HTMLElement {
					connectedCallback() {
						this.render();
					}
					set flarebase(host) {
						this._host = host;
					}
					set props(value) {
						this._props = value;
						this.render();
					}
					set context(value) {
						this._ctx = value;
						this.render();
					}
					render() {
						this.innerHTML = '';
						const info = document.createElement('div');
						info.setAttribute('data-testid', 'demo-ops-info');
						const envLabel = (this._props && this._props.env) || 'unknown';
						const tick = (this._ctx && this._ctx.refreshTick) || 0;
						info.textContent = 'Ops env=' + envLabel + ' tick=' + tick;
						const btn = document.createElement('button');
						btn.type = 'button';
						btn.textContent = 'Run Widget Sync';
						btn.addEventListener('click', async () => {
							await this._host.runAction('ops-board', 'sync-now', { input: { mode: 'fast' } });
							this.dispatchEvent(new CustomEvent('flarebase:refresh', { bubbles: true }));
						});
						this.append(info, btn);
					}
				}
				if (!customElements.get('demo-header-banner')) customElements.define('demo-header-banner', DemoHeaderBanner);
				if (!customElements.get('demo-detail-footer')) customElements.define('demo-detail-footer', DemoDetailFooter);
				if (!customElements.get('demo-insights-tab')) customElements.define('demo-insights-tab', DemoInsightsTab);
				if (!customElements.get('demo-ops-board')) customElements.define('demo-ops-board', DemoOpsBoard);
			`,
		});
	});

	const mock = await bootstrapAdminApp(page, {
		schema: {
			users: { fields: { email: { type: 'text' } } },
			posts: {
				fields: {
					title: { type: 'text' },
					status: { type: 'text' },
				},
			},
		},
		records: {
			posts: [
				{ id: 'post_draft', title: 'Draft Story', status: 'draft' },
				{ id: 'post_live', title: 'Live Story', status: 'published' },
			],
		},
		extensions: {
			enabled: true,
			basePath: '/admin/extensions',
			modules: ['demo-widgets.js'],
		},
		actionHandler: (call, state) => {
			if (call.actionId === 'approve' && Array.isArray(call.body.ids)) {
				const targetId = String(call.body.ids[0]);
				const row = state.records.posts?.find((entry) => entry.id === targetId);
				if (row) row.status = 'published';
				return { body: { ok: true, message: 'Approved record', refresh: true } };
			}
			return { body: { ok: true, message: 'Action completed', refresh: true } };
		},
		menu: [
			{
				kind: 'table',
				id: 'articles-ops',
				table: 'posts',
				label: 'Editorial Queue',
				section: 'Ops',
				icon: 'fileText',
				tabs: ['records'],
				operations: {
					create: false,
					update: true,
					delete: false,
					import: false,
					export: true,
					duplicate: false,
				},
				columns: [
					{ field: 'title', label: 'Headline', width: 220 },
					{
						field: 'status',
						label: 'State',
						format: 'badge',
						badgeColors: { draft: 'warning', published: 'success' },
					},
				],
				views: [
					{ id: 'drafts', label: 'Drafts', filter: [['status', '==', 'draft']] },
					{ id: 'published', label: 'Published', filter: [['status', '==', 'published']] },
				],
				filters: [
					{
						field: 'status',
						label: 'Status Filter',
						type: 'select',
						operator: '==',
						options: [
							{ label: 'Draft', value: 'draft' },
							{ label: 'Published', value: 'published' },
						],
					},
				],
				actions: [
					{
						id: 'approve',
						label: 'Approve',
						scope: 'row',
						variant: 'primary',
						when: { field: 'status', equals: 'draft' },
						confirm: { title: 'Approve Record', message: 'Confirm approval', confirmLabel: 'Confirm Approve' },
						fields: [{ name: 'reason', label: 'Reason', type: 'text', required: true }],
						hasHandler: true,
					},
					{
						id: 'bulk-archive',
						label: 'Archive Selected',
						scope: 'bulk',
						variant: 'danger',
						hasHandler: true,
					},
					{
						id: 'rebuild-index',
						label: 'Rebuild Index',
						scope: 'page',
						variant: 'default',
						hasHandler: true,
					},
				],
				customTabs: [
					{ id: 'insights', label: 'Insights', module: 'demo-widgets.js', tag: 'demo-insights-tab' },
				],
				slots: {
					header: { module: 'demo-widgets.js', tag: 'demo-header-banner', props: { title: 'Editorial KPI' } },
					detailFooter: { module: 'demo-widgets.js', tag: 'demo-detail-footer' },
				},
			},
			{
				kind: 'page',
				id: 'ops-board',
				label: 'Ops Board',
				section: 'Ops',
				icon: 'activity',
				module: 'demo-widgets.js',
				tag: 'demo-ops-board',
				props: { env: 'prod' },
				actions: [
					{ id: 'sync-now', label: 'Sync Now', scope: 'page', variant: 'primary', hasHandler: true },
				],
			},
			{
				kind: 'link',
				id: 'ext-docs',
				label: 'External Docs',
				section: 'Ops',
				href: 'https://example.com/docs',
				icon: 'globe',
				openInNewTab: true,
			},
		],
	});

	await signIn(page);

	const sidebar = page.locator('aside.sidebar');
	const extDocs = sidebar.getByRole('link', { name: 'External Docs' });
	await expect(extDocs).toHaveAttribute('href', 'https://example.com/docs');
	await expect(extDocs).toHaveAttribute('target', '_blank');
	await expect(extDocs).toHaveAttribute('rel', 'noopener noreferrer');

	// Navigate to extended collection
	await sidebar.getByRole('link', { name: 'Editorial Queue' }).click();
	await expect(page).toHaveURL(/\/admin\/collections\/articles-ops$/);
	await expect(page.getByTestId('demo-header-banner')).toHaveText('Editorial KPI [articles-ops]');

	// Disabled create/delete/import ops
	await expect(page.getByRole('button', { name: '+ Add Row' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Import CSV' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible();

	// Custom column headers and default preset view (Drafts)
	await expect(page.getByRole('button', { name: 'Headline', exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'State', exact: true })).toBeVisible();
	await expect(page.getByText('Draft Story')).toBeVisible();
	await expect(page.getByText('Live Story')).toHaveCount(0);

	// Badge rendering
	await expect(page.locator('.dg-badge--warning')).toHaveText('draft');

	// Page action button
	await page.getByRole('button', { name: 'Rebuild Index' }).click();
	await expect.poll(() =>
		mock.state.actionCalls.some((c) => c.menuId === 'articles-ops' && c.actionId === 'rebuild-index'),
	).toBe(true);

	// Row action modal with required field
	await page.getByRole('button', { name: 'Approve' }).click();
	await expect(page.getByText('Confirm approval')).toBeVisible();
	await page.getByLabel('Reason').fill('Editorial sign-off');
	await page.getByRole('button', { name: 'Confirm Approve' }).click();
	await expect.poll(() =>
		mock.state.actionCalls.some(
			(c) =>
				c.menuId === 'articles-ops' &&
				c.actionId === 'approve' &&
				(c.body.input as Record<string, unknown>)?.reason === 'Editorial sign-off',
		),
	).toBe(true);

	// Switch view to All & test field filter (Draft Story was approved to published above)
	await page.getByRole('tab', { name: 'All' }).click();
	await expect(page.getByText('Live Story')).toBeVisible();
	await expect(page.getByText('Draft Story')).toBeVisible();
	await page.getByLabel('Status Filter').selectOption('draft');
	await expect(page.getByText('No records match your filters.')).toBeVisible();
	await page.getByRole('button', { name: 'Reset filters' }).click();
	await expect(page.getByText('Live Story')).toBeVisible();

	// Bulk action
	const rowCheckbox = page.locator('tbody tr input[type="checkbox"]').first();
	await rowCheckbox.check();
	await page.getByRole('button', { name: 'Archive Selected' }).click();
	await expect.poll(() =>
		mock.state.actionCalls.some((c) => c.menuId === 'articles-ops' && c.actionId === 'bulk-archive'),
	).toBe(true);

	// Inspect row detail footer slot
	await page.locator('button[title="Inspect"]').first().click();
	await expect(page.getByTestId('demo-detail-footer')).toContainText('Footer for post_');
	await page.keyboard.press('Escape');

	// Custom tab
	await page.getByRole('button', { name: 'Insights' }).click();
	await expect(page).toHaveURL(/\/admin\/collections\/articles-ops\?tab=insights$/);
	await expect(page.getByTestId('demo-insights-tab')).toHaveText('Custom Insights Tab Ready');

	// Custom page with Web Component calling el.flarebase.runAction & refresh event
	await sidebar.getByRole('link', { name: 'Ops Board' }).click();
	await expect(page).toHaveURL(/\/admin\/pages\/ops-board$/);
	await expect(page.getByTestId('demo-ops-info')).toHaveText('Ops env=prod tick=0');
	await page.getByRole('button', { name: 'Run Widget Sync' }).click();
	await expect.poll(() =>
		mock.state.actionCalls.some(
			(c) =>
				c.menuId === 'ops-board' &&
				c.actionId === 'sync-now' &&
				(c.body.input as Record<string, unknown>)?.mode === 'fast',
		),
	).toBe(true);
	await expect(page.getByTestId('demo-ops-info')).toHaveText('Ops env=prod tick=1');

	diagnostics.assertNoUnexpectedErrors();
	mock.assertNoUnhandled();
});

test('switches locale live across framework chrome, business LocalizedString/$t: entries, and Web Components without remounting', async ({ page }) => {
	const diagnostics = monitorBrowserDiagnostics(page);

	await page.route(/\/admin\/extensions\/i18n-widget\.js(\?.*)?$/, async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/javascript',
			body: `
				class I18nBanner extends HTMLElement {
					constructor() {
						super();
						this._mounts = 0;
						this._onLocale = () => this.render();
					}
					connectedCallback() {
						this._mounts += 1;
						this.addEventListener('flarebase:locale-change', this._onLocale);
						this.render();
					}
					disconnectedCallback() {
						this.removeEventListener('flarebase:locale-change', this._onLocale);
					}
					set flarebase(host) {
						this._host = host;
						this.render();
					}
					set props(value) {
						this._props = value;
						this.render();
					}
					render() {
						const host = this._host;
						const locale = host ? host.locale : 'unknown';
						const heading = host ? host.t('banner.title', { locale }) : '';
						const sub = host ? host.tText(this._props && this._props.subtitle) : '';
						this.setAttribute('data-testid', 'i18n-banner');
						this.textContent = heading + ' | ' + sub + ' | mounts=' + this._mounts;
					}
				}
				if (!customElements.get('i18n-banner')) customElements.define('i18n-banner', I18nBanner);
			`,
		});
	});

	const mock = await bootstrapAdminApp(page, {
		schema: {
			orders: {
				fields: {
					title: { type: 'text' },
					status: { type: 'text' },
				},
			},
		},
		records: {
			orders: [{ id: 'ord_1', title: 'Alpha Order', status: 'paid' }],
		},
		extensions: {
			enabled: true,
			basePath: '/admin/extensions',
			modules: ['i18n-widget.js'],
		},
		i18n: {
			defaultLocale: 'en',
			locales: ['en', 'zh-CN'],
			messages: {
				en: {
					'orders.exportAction': 'Export Summary',
					'banner.title': 'Widget ({locale})',
				},
				'zh-CN': {
					'orders.exportAction': '导出汇总',
					'banner.title': '扩展组件 ({locale})',
				},
			},
		},
		menu: [
			{
				kind: 'table',
				id: 'orders-i18n',
				table: 'orders',
				label: { en: 'Orders', 'zh-CN': '订单管理' },
				section: { en: 'Commerce', 'zh-CN': '交易中心' },
				icon: 'shoppingBag',
				tabs: ['records'],
				columns: [
					{ field: 'title', label: { en: 'Order Title', 'zh-CN': '订单标题' }, width: 220 },
					{ field: 'status', label: { en: 'Order Status', 'zh-CN': '订单状态' } },
				],
				actions: [
					{ id: 'export-summary', label: '$t:orders.exportAction', scope: 'page', hasHandler: true },
				],
				slots: {
					header: {
						module: 'i18n-widget.js',
						tag: 'i18n-banner',
						props: { subtitle: { en: 'Live subtitle', 'zh-CN': '实时副标题' } },
					},
				},
			},
		],
	});

	await signIn(page);

	const sidebar = page.locator('aside.sidebar');
	const switcher = page.getByTestId('locale-switcher');
	await expect(switcher).toHaveValue('en');
	await expect(sidebar.getByRole('link', { name: 'Overview' }).first()).toHaveAttribute('href', '/admin/');
	await expect(page.getByRole('button', { name: 'Logout' })).toBeVisible();
	await expect(sidebar.getByTestId('custom-menu-section').getByText('Commerce')).toBeVisible();

	await sidebar.getByRole('link', { name: 'Orders' }).click();
	await expect(page).toHaveURL(/\/admin\/collections\/orders-i18n$/);
	await expect(page.getByRole('button', { name: 'Order Title', exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Export Summary' })).toBeVisible();
	await expect(page.getByTestId('i18n-banner')).toHaveText('Widget (en) | Live subtitle | mounts=1');

	// Switch to Simplified Chinese live
	await switcher.selectOption('zh-CN');
	await expect(sidebar.getByRole('link', { name: '概览' }).first()).toHaveAttribute('href', '/admin/');
	await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
	await expect(sidebar.getByTestId('custom-menu-section').getByText('交易中心')).toBeVisible();
	await expect(sidebar.getByRole('link', { name: '订单管理' })).toBeVisible();
	await expect(page.getByRole('button', { name: '订单标题', exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: '导出汇总' })).toBeVisible();
	await expect(page.getByTestId('i18n-banner')).toHaveText('扩展组件 (zh-CN) | 实时副标题 | mounts=1');

	// Switch back to English live
	await switcher.selectOption('en');
	await expect(sidebar.getByRole('link', { name: 'Overview' }).first()).toHaveAttribute('href', '/admin/');
	await expect(page.getByRole('button', { name: 'Logout' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Order Title', exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Export Summary' })).toBeVisible();
	await expect(page.getByTestId('i18n-banner')).toHaveText('Widget (en) | Live subtitle | mounts=1');

	diagnostics.assertNoUnexpectedErrors();
	mock.assertNoUnhandled();
});
