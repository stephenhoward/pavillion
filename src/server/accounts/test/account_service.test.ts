import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import sinon from 'sinon';
import pino from 'pino';
import { DatabaseError, Op } from 'sequelize';
import { DateTime } from 'luxon';
import config from 'config';
import { Calendar, CalendarContent } from '@/common/model/calendar';

import { Account } from '@/common/model/account';
import AccountInvitation from '@/common/model/invitation';
import { AccountEntity, AccountSecretsEntity, AccountApplicationEntity, AccountRoleEntity } from '@/server/common/entity/account';
import AccountInvitationEntity from '@/server/accounts/entity/account_invitation';
import EmailInterface from '@/server/email/interface';
import ServiceSettings from '@/server/configuration/service/settings';
import AccountService from '@/server/accounts/service/account';
import { AccountAlreadyExistsError, AccountInviteAlreadyExistsError, AccountRegistrationClosedError, AccountApplicationsClosedError, noAccountInviteExistsError, noAccountApplicationExistsError, AccountApplicationNotConfirmedError, AccountInvitationPermissionError } from '@/server/accounts/exceptions';
import { EmailNotSentError } from '@/common/exceptions';
import { ValidationError } from '@/common/exceptions/base';
import logger from '@/server/common/helper/logger';
import { initI18Next } from '@/server/common/test/lib/i18next';
import EventEmitter from 'events';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';

initI18Next();

describe('inviteNewAccount', () => {

  let sandbox = sinon.createSandbox();
  let accountService: AccountService;
  let adminUser: Account;
  let emailInterface: EmailInterface;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
    adminUser = new Account('admin_id', 'admin_user','admin@pavillion.dev');
    adminUser.roles = ['admin'];
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should throw AccountAlreadyExistsError if account already exists', async () => {
    let getAccountStub = sandbox.stub(accountService, 'getAccountByEmail');
    let getAllSettingsStub = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');

    getAllSettingsStub.resolves({ registrationMode: 'invitation' });
    getAccountStub.resolves(new Account('id', 'test_user', 'testme'));

    await expect( accountService.inviteNewAccount(adminUser,'test@example.com','test_message')).rejects
      .toThrow(AccountAlreadyExistsError);
  });

  it('should throw AccountInviteAlreadyExistsError if invitation already exists', async () => {
    let getAccountStub = sandbox.stub(accountService, 'getAccountByEmail');
    let findInviteStub = sandbox.stub(AccountInvitationEntity, 'findOne');
    let getAllSettingsStub = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');

    getAllSettingsStub.resolves({ registrationMode: 'invitation' });
    getAccountStub.resolves(undefined);
    findInviteStub.resolves(AccountInvitationEntity.build({ email: 'test@example.com' }));
    await expect(accountService.inviteNewAccount(adminUser,'test@example.com','test_message')).rejects
      .toThrow(AccountInviteAlreadyExistsError);
  });

  it('should return an invitation', async () => {
    let getAccountStub = sandbox.stub(accountService, 'getAccountByEmail');
    let findInvitationStub = sandbox.stub(AccountInvitationEntity, 'findOne');
    let sendInviteStub = sandbox.stub(accountService,'sendNewAccountInvite');
    let saveInviteStub = sandbox.stub(AccountInvitationEntity.prototype, 'save');
    let getAllSettingsStub = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');

    getAllSettingsStub.resolves({ registrationMode: 'invitation' });
    getAccountStub.resolves(undefined);
    findInvitationStub.resolves(undefined);

    let invitation = await accountService.inviteNewAccount(adminUser,'test@example.com','test_message');
    expect(invitation.email).toBe('test@example.com');
    expect(sendInviteStub.called).toBe(true);
    expect(saveInviteStub.called).toBe(true);
  });

  it('persists a normalized email when input has mixed case', async () => {
    let getAccountStub = sandbox.stub(accountService, 'getAccountByEmail');
    let findInvitationStub = sandbox.stub(AccountInvitationEntity, 'findOne');
    let buildSpy = sandbox.spy(AccountInvitationEntity, 'build');
    sandbox.stub(accountService,'sendNewAccountInvite');
    sandbox.stub(AccountInvitationEntity.prototype, 'save');
    let getAllSettingsStub = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');

    getAllSettingsStub.resolves({ registrationMode: 'invitation' });
    getAccountStub.resolves(undefined);
    findInvitationStub.resolves(undefined);

    let invitation = await accountService.inviteNewAccount(adminUser,'Test@Example.COM','test_message');

    const buildArgs = buildSpy.firstCall.args[0] as Record<string, unknown>;
    expect(buildArgs.email).toBe('test@example.com');
    expect(invitation.email).toBe('test@example.com');
  });

  it.each([
    { mode: 'closed', shouldAllow: false, description: 'should throw AccountInvitationPermissionError if non-admin user tries to invite in closed mode' },
    { mode: 'apply', shouldAllow: false, description: 'should throw AccountInvitationPermissionError if non-admin user tries to invite in apply mode' },
    { mode: 'invitation', shouldAllow: true, description: 'should allow non-admin user to invite in invitation mode' },
    { mode: 'open', shouldAllow: true, description: 'should allow non-admin user to invite in open mode' },
  ])('$description', async ({ mode, shouldAllow }) => {
    let getAllSettingsStub = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');
    let regularUser = new Account('user_id', 'regular_user', 'user@pavillion.dev');
    regularUser.roles = []; // Not an admin

    getAllSettingsStub.resolves({ registrationMode: mode });

    if (shouldAllow) {
      // For modes that should allow invitations, we need to stub the success path
      let getAccountStub = sandbox.stub(accountService, 'getAccountByEmail');
      let findInvitationStub = sandbox.stub(AccountInvitationEntity, 'findOne');
      let sendInviteStub = sandbox.stub(accountService,'sendNewAccountInvite');
      let saveInviteStub = sandbox.stub(AccountInvitationEntity.prototype, 'save');

      getAccountStub.resolves(undefined);
      findInvitationStub.resolves(undefined);

      let invitation = await accountService.inviteNewAccount(regularUser,'test@example.com','test_message');
      expect(invitation.email).toBe('test@example.com');
      expect(sendInviteStub.called).toBe(true);
      expect(saveInviteStub.called).toBe(true);
    }
    else {
      // For modes that should deny invitations, expect an error
      await expect(accountService.inviteNewAccount(regularUser,'test@example.com','test_message')).rejects
        .toThrow(AccountInvitationPermissionError);
    }
  });

  it('should throw ValidationError with email field error for invalid email format', async () => {
    const error = await accountService.inviteNewAccount(adminUser, 'not-an-email', 'test_message')
      .catch(e => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).fields).toHaveProperty('email');
  });

  describe('message validation', () => {
    function stubPersistence() {
      const getAccountStub = sandbox.stub(accountService, 'getAccountByEmail');
      const findInvitationStub = sandbox.stub(AccountInvitationEntity, 'findOne');
      const sendInviteStub = sandbox.stub(accountService, 'sendNewAccountInvite');
      const saveInviteStub = sandbox.stub(AccountInvitationEntity.prototype, 'save');
      const getAllSettingsStub = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');
      getAllSettingsStub.resolves({ registrationMode: 'invitation' });
      getAccountStub.resolves(undefined);
      findInvitationStub.resolves(undefined);
      return { sendInviteStub, saveInviteStub, getAllSettingsStub };
    }

    const rejected: Array<[string, unknown]> = [
      ['1001 characters', 'secret-'.padEnd(1001, 'x')],
      ['a number', 12345],
      ['an object', { text: 'hi' }],
    ];

    for (const [label, value] of rejected) {
      it(`rejects ${label} without saving, sending or echoing the message`, async () => {
        const { sendInviteStub, saveInviteStub, getAllSettingsStub } = stubPersistence();

        const error = await accountService.inviteNewAccount(adminUser, 'test@example.com', value as string)
          .catch(e => e);

        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).fields).toEqual({ message: ['invalid_message'] });
        expect(error.message).not.toContain('secret-');
        expect(getAllSettingsStub.called).toBe(false);
        expect(saveInviteStub.called).toBe(false);
        expect(sendInviteStub.called).toBe(false);
      });
    }

    it('accepts a message of exactly 1000 characters', async () => {
      const { sendInviteStub, saveInviteStub } = stubPersistence();

      const invitation = await accountService.inviteNewAccount(adminUser, 'test@example.com', 'x'.repeat(1000));

      expect(invitation.email).toBe('test@example.com');
      expect(saveInviteStub.called).toBe(true);
      expect(sendInviteStub.called).toBe(true);
    });

    it('accepts an undefined message', async () => {
      const { saveInviteStub } = stubPersistence();

      const invitation = await accountService.inviteNewAccount(adminUser, 'test@example.com', undefined as unknown as string);

      expect(invitation.email).toBe('test@example.com');
      expect(saveInviteStub.called).toBe(true);
    });
  });

  it('should store calendar_id when creating calendar editor invitation', async () => {
    let getAccountStub = sandbox.stub(accountService, 'getAccountByEmail');
    let findInvitationStub = sandbox.stub(AccountInvitationEntity, 'findOne');
    let sendInviteStub = sandbox.stub(accountService,'sendNewAccountInvite');
    let saveInviteStub = sandbox.stub(AccountInvitationEntity.prototype, 'save');
    let getAllSettingsStub = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');

    getAllSettingsStub.resolves({ registrationMode: 'invitation' });
    getAccountStub.resolves(undefined);
    findInvitationStub.resolves(undefined);

    const calendarId = 'test-calendar-id';
    const invitation = await accountService.inviteNewAccount(adminUser,'test@example.com','test_message', calendarId);

    expect(invitation.email).toBe('test@example.com');
    expect(invitation.calendarId).toBe(calendarId);
    expect(sendInviteStub.called).toBe(true);
    expect(saveInviteStub.called).toBe(true);
  });
});

