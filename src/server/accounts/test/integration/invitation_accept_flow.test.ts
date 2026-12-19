import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import sinon from 'sinon';
import pino from 'pino';
import { randomBytes, randomUUID } from 'crypto';
import { DateTime } from 'luxon';
import { EventEmitter } from 'events';

import AccountInvitationEntity from '@/server/accounts/entity/account_invitation';
import AccountService from '@/server/accounts/service/account';
import CalendarInterface from '@/server/calendar/interface';
import { AccountEntity } from '@/server/common/entity/account';
import ConfigurationInterface from '@/server/configuration/interface';
import EmailInterface from '@/server/email/interface';
import SetupInterface from '@/server/setup/interface';
import logger, { createLogger } from '@/server/common/helper/logger';
import { logError } from '@/server/common/helper/error-logger';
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
  let restoreLogger: (() => void) | undefined;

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
    restoreLogger?.();
    restoreLogger = undefined;
    sandbox.restore();
  });

  /**
   * Seeds an unexpired invitation and returns its code. Without a calendar
   * it is an admin invitation; with one it invites a calendar editor.
   */
  async function seedInvitation(email: string, calendarId?: string): Promise<string> {
    const code = randomBytes(16).toString('hex');
    await AccountInvitationEntity.create({
      id: randomUUID(),
      invited_by: inviterId,
      email,
      message: 'join us',
      invitation_code: code,
      calendar_id: calendarId ?? null,
    });
    return code;
  }

  /**
   * Creates an account with no roles for the given email.
   */
  async function createAccount(email: string): Promise<void> {
    const configurationInterface = new ConfigurationInterface();
    const accountService = new AccountService(
      new EventEmitter(),
      configurationInterface,
      new SetupInterface(configurationInterface),
      new EmailInterface(),
    );
    await accountService._setupAccount(email, 'Existing-pw!1');
  }

  /**
   * Captures what pino would write, for the root logger and every child
   * (the accounts service logs through createLogger('accounts')). The root
   * logger is silent under test, so this redirects its stream and lowers its
   * level; children share the stream and follow the level. Returns a function
   * that reports whether any written line contains one of the needles, so
   * serialized errors (message, stack) are covered, not just call arguments.
   * The sandbox restores the logger after each test.
   */
  function spyOnLogs(): (needles: string[]) => boolean {
    const lines: string[] = [];
    const streamSym = pino.symbols.streamSym;
    const loggerState = logger as any;
    const originalStream = loggerState[streamSym];
    const originalLevel = logger.level;
    loggerState[streamSym] = { write: (chunk: string) => { lines.push(chunk); } };
    logger.level = 'debug';
    restoreLogger = () => {
      loggerState[streamSym] = originalStream;
      logger.level = originalLevel;
    };
    return (needles: string[]) => lines.some(line => needles.some(needle => line.includes(needle)));
  }

  describe('spyOnLogs', () => {
    it('sees an email inside an exception message passed to logError', () => {
      const loggedAny = spyOnLogs();
      logError(new Error('failed for planted-error@example.com'), 'Error accepting invitation');
      expect(loggedAny(['planted-error@example.com'])).toBe(true);
    });

    it('sees an email in a child logger call', () => {
      const loggedAny = spyOnLogs();
      createLogger('accounts').error({ email: 'planted-child@example.com' }, 'child call');
      expect(loggedAny(['planted-child@example.com'])).toBe(true);
    });

    it('reports false when nothing matching was written', () => {
      const loggedAny = spyOnLogs();
      createLogger('accounts').error({ id: 'x' }, 'child call');
      expect(loggedAny(['planted-child@example.com'])).toBe(false);
    });
  });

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

    it('returns the unknown-code 404 body when the invited address already has an account', async () => {
      const code = await seedInvitation('already-registered@example.com');
      await createAccount('already-registered@example.com');
      const unknown = await request(env.app).get(`/api/v1/invitations/${randomBytes(16).toString('hex')}`);

      const response = await request(env.app).get(`/api/v1/invitations/${code}`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual(unknown.body);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(JSON.stringify(response.body)).not.toContain('already-registered');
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

  describe('POST /api/v1/invitations/:code', () => {
    const password = 'Accepted-pw!1';

    it('returns exactly { jwt } with Cache-Control: no-store for an admin invitation', async () => {
      const code = await seedInvitation('admin-invitee@example.com');

      const response = await request(env.app)
        .post(`/api/v1/invitations/${code}`)
        .send({ password });

      expect(response.status).toBe(200);
      expect(Object.keys(response.body)).toEqual(['jwt']);
      expect(typeof response.body.jwt).toBe('string');
      expect(response.body.jwt.length).toBeGreaterThan(0);
      expect(response.headers['cache-control']).toBe('no-store');
    });

    it('returns exactly { jwt } with Cache-Control: no-store for a calendar-owner invitation', async () => {
      const inviter = await AccountEntity.findByPk(inviterId);
      const calendar = await new CalendarInterface(new EventEmitter())
        .createCalendar(inviter!.toModel(), `acceptcal${randomBytes(4).toString('hex')}`);
      const code = await seedInvitation('calendar-invitee@example.com', calendar.id);

      const response = await request(env.app)
        .post(`/api/v1/invitations/${code}`)
        .send({ password });

      expect(response.status).toBe(200);
      expect(Object.keys(response.body)).toEqual(['jwt']);
      expect(typeof response.body.jwt).toBe('string');
      expect(response.body.jwt.length).toBeGreaterThan(0);
      expect(response.headers['cache-control']).toBe('no-store');
    });

    it('returns 400 with no JWT when an accepted invitation is replayed', async () => {
      const code = await seedInvitation('replayed@example.com');
      const first = await request(env.app)
        .post(`/api/v1/invitations/${code}`)
        .send({ password });
      expect(first.status).toBe(200);

      const replay = await request(env.app)
        .post(`/api/v1/invitations/${code}`)
        .send({ password });

      expect(replay.status).toBe(400);
      expect(replay.body).toEqual({
        error: 'Failed to accept invitation',
        errorName: 'InvitationAcceptanceError',
      });
      expect(replay.body).not.toHaveProperty('jwt');
      expect(replay.headers['cache-control']).toBe('no-store');
    });

    it('returns 400 with no JWT and no email when an account already exists for the invitation email', async () => {
      await createAccount('existing@example.com');
      const sameCode = await seedInvitation('existing@example.com');
      const variantCode = await seedInvitation('Existing@Example.COM');

      for (const code of [sameCode, variantCode]) {
        const response = await request(env.app)
          .post(`/api/v1/invitations/${code}`)
          .send({ password });

        expect(response.status).toBe(400);
        expect(response.body).toEqual({
          error: 'Failed to accept invitation',
          errorName: 'InvitationAcceptanceError',
        });
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.text.toLowerCase()).not.toContain('existing@example.com');
      }
    });

    it('returns 400 with Cache-Control: no-store when the password field fails validation', async () => {
      const code = await seedInvitation('no-password@example.com');

      const response = await request(env.app)
        .post(`/api/v1/invitations/${code}`)
        .send({});

      expect(response.status).toBe(400);
      expect(response.body).not.toHaveProperty('jwt');
      expect(response.headers['cache-control']).toBe('no-store');
    });

    it('accepts, replays and refuses without logging the email or the code', async () => {
      const acceptedEmail = 'logged-accept@example.com';
      const existingEmail = 'logged-existing@example.com';
      await createAccount(existingEmail);
      const acceptedCode = await seedInvitation(acceptedEmail);
      const existingCode = await seedInvitation(existingEmail);
      const variantCode = await seedInvitation('Logged-Existing@Example.com');
      const loggedAny = spyOnLogs();

      const accepted = await request(env.app).post(`/api/v1/invitations/${acceptedCode}`).send({ password });
      const replayed = await request(env.app).post(`/api/v1/invitations/${acceptedCode}`).send({ password });
      const existing = await request(env.app).post(`/api/v1/invitations/${existingCode}`).send({ password });
      const variant = await request(env.app).post(`/api/v1/invitations/${variantCode}`).send({ password });

      expect(accepted.status).toBe(200);
      expect(replayed.status).toBe(400);
      expect(existing.status).toBe(400);
      expect(variant.status).toBe(400);
      expect(loggedAny([
        acceptedEmail,
        existingEmail,
        'Logged-Existing@Example.com',
        acceptedCode,
        existingCode,
        variantCode,
      ])).toBe(false);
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
