import { defineConfig } from 'vitest/config';

const isE2e =
  process.env.VITEST_E2E === '1' ||
  process.argv.some((arg) => /tests[\\/]e2e|studio\.spec\.ts/i.test(arg));

export default defineConfig({
  test: {
    environment: 'node',
    include: isE2e
      ? ['tests/e2e/**/*.spec.ts']
      : ['src/**/*.test.ts', 'src/**/*.test.tsx', 'server/**/*.test.mjs', 'tests/**/*.test.mjs'],
    globals: false,
    passWithNoTests: false,
    testTimeout: isE2e ? 120_000 : 30_000,
    hookTimeout: isE2e ? 120_000 : 30_000,
  },
});