describe('registerNewAccount', () => {

  let sandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should throw ValidationError with email field error for invalid email format', async () => {
    const error = await accountService.registerNewAccount('not-an-email')
      .catch(e => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).fields).toHaveProperty('email');
  });

  it('no registration allowed', async () => {
    let getSettingStub = sandbox.stub(ServiceSettings.prototype, 'get');
    let initSettingsStub = sandbox.stub(ServiceSettings.prototype, 'init');
    let emailStub = sandbox.stub(emailInterface, 'sendEmailOrThrow');

    for (let mode of ['closed', 'apply', 'invite']) {
      getSettingStub.withArgs('registrationMode').returns(mode);
      await expect(accountService.registerNewAccount('test@example.com')).rejects
        .toThrow(AccountRegistrationClosedError);
      expect(emailStub.called).toBe(false);
    }
    expect(initSettingsStub.called).toBe(true);
  });

  it('open registration', async () => {
    let getSettingStub = sandbox.stub(ServiceSettings.prototype, 'get');
    let setupAccountStub = sandbox.stub(accountService, '_setupAccount');
    let emailStub = sandbox.stub(emailInterface, 'sendEmailOrThrow');

    getSettingStub.withArgs('registrationMode').returns('open');
    setupAccountStub.resolves({ account: new Account('id', 'testme', 'test@example.com'), password_code: 'test_code' });

    let account = await accountService.registerNewAccount('test@example.com');

    expect(account.email).toBe('test@example.com');
    expect(emailStub.called).toBe(true);
  });

  it('sends notification email when account already exists', async () => {
    let getSettingStub = sandbox.stub(ServiceSettings.prototype, 'get');
    let setupAccountStub = sandbox.stub(accountService, '_setupAccount');
    let getAccountStub = sandbox.stub(accountService, 'getAccountByEmail');
    let emailStub = sandbox.stub(emailInterface, 'sendEmailOrThrow');

    getSettingStub.withArgs('registrationMode').returns('open');
    setupAccountStub.rejects(new AccountAlreadyExistsError());

    const existingAccount = new Account('existing-id', 'existinguser', 'test@example.com');
    existingAccount.language = 'fr';
    getAccountStub.resolves(existingAccount);

    await expect(accountService.registerNewAccount('test@example.com')).rejects
      .toThrow(AccountAlreadyExistsError);

    expect(emailStub.calledOnce).toBe(true);
    const mailData = emailStub.firstCall.args[0];
    expect(mailData.emailAddress).toBe('test@example.com');
  });
});

describe('applyForNewAccount', () => {
  let applySandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;

  // The confirmation window is 7 calendar days in local time, not 7×24h.
  const sevenCalendarDaysAfter = (ms: number): number =>
    DateTime.fromMillis(ms).plus({ days: 7 }).toMillis();

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    applySandbox.restore();
  });

  it('should throw ValidationError with email field error for invalid email format', async () => {
    const error = await accountService.applyForNewAccount('not-an-email', 'test_message')
      .catch(e => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).fields).toHaveProperty('email');
  });

  it('no applications allowed', async () => {
    let getSettingStub = applySandbox.stub(ServiceSettings.prototype, 'get');

    for (let mode of ['closed', 'open', 'invite']) {
      getSettingStub.withArgs('registrationMode').returns(mode);
      await expect(accountService.applyForNewAccount('test@example.com','test_message')).rejects
        .toThrow(AccountApplicationsClosedError);
    }
  });

  // Branch 1: no existing account, no existing application — happy path.
  it('Branch 1: creates pending_confirmation row with token + expiration and sends confirmation email', async () => {
    const getAllSettingsStub = applySandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');
    const getAccountByEmailStub = applySandbox.stub(accountService, 'getAccountByEmail');
    const findApplicationStub = applySandbox.stub(AccountApplicationEntity, 'findOne');
    const buildSpy = applySandbox.spy(AccountApplicationEntity, 'build');
    const saveApplicationStub = applySandbox.stub(AccountApplicationEntity.prototype, 'save').resolves();
    const emailStub = applySandbox.stub(emailInterface, 'sendEmail').resolves();

    getAllSettingsStub.resolves({ registrationMode: 'apply' });
    getAccountByEmailStub.resolves(undefined);
    findApplicationStub.resolves(undefined);

    const before = Date.now();
    const result = await accountService.applyForNewAccount('newuser@example.com','I would like to apply');
    const after = Date.now();

    expect(result).toBe(true);
    expect(saveApplicationStub.called).toBe(true);
    expect(emailStub.calledOnce).toBe(true);

    // Verify the entity was built with pending_confirmation status + token + expiration
    expect(buildSpy.calledOnce).toBe(true);
    const buildArgs = buildSpy.firstCall.args[0] as Record<string, unknown>;
    expect(buildArgs.email).toBe('newuser@example.com');
    expect(buildArgs.status).toBe('pending_confirmation');
    expect(buildArgs.message).toBe('I would like to apply');

    // Token primitive: randomBytes(16).toString('hex') = 32 hex chars
    expect(buildArgs.confirmation_token).toMatch(/^[0-9a-f]{32}$/);

    // Expiration is 7 calendar days from now in local time (a DST transition
    // inside the window makes that 7×24h ± 1h), within a few seconds tolerance
    const expiration = buildArgs.confirmation_token_expiration as Date;
    expect(expiration).toBeInstanceOf(Date);
    const expirationMs = expiration.getTime();
    expect(expirationMs).toBeGreaterThanOrEqual(sevenCalendarDaysAfter(before) - 5000);
    expect(expirationMs).toBeLessThanOrEqual(sevenCalendarDaysAfter(after) + 5000);

    // The confirmation email must be addressed to the applicant
    const sentMail = emailStub.firstCall.args[0];
    expect(sentMail.emailAddress).toBe('newuser@example.com');
  });

  // Write-path normalization: a new application persists the normalized email.
  it('persists a normalized email when input has mixed case', async () => {
    const getAllSettingsStub = applySandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');
    const getAccountByEmailStub = applySandbox.stub(accountService, 'getAccountByEmail');
    const findApplicationStub = applySandbox.stub(AccountApplicationEntity, 'findOne');
    const buildSpy = applySandbox.spy(AccountApplicationEntity, 'build');
    applySandbox.stub(AccountApplicationEntity.prototype, 'save').resolves();
    applySandbox.stub(emailInterface, 'sendEmail').resolves();

    getAllSettingsStub.resolves({ registrationMode: 'apply' });
    getAccountByEmailStub.resolves(undefined);
    findApplicationStub.resolves(undefined);

    await accountService.applyForNewAccount('NewUser@Example.COM', 'I would like to apply');

    const buildArgs = buildSpy.firstCall.args[0] as Record<string, unknown>;
    expect(buildArgs.email).toBe('newuser@example.com');
  });

  // Branch 2: re-applying while still pending_confirmation regenerates the
  // token, resets the expiration, refreshes the message, and resends.
  it('Branch 2: resubmit on pending_confirmation regenerates token, resets expiration, and resends confirmation email', async () => {
    const originalToken = 'a'.repeat(32);
    const originalExpiration = new Date(Date.now() + 1 * 60 * 60 * 1000); // 1hr from now
    const existing = AccountApplicationEntity.build({
      id: 'existing-id',
      email: 'resubmit@example.com',
      message: 'Original message',
      status: 'pending_confirmation',
      status_timestamp: new Date(Date.now() - 60 * 60 * 1000),
      confirmation_token: originalToken,
      confirmation_token_expiration: originalExpiration,
    });

    const saveStub = applySandbox.stub(existing, 'save').resolves();
    const getAllSettingsStub = applySandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');
    const getAccountByEmailStub = applySandbox.stub(accountService, 'getAccountByEmail');
    const findApplicationStub = applySandbox.stub(AccountApplicationEntity, 'findOne');
    const emailStub = applySandbox.stub(emailInterface, 'sendEmail').resolves();

    getAllSettingsStub.resolves({ registrationMode: 'apply' });
    getAccountByEmailStub.resolves(undefined);
    findApplicationStub.resolves(existing);

    const before = Date.now();
    const result = await accountService.applyForNewAccount('resubmit@example.com', 'Refreshed message');
    const after = Date.now();

    expect(result).toBe(true);
    expect(saveStub.calledOnce).toBe(true);
    expect(emailStub.calledOnce).toBe(true);

    // Token must be regenerated (not the same as the original)
    expect(existing.confirmation_token).not.toBe(originalToken);
    expect(existing.confirmation_token).toMatch(/^[0-9a-f]{32}$/);

    // Expiration is reset to 7 calendar days from now (not the old 1hr expiration)
    expect(existing.confirmation_token_expiration).not.toBe(originalExpiration);
    const newExpirationMs = (existing.confirmation_token_expiration as Date).getTime();
    expect(newExpirationMs).toBeGreaterThanOrEqual(sevenCalendarDaysAfter(before) - 5000);
    expect(newExpirationMs).toBeLessThanOrEqual(sevenCalendarDaysAfter(after) + 5000);

    // Message refreshed
    expect(existing.message).toBe('Refreshed message');

    // Confirmation email sent to the applicant
    const sentMail = emailStub.firstCall.args[0];
    expect(sentMail.emailAddress).toBe('resubmit@example.com');
  });

  // Branch 3: existing application in `pending` — silently swallowed; still
  // performs DB + email work for timing parity.
  it('Branch 3: dup pending application silently swallows error and performs real DB + email work', async () => {
    const buildSpy = applySandbox.spy(AccountApplicationEntity, 'build');
    const existing = AccountApplicationEntity.build({
      id: 'existing-id',
      email: 'pending@example.com',
      message: 'Original',
      status: 'pending',
      status_timestamp: new Date(Date.now() - 60 * 60 * 1000),
    });
    buildSpy.resetHistory();

    const saveStub = applySandbox.stub(existing, 'save').resolves();
    const getAllSettingsStub = applySandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');
    const getAccountByEmailStub = applySandbox.stub(accountService, 'getAccountByEmail');
    const findApplicationStub = applySandbox.stub(AccountApplicationEntity, 'findOne');
    const emailStub = applySandbox.stub(emailInterface, 'sendEmail').resolves();

    getAllSettingsStub.resolves({ registrationMode: 'apply' });
    getAccountByEmailStub.resolves(undefined);
    findApplicationStub.resolves(existing);

    const result = await accountService.applyForNewAccount('pending@example.com', 'Resubmit message');

    // Identical success shape, no error propagated
    expect(result).toBe(true);

    // Real DB work: row was touched + saved (no new row created)
    expect(saveStub.calledOnce).toBe(true);
    expect(buildSpy.called).toBe(false);

    // Real email work
    expect(emailStub.calledOnce).toBe(true);

    // Status not flipped (admin queue unchanged)
    expect(existing.status).toBe('pending');
  });

  // Branch 4: existing application in `rejected` — silently swallowed; still
  // performs DB + email work for timing parity.
  it('Branch 4: dup rejected application silently swallows error and performs real DB + email work', async () => {
    const buildSpy = applySandbox.spy(AccountApplicationEntity, 'build');
    const existing = AccountApplicationEntity.build({
      id: 'existing-id',
      email: 'rejected@example.com',
      message: 'Original',
      status: 'rejected',
      status_timestamp: new Date(Date.now() - 24 * 60 * 60 * 1000),
    });
    buildSpy.resetHistory();

    const saveStub = applySandbox.stub(existing, 'save').resolves();
    const getAllSettingsStub = applySandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');
    const getAccountByEmailStub = applySandbox.stub(accountService, 'getAccountByEmail');
    const findApplicationStub = applySandbox.stub(AccountApplicationEntity, 'findOne');
    const emailStub = applySandbox.stub(emailInterface, 'sendEmail').resolves();

    getAllSettingsStub.resolves({ registrationMode: 'apply' });
    getAccountByEmailStub.resolves(undefined);
    findApplicationStub.resolves(existing);

    const result = await accountService.applyForNewAccount('rejected@example.com', 'Resubmit');

    expect(result).toBe(true);
    expect(saveStub.calledOnce).toBe(true);
    expect(buildSpy.called).toBe(false);
    expect(emailStub.calledOnce).toBe(true);

    // Status not flipped — admin's rejection decision is preserved
    expect(existing.status).toBe('rejected');
  });

  // Branch 5: existing account — silently swallowed; emails the existing
  // account owner via AccountAlreadyExistsEmail (mirrors registerNewAccount).
  it('Branch 5: existing account silently swallows error and emails the existing account owner', async () => {
    const buildSpy = applySandbox.spy(AccountApplicationEntity, 'build');
    const saveStub = applySandbox.stub(AccountApplicationEntity.prototype, 'save').resolves();
    const getAllSettingsStub = applySandbox.stub(ConfigurationInterface.prototype, 'getAllSettings');
    const getAccountByEmailStub = applySandbox.stub(accountService, 'getAccountByEmail');
    const findApplicationStub = applySandbox.stub(AccountApplicationEntity, 'findOne');
    const emailStub = applySandbox.stub(emailInterface, 'sendEmail').resolves();

    getAllSettingsStub.resolves({ registrationMode: 'apply' });
    const existingAccount = new Account('account-id', 'existinguser', 'existing@example.com');
    existingAccount.language = 'fr';
    getAccountByEmailStub.resolves(existingAccount);
    findApplicationStub.resolves(undefined);

    const result = await accountService.applyForNewAccount('existing@example.com', 'I want to apply');

    // Identical success shape, no error propagated
    expect(result).toBe(true);

    // No new application row created
    expect(buildSpy.called).toBe(false);
    expect(saveStub.called).toBe(false);

    // Real email work — addressed to the account owner
    expect(emailStub.calledOnce).toBe(true);
    const sentMail = emailStub.firstCall.args[0];
    expect(sentMail.emailAddress).toBe('existing@example.com');
  });
});

