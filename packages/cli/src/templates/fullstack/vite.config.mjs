import process from "node:process";
import { defineConfig } from 'vite';

export default defineConfig(() => {
  const target = `http://127.0.0.1:${process.env.FLAREBASE_API_PORT ?? '8787'}`;
  return {
    server: {
      proxy: {
        '/api': { target, ws: true },
        '/admin': { target, ws: true },
        '/openapi.json': { target },
      },
    },
  };
});
