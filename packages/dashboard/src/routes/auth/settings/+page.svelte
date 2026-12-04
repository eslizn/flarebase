<script lang="ts">
	import { base } from '$app/paths';
	import { onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { ApiError, api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { addToast, toastError } from '$lib/stores/toast.svelte';
	import { devInfoStore, loadDevInfo } from '$lib/stores/devInfo';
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
		oauthEditable?: boolean;
		providers: string[];
		emailAuth: boolean;
		anonymousAuth: boolean;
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
		passkeys: {
			enabled: boolean;
			rpName: string | null;
			rpID: string | null;
			origin: string[];
		};
		oauth?: Partial<Record<string, {
			clientId: string | null;
			clientSecret: string | null;
		}>>;
	}

	interface SharedAuthSettingsForm {
		emailAuth: boolean;
		anonymousAuth: boolean;
		allowedRedirectUrlsText: string;
		sessionAccessTokenTTL: string;
		sessionRefreshTokenTTL: string;
		sessionMaxActiveSessions: string;
		magicLinkEnabled: boolean;
		magicLinkAutoCreate: boolean;
		magicLinkTokenTTL: string;
		emailOtpEnabled: boolean;
		emailOtpAutoCreate: boolean;
		passkeysEnabled: boolean;
		passkeysRpName: string;
		passkeysRpID: string;
		passkeysOriginText: string;
	}

	type OAuthSettingsForm = Record<OAuthProviderId, {
		enabled: boolean;
		clientId: string;
		clientSecret: string;
	}>;

	type SavePayload = {
		emailAuth: boolean;
		anonymousAuth: boolean;
		allowedOAuthProviders?: OAuthProviderId[];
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
		passkeys: {
			enabled: boolean;
			rpName: string | null;
			rpID: string | null;
			origin: string[];
		};
		oauth?: Record<OAuthProviderId, {
			clientId: string | null;
			clientSecret: string | null;
		}>;
	};

	let loading = $state(true);
	let saving = $state(false);
	let editable = $state(false);
	let oauthEditable = $state(false);
	let staleSidecar = $state(false);
	let loadError = $state('');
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

	function normalizeOptionalNumber(value: string): number | null {
		const trimmed = value.trim();
		if (!trimmed) return null;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}

	function cloneSharedForm(form: SharedAuthSettingsForm): SharedAuthSettingsForm {
		return { ...form };
	}

	function toSharedForm(data: AuthSettings): SharedAuthSettingsForm {
		return {
			emailAuth: data.emailAuth !== false,
			anonymousAuth: !!data.anonymousAuth,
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
			passkeysEnabled: !!data.passkeys?.enabled,
			passkeysRpName: data.passkeys?.rpName ?? '',
			passkeysRpID: data.passkeys?.rpID ?? '',
			passkeysOriginText: (data.passkeys?.origin ?? []).join('\n')
		};
	}

	function toOAuthForm(data: AuthSettings): OAuthSettingsForm {
		const oauth = {} as OAuthSettingsForm;
		for (const provider of OAUTH_PROVIDERS) {
			const config = data.oauth?.[provider.id];
			oauth[provider.id] = {
				enabled: data.providers.includes(provider.id),
				clientId: config?.clientId ?? '',
				clientSecret: config?.clientSecret ?? ''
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

		const oauth = {} as NonNullable<SavePayload['oauth']>;
		for (const provider of OAUTH_PROVIDERS) {
			oauth[provider.id] = {
				clientId: normalizeOptionalString(currentOAuthForm[provider.id].clientId),
				clientSecret: normalizeOptionalString(currentOAuthForm[provider.id].clientSecret)
			};
		}

		return {
			emailAuth: currentSharedForm.emailAuth,
			anonymousAuth: currentSharedForm.anonymousAuth,
			allowedRedirectUrls: normalizeLines(currentSharedForm.allowedRedirectUrlsText),
			session: {
				accessTokenTTL: normalizeOptionalString(currentSharedForm.sessionAccessTokenTTL),
				refreshTokenTTL: normalizeOptionalString(currentSharedForm.sessionRefreshTokenTTL),
				maxActiveSessions: normalizeOptionalNumber(currentSharedForm.sessionMaxActiveSessions)
			},
			magicLink: {
				enabled: currentSharedForm.magicLinkEnabled,
				autoCreate: currentSharedForm.magicLinkAutoCreate,
				tokenTTL: normalizeOptionalString(currentSharedForm.magicLinkTokenTTL)
			},
			emailOtp: {
				enabled: currentSharedForm.emailOtpEnabled,
				autoCreate: currentSharedForm.emailOtpAutoCreate
			},
			passkeys: {
				enabled: currentSharedForm.passkeysEnabled,
				rpName: normalizeOptionalString(currentSharedForm.passkeysRpName),
				rpID: normalizeOptionalString(currentSharedForm.passkeysRpID),
				origin: normalizeLines(currentSharedForm.passkeysOriginText)
			},
			...(oauthEditable ? { allowedOAuthProviders, oauth } : {})
		};
	}

	function validateForm(
		currentSharedForm: SharedAuthSettingsForm,
		currentOAuthForm: OAuthSettingsForm,
	): string | null {
		for (const provider of OAUTH_PROVIDERS) {
			const config = currentOAuthForm[provider.id];
			if (!oauthEditable || !config.enabled) continue;
			if (!config.clientId.trim() || !config.clientSecret.trim()) {
				return `${provider.label} requires both a client ID and client secret.`;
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

		if (
			currentSharedForm.sessionMaxActiveSessions.trim()
			&& normalizeOptionalNumber(currentSharedForm.sessionMaxActiveSessions) === null
		) {
			return 'Max active sessions must be a valid number.';
		}

		return null;
	}

	function applySettings(settings: AuthSettings): void {
		oauthEditable = editable && settings.oauthEditable === true;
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
		if (!editable || saving || !sharedForm || !oauthForm) return;

		const validationError = validateForm(sharedForm, oauthForm);
		if (validationError) {
			toastError(validationError);
			return;
		}

		saving = true;
		try {
			const submittedSharedForm = cloneSharedForm(sharedForm);
			const submittedOAuthForm = cloneOAuthForm(oauthForm);
			await api.schemaMutation('auth/settings', {
				method: 'PUT',
				body: buildPayload(submittedSharedForm, submittedOAuthForm)
			});

			savedSharedForm = submittedSharedForm;
			savedOAuthForm = submittedOAuthForm;
			addToast({
				type: 'success',
				message: 'Local auth settings saved.'
			});
		} catch (err) {
			toastError(describeActionError(err, 'Failed to save auth settings.'));
		} finally {
			saving = false;
		}
	}

	onMount(async () => {
		try {
			await loadDevInfo();
			editable = get(devInfoStore).devMode;
			if (editable) {
				try {
					applySettings(await api.schemaMutation<AuthSettings>('auth/settings'));
				} catch (err) {
					if (err instanceof ApiError && err.status === 404) {
						staleSidecar = true;
						editable = false;
						addToast({
							type: 'warning',
							message: 'Dev sidecar is outdated. Showing read-only auth settings until you restart `pnpm dev`.'
						});
						const runtimeSettings = await api.fetch<AuthSettings>('data/auth/settings');
						applySettings(runtimeSettings);
					} else {
						throw err;
					}
				}
			} else {
				const runtimeSettings = await api.fetch<AuthSettings>('data/auth/settings');
				applySettings(runtimeSettings);
			}
		} catch (err) {
			loadError = describeActionError(err, 'Failed to load auth settings.');
			toastError(loadError);
		} finally {
			loading = false;
		}
	});
</script>

<PageShell title="Auth Settings" description="Manage authentication methods and OAuth providers" docsHref={authDocs}>
	{#snippet actions()}
		<a href="{base}/auth">
			<Button variant="ghost" size="sm">Back to Users</Button>
		</a>
		{#if editable && sharedForm}
			<Button variant="secondary" size="sm" onclick={resetForm} disabled={!hasChanges || saving}>
				Reset
			</Button>
			<Button size="sm" onclick={saveSettings} disabled={!hasChanges} loading={saving}>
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
						<Toggle label="Email / Password" bind:checked={sharedForm.emailAuth} disabled={!editable} />
						<Badge variant={sharedForm.emailAuth ? 'success' : 'default'} text={sharedForm.emailAuth ? 'Enabled' : 'Disabled'} />
					</div>
					<div class="toggle-row">
						<Toggle label="Anonymous Sign-In" bind:checked={sharedForm.anonymousAuth} disabled={!editable} />
						<Badge variant={sharedForm.anonymousAuth ? 'success' : 'default'} text={sharedForm.anonymousAuth ? 'Enabled' : 'Disabled'} />
					</div>
					<div class="subsection">
						<div class="subsection__row">
							<Toggle label="Magic Link" bind:checked={sharedForm.magicLinkEnabled} disabled={!editable} />
							<Toggle label="Auto-create User" bind:checked={sharedForm.magicLinkAutoCreate} disabled={!editable} />
						</div>
						<Input
							label="Magic Link Token TTL"
							bind:value={sharedForm.magicLinkTokenTTL}
							placeholder="15m"
							disabled={!editable}
						/>
					</div>
					<div class="subsection">
						<div class="subsection__row">
							<Toggle label="Email OTP" bind:checked={sharedForm.emailOtpEnabled} disabled={!editable} />
							<Toggle label="Auto-create User" bind:checked={sharedForm.emailOtpAutoCreate} disabled={!editable} />
						</div>
					</div>
				</div>
			</div>

			<div class="card">
				<div class="card__header">
					<h3 class="card__title">Session</h3>
				</div>
				<div class="card__body card__body--stack">
					<Input
						label="Access Token TTL"
						bind:value={sharedForm.sessionAccessTokenTTL}
						placeholder="15m"
						disabled={!editable}
					/>
					<Input
						label="Refresh Token TTL"
						bind:value={sharedForm.sessionRefreshTokenTTL}
						placeholder="7d"
						disabled={!editable}
					/>
					<Input
						label="Max Active Sessions"
						type="number"
						bind:value={sharedForm.sessionMaxActiveSessions}
						placeholder="Blank = unlimited"
						disabled={!editable}
					/>
				</div>
			</div>

			<div class="card">
				<div class="card__header">
					<h3 class="card__title">Passkeys</h3>
					<Badge variant={sharedForm.passkeysEnabled ? 'success' : 'default'} text={sharedForm.passkeysEnabled ? 'Enabled' : 'Disabled'} />
				</div>
				<div class="card__body card__body--stack">
					<Toggle label="Enable Passkeys" bind:checked={sharedForm.passkeysEnabled} disabled={!editable} />
					<Input label="RP Name" bind:value={sharedForm.passkeysRpName} placeholder="My App" disabled={!editable} />
					<Input label="RP ID" bind:value={sharedForm.passkeysRpID} placeholder="example.com" disabled={!editable} />
					<label class="textarea-field">
						<span class="textarea-field__label">Allowed Origins</span>
						<textarea
							class="textarea-field__input"
							bind:value={sharedForm.passkeysOriginText}
							rows="4"
							placeholder="https://example.com"
							disabled={!editable}
						></textarea>
					</label>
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
							rows="5"
							placeholder="https://app.example.com/auth/*"
							disabled={!editable}
						></textarea>
					</label>
				</div>
			</div>

			<div class="card card--wide">
				<div class="card__header card__header--wrap">
					<div>
						<h3 class="card__title">OAuth Providers</h3>
						<p class="card__subtitle">{oauthEditable ? 'Configure OAuth for this local workspace.' : 'OAuth providers configured for this instance.'}</p>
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
										disabled={!oauthEditable}
									/>
								</div>
							</div>
							{#if oauthEditable}
								<div class="provider-card__fields">
									<Input
										label="Client ID"
										bind:value={oauthForm[provider.id].clientId}
										placeholder={`${provider.label} client ID`}
									/>
									<Input
										label="Client Secret"
										type="password"
										bind:value={oauthForm[provider.id].clientSecret}
										placeholder={`${provider.label} client secret`}
									/>
								</div>
							{/if}
						</div>
					{/each}
				</div>
			</div>
		</div>

		<div class="notice">
			{#if editable}
				Core auth settings are saved to <code>flarebase.config.ts</code>.
				{#if oauthEditable}
					OAuth settings are saved to the file selected at startup.
				{:else}
					To edit OAuth settings, start dev with <code>--env-file</code> pointing to a private file.
				{/if}
			{:else if staleSidecar}
				The dashboard detected an older dev sidecar that does not support auth editing yet. Restart <code>pnpm dev</code> to enable edits.
			{:else}
				This dashboard is showing runtime auth configuration only. Editing remains disabled outside local dev mode.
			{/if}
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

	.textarea-field__input:disabled {
		opacity: 0.55;
		cursor: not-allowed;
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

	@media (min-width: 720px) {
		.provider-card__header {
			flex-direction: row;
			align-items: flex-start;
			justify-content: space-between;
		}
	}
</style>
