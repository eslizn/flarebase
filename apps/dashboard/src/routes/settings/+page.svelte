<script lang="ts">
	import { onMount } from 'svelte';
	import { api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { toastSuccess, toastError } from '$lib/stores/toast.svelte';
	import PageShell from '$lib/components/layout/PageShell.svelte';
	import { adminDashboardDocs } from '$lib/docs-links';
	import Badge from '$lib/components/ui/Badge.svelte';
	import Button from '$lib/components/ui/Button.svelte';
	import Modal from '$lib/components/ui/Modal.svelte';
	import Input from '$lib/components/ui/Input.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import Toggle from '$lib/components/ui/Toggle.svelte';
	import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
	import Skeleton from '$lib/components/ui/Skeleton.svelte';

	type IntegrationSource = 'runtime' | 'config' | 'env' | 'none';
	type IntegrationSection = 'email' | 'push' | 'sms' | 'captcha';

	interface IntegrationsResponse {
		email: {
			source: IntegrationSource;
			provider: 'resend' | 'sendgrid' | 'mailgun' | 'ses' | 'cloudflare' | null;
			from: string | null;
			appName: string | null;
			domain: string | null;
			region: string | null;
			accountId: string | null;
			binding: string | null;
			hasApiKey: boolean;
		};
		push: {
			source: IntegrationSource;
			fcm: {
				projectId: string | null;
				hasServiceAccount: boolean;
			};
		};
		sms: {
			source: IntegrationSource;
			provider: 'twilio' | 'messagebird' | 'vonage' | null;
			from: string | null;
			hasAccountSid: boolean;
			hasAuthToken: boolean;
			hasApiKey: boolean;
			hasApiSecret: boolean;
		};
		captcha: {
			source: IntegrationSource;
			enabled: boolean;
			siteKey: string | null;
			hostnames: string[];
			siteverifyTimeout: number | null;
			hasSecretKey: boolean;
		};
	}

	const EMAIL_PROVIDER_OPTIONS = [
		{ value: '', label: 'None (config / env default)' },
		{ value: 'resend', label: 'Resend' },
		{ value: 'sendgrid', label: 'SendGrid' },
		{ value: 'mailgun', label: 'Mailgun' },
		{ value: 'ses', label: 'Amazon SES' },
		{ value: 'cloudflare', label: 'Cloudflare Email Sending' },
	];

	const SMS_PROVIDER_OPTIONS = [
		{ value: '', label: 'None (config / env default)' },
		{ value: 'twilio', label: 'Twilio' },
		{ value: 'messagebird', label: 'MessageBird' },
		{ value: 'vonage', label: 'Vonage' },
	];

	// ── State ────────────────────────────────────────
	let loading = $state(true);
	let loadError = $state('');
	let config = $state<{
		release: boolean;
		database: { tableCount: number };
		storageBuckets: string[];
		serviceKeyCount: number;
		serviceKeys?: string[];
		bindings: { kv: string[]; vectorize: string[] };
		auth: { providers: string[]; anonymousAuth: boolean };
		miniPrograms?: { wechat?: boolean };
		rateLimiting: Array<{
			group: string;
			requests: number;
			window: string;
			binding: {
				enabled: boolean;
				limit?: number;
				period?: number;
				source: 'default' | 'override' | 'disabled' | 'custom';
			} | null;
		}>;
	} | null>(null);

	// ── Runtime Integrations State ───────────────────
	let integrations = $state<IntegrationsResponse | null>(null);
	let integrationsLoadError = $state('');
	let savingSection = $state<IntegrationSection | null>(null);
	let resettingSection = $state<IntegrationSection | null>(null);

	let emailProvider = $state('');
	let emailFrom = $state('');
	let emailAppName = $state('');
	let emailDomain = $state('');
	let emailRegion = $state('');
	let emailAccountId = $state('');
	let emailBinding = $state('');
	let emailApiKey = $state('');
	let emailClearApiKey = $state(false);

	let pushProjectId = $state('');
	let pushServiceAccount = $state('');
	let pushClearServiceAccount = $state(false);

	let smsProvider = $state('');
	let smsFrom = $state('');
	let smsAccountSid = $state('');
	let smsClearAccountSid = $state(false);
	let smsAuthToken = $state('');
	let smsClearAuthToken = $state(false);
	let smsApiKey = $state('');
	let smsClearApiKey = $state(false);
	let smsApiSecret = $state('');
	let smsClearApiSecret = $state(false);

	let captchaEnabled = $state(false);
	let captchaSiteKey = $state('');
	let captchaSecretKey = $state('');
	let captchaClearSecretKey = $state(false);
	let captchaHostnamesText = $state('');
	let captchaTimeout = $state('');

	function applyIntegrations(data: IntegrationsResponse) {
		integrations = data;
		integrationsLoadError = '';

		emailProvider = data.email.provider ?? '';
		emailFrom = data.email.from ?? '';
		emailAppName = data.email.appName ?? '';
		emailDomain = data.email.domain ?? '';
		emailRegion = data.email.region ?? '';
		emailAccountId = data.email.accountId ?? '';
		emailBinding = data.email.binding ?? '';
		emailApiKey = '';
		emailClearApiKey = false;

		pushProjectId = data.push.fcm.projectId ?? '';
		pushServiceAccount = '';
		pushClearServiceAccount = false;

		smsProvider = data.sms.provider ?? '';
		smsFrom = data.sms.from ?? '';
		smsAccountSid = '';
		smsClearAccountSid = false;
		smsAuthToken = '';
		smsClearAuthToken = false;
		smsApiKey = '';
		smsClearApiKey = false;
		smsApiSecret = '';
		smsClearApiSecret = false;

		captchaEnabled = !!data.captcha.enabled;
		captchaSiteKey = data.captcha.siteKey ?? '';
		captchaSecretKey = '';
		captchaClearSecretKey = false;
		captchaHostnamesText = (data.captcha.hostnames ?? []).join('\n');
		captchaTimeout = data.captcha.siteverifyTimeout != null ? String(data.captcha.siteverifyTimeout) : '';
	}

	function sourceBadgeVariant(source: IntegrationSource): 'default' | 'primary' | 'success' | 'warning' {
		if (source === 'runtime') return 'primary';
		if (source === 'config') return 'success';
		if (source === 'env') return 'warning';
		return 'default';
	}

	function sourceBadgeLabel(source: IntegrationSource): string {
		if (source === 'runtime') return 'Runtime override';
		if (source === 'config') return 'Config default';
		if (source === 'env') return 'Environment var';
		return 'Not configured';
	}

	function normalizeOptional(value: string): string | null {
		const trimmed = value.trim();
		return trimmed ? trimmed : null;
	}

	async function saveEmailIntegration() {
		savingSection = 'email';
		try {
			const providerValue = (emailProvider.trim() || null) as IntegrationsResponse['email']['provider'];
			const payload: Record<string, unknown> = {
				provider: providerValue,
				from: normalizeOptional(emailFrom),
				appName: normalizeOptional(emailAppName),
				domain: normalizeOptional(emailDomain),
				region: normalizeOptional(emailRegion),
				accountId: normalizeOptional(emailAccountId),
				binding: normalizeOptional(emailBinding),
			};
			if (emailClearApiKey) {
				payload.apiKey = null;
			} else if (emailApiKey.trim()) {
				payload.apiKey = emailApiKey.trim();
			}

			const updated = await api.fetch<IntegrationsResponse>('data/settings/integrations', {
				method: 'PUT',
				body: { email: payload },
			});
			applyIntegrations(updated);
			toastSuccess('Email integration settings saved');
		} catch (err) {
			toastError(describeActionError(err, 'Failed to save email settings.'));
		} finally {
			savingSection = null;
		}
	}

	async function savePushIntegration() {
		savingSection = 'push';
		try {
			const fcmPayload: Record<string, unknown> = {
				projectId: normalizeOptional(pushProjectId),
			};
			if (pushClearServiceAccount) {
				fcmPayload.serviceAccount = null;
			} else if (pushServiceAccount.trim()) {
				fcmPayload.serviceAccount = pushServiceAccount.trim();
			}

			const updated = await api.fetch<IntegrationsResponse>('data/settings/integrations', {
				method: 'PUT',
				body: { push: { fcm: fcmPayload } },
			});
			applyIntegrations(updated);
			toastSuccess('Push FCM settings saved');
		} catch (err) {
			toastError(describeActionError(err, 'Failed to save Push FCM settings.'));
		} finally {
			savingSection = null;
		}
	}

	async function saveSmsIntegration() {
		savingSection = 'sms';
		try {
			const providerValue = (smsProvider.trim() || null) as IntegrationsResponse['sms']['provider'];
			const payload: Record<string, unknown> = {
				provider: providerValue,
				from: normalizeOptional(smsFrom),
			};
			if (smsClearAccountSid) payload.accountSid = null;
			else if (smsAccountSid.trim()) payload.accountSid = smsAccountSid.trim();

			if (smsClearAuthToken) payload.authToken = null;
			else if (smsAuthToken.trim()) payload.authToken = smsAuthToken.trim();

			if (smsClearApiKey) payload.apiKey = null;
			else if (smsApiKey.trim()) payload.apiKey = smsApiKey.trim();

			if (smsClearApiSecret) payload.apiSecret = null;
			else if (smsApiSecret.trim()) payload.apiSecret = smsApiSecret.trim();

			const updated = await api.fetch<IntegrationsResponse>('data/settings/integrations', {
				method: 'PUT',
				body: { sms: payload },
			});
			applyIntegrations(updated);
			toastSuccess('SMS integration settings saved');
		} catch (err) {
			toastError(describeActionError(err, 'Failed to save SMS settings.'));
		} finally {
			savingSection = null;
		}
	}

	async function saveCaptchaIntegration() {
		let timeoutValue: number | null = null;
		if (captchaTimeout.trim()) {
			const parsed = Number(captchaTimeout.trim());
			if (!Number.isInteger(parsed) || parsed < 250 || parsed > 30000) {
				toastError('Siteverify timeout must be an integer between 250 and 30000 ms.');
				return;
			}
			timeoutValue = parsed;
		}

		savingSection = 'captcha';
		try {
			const hostnames = captchaHostnamesText
				.split(/\r?\n/)
				.map((h) => h.trim())
				.filter(Boolean);
			const payload: Record<string, unknown> = {
				enabled: captchaEnabled,
				siteKey: normalizeOptional(captchaSiteKey),
				hostnames,
				siteverifyTimeout: timeoutValue,
			};
			if (captchaClearSecretKey) payload.secretKey = null;
			else if (captchaSecretKey.trim()) payload.secretKey = captchaSecretKey.trim();

			const updated = await api.fetch<IntegrationsResponse>('data/settings/integrations', {
				method: 'PUT',
				body: { captcha: payload },
			});
			applyIntegrations(updated);
			toastSuccess('CAPTCHA integration settings saved');
		} catch (err) {
			toastError(describeActionError(err, 'Failed to save CAPTCHA settings.'));
		} finally {
			savingSection = null;
		}
	}

	async function resetIntegration(section: IntegrationSection) {
		resettingSection = section;
		try {
			const res = await api.fetch<{ ok?: boolean } & IntegrationsResponse>(
				`data/settings/integrations?section=${encodeURIComponent(section)}`,
				{ method: 'DELETE' },
			);
			applyIntegrations({
				email: res.email,
				push: res.push,
				sms: res.sms,
				captcha: res.captcha,
			});
			toastSuccess(`Reset ${section.toUpperCase()} runtime override`);
		} catch (err) {
			toastError(describeActionError(err, `Failed to reset ${section} settings.`));
		} finally {
			resettingSection = null;
		}
	}

	function formatRequests(requests: number, window: string) {
		return `${requests.toLocaleString()} / ${window}`;
	}

	function formatBinding(binding: {
		enabled: boolean;
		limit?: number;
		period?: number;
		source: 'default' | 'override' | 'disabled' | 'custom';
	} | null) {
		if (!binding) return 'No binding';
		if (!binding.enabled) return 'Binding disabled';
		if (binding.limit == null || binding.period == null) return 'Binding configured';
		const label = `${binding.limit.toLocaleString()} / ${binding.period}s`;
		if (binding.source === 'override' || binding.source === 'custom') return `Binding ${label}`;
		return `Binding ${label} (default)`;
	}

	function formatBindingNames(names: string[]) {
		return names.length > 0 ? names.join(', ') : 'None configured';
	}

	function getBindingBadgeVariant(binding: {
		enabled: boolean;
		limit?: number;
		period?: number;
		source: 'default' | 'override' | 'disabled' | 'custom';
	} | null): 'default' | 'primary' | 'success' | 'warning' | 'danger' {
		if (!binding) return 'default';
		if (!binding.enabled) return 'danger';
		if (binding.source === 'override') return 'primary';
		if (binding.source === 'custom') return 'warning';
		return 'default';
	}

	function getBindingBadgeText(binding: {
		enabled: boolean;
		limit?: number;
		period?: number;
		source: 'default' | 'override' | 'disabled' | 'custom';
	} | null) {
		if (!binding) return 'Soft only';
		if (!binding.enabled) return 'Binding off';
		if (binding.source === 'override') return 'Binding override';
		if (binding.source === 'custom') return 'Custom group';
		return 'Default binding';
	}

	async function copyKey(keyId: string) {
		try {
			await navigator.clipboard.writeText(keyId);
			toastSuccess('Key ID copied to clipboard');
		} catch {
			toastError('Failed to copy');
		}
	}

	onMount(async () => {
		const [configResult, integrationsResult] = await Promise.allSettled([
			api.fetch<NonNullable<typeof config>>('data/config-info'),
			api.fetch<IntegrationsResponse>('data/settings/integrations'),
		]);
		if (configResult.status === 'fulfilled') {
			config = configResult.value;
		} else {
			loadError = describeActionError(configResult.reason, 'Failed to load configuration.');
			config = null;
		}

		if (integrationsResult.status === 'fulfilled') {
			applyIntegrations(integrationsResult.value);
		} else {
			integrationsLoadError = describeActionError(integrationsResult.reason, 'Failed to load integration settings.');
		}

		loading = false;
		fetchAdmins();
	});

	// ── Admin Management ────────────────────────────
	interface AdminAccount {
		id: string;
		email: string;
		createdAt: string;
		updatedAt: string;
	}

	let admins = $state<AdminAccount[]>([]);
	let adminsLoading = $state(true);
	let showAddAdmin = $state(false);
	let newAdminEmail = $state('');
	let newAdminPassword = $state('');
	let addingAdmin = $state(false);
	let deleteTarget = $state<AdminAccount | null>(null);
	let passwordTarget = $state<AdminAccount | null>(null);
	let newPassword = $state('');
	let changingPassword = $state(false);

	async function fetchAdmins() {
		try {
			const res = await api.fetch<{ admins: AdminAccount[] }>('data/admins');
			admins = res.admins;
		} catch (err) {
			admins = [];
			toastError(describeActionError(err, 'Failed to load admin accounts.'));
		} finally {
			adminsLoading = false;
		}
	}

	async function addAdmin() {
		if (!newAdminEmail.trim() || !newAdminPassword.trim()) return;
		addingAdmin = true;
		try {
			await api.fetch('data/admins', {
				method: 'POST',
				body: { email: newAdminEmail, password: newAdminPassword },
			});
			toastSuccess('Admin account created');
			showAddAdmin = false;
			newAdminEmail = '';
			newAdminPassword = '';
			await fetchAdmins();
		} catch (err) {
			toastError(describeActionError(err, 'Failed to create the admin account.'));
		} finally {
			addingAdmin = false;
		}
	}

	async function confirmDeleteAdmin() {
		if (!deleteTarget) return;
		const target = deleteTarget;
		deleteTarget = null;
		try {
			await api.fetch(`data/admins/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
			toastSuccess('Admin account deleted');
			await fetchAdmins();
		} catch (err) {
			toastError(describeActionError(err, 'Failed to delete the admin account.'));
		}
	}

	async function changePassword() {
		if (!passwordTarget || !newPassword.trim()) return;
		changingPassword = true;
		try {
			await api.fetch(`data/admins/${encodeURIComponent(passwordTarget.id)}/password`, {
				method: 'PUT',
				body: { password: newPassword },
			});
			toastSuccess('Password updated');
			passwordTarget = null;
			newPassword = '';
		} catch (err) {
			toastError(describeActionError(err, 'Failed to change the admin password.'));
		} finally {
			changingPassword = false;
		}
	}
</script>

<PageShell title="Project Info" description="Instance configuration, runtime integrations, and admin account controls" docsHref={adminDashboardDocs}>
	{#if loading}
		<div class="settings-grid">
			{#each Array(5) as _}
				<div class="settings-card">
					<h3 class="settings-card__title"><Skeleton width="120px" height="13px" /></h3>
					<div class="settings-rows">
						{#each Array(3) as __}
							<div class="settings-row">
								<Skeleton width="80px" height="12px" />
								<Skeleton width="100px" height="12px" />
							</div>
						{/each}
					</div>
				</div>
			{/each}
		</div>
	{:else if !config}
		<div class="settings-error">{loadError || 'Failed to load configuration. Check that the FlareBase admin API is running and retry.'}</div>
	{:else}
		<div class="settings-grid">
			<div class="settings-card">
				<h3 class="settings-card__title">Instance</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">Access policy</span>
						<Badge variant={config.release ? 'success' : 'default'}>
							{config.release ? 'Deny by default' : 'Allow by default'}
						</Badge>
					</div>
					<div class="settings-row">
						<span class="settings-key">Service Keys</span>
						<span class="settings-value">{config.serviceKeyCount} configured</span>
					</div>
					{#if config.serviceKeys && config.serviceKeys.length > 0}
						{#each config.serviceKeys as key, i}
							<div class="settings-row">
								<span class="settings-key">Key ID {i + 1}</span>
								<span class="settings-value settings-value--key">
									<code class="key-preview">{key}</code>
									<button class="copy-btn" title="Copy key ID" onclick={() => copyKey(key)}>
										<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="5" width="8" height="8" rx="1"/><path d="M3 11V3h8" stroke-linecap="round" stroke-linejoin="round"/></svg>
									</button>
								</span>
							</div>
						{/each}
					{/if}
				</div>
			</div>

			<!-- Primary database -->
			<div class="settings-card">
				<h3 class="settings-card__title">Database</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">Primary D1</span>
						<span class="settings-value">{config.database.tableCount} table{config.database.tableCount !== 1 ? 's' : ''}</span>
					</div>
				</div>
			</div>

			<!-- Bindings -->
			<div class="settings-card">
				<h3 class="settings-card__title">Bindings</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">KV Namespaces</span>
						<span class="settings-value">{formatBindingNames(config.bindings.kv)}</span>
					</div>
					<div class="settings-row">
						<span class="settings-key">Vectorize Indexes</span>
						<span class="settings-value">{formatBindingNames(config.bindings.vectorize)}</span>
					</div>
				</div>
			</div>

			<!-- Auth -->
			<div class="settings-card">
				<h3 class="settings-card__title">Auth</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">Anonymous Auth</span>
						<Badge variant={config.auth.anonymousAuth ? 'success' : 'default'}>
							{config.auth.anonymousAuth ? 'Enabled' : 'Disabled'}
						</Badge>
					</div>
					<div class="settings-row">
						<span class="settings-key">OAuth Providers</span>
						<span class="settings-value">
							{#if config.auth.providers.length > 0}
								{config.auth.providers.join(', ')}
							{:else}
								None configured
							{/if}
						</span>
					</div>
					{#if config.miniPrograms}
						<div class="settings-row">
							<span class="settings-key">WeChat Mini Program</span>
							<Badge variant={config.miniPrograms.wechat ? 'success' : 'default'}>
								{config.miniPrograms.wechat ? 'Enabled' : 'Disabled'}
							</Badge>
						</div>
					{/if}
				</div>
			</div>

			<!-- Storage -->
			<div class="settings-card">
				<h3 class="settings-card__title">Storage</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">Buckets</span>
						<span class="settings-value">
							{#if config.storageBuckets.length > 0}
								{config.storageBuckets.join(', ')}
							{:else}
								None configured
							{/if}
						</span>
					</div>
				</div>
			</div>

			<!-- Rate Limiting -->
			<div class="settings-card">
				<h3 class="settings-card__title">Rate Limiting</h3>
				<div class="settings-rows">
					{#if config.rateLimiting.length > 0}
						{#each config.rateLimiting as limit}
							<div class="settings-row settings-row--top">
								<span class="settings-key settings-key--stack">
									<code class="settings-code">{limit.group}</code>
									<Badge variant={getBindingBadgeVariant(limit.binding)}>
										{getBindingBadgeText(limit.binding)}
									</Badge>
								</span>
								<span class="settings-value settings-value--stack settings-value--rate">
									<span><span class="settings-inline-label">Soft</span>{formatRequests(limit.requests, limit.window)}</span>
									<span class="settings-subvalue">{formatBinding(limit.binding)}</span>
								</span>
							</div>
						{/each}
					{:else}
						<div class="settings-empty">No rate limit settings found</div>
					{/if}
				</div>
				<div class="settings-note">
					Defined in <code>flarebase.config.ts</code> or <code>config/rate-limits.ts</code>.
				</div>
			</div>
		</div>

		<!-- Runtime Integrations -->
		<section class="integrations-section">
			<div class="integrations-section__header">
				<div>
					<h3 class="integrations-section__title">Runtime Integrations</h3>
					<p class="integrations-section__desc">
						Configure third-party service credentials at runtime. Secrets are AES-GCM encrypted in D1 and override environment variables and <code>flarebase.config.ts</code> defaults.
					</p>
				</div>
			</div>

			{#if integrationsLoadError}
				<div class="settings-note settings-note--standalone">{integrationsLoadError}</div>
			{:else if integrations}
				<div class="settings-grid">
					<!-- Email Provider -->
					<div class="settings-card">
						<h4 class="settings-card__title">
							<span>Email Provider</span>
							<Badge variant={sourceBadgeVariant(integrations.email.source)}>
								{sourceBadgeLabel(integrations.email.source)}
							</Badge>
						</h4>
						<div class="integration-form">
							<Select
								label="Provider"
								options={EMAIL_PROVIDER_OPTIONS}
								bind:value={emailProvider}
							/>
							<Input label="From Address" bind:value={emailFrom} placeholder="no-reply@example.com" />
							<Input label="App Name" bind:value={emailAppName} placeholder="My App" />
							{#if emailProvider === 'mailgun'}
								<Input label="Mailgun Domain" bind:value={emailDomain} placeholder="mg.example.com" />
							{/if}
							{#if emailProvider === 'ses'}
								<Input label="AWS SES Region" bind:value={emailRegion} placeholder="us-east-1" />
							{/if}
							{#if emailProvider === 'cloudflare'}
								<Input label="Cloudflare Account ID" bind:value={emailAccountId} placeholder="Account ID" />
								<Input label="Cloudflare Email Binding" bind:value={emailBinding} placeholder="EMAIL" />
							{/if}
							<div class="secret-field">
								<div class="secret-field__header">
									<span class="secret-field__label">API Key / Token</span>
									<div class="secret-field__meta">
										{#if integrations.email.hasApiKey && !emailClearApiKey}
											<Badge variant="success">Configured</Badge>
										{/if}
										{#if integrations.email.hasApiKey}
											<label class="clear-toggle">
												<input
													type="checkbox"
													bind:checked={emailClearApiKey}
													onchange={() => { if (emailClearApiKey) emailApiKey = ''; }}
												/>
												<span>Clear</span>
											</label>
										{/if}
									</div>
								</div>
								<Input
									aria-label="Email API Key"
									type="password"
									bind:value={emailApiKey}
									placeholder={integrations.email.hasApiKey ? 'Leave blank to keep existing key' : 'Enter API key'}
									disabled={emailClearApiKey}
								/>
							</div>
							<div class="integration-actions">
								{#if integrations.email.source === 'runtime'}
									<Button
										variant="secondary"
										size="sm"
										onclick={() => resetIntegration('email')}
										loading={resettingSection === 'email'}
										disabled={savingSection !== null || resettingSection !== null}
									>
										Reset Email
									</Button>
								{/if}
								<Button
									variant="primary"
									size="sm"
									onclick={saveEmailIntegration}
									loading={savingSection === 'email'}
									disabled={savingSection !== null || resettingSection !== null}
								>
									Save Email
								</Button>
							</div>
						</div>
					</div>

					<!-- Push FCM -->
					<div class="settings-card">
						<h4 class="settings-card__title">
							<span>Push Notifications (FCM)</span>
							<Badge variant={sourceBadgeVariant(integrations.push.source)}>
								{sourceBadgeLabel(integrations.push.source)}
							</Badge>
						</h4>
						<div class="integration-form">
							<Input label="Firebase Project ID" bind:value={pushProjectId} placeholder="my-firebase-project" />
							<div class="secret-field">
								<div class="secret-field__header">
									<span class="secret-field__label">Service Account JSON</span>
									<div class="secret-field__meta">
										{#if integrations.push.fcm.hasServiceAccount && !pushClearServiceAccount}
											<Badge variant="success">Configured</Badge>
										{/if}
										{#if integrations.push.fcm.hasServiceAccount}
											<label class="clear-toggle">
												<input
													type="checkbox"
													bind:checked={pushClearServiceAccount}
													onchange={() => { if (pushClearServiceAccount) pushServiceAccount = ''; }}
												/>
												<span>Clear</span>
											</label>
										{/if}
									</div>
								</div>
								<textarea
									aria-label="FCM Service Account JSON"
									class="integration-textarea"
									rows="4"
									bind:value={pushServiceAccount}
									placeholder={integrations.push.fcm.hasServiceAccount ? 'Leave blank to keep existing service account JSON' : '{"type":"service_account","client_email":"...","private_key":"..."}'}
									disabled={pushClearServiceAccount}
								></textarea>
							</div>
							<div class="integration-actions">
								{#if integrations.push.source === 'runtime'}
									<Button
										variant="secondary"
										size="sm"
										onclick={() => resetIntegration('push')}
										loading={resettingSection === 'push'}
										disabled={savingSection !== null || resettingSection !== null}
									>
										Reset Push
									</Button>
								{/if}
								<Button
									variant="primary"
									size="sm"
									onclick={savePushIntegration}
									loading={savingSection === 'push'}
									disabled={savingSection !== null || resettingSection !== null}
								>
									Save Push
								</Button>
							</div>
						</div>
					</div>

					<!-- SMS Provider -->
					<div class="settings-card">
						<h4 class="settings-card__title">
							<span>SMS Provider</span>
							<Badge variant={sourceBadgeVariant(integrations.sms.source)}>
								{sourceBadgeLabel(integrations.sms.source)}
							</Badge>
						</h4>
						<div class="integration-form">
							<Select
								label="Provider"
								options={SMS_PROVIDER_OPTIONS}
								bind:value={smsProvider}
							/>
							<Input label="Sender Phone Number" bind:value={smsFrom} placeholder="+15551234567" />
							{#if !smsProvider || smsProvider === 'twilio'}
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">Twilio Account SID</span>
										<div class="secret-field__meta">
											{#if integrations.sms.hasAccountSid && !smsClearAccountSid}
												<Badge variant="success">Configured</Badge>
											{/if}
											{#if integrations.sms.hasAccountSid}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={smsClearAccountSid}
														onchange={() => { if (smsClearAccountSid) smsAccountSid = ''; }}
													/>
													<span>Clear</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label="SMS Account SID"
										type="password"
										bind:value={smsAccountSid}
										placeholder={integrations.sms.hasAccountSid ? 'Leave blank to keep existing SID' : 'AC...'}
										disabled={smsClearAccountSid}
									/>
								</div>
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">Twilio Auth Token</span>
										<div class="secret-field__meta">
											{#if integrations.sms.hasAuthToken && !smsClearAuthToken}
												<Badge variant="success">Configured</Badge>
											{/if}
											{#if integrations.sms.hasAuthToken}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={smsClearAuthToken}
														onchange={() => { if (smsClearAuthToken) smsAuthToken = ''; }}
													/>
													<span>Clear</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label="SMS Auth Token"
										type="password"
										bind:value={smsAuthToken}
										placeholder={integrations.sms.hasAuthToken ? 'Leave blank to keep existing token' : 'Auth token'}
										disabled={smsClearAuthToken}
									/>
								</div>
							{/if}
							{#if !smsProvider || smsProvider === 'messagebird' || smsProvider === 'vonage'}
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">SMS API Key</span>
										<div class="secret-field__meta">
											{#if integrations.sms.hasApiKey && !smsClearApiKey}
												<Badge variant="success">Configured</Badge>
											{/if}
											{#if integrations.sms.hasApiKey}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={smsClearApiKey}
														onchange={() => { if (smsClearApiKey) smsApiKey = ''; }}
													/>
													<span>Clear</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label="SMS API Key"
										type="password"
										bind:value={smsApiKey}
										placeholder={integrations.sms.hasApiKey ? 'Leave blank to keep existing key' : 'API key'}
										disabled={smsClearApiKey}
									/>
								</div>
							{/if}
							{#if !smsProvider || smsProvider === 'vonage'}
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">Vonage API Secret</span>
										<div class="secret-field__meta">
											{#if integrations.sms.hasApiSecret && !smsClearApiSecret}
												<Badge variant="success">Configured</Badge>
											{/if}
											{#if integrations.sms.hasApiSecret}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={smsClearApiSecret}
														onchange={() => { if (smsClearApiSecret) smsApiSecret = ''; }}
													/>
													<span>Clear</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label="SMS API Secret"
										type="password"
										bind:value={smsApiSecret}
										placeholder={integrations.sms.hasApiSecret ? 'Leave blank to keep existing secret' : 'API secret'}
										disabled={smsClearApiSecret}
									/>
								</div>
							{/if}
							<div class="integration-actions">
								{#if integrations.sms.source === 'runtime'}
									<Button
										variant="secondary"
										size="sm"
										onclick={() => resetIntegration('sms')}
										loading={resettingSection === 'sms'}
										disabled={savingSection !== null || resettingSection !== null}
									>
										Reset SMS
									</Button>
								{/if}
								<Button
									variant="primary"
									size="sm"
									onclick={saveSmsIntegration}
									loading={savingSection === 'sms'}
									disabled={savingSection !== null || resettingSection !== null}
								>
									Save SMS
								</Button>
							</div>
						</div>
					</div>

					<!-- CAPTCHA (Turnstile) -->
					<div class="settings-card">
						<h4 class="settings-card__title">
							<span>CAPTCHA (Turnstile)</span>
							<Badge variant={sourceBadgeVariant(integrations.captcha.source)}>
								{sourceBadgeLabel(integrations.captcha.source)}
							</Badge>
						</h4>
						<div class="integration-form">
							<Toggle label="Enable CAPTCHA Verification" bind:checked={captchaEnabled} />
							<Input label="Turnstile Site Key" bind:value={captchaSiteKey} placeholder="0x4AAAAAAA..." />
							<div class="secret-field">
								<div class="secret-field__header">
									<span class="secret-field__label">Turnstile Secret Key</span>
									<div class="secret-field__meta">
										{#if integrations.captcha.hasSecretKey && !captchaClearSecretKey}
											<Badge variant="success">Configured</Badge>
										{/if}
										{#if integrations.captcha.hasSecretKey}
											<label class="clear-toggle">
												<input
													type="checkbox"
													bind:checked={captchaClearSecretKey}
													onchange={() => { if (captchaClearSecretKey) captchaSecretKey = ''; }}
												/>
												<span>Clear</span>
											</label>
										{/if}
									</div>
								</div>
								<Input
									aria-label="CAPTCHA Secret Key"
									type="password"
									bind:value={captchaSecretKey}
									placeholder={integrations.captcha.hasSecretKey ? 'Leave blank to keep existing secret key' : '0x4AAAAAAA...'}
									disabled={captchaClearSecretKey}
								/>
							</div>
							<label class="textarea-label">
								<span class="secret-field__label">Allowed Hostnames (one per line)</span>
								<textarea
									class="integration-textarea"
									rows="3"
									bind:value={captchaHostnamesText}
									placeholder="app.example.com"
								></textarea>
							</label>
							<Input
								label="Siteverify Timeout (ms)"
								type="number"
								bind:value={captchaTimeout}
								placeholder="5000"
							/>
							<div class="integration-actions">
								{#if integrations.captcha.source === 'runtime'}
									<Button
										variant="secondary"
										size="sm"
										onclick={() => resetIntegration('captcha')}
										loading={resettingSection === 'captcha'}
										disabled={savingSection !== null || resettingSection !== null}
									>
										Reset CAPTCHA
									</Button>
								{/if}
								<Button
									variant="primary"
									size="sm"
									onclick={saveCaptchaIntegration}
									loading={savingSection === 'captcha'}
									disabled={savingSection !== null || resettingSection !== null}
								>
									Save CAPTCHA
								</Button>
							</div>
						</div>
					</div>
				</div>
			{/if}
		</section>

		<!-- Admin Accounts -->
		<div class="settings-card settings-card--full">
			<h3 class="settings-card__title">
				Admin Accounts
				<Button variant="primary" size="sm" onclick={() => (showAddAdmin = true)}>+ Add Admin</Button>
			</h3>
			<div class="settings-rows">
				{#if adminsLoading}
					{#each Array(2) as _}
						<div class="settings-row">
							<Skeleton width="150px" height="12px" />
							<Skeleton width="80px" height="12px" />
						</div>
					{/each}
				{:else if admins.length === 0}
					<div class="settings-empty">No admin accounts found</div>
				{:else}
					{#each admins as admin (admin.id)}
						<div class="settings-row">
							<span class="settings-key">{admin.email}</span>
							<span class="settings-value settings-value--actions">
								<span class="settings-date">{new Date(admin.createdAt).toLocaleDateString()}</span>
								<Button variant="secondary" size="sm" onclick={() => { passwordTarget = admin; newPassword = ''; }}>
									Change Password
								</Button>
								<Button
									variant="danger"
									size="sm"
									onclick={() => (deleteTarget = admin)}
									disabled={admins.length <= 1}
								>
									Delete
								</Button>
							</span>
						</div>
					{/each}
				{/if}
			</div>
		</div>
	{/if}
</PageShell>

<!-- Add Admin Modal -->
{#if showAddAdmin}
	<Modal open={true} title="Add Admin Account" onclose={() => (showAddAdmin = false)}>
		<form onsubmit={(e) => { e.preventDefault(); addAdmin(); }}>
			<div class="modal-fields">
				<Input label="Email" type="email" bind:value={newAdminEmail} />
				<Input label="Password" type="password" bind:value={newAdminPassword} />
			</div>
			<div class="modal-actions">
				<Button variant="secondary" onclick={() => (showAddAdmin = false)}>Cancel</Button>
				<Button variant="primary" type="submit" loading={addingAdmin} disabled={!newAdminEmail.trim() || newAdminPassword.length < 8}>
					Create Admin
				</Button>
			</div>
		</form>
	</Modal>
{/if}

<!-- Change Password Modal -->
{#if passwordTarget}
	<Modal open={true} title="Change Password" onclose={() => (passwordTarget = null)}>
		<form onsubmit={(e) => { e.preventDefault(); changePassword(); }}>
			<p class="modal-info">Changing password for <strong>{passwordTarget.email}</strong></p>
			<div class="modal-fields">
				<Input label="New Password" type="password" bind:value={newPassword} />
			</div>
			<div class="modal-actions">
				<Button variant="secondary" onclick={() => (passwordTarget = null)}>Cancel</Button>
				<Button variant="primary" type="submit" loading={changingPassword} disabled={newPassword.length < 8}>
					Update Password
				</Button>
			</div>
		</form>
	</Modal>
{/if}

<!-- Delete Admin Confirm -->
{#if deleteTarget}
	<ConfirmDialog
		open={true}
		title="Delete Admin Account"
		message="Are you sure you want to delete the admin account {deleteTarget.email}? This cannot be undone."
		confirmLabel="Delete"
		confirmVariant="danger"
		onconfirm={confirmDeleteAdmin}
		oncancel={() => (deleteTarget = null)}
	/>
{/if}

<style>
	.settings-error {
		padding: var(--space-7);
		text-align: center;
		color: var(--color-danger);
	}

	.settings-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 350px), 1fr));
		gap: var(--space-4);
	}

	.settings-card {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow: hidden;
		margin-bottom: var(--space-4);
	}

	.settings-grid .settings-card {
		margin-bottom: 0;
	}

	.settings-card__title {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2);
		margin: 0;
		padding: var(--space-3) var(--space-4);
		font-size: 13px;
		font-weight: 600;
		background: var(--color-bg-secondary);
		border-bottom: 1px solid var(--color-border);
	}

	.settings-rows { display: flex; flex-direction: column; }

	.settings-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: var(--space-2) var(--space-4);
		border-bottom: 1px solid var(--color-border);
		gap: var(--space-2);
	}

	.settings-row:last-child { border-bottom: none; }
	.settings-row--top { align-items: flex-start; }

	.settings-key { font-size: 12px; color: var(--color-text-secondary); font-weight: 500; }
	.settings-key--stack { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
	.settings-value { font-size: 12px; font-family: var(--font-mono); color: var(--color-text); text-align: right; }
	.settings-value--stack { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; }
	.settings-value--rate { gap: 4px; }
	.settings-subvalue { font-size: 11px; color: var(--color-text-tertiary); }
	.settings-inline-label {
		display: inline-block;
		margin-right: 6px;
		font-size: 10px;
		font-family: var(--font-sans, inherit);
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--color-text-tertiary);
	}
	.settings-code {
		font-size: 11px;
		font-family: var(--font-mono);
		color: var(--color-text);
		background: var(--color-bg-secondary);
		padding: 2px 6px;
		border-radius: var(--radius-sm);
	}
	.settings-empty { padding: var(--space-3) var(--space-4); color: var(--color-text-tertiary); font-size: 12px; }
	.settings-note {
		padding: var(--space-2) var(--space-4);
		border-top: 1px solid var(--color-border);
		background: var(--color-bg-secondary);
		font-size: 11px;
		color: var(--color-text-tertiary);
	}

	.settings-note--standalone {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.integrations-section {
		margin-top: var(--space-6);
		margin-bottom: var(--space-5);
	}

	.integrations-section__header {
		margin-bottom: var(--space-3);
	}

	.integrations-section__title {
		margin: 0;
		font-size: 15px;
		font-weight: 600;
		color: var(--color-text);
	}

	.integrations-section__desc {
		margin: 4px 0 0;
		font-size: 12px;
		color: var(--color-text-secondary);
	}

	.integrations-section__desc code {
		font-family: var(--font-mono);
	}

	.integration-form {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		padding: var(--space-4);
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
	}

	.secret-field__label {
		font-size: 12px;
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
		font-size: 11px;
		color: var(--color-text-secondary);
		cursor: pointer;
	}

	.textarea-label {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
	}

	.integration-textarea {
		width: 100%;
		box-sizing: border-box;
		padding: var(--space-2) var(--space-3);
		font-size: 12px;
		font-family: var(--font-mono);
		line-height: 1.4;
		color: var(--color-text);
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		resize: vertical;
	}

	.integration-actions {
		display: flex;
		justify-content: flex-end;
		gap: var(--space-2);
		padding-top: var(--space-2);
		border-top: 1px solid var(--color-border);
	}

	.settings-value--key {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}

	.key-preview {
		font-size: 11px;
		color: var(--color-text-secondary);
		background: var(--color-bg-secondary);
		padding: 2px 6px;
		border-radius: var(--radius-sm);
		letter-spacing: 0.02em;
	}

	.copy-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 22px;
		height: 22px;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		background: var(--color-bg);
		color: var(--color-text-secondary);
		cursor: pointer;
		transition: all 0.15s ease;
		flex-shrink: 0;
	}

	.copy-btn:hover {
		background: var(--color-bg-secondary);
		color: var(--color-text);
		border-color: var(--color-border-hover, var(--color-border));
	}

	.settings-card--full {
		grid-column: 1 / -1;
	}

	.settings-value--actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}

	.settings-date {
		font-size: 11px;
		color: var(--color-text-tertiary);
		margin-right: var(--space-2);
	}

	.modal-fields {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		margin-bottom: var(--space-4);
	}

	.modal-actions {
		display: flex;
		justify-content: flex-end;
		gap: var(--space-2);
	}

	.modal-info {
		font-size: 13px;
		color: var(--color-text-secondary);
		margin: 0 0 var(--space-3) 0;
	}
</style>
