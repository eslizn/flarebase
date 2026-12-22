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
