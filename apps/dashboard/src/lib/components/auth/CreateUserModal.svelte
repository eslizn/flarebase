<script lang="ts">
	import { api } from '#lib/api';
	import { describeActionError } from '#lib/error-messages';
	import { toastSuccess, toastError } from '#lib/stores/toast.svelte';
	import Modal from '#lib/components/ui/Modal.svelte';
	import Input from '#lib/components/ui/Input.svelte';
	import Select from '#lib/components/ui/Select.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { t, tr } from '#lib/i18n';

	let { open = $bindable(false), onCreated = () => {} }: { open?: boolean; onCreated?: () => void } = $props();

	let email = $state('');
	let password = $state('');
	let displayName = $state('');
	let role = $state('user');
	let saving = $state(false);
	let error = $state('');

	const roleOptions = $derived([
		{ value: 'user', label: $tr('auth.roleUser') },
		{ value: 'admin', label: $tr('auth.roleAdmin') },
	]);

	function reset() {
		email = '';
		password = '';
		displayName = '';
		role = 'user';
		error = '';
	}

	async function handleCreate() {
		error = '';
		if (!email.trim()) { error = t('auth.emailRequired'); return; }
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { error = t('auth.invalidEmail'); return; }
		if (!password) { error = t('auth.passwordRequired'); return; }
		if (password.length < 8) { error = t('auth.passwordMinLengthError'); return; }

		saving = true;
		try {
			await api.fetch('data/users', {
				method: 'POST',
				body: {
					email: email.trim(),
					password,
					displayName: displayName.trim() || undefined,
					role,
				},
			});
			toastSuccess(t('auth.userCreated'));
			open = false;
			reset();
			onCreated();
		} catch (err) {
			error = describeActionError(err, t('auth.createUserFailed'));
			toastError(error);
		} finally {
			saving = false;
		}
	}
</script>

<Modal bind:open title={$tr('auth.createUser')} onclose={reset}>
	<form class="form" onsubmit={(e) => { e.preventDefault(); handleCreate(); }}>
		<Input label={$tr('auth.colEmail')} type="email" bind:value={email} placeholder="user@example.com" required />
		<Input label={$tr('auth.passwordLabel')} type="password" bind:value={password} placeholder={$tr('auth.passwordPlaceholder')} required />
		<Input label={$tr('auth.displayName')} bind:value={displayName} placeholder={$tr('auth.optionalPlaceholder')} />
		<Select label={$tr('auth.colRole')} options={roleOptions} bind:value={role} />

		{#if error}
			<p class="form__error">{error}</p>
		{/if}

		<button class="form__submit" type="submit" aria-hidden="true" tabindex="-1">{$tr('auth.createUser')}</button>
	</form>

	{#snippet footer()}
		<Button variant="secondary" onclick={() => { open = false; reset(); }}>{$tr('common.cancel')}</Button>
		<Button variant="primary" onclick={handleCreate} loading={saving}>
			{$tr('auth.createUser')}
		</Button>
	{/snippet}
</Modal>

<style>
	.form {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}

	.form__error {
		margin: 0;
		font-size: 0.8125rem;
		color: var(--color-danger);
	}

	.form__submit {
		display: none;
	}
</style>
