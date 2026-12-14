import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	apiFetch: vi.fn(),
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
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

import SettingsPage from './+page.svelte';

const baseConfig = {
	release: false,
	database: { tableCount: 2 },
	storageBuckets: ['avatars'],
	serviceKeyCount: 1,
	serviceKeys: ['service-for-admin'],
	bindings: { kv: ['KV_MAIN'], vectorize: [] },
	auth: { providers: ['google'], anonymousAuth: true },
	miniPrograms: { wechat: false },
	rateLimiting: [{
		group: 'db',
		requests: 100,
		window: '60s',
		binding: { enabled: true, limit: 1000, period: 60, source: 'default' as const },
	}],
};

const baseIntegrations = {
	email: {
		source: 'config' as 'runtime' | 'config' | 'env' | 'none',
		provider: 'resend' as const,
		from: 'no-reply@example.com',
		appName: 'FlareBase',
		domain: null,
		region: null,
		accountId: null,
		binding: null,
		hasApiKey: true,
	},
	push: {
		source: 'none' as const,
		fcm: {
			projectId: null,
			hasServiceAccount: false,
		},
	},
	sms: {
		source: 'none' as const,
		provider: null,
		from: null,
		hasAccountSid: false,
		hasAuthToken: false,
		hasApiKey: false,
		hasApiSecret: false,
	},
	captcha: {
		source: 'none' as const,
		enabled: false,
		siteKey: null,
		hostnames: [],
		siteverifyTimeout: null,
		hasSecretKey: false,
	},
};

