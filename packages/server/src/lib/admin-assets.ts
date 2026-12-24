function normalizeAssetSubpath(subpath: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(subpath);
  } catch {
    return '/';
  }
  const normalized: string[] = [];
  for (const segment of decoded.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      normalized.pop();
      continue;
    }
    normalized.push(segment);
  }
  return normalized.length > 0 ? `/${normalized.join('/')}` : '/';
}

export function resolveAdminAssetPath(pathname: string): string {
  // Wrangler serves the directory index at this URL. Fetching index.html
  // explicitly can return a canonical redirect to /admin/ instead of HTML.
  if (pathname === '/admin' || pathname === '/admin/') {
    return '/admin/';
  }

  if (!pathname.startsWith('/admin/')) {
    return pathname;
  }

  const assetPath = normalizeAssetSubpath(pathname.slice('/admin'.length) || '/');
  if (assetPath.startsWith('/_app/') || assetPath.startsWith('/extensions/')) {
    return `/admin${assetPath}`;
  }

  const lastSegment = assetPath.split('/').pop() ?? '';
  if (lastSegment.includes('.')) {
    return `/admin${assetPath}`;
  }

  return '/admin/';
}

export function createAdminAssetRequest(request: Request): Request {
  const url = new URL(request.url);
  url.pathname = resolveAdminAssetPath(url.pathname);
  return new Request(url.toString(), request);
}

export function resolveHarnessAssetPath(pathname: string): string {
  if (pathname === '/harness' || pathname === '/harness/') {
    return '/harness.html';
  }

  if (!pathname.startsWith('/harness/')) {
    return '/harness.html';
  }

  const normalized = normalizeAssetSubpath(pathname.slice('/harness'.length) || '/');
  const lastSegment = normalized.split('/').pop() ?? '';
  if (lastSegment.includes('.')) {
    return `/harness${normalized}`;
  }

  return '/harness.html';
}

export function createHarnessAssetRequest(request: Request): Request {
  const url = new URL(request.url);
  url.pathname = resolveHarnessAssetPath(url.pathname);
  return new Request(url.toString(), request);
}
