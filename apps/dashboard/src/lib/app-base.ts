import { resolve } from '$app/paths';

const root = String(resolve('/'));

/** Mount path without a trailing slash. Empty when the dashboard is served from `/`. */
export const base = root === '/' ? '' : root.replace(/\/+$/, '');
