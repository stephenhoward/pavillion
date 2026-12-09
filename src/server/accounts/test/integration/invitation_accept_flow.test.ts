import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import sinon from 'sinon';
import { randomBytes, randomUUID } from 'crypto';
import { DateTime } from 'luxon';

import AccountInvitationEntity from '@/server/accounts/entity/account_invitation';
import logger from '@/server/common/helper/logger';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * Integration tests for the invitation accept flow through the real routes.
 *
 * GET /api/v1/invitations/:code tells the accept page which address the
 * invitation was sent to. The code is a bearer credential emailed to that
 * address, so the response may disclose that address and nothing else.
 * Unknown, expired and consumed codes are indistinguishable.
 *
 * The GET's 429 case lives in rate_limiting.test.ts: rate limiting is off
 * under the integration config.
 */
describe('Invitation accept flow (integration)', () => {
  let env: TestEnvironment;
  let sandbox: sinon.SinonSandbox;
  let inviterId: string;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
    const inviter = await env.createAdminAccount('inviter@pavillion.test', 'inviter-pw!1');
    inviterId = inviter.id;
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    await AccountInvitationEntity.destroy({ where: {}, truncate: true });
  });

  afterEach(() => {
    sandbox.restore();
  });

  /**
   * Seeds an unexpired invitation with no calendar and returns its code.
   */
  async function seedInvitation(email: string): Promise<string> {
    const code = randomBytes(16).toString('hex');
    await AccountInvitationEntity.create({
      id: randomUUID(),
      invited_by: inviterId,
      email,
      message: 'join us',
      invitation_code: code,
    });
    return code;
  }

  /**
   * Spies on every level of the root logger and returns a function that
   * reports whether any recorded call argument contains one of the needles.
   */
  function spyOnLogs(): (needles: string[]) => boolean {
    const spies = [
      sandbox.spy(logger, 'debug'),
      sandbox.spy(logger, 'info'),
      sandbox.spy(logger, 'warn'),
      sandbox.spy(logger, 'error'),
    ];
    return (needles: string[]) => spies
      .flatMap(spy => spy.getCalls())
      .some(call => {
        const logged = JSON.stringify(call.args);
        return needles.some(needle => logged.includes(needle));
      });
  }

  describe('GET /api/v1/invitations/:code', () => {
    it('returns exactly { valid: true, email } with Cache-Control: no-store for a valid code', async () => {
      const code = await seedInvitation('invitee@example.com');

      const response = await request(env.app).get(`/api/v1/invitations/${code}`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ valid: true, email: 'invitee@example.com' });
      expect(response.headers['cache-control']).toBe('no-store');
    });

    it('returns identical 404 bodies with Cache-Control: no-store for unknown, expired and consumed codes', async () => {
      const unknownCode = randomBytes(16).toString('hex');

      const expiredCode = await seedInvitation('expired@example.com');
      await AccountInvitationEntity.update(
        { expiration_time: DateTime.utc().minus({ days: 1 }).toJSDate() },
        { where: { invitation_code: expiredCode } },
      );

      // Consumed through a successful accept: a settled invitation is
      // destroyed, so its code looks exactly like one that never existed.
      const consumedCode = await seedInvitation('consumed@example.com');
      const accept = await request(env.app)
        .post(`/api/v1/invitations/${consumedCode}`)
        .send({ password: 'Consumed-pw!1' });
      expect(accept.status).toBe(200);

      const responses = await Promise.all(
        [unknownCode, expiredCode, consumedCode].map(code =>
          request(env.app).get(`/api/v1/invitations/${code}`)),
      );

      for (const response of responses) {
        expect(response.status).toBe(404);
        expect(response.body).toEqual({
          error: 'Invalid or expired invitation code',
          errorName: 'InvalidInviteCodeError',
        });
        expect(response.headers['cache-control']).toBe('no-store');
        expect(JSON.stringify(response.body)).not.toContain('@example.com');
      }
    });

    it('returns responses without logging the email or the code', async () => {
      const email = 'quiet@example.com';
      const code = await seedInvitation(email);
      const expiredCode = await seedInvitation('quiet-expired@example.com');
      await AccountInvitationEntity.update(
        { expiration_time: DateTime.utc().minus({ days: 1 }).toJSDate() },
        { where: { invitation_code: expiredCode } },
      );
      const unknownCode = randomBytes(16).toString('hex');
      const loggedAny = spyOnLogs();

      const valid = await request(env.app).get(`/api/v1/invitations/${code}`);
      const expired = await request(env.app).get(`/api/v1/invitations/${expiredCode}`);
      const unknown = await request(env.app).get(`/api/v1/invitations/${unknownCode}`);

      expect(valid.status).toBe(200);
      expect(expired.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(loggedAny([email, 'quiet-expired@example.com', code, expiredCode, unknownCode])).toBe(false);
    });
  });

  describe('GET /auth/invitation', () => {
    it('returns the client shell with Referrer-Policy: strict-origin-when-cross-origin', async () => {
      const response = await request(env.app).get('/auth/invitation?code=x');

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    });
  });
});
