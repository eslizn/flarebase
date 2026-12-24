<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { base } from '$lib/app-base';
	import { authStore } from '$lib/stores/auth';
	import { describeActionError } from '$lib/error-messages';
	import { getPostLoginPath } from '$lib/login-redirect';
	import { fetchSetupStatus } from '$lib/setup-status';
	import Button from '$lib/components/ui/Button.svelte';
	import Input from '$lib/components/ui/Input.svelte';
	import LocaleSwitcher from '$lib/components/ui/LocaleSwitcher.svelte';
	import { tr } from '$lib/i18n';

	let email = $state('');
	let password = $state('');
	let error = $state('');
	let loading = $state(false);
	let needsSetup = $state<boolean | null>(null);
	let setupStatusError = $state('');
	let lastAuthErrorStatus = $state<number | null>(null);

	function isLocalOrigin(url: { hostname: string }): boolean {
		return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
	}

	const postLoginPath = $derived(getPostLoginPath(page.url));
	const isLocalDashboard = $derived(isLocalOrigin(page.url));
	const adminResetCommand = $derived(
		isLocalDashboard ? 'npm run flarebase -- admin reset-password --local' : 'npm run flarebase -- admin reset-password'
	);
	const showInvalidCredentialsHint = $derived(
		needsSetup === false
		&& (
			lastAuthErrorStatus === 401
			|| error.toLowerCase().includes('invalid')
			|| error.toLowerCase().includes('credentials')
			|| error.includes('密码')
			|| error.includes('凭据')
		)
	);

	// Check if already logged in
	$effect(() => {
		if ($authStore.accessToken) {
			goto(postLoginPath, { replaceState: true });
		}
	});

	// Check setup status on mount
	$effect(() => {
		void checkSetupStatus();
	});

	async function checkSetupStatus() {
		setupStatusError = '';
		needsSetup = null;

		try {
			const data = await fetchSetupStatus();
			needsSetup = data.needsSetup;
		} catch (err) {
			setupStatusError = describeActionError(
				err,
				$tr('login.unreachable'),
				{ hint: $tr('login.unreachableHint') },
			);
		}
	}

	async function handleSubmit(e: SubmitEvent) {
		e.preventDefault();
		if (needsSetup === null) {
			error = setupStatusError || $tr('login.setupLoading');
			return;
		}
		if (!email || !password) {
			error = $tr('login.emailPasswordRequired');
			return;
		}
		if (needsSetup && password.length < 8) {
			error = $tr('login.passwordRequiredLength');
			return;
		}

		error = '';
		lastAuthErrorStatus = null;
		loading = true;

		try {
			if (needsSetup) {
				await authStore.setup(email, password);
			} else {
				await authStore.login(email, password);
			}
		} catch (err) {
			const status = err && typeof err === 'object' ? (err as { status?: unknown }).status : undefined;
			lastAuthErrorStatus = typeof status === 'number' ? status : null;
			error = describeActionError(err, needsSetup ? $tr('login.setupFailed') : $tr('login.authFailed'));
		} finally {
			loading = false;
		}
	}
</script>

