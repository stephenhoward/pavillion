import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import { randomBytes } from 'crypto';

import { EmailNotSentError } from '@/common/exceptions';
import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import {
  AccountEntity,
  AccountSecretsEntity,
  AccountRoleEntity,
  AccountApplicationEntity,
} from '@/server/common/entity/account';
import AccountInvitationEntity from '@/server/accounts/entity/account_invitation';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import EmailInterface from '@/server/email/interface';
import EmailService from '@/server/email/service/email';
import CalendarInterface from '@/server/calendar/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { initI18Next } from '@/server/common/test/lib/i18next';

initI18Next();

/**
 * Account creation saves the account first and then does more work: granting
 * calendar editor access for invitations, or emailing the applicant for an
 * approved application. A failure in that later work must leave a state the
 * inviter or admin can see and retry, never a stranded account.
 *
 * A flow that tells a person an email was sent has had that email accepted by
 * the mail transport, or it leaves its state as it was before the request.
 * The transport is stubbed rather than the email interface, so the real
 * service decides what a refusal looks like.
 */
describe('Recovery from failures after the account is saved (integration)', () => {
  let env: TestEnvironment;
  let sandbox: sinon.SinonSandbox;
  let accountService: AccountService;
  let sendMail: sinon.SinonStub;
  let getAllSettings: sinon.SinonStub;
  let grantEditAccess: sinon.SinonStub;
  let getCalendar: sinon.SinonStub;
  let inviter: Account;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  beforeEach(async () => {
    await AccountInvitationEntity.destroy({ where: {}, truncate: true });
    await AccountApplicationEntity.destroy({ where: {}, truncate: true });
    await AccountRoleEntity.destroy({ where: {}, truncate: true });
    await AccountSecretsEntity.destroy({ where: {}, truncate: true });
    await AccountEntity.destroy({ where: {}, truncate: true });

    sandbox = sinon.createSandbox();
    sendMail = sandbox.stub(EmailService.transportInstance, 'sendMail');
    acceptMail();
    getAllSettings = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings')
      .resolves({ registrationMode: 'invitation' });

    grantEditAccess = sandbox.stub().resolves();
    getCalendar = sandbox.stub().callsFake(async (id: string) => new Calendar(id, 'town_hall'));

    accountService = new AccountService(
      new EventEmitter(),
      new ConfigurationInterface(),
      new SetupInterface(),
      new EmailInterface(),
      { grantEditAccess, getCalendar } as unknown as CalendarInterface,
    );

    inviter = (await accountService._setupAccount('inviter@example.com')).account;
  });

  afterEach(() => {
    sandbox.restore();
  });

  function acceptMail(): void {
    sendMail.resolves({ messageId: 'test-message' });
  }

  function refuseMail(): void {
    sendMail.rejects(new Error('550 mailbox unavailable'));
  }

  async function expectNoAccount(email: string): Promise<void> {
    expect(await AccountEntity.count({ where: { email } })).toBe(0);
    // The inviter's row is the only one left.
    expect(await AccountSecretsEntity.count()).toBe(1);
  }

  async function createInvitation(email: string, calendarId?: string): Promise<AccountInvitationEntity> {
    return AccountInvitationEntity.create({
      id: uuidv4(),
      email,
      invited_by: inviter.id,
      message: 'edit with us',
      invitation_code: randomBytes(16).toString('hex'),
      calendar_id: calendarId,
    });
  }

  describe('calendar-editor invitation accept', () => {
    const inviteeEmail = 'invitee@example.com';
    const grantedCalendar = uuidv4();
    const failedCalendar = uuidv4();

    beforeEach(() => {
      grantEditAccess
        .withArgs(sinon.match.any, failedCalendar, sinon.match.any)
        .rejects(new Error('grant failed'));
    });

    it('keeps the invitation whose grant failed and removes the one that succeeded', async () => {
      const grantedInvitation = await createInvitation(inviteeEmail, grantedCalendar);
      const failedInvitation = await createInvitation(inviteeEmail, failedCalendar);

      const result = await accountService.acceptAccountInvite(grantedInvitation.invitation_code, 'Password!1');

      expect(await AccountEntity.count({ where: { email: inviteeEmail } })).toBe(1);
      expect(result.calendars).toEqual([grantedCalendar]);

      expect(await AccountInvitationEntity.findByPk(grantedInvitation.id)).toBeNull();
      expect(await AccountInvitationEntity.findByPk(failedInvitation.id)).not.toBeNull();
    });

    it('grants access and removes the invitation when the inviter resends it after the account exists', async () => {
      const grantedInvitation = await createInvitation(inviteeEmail, grantedCalendar);
      const failedInvitation = await createInvitation(inviteeEmail, failedCalendar);

      const { account } = await accountService.acceptAccountInvite(grantedInvitation.invitation_code, 'Password!1');

      grantEditAccess.resetHistory();
      grantEditAccess
        .withArgs(sinon.match.any, failedCalendar, sinon.match.any)
        .resolves();
      sendMail.resetHistory();

      await accountService.resendInvite(failedInvitation.id);

      expect(grantEditAccess.calledOnceWith(
        sinon.match({ id: inviter.id }),
        failedCalendar,
        sinon.match({ id: account.id }),
        { notify: 'email' },
      )).toBe(true);
      expect(await AccountInvitationEntity.findByPk(failedInvitation.id)).toBeNull();
      // No invitation email: its link would lead to an accept that cannot
      // create the account again.
      expect(sendMail.called).toBe(false);
    });
  });

  describe('invitation whose email is refused', () => {
    const inviteeEmail = 'invitee@example.com';

    it.each([
      { label: 'without a calendar', calendarId: undefined },
      { label: 'with a calendar', calendarId: uuidv4() },
    ])('keeps no invitation $label, so inviting again works', async ({ calendarId }) => {
      refuseMail();

      await expect(accountService.inviteNewAccount(inviter, inviteeEmail, 'join', calendarId))
        .rejects.toThrow(EmailNotSentError);
      expect(await AccountInvitationEntity.count()).toBe(0);

      acceptMail();
      await accountService.inviteNewAccount(inviter, inviteeEmail, 'join', calendarId);
      expect(await AccountInvitationEntity.count({ where: { email: inviteeEmail } })).toBe(1);
    });

    it('keeps no invitation when its calendar cannot be found', async () => {
      getCalendar.resolves(undefined);

      await expect(accountService.inviteNewAccount(inviter, inviteeEmail, 'join', uuidv4()))
        .rejects.toThrow('Calendar not found for invitation');

      expect(sendMail.called).toBe(false);
      expect(await AccountInvitationEntity.count()).toBe(0);
    });

    it('leaves the invitation and its expiry as they were when a resend is refused', async () => {
      const invitation = await createInvitation(inviteeEmail);
      const oldExpiry = new Date('2026-01-02T03:04:05.000Z');
      await invitation.update({ expiration_time: oldExpiry });
      const storedExpiry = async () =>
        (await AccountInvitationEntity.findByPk(invitation.id))!.expiration_time.getTime();
      let expiryAtSend = 0;
      sendMail.callsFake(async () => {
        expiryAtSend = await storedExpiry();
        throw new Error('550 mailbox unavailable');
      });

      await expect(accountService.resendInvite(invitation.id)).rejects.toThrow(EmailNotSentError);

      const kept = await AccountInvitationEntity.findByPk(invitation.id);
      expect(kept!.expiration_time).toEqual(oldExpiry);
      expect(kept!.invitation_code).toBe(invitation.invitation_code);
      // The new expiry was already stored when the send happened.
      expect(expiryAtSend).toBeGreaterThan(Date.now());

      acceptMail();
      await accountService.resendInvite(invitation.id);
      expect(await storedExpiry()).toBeGreaterThan(Date.now());
    });
  });

  describe('registration whose email is refused', () => {
    const newEmail = 'newcomer@example.com';

    beforeEach(() => {
      getAllSettings.resolves({ registrationMode: 'open' });
    });

    it('leaves no account, so the same address can register again', async () => {
      refuseMail();

      await expect(accountService.registerNewAccount(newEmail)).rejects.toThrow(EmailNotSentError);
      await expectNoAccount(newEmail);

      acceptMail();
      const account = await accountService.registerNewAccount(newEmail);
      expect(account.email).toBe(newEmail);
      expect(await AccountEntity.count({ where: { email: newEmail } })).toBe(1);
    });

    it('throws the same error for a new address and for one that has an account', async () => {
      refuseMail();

      const forNew = await accountService.registerNewAccount(newEmail).catch(e => e);
      const forExisting = await accountService.registerNewAccount(inviter.email).catch(e => e);

      expect(forNew).toBeInstanceOf(EmailNotSentError);
      expect(forExisting).toBeInstanceOf(EmailNotSentError);
      expect(forExisting.message).toBe(forNew.message);
      expect(await AccountEntity.findByPk(inviter.id)).not.toBeNull();
    });

    it('keeps an account that gained a password while the send was pending', async () => {
      sendMail.callsFake(async () => {
        const account = await accountService.getAccountByEmail(newEmail);
        await accountService.setPassword(account!, 'Password!1');
        throw new Error('550 mailbox unavailable');
      });

      await expect(accountService.registerNewAccount(newEmail)).rejects.toThrow(EmailNotSentError);

      const account = await accountService.getAccountByEmail(newEmail);
      expect(account).toBeDefined();
      const secrets = await AccountSecretsEntity.findByPk(account!.id);
      expect(secrets!.password).toBeTruthy();
    });
  });

  describe('application approval', () => {
    const applicantEmail = 'applicant@example.com';
    let applicationId: string;

    beforeEach(async () => {
      applicationId = uuidv4();
      await AccountApplicationEntity.create({
        id: applicationId,
        email: applicantEmail,
        message: 'let me in',
        status: 'pending',
        status_timestamp: new Date(),
      });
    });

    it('finishes the approval on a second attempt after the acceptance email was refused', async () => {
      refuseMail();

      await expect(accountService.acceptAccountApplication(applicationId)).rejects.toThrow(EmailNotSentError);
      expect(await AccountApplicationEntity.findByPk(applicationId)).not.toBeNull();
      await expectNoAccount(applicantEmail);

      acceptMail();
      const account = await accountService.acceptAccountApplication(applicationId);

      expect(account.email).toBe(applicantEmail);
      expect(await AccountEntity.count({ where: { email: applicantEmail } })).toBe(1);
      expect(await AccountApplicationEntity.findByPk(applicationId)).toBeNull();

      // One refused send, then exactly one delivered acceptance email.
      expect(sendMail.callCount).toBe(2);
      const mail = sendMail.secondCall.args[0];
      expect(mail.to).toBe(applicantEmail);

      const secrets = await AccountSecretsEntity.findByPk(account.id);
      const code = secrets!.password_reset_code!;
      expect(mail.text).toContain(code);

      const validated = await accountService.validatePasswordResetCode(code);
      expect(validated.id).toBe(account.id);
    });

    it('keeps the account when a second approval completed while the first send was pending', async () => {
      sendMail.onFirstCall().callsFake(async () => {
        await accountService.acceptAccountApplication(applicationId);
        throw new Error('550 mailbox unavailable');
      });

      await expect(accountService.acceptAccountApplication(applicationId)).rejects.toThrow(EmailNotSentError);

      expect(sendMail.callCount).toBe(2);
      const account = await accountService.getAccountByEmail(applicantEmail);
      expect(account).toBeDefined();
      const secrets = await AccountSecretsEntity.findByPk(account!.id);
      expect(secrets!.password_reset_code).toBeTruthy();
      expect(sendMail.secondCall.args[0].text).toContain(secrets!.password_reset_code);
      expect(await AccountApplicationEntity.findByPk(applicationId)).toBeNull();
    });

    it('leaves no account when a step between creating it and sending fails', async () => {
      // Settings are first read after the account is created, for the instance name.
      getAllSettings.rejects(new Error('settings unavailable'));

      await expect(accountService.acceptAccountApplication(applicationId)).rejects.toThrow('settings unavailable');

      expect(sendMail.called).toBe(false);
      expect(await AccountApplicationEntity.findByPk(applicationId)).not.toBeNull();
      await expectNoAccount(applicantEmail);
    });

    it('leaves no account when the application is rejected after a refused approval', async () => {
      refuseMail();
      await expect(accountService.acceptAccountApplication(applicationId)).rejects.toThrow(EmailNotSentError);

      await accountService.rejectAccountApplication(applicationId, true);

      const application = await AccountApplicationEntity.findByPk(applicationId);
      expect(application!.status).toBe('rejected');
      await expectNoAccount(applicantEmail);
    });

    it('leaves alone an account that existed before the refused approval', async () => {
      const existing = (await accountService._setupAccount(applicantEmail)).account;
      refuseMail();

      await expect(accountService.acceptAccountApplication(applicationId)).rejects.toThrow(EmailNotSentError);
      expect(await AccountApplicationEntity.findByPk(applicationId)).not.toBeNull();
      expect(await AccountEntity.findByPk(existing.id)).not.toBeNull();
      expect(await AccountSecretsEntity.findByPk(existing.id)).not.toBeNull();

      acceptMail();
      const account = await accountService.acceptAccountApplication(applicationId);
      expect(account.id).toBe(existing.id);
      expect(await AccountApplicationEntity.findByPk(applicationId)).toBeNull();
    });

    // Approval grants no calendar access today. These cases hold any grant
    // added later to the order it needs: only after the email is accepted.
    it.each([
      { label: 'a new account', accountExists: false },
      { label: 'an account that existed before', accountExists: true },
    ])('grants nothing and keeps pending invitations when the email to $label is refused', async ({ accountExists }) => {
      if (accountExists) {
        await accountService._setupAccount(applicantEmail);
      }
      const withCalendar = await createInvitation(applicantEmail, uuidv4());
      const withoutCalendar = await createInvitation(applicantEmail);
      refuseMail();

      await expect(accountService.acceptAccountApplication(applicationId)).rejects.toThrow(EmailNotSentError);

      expect(grantEditAccess.called).toBe(false);
      expect(await AccountInvitationEntity.findByPk(withCalendar.id)).not.toBeNull();
      expect(await AccountInvitationEntity.findByPk(withoutCalendar.id)).not.toBeNull();
      expect(await AccountApplicationEntity.findByPk(applicationId)).not.toBeNull();
      expect(await AccountEntity.count({ where: { email: applicantEmail } })).toBe(accountExists ? 1 : 0);
    });

    it('removes the application without sending anything when the account already has a password', async () => {
      const existing = (await accountService._setupAccount(applicantEmail, 'Password!1')).account;
      sendMail.resetHistory();

      const account = await accountService.acceptAccountApplication(applicationId);

      expect(account.id).toBe(existing.id);
      expect(await AccountEntity.count({ where: { email: applicantEmail } })).toBe(1);
      expect(await AccountApplicationEntity.findByPk(applicationId)).toBeNull();
      expect(sendMail.called).toBe(false);
    });
  });
});
