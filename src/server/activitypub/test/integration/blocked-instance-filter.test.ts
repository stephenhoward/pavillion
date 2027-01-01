import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import config from 'config';
import { v4 as uuidv4 } from 'uuid';

// Mock the rejection-logger so we can verify it was called with the right context
vi.mock('@/server/activitypub/helper/rejection-logger', () => ({
  logActivityRejection: vi.fn(),
}));

vi.mock('@/server/activitypub/helper/remote-fetch', () => ({
  fetchRemoteObject: vi.fn(),
}));

import { logActivityRejection } from '@/server/activitypub/helper/rejection-logger';
import { fetchRemoteObject } from '@/server/activitypub/helper/remote-fetch';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import ModerationInterface from '@/server/moderation/interface';
import ActivityPubInterface from '@/server/activitypub/interface';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';
import EmailInterface from '@/server/email/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import RemoteCalendarService from '@/server/activitypub/service/remote_calendar';
import { ActivityPubInboxMessageEntity, ActivityPubOutboxMessageEntity, FollowerCalendarEntity, FollowingCalendarEntity } from '@/server/activitypub/entity/activitypub';
import { Calendar } from '@/common/model/calendar';
import CreateActivity from '@/server/activitypub/model/action/create';
import FollowActivity from '@/server/activitypub/model/action/follow';
import { AccountEntity } from '@/server/common/entity/account';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { BlockedInstanceEntity } from '@/server/moderation/entity/blocked_instance';
import { instanceDomainKey, instanceHostFromOrigin } from '@/server/common/helper/instance-host';
import { setupActivityPubSchema, teardownActivityPubSchema } from '@/server/common/test/helpers/database';

