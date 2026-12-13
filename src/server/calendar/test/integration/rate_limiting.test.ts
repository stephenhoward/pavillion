import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import config from 'config';
import { EventEmitter } from 'events';

import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import ExpressHelper from '@/server/common/helper/express';

/**
 * Integration tests for calendar-domain rate limiting.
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

describeOrSkip('Editor grant rate limiting (real routes)', () => {
  let env: TestEnvironment;
  let accountService: AccountService;
  const grantMax = config.get<number>('rateLimit.editorGrant.byAccount.max');
  const grantPath = '/api/v1/calendars/00000000-0000-0000-0000-000000000000/editors';

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
    accountService = new AccountService(new EventEmitter(), new ConfigurationInterface(), new SetupInterface());
  });

  afterAll(async () => {
    await env.cleanup();
  });

  // Requests carry no email, so the handler answers 400 and no grant, lookup
  // or email runs; the limiter sits ahead of it and still counts them.
  it('answers 429 to the request after the per-account maximum, keyed per account', async () => {
    const stamp = Date.now();
    const { account: accountA } = await accountService._setupAccount(`grant-a-${stamp}@pavillion.dev`, 'testpassword123');
    const { account: accountB } = await accountService._setupAccount(`grant-b-${stamp}@pavillion.dev`, 'testpassword123');
    const tokenA = ExpressHelper.generateJWT(accountA);
    const tokenB = ExpressHelper.generateJWT(accountB);

    for (let i = 0; i < grantMax; i++) {
      const response = await env.authPost(tokenA, grantPath, {});
      expect(response.status).toBe(400);
    }

    const limited = await env.authPost(tokenA, grantPath, {});
    expect(limited.status).toBe(429);
    expect(limited.body.errorName).toBe('RateLimitError');
    expect(limited.headers['ratelimit-limit']).toBe(String(grantMax));
    expect(limited.headers['ratelimit-remaining']).toBe('0');

    // Listing editors is not limited by the grant bucket.
    const list = await env.authGet(tokenA, grantPath);
    expect(list.status).not.toBe(429);

    // Account B is a distinct key.
    const other = await env.authPost(tokenB, grantPath, {});
    expect(other.status).toBe(400);
  });

  // The nil calendar id does not exist, so the handler answers 404 and no email
  // is sent; the limiter sits ahead of it and still counts.
  it('counts invitation resends against the same per-account bucket as editor grants', async () => {
    const invitationPath = '/api/v1/calendars/00000000-0000-0000-0000-000000000000/invitations/00000000-0000-0000-0000-000000000000';
    const resendPath = `${invitationPath}/resend`;
    const stamp = Date.now();
    const { account: accountC } = await accountService._setupAccount(`resend-c-${stamp}@pavillion.dev`, 'testpassword123');
    const { account: accountD } = await accountService._setupAccount(`resend-d-${stamp}@pavillion.dev`, 'testpassword123');
    const tokenC = ExpressHelper.generateJWT(accountC);
    const tokenD = ExpressHelper.generateJWT(accountD);

    for (let i = 0; i < grantMax; i++) {
      const response = await env.authPost(tokenC, resendPath, {});
      expect(response.status).toBe(404);
    }

    const limited = await env.authPost(tokenC, resendPath, {});
    expect(limited.status).toBe(429);
    expect(limited.body.errorName).toBe('RateLimitError');
    expect(limited.headers['ratelimit-limit']).toBe(String(grantMax));
    expect(limited.headers['ratelimit-remaining']).toBe('0');

    // Shared bucket: adding an editor is now limited too.
    const grant = await env.authPost(tokenC, grantPath, {});
    expect(grant.status).toBe(429);

    // Cancelling an invitation is not limited.
    const cancelled = await env.authDelete(tokenC, invitationPath);
    expect(cancelled.status).not.toBe(429);

    // Account D is a distinct key.
    const other = await env.authPost(tokenD, resendPath, {});
    expect(other.status).toBe(404);
  });
});