describe('confirmAccountApplication', () => {
  let confirmSandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    confirmSandbox.restore();
  });

  // Happy path: valid token consumes, flips status, clears fields, sends ack.
  it('happy path: consumes token, flips status, clears fields, sends acknowledgment email', async () => {
    const token = 'a'.repeat(32);
    const futureExpiration = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000);
    const application = AccountApplicationEntity.build({
      id: 'app-id',
      email: 'applicant@example.com',
      message: 'I would like to apply',
      status: 'pending_confirmation',
      status_timestamp: new Date(Date.now() - 60 * 1000),
      confirmation_token: token,
      confirmation_token_expiration: futureExpiration,
    });

    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    findOneStub.resolves(application);
    const updateStub = confirmSandbox.stub(AccountApplicationEntity, 'update').resolves([1] as unknown as [number]);
    const emailStub = confirmSandbox.stub(emailInterface, 'sendEmail').resolves();

    const result = await accountService.confirmAccountApplication(token);

    expect(result).toBe(true);

    // Atomic update was called with the correct WHERE clause + payload
    expect(updateStub.calledOnce).toBe(true);
    const [updatePayload, updateOptions] = updateStub.firstCall.args as [Record<string, unknown>, { where: Record<string, unknown> }];
    expect(updatePayload.status).toBe('pending');
    expect(updatePayload.confirmation_token).toBe(null);
    expect(updatePayload.confirmation_token_expiration).toBe(null);
    expect(updateOptions.where.id).toBe('app-id');
    expect(updateOptions.where.confirmation_token).toBe(token);
    expect(updateOptions.where.status).toBe('pending_confirmation');

    // Acknowledgment email sent to the applicant
    expect(emailStub.calledOnce).toBe(true);
    const sentMail = emailStub.firstCall.args[0];
    expect(sentMail.emailAddress).toBe('applicant@example.com');
  });

  // Terminal failure: token not found
  it('returns false when token not found', async () => {
    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    const updateStub = confirmSandbox.stub(AccountApplicationEntity, 'update');
    const emailStub = confirmSandbox.stub(emailInterface, 'sendEmail').resolves();

    findOneStub.resolves(null);

    const confirmResult = await accountService.confirmAccountApplication('no-such-token');
    expect(confirmResult).toBe(false);
    expect(updateStub.called).toBe(false);
    expect(emailStub.called).toBe(false);
  });

  // Terminal failure: empty/missing token
  it('returns false when token is empty string', async () => {
    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    const emailStub = confirmSandbox.stub(emailInterface, 'sendEmail').resolves();

    const confirmResult = await accountService.confirmAccountApplication('');
    expect(confirmResult).toBe(false);

    // No DB or email work attempted on empty token
    expect(findOneStub.called).toBe(false);
    expect(emailStub.called).toBe(false);
  });

  // Terminal failure: token expired (verifies fields are cleared on expiry detection)
  it('returns false when token is expired and clears the token fields', async () => {
    const token = 'b'.repeat(32);
    const expiredAt = new Date(Date.now() - 60 * 1000); // 1 minute ago
    const application = AccountApplicationEntity.build({
      id: 'app-id',
      email: 'applicant@example.com',
      status: 'pending_confirmation',
      status_timestamp: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      confirmation_token: token,
      confirmation_token_expiration: expiredAt,
    });

    const saveStub = confirmSandbox.stub(application, 'save').resolves();
    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    const updateStub = confirmSandbox.stub(AccountApplicationEntity, 'update');
    const emailStub = confirmSandbox.stub(emailInterface, 'sendEmail').resolves();

    findOneStub.resolves(application);

    const result = await accountService.confirmAccountApplication(token);

    expect(result).toBe(false);

    // Token fields are cleared on expiry detection
    expect(application.confirmation_token).toBe(null);
    expect(application.confirmation_token_expiration).toBe(null);
    expect(saveStub.calledOnce).toBe(true);

    // No atomic update + no acknowledgment email
    expect(updateStub.called).toBe(false);
    expect(emailStub.called).toBe(false);

    // Status is left as pending_confirmation so the applicant can re-apply
    expect(application.status).toBe('pending_confirmation');
  });

  // Boundary: 1 second past expiration → fails
  it('returns false at expiration boundary (1 second past expiration)', async () => {
    const token = 'c'.repeat(32);
    const expiredAt = new Date(Date.now() - 1000); // exactly 1 second past
    const application = AccountApplicationEntity.build({
      id: 'app-id',
      email: 'applicant@example.com',
      status: 'pending_confirmation',
      status_timestamp: new Date(),
      confirmation_token: token,
      confirmation_token_expiration: expiredAt,
    });
    confirmSandbox.stub(application, 'save').resolves();

    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    const updateStub = confirmSandbox.stub(AccountApplicationEntity, 'update');

    findOneStub.resolves(application);

    const confirmResult = await accountService.confirmAccountApplication(token);
    expect(confirmResult).toBe(false);
    expect(updateStub.called).toBe(false);
  });

  // Terminal failure: status not pending_confirmation (covers double-consume
  // where token is null AND admin-rejected). Both cases collapse to identical
  // false because the lookup-by-token would either miss (null token) or hit
  // a non-pending_confirmation row.
  it('returns false when status is not pending_confirmation (already-pending case)', async () => {
    const token = 'd'.repeat(32);
    // Simulate a row whose status was somehow flipped to 'pending' but the
    // token is still set (defensive: should not happen given consume nulls
    // the token, but the guard is real).
    const application = AccountApplicationEntity.build({
      id: 'app-id',
      email: 'applicant@example.com',
      status: 'pending',
      status_timestamp: new Date(),
      confirmation_token: token,
      confirmation_token_expiration: new Date(Date.now() + 60 * 60 * 1000),
    });

    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    const updateStub = confirmSandbox.stub(AccountApplicationEntity, 'update');
    const emailStub = confirmSandbox.stub(emailInterface, 'sendEmail').resolves();

    findOneStub.resolves(application);

    const result = await accountService.confirmAccountApplication(token);
    expect(result).toBe(false);

    // No update + no email
    expect(updateStub.called).toBe(false);
    expect(emailStub.called).toBe(false);
  });

  it('returns false when status is rejected (admin-rejected case)', async () => {
    const token = 'e'.repeat(32);
    const application = AccountApplicationEntity.build({
      id: 'app-id',
      email: 'applicant@example.com',
      status: 'rejected',
      status_timestamp: new Date(),
      confirmation_token: token,
      confirmation_token_expiration: new Date(Date.now() + 60 * 60 * 1000),
    });

    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    const updateStub = confirmSandbox.stub(AccountApplicationEntity, 'update');
    const emailStub = confirmSandbox.stub(emailInterface, 'sendEmail').resolves();

    findOneStub.resolves(application);

    const result = await accountService.confirmAccountApplication(token);
    expect(result).toBe(false);

    expect(updateStub.called).toBe(false);
    expect(emailStub.called).toBe(false);
  });

  // Atomic update returning 0 affected rows (race: another consume already
  // happened between findOne and update). Returns false; no ack email.
  it('returns false when atomic update affects 0 rows (concurrent consume race)', async () => {
    const token = 'f'.repeat(32);
    const application = AccountApplicationEntity.build({
      id: 'app-id',
      email: 'applicant@example.com',
      status: 'pending_confirmation',
      status_timestamp: new Date(),
      confirmation_token: token,
      confirmation_token_expiration: new Date(Date.now() + 60 * 60 * 1000),
    });

    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    const updateStub = confirmSandbox.stub(AccountApplicationEntity, 'update').resolves([0] as unknown as [number]);
    const emailStub = confirmSandbox.stub(emailInterface, 'sendEmail').resolves();

    findOneStub.resolves(application);

    const result = await accountService.confirmAccountApplication(token);

    expect(result).toBe(false);
    expect(updateStub.calledOnce).toBe(true);
    expect(emailStub.called).toBe(false);
  });

  // Token lookup uses the DB WHERE clause, not an app-layer compare
  it('looks up the token via findOne WHERE confirmation_token = :token (no app-layer compare)', async () => {
    const token = 'h'.repeat(32);
    const findOneStub = confirmSandbox.stub(AccountApplicationEntity, 'findOne');
    findOneStub.resolves(null);

    await accountService.confirmAccountApplication(token);

    expect(findOneStub.calledOnce).toBe(true);
    const callArgs = findOneStub.firstCall.args[0] as { where: Record<string, unknown> };
    expect(callArgs.where).toEqual({ confirmation_token: token });
  });
});