describe('settings page', () => {
	beforeEach(() => {
		mocks.apiFetch.mockReset();
		mocks.toastSuccess.mockReset();
		mocks.toastError.mockReset();
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: {
				writeText: vi.fn().mockResolvedValue(undefined),
			},
		});
		vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
	});

	it('renders config/admin summaries without devMode and supports copy', async () => {
		mocks.apiFetch.mockImplementation((path: string) => {
			if (path === 'data/config-info') return Promise.resolve(baseConfig);
			if (path === 'data/settings/integrations') return Promise.resolve(baseIntegrations);
			if (path === 'data/admins') {
				return Promise.resolve({
					admins: [{
						id: 'admin_1',
						email: 'admin@example.com',
						createdAt: '2026-03-01T10:00:00.000Z',
						updatedAt: '2026-03-01T10:00:00.000Z',
					}],
				});
			}
			return Promise.resolve({});
		});

		render(SettingsPage);

		expect(await screen.findByText('admin@example.com')).toBeInTheDocument();
		expect(screen.getByText('service-for-admin')).toBeInTheDocument();
		expect(screen.getByText('Primary D1')).toBeInTheDocument();
		expect(screen.queryByText('Local configuration editing')).not.toBeInTheDocument();
		const level2Headings = screen.getAllByRole('heading', { level: 2 });
		expect(level2Headings).toHaveLength(1);
		expect(level2Headings[0]).toHaveTextContent('Project Info');

		await fireEvent.click(screen.getByTitle('Copy key ID'));
		await waitFor(() => {
			expect(navigator.clipboard.writeText).toHaveBeenCalledWith('service-for-admin');
		});
	});

	it('updates runtime integration settings and resets a section without leaking secrets', async () => {
		let currentIntegrations = structuredClone(baseIntegrations);
		mocks.apiFetch.mockImplementation((path: string, options?: { method?: string; body?: Record<string, unknown> }) => {
			if (path === 'data/config-info') return Promise.resolve(baseConfig);
			if (path === 'data/settings/integrations' && !options?.method) {
				return Promise.resolve(currentIntegrations);
			}
			if (path === 'data/settings/integrations' && options?.method === 'PUT') {
				const emailPatch = options.body?.email as Record<string, unknown> | undefined;
				if (emailPatch) {
					currentIntegrations = {
						...currentIntegrations,
						email: {
							...currentIntegrations.email,
							source: 'runtime',
							provider: (emailPatch.provider as 'resend') ?? null,
							from: (emailPatch.from as string) ?? null,
							appName: (emailPatch.appName as string) ?? null,
							hasApiKey: emailPatch.apiKey === null ? false : Boolean(emailPatch.apiKey || currentIntegrations.email.hasApiKey),
						},
					};
				}
				return Promise.resolve(currentIntegrations);
			}
			if (path === 'data/settings/integrations?section=email' && options?.method === 'DELETE') {
				currentIntegrations = structuredClone(baseIntegrations);
				return Promise.resolve({ ok: true, ...currentIntegrations });
			}
			if (path === 'data/admins') return Promise.resolve({ admins: [] });
			return Promise.resolve({});
		});

		render(SettingsPage);
		expect(await screen.findByText('Runtime Integrations')).toBeInTheDocument();

		const fromInput = screen.getByLabelText('From Address');
		await fireEvent.input(fromInput, { target: { value: 'hello@custom.example' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save Email' }));

		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith('data/settings/integrations', {
				method: 'PUT',
				body: {
					email: {
						provider: 'resend',
						from: 'hello@custom.example',
						appName: 'FlareBase',
						domain: null,
						region: null,
						accountId: null,
						binding: null,
					},
				},
			});
		});
		expect(mocks.toastSuccess).toHaveBeenCalledWith('Email integration settings saved');

		const resetEmailBtn = await screen.findByRole('button', { name: 'Reset Email' });
		await fireEvent.click(resetEmailBtn);

		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith('data/settings/integrations?section=email', {
				method: 'DELETE',
			});
		});
		expect(screen.getByLabelText('From Address')).toHaveValue('no-reply@example.com');
	});

	it('adds admins, changes passwords, and deletes accounts', async () => {
		let adminList = [{
			id: 'admin_1',
			email: 'admin@example.com',
			createdAt: '2026-03-01T10:00:00.000Z',
			updatedAt: '2026-03-01T10:00:00.000Z',
		}];

		mocks.apiFetch.mockImplementation((path: string, options?: { method?: string; body?: Record<string, string> }) => {
			if (path === 'data/config-info') return Promise.resolve(baseConfig);
			if (path === 'data/settings/integrations') return Promise.resolve(baseIntegrations);
			if (path === 'data/admins' && !options?.method) return Promise.resolve({ admins: adminList });
			if (path === 'data/admins' && options?.method === 'POST') {
				adminList = [...adminList, {
					id: 'admin_2',
					email: String(options.body?.email ?? ''),
					createdAt: '2026-03-02T10:00:00.000Z',
					updatedAt: '2026-03-02T10:00:00.000Z',
				}];
				return Promise.resolve({ ok: true });
			}
			if (path === 'data/admins/admin_1/password') return Promise.resolve({ ok: true });
			if (path === 'data/admins/admin_2' && options?.method === 'DELETE') {
				adminList = adminList.filter((admin) => admin.id !== 'admin_2');
				return Promise.resolve({ ok: true });
			}
			return Promise.resolve({});
		});

		render(SettingsPage);
		expect(await screen.findByText('admin@example.com')).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: '+ Add Admin' }));
		await fireEvent.input(screen.getByLabelText('Email'), {
			target: { value: 'second@example.com' },
		});
		await fireEvent.input(screen.getByLabelText('Password'), {
			target: { value: 'Password123!' },
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Create Admin' }));
		await waitFor(() => {
			expect(mocks.toastSuccess).toHaveBeenCalledWith('Admin account created');
		});
		expect(await screen.findByText('second@example.com')).toBeInTheDocument();

		await fireEvent.click(screen.getAllByRole('button', { name: 'Change Password' })[0]);
		await fireEvent.input(screen.getByLabelText('New Password'), {
			target: { value: 'NewPassword123!' },
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));
		await waitFor(() => {
			expect(mocks.toastSuccess).toHaveBeenCalledWith('Password updated');
		});

		await fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
		const confirmDialog = await screen.findByRole('alertdialog', { name: 'Delete Admin Account' });
		await fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Delete' }));
		await waitFor(() => {
			expect(mocks.toastSuccess).toHaveBeenCalledWith('Admin account deleted');
		});
	});
});
