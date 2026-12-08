<script lang="ts">
	import { onMount } from 'svelte';
	import { api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { toastSuccess, toastError } from '$lib/stores/toast.svelte';
	import { devInfoStore } from '$lib/stores/devInfo';
	import PageShell from '$lib/components/layout/PageShell.svelte';
	import { adminDashboardDocs } from '$lib/docs-links';
	import Badge from '$lib/components/ui/Badge.svelte';
	import Button from '$lib/components/ui/Button.svelte';
	import Modal from '$lib/components/ui/Modal.svelte';
	import Input from '$lib/components/ui/Input.svelte';
	import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
	import Skeleton from '$lib/components/ui/Skeleton.svelte';

	// ── State ────────────────────────────────────────
	let loading = $state(true);
	let loadError = $state('');
	let config = $state<{
		devMode: boolean;
		release: boolean;
		database: { tableCount: number };
		storageBuckets: string[];
		serviceKeyCount: number;
		serviceKeys?: string[];
		bindings: { kv: string[]; vectorize: string[] };
		auth: { providers: string[]; anonymousAuth: boolean };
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
		try {
			config = await api.fetch('data/config-info');
		} catch (err) {
			loadError = describeActionError(err, 'Failed to load configuration.');
			config = null;
		} finally {
			loading = false;
		}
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
		} catch {
			admins = [];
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
			await api.fetch(`data/admins/${target.id}`, { method: 'DELETE' });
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
			await api.fetch(`data/admins/${passwordTarget.id}/password`, {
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

<PageShell title="Project Info" description="Instance settings and resource overview with admin account controls" docsHref={adminDashboardDocs}>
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
						<span class="settings-key">Local configuration editing</span>
						<Badge variant={config.devMode ? 'success' : 'default'}>
							{config.devMode ? 'Available' : 'Unavailable'}
						</Badge>
					</div>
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

			<!-- Native Resources -->
			<div class="settings-card">
				<h3 class="settings-card__title">Native Resources</h3>
				<div class="settings-rows">
					<div class="settings-row">
						<span class="settings-key">KV Namespaces</span>
						<span class="settings-value">
							{config.bindings.kv.length > 0 ? config.bindings.kv.join(', ') : 'None'}
						</span>
					</div>
					<div class="settings-row">
						<span class="settings-key">Vectorize Indexes</span>
						<span class="settings-value">
							{config.bindings.vectorize.length > 0 ? config.bindings.vectorize.join(', ') : 'None'}
						</span>
					</div>
				</div>
			</div>
		</div>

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
	}

	.settings-card__title {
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

	.settings-card__title {
		display: flex;
		align-items: center;
		justify-content: space-between;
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