describe('ProcessInboxService - Blocked Instance Filtering', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let moderationInterface: ModerationInterface;
  let calendarInterface: CalendarInterface;
  let eventBus: EventEmitter;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();

    // Create stub interfaces
    calendarInterface = sandbox.createStubInstance(CalendarInterface) as unknown as CalendarInterface;
    const accountsInterface = sandbox.createStubInstance(AccountsInterface) as unknown as AccountsInterface;
    const emailInterface = sandbox.createStubInstance(EmailInterface) as unknown as EmailInterface;
    const configurationInterface = sandbox.createStubInstance(ConfigurationInterface) as unknown as ConfigurationInterface;
    const activityPubInterface = sandbox.createStubInstance(ActivityPubInterface) as unknown as ActivityPubInterface;

    // Create real ModerationInterface with stubs
    moderationInterface = new ModerationInterface(
      eventBus,
      calendarInterface,
      accountsInterface,
      emailInterface,
      configurationInterface,
      activityPubInterface,
    );

    // Create ProcessInboxService with ModerationInterface
    inboxService = new ProcessInboxService(eventBus, calendarInterface, moderationInterface);

    // Stub RemoteCalendarService methods that need database access
    const remoteCalendarService = (inboxService as any).remoteCalendarService as RemoteCalendarService;
    sandbox.stub(remoteCalendarService, 'findOrCreateByActorUri').resolves({
      id: 'remote-calendar-id',
      actor_uri: 'https://remote.example.com/calendars/testcal',
    } as any);
  });

  afterEach(() => {
    sandbox.restore();
    vi.restoreAllMocks();
  });

  describe('Blocked instance filtering', () => {
    it('should reject activities from blocked instances before processing', async () => {
      const blockedDomain = 'blocked.example.com';
      const actorUri = `https://${blockedDomain}/users/testuser`;

      // Stub ModerationService to report instance as blocked
      const moderationService = moderationInterface.getModerationService();
      sandbox.stub(moderationService, 'isInstanceBlocked').resolves(true);

      // Create a test calendar
      const calendar = new Calendar('test-cal-id', 'test-calendar');

      // Stub calendar lookup
      (calendarInterface.getCalendar as sinon.SinonStub).resolves(calendar);

      // Create a mock inbox message with Create activity from blocked instance
      const objectData = {
        id: 'https://blocked.example.com/events/123',
        type: 'Event',
        name: 'Test Event',
      };

      const createActivity = new CreateActivity(actorUri, objectData);

      const mockMessage = {
        id: 'msg-123',
        calendar_id: 'test-cal-id',
        type: 'Create',
        message: createActivity.toObject(),
        messageTime: new Date(),
        processedAt: null,
        update: sandbox.stub().resolves(),
      } as unknown as ActivityPubInboxMessageEntity;

      // Spy on processCreateEvent to ensure it's NOT called
      const processCreateEventSpy = sandbox.spy(inboxService, 'processCreateEvent');

      // Process the message
      await inboxService.processInboxMessage(mockMessage);

      // Verify the activity was NOT processed
      expect(processCreateEventSpy.called).toBe(false);

      // Verify the message was marked as processed with blocked status
      expect(mockMessage.update.calledOnce).toBe(true);
      const updateCall = mockMessage.update.getCall(0);
      expect(updateCall.args[0].processed_status).toBe('blocked');
      expect(updateCall.args[0].processed_time).toBeInstanceOf(Date);
    });

    it('should not re-accept a repeat Follow from a blocked instance', async () => {
      // An existing follower's repeat Follow is answered with a fresh Accept,
      // so the blocked-instance gate must stop it before that branch.
      const actorUri = 'https://blocked.example.com/calendars/testcal';

      const moderationService = moderationInterface.getModerationService();
      sandbox.stub(moderationService, 'isInstanceBlocked').resolves(true);

      const calendar = new Calendar('test-cal-id', 'test-calendar');
      (calendarInterface.getCalendar as sinon.SinonStub).resolves(calendar);

      sandbox.stub(FollowerCalendarEntity, 'findOne').resolves({
        id: 'existing-follower-row',
        calendar_actor_id: 'remote-calendar-id',
        calendar_id: 'test-cal-id',
      } as any);
      const outboxBuild = sandbox.stub(ActivityPubOutboxMessageEntity, 'build').returns({ save: sandbox.stub().resolves() } as any);

      const follow = new FollowActivity(actorUri, 'https://local.example.com/calendars/test-calendar');
      const mockMessage = {
        id: follow.id,
        calendar_id: 'test-cal-id',
        type: 'Follow',
        message: follow.toObject(),
        messageTime: new Date(),
        processedAt: null,
        update: sandbox.stub().resolves(),
      } as unknown as ActivityPubInboxMessageEntity;

      const processFollowSpy = sandbox.spy(inboxService, 'processFollowAccount');

      await inboxService.processInboxMessage(mockMessage);

      expect(processFollowSpy.called, 'Follow handler must not run').toBe(false);
      expect(outboxBuild.called, 'no Accept may be queued').toBe(false);
      expect((mockMessage.update as sinon.SinonStub).getCall(0).args[0].processed_status).toBe('blocked');
    });

    it('should process activities from non-blocked instances normally', async () => {
      const allowedDomain = 'allowed.example.com';
      const actorUri = `https://${allowedDomain}/calendars/testcal`;
      const remoteCalendarId = 'remote-cal-actor-id';

      // Stub ModerationService to report instance as NOT blocked
      const moderationService = moderationInterface.getModerationService();
      sandbox.stub(moderationService, 'isInstanceBlocked').resolves(false);

      // Create a test calendar
      const calendar = new Calendar('test-cal-id', 'test-calendar');

      // Stub calendar lookup
      (calendarInterface.getCalendar as sinon.SinonStub).resolves(calendar);

      // Stub relationship check so the relationship filter passes.
      // The actor URI contains /calendars/ (not /users/), so it is treated as a Calendar
      // actor and the relationship gate applies. We stub getByActorUri to return a known
      // remote calendar record, and FollowingCalendarEntity.findOne to return a follow
      // record indicating this calendar follows the sender.
      const remoteCalendarService = (inboxService as any).remoteCalendarService as RemoteCalendarService;
      sandbox.stub(remoteCalendarService, 'getByActorUri').resolves({
        id: remoteCalendarId,
        actor_uri: actorUri,
      } as any);
      sandbox.stub(FollowingCalendarEntity, 'findOne').resolves({ id: 'follow-record' } as any);
      sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(null);

      // Stub processCreateEvent to avoid complex database operations
      // This test is focused on verifying blocking logic, not the full processing chain
      sandbox.stub(inboxService, 'processCreateEvent').resolves({
        id: 'new-event-id',
      } as any);

      // Create a mock inbox message
      const objectData = {
        id: 'https://allowed.example.com/events/456',
        type: 'Event',
        name: 'Allowed Event',
      };

      const createActivity = new CreateActivity(actorUri, objectData);

      const mockMessage = {
        id: 'msg-456',
        calendar_id: 'test-cal-id',
        type: 'Create',
        message: createActivity.toObject(),
        messageTime: new Date(),
        processedAt: null,
        update: sandbox.stub().resolves(),
      } as unknown as ActivityPubInboxMessageEntity;

      // Process the message
      await inboxService.processInboxMessage(mockMessage);

      // Verify the message was marked as processed successfully
      expect(mockMessage.update.calledOnce).toBe(true);
      const updateCall = mockMessage.update.getCall(0);
      expect(updateCall.args[0].processed_status).toBe('ok');
    });

    it('should extract domain from various actor URI formats', async () => {
      const testCases = [
        { actorUri: 'https://example.com/users/alice', expectedDomain: 'example.com' },
        { actorUri: 'https://social.example.org/calendars/events', expectedDomain: 'social.example.org' },
        { actorUri: 'https://mastodon.social/@user', expectedDomain: 'mastodon.social' },
        { actorUri: 'https://sub.domain.example.com/actor/123', expectedDomain: 'sub.domain.example.com' },
      ];

      const moderationService = moderationInterface.getModerationService();
      const _isBlockedStub = sandbox.stub(moderationService, 'isInstanceBlocked');

      for (const testCase of testCases) {
        // Clear the calendar interface stub before each iteration
        sandbox.restore();
        vi.restoreAllMocks();
        sandbox = sinon.createSandbox();

        // Recreate the interface stubs
        calendarInterface = sandbox.createStubInstance(CalendarInterface) as unknown as CalendarInterface;
        const accountsInterface = sandbox.createStubInstance(AccountsInterface) as unknown as AccountsInterface;
        const emailInterface = sandbox.createStubInstance(EmailInterface) as unknown as EmailInterface;
        const configurationInterface = sandbox.createStubInstance(ConfigurationInterface) as unknown as ConfigurationInterface;
        const activityPubInterface = sandbox.createStubInstance(ActivityPubInterface) as unknown as ActivityPubInterface;

        // Recreate ModerationInterface
        moderationInterface = new ModerationInterface(
          eventBus,
          calendarInterface,
          accountsInterface,
          emailInterface,
          configurationInterface,
          activityPubInterface,
        );

        // Stub isInstanceBlocked for this iteration
        const moderationService = moderationInterface.getModerationService();
        sandbox.stub(moderationService, 'isInstanceBlocked').resolves(false);

        // Recreate inboxService with new interfaces
        inboxService = new ProcessInboxService(eventBus, calendarInterface, moderationInterface);

        // Stub RemoteCalendarService for this iteration
        const remoteCalendarService = (inboxService as any).remoteCalendarService as RemoteCalendarService;
        sandbox.stub(remoteCalendarService, 'findOrCreateByActorUri').resolves({
          id: 'remote-calendar-id',
          actor_uri: testCase.actorUri,
        } as any);

        const calendar = new Calendar('test-cal-id', 'test-calendar');
        (calendarInterface.getCalendar as sinon.SinonStub).resolves(calendar);

        const objectData = {
          id: `${testCase.actorUri}/events/test`,
          type: 'Event',
          name: 'Test Event',
        };

        const createActivity = new CreateActivity(testCase.actorUri, objectData);

        const mockMessage = {
          id: 'msg-test',
          calendar_id: 'test-cal-id',
          type: 'Create',
          message: createActivity.toObject(),
          messageTime: new Date(),
          processedAt: null,
          update: sandbox.stub().resolves(),
        } as unknown as ActivityPubInboxMessageEntity;

        await inboxService.processInboxMessage(mockMessage);

        // Verify isInstanceBlocked was called with the correct domain
        const isBlockedCalls = (moderationService.isInstanceBlocked as sinon.SinonStub).getCalls();
        expect(isBlockedCalls.length).toBeGreaterThan(0);
        expect(isBlockedCalls[0].args[0]).toBe(testCase.expectedDomain);
      }
    });

    it('should log blocked activity attempts for audit', async () => {
      const blockedDomain = 'malicious.example.com';
      const actorUri = `https://${blockedDomain}/users/spammer`;

      const moderationService = moderationInterface.getModerationService();
      sandbox.stub(moderationService, 'isInstanceBlocked').resolves(true);

      const calendar = new Calendar('test-cal-id', 'test-calendar');
      calendar.urlName = 'test-calendar';
      (calendarInterface.getCalendar as sinon.SinonStub).resolves(calendar);

      const mockLogRejection = logActivityRejection as ReturnType<typeof vi.fn>;
      mockLogRejection.mockClear();

      const objectData = {
        id: 'https://malicious.example.com/events/spam',
        type: 'Event',
        name: 'Spam Event',
      };

      const createActivity = new CreateActivity(actorUri, objectData);

      const mockMessage = {
        id: 'msg-spam',
        calendar_id: 'test-cal-id',
        type: 'Create',
        message: createActivity.toObject(),
        messageTime: new Date(),
        processedAt: null,
        update: sandbox.stub().resolves(),
      } as unknown as ActivityPubInboxMessageEntity;

      await inboxService.processInboxMessage(mockMessage);

      // Verify logActivityRejection was called with the expected context
      expect(mockLogRejection).toHaveBeenCalledOnce();
      const context = mockLogRejection.mock.calls[0][0];
      expect(context.rejection_type).toBe('blocked_instance');
      expect(context.activity_type).toBe('Create');
      expect(context.actor_uri).toBe(actorUri);
      expect(context.actor_domain).toBe(blockedDomain);
      expect(context.calendar_id).toBe('test-cal-id');
      expect(context.calendar_url_name).toBe('test-calendar');
      expect(context.message_id).toBe('msg-spam');
      expect(context.reason).toContain(blockedDomain);
    });

    it('should not create a federation report for a Flag from a blocked instance', async () => {
      // A defederated instance must not be able to file moderation reports.
      // The blocked-instance gate runs ahead of dispatchByType, so the Flag
      // never reaches processFlagActivity.
      const blockedDomain = 'defederated.example.com';
      const actorUri = `https://${blockedDomain}/calendars/reporter`;

      const moderationService = moderationInterface.getModerationService();
      sandbox.stub(moderationService, 'isInstanceBlocked').resolves(true);
      const receiveRemoteReportStub = sandbox.stub(moderationService, 'receiveRemoteReport').resolves();

      const calendar = new Calendar('test-cal-id', 'test-calendar');
      calendar.urlName = 'test-calendar';
      (calendarInterface.getCalendar as sinon.SinonStub).resolves(calendar);

      const mockLogRejection = logActivityRejection as ReturnType<typeof vi.fn>;
      mockLogRejection.mockClear();

      const processFlagSpy = sandbox.spy(inboxService, 'processFlagActivity');

      const mockMessage = {
        id: 'https://defederated.example.com/flags/1',
        calendar_id: 'test-cal-id',
        type: 'Flag',
        message: {
          '@context': 'https://www.w3.org/ns/activitystreams',
          type: 'Flag',
          id: 'https://defederated.example.com/flags/1',
          actor: actorUri,
          object: 'https://local.example.com/events/6b1f0a5e-0000-4000-8000-000000000001',
          content: 'Bad-faith report from a blocked instance',
          tag: [{ type: 'Hashtag', name: '#spam' }],
        },
        messageTime: new Date(),
        processedAt: null,
        update: sandbox.stub().resolves(),
      } as unknown as ActivityPubInboxMessageEntity;

      await inboxService.processInboxMessage(mockMessage);

      expect(processFlagSpy.called, 'Flag handler must not run').toBe(false);
      expect(receiveRemoteReportStub.called, 'no report may be created').toBe(false);
      expect((mockMessage.update as sinon.SinonStub).getCall(0).args[0].processed_status).toBe('blocked');

      // The rejection log records the reporting instance, never the reporter's
      // full actor URI: a blocked Flag must not be the one path that writes a
      // remote reporter's identity into durable logs in cleartext.
      const context = mockLogRejection.mock.calls[0][0];
      expect(context.rejection_type).toBe('blocked_instance');
      expect(context.activity_type).toBe('Flag');
      expect(context.actor_domain).toBe(blockedDomain);
      expect(context.actor_uri).toBe(`https://${blockedDomain}`);
      expect(context.actor_uri).not.toBe(actorUri);
    });
  });
});