<div class="login-page">
	<div class="login-card">
		<div class="login-toolbar">
			<LocaleSwitcher />
		</div>
		<div class="login-header">
			<img class="login-logo" src={`${base}/favicon.svg`} alt={$tr('login.logoAlt')} />
			<h1 class="login-title">{$tr('login.brand')}</h1>
			<p class="login-subtitle">
				{#if needsSetup === null}
					{setupStatusError ? $tr('login.serverUnavailable') : $tr('common.loading')}
				{:else if needsSetup}
					{$tr('login.createSubtitle')}
				{:else}
					{$tr('login.signInSubtitle')}
				{/if}
			</p>
		</div>

		{#if setupStatusError}
			<div class="login-error">
				<p class="login-error__msg">{setupStatusError}</p>
				<p class="login-error__hint">{$tr('login.freshSetupHint')}</p>
			</div>
			<Button type="button" variant="secondary" onclick={() => void checkSetupStatus()}>
				{$tr('login.retryConnection')}
			</Button>
			{:else if needsSetup !== null}
					{#if needsSetup}
					<div class="setup-notice">
						<div class="setup-notice__icon">🚀</div>
						<div class="setup-notice__text">
							<strong>{$tr('login.welcomeTitle')}</strong> {$tr('login.welcomeBody')}
						</div>
					</div>
					{/if}

					<form class="login-form" onsubmit={handleSubmit}>
						{#if error}
							<div class="login-error">
								<p class="login-error__msg">{error}</p>
								{#if showInvalidCredentialsHint}
									<p class="login-error__hint">{$tr('login.invalidCredentialsHint')}</p>
								{/if}
							</div>
						{/if}

						<div class="login-field">
							<label class="login-label" for="email">{needsSetup ? $tr('login.adminEmail') : $tr('login.email')}</label>
							<Input
								id="email"
								type="email"
								placeholder={$tr('login.emailPlaceholder')}
								bind:value={email}
								autocomplete="email"
							/>
						</div>

						<div class="login-field">
							<label class="login-label" for="password">{needsSetup ? $tr('login.choosePassword') : $tr('login.password')}</label>
							<Input
								id="password"
								type="password"
								placeholder={needsSetup ? $tr('login.minPassword') : $tr('login.passwordPlaceholder')}
								bind:value={password}
								autocomplete={needsSetup ? 'new-password' : 'current-password'}
							/>
							{#if needsSetup}
								<span class="login-hint">{$tr('login.setupPasswordHint')}</span>
							{/if}
						</div>

						<Button type="submit" variant="primary" {loading}>
							{needsSetup ? $tr('login.createAccount') : $tr('login.signIn')}
						</Button>

						{#if !needsSetup}
							<div class="login-recovery">
								<p class="login-recovery__title">{$tr('login.forgotPassword')}</p>
								<code class="login-recovery__code">{adminResetCommand}</code>
								<p class="login-recovery__hint">
									{#if isLocalDashboard}
										{$tr('login.recoveryLocalHint')}
									{:else}
										{$tr('login.recoveryRemoteHint')}
									{/if}
								</p>
							</div>
						{/if}
					</form>
			{/if}
		</div>
	</div>

<style>
	.login-page {
		display: flex;
		align-items: center;
		justify-content: center;
		min-height: 100vh;
		background: var(--color-bg-secondary);
	}

	.login-card {
		width: 100%;
		max-width: 380px;
		padding: var(--space-7);
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow-md);
	}

	.login-toolbar {
		display: flex;
		justify-content: flex-end;
		margin-bottom: var(--space-2);
	}

	.login-header {
		text-align: center;
		margin-bottom: var(--space-6);
	}

	.login-logo {
		display: block;
		width: 56px;
		height: 56px;
		margin: 0 auto var(--space-3);
		border-radius: 14px;
	}

	.login-title {
		font-size: 24px;
		font-weight: 700;
		color: var(--color-text);
		margin: 0;
	}

	.login-subtitle {
		margin-top: var(--space-1);
		font-size: 14px;
		color: var(--color-text-secondary);
	}

	.login-form {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}

	.login-field {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
	}

	.login-label {
		font-size: 13px;
		font-weight: 500;
		color: var(--color-text);
	}

	.setup-notice {
		display: flex;
		gap: var(--space-3);
		padding: var(--space-4);
		background: color-mix(in srgb, var(--color-primary) 8%, transparent);
		border: 1px solid color-mix(in srgb, var(--color-primary) 25%, transparent);
		border-radius: var(--radius-md);
		margin-bottom: var(--space-4);
	}

	.setup-notice__icon {
		font-size: 20px;
		flex-shrink: 0;
		line-height: 1.4;
	}

	.setup-notice__text {
		font-size: 13px;
		line-height: 1.5;
		color: var(--color-text-secondary);
	}

	.setup-notice__text strong {
		color: var(--color-text);
	}

	.login-hint {
		font-size: 12px;
		color: var(--color-text-tertiary);
	}

	.login-error {
		padding: var(--space-3);
		background: color-mix(in srgb, var(--color-danger) 10%, transparent);
		color: var(--color-danger);
		font-size: 13px;
		border-radius: var(--radius-md);
		margin-bottom: var(--space-4);
	}

	.login-error__msg {
		margin: 0;
		font-weight: 500;
	}

	.login-error__hint {
		margin: var(--space-2) 0 0;
		font-size: 12px;
		color: var(--color-text-secondary);
		line-height: 1.5;
	}

	.login-recovery {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-bg-secondary);
	}

	.login-recovery__title {
		margin: 0;
		font-size: 12px;
		font-weight: 600;
		color: var(--color-text);
	}

	.login-recovery__code {
		display: block;
		padding: var(--space-2) var(--space-3);
		border-radius: var(--radius-sm);
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--color-text);
		white-space: nowrap;
		overflow-x: auto;
		scrollbar-width: none;
	}

	.login-recovery__hint {
		margin: 0;
		font-size: 12px;
		line-height: 1.5;
		color: var(--color-text-secondary);
	}

	.login-form :global(button[type='submit']) {
		width: 100%;
		margin-top: var(--space-2);
	}

	.login-form :global(input) {
		width: 100%;
	}
</style>
