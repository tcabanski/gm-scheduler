import { defineConfig } from 'vite';

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } },
  server: { proxy: Object.fromEntries(['/api', '/auth'].map(path => [path, 'http://127.0.0.1:3000'])) },
});