describe('validateInviteCode', () => {
  let validateSandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    validateSandbox.restore();
  });

  it('no invite found', async () => {
    let findInviteStub = validateSandbox.stub(AccountInvitationEntity, 'findOne');

    findInviteStub.resolves(undefined);

    await expect(accountService.validateInviteCode('test_code')).rejects.toThrow(noAccountInviteExistsError);
  });

  it('invite expired with null time', async () => {
    let findInviteStub = validateSandbox.stub(AccountInvitationEntity, 'findOne');

    findInviteStub.resolves(AccountInvitationEntity.build({
      invitation_code: 'test_code',
      expiration_time: null,
    }));
    await expect(accountService.validateInviteCode('test_code')).rejects.toThrow(noAccountInviteExistsError);
  });

  it('invite expired with past time', async () => {
    let findInviteStub = validateSandbox.stub(AccountInvitationEntity, 'findOne');

    const pastDate = new Date();
    pastDate.setDate(pastDate.getDate() - 1); // yesterday

    findInviteStub.resolves(AccountInvitationEntity.build({
      invitation_code: 'test_code',
      expiration_time: pastDate,
    }));
    await expect(accountService.validateInviteCode('test_code')).rejects.toThrow(noAccountInviteExistsError);
  });

  it('invite valid', async () => {
    let findInviteStub = validateSandbox.stub(AccountInvitationEntity, 'findOne');

    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + 1); // tomorrow

    const mockInvitation = AccountInvitationEntity.build({
      invitation_code: 'test_code',
      expiration_time: futureDate,
    });

    findInviteStub.resolves(mockInvitation);

    await expect(accountService.validateInviteCode('test_code')).resolves.toBe(mockInvitation);
  });
});

describe('acceptAccountInvite', () => {
  let acceptSandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    acceptSandbox.restore();
  });

  it('rejects expired invitations', async () => {
    let setupAccountStub = acceptSandbox.stub(accountService, '_setupAccount');
    let destroyStub = acceptSandbox.stub(AccountInvitationEntity, 'destroy').resolves();
    // Set up validateInviteCode to throw exception (expired or invalid)
    let validateStub = acceptSandbox.stub(accountService, 'validateInviteCode');
    validateStub.rejects(new noAccountInviteExistsError());

    await expect(accountService.acceptAccountInvite('test_code', 'test_password'))
      .rejects.toThrow(noAccountInviteExistsError);

    expect(setupAccountStub.called).toBe(false);
    expect(destroyStub.called).toBe(false);
  });

  it('accepts valid invitation and creates account', async () => {
    // Mock the invitation entity
    const mockInvitation = AccountInvitationEntity.build({
      email: 'test@example.com',
      invitation_code: 'test_code',
      calendar_id: null,
    });

    // Set up validateInviteCode to return the invitation (valid)
    let validateStub = acceptSandbox.stub(accountService, 'validateInviteCode');
    validateStub.resolves(mockInvitation);

    // Mock findAll to return this invitation (needed since acceptAccountInvite now retrieves all invitations)
    let findAllStub = acceptSandbox.stub(AccountInvitationEntity, 'findAll');
    findAllStub.resolves([mockInvitation]);

    // Mock destroy static method (for cleaning up all invitations)
    let destroyStub = acceptSandbox.stub(AccountInvitationEntity, 'destroy').resolves(1);

    // Mock account creation
    let setupAccountStub = acceptSandbox.stub(accountService, '_setupAccount');
    setupAccountStub.resolves({
      account: new Account('id', 'test@example.com', 'testme'),
      password_code: '',
    });

    const result = await accountService.acceptAccountInvite('test_code', 'test_password');

    expect(setupAccountStub.called).toBe(true);
    expect(destroyStub.called).toBe(true);
    expect(result).toBeTruthy();
  });

  it('accepts valid invitation with calendar_id and grants editor access', async () => {
    // Mock the invitation entity with a calendar_id
    const invitation = AccountInvitationEntity.build({
      invitation_code: 'test_code',
      email: 'test_email@example.com',
      calendar_id: 'test-calendar-id',
      invited_by: 'inviter-id',
    });

    // Set up validateInviteCode to return the invitation (valid)
    let validateStub = acceptSandbox.stub(accountService, 'validateInviteCode');
    validateStub.resolves(invitation);

    // Mock findAll to return this invitation
    let findAllStub = acceptSandbox.stub(AccountInvitationEntity, 'findAll');
    findAllStub.resolves([invitation]);

    // Mock destroy method
    let destroyStub = acceptSandbox.stub(AccountInvitationEntity, 'destroy').resolves();

    // Mock _setupAccount
    let setupAccountStub = acceptSandbox.stub(accountService, '_setupAccount');
    const testAccount = new Account('new-account-id', 'test_email@example.com', 'testme');
    setupAccountStub.resolves({
      account: testAccount,
      password_code: '',
    });

    // Mock getAccountById for the inviter
    let getAccountStub = acceptSandbox.stub(accountService, 'getAccountById');
    const inviterAccount = new Account('inviter-id', 'inviter@example.com', 'inviter');
    getAccountStub.withArgs('inviter-id').resolves(inviterAccount);

    // Mock CalendarInterface to verify it gets called
    const mockCalendarInterface = {
      grantEditAccess: acceptSandbox.stub().resolves(),
    };

    // Override the accountService to inject our mock CalendarInterface
    (accountService as any).calendarInterface = mockCalendarInterface;

    const result = await accountService.acceptAccountInvite('test_code', 'test_password');

    expect(setupAccountStub.called).toBe(true);
    expect(destroyStub.called).toBe(true);
    expect(result).toBeTruthy();
    expect(mockCalendarInterface.grantEditAccess.calledOnce).toBe(true);
    expect(mockCalendarInterface.grantEditAccess.calledWith(
      inviterAccount,
      'test-calendar-id',
      sinon.match({ id: testAccount.id }),
      { notify: 'email' },
    )).toBe(true);
  });

  it('accepts valid invitation without calendar_id and does not grant editor access', async () => {
    // Mock the invitation entity without calendar_id
    const invitation = AccountInvitationEntity.build({
      invitation_code: 'test_code',
      email: 'test_email@example.com',
      calendar_id: null,
    });

    // Set up validateInviteCode to return the invitation (valid)
    let validateStub = acceptSandbox.stub(accountService, 'validateInviteCode');
    validateStub.resolves(invitation);

    // Mock findAll to return this invitation
    let findAllStub = acceptSandbox.stub(AccountInvitationEntity, 'findAll');
    findAllStub.resolves([invitation]);

    // Mock destroy method
    let destroyStub = acceptSandbox.stub(AccountInvitationEntity, 'destroy').resolves();

    // Mock _setupAccount
    let setupAccountStub = acceptSandbox.stub(accountService, '_setupAccount');
    const testAccount = new Account('new-account-id', 'test_email@example.com', 'testme');
    setupAccountStub.resolves({
      account: testAccount,
      password_code: '',
    });

    // Mock CalendarInterface to verify it does NOT get called
    const mockCalendarInterface = {
      grantEditAccess: acceptSandbox.stub().resolves(),
    };

    // Override the accountService to inject our mock CalendarInterface
    (accountService as any).calendarInterface = mockCalendarInterface;

    const result = await accountService.acceptAccountInvite('test_code', 'test_password');

    expect(setupAccountStub.called).toBe(true);
    expect(destroyStub.called).toBe(true);
    expect(result).toBeTruthy();
    expect(mockCalendarInterface.grantEditAccess.called).toBe(false);
  });

  it('accepts invitation and grants access to multiple calendars for same email', async () => {
    // Mock the primary invitation entity with a calendar_id
    const primaryInvitation = AccountInvitationEntity.build({
      id: 'invitation-1',
      invitation_code: 'test_code',
      email: 'test_email@example.com',
      calendar_id: 'calendar-1',
      invited_by: 'inviter-1',
    });

    // Set up validateInviteCode to return the invitation (valid)
    let validateStub = acceptSandbox.stub(accountService, 'validateInviteCode');
    validateStub.resolves(primaryInvitation);

    // Mock findAll to return multiple invitations for the same email
    let findAllStub = acceptSandbox.stub(AccountInvitationEntity, 'findAll');
    const invitation2 = AccountInvitationEntity.build({
      id: 'invitation-2',
      email: 'test_email@example.com',
      calendar_id: 'calendar-2',
      invited_by: 'inviter-2',
    });
    const invitation3 = AccountInvitationEntity.build({
      id: 'invitation-3',
      email: 'test_email@example.com',
      calendar_id: null, // Non-calendar invitation
      invited_by: 'inviter-1',
    });
    findAllStub.resolves([primaryInvitation, invitation2, invitation3]);

    // Mock destroy method
    let destroyStub = acceptSandbox.stub(AccountInvitationEntity, 'destroy').resolves();

    // Mock _setupAccount
    let setupAccountStub = acceptSandbox.stub(accountService, '_setupAccount');
    const testAccount = new Account('new-account-id', 'test_email@example.com', 'testme');
    setupAccountStub.resolves({
      account: testAccount,
      password_code: '',
    });

    // Mock getAccountById for the inviters
    let getAccountStub = acceptSandbox.stub(accountService, 'getAccountById');
    const inviter1 = new Account('inviter-1', 'inviter1@example.com', 'inviter1');
    const inviter2 = new Account('inviter-2', 'inviter2@example.com', 'inviter2');
    getAccountStub.withArgs('inviter-1').resolves(inviter1);
    getAccountStub.withArgs('inviter-2').resolves(inviter2);

    // Mock CalendarInterface to verify it gets called for both calendars
    const mockCalendarInterface = {
      grantEditAccess: acceptSandbox.stub().resolves(),
    };

    // Override the accountService to inject our mock CalendarInterface
    (accountService as any).calendarInterface = mockCalendarInterface;

    const result = await accountService.acceptAccountInvite('test_code', 'test_password');

    expect(setupAccountStub.called).toBe(true);
    expect(destroyStub.called).toBe(true);
    expect(result).toBeTruthy();

    // Should be called twice for the two calendar invitations
    expect(mockCalendarInterface.grantEditAccess.calledTwice).toBe(true);
    expect(mockCalendarInterface.grantEditAccess.calledWith(
      inviter1,
      'calendar-1',
      sinon.match({ id: testAccount.id }),
      { notify: 'email' },
    )).toBe(true);
    expect(mockCalendarInterface.grantEditAccess.calledWith(
      inviter2,
      'calendar-2',
      sinon.match({ id: testAccount.id }),
      { notify: 'email' },
    )).toBe(true);

    // Every invitation is settled (two granted, one with no calendar), so all are removed
    expect(destroyStub.calledWith({
      where: { id: ['invitation-1', 'invitation-2', 'invitation-3'] },
    })).toBe(true);
  });
});

