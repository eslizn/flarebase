export interface FrontendConfigLike {
  directory: string;
  mountPath?: string;
  spaFallback?: boolean;
  headers?: Record<string, string>;
}

export function normalizeFrontendMountPath(mountPath: string | undefined): string {
  if (!mountPath) return '/';
  if ([...mountPath].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f) || /[?#\\]/.test(mountPath)) {
    throw new Error(`Invalid frontend.mountPath '${mountPath}': contains invalid characters.`);
  }
  if (!mountPath.startsWith('/')) {
    throw new Error(`Invalid frontend.mountPath '${mountPath}': must start with '/'.`);
  }
  const normalized = mountPath === '/' ? '/' : mountPath.replace(/\/+$/, '') || '/';
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`Invalid frontend.mountPath '${mountPath}': path traversal segments are not allowed.`);
  }
  const canonical = segments.length === 0 ? '/' : `/${segments.join('/')}`;
  if (canonical === '/admin' || canonical.startsWith('/admin/')) {
    throw new Error(`Invalid frontend.mountPath '${mountPath}': '/admin' is reserved for the dashboard.`);
  }
  return canonical;
}
