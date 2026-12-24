import { t } from '#lib/i18n';

type ErrorLike = {
	message?: unknown;
	status?: unknown;
	code?: unknown;
};

const NETWORK_ERROR_PATTERNS = [
	/failed to fetch/i,
	/networkerror/i,
	/load failed/i,
	/network request failed/i,
	/fetch failed/i,
];

const GENERIC_MESSAGES = new Set([
	'unknown error',
	'internal server error',
	'internal server error.',
	'request failed',
	'request failed.',
	'operation failed',
	'operation failed.',
]);

function normalizeSentence(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return t('errors.requestFailed');
	return trimmed.replace(/\s+$/, '').replace(/[.。]+$/, '');
}

function extractMessage(error: unknown): string | null {
	if (error instanceof Error && typeof error.message === 'string' && error.message.trim()) {
		return error.message.trim();
	}
	if (error && typeof error === 'object') {
		const rawMessage = (error as ErrorLike).message;
		if (typeof rawMessage === 'string' && rawMessage.trim()) {
			return rawMessage.trim();
		}
	}
	return null;
}

function extractStatus(error: unknown): number | null {
	if (error && typeof error === 'object') {
		const status = (error as ErrorLike).status;
		if (typeof status === 'number' && Number.isFinite(status)) {
			return status;
		}
	}
	return null;
}

function isGenericMessage(message: string): boolean {
	return GENERIC_MESSAGES.has(message.trim().toLowerCase());
}

export function describeActionError(
	error: unknown,
	fallback: string,
	options: {
		hint?: string;
		prefixKnownMessage?: string;
	} = {},
): string {
	const base = normalizeSentence(fallback);
	const message = extractMessage(error);
	const status = extractStatus(error);

	if (message && NETWORK_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
		return t('errors.network', { base });
	}

	if (message && !isGenericMessage(message)) {
		if (options.prefixKnownMessage) {
			return `${normalizeSentence(options.prefixKnownMessage)}: ${message}`;
		}
		return message;
	}

	if (status === 0) {
		return t('errors.status0', { base });
	}
	if (status === 401) {
		return t('errors.status401', { base });
	}
	if (status === 403) {
		return t('errors.status403', { base });
	}
	if (status === 404) {
		return t('errors.status404', { base });
	}
	if (status === 409) {
		return t('errors.status409', { base });
	}
	if (status === 422) {
		return t('errors.status422', { base });
	}

	if (options.hint) {
		return t('errors.withHint', { base, hint: options.hint });
	}

	return t('errors.defaultHint', { base });
}
