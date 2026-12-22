export function resolveAdminAssetPath(pathname: string): string {
  // Wrangler serves the directory index at this URL. Fetching index.html
  // explicitly can return a canonical redirect to /admin/ instead of HTML.
  if (pathname === '/admin' || pathname === '/admin/') {
    return '/admin/';
  }

  if (!pathname.startsWith('/admin/')) {
    return pathname;
  }

  const assetPath = pathname.slice('/admin'.length) || '/';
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

  const lastSegment = pathname.split('/').pop() ?? '';
  if (lastSegment.includes('.')) {
    return pathname;
  }

  return '/harness.html';
}

export function createHarnessAssetRequest(request: Request): Request {
  const url = new URL(request.url);
  url.pathname = resolveHarnessAssetPath(url.pathname);
  return new Request(url.toString(), request);
}
