import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import config from 'config';
import http from 'http';
import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';

import { limitFundingWebhookByIp } from '@/server/common/middleware/rate-limiters';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import ExpressHelper from '@/server/common/helper/express';

/**
 * Integration tests for funding (Stripe webhook) rate limiting.
 *
 * The pre-configured limiter in rate-limiters.ts is computed at module-load
 * time and reads the rateLimit.enabled flag once. This suite runs under
 * vitest.ratelimiting.config.ts (NODE_CONFIG enables rate limiting), where the
 * export resolves to real express-rate-limit middleware rather than the no-op.
 *
 * NOTE: requires rate limiting enabled. To run: npm run test:ratelimiting
 *
 * IMPORTANT: limitFundingWebhookByIp is a module-level singleton with its own
 * in-memory store, keyed by IP. The whole suite shares the localhost IP, so the
 * IP budget is exhausted exactly once in a single dedicated test. The webhook
 * limiter is deliberately generous (DEC-007: belt-and-braces behind Stripe
 * signature verification) and must never gate legitimate Stripe delivery or
 * retries — the test only asserts that the configured ceiling is enforced.
 */

const rateLimitEnabled = config.get<boolean>('rateLimit.enabled');
const describeOrSkip = rateLimitEnabled ? describe : describe.skip;

describeOrSkip('Funding Webhook Rate Limiting Integration Tests', () => {
  // A single listen()ed server reused by every supertest request in the
  // exhaustion loop. Passing a bare Express app to request() makes supertest
  // create and tear down an ephemeral server per request; at 300+ sequential
  // requests that per-request server churn intermittently races on Node 25
  // ('Parse Error: Expected HTTP/' client failures). supertest reuses an
  // already-listening server without closing it, so one stable port serves
  // the whole loop.
  //
  // The server binds 127.0.0.1, not the wildcard, because the limiter keys on
  // req.ip: a wildcard bind is dual-stack and sees the client as
  // ::ffff:127.0.0.1, while supertest binds its own server for
  // request(realEnv.app) to 127.0.0.1. Mismatched keys would leave the real
  // route's bucket untouched and the wiring check would get 200, not 429.
  let server: http.Server;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());

    app.post('/webhook-ip-only', limitFundingWebhookByIp, (req, res) => {
      res.json({ route: 'funding-webhook-ip' });
    });

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  describe('limitFundingWebhookByIp', () => {
    it('should return 429 once the per-IP limit is exhausted and wire the same singleton onto POST /api/funding/webhooks/stripe', async () => {
      const ipMax = config.get<number>('rateLimit.fundingWebhook.byIp.max');

      const responses = [];
      for (let i = 0; i < ipMax + 1; i++) {
        responses.push(
          await request(server)
            .post('/webhook-ip-only')
            .send({ event: `funding-webhook-${i}` }),
        );
      }

      // The first ipMax requests are under the ceiling and pass through.
      for (let i = 0; i < ipMax; i++) {
        expect(responses[i].status).toBe(200);
      }

      // The (ipMax + 1)th request must be blocked by the IP limiter with a
      // generic 429 body and standard ratelimit-* headers.
      const blocked = responses[ipMax];
      expect(blocked.status).toBe(429);
      expect(blocked.body.errorName).toBe('RateLimitError');
      expect(blocked.body.error).toBe(
        'Too many funding-webhook requests from this IP, please try again later.',
      );
      expect(blocked.headers['ratelimit-limit']).toBe(String(ipMax));
      expect(blocked.headers['ratelimit-remaining']).toBe('0');
      expect(blocked.headers['retry-after']).toBeDefined();

      // Prove the same `limitFundingWebhookByIp` singleton is wired onto the real
      // webhook route. The limiter is now exhausted for localhost, so a request
      // to POST /api/funding/webhooks/stripe must short-circuit at 429 before
      // the raw-body parser and signature-verification handler run.
      // Imports are deferred so the full-server init cost is only paid here.
      const { TestEnvironment } = await import('@/server/common/test/lib/test_environment');

      const realEnv = new TestEnvironment();
      await realEnv.init();

      const webhookResponse = await request(realEnv.app)
        .post('/api/funding/webhooks/stripe')
        .set('stripe-signature', 'test-signature')
        .send({ event: 'wired-check' });

      expect(webhookResponse.status).toBe(429);
      expect(webhookResponse.body.errorName).toBe('RateLimitError');
      expect(webhookResponse.body.error).toBe(
        'Too many funding-webhook requests from this IP, please try again later.',
      );

      await realEnv.cleanup();
    });
  });
});

describeOrSkip('Checkout session status rate limiting (real route)', () => {
  const statusMax = config.get<number>('rateLimit.checkoutSessionStatus.byAccount.max');
  const statusPath = '/api/funding/v1/checkout-sessions/not-a-session/status';
  let env: import('@/server/common/test/lib/test_environment').TestEnvironment;
  let accountService: AccountService;

  beforeAll(async () => {
    const { TestEnvironment } = await import('@/server/common/test/lib/test_environment');
    env = new TestEnvironment();
    await env.init();
    accountService = new AccountService(new EventEmitter(), new ConfigurationInterface(), new SetupInterface());
  });

  afterAll(async () => {
    await env.cleanup();
  });

  // A malformed session id is rejected with 400 before any provider lookup,
  // while the limiter sits ahead of the handler and still counts the request.
  it('answers 429 to the request after the per-account maximum, keyed per account', async () => {
    const stamp = Date.now();
    const { account: accountA } = await accountService._setupAccount(`status-a-${stamp}@pavillion.dev`, 'testpassword123');
    const { account: accountB } = await accountService._setupAccount(`status-b-${stamp}@pavillion.dev`, 'testpassword123');
    const tokenA = ExpressHelper.generateJWT(accountA);
    const tokenB = ExpressHelper.generateJWT(accountB);

    for (let i = 0; i < statusMax; i++) {
      const response = await env.authGet(tokenA, statusPath);
      expect(response.status).toBe(400);
    }

    const limited = await env.authGet(tokenA, statusPath);
    expect(limited.status).toBe(429);
    expect(limited.body.errorName).toBe('RateLimitError');
    expect(limited.headers['ratelimit-limit']).toBe(String(statusMax));
    expect(limited.headers['ratelimit-remaining']).toBe('0');

    // Account B is a distinct key.
    const other = await env.authGet(tokenB, statusPath);
    expect(other.status).toBe(400);
  });
});
