<script lang="ts">
	import { page } from '$app/state';
	import { base } from '$lib/app-base';
	import { describeActionError } from '$lib/error-messages';
	import { tr } from '$lib/i18n';

	const statusMessages = $derived<Record<number, string>>({
		400: $tr('error.400'),
		401: $tr('error.401'),
		403: $tr('error.403'),
		404: $tr('error.404'),
		408: $tr('error.408'),
		429: $tr('error.429'),
		500: $tr('error.500'),
		502: $tr('error.502'),
		503: $tr('error.503'),
	});

	const friendlyMessage = $derived(
		describeActionError(
			page.error,
			statusMessages[page.status] || $tr('error.loadFailed'),
			{ hint: $tr('error.hint') },
		)
	);
</script>

<div class="error-page">
	<div class="error-card">
		<h1 class="error-code">{page.status}</h1>
		<p class="error-status">{statusMessages[page.status] ?? $tr('common.error')}</p>
		<p class="error-message">{friendlyMessage}</p>
		<a href="{base}/" class="error-link">{$tr('error.backToDashboard')}</a>
	</div>
</div>

<style>
	.error-page {
		display: flex;
		align-items: center;
		justify-content: center;
		min-height: 100vh;
		background: var(--color-bg-secondary);
	}

	.error-card {
		text-align: center;
		padding: var(--space-7);
	}

	.error-code {
		font-size: 64px;
		font-weight: 700;
		color: var(--color-text-tertiary);
		margin: 0;
	}

	.error-status {
		margin-top: var(--space-1);
		font-size: 18px;
		font-weight: 600;
		color: var(--color-text);
	}

	.error-message {
		margin-top: var(--space-2);
		font-size: 14px;
		color: var(--color-text-secondary);
		max-width: 400px;
	}

	.error-link {
		display: inline-block;
		margin-top: var(--space-5);
		padding: var(--space-2) var(--space-4);
		background: var(--color-primary);
		color: #fff;
		border-radius: var(--radius-md);
		font-size: 13px;
		font-weight: 500;
		text-decoration: none;
	}

	.error-link:hover {
		filter: brightness(1.1);
		text-decoration: none;
	}
</style>
