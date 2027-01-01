import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// Mock the ip-validation module so tests can control SSRF validation behaviour
// without performing real DNS lookups. Defaults to resolving safely (no throw).
vi.mock('@/server/common/helper/ip-validation', () => ({
  validateUrlNotPrivate: vi.fn().mockResolvedValue(true),
  isPrivateIP: vi.fn().mockReturnValue(false),
}));
import { validateUrlNotPrivate } from '@/server/common/helper/ip-validation';

import { v4 as uuidv4 } from 'uuid';
import sinon from 'sinon';
import axios from 'axios';

import db from '@/server/common/entity/db';
import CalendarService from '@/server/calendar/service/calendar';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { AccountEntity } from '@/server/common/entity/account';
import { CalendarMemberEntity } from '@/server/calendar/entity/calendar_member';
import { UserActorEntity } from '@/server/activitypub/entity/user_actor';
import { Account } from '@/common/model/account';
import AccountsInterface from '@/server/accounts/interface';
import type ActivityPubInterface from '@/server/activitypub/interface';
import { EventEmitter } from 'events';

/**
 * Creates a mock ActivityPubInterface that delegates user actor lookups
 * to the real UserActorEntity database. This allows integration-style tests
 * to create DB rows directly while the service uses interface-based calls.
 *
 * `sendEditorInvite` and `sendEditorRevoke` are sinon stubs so editor
 * grant/revoke tests can assert that the calendar service hands off the
 * typed (calendar, remoteUserActor) / (calendar, actorUri) pairs to the AP
 * domain. Activity construction itself lives in the AP domain
 * (FederationPublisher) and is exercised by federation-side tests.
 */
function createMockActivityPubInterface(
  sendEditorInviteStub: sinon.SinonStub,
  sendEditorRevokeStub: sinon.SinonStub,
): Partial<ActivityPubInterface> {
  return {
    async findUserActorByUri(actorUri: string) {
      const entity = await UserActorEntity.findOne({ where: { actor_uri: actorUri } });
      if (!entity) return null;
      return { id: entity.id, actorUri: entity.actor_uri };
    },
    async findOrCreateRemoteUserActor(actorUri: string, preferredUsername: string, domain: string, publicKey?: string) {
      const [entity] = await UserActorEntity.findOrCreate({
        where: { actor_uri: actorUri },
        defaults: {
          id: uuidv4(),
          actor_type: 'remote',
          account_id: null,
          actor_uri: actorUri,
          remote_username: preferredUsername,
          remote_domain: domain,
          public_key: publicKey || null,
          private_key: null,
        },
      });
      return { id: entity.id };
    },
    sendEditorInvite: sendEditorInviteStub as unknown as ActivityPubInterface['sendEditorInvite'],
    sendEditorRevoke: sendEditorRevokeStub as unknown as ActivityPubInterface['sendEditorRevoke'],
  };
}

/**
 * Tests for remote (federated) editor functionality in CalendarService.
 *
 * Note: The test config has domain "pavillion.dev", so federated emails
 * must use a different domain like "beta.federation.local" to be detected
 * as federated.
 */
