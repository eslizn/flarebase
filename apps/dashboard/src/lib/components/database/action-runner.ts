import { goto } from '$app/navigation';
import { api } from '#lib/api';
import { interpolateHrefTemplate, isSafeNavigationUrl } from '#lib/admin-extensions';
import { describeActionError } from '#lib/error-messages';
import { t, tText } from '#lib/i18n';
import { toastError, toastSuccess } from '#lib/stores/toast.svelte';
import type { AdminActionConfig, AdminActionResult } from '#lib/stores/schema';

export function navigateSafeActionUrl(url: string, openInNewTab = false): void {
	if (!isSafeNavigationUrl(url)) return;
	if (openInNewTab || url.startsWith('http://') || url.startsWith('https://')) {
		if (typeof window !== 'undefined') {
			window.open(url, '_blank', 'noopener,noreferrer');
		}
		return;
	}
	void goto(url);
}

export async function runAdminActionRequest(
	menuId: string,
	action: AdminActionConfig,
	targetRows: Record<string, unknown>[],
	input: Record<string, unknown> = {},
): Promise<AdminActionResult> {
	const ids = targetRows
		.map((row) => row.id)
		.filter((id): id is string | number => id !== undefined && id !== null)
		.map(String);

	return api.fetch<AdminActionResult>(
		`data/menu/${encodeURIComponent(menuId)}/actions/${encodeURIComponent(action.id)}`,
		{
			method: 'POST',
			body: {
				...(action.scope === 'page' ? {} : { ids }),
				input,
			},
		},
	);
}

export async function executeOrOpenAdminAction(options: {
	menuId: string;
	action: AdminActionConfig;
	rows: Record<string, unknown>[];
	openModal: (action: AdminActionConfig, rows: Record<string, unknown>[]) => void;
	onComplete?: (result: AdminActionResult) => Promise<void> | void;
}): Promise<void> {
	const { menuId, action, rows, openModal, onComplete } = options;
	if (action.href) {
		const resolvedHref = interpolateHrefTemplate(action.href, rows[0]);
		navigateSafeActionUrl(resolvedHref, action.openInNewTab);
		return;
	}
	if (action.confirm || (action.fields && action.fields.length > 0)) {
		openModal(action, rows);
		return;
	}
	const actionLabel = tText(action.label);
	try {
		const result = await runAdminActionRequest(menuId, action, rows, {});
		const message = result.message ? tText(result.message) : t('action.completedLabel', { label: actionLabel });
		toastSuccess(message);
		if (result.redirectUrl) {
			navigateSafeActionUrl(result.redirectUrl, false);
		}
		if (result.refresh !== false) {
			await onComplete?.(result);
		}
	} catch (err) {
		toastError(describeActionError(err, t('action.failedLabel', { label: actionLabel })));
	}
}
