import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const proxyTarget = process.env.VITE_API_PROXY_TARGET ?? 'http://localhost:8080';
const proxyChangeOrigin = process.env.VITE_API_PROXY_CHANGE_ORIGIN === 'true';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: proxyTarget,
        changeOrigin: proxyChangeOrigin,
        ws: true,
      },
      '/scim': {
        target: proxyTarget,
        changeOrigin: proxyChangeOrigin,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
