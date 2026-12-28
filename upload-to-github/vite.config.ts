import { defineConfig } from 'vite';

// GitHub Pages serves a project site from https://<user>.github.io/<repo>/.
// The deploy workflow sets VITE_BASE to "/<repo>/". Locally we use "./",
// which also works from any sub-path because every asset URL is relative.
export default defineConfig({
  base: process.env.VITE_BASE || './',
  build: { target: 'es2020', sourcemap: false },
  server: { host: '127.0.0.1' },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 180_000,
  },
} as any);
