<script lang="ts">
	import { goto } from '$app/navigation';
	import { base } from '$lib/app-base';
	import { onMount } from 'svelte';
	import { api } from '$lib/api';
	import { describeActionError } from '$lib/error-messages';
	import { toastError, toastSuccess } from '$lib/stores/toast.svelte';
	import PageShell from '$lib/components/layout/PageShell.svelte';
	import { authDocs } from '$lib/docs-links';
	import Button from '$lib/components/ui/Button.svelte';
	import Input from '$lib/components/ui/Input.svelte';
	import Badge from '$lib/components/ui/Badge.svelte';
	import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import CreateUserModal from '$lib/components/auth/CreateUserModal.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import Skeleton from '$lib/components/ui/Skeleton.svelte';
	import { localeStore, t, tr } from '$lib/i18n';

	let createUserOpen = $state(false);

	interface User {
		id: string;
		email: string;
		status: string;
		role: string;
		createdAt: string;
		lastSignedInAt: string | null;
	}

	interface UsersResponse {
		users: User[];
		cursor: string | null;
		total?: number;
	}

	const PAGE_SIZE = 20;

	let loading = $state(true);
	let users = $state<User[]>([]);
	let cursor = $state<string | null>(null);
	let totalUsers = $state<number | null>(null);
	let searchEmail = $state('');
	let searchTimer: ReturnType<typeof setTimeout> | null = null;
	let loadingMore = $state(false);
	let latestFetchRequest = 0;

	// Filter state
	let statusFilter = $state('all');
	let roleFilter = $state('all');

	const statusOptions = $derived([
		{ value: 'all', label: $tr('auth.allStatus') },
		{ value: 'active', label: $tr('auth.statusActive') },
		{ value: 'suspended', label: $tr('auth.statusSuspended') },
		{ value: 'banned', label: $tr('auth.statusBanned') },
		{ value: 'disabled', label: $tr('auth.statusDisabled') },
	]);

	const roleOptions = $derived([
		{ value: 'all', label: $tr('auth.allRoles') },
		{ value: 'user', label: $tr('auth.roleUser') },
		{ value: 'admin', label: $tr('auth.roleAdmin') },
	]);

	const filteredUsers = $derived(users.filter((u) => {
		if (statusFilter !== 'all' && u.status !== statusFilter) return false;
		if (roleFilter !== 'all' && u.role !== roleFilter) return false;
		return true;
	}));

	// Status/role filtering happens client-side over the currently loaded page only
	// (the server list endpoint supports email/cursor/limit, not status/role). Make
	// that scope explicit so "select all" is never read as "all matching users".
	const hasClientFilter = $derived(statusFilter !== 'all' || roleFilter !== 'all');

	// Bulk selection state
	let selectedUsers = $state(new Set<string>());
	let bulkAction = $state<'delete' | 'ban' | null>(null);
	let bulkProcessing = $state(false);
	let prevStatusFilter = $state('all');
	let prevRoleFilter = $state('all');

	$effect(() => {
		if (statusFilter !== prevStatusFilter || roleFilter !== prevRoleFilter) {
			selectedUsers = new Set();
			prevStatusFilter = statusFilter;
			prevRoleFilter = roleFilter;
		}
	});

	function toggleUser(userId: string) {
		const next = new Set(selectedUsers);
		if (next.has(userId)) {
			next.delete(userId);
		} else {
			next.add(userId);
		}
		selectedUsers = next;
	}

	function toggleAll() {
		if (selectedUsers.size === filteredUsers.length) {
			selectedUsers = new Set();
		} else {
			selectedUsers = new Set(filteredUsers.map((u) => u.id));
		}
	}

	function clearSelection() {
		selectedUsers = new Set();
	}

	const bulkActionTitle = $derived.by(() => {
		if (!bulkAction) return $tr('auth.confirmTitle');
		return bulkAction === 'delete'
			? $tr(selectedUsers.size === 1 ? 'auth.bulkDeleteTitleOne' : 'auth.bulkDeleteTitle', { count: selectedUsers.size })
			: $tr('auth.bulkBanTitle', { count: selectedUsers.size });
	});

	const bulkActionMessage = $derived.by(() => {
		if (!bulkAction) return $tr('auth.areYouSure');
		if (bulkAction === 'delete') {
			return $tr('auth.bulkDeleteMsg');
		}
		return $tr('auth.bulkBanMsg');
	});

	async function executeBulkAction() {
		const action = bulkAction;
		if (!action || selectedUsers.size === 0) return;
		bulkAction = null;
		bulkProcessing = true;

		const ids = [...selectedUsers];
		const results = await Promise.allSettled(
			ids.map(async (id) => {
				const encodedId = encodeURIComponent(id);
				if (action === 'delete') {
					await api.fetch(`data/users/${encodedId}`, { method: 'DELETE' });
				} else if (action === 'ban') {
					await api.fetch(`data/users/${encodedId}`, {
						method: 'PUT',
						body: { status: 'banned' },
					});
				}
			}),
		);

		const succeeded = results.filter((r) => r.status === 'fulfilled').length;
		const failed = results.filter((r) => r.status === 'rejected').length;

		if (failed === 0) {
			toastSuccess(
				action === 'delete'
					? t('auth.deletedUsers', { count: succeeded })
					: t('auth.bannedUsers', { count: succeeded }),
			);
		} else {
			toastError(t('auth.partialResult', { succeeded, failed }));
		}

		selectedUsers = new Set();
		bulkProcessing = false;
		fetchUsers();
	}

	async function fetchUsers(cursorValue: string | number = 0, append = false) {
		const requestId = ++latestFetchRequest;
		if (append) {
			loadingMore = true;
		} else {
			loading = true;
		}

		try {
			let path = `data/users?limit=${PAGE_SIZE}&cursor=${cursorValue}`;
			if (searchEmail.trim()) {
				path += `&email=${encodeURIComponent(searchEmail.trim())}`;
			}
			const res = await api.fetch<UsersResponse>(path);
			if (requestId !== latestFetchRequest) return;
			users = append ? [...users, ...res.users] : res.users;
			cursor = res.cursor;
			if (res.total != null) totalUsers = res.total;
		} catch (err) {
			if (requestId !== latestFetchRequest) return;
			toastError(describeActionError(err, t('auth.loadUsersFailed')));
		} finally {
			if (requestId === latestFetchRequest) {
				loading = false;
				loadingMore = false;
			}
		}
	}

	onMount(() => {
		fetchUsers();
		return () => {
			latestFetchRequest++;
			if (searchTimer) {
				clearTimeout(searchTimer);
				searchTimer = null;
			}
		};
	});

	function handleSearchInput() {
		selectedUsers = new Set();
		if (searchTimer) clearTimeout(searchTimer);
		searchTimer = setTimeout(() => {
			fetchUsers();
		}, 300);
	}

	function handleLoadMore() {
		if (cursor) {
			fetchUsers(cursor, true);
		}
	}

	function navigateToUser(userId: string) {
		goto(`${base}/auth/${encodeURIComponent(userId)}`);
	}

	function truncateId(id: string): string {
		if (id.length <= 12) return id;
		return id.slice(0, 8) + '...';
	}

	function statusVariant(status: string): 'success' | 'warning' | 'danger' | 'default' {
		switch (status) {
			case 'active': return 'success';
			case 'suspended': return 'warning';
			case 'banned': return 'danger';
			case 'disabled': return 'danger';
			default: return 'default';
		}
	}

	function roleVariant(role: string): 'primary' | 'default' {
		return role === 'admin' ? 'primary' : 'default';
	}

	function formatDate(dateStr: string | null, locale: string): string {
		if (!dateStr) return '-';
		const d = new Date(dateStr);
		return d.toLocaleDateString(locale, {
			year: 'numeric',
			month: 'short',
			day: 'numeric',
			hour: '2-digit',
			minute: '2-digit',
		});
	}