describe('acceptAccountApplication', () => {
  let acceptSandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    acceptSandbox.restore();
  });

  it('no application found', async () => {
    let findApplicationStub = acceptSandbox.stub(AccountApplicationEntity, 'findByPk');

    findApplicationStub.resolves(undefined);

    await expect(accountService.acceptAccountApplication('test_id')).rejects
      .toThrow(noAccountApplicationExistsError);
  });

  it('application found', async () => {
    let findApplicationStub = acceptSandbox.stub(AccountApplicationEntity, 'findByPk');
    let setupAccountStub = acceptSandbox.stub(accountService, '_setupAccount');
    let sendEmailStub = acceptSandbox.stub(emailInterface, 'sendEmailOrThrow');

    const application = AccountApplicationEntity.build({ email: 'test@example.com' });
    const destroyStub = acceptSandbox.stub(application, 'destroy').resolves();

    findApplicationStub.resolves(application);
    setupAccountStub.resolves({ account: new Account('id', 'testme', 'test@example.com'), password_code: 'test_code' });

    let account = await accountService.acceptAccountApplication('test_id');

    expect(sendEmailStub.called).toBe(true);
    expect(destroyStub.called).toBe(true);
    expect(account).toBeTruthy();
  });

  it('approves a rejected application', async () => {
    let findApplicationStub = acceptSandbox.stub(AccountApplicationEntity, 'findByPk');
    let setupAccountStub = acceptSandbox.stub(accountService, '_setupAccount');
    acceptSandbox.stub(emailInterface, 'sendEmailOrThrow');

    const application = AccountApplicationEntity.build({ email: 'test@example.com', status: 'rejected' });
    const destroyStub = acceptSandbox.stub(application, 'destroy').resolves();

    findApplicationStub.resolves(application);
    setupAccountStub.resolves({ account: new Account('id', 'testme', 'test@example.com'), password_code: 'test_code' });

    const account = await accountService.acceptAccountApplication('test_id');

    expect(account).toBeTruthy();
    expect(destroyStub.called).toBe(true);
  });

  it('refuses an application still pending confirmation', async () => {
    let findApplicationStub = acceptSandbox.stub(AccountApplicationEntity, 'findByPk');
    let setupAccountStub = acceptSandbox.stub(accountService, '_setupAccount');
    let sendEmailStub = acceptSandbox.stub(emailInterface, 'sendEmailOrThrow');

    const application = AccountApplicationEntity.build({ email: 'test@example.com', status: 'pending_confirmation' });
    const destroyStub = acceptSandbox.stub(application, 'destroy').resolves();
    const saveStub = acceptSandbox.stub(application, 'save').resolves();

    findApplicationStub.resolves(application);

    await expect(accountService.acceptAccountApplication('test_id')).rejects
      .toThrow(AccountApplicationNotConfirmedError);

    expect(setupAccountStub.called).toBe(false);
    expect(sendEmailStub.called).toBe(false);
    expect(destroyStub.called).toBe(false);
    expect(saveStub.called).toBe(false);
    expect(application.status).toBe('pending_confirmation');
  });
});

describe('rejectAccountApplication', () => {
  let rejectSandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    rejectSandbox.restore();
  });

  it('no application found', async () => {
    let findApplicationStub = rejectSandbox.stub(AccountApplicationEntity, 'findByPk');

    findApplicationStub.resolves(undefined);

    await expect(accountService.rejectAccountApplication('test_id')).rejects
      .toThrow(noAccountApplicationExistsError);
  });

  it('application rejected with notification', async () => {
    let findApplicationStub = rejectSandbox.stub(AccountApplicationEntity, 'findByPk');
    let sendEmailStub = rejectSandbox.stub(emailInterface, 'sendEmail');

    const application = AccountApplicationEntity.build({
      email: 'test@example.com',
      message: 'test message',
    });
    const saveStub = rejectSandbox.stub(application, 'save').resolves();

    findApplicationStub.resolves(application);

    await accountService.rejectAccountApplication('test_id', false);

    expect(sendEmailStub.called).toBe(true);
    expect(saveStub.called).toBe(true);
    expect(application.status).toBe('rejected');
  });

  it('application rejected silently (no email)', async () => {
    let findApplicationStub = rejectSandbox.stub(AccountApplicationEntity, 'findByPk');
    let sendEmailStub = rejectSandbox.stub(emailInterface, 'sendEmail');

    const application = AccountApplicationEntity.build({
      email: 'test@example.com',
      message: 'test message',
    });
    const saveStub = rejectSandbox.stub(application, 'save').resolves();

    findApplicationStub.resolves(application);

    await accountService.rejectAccountApplication('test_id', true);

    expect(sendEmailStub.called).toBe(false);
    expect(saveStub.called).toBe(true);
    expect(application.status).toBe('rejected');
  });

  it('rejecting a pending_confirmation application still rejects and emails once', async () => {
    let findApplicationStub = rejectSandbox.stub(AccountApplicationEntity, 'findByPk');
    let sendEmailStub = rejectSandbox.stub(emailInterface, 'sendEmail');

    const application = AccountApplicationEntity.build({
      email: 'test@example.com',
      status: 'pending_confirmation',
    });
    const saveStub = rejectSandbox.stub(application, 'save').resolves();

    findApplicationStub.resolves(application);

    await accountService.rejectAccountApplication('test_id', false);

    expect(sendEmailStub.calledOnce).toBe(true);
    expect(saveStub.calledOnce).toBe(true);
    expect(application.status).toBe('rejected');
  });

  it('rejecting an already-rejected application is a no-op', async () => {
    let findApplicationStub = rejectSandbox.stub(AccountApplicationEntity, 'findByPk');
    let sendEmailStub = rejectSandbox.stub(emailInterface, 'sendEmail');

    const application = AccountApplicationEntity.build({
      email: 'test@example.com',
      status: 'rejected',
    });
    const originalTimestamp = new Date('2026-01-01T00:00:00Z');
    application.status_timestamp = originalTimestamp;
    const saveStub = rejectSandbox.stub(application, 'save').resolves();

    findApplicationStub.resolves(application);

    await accountService.rejectAccountApplication('test_id', false);

    expect(sendEmailStub.called).toBe(false);
    expect(saveStub.called).toBe(false);
    expect(application.status_timestamp).toBe(originalTimestamp);
  });
});

