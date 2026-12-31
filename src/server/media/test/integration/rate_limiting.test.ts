import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import config from 'config';
import { EventEmitter } from 'events';

import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import ExpressHelper from '@/server/common/helper/express';

/**
 * Integration tests for media-domain rate limiting.
 *
 * The limiters in rate-limiters.ts are chosen at module-load time from the
 * rateLimit.enabled flag, which config/test.yaml sets false. This suite runs
 * under vitest.ratelimiting.config.ts (NODE_CONFIG enables rate limiting) and
 * is skipped everywhere else.
 *
 * NOTE: requires rate limiting enabled. To run: npm run test:ratelimiting
 */

const rateLimitEnabled = config.get<boolean>('rateLimit.enabled');
const describeOrSkip = rateLimitEnabled ? describe : describe.skip;

describeOrSkip('Image upload rate limiting (real routes)', () => {
  let env: TestEnvironment;
  let accountService: AccountService;
  const uploadMax = config.get<number>('rateLimit.mediaUpload.byAccount.max');
  const uploadPath = '/api/v1/media/00000000-0000-4000-8000-000000000000';

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
    accountService = new AccountService(new EventEmitter(), new ConfigurationInterface(), new SetupInterface());
  });

  afterAll(async () => {
    await env.cleanup();
  });

  // No calendar has this id, so the access check answers 404 and
  // nothing is stored; the limiter sits ahead of it and still counts.
  it('answers 429 to the request after the per-account maximum, keyed per account', async () => {
    const stamp = Date.now();
    const { account: accountA } = await accountService._setupAccount(`upload-a-${stamp}@pavillion.dev`, 'testpassword123');
    const { account: accountB } = await accountService._setupAccount(`upload-b-${stamp}@pavillion.dev`, 'testpassword123');
    const tokenA = ExpressHelper.generateJWT(accountA);
    const tokenB = ExpressHelper.generateJWT(accountB);

    for (let i = 0; i < uploadMax; i++) {
      const response = await env.authPost(tokenA, uploadPath, {});
      expect(response.status).toBe(404);
    }

    const limited = await env.authPost(tokenA, uploadPath, {});
    expect(limited.status).toBe(429);
    expect(limited.body.errorName).toBe('RateLimitError');
    expect(limited.headers['ratelimit-limit']).toBe(String(uploadMax));
    expect(limited.headers['ratelimit-remaining']).toBe('0');

    // Account B is a distinct key.
    const other = await env.authPost(tokenB, uploadPath, {});
    expect(other.status).toBe(404);
  });
});
