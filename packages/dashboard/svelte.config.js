import adapter from '@sveltejs/adapter-static';

function normalizeBasePath(value) {
    if (!value || value === '/') return '';
    const normalized = value.startsWith('/') ? value : `/${value}`;
    return normalized.replace(/\/+$/, '');
}

const adminBasePath = normalizeBasePath(process.env.FLAREBASE_ADMIN_BASE_PATH ?? '/admin');
const buildVersion = process.env.FLAREBASE_DASHBOARD_BUILD_VERSION;

/** @type {import('@sveltejs/kit').Config} */
const config = {
    kit: {
        ...(buildVersion ? { version: { name: buildVersion } } : {}),
        adapter: adapter({
            pages: 'build',
            assets: 'build',
            fallback: 'index.html',
            precompress: false,
            strict: true
        }),
        paths: {
            base: adminBasePath
        }
    }
};

export default config;
