import { defineConfig } from 'vite';

export default defineConfig({
  envDir: false,
  envPrefix: 'TOMATO_PUBLIC_',
  server: { proxy: { '/api': 'http://127.0.0.1:3000', '/docs': 'http://127.0.0.1:3000' } },
});
