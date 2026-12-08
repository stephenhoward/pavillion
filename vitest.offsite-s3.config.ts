import { defineConfig } from 'vitest/config';

/**
 * The off-host backup copy suite, run against a real S3-compatible server.
 * Not part of `npm test`: it needs the server that
 * src/server/housekeeping/test/offsite-s3/setup.sh starts and provisions.
 *
 *   bash src/server/housekeeping/test/offsite-s3/setup.sh npm run test:offsite-s3
 */
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    pool: 'forks',
    maxWorkers: 1,
    fileParallelism: false,
    // Real network round trips to the server, not an in-process stub.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // No retry: a retried pass would hide an intermittent denial or failure,
    // which is what this suite exists to catch.
    retry: 0,
    include: ['src/server/housekeeping/test/offsite-s3/**/*.test.ts'],
    env: {
      NODE_ENV: 'test',
    },
  },
  resolve: {
    alias: {
      '@': '/src',
    },
  },
});
