<script lang="ts">
	import { base } from '$lib/app-base';
	import { onMount } from 'svelte';
	import { api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { addToast, toastError } from '$lib/stores/toast.svelte';
	import PageShell from '$lib/components/layout/PageShell.svelte';
	import { authDocs } from '$lib/docs-links';
	import Button from '$lib/components/ui/Button.svelte';
	import Badge from '$lib/components/ui/Badge.svelte';
	import Input from '$lib/components/ui/Input.svelte';
	import Toggle from '$lib/components/ui/Toggle.svelte';

	const OAUTH_PROVIDERS = [
		{ id: 'google', label: 'Google' },
		{ id: 'github', label: 'GitHub' },
		{ id: 'apple', label: 'Apple' },
		{ id: 'discord', label: 'Discord' },
		{ id: 'microsoft', label: 'Microsoft' },
		{ id: 'facebook', label: 'Facebook' },
		{ id: 'kakao', label: 'Kakao' },
		{ id: 'naver', label: 'Naver' },
		{ id: 'x', label: 'X' },
		{ id: 'reddit', label: 'Reddit' },
		{ id: 'line', label: 'Line' },
		{ id: 'slack', label: 'Slack' },
		{ id: 'spotify', label: 'Spotify' },
		{ id: 'twitch', label: 'Twitch' },
	] as const;

	type OAuthProviderId = (typeof OAUTH_PROVIDERS)[number]['id'];

	interface AuthSettings {
		source?: 'runtime' | 'config';
		providers: string[];
		emailAuth: boolean;
		anonymousAuth: boolean;
		phoneAuth?: boolean;
		allowedRedirectUrls: string[];
		session: {
			accessTokenTTL: string | null;
			refreshTokenTTL: string | null;
			maxActiveSessions: number | null;
		};
		magicLink: {
			enabled: boolean;
			autoCreate: boolean;
			tokenTTL: string | null;
		};
		emailOtp: {
			enabled: boolean;
			autoCreate: boolean;
		};
		mfa?: {
			totp: boolean;
		};
		passwordPolicy?: {
			minLength: number | null;
			requireUppercase: boolean;
			requireLowercase: boolean;
			requireNumber: boolean;
			requireSpecial: boolean;
			checkLeaked: boolean;
		};
		passkeys: {
			enabled: boolean;
			rpName: string | null;
			rpID: string | null;
			origin: string[];
		};
		oauth?: Partial<Record<string, {
			clientId: string | null;
			hasClientSecret?: boolean;
		}>>;
		miniPrograms?: {
			wechat?: {
				enabled: boolean;
				appId: string | null;
				hasAppSecret?: boolean;
			};
		};
	}

	interface SharedAuthSettingsForm {
		emailAuth: boolean;
		anonymousAuth: boolean;
		phoneAuth: boolean;
		mfaTotp: boolean;
		allowedRedirectUrlsText: string;
		sessionAccessTokenTTL: string;
		sessionRefreshTokenTTL: string;
		sessionMaxActiveSessions: string;
		magicLinkEnabled: boolean;
		magicLinkAutoCreate: boolean;
		magicLinkTokenTTL: string;
		emailOtpEnabled: boolean;
		emailOtpAutoCreate: boolean;
		passwordMinLength: string;
		passwordRequireUppercase: boolean;
		passwordRequireLowercase: boolean;
		passwordRequireNumber: boolean;
		passwordRequireSpecial: boolean;
		passwordCheckLeaked: boolean;
		passkeysEnabled: boolean;
		passkeysRpName: string;
		passkeysRpID: string;
		passkeysOriginText: string;
		wechatEnabled: boolean;
		wechatAppId: string;
		wechatAppSecret: string;
		wechatHasAppSecret: boolean;
		wechatClearAppSecret: boolean;
	}

	type OAuthSettingsForm = Record<OAuthProviderId, {
		enabled: boolean;
		clientId: string;
		clientSecret: string;
		hasClientSecret: boolean;
		clearClientSecret: boolean;
	}>;

	type SavePayload = {
		emailAuth: boolean;
		anonymousAuth: boolean;
		phoneAuth: boolean;
		allowedOAuthProviders: OAuthProviderId[];
		allowedRedirectUrls: string[];
		session: {
			accessTokenTTL: string | null;
			refreshTokenTTL: string | null;
			maxActiveSessions: number | null;
		};
		magicLink: {
			enabled: boolean;
			autoCreate: boolean;
			tokenTTL: string | null;
		};
		emailOtp: {
			enabled: boolean;
			autoCreate: boolean;
		};
		mfa: {
			totp: boolean;
		};
		passwordPolicy: {
			minLength: number | null;
			requireUppercase: boolean;
			requireLowercase: boolean;
			requireNumber: boolean;
			requireSpecial: boolean;
			checkLeaked: boolean;
		};
		passkeys: {
			enabled: boolean;
			rpName: string | null;
			rpID: string | null;
			origin: string[];
		};
		oauth: Record<OAuthProviderId, {
			clientId: string | null;
			clientSecret?: string | null;
		}>;
		miniPrograms: {
			wechat: {
				enabled: boolean;
				appId: string | null;
				appSecret?: string | null;
			};
		};
	};

	let loading = $state(true);
	let saving = $state(false);
	let resettingDefaults = $state(false);
	let loadError = $state('');
	let source = $state<'runtime' | 'config'>('config');
	let sharedForm = $state<SharedAuthSettingsForm | null>(null);
	let savedSharedForm = $state<SharedAuthSettingsForm | null>(null);
	let oauthForm = $state<OAuthSettingsForm | null>(null);
	let savedOAuthForm = $state<OAuthSettingsForm | null>(null);

	function normalizeLines(value: string): string[] {
		return value
			.split(/\r?\n/)
			.map((entry) => entry.trim())
			.filter(Boolean);
	}

	function normalizeOptionalString(value: string): string | null {
		const trimmed = value.trim();
		return trimmed ? trimmed : null;
	}

	function normalizeOptionalInt(value: string): number | null {
		const trimmed = value.trim();
		if (!trimmed) return null;
		const parsed = Number(trimmed);
		return Number.isInteger(parsed) ? parsed : null;
	}

	function cloneSharedForm(form: SharedAuthSettingsForm): SharedAuthSettingsForm {
		return { ...form };
	}

	function toSharedForm(data: AuthSettings): SharedAuthSettingsForm {
		return {
			emailAuth: data.emailAuth !== false,
			anonymousAuth: !!data.anonymousAuth,
			phoneAuth: !!data.phoneAuth,
			mfaTotp: !!data.mfa?.totp,
			allowedRedirectUrlsText: (data.allowedRedirectUrls ?? []).join('\n'),
			sessionAccessTokenTTL: data.session?.accessTokenTTL ?? '',
			sessionRefreshTokenTTL: data.session?.refreshTokenTTL ?? '',
			sessionMaxActiveSessions:
				typeof data.session?.maxActiveSessions === 'number'
					? String(data.session.maxActiveSessions)
					: '',
			magicLinkEnabled: !!data.magicLink?.enabled,
			magicLinkAutoCreate: data.magicLink?.autoCreate !== false,
			magicLinkTokenTTL: data.magicLink?.tokenTTL ?? '',
			emailOtpEnabled: !!data.emailOtp?.enabled,
			emailOtpAutoCreate: data.emailOtp?.autoCreate !== false,
			passwordMinLength:
				typeof data.passwordPolicy?.minLength === 'number'
					? String(data.passwordPolicy.minLength)
					: '',
			passwordRequireUppercase: !!data.passwordPolicy?.requireUppercase,
			passwordRequireLowercase: !!data.passwordPolicy?.requireLowercase,
			passwordRequireNumber: !!data.passwordPolicy?.requireNumber,
			passwordRequireSpecial: !!data.passwordPolicy?.requireSpecial,
			passwordCheckLeaked: !!data.passwordPolicy?.checkLeaked,
			passkeysEnabled: !!data.passkeys?.enabled,
			passkeysRpName: data.passkeys?.rpName ?? '',
			passkeysRpID: data.passkeys?.rpID ?? '',
			passkeysOriginText: (data.passkeys?.origin ?? []).join('\n'),
			wechatEnabled: !!data.miniPrograms?.wechat?.enabled,
			wechatAppId: data.miniPrograms?.wechat?.appId ?? '',
			wechatAppSecret: '',
			wechatHasAppSecret: !!data.miniPrograms?.wechat?.hasAppSecret,
			wechatClearAppSecret: false,
		};
	}

	function toOAuthForm(data: AuthSettings): OAuthSettingsForm {
		const oauth = {} as OAuthSettingsForm;
		for (const provider of OAUTH_PROVIDERS) {
			const config = data.oauth?.[provider.id];
			oauth[provider.id] = {
				enabled: data.providers.includes(provider.id),
				clientId: config?.clientId ?? '',
				clientSecret: '',
				hasClientSecret: !!config?.hasClientSecret,
				clearClientSecret: false,
			};
		}
		return oauth;
	}

	function cloneOAuthForm(form: OAuthSettingsForm): OAuthSettingsForm {
		const clone = {} as OAuthSettingsForm;
		for (const provider of OAUTH_PROVIDERS) {
			clone[provider.id] = { ...form[provider.id] };
		}
		return clone;
	}

	function buildPayload(
		currentSharedForm: SharedAuthSettingsForm,
		currentOAuthForm: OAuthSettingsForm,
	): SavePayload {
		const allowedOAuthProviders = OAUTH_PROVIDERS
			.filter((provider) => currentOAuthForm[provider.id].enabled)
			.map((provider) => provider.id);

		const oauth = {} as SavePayload['oauth'];
		for (const provider of OAUTH_PROVIDERS) {
			const entry = currentOAuthForm[provider.id];
			const nextSecret = entry.clearClientSecret
				? null
				: normalizeOptionalString(entry.clientSecret);
			oauth[provider.id] = {
				clientId: normalizeOptionalString(entry.clientId),
				...(nextSecret !== null || entry.clearClientSecret ? { clientSecret: nextSecret } : {}),
			};
		}

		const nextWeChatSecret = currentSharedForm.wechatClearAppSecret
			? null
			: normalizeOptionalString(currentSharedForm.wechatAppSecret);

		return {
			emailAuth: currentSharedForm.emailAuth,
			anonymousAuth: currentSharedForm.anonymousAuth,
			phoneAuth: currentSharedForm.phoneAuth,
			allowedOAuthProviders,
			allowedRedirectUrls: normalizeLines(currentSharedForm.allowedRedirectUrlsText),
			session: {
				accessTokenTTL: normalizeOptionalString(currentSharedForm.sessionAccessTokenTTL),
				refreshTokenTTL: normalizeOptionalString(currentSharedForm.sessionRefreshTokenTTL),
				maxActiveSessions: normalizeOptionalInt(currentSharedForm.sessionMaxActiveSessions),
			},
			magicLink: {
				enabled: currentSharedForm.magicLinkEnabled,
				autoCreate: currentSharedForm.magicLinkAutoCreate,
				tokenTTL: normalizeOptionalString(currentSharedForm.magicLinkTokenTTL),
			},
			emailOtp: {
				enabled: currentSharedForm.emailOtpEnabled,
				autoCreate: currentSharedForm.emailOtpAutoCreate,
			},
			mfa: {
				totp: currentSharedForm.mfaTotp,
			},
			passwordPolicy: {
				minLength: normalizeOptionalInt(currentSharedForm.passwordMinLength),
				requireUppercase: currentSharedForm.passwordRequireUppercase,
				requireLowercase: currentSharedForm.passwordRequireLowercase,
				requireNumber: currentSharedForm.passwordRequireNumber,
				requireSpecial: currentSharedForm.passwordRequireSpecial,
				checkLeaked: currentSharedForm.passwordCheckLeaked,
			},
			passkeys: {
				enabled: currentSharedForm.passkeysEnabled,
				rpName: normalizeOptionalString(currentSharedForm.passkeysRpName),
				rpID: normalizeOptionalString(currentSharedForm.passkeysRpID),
				origin: normalizeLines(currentSharedForm.passkeysOriginText),
			},
			oauth,
			miniPrograms: {
				wechat: {
					enabled: currentSharedForm.wechatEnabled,
					appId: normalizeOptionalString(currentSharedForm.wechatAppId),
					...(nextWeChatSecret !== null || currentSharedForm.wechatClearAppSecret
						? { appSecret: nextWeChatSecret }
						: {}),
				},
			},
		};
	}

	function validateForm(
		currentSharedForm: SharedAuthSettingsForm,
		currentOAuthForm: OAuthSettingsForm,
	): string | null {
		for (const provider of OAUTH_PROVIDERS) {
			const config = currentOAuthForm[provider.id];
			if (!config.enabled) continue;
			const hasEffectiveSecret =
				Boolean(config.clientSecret.trim())
				|| (config.hasClientSecret && !config.clearClientSecret);
			if (!config.clientId.trim() || !hasEffectiveSecret) {
				return `${provider.label} requires both a client ID and client secret.`;
			}
		}

		if (currentSharedForm.wechatEnabled) {
			const hasEffectiveWeChatSecret =
				Boolean(currentSharedForm.wechatAppSecret.trim())
				|| (currentSharedForm.wechatHasAppSecret && !currentSharedForm.wechatClearAppSecret);
			if (!currentSharedForm.wechatAppId.trim() || !hasEffectiveWeChatSecret) {
				return 'WeChat Mini Program requires both an AppID and AppSecret when enabled.';
			}
		}

		if (currentSharedForm.passkeysEnabled) {
			if (!currentSharedForm.passkeysRpName.trim() || !currentSharedForm.passkeysRpID.trim()) {
				return 'Passkeys require both RP Name and RP ID.';
			}
			if (normalizeLines(currentSharedForm.passkeysOriginText).length === 0) {
				return 'Passkeys require at least one allowed origin.';
			}
		}

		if (currentSharedForm.sessionMaxActiveSessions.trim()) {
			const parsed = normalizeOptionalInt(currentSharedForm.sessionMaxActiveSessions);
			if (parsed === null || parsed < 0 || parsed > 1000) {
				return 'Max active sessions must be an integer between 0 and 1000.';
			}
		}

		if (currentSharedForm.passwordMinLength.trim()) {
			const parsed = normalizeOptionalInt(currentSharedForm.passwordMinLength);
			if (parsed === null || parsed < 1 || parsed > 256) {
				return 'Password minimum length must be an integer between 1 and 256.';
			}
		}

		return null;
	}

	function applySettings(settings: AuthSettings): void {
		source = settings.source === 'runtime' ? 'runtime' : 'config';
		savedSharedForm = toSharedForm(settings);
		savedOAuthForm = toOAuthForm(settings);
		resetForm();
	}

	function resetForm() {
		if (!savedSharedForm || !savedOAuthForm) return;
		sharedForm = cloneSharedForm(savedSharedForm);
		oauthForm = cloneOAuthForm(savedOAuthForm);
	}

	const hasChanges = $derived.by(() => {
		if (!sharedForm || !savedSharedForm || !oauthForm || !savedOAuthForm) return false;
		return JSON.stringify(buildPayload(sharedForm, oauthForm))
			!== JSON.stringify(buildPayload(savedSharedForm, savedOAuthForm));
	});

	const enabledProviderCount = $derived(
		OAUTH_PROVIDERS.filter((provider) => oauthForm?.[provider.id].enabled).length
	);

	async function saveSettings() {
		if (saving || resettingDefaults || !sharedForm || !oauthForm) return;

		const validationError = validateForm(sharedForm, oauthForm);
		if (validationError) {
			toastError(validationError);
			return;
		}

		saving = true;
		try {
			const updated = await api.fetch<AuthSettings>('data/auth/settings', {
				method: 'PUT',
				body: buildPayload(sharedForm, oauthForm),
			});
			applySettings(updated);
			addToast({
				type: 'success',
				message: 'Runtime auth settings saved.',
			});
		} catch (err) {
			toastError(describeActionError(err, 'Failed to save auth settings.'));
		} finally {
			saving = false;
		}
	}

	async function resetToConfigDefaults() {
		if (saving || resettingDefaults) return;
		resettingDefaults = true;
		try {
			const res = await api.fetch<{ ok?: boolean; settings: AuthSettings }>('data/auth/settings', {
				method: 'DELETE',
			});
			applySettings(res.settings);
			addToast({
				type: 'success',
				message: 'Auth settings reset to flarebase.config.ts defaults.',
			});
		} catch (err) {
			toastError(describeActionError(err, 'Failed to reset auth settings.'));
		} finally {
			resettingDefaults = false;
		}
	}

	onMount(async () => {
		try {
			const runtimeSettings = await api.fetch<AuthSettings>('data/auth/settings');
			applySettings(runtimeSettings);
		} catch (err) {
			loadError = describeActionError(err, 'Failed to load auth settings.');
			toastError(loadError);
		} finally {
			loading = false;
		}
	});
</script>

<PageShell title="Auth Settings" description="Manage runtime authentication methods, OAuth providers, and mini programs" docsHref={authDocs}>
	{#snippet actions()}
		<a href="{base}/auth">
			<Button variant="ghost" size="sm">Back to Users</Button>
		</a>
		{#if sharedForm}
			<Badge
				variant={source === 'runtime' ? 'primary' : 'default'}
				text={source === 'runtime' ? 'Runtime override' : 'Config default'}
			/>
			{#if source === 'runtime'}
				<Button
					variant="secondary"
					size="sm"
					onclick={resetToConfigDefaults}
					disabled={saving || resettingDefaults}
					loading={resettingDefaults}
				>
					Reset to Config Defaults
				</Button>
			{/if}
			<Button variant="secondary" size="sm" onclick={resetForm} disabled={!hasChanges || saving || resettingDefaults}>
				Discard
			</Button>
			<Button size="sm" onclick={saveSettings} disabled={!hasChanges || resettingDefaults} loading={saving}>
				Save Changes
			</Button>
		{/if}
	{/snippet}

	{#if loading}
		<div class="loading-state">
			<span class="spinner"></span>
			Loading settings...
		</div>
	{:else if !sharedForm || !oauthForm}
		<div class="error-state">{loadError || 'Failed to load authentication settings. Check that the FlareBase admin API is running and retry.'}</div>
	{:else}
		<div class="settings-grid">
			<div class="card">
				<div class="card__header">
					<h3 class="card__title">Core Methods</h3>
				</div>
				<div class="card__body card__body--stack">
					<div class="toggle-row">
						<Toggle label="Email / Password" bind:checked={sharedForm.emailAuth} />
						<Badge variant={sharedForm.emailAuth ? 'success' : 'default'} text={sharedForm.emailAuth ? 'Enabled' : 'Disabled'} />
					</div>
					<div class="toggle-row">
						<Toggle label="Anonymous Sign-In" bind:checked={sharedForm.anonymousAuth} />
						<Badge variant={sharedForm.anonymousAuth ? 'success' : 'default'} text={sharedForm.anonymousAuth ? 'Enabled' : 'Disabled'} />
					</div>
					<div class="toggle-row">
						<Toggle label="Phone Auth (SMS OTP)" bind:checked={sharedForm.phoneAuth} />
						<Badge variant={sharedForm.phoneAuth ? 'success' : 'default'} text={sharedForm.phoneAuth ? 'Enabled' : 'Disabled'} />
					</div>
					<div class="toggle-row">
						<Toggle label="MFA (TOTP Authenticator)" bind:checked={sharedForm.mfaTotp} />
						<Badge variant={sharedForm.mfaTotp ? 'success' : 'default'} text={sharedForm.mfaTotp ? 'Enabled' : 'Disabled'} />
					</div>
					<div class="subsection">
						<div class="subsection__row">
							<Toggle label="Magic Link" bind:checked={sharedForm.magicLinkEnabled} />
							<Toggle label="Auto-create User" bind:checked={sharedForm.magicLinkAutoCreate} />
						</div>
						<Input
							label="Magic Link Token TTL"
							bind:value={sharedForm.magicLinkTokenTTL}
							placeholder="15m"
						/>
					</div>
					<div class="subsection">
						<div class="subsection__row">
							<Toggle label="Email OTP" bind:checked={sharedForm.emailOtpEnabled} />
							<Toggle label="Auto-create User" bind:checked={sharedForm.emailOtpAutoCreate} />
						</div>
					</div>
				</div>
			</div>

			<div class="card">
				<div class="card__header">
					<h3 class="card__title">Session &amp; Password Policy</h3>
				</div>
				<div class="card__body card__body--stack">
					<Input
						label="Access Token TTL"
						bind:value={sharedForm.sessionAccessTokenTTL}
						placeholder="15m"
					/>
					<Input
						label="Refresh Token TTL"
						bind:value={sharedForm.sessionRefreshTokenTTL}
						placeholder="7d"
					/>
					<Input
						label="Max Active Sessions"
						type="number"
						bind:value={sharedForm.sessionMaxActiveSessions}
						placeholder="Blank = unlimited"
					/>
					<div class="subsection">
						<Input
							label="Minimum Password Length"
							type="number"
							bind:value={sharedForm.passwordMinLength}
							placeholder="8"
						/>
						<div class="policy-grid">
							<Toggle label="Require Uppercase" bind:checked={sharedForm.passwordRequireUppercase} />
							<Toggle label="Require Lowercase" bind:checked={sharedForm.passwordRequireLowercase} />
							<Toggle label="Require Number" bind:checked={sharedForm.passwordRequireNumber} />
							<Toggle label="Require Special" bind:checked={sharedForm.passwordRequireSpecial} />
							<Toggle label="Check Leaked Passwords" bind:checked={sharedForm.passwordCheckLeaked} />
						</div>
					</div>
				</div>
			</div>

			<div class="card">
				<div class="card__header">
					<h3 class="card__title">Passkeys</h3>
					<Badge variant={sharedForm.passkeysEnabled ? 'success' : 'default'} text={sharedForm.passkeysEnabled ? 'Enabled' : 'Disabled'} />
				</div>
				<div class="card__body card__body--stack">
					<Toggle label="Enable Passkeys" bind:checked={sharedForm.passkeysEnabled} />
					<Input label="RP Name" bind:value={sharedForm.passkeysRpName} placeholder="My App" />
					<Input label="RP ID" bind:value={sharedForm.passkeysRpID} placeholder="example.com" />
					<label class="textarea-field">
						<span class="textarea-field__label">Allowed Origins</span>
						<textarea
							class="textarea-field__input"
							bind:value={sharedForm.passkeysOriginText}
							rows="4"
							placeholder="https://example.com"
						></textarea>
					</label>
				</div>
			</div>

			<div class="card">
				<div class="card__header">
					<div>
						<h3 class="card__title">WeChat Mini Program</h3>
						<p class="card__subtitle">First-class mini program authentication (`POST /api/auth/wechat-miniprogram`).</p>
					</div>
					<Badge variant={sharedForm.wechatEnabled ? 'success' : 'default'} text={sharedForm.wechatEnabled ? 'Enabled' : 'Disabled'} />
				</div>
				<div class="card__body card__body--stack">
					<Toggle label="Enable WeChat Mini Program" bind:checked={sharedForm.wechatEnabled} />
					<Input
						label="WeChat AppID"
						bind:value={sharedForm.wechatAppId}
						placeholder="wx1234567890abcdef"
					/>
					<div class="secret-field">
						<div class="secret-field__header">
							<span class="secret-field__label">WeChat AppSecret</span>
							<div class="secret-field__meta">
								{#if sharedForm.wechatHasAppSecret && !sharedForm.wechatClearAppSecret}
									<Badge variant="success" text="Configured" />
								{/if}
								{#if sharedForm.wechatHasAppSecret}
									<label class="clear-toggle">
										<input
											type="checkbox"
											bind:checked={sharedForm.wechatClearAppSecret}
											onchange={() => {
												if (sharedForm?.wechatClearAppSecret) {
													sharedForm.wechatAppSecret = '';
												}
											}}
										/>
										<span>Clear secret</span>
									</label>
								{/if}
							</div>
						</div>
						<Input
							aria-label="WeChat AppSecret"
							type="password"
							bind:value={sharedForm.wechatAppSecret}
							placeholder={sharedForm.wechatHasAppSecret ? 'Leave blank to keep existing secret' : 'Enter WeChat AppSecret'}
							disabled={sharedForm.wechatClearAppSecret}
						/>
					</div>
				</div>
			</div>

			<div class="card card--wide">
				<div class="card__header">
					<h3 class="card__title">Allowed Redirect URLs</h3>
				</div>
				<div class="card__body">
					<label class="textarea-field">
						<span class="textarea-field__label">One URL or wildcard per line</span>
						<textarea
							class="textarea-field__input"
							bind:value={sharedForm.allowedRedirectUrlsText}
							rows="4"
							placeholder="https://app.example.com/auth/*"
						></textarea>
					</label>
				</div>
			</div>

			<div class="card card--wide">
				<div class="card__header card__header--wrap">
					<div>
						<h3 class="card__title">OAuth Providers</h3>
						<p class="card__subtitle">Configure OAuth providers and write-only credentials stored encrypted in D1.</p>
					</div>
					<Badge variant={enabledProviderCount > 0 ? 'primary' : 'default'} text={`${enabledProviderCount} enabled`} />
				</div>
				<div class="card__body provider-grid">
					{#each OAUTH_PROVIDERS as provider (provider.id)}
						<div class="provider-card">
							<div class="provider-card__header">
								<h4 class="provider-card__title">{provider.label}</h4>
								<div class="provider-card__status">
									<Badge
										variant={oauthForm[provider.id].enabled ? 'success' : 'default'}
										text={oauthForm[provider.id].enabled ? 'Enabled' : 'Disabled'}
									/>
									<Toggle
										label={`Enable ${provider.label}`}
										bind:checked={oauthForm[provider.id].enabled}
									/>
								</div>
							</div>
							<div class="provider-card__fields">
								<Input
									label={`${provider.label} Client ID`}
									bind:value={oauthForm[provider.id].clientId}
									placeholder={`${provider.label} client ID`}
								/>
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">{provider.label} Client Secret</span>
										<div class="secret-field__meta">
											{#if oauthForm[provider.id].hasClientSecret && !oauthForm[provider.id].clearClientSecret}
												<Badge variant="success" text="Configured" />
											{/if}
											{#if oauthForm[provider.id].hasClientSecret}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={oauthForm[provider.id].clearClientSecret}
														onchange={() => {
															if (oauthForm?.[provider.id].clearClientSecret) {
																oauthForm[provider.id].clientSecret = '';
															}
														}}
													/>
													<span>Clear secret</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label={`${provider.label} Client Secret`}
										type="password"
										bind:value={oauthForm[provider.id].clientSecret}
										placeholder={oauthForm[provider.id].hasClientSecret ? 'Leave blank to keep existing secret' : `${provider.label} client secret`}
										disabled={oauthForm[provider.id].clearClientSecret}
									/>
								</div>
							</div>
						</div>
					{/each}
				</div>
			</div>
		</div>

		<div class="notice">
			Auth settings and secrets are persisted at runtime in D1 (<code>_runtime_settings</code>, AES-GCM encrypted) and override defaults in <code>flarebase.config.ts</code>.
		</div>
	{/if}
</PageShell>

<style>
	.loading-state {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-2);
		padding: var(--space-7);
		color: var(--color-text-secondary);
	}

	.spinner {
		display: inline-block;
		width: 14px;
		height: 14px;
		border: 2px solid var(--color-border);
		border-top-color: var(--color-primary);
		border-radius: 50%;
		animation: spin 0.6s linear infinite;
	}

	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	.error-state {
		padding: var(--space-7);
		text-align: center;
		color: var(--color-danger);
	}

	.settings-grid {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-4);
	}

	.card {
		flex: 1 1 320px;
		min-width: 0;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-bg);
		overflow: hidden;
	}

	.card--wide {
		flex-basis: 100%;
	}

	.card__header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		padding: var(--space-3) var(--space-4);
		border-bottom: 1px solid var(--color-border);
		background-color: var(--color-bg-secondary);
	}

	.card__header--wrap {
		flex-wrap: wrap;
		align-items: flex-start;
	}

	.card__title {
		margin: 0;
		font-size: 0.8125rem;
		font-weight: 600;
		color: var(--color-text);
		text-transform: uppercase;
		letter-spacing: 0.03em;
	}

	.card__subtitle {
		margin: var(--space-1) 0 0;
		font-size: 0.8125rem;
		color: var(--color-text-secondary);
	}

	.card__body {
		padding: var(--space-4);
	}

	.card__body--stack {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}

	.toggle-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
	}

	.subsection {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		padding-top: var(--space-3);
		border-top: 1px solid var(--color-border);
	}

	.subsection__row {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-4);
	}

	.policy-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
		gap: var(--space-2);
	}

	.secret-field {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
	}

	.secret-field__header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2);
		flex-wrap: wrap;
	}

	.secret-field__label {
		font-size: 0.8125rem;
		font-weight: 500;
		color: var(--color-text);
	}

	.secret-field__meta {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}

	.clear-toggle {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: 0.75rem;
		color: var(--color-text-secondary);
		cursor: pointer;
	}

	.textarea-field {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
	}

	.textarea-field__label {
		font-size: 0.8125rem;
		font-weight: 500;
		color: var(--color-text);
	}

	.textarea-field__input {
		width: 100%;
		box-sizing: border-box;
		padding: var(--space-2) var(--space-3);
		font-size: 0.875rem;
		font-family: var(--font-mono);
		line-height: 1.4;
		color: var(--color-text);
		background-color: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		resize: vertical;
	}

	.provider-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
		gap: var(--space-3);
	}

	.provider-card {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: var(--space-3);
		background: color-mix(in srgb, var(--color-bg) 92%, var(--color-bg-secondary));
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}

	.provider-card__header {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.provider-card__title {
		margin: 0;
		font-size: 0.95rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.provider-card__status {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
	}

	.provider-card__fields {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}

	.notice {
		margin-top: var(--space-5);
		padding: var(--space-3) var(--space-4);
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		font-size: 0.8125rem;
		color: var(--color-text-secondary);
	}

	.notice code {
		font-family: var(--font-mono);
		font-size: 0.8125rem;
	}

	@media (min-width: 720px) {
		.provider-card__header {
			flex-direction: row;
			align-items: flex-start;
			justify-content: space-between;
		}
	}
</style>
