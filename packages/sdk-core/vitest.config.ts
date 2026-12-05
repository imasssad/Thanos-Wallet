import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      // apps/mobile's pure logic is tested from here (as the twins are); its
      // native storage module is not installed in this workspace. fileURLToPath,
      // not URL.pathname: on Windows the latter is '/D:/My%20Projects/…', which
      // no resolver finds.
      '@react-native-async-storage/async-storage': fileURLToPath(new URL('./test-stubs/async-storage.ts', import.meta.url)),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
  },
});