describe('ProcessInboxService - Blocked Instance Filtering against the real block list', () => {
  // This instance's own domain. A legacy block row on it (or on a parent of
  // it) must not reject same-instance dispatch: the block lookup walks parent
  // domains, so without the own-host exemption such a row would match.
  const ownHost = instanceHostFromOrigin(`https://${config.get<string>('domain')}`);

  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let calendarId: string;

  beforeAll(async () => {
    await setupActivityPubSchema();

    const adminId = uuidv4();
    await AccountEntity.create({ id: adminId, username: `admin-${adminId}`, email: `admin-${adminId}@example.com` });

    calendarId = uuidv4();
    await CalendarEntity.create({ id: calendarId, url_name: 'ownhostcalendar', account_id: adminId, languages: 'en' });

    await BlockedInstanceEntity.create({
      id: uuidv4(),
      domain: instanceDomainKey(ownHost),
      reason: 'Legacy row naming this instance\'s own registrable domain',
      blocked_at: new Date(),
      blocked_by: adminId,
    });

    await BlockedInstanceEntity.create({
      id: uuidv4(),
      domain: 'evil.example',
      reason: 'Blocked peer',
      blocked_at: new Date(),
      blocked_by: adminId,
    });
  });

  afterAll(async () => {
    await teardownActivityPubSchema();
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    const moderationInterface = new ModerationInterface(
      eventBus,
      calendarInterface,
      sandbox.createStubInstance(AccountsInterface) as unknown as AccountsInterface,
      sandbox.createStubInstance(EmailInterface) as unknown as EmailInterface,
      sandbox.createStubInstance(ConfigurationInterface) as unknown as ConfigurationInterface,
      sandbox.createStubInstance(ActivityPubInterface) as unknown as ActivityPubInterface,
    );
    inboxService = new ProcessInboxService(eventBus, calendarInterface, moderationInterface);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('dispatches a stranded local-dispatch row despite a block row on this instance\'s own domain', async () => {
    // Live local dispatch never reaches the gate; a row stranded between
    // write and dispatch does, through the drain, which calls
    // processInboxMessage exactly as this test does.
    const activityId = `https://${ownHost}/calendars/ownhostcalendar/activities/${uuidv4()}`;
    const row = await ActivityPubInboxMessageEntity.create({
      id: activityId,
      calendar_id: calendarId,
      type: 'Ignore',
      message_time: new Date(),
      auth_source: 'local_dispatch',
      auth_origin: null,
      message: {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: activityId,
        type: 'Ignore',
        actor: `https://${ownHost}/calendars/othercalendar`,
        object: `https://${ownHost}/activities/some-join`,
      },
    });

    await inboxService.processInboxMessage(row);

    const settled = await ActivityPubInboxMessageEntity.findByPk(activityId);
    expect(settled!.processed_status).not.toBe('blocked');
    expect(settled!.processed_status).toBe('ok');
  });

  // The URL parser accepts hosts that strict DNS validation rejects.
  it.each([
    ['its verified origin', 'https://a-.evil.example', 'https://peer.example/calendars/sender'],
    ['its actor alone', 'https://peer.example', 'https://a-.evil.example/calendars/sender'],
  ])('rejects a row when %s is a host with a hyphen-edged label under a blocked domain', async (_label, authOrigin, actor) => {
    const activityId = `https://peer.example/activities/${uuidv4()}`;
    const row = await ActivityPubInboxMessageEntity.create({
      id: activityId,
      calendar_id: calendarId,
      type: 'Ignore',
      message_time: new Date(),
      auth_source: 'http_signature',
      auth_origin: authOrigin,
      message: {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: activityId,
        type: 'Ignore',
        actor,
        object: 'https://peer.example/activities/some-join',
      },
    });

    await inboxService.processInboxMessage(row);

    const settled = await ActivityPubInboxMessageEntity.findOne({ where: { id: activityId, calendar_id: calendarId } });
    expect(settled!.processed_status).toBe('blocked');
  });

  it('rejects an Announce from a followed actor whose object is under a blocked domain', async () => {
    await BlockedInstanceEntity.create({
      id: uuidv4(),
      domain: 'blocked.example',
      reason: 'Blocked event host',
      blocked_at: new Date(),
      blocked_by: (await AccountEntity.findOne())!.id,
    });
    const actorUri = 'https://peer.example/calendars/sender';
    const remoteCalendarService = (inboxService as any).remoteCalendarService as RemoteCalendarService;
    sandbox.stub(remoteCalendarService, 'getByActorUri').resolves({ id: uuidv4(), actor_uri: actorUri } as any);
    sandbox.stub(FollowingCalendarEntity, 'findOne').resolves({ id: 'follow-record' } as any);
    sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(null);
    const fetchSpy = vi.mocked(fetchRemoteObject);
    fetchSpy.mockClear();

    const activityId = `https://peer.example/activities/${uuidv4()}`;
    const objectIri = `https://sub.blocked.example/events/${uuidv4()}`;
    const row = await ActivityPubInboxMessageEntity.create({
      id: activityId,
      calendar_id: calendarId,
      type: 'Announce',
      message_time: new Date(),
      auth_source: 'http_signature',
      auth_origin: 'https://peer.example',
      message: {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: activityId,
        type: 'Announce',
        actor: actorUri,
        object: objectIri,
      },
    });

    await inboxService.processInboxMessage(row);

    const settled = await ActivityPubInboxMessageEntity.findOne({ where: { id: activityId, calendar_id: calendarId } });
    expect(settled!.processed_status).toBe('blocked');
    expect(await EventObjectEntity.findOne({ where: { ap_id: objectIri } })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
