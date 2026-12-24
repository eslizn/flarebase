<script lang="ts">
	import { base } from '#lib/app-base';
	import { onMount, type Component } from 'svelte';
	import { api } from '#lib/api';
	import { describeActionError } from '#lib/error-messages';
	import { toastError, addToast } from '#lib/stores/toast.svelte';
	import PageShell from '#lib/components/layout/PageShell.svelte';
	import { emailDocs } from '#lib/docs-links';
	import Badge from '#lib/components/ui/Badge.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Tabs from '#lib/components/ui/Tabs.svelte';
	import Input from '#lib/components/ui/Input.svelte';
	import { t, tr } from '#lib/i18n';
	import {
		EMAIL_TYPES,
		SUPPORTED_LOCALES,
		VARIABLE_REFERENCE,
		renderPreview,
		getDefaultSubjectForLocale,
		getDefaultTemplateForLocale,
		resolveLocalizedValue,
		type EmailType,
		type LocalizedString,
	} from '#lib/email-defaults';

	interface HtmlEditorProps {
		value: string;
		onchange: (value: string) => void;
		placeholder?: string;
		readonly?: boolean;
	}

	interface EmailTemplateConfig {
		source?: 'runtime' | 'config';
		appName: string;
		defaultLocale?: string;
		configured: boolean;
		subjects: Record<string, LocalizedString | null>;
		templates: Record<string, LocalizedString | null>;
	}

	let loading = $state(true);
	let saving = $state(false);
	let resettingAll = $state(false);
	let config = $state<EmailTemplateConfig | null>(null);
	let loadError = $state('');
	let HtmlEditorComponent = $state<Component<HtmlEditorProps> | null>(null);

	// Language selector
	let selectedLocale = $state('en');

	// Per-tab, per-locale editing state
	// Key: `${type}:${locale}` → edited value
	let editSubjects = $state<Record<string, string>>({});
	let editTemplates = $state<Record<string, string>>({});

	let activeTab = $state('verification');
	let showPreview = $state(false);

	const tabs = $derived(EMAIL_TYPES.map((item) => ({ id: item.id, label: $tr(`auth.emailType.${item.id}`) })));

	function editKey(type: EmailType, locale: string): string {
		return `${type}:${locale}`;
	}

	function defaultSubject(type: EmailType, locale: string): string {
		return getDefaultSubjectForLocale(type, locale);
	}

	function defaultTemplate(type: EmailType, locale: string): string {
		return getDefaultTemplateForLocale(type, locale);
	}

	function resolveConfigSubject(type: EmailType, locale: string): string | undefined {
		if (!config) return undefined;
		return resolveLocalizedValue(config.subjects[type], locale);
	}

	function resolveConfigTemplate(type: EmailType, locale: string): string | undefined {
		if (!config) return undefined;
		return resolveLocalizedValue(config.templates[type], locale);
	}

	function initEditState(type: EmailType, locale: string) {
		const key = editKey(type, locale);
		if (editSubjects[key] === undefined) {
			editSubjects[key] = resolveConfigSubject(type, locale) ?? defaultSubject(type, locale);
		}
		if (editTemplates[key] === undefined) {
			editTemplates[key] = resolveConfigTemplate(type, locale) ?? defaultTemplate(type, locale);
		}
	}

	function resetAllEditBuffers(nextConfig: EmailTemplateConfig) {
		config = nextConfig;
		editSubjects = {};
		editTemplates = {};
		for (const type of EMAIL_TYPES) {
			initEditState(type.id, selectedLocale);
		}
	}

	onMount(() => {
		let active = true;
		void import('#lib/components/ui/HtmlEditor.svelte')
			.then((mod) => {
				if (active) {
					HtmlEditorComponent = mod.default as Component<HtmlEditorProps>;
				}
			})
			.catch(() => {
				// Keep textarea fallback if dynamic chunk fails to load.
			});

		void (async () => {
			try {
				config = await api.fetch<EmailTemplateConfig>('data/email/templates');
				for (const type of EMAIL_TYPES) {
					initEditState(type.id, 'en');
				}
			} catch (err) {
				loadError = describeActionError(err, t('auth.loadEmailTemplatesFailed'));
				toastError(loadError);
			} finally {
				loading = false;
			}
		})();

		return () => {
			active = false;
		};
	});

	$effect(() => {
		if (config) {
			for (const type of EMAIL_TYPES) {
				initEditState(type.id, selectedLocale);
			}
		}
	});

	const currentType = $derived(activeTab as EmailType);
	const currentKey = $derived(editKey(currentType, selectedLocale));
	const currentSubject = $derived(editSubjects[currentKey] ?? defaultSubject(currentType, selectedLocale));
	const currentTemplate = $derived(editTemplates[currentKey] ?? defaultTemplate(currentType, selectedLocale));
	const previewHtml = $derived(renderPreview(currentTemplate, currentType));

	const currentDefaultSubject = $derived(defaultSubject(currentType, selectedLocale));
	const currentDefaultTemplate = $derived(defaultTemplate(currentType, selectedLocale));

	const isCustomSubject = $derived(currentSubject !== currentDefaultSubject);
	const isCustomTemplate = $derived(currentTemplate !== currentDefaultTemplate);

	const hasChanges = $derived(() => {
		if (!config) return false;
		const origSubject = resolveConfigSubject(currentType, selectedLocale) ?? currentDefaultSubject;
		const origTemplate = resolveConfigTemplate(currentType, selectedLocale) ?? currentDefaultTemplate;
		return currentSubject !== origSubject || currentTemplate !== origTemplate;
	});

	async function handleSave() {
		saving = true;
		try {
			const body: {
				type: EmailType;
				locale: string;
				subject?: string | null;
				template?: string | null;
			} = { type: currentType, locale: selectedLocale };

			if (currentSubject === currentDefaultSubject) {
				const existingOverride = resolveConfigSubject(currentType, selectedLocale);
				if (existingOverride) {
					body.subject = null;
				}
			} else {
				body.subject = currentSubject;
			}

			if (currentTemplate === currentDefaultTemplate) {
				const existingOverride = resolveConfigTemplate(currentType, selectedLocale);
				if (existingOverride) {
					body.template = null;
				}
			} else {
				body.template = currentTemplate;
			}

			const updated = await api.fetch<EmailTemplateConfig>('data/email/templates', {
				method: 'PUT',
				body,
			});
			resetAllEditBuffers(updated);

			const localeName = SUPPORTED_LOCALES.find((l) => l.code === selectedLocale)?.label ?? selectedLocale;
			addToast({
				type: 'success',
				message: t('auth.emailTemplateSaved', {
					type: EMAIL_TYPES.find((item) => item.id === currentType)?.label ?? currentType,
					locale: localeName,
				}),
			});
		} catch (err) {
			toastError(describeActionError(err, t('auth.saveEmailTemplateFailed')));
		} finally {
			saving = false;
		}
	}

	function handleReset() {
		const key = currentKey;
		editSubjects[key] = currentDefaultSubject;
		editTemplates[key] = currentDefaultTemplate;
	}

	async function handleResetAllToConfigDefaults() {
		if (saving || resettingAll) return;
		resettingAll = true;
		try {
			const res = await api.fetch<{ ok?: boolean } & EmailTemplateConfig>('data/email/templates', {
				method: 'DELETE',
			});
			resetAllEditBuffers({
				source: res.source ?? 'config',
				appName: res.appName,
				defaultLocale: res.defaultLocale,
				configured: res.configured,
				subjects: res.subjects,
				templates: res.templates,
			});
			addToast({
				type: 'success',
				message: t('auth.emailTemplatesReset'),
			});
		} catch (err) {
			toastError(describeActionError(err, t('auth.resetEmailTemplatesFailed')));
		} finally {
			resettingAll = false;
		}
	}
