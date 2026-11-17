import { sveltekit } from '@sveltejs/kit/vite';
import { svelteTesting } from '@testing-library/svelte/vite';
import { defineConfig, loadEnv } from 'vite';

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
        plugins: [sveltekit(), svelteTesting()],
        server: {
            open: adminBasePath,
            port: adminPort,
            proxy: {
                '/admin/api': {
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
