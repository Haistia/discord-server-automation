import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    env: { DM_QUIET: '1' },
    testTimeout: 15_000,
  },
});