</script>

<PageShell title={$tr('auth.usersTitle')} description={$tr('auth.usersDesc')} docsHref={authDocs}>
	{#snippet actions()}
		<Button variant="primary" size="sm" onclick={() => (createUserOpen = true)}>{$tr('auth.createUserBtn')}</Button>
		<a href="{base}/auth/settings">
			<Button variant="secondary" size="sm">{$tr('auth.authSettings')}</Button>
		</a>
	{/snippet}

	<div class="toolbar">
		<div class="toolbar__search">
			<Input
				placeholder={$tr('auth.searchByEmail')}
				bind:value={searchEmail}
				oninput={handleSearchInput}
			/>
		</div>
		<div class="toolbar__filters">
			<Select bind:value={statusFilter} options={statusOptions} />
			<Select bind:value={roleFilter} options={roleOptions} />
		</div>
	</div>

	{#if hasClientFilter}
		<div class="filter-notice">
			{$tr('auth.filterNotice', { count: users.length })}
			{#if cursor}{$tr('auth.filterLoadMoreHint')}{/if}
			{$tr('auth.filterSelectionHint')}
		</div>
	{/if}

	{#if selectedUsers.size > 0}
		<div class="bulk-bar">
			<span class="bulk-bar__count">{$tr('auth.selectedCount', { count: selectedUsers.size })}</span>
			<div class="bulk-bar__actions">
				<Button variant="secondary" size="sm" onclick={() => (bulkAction = 'ban')} disabled={bulkProcessing}>{$tr('auth.banSelected')}</Button>
				<Button variant="danger" size="sm" onclick={() => (bulkAction = 'delete')} disabled={bulkProcessing}>{$tr('auth.deleteSelected')}</Button>
			</div>
			<button class="bulk-bar__clear" onclick={clearSelection}>{$tr('common.clear')}</button>
		</div>
	{/if}

	{#if loading}
		<div class="table-wrapper">
			<table class="table">
				<thead>
					<tr>
						<th class="table__th table__th--checkbox" style="width:40px"></th>
						<th class="table__th">{$tr('auth.colId')}</th>
						<th class="table__th">{$tr('auth.colEmail')}</th>
						<th class="table__th">{$tr('auth.colStatus')}</th>
						<th class="table__th">{$tr('auth.colRole')}</th>
						<th class="table__th">{$tr('auth.colCreated')}</th>
					</tr>
				</thead>
				<tbody>
					{#each Array(8) as _}
						<tr class="table__row">
							<td class="table__td" style="width:40px"><Skeleton width="16px" height="16px" /></td>
							<td class="table__td"><Skeleton width="70px" height="14px" /></td>
							<td class="table__td"><Skeleton width="160px" height="14px" /></td>
							<td class="table__td"><Skeleton width="60px" height="20px" /></td>
							<td class="table__td"><Skeleton width="50px" height="14px" /></td>
							<td class="table__td"><Skeleton width="80px" height="14px" /></td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{:else if filteredUsers.length === 0}
		<EmptyState
			title={$tr('auth.noUsersFound')}
			description={searchEmail || statusFilter !== 'all' || roleFilter !== 'all' ? $tr('auth.noUsersFilteredDesc') : $tr('auth.noUsersEmptyDesc')}
		/>
	{:else}
		<div class="table-wrapper">
			<table class="table">
				<thead>
					<tr>
						<th class="table__th table__th--checkbox">
							<input
								type="checkbox"
								checked={filteredUsers.length > 0 && selectedUsers.size === filteredUsers.length}
								onchange={toggleAll}
								aria-label={$tr('auth.selectAllUsers')}
							/>
						</th>
						<th class="table__th">{$tr('auth.colId')}</th>
						<th class="table__th">{$tr('auth.colEmail')}</th>
						<th class="table__th">{$tr('auth.colStatus')}</th>
						<th class="table__th">{$tr('auth.colRole')}</th>
						<th class="table__th">{$tr('auth.colCreated')}</th>
						<th class="table__th">{$tr('auth.colLastSignIn')}</th>
					</tr>
				</thead>
				<tbody>
					{#each filteredUsers as user (user.id)}
						<tr
							class="table__row table__row--clickable"
							class:table__row--selected={selectedUsers.has(user.id)}
							onclick={() => navigateToUser(user.id)}
							onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigateToUser(user.id); } }}
							tabindex={0}
							role="button"
						>
								<td class="table__td table__td--checkbox">
									<input
										type="checkbox"
										checked={selectedUsers.has(user.id)}
										onclick={(e) => e.stopPropagation()}
										onkeydown={(e) => e.stopPropagation()}
										onchange={(e) => { e.stopPropagation(); toggleUser(user.id); }}
										aria-label={$tr('auth.selectUser', { email: user.email })}
									/>
								</td>
							<td class="table__td table__td--mono" title={user.id}>{truncateId(user.id)}</td>
							<td class="table__td">{user.email}</td>
							<td class="table__td">
								<Badge variant={statusVariant(user.status || 'active')} text={user.status || 'active'} />
							</td>
							<td class="table__td">
								<Badge variant={roleVariant(user.role)} text={user.role} />
							</td>
							<td class="table__td table__td--secondary">{formatDate(user.createdAt, $localeStore)}</td>
							<td class="table__td table__td--secondary">{formatDate(user.lastSignedInAt, $localeStore)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>

		{#if cursor || totalUsers != null}
			<div class="pagination">
				{#if hasClientFilter}
					<span class="pagination__info">
						{$tr('auth.showingLoaded', { shown: filteredUsers.length, loaded: users.length })}{#if totalUsers != null}{$tr('auth.totalSuffix', { total: totalUsers })}{/if}
					</span>
				{:else if totalUsers != null}
					<span class="pagination__info">{$tr('auth.showingTotal', { shown: filteredUsers.length, total: totalUsers })}</span>
				{/if}
				{#if cursor}
					<Button variant="secondary" onclick={handleLoadMore} loading={loadingMore}>
						{$tr('auth.loadMore')}
					</Button>
				{/if}
			</div>
		{/if}
	{/if}
</PageShell>

<style>
	.toolbar {
		display: flex;
		align-items: flex-end;
		gap: var(--space-3);
		margin-bottom: var(--space-4);
		flex-wrap: wrap;
	}

	.toolbar__search {
		max-width: 320px;
		flex: 1;
		min-width: 200px;
	}

	.toolbar__filters {
		display: flex;
		gap: var(--space-2);
	}

	.table-wrapper {
		overflow-x: auto;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.table {
		width: 100%;
		border-collapse: collapse;
		font-size: 0.8125rem;
	}

	.table__th {
		position: sticky;
		top: 0;
		padding: var(--space-3) var(--space-4);
		text-align: left;
		font-weight: 600;
		font-size: 0.75rem;
		text-transform: uppercase;
		letter-spacing: 0.03em;
		color: var(--color-text-secondary);
		background-color: var(--color-bg-secondary);
		border-bottom: 1px solid var(--color-border);
		white-space: nowrap;
		user-select: none;
	}

	.table__td {
		padding: var(--space-3) var(--space-4);
		color: var(--color-text);
		border-bottom: 1px solid var(--color-border);
		white-space: nowrap;
	}

	.table__td--mono {
		font-family: var(--font-mono);
		font-size: 0.75rem;
	}

	.table__td--secondary {
		color: var(--color-text-secondary);
		font-size: 0.75rem;
	}

	.table__row:last-child .table__td {
		border-bottom: none;
	}

	.table__row--clickable {
		cursor: pointer;
		transition: background-color 0.1s;
	}

	.table__row--clickable:hover {
		background-color: var(--color-bg-secondary);
	}

	.table__row--clickable:focus-visible {
		outline: 2px solid var(--color-primary);
		outline-offset: -2px;
	}

	.pagination {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-3);
		padding: var(--space-4) 0;
	}

	.pagination__info {
		font-size: 12px;
		color: var(--color-text-secondary);
	}

	/* Bulk selection */
	.table__th--checkbox,
	.table__td--checkbox {
		width: 40px;
		text-align: center;
		padding-left: var(--space-3);
		padding-right: 0;
	}

	.table__td--checkbox input,
	.table__th--checkbox input {
		cursor: pointer;
		accent-color: var(--color-primary);
	}

	.table__row--selected {
		background-color: color-mix(in srgb, var(--color-primary) 6%, transparent);
	}

	.table__row--selected:hover {
		background-color: color-mix(in srgb, var(--color-primary) 10%, transparent);
	}

	.filter-notice {
		padding: var(--space-2) var(--space-4);
		margin-bottom: var(--space-3);
		font-size: 12px;
		line-height: 1.5;
		color: var(--color-text-secondary);
		background: color-mix(in srgb, var(--color-warning, #f59e0b) 8%, transparent);
		border: 1px solid color-mix(in srgb, var(--color-warning, #f59e0b) 24%, transparent);
		border-radius: var(--radius-md);
	}

	.bulk-bar {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: var(--space-3) var(--space-4);
		margin-bottom: var(--space-3);
		background: color-mix(in srgb, var(--color-primary) 6%, transparent);
		border: 1px solid color-mix(in srgb, var(--color-primary) 20%, transparent);
		border-radius: var(--radius-md);
	}

	.bulk-bar__count {
		font-size: 13px;
		font-weight: 600;
		color: var(--color-text);
	}

	.bulk-bar__actions {
		display: flex;
		gap: var(--space-2);
	}

	.bulk-bar__clear {
		margin-left: auto;
		padding: 0;
		background: none;
		border: none;
		font-size: 12px;
		color: var(--color-text-secondary);
		cursor: pointer;
		text-decoration: underline;
	}

	.bulk-bar__clear:hover {
		color: var(--color-text);
	}

</style>

<ConfirmDialog
	open={bulkAction !== null}
	title={bulkActionTitle}
	message={bulkActionMessage}
	confirmLabel={bulkAction === 'delete' ? $tr('common.delete') : $tr('auth.ban')}
	confirmVariant={bulkAction === 'delete' ? 'danger' : 'primary'}
	oncancel={() => (bulkAction = null)}
	onconfirm={executeBulkAction}
/>

<CreateUserModal bind:open={createUserOpen} onCreated={() => fetchUsers()} />
