function normalizeOrigin(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  return trimmed;
}

export function resolveAdminRedirectTarget(
  requestUrl: string,
  adminOrigin: string | undefined,
): string | null {
  const origin = normalizeOrigin(adminOrigin);
  if (!origin) return null;

  const rawPath = requestUrl.replace(/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\/[^/?#]*/, '').split(/[?#]/)[0] ?? '';
  if (rawPath.includes('\\')) return null;

  const request = new URL(requestUrl);
  if (request.pathname.includes('\\')) return null;

  let pathname = request.pathname;
  if (pathname === '/' || pathname === '') {
    pathname = '/';
  } else if (pathname === '/admin' || pathname === '/admin/') {
    pathname = '/';
  } else if (pathname.startsWith('/admin/')) {
    pathname = pathname.slice('/admin'.length) || '/';
  }
  if (pathname.includes('\\')) return null;
  pathname = `/${pathname.replace(/^\/+/, '')}`;

  const expected = new URL(origin);
  const target = new URL(pathname, `${origin}/`);
  if (target.origin !== expected.origin) return null;

  target.search = request.search;
  target.hash = request.hash;
  return target.toString();
}

export function resolveAdminFaviconTarget(adminOrigin: string | undefined): string | null {
  const origin = normalizeOrigin(adminOrigin);
  if (!origin) return null;
  return `${origin}/favicon.svg`;
}

export function isAdminEnabled(
  env?: { FLAREBASE_ADMIN_ENABLED?: string },
  config?: { admin?: { enabled?: boolean } },
): boolean {
  const raw = env?.FLAREBASE_ADMIN_ENABLED?.trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'off' || raw === 'no') return false;
  if (raw === 'true' || raw === '1' || raw === 'on' || raw === 'yes') return true;
  return config?.admin?.enabled !== false;
}
