import { defineConfig, coverageConfigDefaults } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

const sharedExclude = [
  '**/node_modules/**',
  '**/dist/**',
  '**/cypress/**',
  '**/.{idea,git,cache,output,temp}/**',
  '**/tests/e2e/**',
  '**/*.e2e.test.ts',
  '**/entrypoint.test.ts', // Docker/container tests - run separately with federation tests
  '**/docker-build.test.ts', // Docker build tests - require Docker environment
  '**/docker-compose.test.ts', // Docker compose tests - require Docker environment
  // Exclude server integration tests - run separately with test:integration.
  // Matches any `integration/` directory under src/server, including nested
  // ones such as common/test/migrations/integration/. This is the only
  // integration exclusion the unit run has: a CLI --exclude does not reach
  // the per-project excludes below.
  '**/server/**/integration/**',
  // Exclude git worktrees used by subagents — stale tests from old worktrees
  // should never be collected in the main project's test run.
  '**/.agents/worktrees/**',
  '**/.claude/worktrees/**',
];

const sharedAliases = {
  '@': '/src',
  'iso-639-1-dir': '/node_modules/iso-639-1-dir/dist/index.mjs',
};

export default defineConfig({
  plugins: [vue()],
  test: {
    // Shared by every project below: vitest refuses to run projects with
    // differing maxWorkers unless they are given distinct group orders.
    maxWorkers: 4,
    // Inline projects extend this config (vitest 5), inheriting the root
    // `plugins` and `resolve.alias`; redeclaring `vue()` in a project would
    // run the SFC compiler twice.
    // Project layout:
    //  - default: vmThreads pool for the bulk of unit tests (Sequelize
    //    isolation, low RPC overhead).
    //  - dompurify-isolated: forks pool + node environment for any test
    //    that transitively imports `isomorphic-dompurify`. The vmThreads
    //    pool cannot evaluate `@exodus/bytes` (an ESM-in-CJS package
    //    pulled in by isomorphic-dompurify's transitive deps); the forks
    //    pool handles it natively. Add a test file here when its module
    //    graph reaches `renderPolicyMarkdown` or any other consumer of
    //    isomorphic-dompurify.
    //  - dns-mock-isolated: forks pool for tests that `vi.mock('dns')`. A
    //    vmThreads worker evaluates ip-validation.ts once and reuses it for
    //    every later file, so the first file to load it fixes which dns
    //    (real or that file's mock) its load-time promisify(dns.lookup)
    //    captures. Forks gives each file a fresh module graph. Add a test
    //    file here when it mocks dns.
    projects: [
      {
        test: {
          name: 'default',
          environment: 'happy-dom',
          globals: true,
          fileParallelism: true,
          pool: 'vmThreads',
          teardownTimeout: 15000,
          // Skill-bundled tests are opted in one skill at a time, never by a
          // blanket `.agents/skills/**`: some skills ship integration-tier
          // tests (git-cleanup spawns a real `git` binary) that belong outside
          // the unit run, and `.agents/worktrees/**` must never be collected.
          include: [
            'src/**/*.test.ts',
            'src/**/*.test.tsx',
            'scripts/**/*.test.ts',
            '.agents/skills/triage-health/**/*.test.ts',
          ],
          exclude: [
            ...sharedExclude,
            // Rate-limit coverage guard: transitively imports the full domain
            // graph (reaching isomorphic-dompurify) AND only detects limiters
            // when config rateLimit.enabled is true. It must run EXCLUSIVELY via
            // vitest.ratelimiting.config.ts (NODE_CONFIG rateLimit.enabled=true,
            // forks pool), exactly like the domain rate_limiting.test.ts files.
            'src/server/common/test/rate-limit-coverage.test.ts',
            // Off-host copy suite: needs a real S3-compatible server that
            // offsite-s3/setup.sh starts. Runs only via
            // vitest.offsite-s3.config.ts (npm run test:offsite-s3).
            'src/server/housekeeping/test/offsite-s3/**',
            'src/common/test/utils/render-markdown.test.ts',
            'src/server/configuration/test/service_settings.test.ts',
            // Imports the full @/server/server entry module, whose graph reaches
            // renderPolicyMarkdown → isomorphic-dompurify.
            'src/server/test/configure-proxy.test.ts',
            'src/server/test/health-endpoint.test.ts',
            'src/server/test/metrics-listener.test.ts',
            'src/server/test/reserved-url-name-collisions-startup.test.ts',
            // Imports @/server/worker, which constructs a ConfigurationInterface.
            'src/server/housekeeping/test/worker-handlers.test.ts',
            // Tests that transitively import ServiceSettings (which depends on renderPolicyMarkdown)
            'src/server/accounts/test/account_service.test.ts',
            'src/server/accounts/test/admin_pagination.test.ts',
            'src/server/accounts/test/api.test.ts',
            'src/server/authentication/test/api.test.ts',
            'src/server/authentication/test/auth_service.test.ts',
            'src/server/configuration/test/api.test.ts',
            'src/server/activitypub/test/api/calendar-actor.test.ts',
            'src/server/moderation/test/api/admin-instance.test.ts',
            'src/server/moderation/test/api/admin-report-forward.test.ts',
            'src/server/moderation/test/api/admin-settings.test.ts',
            'src/server/moderation/test/api/analytics.test.ts',
            'src/server/moderation/test/api/blocked-reporters.test.ts',
            'src/server/moderation/test/api/owner-report-forward.test.ts',
            'src/server/moderation/test/service/auto-escalation.test.ts',
            'src/server/moderation/test/service/moderation.test.ts',
            // Frontend tests that transitively import renderPolicyMarkdown
            'src/client/test/components/logged_out/instance-policy.test.ts',
            // Import the full client route table (src/client/routes.ts), which
            // reaches instance-policy.vue → renderPolicyMarkdown.
            'src/client/test/service/docs.test.ts',
            'src/client/test/routing/navigation-integration.test.ts',
            'src/client/test/routing/settings-guards.test.ts',
            'src/client/test/routing/calendar-settings-gate.test.ts',
            'src/client/test/routing/settings-links-contract.test.ts',
            'src/client/test/routing/auth-links-contract.test.ts',
            'src/client/test/routing/not-found-route.test.ts',
            'src/client/test/routing/settings-legacy-redirect.test.ts',
            // Tests that vi.mock('dns'): run in dns-mock-isolated.
            'src/server/common/test/helper/ip-validation-dns.test.ts',
            'src/server/activitypub/test/helper/remote-fetch.test.ts',
            'src/server/activitypub/test/helper/http_signature.test.ts',
          ],
          env: { NODE_ENV: 'test' },
        },
      },
      {
        test: {
          name: 'dns-mock-isolated',
          environment: 'node',
          globals: true,
          pool: 'forks',
          include: [
            'src/server/common/test/helper/ip-validation-dns.test.ts',
            'src/server/activitypub/test/helper/remote-fetch.test.ts',
            'src/server/activitypub/test/helper/http_signature.test.ts',
          ],
          env: { NODE_ENV: 'test' },
        },
      },
      {
        test: {
          name: 'dompurify-isolated',
          environment: 'node',
          globals: true,
          pool: 'forks',
          include: [
            'src/common/test/utils/render-markdown.test.ts',
            'src/server/configuration/test/service_settings.test.ts',
            // Imports the full @/server/server entry module, whose graph reaches
            // renderPolicyMarkdown → isomorphic-dompurify.
            'src/server/test/configure-proxy.test.ts',
            'src/server/test/health-endpoint.test.ts',
            'src/server/test/metrics-listener.test.ts',
            'src/server/test/reserved-url-name-collisions-startup.test.ts',
            // Imports @/server/worker, which constructs a ConfigurationInterface.
            'src/server/housekeeping/test/worker-handlers.test.ts',
            // Tests that transitively import ServiceSettings (which depends on renderPolicyMarkdown)
            'src/server/accounts/test/account_service.test.ts',
            'src/server/accounts/test/admin_pagination.test.ts',
            'src/server/accounts/test/api.test.ts',
            'src/server/authentication/test/api.test.ts',
            'src/server/authentication/test/auth_service.test.ts',
            'src/server/configuration/test/api.test.ts',
            'src/server/activitypub/test/api/calendar-actor.test.ts',
            'src/server/moderation/test/api/admin-instance.test.ts',
            'src/server/moderation/test/api/admin-report-forward.test.ts',
            'src/server/moderation/test/api/admin-settings.test.ts',
            'src/server/moderation/test/api/analytics.test.ts',
            'src/server/moderation/test/api/blocked-reporters.test.ts',
            'src/server/moderation/test/api/owner-report-forward.test.ts',
            'src/server/moderation/test/service/auto-escalation.test.ts',
            'src/server/moderation/test/service/moderation.test.ts',
          ],
          env: { NODE_ENV: 'test' },
        },
      },
      {
        test: {
          name: 'dompurify-isolated-frontend',
          environment: 'happy-dom',
          globals: true,
          pool: 'forks',
          include: [
            // Frontend component tests that transitively import renderPolicyMarkdown
            'src/client/test/components/logged_out/instance-policy.test.ts',
            // Tests that import the full client route table (src/client/routes.ts)
            'src/client/test/service/docs.test.ts',
            'src/client/test/routing/navigation-integration.test.ts',
            'src/client/test/routing/settings-guards.test.ts',
            'src/client/test/routing/calendar-settings-gate.test.ts',
            'src/client/test/routing/settings-links-contract.test.ts',
            'src/client/test/routing/auth-links-contract.test.ts',
            'src/client/test/routing/settings-legacy-redirect.test.ts',
          ],
          setupFiles: ['./src/client/test/lib/local-storage-stub.ts'],
          env: { NODE_ENV: 'test' },
        },
      },
    ],
    coverage: {
      // Coverage is measured for the weekly report (.github/workflows/
      // coverage.weekly.yaml), which is a gap list: a file no test ever imports
      // must show as 0%, not vanish. V8's default is to report only files the
      // run actually loaded, so `include` below is what makes an untested file
      // visible at all. Expect a much lower headline number than an
      // imported-files-only report would show — that is the measurement
      // working, not a regression.
      provider: 'v8',
      include: ['src/**/*.{ts,vue}'],
      exclude: [
        ...coverageConfigDefaults.exclude,
        '**/test/**',
        '**/test-utils/**',
        '**/*.test.ts',
        '**/*.test.tsx',
        '**/locales/**',
        'src/**/assets/**',
      ],
      reporter: ['text-summary', 'json-summary'],
      // Each tier writes its own report; scripts/coverage-summary.ts reads both
      // and keeps the columns separate, because unit and integration coverage
      // answer different questions about a file.
      reportsDirectory: './coverage/unit',
      reportOnFailure: true,
    },
  },
  resolve: {
    alias: sharedAliases,
  },
});
