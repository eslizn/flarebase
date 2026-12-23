<script lang="ts">
	import {
		availableLocales,
		formatLocaleLabel,
		localeStore,
		setLocale,
		tr,
	} from '$lib/i18n';

	function handleChange(event: Event) {
		const target = event.currentTarget as HTMLSelectElement;
		setLocale(target.value);
	}
</script>

{#if $availableLocales.length > 1}
	<div class="locale-switcher" title={$tr('common.selectLanguage')}>
		<svg
			class="locale-icon"
			width="14"
			height="14"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="2"
			stroke-linecap="round"
			stroke-linejoin="round"
			aria-hidden="true"
		>
			<circle cx="12" cy="12" r="10" />
			<path d="M2 12h20" />
			<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
		</svg>
		<select
			class="locale-select"
			data-testid="locale-switcher"
			aria-label={$tr('common.language')}
			value={$localeStore}
			onchange={handleChange}
		>
			{#each $availableLocales as code (code)}
				<option value={code}>{formatLocaleLabel(code)}</option>
			{/each}
		</select>
	</div>
{/if}

<style>
	.locale-switcher {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		height: 32px;
		padding: 0 8px;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--color-text-secondary);
		transition: background 0.1s, color 0.1s, border-color 0.1s;
	}

	.locale-switcher:hover {
		background: var(--color-bg-secondary);
		color: var(--color-text);
	}

	.locale-switcher:focus-within {
		border-color: var(--color-primary);
		color: var(--color-text);
	}

	.locale-icon {
		flex-shrink: 0;
		opacity: 0.85;
	}

	.locale-select {
		height: 100%;
		border: none;
		outline: none;
		background: transparent;
		color: inherit;
		font: inherit;
		font-size: 12px;
		font-weight: 500;
		cursor: pointer;
		padding-right: 2px;
	}

	.locale-select option {
		background: var(--color-bg);
		color: var(--color-text);
	}
</style>
