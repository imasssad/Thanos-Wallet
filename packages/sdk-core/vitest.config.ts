import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // apps/mobile's pure logic is tested from here (as the twins are); its
      // native storage module is not installed in this workspace.
      '@react-native-async-storage/async-storage': new URL('./test-stubs/async-storage.ts', import.meta.url).pathname,
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
  },
});