describe('CalendarService.grantEditAccessByEmail - Remote Editors', () => {
  let sandbox: sinon.SinonSandbox;
  let service: CalendarService;
  let mockAccountsInterface: Partial<AccountsInterface>;
  let sendEditorInviteStub: sinon.SinonStub;
  let sendEditorRevokeStub: sinon.SinonStub;
  let testAccountId: string;
  let testCalendarId: string;
  let testAccount: Account;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    sendEditorInviteStub = sandbox.stub().resolves();
    sendEditorRevokeStub = sandbox.stub().resolves();
    await db.sync({ force: true });

    // Create test account
    testAccountId = uuidv4();
    await AccountEntity.create({
      id: testAccountId,
      email: 'owner@pavillion.dev',
      is_activated: true,
    });
    testAccount = new Account(testAccountId, 'owner@pavillion.dev');

    // Create test calendar
    testCalendarId = uuidv4();
    await CalendarEntity.create({
      id: testCalendarId,
      account_id: testAccountId,
      url_name: 'test_calendar',
      languages: 'en',
    });

    // Create CalendarMemberEntity owner row (needed for isCalendarOwner reads)
    await CalendarMemberEntity.create({
      id: uuidv4(),
      calendar_id: testCalendarId,
      account_id: testAccountId,
      role: 'owner',
      granted_by: null,
    });

    // Mock accounts interface
    mockAccountsInterface = {
      getAccountByEmail: sandbox.stub().resolves(null),
      inviteNewAccount: sandbox.stub().resolves({ id: 'invitation-123' }),
    };

    service = new CalendarService(
      mockAccountsInterface as AccountsInterface,
      new EventEmitter(),
    );

    // Wire up mock ActivityPub interface for user actor lookups
    service.setActivityPubInterface(
      createMockActivityPubInterface(sendEditorInviteStub, sendEditorRevokeStub) as ActivityPubInterface,
    );
  });

  afterEach(async () => {
    sandbox.restore();
    await CalendarMemberEntity.destroy({ where: {}, force: true });
    await UserActorEntity.destroy({ where: {}, force: true });
    await CalendarEntity.destroy({ where: {}, force: true });
    await AccountEntity.destroy({ where: {}, force: true });
  });

  describe('parseFederatedEmail (via integration)', () => {
    it('should detect federated email format for .local domains', async () => {
      // Mock WebFinger and Person actor responses
      const axiosStub = sandbox.stub(axios, 'get');

      // WebFinger lookup
      axiosStub.onFirstCall().resolves({
        data: {
          subject: 'acct:@Admin@beta.federation.local',
          links: [
            {
              rel: 'self',
              type: 'application/activity+json',
              href: 'https://beta.federation.local/users/Admin',
            },
          ],
        },
      });

      // Person actor fetch
      axiosStub.onSecondCall().resolves({
        data: {
          type: 'Person',
          preferredUsername: 'Admin',
          inbox: 'https://beta.federation.local/users/Admin/inbox',
          publicKey: {
            publicKeyPem: '-----BEGIN PUBLIC KEY-----...',
          },
        },
      });

      // Federated email (beta.federation.local is different from pavillion.dev)
      const result = await service.grantEditAccessByEmail(
        testAccount,
        testCalendarId,
        'Admin@beta.federation.local',
      );

      expect(result.type).toBe('remote_editor');
      expect((result.data as any).actorUri).toBe('https://beta.federation.local/users/Admin');
    });

    it('should not treat standard email domains as federated', async () => {
      // Standard email should fall through to invitation
      const result = await service.grantEditAccessByEmail(
        testAccount,
        testCalendarId,
        'newuser@gmail.com',
      );

      expect(result.type).toBe('invitation');
      expect((mockAccountsInterface.inviteNewAccount as sinon.SinonStub).calledOnce).toBe(true);
    });

    it('stores only the inviter message on an editor invitation', async () => {
      await service.grantEditAccessByEmail(testAccount, testCalendarId, 'newuser@gmail.com', 'See you there');
      const stub = mockAccountsInterface.inviteNewAccount as sinon.SinonStub;
      expect(stub.firstCall.args[2]).toBe('See you there');
    });

    it('stores an empty message when the inviter wrote none', async () => {
      await service.grantEditAccessByEmail(testAccount, testCalendarId, 'newuser@gmail.com');
      const stub = mockAccountsInterface.inviteNewAccount as sinon.SinonStub;
      expect(stub.firstCall.args[2]).toBe('');
    });

    it('should not treat local domain as federated', async () => {
      // Email on local domain should fall through to invitation (user not found locally)
      const result = await service.grantEditAccessByEmail(
        testAccount,
        testCalendarId,
        'newuser@pavillion.dev',
      );

      expect(result.type).toBe('invitation');
    });
  });

  describe('grantRemoteEditorAccess', () => {
    it('should grant remote editor access via WebFinger lookup', async () => {
      // Mock WebFinger response
      const axiosStub = sandbox.stub(axios, 'get');

      // WebFinger lookup
      axiosStub.onFirstCall().resolves({
        data: {
          subject: 'acct:@Admin@beta.federation.local',
          links: [
            {
              rel: 'self',
              type: 'application/activity+json',
              href: 'https://beta.federation.local/users/Admin',
            },
          ],
        },
      });

      // Person actor fetch
      axiosStub.onSecondCall().resolves({
        data: {
          type: 'Person',
          preferredUsername: 'Admin',
          inbox: 'https://beta.federation.local/users/Admin/inbox',
          publicKey: {
            publicKeyPem: '-----BEGIN PUBLIC KEY-----...',
          },
        },
      });

      const result = await service.grantEditAccessByEmail(
        testAccount,
        testCalendarId,
        'Admin@beta.federation.local',
      );

      expect(result.type).toBe('remote_editor');
      expect((result.data as any).actorUri).toBe('https://beta.federation.local/users/Admin');
      expect(axiosStub.secondCall.args[1]?.headers).toEqual({
        'Accept': 'application/activity+json',
        'User-Agent': 'Pavillion ActivityPub Server',
      });

      // Verify UserActorEntity was created
      const userActor = await UserActorEntity.findOne({
        where: { actor_uri: 'https://beta.federation.local/users/Admin' },
      });
      expect(userActor).not.toBeNull();
      expect(userActor?.remote_username).toBe('Admin');
      expect(userActor?.remote_domain).toBe('beta.federation.local');

      // Verify CalendarMemberEntity was created with user_actor_id
      const membership = await CalendarMemberEntity.findOne({
        where: {
          calendar_id: testCalendarId,
          user_actor_id: userActor!.id,
          role: 'editor',
        },
      });
      expect(membership).not.toBeNull();

      // Verify the calendar service handed off to the typed AP method with
      // the calendar and remote user actor; activity construction (Add wire
      // shape, signing-actor selection, outbox enqueue) lives in the AP
      // domain and is exercised by federation_publisher tests.
      expect(sendEditorInviteStub.calledOnce).toBe(true);
      const [calendarArg, remoteUserArg] = sendEditorInviteStub.firstCall.args;
      expect(calendarArg.id).toBe(testCalendarId);
      expect(remoteUserArg.actorUri).toBe('https://beta.federation.local/users/Admin');
      expect(remoteUserArg.inbox).toBe('https://beta.federation.local/users/Admin/inbox');
    });

    it('should throw error if remote editor already exists', async () => {
      // Create existing UserActorEntity for the remote user
      const userActorId = uuidv4();
      await UserActorEntity.create({
        id: userActorId,
        actor_type: 'remote',
        account_id: null,
        actor_uri: 'https://beta.federation.local/users/Admin',
        remote_username: 'Admin',
        remote_domain: 'beta.federation.local',
        public_key: null,
        private_key: null,
      });

      // Create existing CalendarMemberEntity for the remote editor
      await CalendarMemberEntity.create({
        id: uuidv4(),
        calendar_id: testCalendarId,
        user_actor_id: userActorId,
        role: 'editor',
        granted_by: testAccountId,
      });

      // Mock WebFinger response
      const axiosStub = sandbox.stub(axios, 'get');
      axiosStub.onFirstCall().resolves({
        data: {
          subject: 'acct:@Admin@beta.federation.local',
          links: [
            {
              rel: 'self',
              type: 'application/activity+json',
              href: 'https://beta.federation.local/users/Admin',
            },
          ],
        },
      });
      axiosStub.onSecondCall().resolves({
        data: {
          type: 'Person',
          preferredUsername: 'Admin',
          inbox: 'https://beta.federation.local/users/Admin/inbox',
        },
      });

      await expect(
        service.grantEditAccessByEmail(testAccount, testCalendarId, 'Admin@beta.federation.local'),
      ).rejects.toThrow('already an editor');
    });

    it('should throw error if WebFinger lookup fails', async () => {
      const axiosStub = sandbox.stub(axios, 'get');
      axiosStub.rejects({ code: 'ENOTFOUND' });

      await expect(
        service.grantEditAccessByEmail(testAccount, testCalendarId, 'Admin@nonexistent.federation.local'),
      ).rejects.toThrow('Could not connect');
    });

    it('should throw if WebFinger domain resolves to a private IP (SSRF block)', async () => {
      // Simulate validateUrlNotPrivate blocking the WebFinger URL
      vi.mocked(validateUrlNotPrivate).mockRejectedValueOnce(new Error('IP address is private'));

      // axios.get should never be called when the WebFinger URL is blocked
      const axiosGetStub = sandbox.stub(axios, 'get');

      await expect(
        service.grantEditAccessByEmail(testAccount, testCalendarId, 'Admin@beta.federation.local'),
      ).rejects.toThrow(/Security.*Blocked WebFinger/i);

      expect(axiosGetStub.called).toBe(false);
    });

    it('should throw if actor URI from WebFinger resolves to a private IP (SSRF block)', async () => {
      // First call (WebFinger URL) passes; second call (actor URI) is blocked
      vi.mocked(validateUrlNotPrivate)
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('IP address is private'));

      const axiosStub = sandbox.stub(axios, 'get');
      axiosStub.onFirstCall().resolves({
        data: {
          subject: 'acct:@Admin@beta.federation.local',
          links: [
            {
              rel: 'self',
              type: 'application/activity+json',
              href: 'https://beta.federation.local/users/Admin',
            },
          ],
        },
      });

      await expect(
        service.grantEditAccessByEmail(testAccount, testCalendarId, 'Admin@beta.federation.local'),
      ).rejects.toThrow(/Security.*Blocked actor fetch/i);

      // WebFinger GET should have been made, but actor GET should not
      expect(axiosStub.callCount).toBe(1);
    });

    it('should not fail the grant if the outbox enqueue throws (best-effort delivery)', async () => {
      // WebFinger and actor URL validations pass
      vi.mocked(validateUrlNotPrivate)
        .mockResolvedValueOnce(true)  // WebFinger
        .mockResolvedValueOnce(true);  // actor URI

      const axiosStub = sandbox.stub(axios, 'get');
      axiosStub.onFirstCall().resolves({
        data: {
          subject: 'acct:@Admin@beta.federation.local',
          links: [
            {
              rel: 'self',
              type: 'application/activity+json',
              href: 'https://beta.federation.local/users/Admin',
            },
          ],
        },
      });
      axiosStub.onSecondCall().resolves({
        data: {
          type: 'Person',
          preferredUsername: 'Admin',
          inbox: 'https://beta.federation.local/users/Admin/inbox',
          publicKey: { publicKeyPem: '-----BEGIN PUBLIC KEY-----...' },
        },
      });

      // Simulate a failure dispatching the Add activity via the typed AP
      // method (e.g. transient DB error on the ap_outbox insert). The local
      // membership row should still be created — local state is not
      // contingent on remote delivery success. SSRF protection for the
      // remote inbox URL is enforced by the outbox worker
      // (deliverViaHttp -> validateUrlNotPrivate), so the calendar service
      // no longer needs to gate on it itself.
      sendEditorInviteStub.rejects(new Error('outbox insert failed'));

      const result = await service.grantEditAccessByEmail(
        testAccount,
        testCalendarId,
        'Admin@beta.federation.local',
      );

      expect(result.type).toBe('remote_editor');
      expect((result.data as any).actorUri).toBe('https://beta.federation.local/users/Admin');

      // Local membership should still exist despite the enqueue failure
      const userActor = await UserActorEntity.findOne({
        where: { actor_uri: 'https://beta.federation.local/users/Admin' },
      });
      expect(userActor).not.toBeNull();
      const membership = await CalendarMemberEntity.findOne({
        where: { calendar_id: testCalendarId, user_actor_id: userActor!.id },
      });
      expect(membership).not.toBeNull();
    });

    it('should throw error if Person actor type is wrong', async () => {
      const axiosStub = sandbox.stub(axios, 'get');

      // WebFinger lookup returns a service actor
      axiosStub.onFirstCall().resolves({
        data: {
          subject: 'acct:@service@beta.federation.local',
          links: [
            {
              rel: 'self',
              type: 'application/activity+json',
              href: 'https://beta.federation.local/service',
            },
          ],
        },
      });

      // Actor is a Service, not a Person
      axiosStub.onSecondCall().resolves({
        data: {
          type: 'Service',
          preferredUsername: 'service',
        },
      });

      await expect(
        service.grantEditAccessByEmail(testAccount, testCalendarId, 'service@beta.federation.local'),
      ).rejects.toThrow('Expected Person actor');
    });
  });

  describe('removeRemoteEditor', () => {
    it('should remove remote editor by actor URI', async () => {
      // Create UserActorEntity for the remote editor
      const userActorId = uuidv4();
      await UserActorEntity.create({
        id: userActorId,
        actor_type: 'remote',
        account_id: null,
        actor_uri: 'https://beta.federation.local/users/Editor',
        remote_username: 'Editor',
        remote_domain: 'beta.federation.local',
        public_key: null,
        private_key: null,
      });

      // Create CalendarMemberEntity for the remote editor
      await CalendarMemberEntity.create({
        id: uuidv4(),
        calendar_id: testCalendarId,
        user_actor_id: userActorId,
        role: 'editor',
        granted_by: testAccountId,
      });

      // Verify membership exists
      let membership = await CalendarMemberEntity.findOne({
        where: { calendar_id: testCalendarId, user_actor_id: userActorId },
      });
      expect(membership).not.toBeNull();

      // Remove the remote editor
      const result = await service.removeRemoteEditor(
        testAccount,
        testCalendarId,
        'https://beta.federation.local/users/Editor',
      );

      expect(result).toBe(true);

      // Verify membership was removed
      membership = await CalendarMemberEntity.findOne({
        where: { calendar_id: testCalendarId, user_actor_id: userActorId },
      });
      expect(membership).toBeNull();

      // UserActorEntity should still exist (we don't delete actors)
      const userActor = await UserActorEntity.findByPk(userActorId);
      expect(userActor).not.toBeNull();

      // Verify the calendar service handed off to the typed AP method with
      // the calendar and the remote editor's actor URI. Activity construction
      // (Remove wire shape, signing-actor selection, outbox enqueue) lives in
      // the AP domain and is exercised by federation_publisher tests.
      expect(sendEditorRevokeStub.calledOnce).toBe(true);
      const [calendarArg, actorUriArg] = sendEditorRevokeStub.firstCall.args;
      expect(calendarArg.id).toBe(testCalendarId);
      expect(actorUriArg).toBe('https://beta.federation.local/users/Editor');
    });

    it('should not fail the revoke if the outbox enqueue throws (best-effort delivery)', async () => {
      const userActorId = uuidv4();
      await UserActorEntity.create({
        id: userActorId,
        actor_type: 'remote',
        account_id: null,
        actor_uri: 'https://beta.federation.local/users/Editor',
        remote_username: 'Editor',
        remote_domain: 'beta.federation.local',
        public_key: null,
        private_key: null,
      });

      await CalendarMemberEntity.create({
        id: uuidv4(),
        calendar_id: testCalendarId,
        user_actor_id: userActorId,
        role: 'editor',
        granted_by: testAccountId,
      });

      // Simulate a failure dispatching the Remove activity via the typed AP
      // method (e.g. transient DB error on the ap_outbox insert). The local
      // membership row should still be destroyed — local revoke must not be
      // contingent on remote delivery success.
      sendEditorRevokeStub.rejects(new Error('outbox insert failed'));

      const result = await service.removeRemoteEditor(
        testAccount,
        testCalendarId,
        'https://beta.federation.local/users/Editor',
      );

      expect(result).toBe(true);

      const membership = await CalendarMemberEntity.findOne({
        where: { calendar_id: testCalendarId, user_actor_id: userActorId },
      });
      expect(membership).toBeNull();
    });

    it('should throw EditorNotFoundError if remote editor does not exist', async () => {
      await expect(
        service.removeRemoteEditor(
          testAccount,
          testCalendarId,
          'https://beta.federation.local/users/NonExistent',
        ),
      ).rejects.toThrow('Editor relationship not found');
    });

    it('should throw CalendarNotFoundError if calendar does not exist', async () => {
      await expect(
        service.removeRemoteEditor(
          testAccount,
          'non-existent-calendar-id',
          'https://beta.federation.local/users/Editor',
        ),
      ).rejects.toThrow('Calendar not found');
    });

    it('should allow admin to remove remote editor from any calendar', async () => {
      // Create admin account
      const adminAccountId = uuidv4();
      await AccountEntity.create({
        id: adminAccountId,
        email: 'admin@pavillion.dev',
        is_activated: true,
      });
      const adminAccount = new Account(adminAccountId, 'admin@pavillion.dev');
      adminAccount.roles = ['admin'];

      // Create UserActorEntity for the remote editor
      const userActorId = uuidv4();
      await UserActorEntity.create({
        id: userActorId,
        actor_type: 'remote',
        account_id: null,
        actor_uri: 'https://beta.federation.local/users/Editor',
        remote_username: 'Editor',
        remote_domain: 'beta.federation.local',
        public_key: null,
        private_key: null,
      });

      // Create CalendarMemberEntity for the remote editor
      await CalendarMemberEntity.create({
        id: uuidv4(),
        calendar_id: testCalendarId,
        user_actor_id: userActorId,
        role: 'editor',
        granted_by: testAccountId,
      });

      // Admin should be able to remove
      const result = await service.removeRemoteEditor(
        adminAccount,
        testCalendarId,
        'https://beta.federation.local/users/Editor',
      );

      expect(result).toBe(true);
    });

    it('should throw CalendarEditorPermissionError for non-owner non-admin', async () => {
      // Create another account that is not the owner
      const otherAccountId = uuidv4();
      await AccountEntity.create({
        id: otherAccountId,
        email: 'other@pavillion.dev',
        is_activated: true,
      });
      const otherAccount = new Account(otherAccountId, 'other@pavillion.dev');

      // Create UserActorEntity for the remote editor
      const userActorId = uuidv4();
      await UserActorEntity.create({
        id: userActorId,
        actor_type: 'remote',
        account_id: null,
        actor_uri: 'https://beta.federation.local/users/Editor',
        remote_username: 'Editor',
        remote_domain: 'beta.federation.local',
        public_key: null,
        private_key: null,
      });

      // Create CalendarMemberEntity for the remote editor
      await CalendarMemberEntity.create({
        id: uuidv4(),
        calendar_id: testCalendarId,
        user_actor_id: userActorId,
        role: 'editor',
        granted_by: testAccountId,
      });

      // Non-owner should not be able to remove
      await expect(
        service.removeRemoteEditor(
          otherAccount,
          testCalendarId,
          'https://beta.federation.local/users/Editor',
        ),
      ).rejects.toThrow('Permission denied');
    });
  });
});
