import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'lsp-proxy',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // The end-to-end test spawns a real yaml-language-server and waits on network schema fetches.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
