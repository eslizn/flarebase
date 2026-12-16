import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { svelteTesting } from '@testing-library/svelte/vite';
import { defineConfig, loadEnv } from 'vite';

function normalizeBasePath(value: string): '' | `/${string}` {
    if (!value || value === '/') return '';
    const normalized = value.startsWith('/') ? value : `/${value}`;
    return normalized.replace(/\/+$/, '') as `/${string}`;
}

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), '');
    const adminPort = Number(env.FLAREBASE_ADMIN_PORT || '5180');
    const adminBasePath = (() => {
        const raw = env.FLAREBASE_ADMIN_BASE_PATH || env.VITE_FLAREBASE_ADMIN_BASE_PATH || '/admin';
        if (raw === '/') return '/';
        const normalized = raw.startsWith('/') ? raw : `/${raw}`;
        return normalized.replace(/\/+$/, '') || '/';
    })();
    const apiOrigin =
        env.VITE_FLAREBASE_ADMIN_API_ORIGIN
        || env.FLAREBASE_ADMIN_API_ORIGIN
        || `http://localhost:${env.FLAREBASE_SERVER_PORT || '8787'}`;

    return {
        plugins: [
            sveltekit({
                ...(env.FLAREBASE_DASHBOARD_BUILD_VERSION
                    ? { version: { name: env.FLAREBASE_DASHBOARD_BUILD_VERSION } }
                    : {}),
                alias: {
                    $lib: 'src/lib',
                },
                adapter: adapter({
                    pages: 'build',
                    assets: 'build',
                    fallback: 'index.html',
                    precompress: false,
                    strict: true,
                }),
                paths: {
                    base: normalizeBasePath(
                        env.FLAREBASE_ADMIN_BASE_PATH || env.VITE_FLAREBASE_ADMIN_BASE_PATH || '/admin',
                    ),
                },
            }),
            svelteTesting(),
        ],
        server: {
            open: adminBasePath,
            port: adminPort,
            proxy: {
                '/admin/api': {
                    target: apiOrigin,
                    changeOrigin: true,
                },
                '/api/functions': {
                    target: apiOrigin,
                    changeOrigin: true,
                },
                '/openapi.json': {
                    target: apiOrigin,
                    changeOrigin: true,
                },
            },
        },
        test: {
            environment: 'jsdom',
            setupFiles: ['./src/test/setup.ts'],
            include: ['src/**/*.test.ts'],
        },
    };
});