describe('_setupAccount', () => {
  let setupSandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    setupSandbox.restore();
  });

  it('should fail to create an account with an existing email', async () => {
    let accountServiceStub = setupSandbox.stub(accountService, 'getAccountByEmail');

    accountServiceStub.resolves(new Account('id', 'testme', 'test@example.com'));

    await expect(accountService._setupAccount('test@example.com','test_password')).rejects
      .toThrow(AccountAlreadyExistsError);
  });

  it('should create an account without a password', async () => {

    let accountServiceStub = setupSandbox.stub(accountService, 'getAccountByEmail');
    let accountSaveStub = setupSandbox.stub(AccountEntity.prototype, 'save');
    let accountSecretsSaveStub = setupSandbox.stub(AccountSecretsEntity.prototype, 'save');
    let passwordCodeStub = setupSandbox.stub(accountService, 'generatePasswordResetCodeForAccount');

    passwordCodeStub.resolves('test_code');
    accountServiceStub.resolves(undefined);

    let accountInfo = await accountService._setupAccount('test@example.com');

    expect(accountInfo.account.email).toBe('test@example.com');
    expect(accountInfo.password_code).toBeTruthy();
    expect(accountSaveStub.called).toBe(true);
    expect(accountSecretsSaveStub.called).toBe(true);
  });

  it('should create an account with a password', async () => {

    let accountServiceStub = setupSandbox.stub(accountService, 'getAccountByEmail');
    let accountSaveStub = setupSandbox.stub(AccountEntity.prototype, 'save');
    let setPasswordStub = sinon.stub(accountService, 'setPassword');
    let accountSecretsSaveStub = setupSandbox.stub(AccountSecretsEntity.prototype, 'save');
    let passwordCodeStub = setupSandbox.stub(accountService, 'generatePasswordResetCodeForAccount');

    accountServiceStub.resolves(undefined);
    setPasswordStub.resolves(true);

    let accountInfo = await accountService._setupAccount('test@example.com','test_password');

    expect(accountInfo.account.email).toBe('test@example.com');
    expect(accountInfo.password_code).toBe('');
    expect(accountSaveStub.called).toBe(true);
    expect(passwordCodeStub.called).toBe(false);
    expect(accountSecretsSaveStub.called).toBe(true);
  });

  it('persists a normalized email when input has mixed case and whitespace', async () => {
    let accountServiceStub = setupSandbox.stub(accountService, 'getAccountByEmail');
    let buildSpy = setupSandbox.spy(AccountEntity, 'build');
    setupSandbox.stub(AccountEntity.prototype, 'save');
    setupSandbox.stub(AccountSecretsEntity.prototype, 'save');
    let passwordCodeStub = setupSandbox.stub(accountService, 'generatePasswordResetCodeForAccount');

    passwordCodeStub.resolves('test_code');
    accountServiceStub.resolves(undefined);

    let accountInfo = await accountService._setupAccount('  Test@Example.COM ');

    const buildArgs = buildSpy.firstCall.args[0] as Record<string, unknown>;
    expect(buildArgs.email).toBe('test@example.com');
    expect(accountInfo.account.email).toBe('test@example.com');
  });

});

describe('listInvitations', () => {

  let sandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;
  let findAndCountAllStub: sinon.SinonStub;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
    findAndCountAllStub = sandbox.stub(AccountInvitationEntity, 'findAndCountAll');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return all invitations when no filters provided', async () => {
    const mockInvitations = [
      {
        id: 'inv1',
        email: 'user1@test.com',
        invited_by: 'admin1',
        calendar_id: null,
        created_at: new Date('2025-10-01'),
        inviter: {
          toModel: () => ({ id: 'admin1', username: 'admin' }),
        },
        toModel: () => ({ id: 'inv1', email: 'user1@test.com' }),
      },
      {
        id: 'inv2',
        email: 'user2@test.com',
        invited_by: 'admin1',
        calendar_id: 'cal1',
        created_at: new Date('2025-09-30'),
        inviter: {
          toModel: () => ({ id: 'admin1', username: 'admin' }),
        },
        toModel: () => ({ id: 'inv2', email: 'user2@test.com' }),
      },
    ];

    findAndCountAllStub.resolves({ count: 2, rows: mockInvitations });

    const result = await accountService.listInvitations();

    expect(result.invitations).toHaveLength(2);
    expect(result.pagination.totalCount).toBe(2);
    expect(result.pagination.currentPage).toBe(1);
    expect(result.pagination.limit).toBe(50);
    expect(findAndCountAllStub.calledOnce).toBe(true);
    expect(findAndCountAllStub.firstCall.args[0]).toEqual({
      where: {},
      order: [['createdAt', 'DESC']],
      include: [{
        model: AccountEntity,
        as: 'inviter',
      }],
      limit: 50,
      offset: 0,
    });
  });

  it('should filter by inviterId when provided', async () => {
    const mockInvitations = [
      {
        id: 'inv1',
        email: 'user1@test.com',
        invited_by: 'user123',
        calendar_id: null,
        created_at: new Date('2025-10-01'),
        inviter: {
          toModel: () => ({ id: 'user123', username: 'user123' }),
        },
        toModel: () => ({ id: 'inv1', email: 'user1@test.com' }),
      },
    ];

    findAndCountAllStub.resolves({ count: 1, rows: mockInvitations });

    const result = await accountService.listInvitations(1, 50, 'user123');

    expect(result.invitations).toHaveLength(1);
    expect(result.pagination.totalCount).toBe(1);
    expect(findAndCountAllStub.calledOnce).toBe(true);
    expect(findAndCountAllStub.firstCall.args[0]).toEqual({
      where: { invited_by: 'user123' },
      order: [['createdAt', 'DESC']],
      include: [{
        model: AccountEntity,
        as: 'inviter',
      }],
      limit: 50,
      offset: 0,
    });
  });

  it('should filter by calendarId when provided', async () => {
    const mockInvitations = [
      {
        id: 'inv1',
        email: 'editor@test.com',
        invited_by: 'owner123',
        calendar_id: 'cal456',
        created_at: new Date('2025-10-01'),
        inviter: {
          toModel: () => ({ id: 'owner123', username: 'owner123' }),
        },
        toModel: () => ({ id: 'inv1', email: 'editor@test.com' }),
      },
    ];

    findAndCountAllStub.resolves({ count: 1, rows: mockInvitations });

    const result = await accountService.listInvitations(1, 50, undefined, 'cal456');

    expect(result.invitations).toHaveLength(1);
    expect(result.pagination.totalCount).toBe(1);
    expect(findAndCountAllStub.calledOnce).toBe(true);
    expect(findAndCountAllStub.firstCall.args[0]).toEqual({
      where: { calendar_id: 'cal456' },
      order: [['createdAt', 'DESC']],
      include: [{
        model: AccountEntity,
        as: 'inviter',
      }],
      limit: 50,
      offset: 0,
    });
  });

  it('should filter by both inviterId and calendarId when both provided', async () => {
    const mockInvitations = [
      {
        id: 'inv1',
        email: 'editor@test.com',
        invited_by: 'owner123',
        calendar_id: 'cal456',
        created_at: new Date('2025-10-01'),
        inviter: {
          toModel: () => ({ id: 'owner123', username: 'owner123' }),
        },
        toModel: () => ({ id: 'inv1', email: 'editor@test.com' }),
      },
    ];

    findAndCountAllStub.resolves({ count: 1, rows: mockInvitations });

    const result = await accountService.listInvitations(1, 50, 'owner123', 'cal456');

    expect(result.invitations).toHaveLength(1);
    expect(result.pagination.totalCount).toBe(1);
    expect(findAndCountAllStub.calledOnce).toBe(true);
    expect(findAndCountAllStub.firstCall.args[0]).toEqual({
      where: {
        invited_by: 'owner123',
        calendar_id: 'cal456',
      },
      order: [['createdAt', 'DESC']],
      include: [{
        model: AccountEntity,
        as: 'inviter',
      }],
      limit: 50,
      offset: 0,
    });
  });

  it('should order results by created_at DESC', async () => {
    const mockInvitations = [
      {
        id: 'inv1',
        email: 'user1@test.com',
        invited_by: 'admin1',
        calendar_id: null,
        created_at: new Date('2025-10-01'),
        inviter: {
          toModel: () => ({ id: 'admin1', username: 'admin' }),
        },
        toModel: () => ({ id: 'inv1', email: 'user1@test.com' }),
      },
      {
        id: 'inv2',
        email: 'user2@test.com',
        invited_by: 'admin1',
        calendar_id: null,
        created_at: new Date('2025-09-30'),
        inviter: {
          toModel: () => ({ id: 'admin1', username: 'admin' }),
        },
        toModel: () => ({ id: 'inv2', email: 'user2@test.com' }),
      },
    ];

    findAndCountAllStub.resolves({ count: 2, rows: mockInvitations });

    await accountService.listInvitations();

    const callArgs = findAndCountAllStub.firstCall.args[0];
    expect(callArgs.order).toEqual([['createdAt', 'DESC']]);
  });

  it('should include inviter relation', async () => {
    findAndCountAllStub.resolves({ count: 0, rows: [] });

    await accountService.listInvitations();

    const callArgs = findAndCountAllStub.firstCall.args[0];
    expect(callArgs.include).toEqual([{
      model: AccountEntity,
      as: 'inviter',
    }]);
  });

  it('should return empty array when no invitations found', async () => {
    findAndCountAllStub.resolves({ count: 0, rows: [] });

    const result = await accountService.listInvitations();

    expect(result.invitations).toEqual([]);
    expect(result.invitations).toHaveLength(0);
    expect(result.pagination.totalCount).toBe(0);
  });

});