</script>

<PageShell title={$tr('auth.emailTemplatesTitle')} description={$tr('auth.emailTemplatesDesc')} docsHref={emailDocs}>
	{#snippet actions()}
		<a href="{base}/auth/settings">
			<Button variant="ghost" size="sm">{$tr('auth.authSettings')}</Button>
		</a>
		{#if config}
			<Badge
				variant={config.source === 'runtime' ? 'primary' : 'default'}
				text={config.source === 'runtime' ? $tr('auth.runtimeOverride') : $tr('auth.configDefault')}
			/>
			{#if config.source === 'runtime'}
				<Button
					variant="secondary"
					size="sm"
					onclick={handleResetAllToConfigDefaults}
					disabled={saving || resettingAll}
					loading={resettingAll}
				>
					{$tr('auth.resetAllToConfigDefaults')}
				</Button>
			{/if}
		{/if}
	{/snippet}

	{#if loading}
		<div class="loading-state">
			<span class="spinner"></span>
			{$tr('auth.loadingEmailTemplates')}
		</div>
	{:else if !config}
		<div class="error-state">{loadError || $tr('auth.loadEmailTemplatesFallback')}</div>
	{:else}
		<!-- Language Selector -->
		<div class="locale-selector">
			<label class="locale-label" for="locale-select">{$tr('auth.language')}</label>
			<select id="locale-select" class="locale-select" bind:value={selectedLocale}>
				{#each SUPPORTED_LOCALES as locale (locale.code)}
					<option value={locale.code}>{locale.label}</option>
				{/each}
			</select>
			{#if selectedLocale !== 'en'}
				<span class="locale-hint">
					{$tr('auth.editingLocaleHint', { locale: SUPPORTED_LOCALES.find((l) => l.code === selectedLocale)?.label ?? selectedLocale })}
				</span>
			{/if}
		</div>

		<Tabs {tabs} bind:activeTab>
			<div class="template-editor">
				<!-- Subject -->
				<div class="editor-section">
					<div class="section-header">
						<h3 class="section-title">{$tr('auth.subjectLine')}</h3>
						{#if isCustomSubject}
							<span class="custom-badge">{$tr('auth.customBadge')}</span>
						{/if}
					</div>
					<Input
						label=""
						value={currentSubject}
						oninput={(e) => { editSubjects[currentKey] = e.currentTarget.value; }}
						placeholder={currentDefaultSubject}
					/>
					<p class="hint">{$tr('auth.subjectHintPrefix')}<code>{'{{appName}}'}</code>{$tr('auth.subjectHintSuffix')}</p>
				</div>

				<!-- HTML Template -->
				<div class="editor-section">
					<div class="section-header">
						<h3 class="section-title">{$tr('auth.htmlTemplate')}</h3>
						<div class="section-actions">
							{#if isCustomTemplate}
								<span class="custom-badge">{$tr('auth.customBadge')}</span>
							{/if}
							<button
								class="preview-toggle"
								class:preview-toggle--active={showPreview}
								onclick={() => (showPreview = !showPreview)}
							>
								{showPreview ? $tr('auth.hidePreview') : $tr('auth.showPreview')}
							</button>
						</div>
					</div>
					{#if HtmlEditorComponent}
						<HtmlEditorComponent
							value={currentTemplate}
							onchange={(v) => (editTemplates[currentKey] = v)}
						/>
					{:else}
						<textarea
							class="html-editor-fallback"
							value={currentTemplate}
							oninput={(e) => (editTemplates[currentKey] = e.currentTarget.value)}
							rows="10"
						></textarea>
					{/if}
				</div>

				<!-- Live Preview -->
				{#if showPreview}
					<div class="editor-section">
						<h3 class="section-title">{$tr('auth.preview')}</h3>
						<div class="preview-frame">
							<iframe
								title={$tr('auth.emailPreviewTitle')}
								srcdoc={previewHtml}
								sandbox=""
								class="preview-iframe"
							></iframe>
						</div>
					</div>
				{/if}

				<!-- Variable Reference -->
				<div class="editor-section">
					<h3 class="section-title">{$tr('auth.availableVariables')}</h3>
					<div class="var-table">
						<div class="var-row var-row--header">
							<span class="var-name">{$tr('auth.variable')}</span>
							<span class="var-desc">{$tr('auth.description')}</span>
						</div>
						{#each VARIABLE_REFERENCE[currentType] as v (v.name)}
							<div class="var-row">
								<code class="var-name">{v.name}</code>
								<span class="var-desc">{$tr(v.descriptionKey)}</span>
							</div>
						{/each}
					</div>
				</div>

				<!-- Actions -->
				<div class="editor-actions">
					<Button variant="primary" size="sm" onclick={handleSave} disabled={saving || !hasChanges()} loading={saving}>
						{$tr('auth.saveChanges')}
					</Button>
					<Button variant="ghost" size="sm" onclick={handleReset} disabled={saving}>
						{$tr('auth.resetCurrentDefault')}
					</Button>
				</div>
			</div>
		</Tabs>

		<div class="runtime-notice">
			{$tr('auth.emailRuntimeNoticePrefix')}<code>_runtime_settings</code>{$tr('auth.emailRuntimeNoticeMid')}<code>flarebase.config.ts</code>{$tr('auth.emailRuntimeNoticeSuffix')}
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

	.html-editor-fallback {
		width: 100%;
		min-height: 200px;
		padding: var(--space-3);
		font-family: var(--font-mono);
		font-size: 13px;
		line-height: 1.5;
		color: var(--color-text);
		background: var(--color-bg);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		resize: vertical;
	}

	/* ─── Language Selector ─── */

	.locale-selector {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin-bottom: var(--space-4);
		padding: var(--space-3) var(--space-4);
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.locale-label {
		font-size: 0.8125rem;
		font-weight: 600;
		color: var(--color-text);
		white-space: nowrap;
	}

	.locale-select {
		font-family: inherit;
		font-size: 0.8125rem;
		padding: 4px 8px;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		background: var(--color-bg);
		color: var(--color-text);
		cursor: pointer;
	}

	.locale-select:focus {
		outline: none;
		border-color: var(--color-primary);
		box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-primary) 20%, transparent);
	}

	.locale-hint {
		font-size: 0.75rem;
		color: var(--color-text-secondary);
		margin-left: var(--space-2);
	}

	/* ─── Template Editor ─── */

	.template-editor {
		display: flex;
		flex-direction: column;
		gap: var(--space-5);
	}

	.editor-section {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.section-header {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}

	.section-title {
		margin: 0;
		font-size: 0.8125rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.section-actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin-left: auto;
	}

	.custom-badge {
		display: inline-block;
		padding: 1px 6px;
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-primary);
		background: color-mix(in srgb, var(--color-primary) 10%, transparent);
		border-radius: 9999px;
	}

	.preview-toggle {
		font-size: 0.75rem;
		font-family: inherit;
		font-weight: 500;
		color: var(--color-text-secondary);
		background: none;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 2px 8px;
		cursor: pointer;
		transition: color 0.15s, border-color 0.15s;
	}

	.preview-toggle:hover {
		color: var(--color-text);
		border-color: var(--color-text-secondary);
	}

	.preview-toggle--active {
		color: var(--color-primary);
		border-color: var(--color-primary);
	}

	.hint {
		margin: 0;
		font-size: 0.75rem;
		color: var(--color-text-secondary);
	}

	.hint code {
		font-size: 0.75rem;
		padding: 1px 4px;
		background: var(--color-bg-secondary);
		border-radius: var(--radius-sm);
	}

	.preview-frame {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow: hidden;
		background: #fff;
	}

	.preview-iframe {
		width: 100%;
		height: 500px;
		border: none;
	}

	.var-table {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow: hidden;
	}

	.var-row {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: var(--space-2) var(--space-3);
		font-size: 0.8125rem;
		border-bottom: 1px solid var(--color-border);
	}

	.var-row:last-child {
		border-bottom: none;
	}

	.var-row--header {
		background: var(--color-bg-secondary);
		font-weight: 600;
		color: var(--color-text);
	}

	.var-name {
		min-width: 180px;
		font-family: var(--font-mono);
		font-size: 0.75rem;
		color: var(--color-primary);
	}

	.var-row--header .var-name {
		font-family: inherit;
		font-size: 0.8125rem;
		color: inherit;
	}

	.var-desc {
		color: var(--color-text-secondary);
	}

	.var-row--header .var-desc {
		color: inherit;
	}

	.editor-actions {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding-top: var(--space-2);
	}

	.runtime-notice {
		margin-top: var(--space-5);
		padding: var(--space-3) var(--space-4);
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		font-size: 0.8125rem;
		color: var(--color-text-secondary);
	}

	.runtime-notice code {
		font-size: 0.8125rem;
		padding: 1px 4px;
		background: var(--color-bg);
		border-radius: var(--radius-sm);
	}
</style>
