export interface TableTargetOptions {
  search?: string | null;
  tab?: string | null;
  preferMenu?: ReadonlyArray<{ table: string }>;
}

export function buildAdminRecordsPath(
  tableName: string,
  options: {
    params?: URLSearchParams | Record<string, string | number | undefined | null>;
  } = {},
): string {
  const path = `data/tables/${encodeURIComponent(tableName)}/records`;
  const searchParams = new URLSearchParams();
  if (options.params instanceof URLSearchParams) {
    for (const [key, value] of options.params.entries()) {
      searchParams.set(key, value);
    }
  } else if (options.params) {
    for (const [key, value] of Object.entries(options.params)) {
      if (value !== undefined && value !== null && `${value}`.length > 0) {
        searchParams.set(key, `${value}`);
      }
    }
  }

  const query = searchParams.toString();
  return query ? `${path}?${query}` : path;
}

export function buildTableHref(
  basePath: string,
  tableName: string,
  options: TableTargetOptions = {},
): string {
  const isMenuTable = options.preferMenu?.some((item) => item.table === tableName) ?? false;
  const routePrefix = isMenuTable ? 'collections' : 'database/tables';
  const url = new URL(
    `${basePath}/${routePrefix}/${encodeURIComponent(tableName)}`,
    'http://flarebase.local',
  );
  const search = options.search?.trim();
  const tab = options.tab?.trim();

  if (search) {
    url.searchParams.set('search', search);
  }
  if (tab && tab !== 'records') {
    url.searchParams.set('tab', tab);
  }

  return `${url.pathname}${url.search}`;
}