describe('updateProfile', () => {
  let sandbox = sinon.createSandbox();
  let accountService: AccountService;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should update display name successfully', async () => {
    const testAccount = new Account('user-id', 'testuser', 'test@example.com');
    const mockEntity = {
      id: 'user-id',
      username: 'testuser',
      email: 'test@example.com',
      display_name: null,
      save: sandbox.stub().resolves(),
      toModel: () => {
        const account = new Account('user-id', 'testuser', 'test@example.com');
        account.displayName = 'New Display Name';
        return account;
      },
    } as any;

    const findByPkStub = sandbox.stub(AccountEntity, 'findByPk');
    findByPkStub.resolves(mockEntity);

    const result = await accountService.updateProfile(testAccount, 'New Display Name');

    expect(findByPkStub.calledWith('user-id')).toBe(true);
    expect(mockEntity.display_name).toBe('New Display Name');
    expect(mockEntity.save.called).toBe(true);
    expect(result.displayName).toBe('New Display Name');
  });

  it('should allow clearing display name with null', async () => {
    const testAccount = new Account('user-id', 'testuser', 'test@example.com');
    testAccount.displayName = 'Current Name';
    const mockEntity = {
      id: 'user-id',
      username: 'testuser',
      email: 'test@example.com',
      display_name: 'Current Name',
      save: sandbox.stub().resolves(),
      toModel: () => {
        const account = new Account('user-id', 'testuser', 'test@example.com');
        account.displayName = null;
        return account;
      },
    } as any;

    const findByPkStub = sandbox.stub(AccountEntity, 'findByPk');
    findByPkStub.resolves(mockEntity);

    const result = await accountService.updateProfile(testAccount, null);

    expect(findByPkStub.calledWith('user-id')).toBe(true);
    expect(mockEntity.display_name).toBe(null);
    expect(mockEntity.save.called).toBe(true);
    expect(result.displayName).toBe(null);
  });

  it('should throw error if account not found', async () => {
    const testAccount = new Account('non-existent-id', 'testuser', 'test@example.com');

    const findByPkStub = sandbox.stub(AccountEntity, 'findByPk');
    findByPkStub.resolves(null);

    await expect(accountService.updateProfile(testAccount, 'New Name')).rejects
      .toThrow('Account not found');

    expect(findByPkStub.calledWith('non-existent-id')).toBe(true);
  });

  it('should handle empty string display name', async () => {
    const testAccount = new Account('user-id', 'testuser', 'test@example.com');
    const mockEntity = {
      id: 'user-id',
      username: 'testuser',
      email: 'test@example.com',
      display_name: null,
      save: sandbox.stub().resolves(),
      toModel: () => {
        const account = new Account('user-id', 'testuser', 'test@example.com');
        account.displayName = '';
        return account;
      },
    } as any;

    const findByPkStub = sandbox.stub(AccountEntity, 'findByPk');
    findByPkStub.resolves(mockEntity);

    const result = await accountService.updateProfile(testAccount, '');

    expect(findByPkStub.calledWith('user-id')).toBe(true);
    expect(mockEntity.display_name).toBe('');
    expect(mockEntity.save.called).toBe(true);
    expect(result.displayName).toBe('');
  });

  it('should update display name when one already exists', async () => {
    const testAccount = new Account('user-id', 'testuser', 'test@example.com');
    testAccount.displayName = 'Old Name';
    const mockEntity = {
      id: 'user-id',
      username: 'testuser',
      email: 'test@example.com',
      display_name: 'Old Name',
      save: sandbox.stub().resolves(),
      toModel: () => {
        const account = new Account('user-id', 'testuser', 'test@example.com');
        account.displayName = 'Updated Name';
        return account;
      },
    } as any;

    const findByPkStub = sandbox.stub(AccountEntity, 'findByPk');
    findByPkStub.resolves(mockEntity);

    const result = await accountService.updateProfile(testAccount, 'Updated Name');

    expect(findByPkStub.calledWith('user-id')).toBe(true);
    expect(mockEntity.display_name).toBe('Updated Name');
    expect(mockEntity.save.called).toBe(true);
    expect(result.displayName).toBe('Updated Name');
  });

  it('should persist display name to database', async () => {
    const testAccount = new Account('user-id', 'testuser', 'test@example.com');
    const saveStub = sandbox.stub();
    const mockEntity = {
      id: 'user-id',
      username: 'testuser',
      email: 'test@example.com',
      display_name: null,
      save: saveStub,
      toModel: () => {
        const account = new Account('user-id', 'testuser', 'test@example.com');
        account.displayName = 'Persisted Name';
        return account;
      },
    } as any;

    const findByPkStub = sandbox.stub(AccountEntity, 'findByPk');
    findByPkStub.resolves(mockEntity);

    await accountService.updateProfile(testAccount, 'Persisted Name');

    expect(saveStub.calledOnce).toBe(true);
    expect(mockEntity.display_name).toBe('Persisted Name');
  });

  it('should throw ValidationError for an invalid language code', async () => {
    const testAccount = new Account('user-id', 'testuser', 'test@example.com');

    await expect(accountService.updateProfile(testAccount, 'Name', 'xx'))
      .rejects.toThrow(ValidationError);
  });

  it('should update language when a valid language code is provided', async () => {
    const testAccount = new Account('user-id', 'testuser', 'test@example.com');
    const mockEntity = {
      id: 'user-id',
      username: 'testuser',
      email: 'test@example.com',
      display_name: null,
      language: 'en',
      save: sandbox.stub().resolves(),
      toModel: () => {
        const account = new Account('user-id', 'testuser', 'test@example.com');
        account.language = 'es';
        return account;
      },
    } as any;

    const findByPkStub = sandbox.stub(AccountEntity, 'findByPk');
    findByPkStub.resolves(mockEntity);

    const result = await accountService.updateProfile(testAccount, 'Name', 'es');

    expect(mockEntity.language).toBe('es');
    expect(mockEntity.save.called).toBe(true);
    expect(result.language).toBe('es');
  });

  it('should not update language when language is not provided', async () => {
    const testAccount = new Account('user-id', 'testuser', 'test@example.com');
    const mockEntity = {
      id: 'user-id',
      username: 'testuser',
      email: 'test@example.com',
      display_name: null,
      language: 'en',
      save: sandbox.stub().resolves(),
      toModel: () => {
        const account = new Account('user-id', 'testuser', 'test@example.com');
        account.language = 'en';
        return account;
      },
    } as any;

    const findByPkStub = sandbox.stub(AccountEntity, 'findByPk');
    findByPkStub.resolves(mockEntity);

    await accountService.updateProfile(testAccount, 'Name');

    // language should remain unchanged
    expect(mockEntity.language).toBe('en');
    expect(mockEntity.save.called).toBe(true);
  });
});

describe('listAccounts', () => {

  let sandbox = sinon.createSandbox();
  let accountService: AccountService;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('normalizes a mixed-case search term so it matches lowercased stored emails', async () => {
    const storedEmail = 'mixed@example.com';
    const mockEntity = {
      id: 'user-id',
      toModel: () => new Account('user-id', 'mixeduser', storedEmail),
    } as any;

    const countStub = sandbox.stub(AccountEntity, 'count').resolves(1);
    const findAllStub = sandbox.stub(AccountEntity, 'findAll').resolves([mockEntity]);
    sandbox.stub(AccountRoleEntity, 'findAll').resolves([]);

    const result = await accountService.listAccounts(1, 50, 'Mixed@Example.COM');

    // The LIKE clause sent to the database is lowercased, so it matches the stored value
    const countWhere = countStub.firstCall.args[0]?.where as Record<string | symbol, any>;
    expect(countWhere.email[Op.like]).toBe('%mixed@example.com%');

    const findAllWhere = findAllStub.firstCall.args[0]?.where as Record<string | symbol, any>;
    expect(findAllWhere.email[Op.like]).toBe('%mixed@example.com%');

    // The matching account is returned with its lowercased stored email
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0].email).toBe(storedEmail);
  });
});

describe('accountIsAdmin', () => {

  let sandbox = sinon.createSandbox();
  let accountService: AccountService;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const emailInterface = new EmailInterface();
    accountService = new AccountService(eventBus, configurationInterface, setupInterface, emailInterface);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('returns true when the account holds the admin role', async () => {
    const findOneStub = sandbox.stub(AccountRoleEntity, 'findOne').resolves({
      account_id: 'admin-id',
      role: 'admin',
    } as any);

    const isAdmin = await accountService.accountIsAdmin('admin-id');

    expect(isAdmin).toBe(true);
    expect(findOneStub.firstCall.args[0]?.where).toEqual({ account_id: 'admin-id', role: 'admin' });
  });

  it('returns false when the account has no admin role row', async () => {
    sandbox.stub(AccountRoleEntity, 'findOne').resolves(null);

    const isAdmin = await accountService.accountIsAdmin('regular-id');

    expect(isAdmin).toBe(false);
  });
});


