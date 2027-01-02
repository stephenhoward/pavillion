import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import request from 'supertest';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { AccountApplicationEntity, AccountEntity } from '@/server/common/entity/account';
import AccountInvitationEntity from '@/server/accounts/entity/account_invitation';
import AccountsInterface from '@/server/accounts/interface';
import AccountService from '@/server/accounts/service/account';
import CalendarInterface from '@/server/calendar/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import EmailService from '@/server/email/service/email';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

const { errorLines } = vi.hoisted(() => ({ errorLines: [] as string[] }));

// The logger is silent under test. Replace it with a real one that keeps its
// error lines, so the tests can count how often a refusal is logged.
vi.mock('@/server/common/helper/logger', async () => {
  const { default: pino } = await import('pino');
  const { logSerializers } = await import('@/server/common/helper/log-serializers');
  const logger = pino(
    { level: 'error', serializers: logSerializers },
    { write: (line: string) => { errorLines.push(line); } },
  );
  return { default: logger, createLogger: (domain: string) => logger.child({ domain }) };
});

const EMAIL_NOT_SENT = { error: 'The email could not be sent', errorName: 'EmailNotSentError' };

/**
 * What each route answers when the mail server refuses the message. Requests
 * go over HTTP through the real services; only the mail transport is stubbed.
 */
