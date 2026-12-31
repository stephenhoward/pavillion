import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'node',
    globals: true,
    // Rate limiting tests use forks pool
    fileParallelism: true,
    pool: 'forks',
    isolate: true,
    maxWorkers: 1, // Run serially to avoid rate limit conflicts between tests
    teardownTimeout: 15000,
    // Only include the rate limiting integration test files
    include: [
      '**/authentication/test/integration/rate_limiting.test.ts',
      '**/accounts/test/integration/rate_limiting.test.ts',
      '**/funding/test/integration/rate_limiting.test.ts',
      '**/activitypub/test/integration/rate_limiting.test.ts',
      '**/calendar/test/integration/rate_limiting.test.ts',
      '**/media/test/integration/rate_limiting.test.ts',
      '**/common/test/rate-limit-coverage.test.ts',
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
    ],
    env: {
      NODE_ENV: 'test',
      // Enable rate limiting via NODE_CONFIG
      NODE_CONFIG: JSON.stringify({
        rateLimit: {
          enabled: true,
        },
      }),
    },
  },
  resolve: {
    alias: {
      '@': '/src',
      'iso-639-1-dir': '/node_modules/iso-639-1-dir/dist/index.mjs',
    },
  },
});
