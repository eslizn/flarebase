import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	apiFetch: vi.fn(),
	toastError: vi.fn(),
	addToast: vi.fn(),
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
	toastError: mocks.toastError,
	addToast: mocks.addToast,
}));

import AuthSettingsPage from './+page.svelte';

function buildSettings(overrides: Record<string, unknown> = {}) {
	return {
		source: 'config',
		providers: ['google'],
		emailAuth: true,
		anonymousAuth: false,
		phoneAuth: false,
		allowedRedirectUrls: ['https://app.example.com/auth/*'],
		session: {
			accessTokenTTL: '15m',
			refreshTokenTTL: '14d',
			maxActiveSessions: 5,
		},
		magicLink: {
			enabled: true,
			autoCreate: false,
			tokenTTL: '20m',
		},
		emailOtp: {
			enabled: false,
			autoCreate: true,
		},
		mfa: {
			totp: false,
		},
		passwordPolicy: {
			minLength: 8,
			requireUppercase: false,
			requireLowercase: false,
			requireNumber: false,
			requireSpecial: false,
			checkLeaked: false,
		},
		passkeys: {
			enabled: true,
			rpName: 'JuneBase',
			rpID: 'flarebase.example',
			origin: ['https://flarebase.example'],
		},
		oauth: {
			google: {
				clientId: 'gid',
				hasClientSecret: true,
			},
			discord: {
				clientId: 'did',
				hasClientSecret: true,
			},
		},
		miniPrograms: {
			wechat: {
				enabled: false,
				appId: null,
				hasAppSecret: false,
			},
		},
		...overrides,
	};
}

describe('auth settings page', () => {
	beforeEach(() => {
		mocks.apiFetch.mockReset();
		mocks.toastError.mockReset();
		mocks.addToast.mockReset();
	});

	it('loads runtime settings, preserves existing masked secrets when left blank, and resets to defaults', async () => {
		const initial = buildSettings();
		const updated = buildSettings({
			source: 'runtime',
			phoneAuth: true,
			mfa: { totp: true },
			providers: ['google', 'discord'],
			miniPrograms: {
				wechat: {
					enabled: true,
					appId: 'wx123',
					hasAppSecret: true,
				},
			},
		});

		mocks.apiFetch.mockImplementation((path: string, opts?: { method?: string }) => {
			if (path === 'data/auth/settings' && !opts?.method) {
				return Promise.resolve(initial);
			}
			if (path === 'data/auth/settings' && opts?.method === 'PUT') {
				return Promise.resolve(updated);
			}
			if (path === 'data/auth/settings' && opts?.method === 'DELETE') {
				return Promise.resolve({ ok: true, settings: initial });
			}
			return Promise.reject(new Error(`Unexpected call: ${path}`));
		});

		render(AuthSettingsPage);

		expect(await screen.findByDisplayValue('gid')).toBeInTheDocument();
		expect(mocks.apiFetch).toHaveBeenCalledWith('data/auth/settings');
		expect(screen.getByText('Config default')).toBeInTheDocument();

		const save = screen.getByRole('button', { name: 'Save Changes' });
		expect(save).toBeDisabled();

		// Enable Phone Auth, MFA TOTP, Discord OAuth (preserving existing secret), and WeChat Mini Program
		await fireEvent.click(screen.getByRole('switch', { name: 'Phone Auth (SMS OTP)' }));
		await fireEvent.click(screen.getByRole('switch', { name: 'MFA (TOTP Authenticator)' }));
		await fireEvent.click(screen.getByRole('switch', { name: 'Enable Discord' }));
		await fireEvent.click(screen.getByRole('switch', { name: 'Enable WeChat Mini Program' }));
		await fireEvent.input(screen.getByLabelText('WeChat AppID'), { target: { value: 'wx123' } });

		// Missing WeChat secret should trigger validation before request
		await fireEvent.click(save);
		expect(mocks.toastError).toHaveBeenCalledWith('WeChat Mini Program requires both an AppID and AppSecret when enabled.');
		expect(mocks.apiFetch).toHaveBeenCalledTimes(1);

		await fireEvent.input(screen.getByLabelText('WeChat AppSecret'), { target: { value: 'wxsecret' } });
		await fireEvent.click(save);

		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith('data/auth/settings', {
				method: 'PUT',
				body: expect.objectContaining({
					phoneAuth: true,
					mfa: { totp: true },
					allowedOAuthProviders: ['google', 'discord'],
					oauth: expect.objectContaining({
						google: { clientId: 'gid' },
						discord: { clientId: 'did' },
					}),
					miniPrograms: {
						wechat: {
							enabled: true,
							appId: 'wx123',
							appSecret: 'wxsecret',
						},
					},
				}),
			});
		});

		// Ensure session.cookie is never included (z.strictObject compatibility)
		const putCall = mocks.apiFetch.mock.calls.find((c) => c[1]?.method === 'PUT');
		expect(putCall?.[1]?.body?.session).not.toHaveProperty('cookie');
		expect(mocks.addToast).toHaveBeenCalledWith({
			type: 'success',
			message: 'Runtime auth settings saved.',
		});

		// Reset to config defaults becomes available once source === 'runtime'
		const resetBtn = await screen.findByRole('button', { name: 'Reset to Config Defaults' });
		await fireEvent.click(resetBtn);
		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith('data/auth/settings', { method: 'DELETE' });
		});
		expect(await screen.findByText('Config default')).toBeInTheDocument();
	});

	it('sends clientSecret: null when clearing a configured OAuth secret', async () => {
		const initial = buildSettings();
		const cleared = buildSettings({
			source: 'runtime',
			providers: [],
			oauth: {
				google: { clientId: 'gid', hasClientSecret: false },
				discord: { clientId: 'did', hasClientSecret: true },
			},
		});

		mocks.apiFetch
			.mockResolvedValueOnce(initial)
			.mockResolvedValueOnce(cleared);

		render(AuthSettingsPage);
		await screen.findByDisplayValue('gid');

		// Disable Google first so clearing its secret passes validation
		await fireEvent.click(screen.getByRole('switch', { name: 'Enable Google' }));
		const clearCheckboxes = screen.getAllByRole('checkbox', { name: 'Clear secret' });
		await fireEvent.click(clearCheckboxes[0]);
		await fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

		await waitFor(() => {
			expect(mocks.apiFetch).toHaveBeenCalledWith('data/auth/settings', {
				method: 'PUT',
				body: expect.objectContaining({
					allowedOAuthProviders: [],
					oauth: expect.objectContaining({
						google: { clientId: 'gid', clientSecret: null },
					}),
				}),
			});
		});
	});

	it('shows an error state when auth settings cannot be loaded', async () => {
		mocks.apiFetch.mockRejectedValue(new Error('settings down'));

		render(AuthSettingsPage);

		await waitFor(() => {
			expect(mocks.toastError).toHaveBeenCalledWith('settings down');
		});
		expect(await screen.findByText('settings down')).toBeInTheDocument();
	});
});
