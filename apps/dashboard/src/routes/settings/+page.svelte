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
	import { localeStore, t, tr } from '$lib/i18n';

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

	const EMAIL_PROVIDER_OPTIONS = $derived([
		{ value: '', label: $tr('settings.providerNoneDefault') },
		{ value: 'resend', label: 'Resend' },
		{ value: 'sendgrid', label: 'SendGrid' },
		{ value: 'mailgun', label: 'Mailgun' },
		{ value: 'ses', label: 'Amazon SES' },
		{ value: 'cloudflare', label: 'Cloudflare Email Sending' },
	]);

	const SMS_PROVIDER_OPTIONS = $derived([
		{ value: '', label: $tr('settings.providerNoneDefault') },
		{ value: 'twilio', label: 'Twilio' },
		{ value: 'messagebird', label: 'MessageBird' },
		{ value: 'vonage', label: 'Vonage' },
	]);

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
		if (source === 'runtime') return $tr('settings.sourceRuntime');
		if (source === 'config') return $tr('settings.sourceConfig');
		if (source === 'env') return $tr('settings.sourceEnv');
		return $tr('settings.sourceNone');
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
			toastSuccess(t('settings.emailSaved'));
		} catch (err) {
			toastError(describeActionError(err, t('settings.emailSaveFailed')));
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
			toastSuccess(t('settings.pushSaved'));
		} catch (err) {
			toastError(describeActionError(err, t('settings.pushSaveFailed')));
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
			toastSuccess(t('settings.smsSaved'));
		} catch (err) {
			toastError(describeActionError(err, t('settings.smsSaveFailed')));
		} finally {
			savingSection = null;
		}
	}

	async function saveCaptchaIntegration() {
		let timeoutValue: number | null = null;
		if (captchaTimeout.trim()) {
			const parsed = Number(captchaTimeout.trim());
			if (!Number.isInteger(parsed) || parsed < 250 || parsed > 30000) {
				toastError(t('settings.siteverifyTimeoutError'));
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
			toastSuccess(t('settings.captchaSaved'));
		} catch (err) {
			toastError(describeActionError(err, t('settings.captchaSaveFailed')));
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
			toastSuccess(t('settings.resetSectionSuccess', { section: section.toUpperCase() }));
		} catch (err) {
			toastError(describeActionError(err, t('settings.resetSectionFailed', { section })));
		} finally {
			resettingSection = null;
		}
	}

	function formatRequests(requests: number, window: string, locale: string) {
		return `${requests.toLocaleString(locale)} / ${window}`;
	}

	function formatBinding(binding: {
		enabled: boolean;
		limit?: number;
		period?: number;
		source: 'default' | 'override' | 'disabled' | 'custom';
	} | null, locale: string) {
		if (!binding) return $tr('settings.noBinding');
		if (!binding.enabled) return $tr('settings.bindingDisabled');
		if (binding.limit == null || binding.period == null) return $tr('settings.bindingConfigured');
		const label = `${binding.limit.toLocaleString(locale)} / ${binding.period}s`;
		if (binding.source === 'override' || binding.source === 'custom') return $tr('settings.bindingValue', { value: label });
		return $tr('settings.bindingValueDefault', { value: label });
	}

	function formatBindingNames(names: string[]) {
		return names.length > 0 ? names.join(', ') : $tr('settings.noneConfigured');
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
		if (!binding) return $tr('settings.softOnly');
		if (!binding.enabled) return $tr('settings.bindingOff');
		if (binding.source === 'override') return $tr('settings.bindingOverride');
		if (binding.source === 'custom') return $tr('settings.customGroup');
		return $tr('settings.defaultBinding');
	}

	async function copyKey(keyId: string) {
		try {
			await navigator.clipboard.writeText(keyId);
			toastSuccess(t('settings.keyCopied'));
		} catch {
			toastError(t('settings.copyFailed'));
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
			loadError = describeActionError(configResult.reason, t('settings.loadConfigFailed'));
			config = null;
		}

		if (integrationsResult.status === 'fulfilled') {
			applyIntegrations(integrationsResult.value);
		} else {
			integrationsLoadError = describeActionError(integrationsResult.reason, t('settings.loadIntegrationsFailed'));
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
			toastError(describeActionError(err, t('settings.loadAdminsFailed')));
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
			toastSuccess(t('settings.adminCreated'));
			showAddAdmin = false;
			newAdminEmail = '';
			newAdminPassword = '';
			await fetchAdmins();
		} catch (err) {
			toastError(describeActionError(err, t('settings.adminCreateFailed')));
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
			toastSuccess(t('settings.adminDeleted'));
			await fetchAdmins();
		} catch (err) {
			toastError(describeActionError(err, t('settings.adminDeleteFailed')));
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
			toastSuccess(t('settings.passwordUpdated'));
			passwordTarget = null;
			newPassword = '';
		} catch (err) {
			toastError(describeActionError(err, t('settings.passwordUpdateFailed')));
		} finally {
			changingPassword = false;
		}
	}
</script>

<PageShell title={$tr('settings.title')} description={$tr('settings.desc')} docsHref={adminDashboardDocs}>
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
		<div class="settings-error">{loadError || $tr('settings.loadConfigFallback')}</div>
	{:else}
		<div class="settings-grid">
			<div class="settings-card">
				<h3 class="settings-card__title">{$tr('settings.instance')}</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">{$tr('settings.accessPolicy')}</span>
						<Badge variant={config.release ? 'success' : 'default'}>
							{config.release ? $tr('settings.denyByDefault') : $tr('settings.allowByDefault')}
						</Badge>
					</div>
					<div class="settings-row">
						<span class="settings-key">{$tr('settings.serviceKeys')}</span>
						<span class="settings-value">{$tr('settings.configuredCount', { count: config.serviceKeyCount })}</span>
					</div>
					{#if config.serviceKeys && config.serviceKeys.length > 0}
						{#each config.serviceKeys as key, i}
							<div class="settings-row">
								<span class="settings-key">{$tr('settings.keyIdIndex', { index: i + 1 })}</span>
								<span class="settings-value settings-value--key">
									<code class="key-preview">{key}</code>
									<button class="copy-btn" title={$tr('settings.copyKeyId')} onclick={() => copyKey(key)}>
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
				<h3 class="settings-card__title">{$tr('settings.database')}</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">{$tr('settings.primaryD1')}</span>
						<span class="settings-value">{$tr('settings.tableCount', { count: config.database.tableCount })}</span>
					</div>
				</div>
			</div>

			<!-- Bindings -->
			<div class="settings-card">
				<h3 class="settings-card__title">{$tr('settings.bindings')}</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">{$tr('settings.kvNamespaces')}</span>
						<span class="settings-value">{formatBindingNames(config.bindings.kv)}</span>
					</div>
					<div class="settings-row">
						<span class="settings-key">{$tr('settings.vectorizeIndexes')}</span>
						<span class="settings-value">{formatBindingNames(config.bindings.vectorize)}</span>
					</div>
				</div>
			</div>

			<!-- Auth -->
			<div class="settings-card">
				<h3 class="settings-card__title">{$tr('settings.auth')}</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">{$tr('settings.anonymousAuth')}</span>
						<Badge variant={config.auth.anonymousAuth ? 'success' : 'default'}>
							{config.auth.anonymousAuth ? $tr('common.enabled') : $tr('common.disabled')}
						</Badge>
					</div>
					<div class="settings-row">
						<span class="settings-key">{$tr('settings.oauthProviders')}</span>
						<span class="settings-value">
							{#if config.auth.providers.length > 0}
								{config.auth.providers.join(', ')}
							{:else}
								{$tr('settings.noneConfigured')}
							{/if}
						</span>
					</div>
					{#if config.miniPrograms}
						<div class="settings-row">
							<span class="settings-key">{$tr('settings.wechatMiniProgram')}</span>
							<Badge variant={config.miniPrograms.wechat ? 'success' : 'default'}>
								{config.miniPrograms.wechat ? $tr('common.enabled') : $tr('common.disabled')}
							</Badge>
						</div>
					{/if}
				</div>
			</div>

			<!-- Storage -->
			<div class="settings-card">
				<h3 class="settings-card__title">{$tr('settings.storage')}</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">{$tr('settings.buckets')}</span>
						<span class="settings-value">
							{#if config.storageBuckets.length > 0}
								{config.storageBuckets.join(', ')}
							{:else}
								{$tr('settings.noneConfigured')}
							{/if}
						</span>
					</div>
				</div>
			</div>

			<!-- Rate Limiting -->
			<div class="settings-card">
				<h3 class="settings-card__title">{$tr('settings.rateLimiting')}</h3>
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
									<span><span class="settings-inline-label">{$tr('settings.softLabel')}</span>{formatRequests(limit.requests, limit.window, $localeStore)}</span>
									<span class="settings-subvalue">{formatBinding(limit.binding, $localeStore)}</span>
								</span>
							</div>
						{/each}
					{:else}
						<div class="settings-empty">{$tr('settings.noRateLimits')}</div>
					{/if}
				</div>
				<div class="settings-note">
					{$tr('settings.rateLimitsNotePrefix')}<code>flarebase.config.ts</code>{$tr('settings.rateLimitsNoteMid')}<code>config/rate-limits.ts</code>{$tr('settings.rateLimitsNoteSuffix')}
				</div>
			</div>
		</div>

		<!-- Runtime Integrations -->
		<section class="integrations-section">
			<div class="integrations-section__header">
				<div>
					<h3 class="integrations-section__title">{$tr('settings.runtimeIntegrations')}</h3>
					<p class="integrations-section__desc">
						{$tr('settings.runtimeIntegrationsDescPrefix')}<code>flarebase.config.ts</code>{$tr('settings.runtimeIntegrationsDescSuffix')}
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
							<span>{$tr('settings.emailProvider')}</span>
							<Badge variant={sourceBadgeVariant(integrations.email.source)}>
								{sourceBadgeLabel(integrations.email.source)}
							</Badge>
						</h4>
						<div class="integration-form">
							<Select
								label={$tr('settings.providerLabel')}
								options={EMAIL_PROVIDER_OPTIONS}
								bind:value={emailProvider}
							/>
							<Input label={$tr('settings.fromAddress')} bind:value={emailFrom} placeholder="no-reply@example.com" />
							<Input label={$tr('settings.appName')} bind:value={emailAppName} placeholder="My App" />
							{#if emailProvider === 'mailgun'}
								<Input label={$tr('settings.mailgunDomain')} bind:value={emailDomain} placeholder="mg.example.com" />
							{/if}
							{#if emailProvider === 'ses'}
								<Input label={$tr('settings.awsSesRegion')} bind:value={emailRegion} placeholder="us-east-1" />
							{/if}
							{#if emailProvider === 'cloudflare'}
								<Input label={$tr('settings.cfAccountId')} bind:value={emailAccountId} placeholder="Account ID" />
								<Input label={$tr('settings.cfEmailBinding')} bind:value={emailBinding} placeholder="EMAIL" />
							{/if}
							<div class="secret-field">
								<div class="secret-field__header">
									<span class="secret-field__label">{$tr('settings.apiKeyToken')}</span>
									<div class="secret-field__meta">
										{#if integrations.email.hasApiKey && !emailClearApiKey}
											<Badge variant="success">{$tr('auth.configured')}</Badge>
										{/if}
										{#if integrations.email.hasApiKey}
											<label class="clear-toggle">
												<input
													type="checkbox"
													bind:checked={emailClearApiKey}
													onchange={() => { if (emailClearApiKey) emailApiKey = ''; }}
												/>
												<span>{$tr('common.clear')}</span>
											</label>
										{/if}
									</div>
								</div>
								<Input
									aria-label={$tr('settings.emailApiKeyAria')}
									type="password"
									bind:value={emailApiKey}
									placeholder={integrations.email.hasApiKey ? $tr('settings.keepExistingKey') : $tr('settings.enterApiKey')}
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
										{$tr('settings.resetEmail')}
									</Button>
								{/if}
								<Button
									variant="primary"
									size="sm"
									onclick={saveEmailIntegration}
									loading={savingSection === 'email'}
									disabled={savingSection !== null || resettingSection !== null}
								>
									{$tr('settings.saveEmail')}
								</Button>
							</div>
						</div>
					</div>

					<!-- Push FCM -->
					<div class="settings-card">
						<h4 class="settings-card__title">
							<span>{$tr('settings.pushFcmTitle')}</span>
							<Badge variant={sourceBadgeVariant(integrations.push.source)}>
								{sourceBadgeLabel(integrations.push.source)}
							</Badge>
						</h4>
						<div class="integration-form">
							<Input label={$tr('settings.firebaseProjectId')} bind:value={pushProjectId} placeholder="my-firebase-project" />
							<div class="secret-field">
								<div class="secret-field__header">
									<span class="secret-field__label">{$tr('settings.serviceAccountJson')}</span>
									<div class="secret-field__meta">
										{#if integrations.push.fcm.hasServiceAccount && !pushClearServiceAccount}
											<Badge variant="success">{$tr('auth.configured')}</Badge>
										{/if}
										{#if integrations.push.fcm.hasServiceAccount}
											<label class="clear-toggle">
												<input
													type="checkbox"
													bind:checked={pushClearServiceAccount}
													onchange={() => { if (pushClearServiceAccount) pushServiceAccount = ''; }}
												/>
												<span>{$tr('common.clear')}</span>
											</label>
										{/if}
									</div>
								</div>
								<textarea
									aria-label={$tr('settings.fcmJsonAria')}
									class="integration-textarea"
									rows="4"
									bind:value={pushServiceAccount}
									placeholder={integrations.push.fcm.hasServiceAccount ? $tr('settings.keepExistingServiceAccount') : '{"type":"service_account","client_email":"...","private_key":"..."}'}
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
										{$tr('settings.resetPush')}
									</Button>
								{/if}
								<Button
									variant="primary"
									size="sm"
									onclick={savePushIntegration}
									loading={savingSection === 'push'}
									disabled={savingSection !== null || resettingSection !== null}
								>
									{$tr('settings.savePush')}
								</Button>
							</div>
						</div>
					</div>

					<!-- SMS Provider -->
					<div class="settings-card">
						<h4 class="settings-card__title">
							<span>{$tr('settings.smsProvider')}</span>
							<Badge variant={sourceBadgeVariant(integrations.sms.source)}>
								{sourceBadgeLabel(integrations.sms.source)}
							</Badge>
						</h4>
						<div class="integration-form">
							<Select
								label={$tr('settings.providerLabel')}
								options={SMS_PROVIDER_OPTIONS}
								bind:value={smsProvider}
							/>
							<Input label={$tr('settings.senderPhone')} bind:value={smsFrom} placeholder="+15551234567" />
							{#if !smsProvider || smsProvider === 'twilio'}
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">{$tr('settings.twilioAccountSid')}</span>
										<div class="secret-field__meta">
											{#if integrations.sms.hasAccountSid && !smsClearAccountSid}
												<Badge variant="success">{$tr('auth.configured')}</Badge>
											{/if}
											{#if integrations.sms.hasAccountSid}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={smsClearAccountSid}
														onchange={() => { if (smsClearAccountSid) smsAccountSid = ''; }}
													/>
													<span>{$tr('common.clear')}</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label={$tr('settings.smsAccountSidAria')}
										type="password"
										bind:value={smsAccountSid}
										placeholder={integrations.sms.hasAccountSid ? $tr('settings.keepExistingSid') : 'AC...'}
										disabled={smsClearAccountSid}
									/>
								</div>
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">{$tr('settings.twilioAuthToken')}</span>
										<div class="secret-field__meta">
											{#if integrations.sms.hasAuthToken && !smsClearAuthToken}
												<Badge variant="success">{$tr('auth.configured')}</Badge>
											{/if}
											{#if integrations.sms.hasAuthToken}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={smsClearAuthToken}
														onchange={() => { if (smsClearAuthToken) smsAuthToken = ''; }}
													/>
													<span>{$tr('common.clear')}</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label={$tr('settings.smsAuthTokenAria')}
										type="password"
										bind:value={smsAuthToken}
										placeholder={integrations.sms.hasAuthToken ? $tr('settings.keepExistingToken') : $tr('settings.authTokenPlaceholder')}
										disabled={smsClearAuthToken}
									/>
								</div>
							{/if}
							{#if !smsProvider || smsProvider === 'messagebird' || smsProvider === 'vonage'}
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">{$tr('settings.smsApiKey')}</span>
										<div class="secret-field__meta">
											{#if integrations.sms.hasApiKey && !smsClearApiKey}
												<Badge variant="success">{$tr('auth.configured')}</Badge>
											{/if}
											{#if integrations.sms.hasApiKey}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={smsClearApiKey}
														onchange={() => { if (smsClearApiKey) smsApiKey = ''; }}
													/>
													<span>{$tr('common.clear')}</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label={$tr('settings.smsApiKey')}
										type="password"
										bind:value={smsApiKey}
										placeholder={integrations.sms.hasApiKey ? $tr('settings.keepExistingKey') : $tr('settings.apiKeyPlaceholder')}
										disabled={smsClearApiKey}
									/>
								</div>
							{/if}
							{#if !smsProvider || smsProvider === 'vonage'}
								<div class="secret-field">
									<div class="secret-field__header">
										<span class="secret-field__label">{$tr('settings.vonageApiSecret')}</span>
										<div class="secret-field__meta">
											{#if integrations.sms.hasApiSecret && !smsClearApiSecret}
												<Badge variant="success">{$tr('auth.configured')}</Badge>
											{/if}
											{#if integrations.sms.hasApiSecret}
												<label class="clear-toggle">
													<input
														type="checkbox"
														bind:checked={smsClearApiSecret}
														onchange={() => { if (smsClearApiSecret) smsApiSecret = ''; }}
													/>
													<span>{$tr('common.clear')}</span>
												</label>
											{/if}
										</div>
									</div>
									<Input
										aria-label={$tr('settings.smsApiSecretAria')}
										type="password"
										bind:value={smsApiSecret}
										placeholder={integrations.sms.hasApiSecret ? $tr('settings.keepExistingSecret') : $tr('settings.apiSecretPlaceholder')}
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
										{$tr('settings.resetSms')}
									</Button>
								{/if}
								<Button
									variant="primary"
									size="sm"
									onclick={saveSmsIntegration}
									loading={savingSection === 'sms'}
									disabled={savingSection !== null || resettingSection !== null}
								>
									{$tr('settings.saveSms')}
								</Button>
							</div>
						</div>
					</div>

					<!-- CAPTCHA (Turnstile) -->
					<div class="settings-card">
						<h4 class="settings-card__title">
							<span>{$tr('settings.captchaTitle')}</span>
							<Badge variant={sourceBadgeVariant(integrations.captcha.source)}>
								{sourceBadgeLabel(integrations.captcha.source)}
							</Badge>
						</h4>
						<div class="integration-form">
							<Toggle label={$tr('settings.enableCaptcha')} bind:checked={captchaEnabled} />
							<Input label={$tr('settings.turnstileSiteKey')} bind:value={captchaSiteKey} placeholder="0x4AAAAAAA..." />
							<div class="secret-field">
								<div class="secret-field__header">
									<span class="secret-field__label">{$tr('settings.turnstileSecretKey')}</span>
									<div class="secret-field__meta">
										{#if integrations.captcha.hasSecretKey && !captchaClearSecretKey}
											<Badge variant="success">{$tr('auth.configured')}</Badge>
										{/if}
										{#if integrations.captcha.hasSecretKey}
											<label class="clear-toggle">
												<input
													type="checkbox"
													bind:checked={captchaClearSecretKey}
													onchange={() => { if (captchaClearSecretKey) captchaSecretKey = ''; }}
												/>
												<span>{$tr('common.clear')}</span>
											</label>
										{/if}
									</div>
								</div>
								<Input
									aria-label={$tr('settings.captchaSecretAria')}
									type="password"
									bind:value={captchaSecretKey}
									placeholder={integrations.captcha.hasSecretKey ? $tr('settings.keepExistingSecretKey') : '0x4AAAAAAA...'}
									disabled={captchaClearSecretKey}
								/>
							</div>
							<label class="textarea-label">
								<span class="secret-field__label">{$tr('settings.allowedHostnames')}</span>
								<textarea
									class="integration-textarea"
									rows="3"
									bind:value={captchaHostnamesText}
									placeholder="app.example.com"
								></textarea>
							</label>
							<Input
								label={$tr('settings.siteverifyTimeout')}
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
										{$tr('settings.resetCaptcha')}
									</Button>
								{/if}
								<Button
									variant="primary"
									size="sm"
									onclick={saveCaptchaIntegration}
									loading={savingSection === 'captcha'}
									disabled={savingSection !== null || resettingSection !== null}
								>
									{$tr('settings.saveCaptcha')}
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
				{$tr('settings.adminAccounts')}
				<Button variant="primary" size="sm" onclick={() => (showAddAdmin = true)}>{$tr('settings.addAdminBtn')}</Button>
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
					<div class="settings-empty">{$tr('settings.noAdmins')}</div>
				{:else}
					{#each admins as admin (admin.id)}
						<div class="settings-row">
							<span class="settings-key">{admin.email}</span>
							<span class="settings-value settings-value--actions">
								<span class="settings-date">{new Date(admin.createdAt).toLocaleDateString($localeStore)}</span>
								<Button variant="secondary" size="sm" onclick={() => { passwordTarget = admin; newPassword = ''; }}>
									{$tr('settings.changePassword')}
								</Button>
								<Button
									variant="danger"
									size="sm"
									onclick={() => (deleteTarget = admin)}
									disabled={admins.length <= 1}
								>
									{$tr('common.delete')}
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
	<Modal open={true} title={$tr('settings.addAdminTitle')} onclose={() => (showAddAdmin = false)}>
		<form onsubmit={(e) => { e.preventDefault(); addAdmin(); }}>
			<div class="modal-fields">
				<Input label={$tr('auth.colEmail')} type="email" bind:value={newAdminEmail} />
				<Input label={$tr('auth.passwordLabel')} type="password" bind:value={newAdminPassword} />
			</div>
			<div class="modal-actions">
				<Button variant="secondary" onclick={() => (showAddAdmin = false)}>{$tr('common.cancel')}</Button>
				<Button variant="primary" type="submit" loading={addingAdmin} disabled={!newAdminEmail.trim() || newAdminPassword.length < 8}>
					{$tr('settings.createAdmin')}
				</Button>
			</div>
		</form>
	</Modal>
{/if}

<!-- Change Password Modal -->
{#if passwordTarget}
	<Modal open={true} title={$tr('settings.changePassword')} onclose={() => (passwordTarget = null)}>
		<form onsubmit={(e) => { e.preventDefault(); changePassword(); }}>
			<p class="modal-info">{$tr('settings.changingPasswordForPrefix')}<strong>{passwordTarget.email}</strong></p>
			<div class="modal-fields">
				<Input label={$tr('settings.newPassword')} type="password" bind:value={newPassword} />
			</div>
			<div class="modal-actions">
				<Button variant="secondary" onclick={() => (passwordTarget = null)}>{$tr('common.cancel')}</Button>
				<Button variant="primary" type="submit" loading={changingPassword} disabled={newPassword.length < 8}>
					{$tr('settings.updatePassword')}
				</Button>
			</div>
		</form>
	</Modal>
{/if}

<!-- Delete Admin Confirm -->
{#if deleteTarget}
	<ConfirmDialog
		open={true}
		title={$tr('settings.deleteAdminTitle')}
		message={$tr('settings.deleteAdminMsg', { email: deleteTarget.email })}
		confirmLabel={$tr('common.delete')}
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
