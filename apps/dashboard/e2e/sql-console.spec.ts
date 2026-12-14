import { expect, test } from '@playwright/test';

import { bootstrapAdminApp, signIn } from './support/adminApp';

test('uses flat table records and rules without retired namespace, SQL or export entry points', async ({ page }) => {
	const mock = await bootstrapAdminApp(page);

	await signIn(page);

	await page.locator('.sidebar').getByRole('link', { name: 'Tables' }).click();
	await expect(page).toHaveURL(/\/admin\/database\/tables$/);

	await page.locator('a[href="/admin/database/tables/posts"]').click();
	await expect(page).toHaveURL(/\/admin\/database\/tables\/posts$/);

	await expect(page.getByRole('button', { name: 'Records' })).toBeVisible();
	await expect(page.getByText('Hello world')).toBeVisible();
	await expect(page.getByLabel('Database filter')).toHaveCount(0);
	await expect(page.getByRole('link', { name: '+ DB', exact: true })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Query', exact: true })).toHaveCount(0);
	await expect(page.locator('.sidebar').getByRole('link', { name: 'SQL', exact: true })).toHaveCount(0);
	await expect(page.locator('.sidebar').getByRole('link', { name: 'Backup', exact: true })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Export CSV', exact: true })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Export JSON', exact: true })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Import CSV', exact: true })).toBeVisible();


	await page.getByRole('button', { name: 'Rules', exact: true }).click();
	await page.getByLabel('Record JSON').fill('{"title":"Hello world"}');
	const simulated = page.waitForRequest((request) => request.url().endsWith('/data/rules-test'));
	await page.getByRole('button', { name: 'Test Rules' }).click();
	expect((await simulated).postDataJSON()).toEqual({
		table: 'posts', auth: null, record: { title: 'Hello world' },
		operations: ['read', 'insert', 'update', 'delete'],
	});
	await expect(page.getByText('Allowed', { exact: false })).toBeVisible();

	mock.assertNoUnhandled();
});