describe('Routes that send an email a person waits on (integration)', () => {
  let env: TestEnvironment;
  let sandbox: sinon.SinonSandbox;
  let accountService: AccountService;
  let admin: Account;
  let adminToken: string;
  let ownerToken: string;
  let calendar: Calendar;
  let address: string;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    const configuration = new ConfigurationInterface();
    const setup = new SetupInterface();
    const accounts = new AccountsInterface(eventBus, configuration, setup);
    const calendars = new CalendarInterface(eventBus, accounts, configuration);
    accountService = new AccountService(eventBus, configuration, setup);
    await configuration.setSetting('registrationMode', 'open');

    admin = await env.createAdminAccount('admin@pavillion.dev', 'testpassword');
    adminToken = await env.login('admin@pavillion.dev', 'testpassword');

    const owner = await accountService._setupAccount('owner@pavillion.dev', 'testpassword');
    calendar = await calendars.createCalendar(owner.account, 'townhall');
    ownerToken = await env.login('owner@pavillion.dev', 'testpassword');
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    address = `person-${uuidv4()}@example.com`;
  });

  afterEach(() => {
    sandbox.restore();
  });

  /** Refuses all mail from here on, quoting the recipient as nodemailer does. */
  function refuseMail(): void {
    sandbox.stub(EmailService.transportInstance, 'sendMail').callsFake(async (message) => {
      throw Object.assign(
        new Error(`Can't send mail - all recipients were rejected: 550 <${message.to}>`),
        { code: 'EENVELOPE', responseCode: 550, rejected: [message.to] },
      );
    });
    errorLines.length = 0;
  }

  function acceptMail(): void {
    sandbox.restore();
  }

  async function createApplication(): Promise<string> {
    const application = await AccountApplicationEntity.create({
      id: uuidv4(),
      email: address,
      message: 'let me in',
      status: 'pending',
      status_timestamp: new Date(),
    });
    return application.id;
  }

  async function createInvitation(calendarId?: string): Promise<string> {
    const invitation = await AccountInvitationEntity.create({
      id: uuidv4(),
      email: address,
      invited_by: admin.id,
      message: 'join us',
      invitation_code: uuidv4(),
      calendar_id: calendarId,
    });
    return invitation.id;
  }

  const register = (email: string) => request(env.app).post('/api/v1/register').send({ email });
  const inviteFromAccounts = () => env.authPost(adminToken, '/api/v1/invitations', { email: address });
  const inviteFromAdmin = () => env.authPost(adminToken, '/api/v1/admin/invitations', { email: address });
  const inviteEditor = () => env.authPost(ownerToken, `/api/v1/calendars/${calendar.id}/editors`, { email: address });
  const resendFromAdmin = (id: string) => env.authPost(adminToken, `/api/v1/invitations/${id}/resend`, {});
  const resendFromCalendar = (id: string) =>
    env.authPost(ownerToken, `/api/v1/calendars/${calendar.id}/invitations/${id}/resend`, {});
  const processApplication = (id: string) =>
    env.authPost(adminToken, `/api/v1/applications/${id}`, { accepted: true });
  const approveApplication = (id: string) =>
    env.authPost(adminToken, `/api/v1/admin/applications/${id}/approve`, {});

  const noSetup = async () => '';

  it.each([
    { route: 'POST /register', arrange: noSetup, act: () => register(address) },
    { route: 'POST /invitations', arrange: noSetup, act: inviteFromAccounts },
    { route: 'POST /invitations/:id/resend', arrange: () => createInvitation(), act: resendFromAdmin },
    { route: 'POST /applications/:id', arrange: createApplication, act: processApplication },
    { route: 'POST /admin/applications/:id/approve', arrange: createApplication, act: approveApplication },
    { route: 'POST /admin/invitations', arrange: noSetup, act: inviteFromAdmin },
    { route: 'POST /calendars/:calendarId/editors', arrange: noSetup, act: inviteEditor },
    {
      route: 'POST /calendars/:calendarId/invitations/:invitationId/resend',
      arrange: () => createInvitation(calendar.id),
      act: resendFromCalendar,
    },
  ])('$route answers 502 with a fixed body, and only the email service logs the refusal', async ({ arrange, act }) => {
    const id = await arrange();
    refuseMail();

    const response = await act(id);

    expect(response.status).toBe(502);
    expect(response.body).toEqual(EMAIL_NOT_SENT);
    expect(errorLines.map(line => JSON.parse(line).msg)).toEqual(['Failed to send email']);
    expect(errorLines.join()).not.toContain(address);
  });

  describe.each([
    { route: 'POST /applications/:id', approve: processApplication },
    { route: 'POST /admin/applications/:id/approve', approve: approveApplication },
  ])('approving through $route', ({ approve }) => {
    it('keeps the application and no account, and succeeds when mail works again', async () => {
      const id = await createApplication();
      refuseMail();

      expect((await approve(id)).status).toBe(502);
      expect(await AccountApplicationEntity.findByPk(id)).not.toBeNull();
      expect(await AccountEntity.count({ where: { email: address } })).toBe(0);

      acceptMail();

      expect((await approve(id)).status).toBe(200);
      expect(await AccountApplicationEntity.findByPk(id)).toBeNull();
      expect(await AccountEntity.count({ where: { email: address } })).toBe(1);
    });

    it('leaves an account that existed before, without a password, alone', async () => {
      const { account } = await accountService._setupAccount(address);
      const id = await createApplication();
      refuseMail();

      expect((await approve(id)).status).toBe(502);
      expect(await AccountApplicationEntity.findByPk(id)).not.toBeNull();
      expect(await AccountEntity.findByPk(account.id)).not.toBeNull();
    });
  });

  it.each([
    { route: 'POST /invitations', invite: inviteFromAccounts, success: 200 },
    { route: 'POST /admin/invitations', invite: inviteFromAdmin, success: 201 },
    { route: 'POST /calendars/:calendarId/editors', invite: inviteEditor, success: 201 },
  ])('$route leaves no invitation, so the person can be invited again', async ({ invite, success }) => {
    refuseMail();

    expect((await invite()).status).toBe(502);
    expect(await AccountInvitationEntity.count({ where: { email: address } })).toBe(0);

    acceptMail();

    expect((await invite()).status).toBe(success);
    expect(await AccountInvitationEntity.count({ where: { email: address } })).toBe(1);
  });

  it.each([
    { route: 'POST /invitations/:id/resend', forCalendar: false, resend: resendFromAdmin },
    {
      route: 'POST /calendars/:calendarId/invitations/:invitationId/resend',
      forCalendar: true,
      resend: resendFromCalendar,
    },
  ])('$route keeps the old expiry', async ({ forCalendar, resend }) => {
    const id = await createInvitation(forCalendar ? calendar.id : undefined);
    const oldExpiry = new Date('2020-01-01T00:00:00.000Z');
    await AccountInvitationEntity.update({ expiration_time: oldExpiry }, { where: { id } });
    refuseMail();

    expect((await resend(id)).status).toBe(502);
    expect((await AccountInvitationEntity.findByPk(id))!.expiration_time).toEqual(oldExpiry);
  });

  it('answers 500 with an errorName when an administrator resend fails for another reason', async () => {
    sandbox.stub(AccountService.prototype, 'resendInvite').rejects(new Error(`lookup failed for ${address}`));
    errorLines.length = 0;

    const response = await resendFromAdmin(uuidv4());

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'Failed to resend invitation', errorName: 'InvitationResendError' });
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toContain('Error resending invitation');
  });

  it('leaves no account after a refused registration, so the address can register again', async () => {
    refuseMail();

    expect((await register(address)).status).toBe(502);
    expect(await AccountEntity.count({ where: { email: address } })).toBe(0);

    acceptMail();

    expect((await register(address)).status).toBe(200);
    expect(await AccountEntity.count({ where: { email: address } })).toBe(1);
  });

  it('answers a registration the same for a new address and one that has an account', async () => {
    refuseMail();

    const forNew = await register(address);
    const forExisting = await register('owner@pavillion.dev');

    expect(forNew.status).toBe(502);
    expect(forExisting.status).toBe(forNew.status);
    expect(forExisting.text).toBe(forNew.text);
  });

  it('still answers a password reset request with success', async () => {
    refuseMail();

    const response = await request(env.app)
      .post('/api/auth/v1/reset-password')
      .send({ email: 'owner@pavillion.dev' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
    // The send was attempted and refused, not skipped.
    expect(errorLines.map(line => JSON.parse(line).msg)).toEqual(['Failed to send email']);
  });
});
