import type { AdminFilterTuple } from '#lib/stores/schema';

interface BuildRecordsQueryOptions {
	limit: number;
	offset: number;
	search?: string;
	sortKey?: string;
	sortDir?: 'asc' | 'desc';
	includeTotal?: boolean;
	filters?: AdminFilterTuple[];
	menuId?: string;
}

export function buildRecordsQuery({
	limit,
	offset,
	search,
	sortKey,
	sortDir = 'asc',
	includeTotal,
	filters,
	menuId,
}: BuildRecordsQueryOptions): string {
	const params = new URLSearchParams({
		limit: String(limit),
		offset: String(offset),
	});

	if (search) params.set('search', search);
	if (sortKey) params.set('sort', `${sortKey}:${sortDir}`);
	if (includeTotal === true) params.set('includeTotal', 'true');
	if (includeTotal === false) params.set('includeTotal', '0');
	if (filters && filters.length > 0) params.set('filter', JSON.stringify(filters));
	if (menuId) params.set('menu', menuId);

	return params.toString();
}