describe('sendNewAccountInvite', () => {
  const sandbox = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;
  let sendEmail: sinon.SinonStub;
  let getAllSettings: sinon.SinonStub;
  let getCalendar: sinon.SinonStub;

  const inviteEntity = (calendarId?: string) => {
    const inviter = AccountEntity.build({ id: 'inviter-id', username: '', email: 'secret-inviter@example.com' });
    const entity = AccountInvitationEntity.build({
      id: 'invite-id',
      email: 'invitee@example.com',
      invited_by: 'inviter-id',
      message: 'hello',
      invitation_code: 'code-123',
      calendar_id: calendarId,
    });
    entity.inviter = inviter;
    return entity;
  };

  const inviterAccount = (username: string, displayName: string | null) => {
    const account = new Account('inviter-id', username, 'secret-inviter@example.com');
    account.displayName = displayName;
    return account;
  };

  beforeEach(() => {
    emailInterface = new EmailInterface();
    accountService = new AccountService(new EventEmitter(), new ConfigurationInterface(), new SetupInterface(), emailInterface);
    sendEmail = sandbox.stub(emailInterface, 'sendEmailOrThrow').resolves();
    getAllSettings = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings').resolves({ siteTitle: 'Riverside Events' });
    getCalendar = sandbox.stub().resolves(undefined);
    accountService.setCalendarInterface({ getCalendar } as any);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('names the instance title in the subject', async () => {
    await accountService.sendNewAccountInvite(inviterAccount('dana', 'Dana'), inviteEntity());

    expect(sendEmail.firstCall.args[0].subject).toContain('Riverside Events');
  });

  it('falls back to the configured domain when the instance title is empty', async () => {
    getAllSettings.resolves({ siteTitle: '' });
    await accountService.sendNewAccountInvite(inviterAccount('dana', 'Dana'), inviteEntity());

    expect(sendEmail.firstCall.args[0].subject).toContain(config.get<string>('domain'));
  });

  it.each([
    { username: 'dana_u', displayName: ' Dana Organizer ', expected: 'Dana Organizer' },
    { username: 'dana_u', displayName: '   ', expected: 'dana_u' },
    { username: 'dana_u', displayName: null, expected: 'dana_u' },
  ])('names the inviter by display name, then username ($displayName / $username)', async ({ username, displayName, expected }) => {
    await accountService.sendNewAccountInvite(inviterAccount(username, displayName), inviteEntity());

    const mail = sendEmail.firstCall.args[0];
    expect(mail.textMessage).toContain(expected);
    expect(mail.htmlMessage).toContain(expected);
  });

  it('uses the no-inviter copy and never the inviter email address', async () => {
    await accountService.sendNewAccountInvite(inviterAccount('', null), inviteEntity());

    const mail = sendEmail.firstCall.args[0];
    expect(mail.textMessage).toContain('You have been invited to create an account');
    for (const part of [mail.subject, mail.textMessage, mail.htmlMessage]) {
      expect(part).not.toContain('secret-inviter@example.com');
    }
  });

  it('resends an editor invitation as the editor email', async () => {
    const calendar = new Calendar('calendar-id', 'town_hall');
    calendar.addContent(new CalendarContent('en', 'Town Hall'));
    getCalendar.resolves(calendar);
    const entity = inviteEntity('calendar-id');
    sandbox.stub(AccountInvitationEntity, 'findByPk').resolves(entity);
    sandbox.stub(accountService, 'getAccountByEmail').resolves(undefined);
    sandbox.stub(entity, 'save').resolves(entity);

    await accountService.resendInvite('invite-id');

    expect(getCalendar.calledWith('calendar-id')).toBe(true);
    expect(sendEmail.firstCall.args[0].subject).toContain('Town Hall');
  });

  it('only throws on a refused send, leaving the invitation to the caller', async () => {
    sendEmail.rejects(new EmailNotSentError());
    const save = sandbox.stub(AccountInvitationEntity.prototype, 'save');
    const destroy = sandbox.stub(AccountInvitationEntity.prototype, 'destroy');

    await expect(accountService.sendNewAccountInvite(inviterAccount('dana', 'Dana'), inviteEntity()))
      .rejects.toThrow(EmailNotSentError);

    expect(save.called).toBe(false);
    expect(destroy.called).toBe(false);
  });
});

describe('undo after a refused account email', () => {
  const sandbox = sinon.createSandbox();
  const email = 'person@example.com';
  let accountService: AccountService;
  let getAllSettings: sinon.SinonStub;
  let logLines: string[];
  let restoreLogger: () => void;

  // A database error as the driver raises it, quoting the address.
  const undoFailure = () => new DatabaseError(Object.assign(
    new Error(`delete failed for ${email}`),
    { sql: `DELETE ... '${email}'`, parameters: [email] },
  ));

  const expectUndoLogged = (id: string) => {
    const written = logLines.join('');
    expect(written).toContain(id);
    expect(written).not.toContain(email);
  };

  beforeEach(() => {
    const emailInterface = new EmailInterface();
    accountService = new AccountService(new EventEmitter(), new ConfigurationInterface(), new SetupInterface(), emailInterface);
    sandbox.stub(emailInterface, 'sendEmailOrThrow').rejects(new EmailNotSentError());
    getAllSettings = sandbox.stub(ConfigurationInterface.prototype, 'getAllSettings').resolves({ registrationMode: 'open' });
    sandbox.stub(accountService, '_setupAccount').resolves({
      account: new Account('new-account-id', '', email),
      password_code: 'code',
    });

    // The logger is silent under test: capture what pino would write, so the
    // serialized error is covered and not only the call arguments.
    logLines = [];
    const loggerState = logger as any;
    const originalStream = loggerState[pino.symbols.streamSym];
    const originalLevel = logger.level;
    loggerState[pino.symbols.streamSym] = { write: (line: string) => { logLines.push(line); } };
    logger.level = 'error';
    restoreLogger = () => {
      loggerState[pino.symbols.streamSym] = originalStream;
      logger.level = originalLevel;
    };
  });

  afterEach(() => {
    restoreLogger();
    sandbox.restore();
  });

  it('registration: reports the refusal and logs the failed undo by account id', async () => {
    const destroySecrets = sandbox.stub(AccountSecretsEntity, 'destroy').rejects(undoFailure());

    await expect(accountService.registerNewAccount(email)).rejects.toThrow(EmailNotSentError);

    expect(destroySecrets.calledOnce).toBe(true);
    expectUndoLogged('new-account-id');
  });

  it('approval: reports the refusal, logs the failed undo by account id and keeps the application', async () => {
    const application = AccountApplicationEntity.build({ id: 'app-id', email, status: 'pending' });
    const destroyApplication = sandbox.stub(application, 'destroy').resolves();
    sandbox.stub(AccountApplicationEntity, 'findByPk').resolves(application);
    const destroySecrets = sandbox.stub(AccountSecretsEntity, 'destroy').rejects(undoFailure());

    await expect(accountService.acceptAccountApplication('app-id')).rejects.toThrow(EmailNotSentError);

    expect(destroySecrets.calledOnce).toBe(true);
    expectUndoLogged('new-account-id');
    expect(destroyApplication.called).toBe(false);
  });

  it('invitation: reports the refusal and logs the failed undo by invitation id', async () => {
    getAllSettings.resolves({ registrationMode: 'invitation' });
    sandbox.stub(accountService, 'getAccountByEmail').resolves(undefined);
    sandbox.stub(AccountInvitationEntity, 'findOne').resolves(null);
    const save = sandbox.stub(AccountInvitationEntity.prototype, 'save').resolves();
    sandbox.stub(AccountInvitationEntity.prototype, 'destroy').rejects(undoFailure());

    await expect(accountService.inviteNewAccount(new Account('inviter-id', 'dana', 'dana@pavillion.dev'), email, 'join'))
      .rejects.toThrow(EmailNotSentError);

    expectUndoLogged((save.firstCall.thisValue as AccountInvitationEntity).id);
  });

  it('resend: reports the refusal and logs the failed undo by invitation id', async () => {
    const invitation = AccountInvitationEntity.build({ id: 'invite-id', email, invited_by: 'inviter-id', invitation_code: 'code' });
    invitation.inviter = AccountEntity.build({ id: 'inviter-id', username: 'dana', email: 'dana@pavillion.dev' });
    sandbox.stub(AccountInvitationEntity, 'findByPk').resolves(invitation);
    sandbox.stub(accountService, 'getAccountByEmail').resolves(undefined);
    const save = sandbox.stub(invitation, 'save');
    save.onFirstCall().resolves(invitation);
    save.onSecondCall().rejects(undoFailure());

    await expect(accountService.resendInvite('invite-id')).rejects.toThrow(EmailNotSentError);

    expectUndoLogged('invite-id');
  });
});

describe('account-less email language', () => {
  const sb = sinon.createSandbox();
  let accountService: AccountService;
  let emailInterface: EmailInterface;
  let defaultLanguage: sinon.SinonStub;

  const SUBJECTS = {
    en: {
      invitation: "You're invited to join",
      confirmation: 'Confirm your email address',
      acknowledgment: 'Account Application Received',
      rejection: 'Regarding Your Account Application',
    },
    es: {
      invitation: 'Invitación para unirte a',
      confirmation: 'Confirma tu dirección de correo electrónico',
      acknowledgment: 'Solicitud de cuenta recibida',
      rejection: 'Sobre tu solicitud de cuenta',
    },
  };

  const pendingApplication = (status: string, token?: string) => AccountApplicationEntity.build({
    id: 'app-id',
    email: 'applicant@example.com',
    message: 'hi',
    status,
    status_timestamp: new Date(),
    confirmation_token: token ?? null,
    confirmation_token_expiration: token ? new Date(Date.now() + 60 * 60 * 1000) : null,
  });

  beforeEach(() => {
    emailInterface = new EmailInterface();
    accountService = new AccountService(new EventEmitter(), new ConfigurationInterface(), new SetupInterface(), emailInterface);
    defaultLanguage = sb.stub(ConfigurationInterface.prototype, 'getDefaultLanguage');
    sb.stub(ConfigurationInterface.prototype, 'getAllSettings').resolves({ registrationMode: 'apply' });
    sb.stub(accountService, 'getAccountByEmail').resolves(undefined);
  });

  afterEach(() => {
    sb.restore();
  });

  for (const lang of ['es', 'en'] as const) {
    describe(`instance default language ${lang}`, () => {
      let emailStub: sinon.SinonStub;

      beforeEach(() => {
        defaultLanguage.resolves(lang);
        emailStub = sb.stub(emailInterface, 'sendEmail').resolves();
      });

      it('invitation', async () => {
        const inviteStub = sb.stub(emailInterface, 'sendEmailOrThrow').resolves();
        const invitation = AccountInvitationEntity.build({ id: 'i', email: 'invitee@example.com', invitation_code: 'c' });
        const inviter = new Account('a', 'admin', 'admin@pavillion.dev');
        sb.stub(invitation, 'toModel').returns(new AccountInvitation('i', 'invitee@example.com', inviter));
        await accountService.sendNewAccountInvite(inviter, invitation);
        expect(inviteStub.firstCall.args[0].subject).toContain(SUBJECTS[lang].invitation);
      });

      it('new application confirmation', async () => {
        sb.stub(AccountApplicationEntity, 'findOne').resolves(undefined);
        sb.stub(AccountApplicationEntity.prototype, 'save').resolves();
        await accountService.applyForNewAccount('new@example.com', 'hi');
        expect(emailStub.firstCall.args[0].subject).toBe(SUBJECTS[lang].confirmation);
      });

      it('resend confirmation', async () => {
        const existing = pendingApplication('pending_confirmation', 'b'.repeat(32));
        sb.stub(existing, 'save').resolves();
        sb.stub(AccountApplicationEntity, 'findOne').resolves(existing);
        await accountService.applyForNewAccount('applicant@example.com', 'hi');
        expect(emailStub.firstCall.args[0].subject).toBe(SUBJECTS[lang].confirmation);
      });

      it('duplicate acknowledgment', async () => {
        const existing = pendingApplication('pending');
        sb.stub(existing, 'save').resolves();
        sb.stub(AccountApplicationEntity, 'findOne').resolves(existing);
        await accountService.applyForNewAccount('applicant@example.com', 'hi');
        expect(emailStub.firstCall.args[0].subject).toBe(SUBJECTS[lang].acknowledgment);
      });

      it('post-confirm acknowledgment', async () => {
        const token = 'c'.repeat(32);
        sb.stub(AccountApplicationEntity, 'findOne').resolves(pendingApplication('pending_confirmation', token));
        sb.stub(AccountApplicationEntity, 'update').resolves([1] as unknown as [number]);
        await accountService.confirmAccountApplication(token);
        expect(emailStub.firstCall.args[0].subject).toBe(SUBJECTS[lang].acknowledgment);
      });

      it('non-silent rejection', async () => {
        const application = pendingApplication('pending');
        sb.stub(application, 'save').resolves();
        sb.stub(AccountApplicationEntity, 'findByPk').resolves(application);
        await accountService.rejectAccountApplication('app-id', false);
        expect(emailStub.firstCall.args[0].subject).toBe(SUBJECTS[lang].rejection);
      });
    });
  }
});
