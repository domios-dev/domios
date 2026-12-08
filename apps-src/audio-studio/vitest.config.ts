import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'server/**/*.test.ts', 'tests/**/*.test.ts'],
    maxWorkers: 1,
    globals: false,
    passWithNoTests: true,
    testTimeout: 30_000,
  },
});
