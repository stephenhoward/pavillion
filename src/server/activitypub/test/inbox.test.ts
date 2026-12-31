import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import config from 'config';

const { infoMock, warnMock, errorMock } = vi.hoisted(() => ({ infoMock: vi.fn(), warnMock: vi.fn(), errorMock: vi.fn() }));

// The inbox service's logger is created at module scope and not exported, so
// its info lines, warnings and errors are observed by wrapping the 'activitypub' child logger.
vi.mock('@/server/common/helper/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/common/helper/logger')>();
  return {
    ...actual,
    createLogger: (domain: string) => {
      const real = actual.createLogger(domain);
      if (domain !== 'activitypub') {
        return real;
      }
      const wrapped = Object.create(real);
      wrapped.info = infoMock;
      wrapped.warn = warnMock;
      wrapped.error = errorMock;
      return wrapped;
    },
  };
});

import ProcessInboxService from '@/server/activitypub/service/inbox';
import * as remoteFetch from '@/server/activitypub/helper/remote-fetch';
import * as rejectionLogger from '@/server/activitypub/helper/rejection-logger';
import * as localEventObject from '@/server/activitypub/helper/local-event-object';
import { BlockedActorEntity, FollowerCalendarEntity, FollowingCalendarEntity, ActivityPubInboxMessageEntity, ActivityPubOutboxMessageEntity, EventActivityEntity, SharedEventEntity, RepostDismissalEntity } from '@/server/activitypub/entity/activitypub';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import FollowActivity from '@/server/activitypub/model/action/follow';
import AnnounceActivity from '@/server/activitypub/model/action/announce';
import CreateActivity from '@/server/activitypub/model/action/create';
import UpdateActivity from '@/server/activitypub/model/action/update';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import UndoActivity from '@/server/activitypub/model/action/undo';
import { NoteObject } from '@/server/activitypub/model/object/note';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { CalendarEvent, CalendarEventContent, type EventAudience } from '@/common/model/events';
import { EventNotFoundError } from '@/common/exceptions/calendar';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { EventEmitter } from 'events';
import CalendarInterface from '@/server/calendar/interface';
import { failNextCommit, stubActorFollowLock, setupActivityPubSchema, teardownActivityPubSchema } from '@/server/common/test/helpers/database';

// Private members these tests stub; a rename fails under `tsc` instead of at runtime.
type InboxInternals = {
  checkAndPerformAutoRepost: ProcessInboxService['checkAndPerformAutoRepost'];
  isAuthorizedRemoteEditor: ProcessInboxService['isAuthorizedRemoteEditor'];
  isPersonActorUri: ProcessInboxService['isPersonActorUri'];
};
const inboxInternals = (s: ProcessInboxService) => s as unknown as InboxInternals;

/** What a calendar's own activity about an event is addressed to, by audience. */
function addressingFor(calendar: Calendar, audience: EventAudience): { to: string[]; cc: string[] } {
  const followersUrl = ActivityPubActor.followersUrl(calendar);
  return audience === 'not_open'
    ? { to: [followersUrl], cc: [AS_PUBLIC] }
    : { to: [AS_PUBLIC], cc: [followersUrl] };
}

async function createCalendarRow(urlName: string): Promise<Calendar> {
  const calendar = new Calendar(uuidv4(), urlName);
  await CalendarEntity.create({
    id: calendar.id,
    url_name: calendar.urlName,
    account_id: uuidv4(),
    languages: 'en',
  });
  return calendar;
}

describe('ProcessInboxService - Follow Activity Processing', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    // Create test calendar
    testCalendar = new Calendar('test-calendar-id', 'test-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Test Calendar';

    // Create calendar in database to satisfy foreign key constraints
    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(), // Dummy account ID
      languages: 'en',
    });
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  describe('processFollowAccount', () => {
    it('should create FollowerCalendarEntity record when Follow activity is processed', async () => {
      // Arrange
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(remoteActorUrl, testCalendar.id);

      // Act
      await inboxService.processFollowAccount(testCalendar, followActivity);

      // Assert - Check that CalendarActorEntity (remote type) was created for the follower
      const calendarActor = await CalendarActorEntity.findOne({
        where: { actor_uri: remoteActorUrl, actor_type: 'remote' },
      });
      expect(calendarActor).not.toBeNull();

      // Assert - Check that FollowerCalendarEntity was created with reference to CalendarActorEntity
      const follower = await FollowerCalendarEntity.findOne({
        where: {
          calendar_actor_id: calendarActor!.id,
          calendar_id: testCalendar.id,
        },
      });

      expect(follower).not.toBeNull();
      expect(follower?.calendar_actor_id).toBe(calendarActor!.id);
      expect(follower?.calendar_id).toBe(testCalendar.id);

      // Assert - Check that Accept activity was queued in outbox
      const outboxMessage = await ActivityPubOutboxMessageEntity.findOne({
        where: { calendar_id: testCalendar.id },
      });

      expect(outboxMessage).not.toBeNull();
      expect(outboxMessage?.type).toBe('Accept');
    });

    it('should queue Accept activity for delivery after Follow processing', async () => {
      // Arrange
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(remoteActorUrl, testCalendar.id);
      followActivity.id = 'https://remote.instance/calendars/remote-calendar/follows/123';

      // Act
      await inboxService.processFollowAccount(testCalendar, followActivity);

      // Assert - Check outbox message was created
      const outboxMessage = await ActivityPubOutboxMessageEntity.findOne({
        where: { calendar_id: testCalendar.id },
      });

      expect(outboxMessage).not.toBeNull();
      expect(outboxMessage?.type).toBe('Accept');
      expect(outboxMessage?.calendar_id).toBe(testCalendar.id);
      expect(outboxMessage?.message).toBeDefined();
    });

    it('should include the original Follow activity in the Accept object', async () => {
      // Arrange
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(remoteActorUrl, testCalendar.id);
      followActivity.id = 'https://remote.instance/calendars/remote-calendar/follows/123';

      // Act
      await inboxService.processFollowAccount(testCalendar, followActivity);

      // Assert - Check that the Accept message includes the Follow activity
      const outboxMessage = await ActivityPubOutboxMessageEntity.findOne({
        where: { calendar_id: testCalendar.id },
      });

      expect(outboxMessage?.message).toBeDefined();
      expect((outboxMessage?.message as any).type).toBe('Accept');
      // The outbox persists the serialized wire form (activity.toObject()), so
      // the embedded Follow is its AP representation — not the raw class
      // instance. Assert the identifying fields survive the round-trip.
      const acceptObject = (outboxMessage?.message as any).object;
      expect(acceptObject.type).toBe('Follow');
      expect(acceptObject.id).toBe(followActivity.id);
      expect(acceptObject.actor).toBe(remoteActorUrl);
      expect(acceptObject.object).toBe(testCalendar.id);
    });

    it('should re-send Accept without a duplicate follower record if already exists', async () => {
      // Arrange
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(remoteActorUrl, testCalendar.id);

      const existingFollower = {
        id: uuidv4(),
        calendar_actor_id: remoteActorUrl,
        calendar_id: testCalendar.id,
      };

      const findOneStub = sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(existingFollower as any);
      const createStub = sandbox.stub(FollowerCalendarEntity, 'create');

      // Act
      await inboxService.processFollowAccount(testCalendar, followActivity);

      // Assert
      expect(findOneStub.calledOnce).toBe(true);
      expect(createStub.called).toBe(false);
      const outboxRows = await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: testCalendar.id } });
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0].type).toBe('Accept');
      expect((outboxRows[0].message as any).object.id).toBe(followActivity.id);
    });

    it('should emit activitypub:calendar:followed after successful Follow processing', async () => {
      // Arrange
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(remoteActorUrl, testCalendar.id);

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:calendar:followed', (payload) => emittedEvents.push(payload));

      // Act
      await inboxService.processFollowAccount(testCalendar, followActivity);

      // Assert
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].calendarId).toBe(testCalendar.id);
      expect(emittedEvents[0].followerUrl).toBe(remoteActorUrl);
      // followerName falls back to actor URL when no display name is cached
      expect(emittedEvents[0].followerName).toBe(remoteActorUrl);
    });

    it('should not emit activitypub:calendar:followed when follow already exists', async () => {
      // Arrange
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(remoteActorUrl, testCalendar.id);

      const existingFollower = {
        id: uuidv4(),
        calendar_actor_id: remoteActorUrl,
        calendar_id: testCalendar.id,
      };

      sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(existingFollower as any);
      sandbox.stub(FollowerCalendarEntity, 'create');
      sandbox.stub(ActivityPubOutboxMessageEntity, 'create');

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:calendar:followed', (payload) => emittedEvents.push(payload));

      // Act
      await inboxService.processFollowAccount(testCalendar, followActivity);

      // Assert - no event emitted for duplicate follows
      expect(emittedEvents).toHaveLength(0);
    });

    it('should use remoteDisplayName as followerName when available', async () => {
      // Arrange
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(remoteActorUrl, testCalendar.id);
      const displayName = 'Remote Calendar Display Name';

      // Pre-create the CalendarActorEntity with a display name
      await CalendarActorEntity.create({
        id: uuidv4(),
        actor_type: 'remote',
        actor_uri: remoteActorUrl,
        remote_display_name: displayName,
        remote_domain: 'remote.instance',
        calendar_id: null,
        private_key: null,
      });

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:calendar:followed', (payload) => emittedEvents.push(payload));

      // Act
      await inboxService.processFollowAccount(testCalendar, followActivity);

      // Assert - display name used when available
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].followerName).toBe(displayName);
    });

    describe.each([
      { kind: 'remote', actorUri: 'https://remote.instance/calendars/remote-follower' },
      { kind: 'local', actorUri: 'https://pavillion.dev/calendars/local-follower' },
    ])('from a $kind follower actor', ({ kind, actorUri }) => {
      let followerActorId: string;
      let followed: string[];

      async function acceptRows() {
        return ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: testCalendar.id, type: 'Accept' } });
      }

      async function followerRowCount() {
        return FollowerCalendarEntity.count({ where: { calendar_id: testCalendar.id, calendar_actor_id: followerActorId } });
      }

      beforeEach(async () => {
        if (kind === 'local') {
          const followerCalendarId = uuidv4();
          await CalendarEntity.create({
            id: followerCalendarId,
            url_name: 'local-follower',
            account_id: uuidv4(),
            languages: 'en',
          });
          await CalendarActorEntity.create({
            id: uuidv4(),
            actor_type: 'local',
            calendar_id: followerCalendarId,
            actor_uri: actorUri,
            private_key: null,
          });
        }
        else {
          await CalendarActorEntity.create({
            id: uuidv4(),
            actor_type: 'remote',
            calendar_id: null,
            actor_uri: actorUri,
            remote_domain: 'remote.instance',
            private_key: null,
          });
        }
        followerActorId = (await CalendarActorEntity.findOne({ where: { actor_uri: actorUri } }))!.id;

        followed = [];
        eventBus.on('activitypub:calendar:followed', (payload) => followed.push(payload.calendarId));
      });

      it('creates the follower row, queues one Accept and emits the notification on a first Follow', async () => {
        const follow = new FollowActivity(actorUri, ActivityPubActor.actorUrl(testCalendar));

        await inboxService.processFollowAccount(testCalendar, follow);

        expect(await followerRowCount()).toBe(1);
        const accepts = await acceptRows();
        expect(accepts).toHaveLength(1);
        expect((accepts[0].message as any).object.id).toBe(follow.id);
        expect(followed).toEqual([testCalendar.id]);
      });

      it('queues one Accept for a repeat Follow without a second row or notification', async () => {
        await FollowerCalendarEntity.create({
          id: uuidv4(),
          calendar_actor_id: followerActorId,
          calendar_id: testCalendar.id,
        });
        const follow = new FollowActivity(actorUri, ActivityPubActor.actorUrl(testCalendar));

        await inboxService.processFollowAccount(testCalendar, follow);

        expect(await followerRowCount()).toBe(1);
        const accepts = await acceptRows();
        expect(accepts).toHaveLength(1);
        expect((accepts[0].message as any).object.id).toBe(follow.id);
        expect((accepts[0].message as any).object.actor).toBe(actorUri);
        expect(followed).toEqual([]);
      });
    });

    it('answers nothing when its transaction fails to commit', async () => {
      const actorUri = 'https://remote.instance/calendars/remote-calendar';
      // Resolved up front: findOrCreate would take the failing transaction.
      const actor = await inboxService.remoteCalendarService.findOrCreateByActorUri(actorUri);
      sandbox.stub(inboxService.remoteCalendarService, 'findOrCreateByActorUri').resolves(actor);
      // SQLite shares one connection, so an outbox row written inside the
      // transaction would roll back too; the emitted event still shows it.
      const emitted = sandbox.spy(eventBus, 'emit');
      failNextCommit(sandbox);

      await expect(inboxService.processFollowAccount(testCalendar, new FollowActivity(actorUri, ActivityPubActor.actorUrl(testCalendar))))
        .rejects.toThrow('commit failed');

      expect(emitted.called).toBe(false);
      expect(await ActivityPubOutboxMessageEntity.count()).toBe(0);
      expect(await FollowerCalendarEntity.count()).toBe(0);
    });

    describe('from a blocked actor', () => {
      const BLOCKED_URI = 'https://remote.instance/calendars/blocked';
      let followed: unknown[];

      const block = (calendarId: string | null) =>
        BlockedActorEntity.create({ actor_uri: BLOCKED_URI, calendar_id: calendarId });
      const followFrom = (actorUri: string) =>
        new FollowActivity(actorUri, ActivityPubActor.actorUrl(testCalendar));
      const queuedTypes = async () => (await ActivityPubOutboxMessageEntity.findAll()).map(row => row.type);

      beforeEach(() => {
        followed = [];
        eventBus.on('activitypub:calendar:followed', (payload) => followed.push(payload));
      });

      const followerRow = async () => {
        const actor = await CalendarActorEntity.create({
          id: uuidv4(),
          actor_type: 'remote',
          calendar_id: null,
          actor_uri: BLOCKED_URI,
          remote_domain: 'remote.instance',
          private_key: null,
        });
        return FollowerCalendarEntity.create({ id: uuidv4(), calendar_actor_id: actor.id, calendar_id: testCalendar.id });
      };

      // The leftover row is what makes the re-Accept branch reachable.
      it("a blocked actor's Follow never reaches the re-Accept, even while a follower row remains", async () => {
        await followerRow();
        await block(testCalendar.id);

        await inboxService.processFollowAccount(testCalendar, followFrom(BLOCKED_URI));

        expect(await queuedTypes()).toEqual(['Reject']);
        expect(await FollowerCalendarEntity.count()).toBe(1);
        expect(await CalendarActorEntity.count()).toBe(1);
        expect(followed).toEqual([]);
      });

      it('is rejected and stores nothing', async () => {
        await block(testCalendar.id);
        const follow = followFrom(BLOCKED_URI);

        await inboxService.processFollowAccount(testCalendar, follow);

        const rows = await ActivityPubOutboxMessageEntity.findAll();
        expect(rows).toHaveLength(1);
        expect(rows[0].type).toBe('Reject');
        expect(rows[0].is_public).toBe(false);
        expect((rows[0].message as any).object).toEqual({
          id: follow.id,
          type: 'Follow',
          actor: BLOCKED_URI,
          object: ActivityPubActor.actorUrl(testCalendar),
        });
        expect(await FollowerCalendarEntity.count()).toBe(0);
        expect(await CalendarActorEntity.count()).toBe(0);
        expect(followed).toEqual([]);
      });

      it('is rejected when the block lands after the first check', async () => {
        const remoteCalendars = inboxService.remoteCalendarService;
        const findOrCreate = remoteCalendars.findOrCreateByActorUri.bind(remoteCalendars);
        sandbox.stub(remoteCalendars, 'findOrCreateByActorUri').callsFake(async (actorUri) => {
          const actor = await findOrCreate(actorUri);
          await block(testCalendar.id);
          return actor;
        });

        await inboxService.processFollowAccount(testCalendar, followFrom(BLOCKED_URI));

        expect(await queuedTypes()).toEqual(['Reject']);
        expect(await FollowerCalendarEntity.count()).toBe(0);
        expect(followed).toEqual([]);
      });

      // The tests run on SQLite, which has no such lock, so this checks the
      // request and its order only.
      it('is checked again after locking the canonical URI', async () => {
        const lock = stubActorFollowLock(sandbox);
        const checkBlocks = sandbox.spy(BlockedActorEntity, 'count');
        const storeFollower = sandbox.spy(FollowerCalendarEntity, 'create');

        await inboxService.processFollowAccount(testCalendar, followFrom('https://Remote.Instance.:443/calendars/blocked'));

        expect(lock.callCount).toBe(1);
        const { bind, transaction } = lock.firstCall.args[1] as any;
        expect(bind).toEqual(['https://remote.instance/calendars/blocked']);
        expect(transaction).toBeTruthy();
        expect(checkBlocks.callCount).toBe(2);
        expect(checkBlocks.secondCall.args[0]?.transaction).toBe(transaction);
        expect(lock.firstCall.calledBefore(checkBlocks.secondCall)).toBe(true);
        expect(storeFollower.callCount).toBe(1);
        expect(storeFollower.firstCall.args[1]?.transaction).toBe(transaction);
      });

      it('is not named in any log line above debug', async () => {
        await block(testCalendar.id);
        for (const mock of [infoMock, warnMock, errorMock]) {
          mock.mockClear();
        }

        await inboxService.processFollowAccount(testCalendar, followFrom(BLOCKED_URI));

        const logged = [infoMock, warnMock, errorMock].flatMap(mock => mock.mock.calls);
        expect(logged).toHaveLength(1);
        expect(JSON.stringify(logged)).not.toContain('remote.instance');
      });

      it.each([
        ['an instance-wide block', BLOCKED_URI],
        ['a different host case', 'https://REMOTE.instance/calendars/blocked'],
        ['an explicit default port', 'https://remote.instance:443/calendars/blocked'],
      ])('is rejected for %s', async (_, actorUri) => {
        await block(null);

        await inboxService.processFollowAccount(testCalendar, followFrom(actorUri));

        expect(await queuedTypes()).toEqual(['Reject']);
        expect(await FollowerCalendarEntity.count()).toBe(0);
      });

      it.each([
        ["only another calendar blocked it", BLOCKED_URI],
        ['the blocked actor is another one on its host', 'https://remote.instance/calendars/other'],
      ])('is accepted when %s', async (_, actorUri) => {
        const otherCalendarId = uuidv4();
        await CalendarEntity.create({ id: otherCalendarId, url_name: 'other', account_id: uuidv4(), languages: 'en' });
        await block(actorUri === BLOCKED_URI ? otherCalendarId : testCalendar.id);

        await inboxService.processFollowAccount(testCalendar, followFrom(actorUri));

        expect(await queuedTypes()).toEqual(['Accept']);
        expect(followed).toHaveLength(1);
      });
    });
  });

  describe('processAcceptActivity', () => {
    it('should confirm follow relationship when Accept is received', async () => {
      // Arrange
      const remoteCalendarUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(testCalendar.id, remoteCalendarUrl);
      followActivity.id = 'https://local.instance/calendars/test-calendar/follows/456';

      // Create an Accept activity that references the Follow
      const acceptActivity = {
        type: 'Accept',
        actor: remoteCalendarUrl,
        object: followActivity,
      };

      // Mock CalendarActorEntity that would be found for this AP URL
      const mockCalendarActor = {
        id: 'mock-calendar-actor-uuid',
        actor_type: 'remote',
        calendar_id: null,
        actor_uri: remoteCalendarUrl,
        remote_display_name: null,
        remote_domain: 'remote.instance',
        inbox_url: null,
        shared_inbox_url: null,
        public_key: null,
        private_key: null,
        last_fetched: null,
      };

      const existingFollowing = {
        id: uuidv4(),
        calendar_actor_id: mockCalendarActor.id, // Use UUID, not AP URL
        calendar_id: testCalendar.id,
      };

      // Stub remoteCalendarService to return the mock calendar actor
      sandbox.stub(inboxService.remoteCalendarService, 'getAnyTypeByActorUri').resolves(mockCalendarActor as any);
      const findOneStub = sandbox.stub(FollowingCalendarEntity, 'findOne').resolves(existingFollowing as any);

      // Act
      await inboxService.processAcceptActivity(testCalendar, acceptActivity as any);

      // Assert
      expect(findOneStub.calledOnce).toBe(true);
      expect(findOneStub.firstCall.args[0].where).toMatchObject({
        calendar_actor_id: mockCalendarActor.id, // Check for UUID, not AP URL
        calendar_id: testCalendar.id,
      });
    });

    it('should confirm follow relationship when Accept object is a string URI', async () => {
      // Arrange: Accept with string URI object where hostnames match (Follow Accept)
      const remoteCalendarUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivityUri = 'https://remote.instance/follows/follow-activity-id';

      const acceptActivity = {
        type: 'Accept',
        actor: remoteCalendarUrl,
        object: followActivityUri,
      };

      // Mock CalendarActorEntity that would be found for this AP URL
      const mockCalendarActor = {
        id: 'mock-calendar-actor-uuid',
        actor_type: 'remote',
        calendar_id: null,
        actor_uri: remoteCalendarUrl,
        remote_display_name: null,
        remote_domain: 'remote.instance',
        inbox_url: null,
        shared_inbox_url: null,
        public_key: null,
        private_key: null,
        last_fetched: null,
      };

      const existingFollowing = {
        id: uuidv4(),
        calendar_actor_id: mockCalendarActor.id,
        calendar_id: testCalendar.id,
      };

      // Stub remoteCalendarService to return the mock calendar actor
      sandbox.stub(inboxService.remoteCalendarService, 'getAnyTypeByActorUri').resolves(mockCalendarActor as any);
      const findOneStub = sandbox.stub(FollowingCalendarEntity, 'findOne').resolves(existingFollowing as any);

      // Act
      await inboxService.processAcceptActivity(testCalendar, acceptActivity as any);

      // Assert - should look up remote calendar by actor URI
      expect((inboxService.remoteCalendarService.getAnyTypeByActorUri as sinon.SinonStub).calledOnce).toBe(true);
      expect(findOneStub.calledOnce).toBe(true);
      expect(findOneStub.firstCall.args[0].where).toMatchObject({
        calendar_actor_id: mockCalendarActor.id,
        calendar_id: testCalendar.id,
      });
    });

    it('should emit activitypub:follow:accepted when inline-Follow Accept confirms a known follow', async () => {
      // Arrange: inline-Follow Accept path. The emit is what triggers the
      // backfill worker downstream — without it, follow-backfill never runs.
      const remoteCalendarUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(testCalendar.id, remoteCalendarUrl);
      followActivity.id = 'https://local.instance/calendars/test-calendar/follows/789';

      const acceptActivity = {
        type: 'Accept',
        actor: remoteCalendarUrl,
        object: followActivity,
      };

      const mockCalendarActor = {
        id: 'mock-calendar-actor-uuid',
        actor_uri: remoteCalendarUrl,
      };
      const existingFollowing = {
        id: uuidv4(),
        calendar_actor_id: mockCalendarActor.id,
        calendar_id: testCalendar.id,
      };

      sandbox.stub(inboxService.remoteCalendarService, 'getAnyTypeByActorUri').resolves(mockCalendarActor as any);
      sandbox.stub(FollowingCalendarEntity, 'findOne').resolves(existingFollowing as any);

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:follow:accepted', (payload) => emittedEvents.push(payload));

      // Act
      await inboxService.processAcceptActivity(testCalendar, acceptActivity as any);

      // Assert
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0]).toEqual({
        followingCalendarId: testCalendar.id,
        calendarActorId: mockCalendarActor.id,
        sourceActorUri: remoteCalendarUrl,
      });
    });

    it('should ignore an inline-Follow Accept whose followed actor is on a different host from the sender', async () => {
      // Arrange: a signed actor on attacker.instance replays a (local calendar,
      // followed remote) pair. Acting on it would enqueue backfill against
      // remote.instance on the attacker's behalf.
      const remoteCalendarUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivity = new FollowActivity(testCalendar.id, remoteCalendarUrl);
      followActivity.id = 'https://local.instance/calendars/test-calendar/follows/790';

      const acceptActivity = {
        type: 'Accept',
        actor: 'https://attacker.instance/calendars/attacker',
        object: followActivity,
      };

      const getAnyTypeActorStub = sandbox.stub(inboxService.remoteCalendarService, 'getAnyTypeByActorUri')
        .resolves({ id: 'mock-calendar-actor-uuid', actor_uri: remoteCalendarUrl } as any);
      const findOneStub = sandbox.stub(FollowingCalendarEntity, 'findOne')
        .resolves({ id: uuidv4(), calendar_actor_id: 'mock-calendar-actor-uuid', calendar_id: testCalendar.id } as any);

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:follow:accepted', (payload) => emittedEvents.push(payload));

      // Act
      await inboxService.processAcceptActivity(testCalendar, acceptActivity as any);

      // Assert: no follow lookup and no accepted event, so no backfill is enqueued
      expect(emittedEvents).toHaveLength(0);
      expect(getAnyTypeActorStub.called).toBe(false);
      expect(findOneStub.called).toBe(false);
    });

    it('should emit activitypub:follow:accepted when string-URI Accept confirms a known follow', async () => {
      // Arrange: string-URI Accept path with matching hostnames (Follow Accept).
      const remoteCalendarUrl = 'https://remote.instance/calendars/remote-calendar';
      const followActivityUri = 'https://remote.instance/follows/follow-activity-id';

      const acceptActivity = {
        type: 'Accept',
        actor: remoteCalendarUrl,
        object: followActivityUri,
      };

      const mockCalendarActor = {
        id: 'mock-calendar-actor-uuid',
        actor_uri: remoteCalendarUrl,
      };
      const existingFollowing = {
        id: uuidv4(),
        calendar_actor_id: mockCalendarActor.id,
        calendar_id: testCalendar.id,
      };

      sandbox.stub(inboxService.remoteCalendarService, 'getAnyTypeByActorUri').resolves(mockCalendarActor as any);
      sandbox.stub(FollowingCalendarEntity, 'findOne').resolves(existingFollowing as any);

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:follow:accepted', (payload) => emittedEvents.push(payload));

      // Act
      await inboxService.processAcceptActivity(testCalendar, acceptActivity as any);

      // Assert
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0]).toEqual({
        followingCalendarId: testCalendar.id,
        calendarActorId: mockCalendarActor.id,
        sourceActorUri: remoteCalendarUrl,
      });
    });

    it('should name the followed calendar when the accepted follow is of a calendar on this instance', async () => {
      // Arrange: a same-instance follow stores the followed actor as
      // actor_type 'local'; its Accept arrives by local dispatch.
      const followedActorUri = 'https://pavillion.dev/calendars/organizer';
      const followActivity = new FollowActivity(testCalendar.id, followedActorUri);
      followActivity.id = 'https://pavillion.dev/calendars/test-calendar/follows/791';

      const acceptActivity = {
        type: 'Accept',
        actor: followedActorUri,
        object: followActivity,
      };

      const followedActor = {
        id: 'local-calendar-actor-uuid',
        actorType: 'local',
        calendarId: 'organizer-calendar-uuid',
        actorUri: followedActorUri,
      };

      sandbox.stub(inboxService.remoteCalendarService, 'getAnyTypeByActorUri').resolves(followedActor as any);
      sandbox.stub(FollowingCalendarEntity, 'findOne')
        .resolves({ id: uuidv4(), calendar_actor_id: followedActor.id, calendar_id: testCalendar.id } as any);

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:follow:accepted', (payload) => emittedEvents.push(payload));

      // Act
      await inboxService.processAcceptActivity(testCalendar, acceptActivity as any);

      // Assert
      expect(emittedEvents).toEqual([{
        followingCalendarId: testCalendar.id,
        calendarActorId: followedActor.id,
        sourceActorUri: followedActorUri,
        followedCalendarId: followedActor.calendarId,
      }]);
    });

  });

  describe('processUnfollowAccount', () => {
    // A follower calendar on this instance: its actor is stored as
    // actor_type 'local', as followCalendar leaves it.
    const followerActorUri = 'https://pavillion.dev/calendars/local-follower';
    const followId = `${followerActorUri}/follows/${uuidv4()}`;
    let followerActorId: string;
    let followRow: ActivityPubInboxMessageEntity;

    beforeEach(async () => {
      const followerCalendarId = uuidv4();
      await CalendarEntity.create({
        id: followerCalendarId,
        url_name: 'local-follower',
        account_id: uuidv4(),
        languages: 'en',
      });
      followerActorId = uuidv4();
      await CalendarActorEntity.create({
        id: followerActorId,
        actor_type: 'local',
        actor_uri: followerActorUri,
        calendar_id: followerCalendarId,
        remote_display_name: null,
        remote_domain: null,
        private_key: null,
      });
      await FollowerCalendarEntity.create({
        id: uuidv4(),
        calendar_actor_id: followerActorId,
        calendar_id: testCalendar.id,
      });
      followRow = await ActivityPubInboxMessageEntity.create({
        id: followId,
        calendar_id: testCalendar.id,
        type: 'Follow',
        message_time: new Date(),
        message: { id: followId, type: 'Follow', actor: followerActorUri, object: 'https://pavillion.dev/calendars/test-calendar' },
        auth_source: 'local_dispatch',
        processed_status: 'ok',
      });
      sandbox.stub(console, 'warn');
      sandbox.stub(console, 'error');
    });

    const undoRow = (actor: string, authOrigin: string) => ActivityPubInboxMessageEntity.build({
      id: `${actor}/undo/${uuidv4()}`,
      calendar_id: testCalendar.id,
      type: 'Undo',
      message_time: new Date(),
      message: { type: 'Undo', actor, object: followId },
      auth_source: 'http_signature',
      auth_origin: authOrigin,
    });

    const countFollowers = () => FollowerCalendarEntity.count({
      where: { calendar_actor_id: followerActorId, calendar_id: testCalendar.id },
    });

    it('should remove the follower row when a local follower undoes its Follow by local dispatch', async () => {
      await inboxService.processUnfollowAccount(testCalendar, followRow, undefined, { trustLocalOrigin: true });

      expect(await countFollowers()).toBe(0);
    });

    it('should remove the follower row when a local-dispatch Undo carries the actor of the stored Follow', async () => {
      const undo = undoRow(followerActorUri, 'https://pavillion.dev');

      await inboxService.processUnfollowAccount(testCalendar, followRow, undo, { trustLocalOrigin: true });

      expect(await countFollowers()).toBe(0);
    });

    it('should keep the follower row when a local-dispatch Undo is not by the actor of the stored Follow', async () => {
      const undo = undoRow('https://pavillion.dev/calendars/someone-else', 'https://pavillion.dev');

      await inboxService.processUnfollowAccount(testCalendar, followRow, undo, { trustLocalOrigin: true });

      expect(await countFollowers()).toBe(1);
    });

    it('should keep the follower row when an HTTP Undo names a local actor but was authenticated against another origin', async () => {
      const undo = undoRow(followerActorUri, 'https://remote.example');

      await inboxService.processUnfollowAccount(testCalendar, followRow, undo);

      expect(await countFollowers()).toBe(1);
    });

    it('should keep the follower row when the Undo actor is not the actor of the stored Follow', async () => {
      const undo = undoRow('https://pavillion.dev/calendars/someone-else', 'https://pavillion.dev');

      await inboxService.processUnfollowAccount(testCalendar, followRow, undo);

      expect(await countFollowers()).toBe(1);
    });
  });

  describe('processShareEvent', () => {
    it('should emit activitypub:event:reposted when a local event is announced', async () => {
      // Arrange: actor and object must be on the same domain (domain-match security check)
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const localEventId = uuidv4();
      const apObjectId = `https://remote.instance/events/${localEventId}`;

      // Create EventObjectEntity tracking the AP identity for this local event
      // (EventObjectEntity has no FK to EventEntity, so no media table needed)
      await EventObjectEntity.create({
        event_id: localEventId,
        ap_id: apObjectId,
        attributed_to: 'https://remote.instance/calendars/test-calendar',
      });

      // Stub calendarInterface.getEventById to return a local event (has calendarId)
      const localEvent = new CalendarEvent(localEventId, testCalendar.id);
      sandbox.stub(calendarInterface, 'getEventById').resolves(localEvent);

      const announceActivity = new AnnounceActivity(remoteActorUrl, apObjectId);

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:event:reposted', (payload) => emittedEvents.push(payload));

      // Stub EventActivityEntity to skip DB write
      sandbox.stub(EventActivityEntity, 'findOne').resolves(null);
      sandbox.stub(EventActivityEntity, 'create').resolves({} as any);

      // Act
      await inboxService.processShareEvent(testCalendar, announceActivity);

      // Assert
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].eventId).toBe(localEventId);
      expect(emittedEvents[0].calendarId).toBe(testCalendar.id);
      expect(emittedEvents[0].provenance).toBe('federated-inbound');
      expect(emittedEvents[0].reposterUrl).toBe(remoteActorUrl);
      // With no cached display name the payload omits reposterDisplayName so
      // the notifications handler falls back to its URI resolution.
      expect(emittedEvents[0].reposterDisplayName).toBeUndefined();
    });

    it('should not emit activitypub:event:reposted again for a share already recorded', async () => {
      // Arrange: the same Announce reaching a second local follower, or a
      // same-instance follow replaying the sharer's past Announces, finds the
      // share already recorded and is not a new repost.
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const localEventId = uuidv4();
      const apObjectId = `https://remote.instance/events/${localEventId}`;

      await EventObjectEntity.create({
        event_id: localEventId,
        ap_id: apObjectId,
        attributed_to: 'https://remote.instance/calendars/test-calendar',
      });
      sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(localEventId, testCalendar.id));

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:event:reposted', (payload) => emittedEvents.push(payload));

      sandbox.stub(EventActivityEntity, 'findOne').resolves({ id: uuidv4() } as any);
      const createStub = sandbox.stub(EventActivityEntity, 'create').resolves({} as any);

      // Act
      await inboxService.processShareEvent(testCalendar, new AnnounceActivity(remoteActorUrl, apObjectId));

      // Assert
      expect(createStub.called).toBe(false);
      expect(emittedEvents).toHaveLength(0);
    });

    it('should not emit activitypub:event:reposted when a remote (non-local) event is announced', async () => {
      // Arrange: actor and object must be on the same domain (domain-match security check)
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const remoteEventId = uuidv4();
      const apObjectId = 'https://remote.instance/events/remote-event-123';

      // Create EventObjectEntity for the remote event
      await EventObjectEntity.create({
        event_id: remoteEventId,
        ap_id: apObjectId,
        attributed_to: 'https://remote.instance/calendars/their-calendar',
      });

      // Stub calendarInterface.getEventById to return a remote event (calendarId is null)
      const remoteEvent = new CalendarEvent(remoteEventId, null);
      sandbox.stub(calendarInterface, 'getEventById').resolves(remoteEvent);

      const announceActivity = new AnnounceActivity(remoteActorUrl, apObjectId);

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:event:reposted', (payload) => emittedEvents.push(payload));

      // Stub EventActivityEntity to skip DB write
      sandbox.stub(EventActivityEntity, 'findOne').resolves(null);
      sandbox.stub(EventActivityEntity, 'create').resolves({} as any);

      // Act
      await inboxService.processShareEvent(testCalendar, announceActivity);

      // Assert - no event emitted for remote events
      expect(emittedEvents).toHaveLength(0);
    });

    it('should use remoteDisplayName as reposterDisplayName when available', async () => {
      // Arrange: actor and object must be on the same domain (domain-match security check)
      const remoteActorUrl = 'https://remote.instance/calendars/remote-calendar';
      const displayName = 'Remote Calendar Name';
      const localEventId = uuidv4();
      const apObjectId = `https://remote.instance/events/${localEventId}`;

      // Pre-create CalendarActorEntity with display name
      await CalendarActorEntity.create({
        id: uuidv4(),
        actor_type: 'remote',
        actor_uri: remoteActorUrl,
        remote_display_name: displayName,
        remote_domain: 'remote.instance',
        calendar_id: null,
        private_key: null,
      });

      // Create EventObjectEntity
      await EventObjectEntity.create({
        event_id: localEventId,
        ap_id: apObjectId,
        attributed_to: 'https://remote.instance/calendars/test-calendar',
      });

      // Stub calendarInterface.getEventById to return a local event
      const localEvent = new CalendarEvent(localEventId, testCalendar.id);
      sandbox.stub(calendarInterface, 'getEventById').resolves(localEvent);

      const announceActivity = new AnnounceActivity(remoteActorUrl, apObjectId);

      const emittedEvents: any[] = [];
      eventBus.on('activitypub:event:reposted', (payload) => emittedEvents.push(payload));

      sandbox.stub(EventActivityEntity, 'findOne').resolves(null);
      sandbox.stub(EventActivityEntity, 'create').resolves({} as any);

      // Act
      await inboxService.processShareEvent(testCalendar, announceActivity);

      // Assert
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].reposterDisplayName).toBe(displayName);
    });

    describe('attributedTo host pin', () => {
      const OBJECT_HOST = 'objhost.example';
      const ANNOUNCER = `https://${OBJECT_HOST}/calendars/announcer`;
      const SAME_HOST_PERSON = `https://${OBJECT_HOST}/users/alice`;
      const FOREIGN_ACTOR = 'https://evil.example/calendars/victim';

      let addRemoteEventStub: sinon.SinonStub;
      let rejectionSpy: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        addRemoteEventStub = sandbox.stub(calendarInterface, 'addRemoteEvent').resolves({} as CalendarEvent);
        sandbox.stub(calendarInterface, 'getEventById').resolves(undefined);
        rejectionSpy = vi.spyOn(rejectionLogger, 'logActivityRejection').mockImplementation(() => {});
      });

      afterEach(() => {
        vi.restoreAllMocks();
      });

      const newObjectId = () => `https://${OBJECT_HOST}/events/${uuidv4()}`;

      /**
       * Announces a not-yet-held object whose fetched body is `{ id, type, ...body }`
       * and asserts processShareEvent resolves without throwing.
       */
      async function announce(
        body: Record<string, unknown>,
        { actor = ANNOUNCER, apObjectId = newObjectId() }: { actor?: string; apObjectId?: string } = {},
      ): Promise<string> {
        vi.spyOn(remoteFetch, 'fetchRemoteObject').mockResolvedValue({
          id: apObjectId,
          type: 'Event',
          startTime: '2030-01-01T10:00:00Z',
          ...body,
        } as any);
        await expect(
          inboxService.processShareEvent(testCalendar, new AnnounceActivity(actor, apObjectId)),
        ).resolves.toBeUndefined();
        return apObjectId;
      }

      async function expectRejected(apObjectId: string): Promise<void> {
        expect(await EventObjectEntity.findOne({ where: { ap_id: apObjectId } })).toBeNull();
        expect(addRemoteEventStub.called).toBe(false);
        expect(rejectionSpy).toHaveBeenCalledWith(expect.objectContaining({
          rejection_type: 'domain_mismatch',
          activity_type: 'Announce',
        }));
      }

      async function storedAttribution(apObjectId: string): Promise<string | null | undefined> {
        const row = await EventObjectEntity.findOne({ where: { ap_id: apObjectId } });
        return row?.attributed_to;
      }

      it('should reject an Announce whose attributedTo is on another host', async () => {
        const apObjectId = await announce({ attributedTo: FOREIGN_ACTOR });
        await expectRejected(apObjectId);
      });

      it('should reject an Announce with no attributedTo from an announcer on another host', async () => {
        // The takeover case: storing nothing leaves no object for a later
        // Update or Delete from this announcer to own.
        const apObjectId = await announce({}, { actor: FOREIGN_ACTOR });
        await expectRejected(apObjectId);
      });

      it('should reject an Announce whose fetched body claims an id on another host', async () => {
        const apObjectId = await announce({
          id: 'https://evil.example/events/elsewhere',
          attributedTo: ANNOUNCER,
        });
        await expectRejected(apObjectId);
      });

      it.each<[string, Record<string, unknown>, string?]>([
        ['an empty array', { attributedTo: [] }],
        ['an empty string', { attributedTo: '' }],
        ['a number', { attributedTo: 42 }],
        ['an array holding an empty object', { attributedTo: [{}] }],
        ['an object with a non-string id', { attributedTo: { id: 42 } }],
        ['an http:// URI on the object host', { attributedTo: `http://${OBJECT_HOST}/calendars/announcer` }],
        ['a javascript: URI', { attributedTo: 'javascript:alert(1)' }],
        ['an unparseable string', { attributedTo: 'not a uri' }],
        ['a userinfo trick', { attributedTo: `https://${OBJECT_HOST}@evil.example/x` }],
        ['a suffix host', { attributedTo: `https://${OBJECT_HOST}.evil.example/calendars/x` }],
        ['a lookalike prefix host', { attributedTo: `https://evil-${OBJECT_HOST}/calendars/x` }],
        ['null with an announcer on another host', { attributedTo: null }, FOREIGN_ACTOR],
      ])('should reject an Announce whose attributedTo is %s', async (_label, body, actor) => {
        const apObjectId = await announce(body, { actor: actor ?? ANNOUNCER });
        await expectRejected(apObjectId);
      });

      it('should log a rejection reason naming hostnames only', async () => {
        await announce({ attributedTo: `${FOREIGN_ACTOR}?secret=1` });

        expect(rejectionSpy).toHaveBeenCalledOnce();
        expect(rejectionSpy.mock.calls[0][0]).toMatchObject({
          actor_uri: ANNOUNCER,
          actor_domain: OBJECT_HOST,
          calendar_id: testCalendar.id,
          calendar_url_name: testCalendar.urlName,
          reason: `attributedTo not pinned to object host ${OBJECT_HOST} (announcer host ${OBJECT_HOST})`,
        });
      });

      it.each<[string, Record<string, unknown>, string]>([
        ['a same-host string as-is', { attributedTo: SAME_HOST_PERSON }, SAME_HOST_PERSON],
        ['a same hostname on another port', { attributedTo: `https://${OBJECT_HOST}:8443/users/alice` }, `https://${OBJECT_HOST}:8443/users/alice`],
        ['an {id} object as its id', { attributedTo: { id: SAME_HOST_PERSON } }, SAME_HOST_PERSON],
        ['[foreign, same-host] as the second', { attributedTo: [FOREIGN_ACTOR, SAME_HOST_PERSON] }, SAME_HOST_PERSON],
        ['[same-host person, announcer] as the announcer', { attributedTo: [SAME_HOST_PERSON, ANNOUNCER] }, ANNOUNCER],
        ['no attributedTo as the same-host announcer', {}, ANNOUNCER],
        ['attributedTo: null as the same-host announcer', { attributedTo: null }, ANNOUNCER],
      ])('should store %s', async (_label, body, expected) => {
        const apObjectId = await announce(body);

        expect(await storedAttribution(apObjectId)).toBe(expected);
        expect(addRemoteEventStub.calledOnce).toBe(true);
        expect(rejectionSpy).not.toHaveBeenCalled();
      });

      // ap_event_object.attributed_to is VARCHAR(255)
      const sameHostActorOfLength = (length: number): string => {
        const prefix = `https://${OBJECT_HOST}/users/`;
        return prefix + 'a'.repeat(length - prefix.length);
      };

      it('should reject an Announce whose only attributedTo will not fit the column', async () => {
        const apObjectId = await announce({ attributedTo: sameHostActorOfLength(256) });
        await expectRejected(apObjectId);
      });

      it('should skip an over-long attributedTo in favour of one that fits', async () => {
        const apObjectId = await announce({ attributedTo: [sameHostActorOfLength(256), SAME_HOST_PERSON] });

        expect(await storedAttribution(apObjectId)).toBe(SAME_HOST_PERSON);
        expect(addRemoteEventStub.calledOnce).toBe(true);
        expect(rejectionSpy).not.toHaveBeenCalled();
      });

      it('should reject an Announce with no attributedTo from an over-long announcer', async () => {
        const apObjectId = await announce({}, { actor: sameHostActorOfLength(256) });
        await expectRejected(apObjectId);
      });

      it('should store an attributedTo that exactly fills the column', async () => {
        const actor = sameHostActorOfLength(255);
        const apObjectId = await announce({ attributedTo: actor });

        expect(await storedAttribution(apObjectId)).toBe(actor);
        expect(addRemoteEventStub.calledOnce).toBe(true);
      });

      it('should pass the pinned attribution to parseInboundEvent so a hidden schedule survives', async () => {
        // The raw array fails the origin gate (no parseable host); only the
        // pinned same-host value lets hideFromPublic through.
        await announce({
          attributedTo: [FOREIGN_ACTOR, SAME_HOST_PERSON],
          'pavillion:schedules': [
            { id: 's1', start: '2030-04-15T09:00:00Z', isException: true, hideFromPublic: false },
          ],
        });

        const eventParams = addRemoteEventStub.firstCall.args[1];
        expect(eventParams.schedules[0].hideFromPublic).toBe(false);
      });

      it('should not refetch or re-pin an object already held', async () => {
        const apObjectId = newObjectId();
        await EventObjectEntity.create({
          event_id: uuidv4(),
          ap_id: apObjectId,
          attributed_to: SAME_HOST_PERSON,
        });
        const fetchSpy = vi.spyOn(remoteFetch, 'fetchRemoteObject');

        await inboxService.processShareEvent(testCalendar, new AnnounceActivity(ANNOUNCER, apObjectId));

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(await storedAttribution(apObjectId)).toBe(SAME_HOST_PERSON);
      });
    });
  });
});

describe('ProcessInboxService - checkAndPerformAutoRepost repost emission', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('test-calendar-id', 'test-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Test Calendar';

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    // Suppress console output during tests
    sandbox.stub(console, 'log');
    sandbox.stub(console, 'warn');
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  it('should emit activitypub:event:reposted for auto-repost of a locally-owned event (pv-d84j.2)', async () => {
    // Auto-repost path: a remote calendar's Announce of a locally-owned
    // event triggers our calendar to auto-repost. The notifications
    // emission must fire so source-calendar editors learn about the
    // repost. Gated on event.calendarId !== null because a remote-origin
    // event has no local source calendar to address.
    const sourceActorUri = 'https://remote.instance/calendars/source-calendar';
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    const sourceCalendarId = uuidv4();

    const remoteCalendarActorId = uuidv4();
    await CalendarActorEntity.create({
      id: remoteCalendarActorId,
      actor_type: 'remote',
      actor_uri: sourceActorUri,
      remote_display_name: null,
      remote_domain: 'remote.instance',
      calendar_id: null,
      private_key: null,
    });
    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: testCalendar.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });
    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: sourceActorUri,
    });

    // Locally-owned event — has a real calendarId.
    const event = new CalendarEvent(eventId, sourceCalendarId);
    sandbox.stub(calendarInterface, 'getEventById').resolves(event);
    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();

    const repostedPayloads: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => repostedPayloads.push(payload));

    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    expect(repostedPayloads).toHaveLength(1);
    const payload = repostedPayloads[0];
    expect(payload.eventId).toBe(eventId);
    expect(payload.calendarId).toBe(sourceCalendarId);
    expect(payload.provenance).toBe('local-auto');
    expect(payload.reposterCalendarId).toBe(testCalendar.id);
    // Reposter URL is the local actor URL for the reposting calendar.
    expect(payload.reposterUrl).toMatch(/\/calendars\//);
    // testCalendar has no populated content name, so the emit-time display
    // name is omitted and the notifications handler's local-actor resolver
    // supplies the display name from the URI instead.
    expect(payload.reposterDisplayName).toBeUndefined();
  });

  it('should not emit activitypub:event:reposted when the auto-reposted event is remote-origin (pv-d84j.2)', async () => {
    // Only fire the repost emission for locally-owned events. Remote-origin
    // events have no local source calendar editors to notify.
    const sourceActorUri = 'https://remote.instance/calendars/source-calendar';
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;

    const remoteCalendarActorId = uuidv4();
    await CalendarActorEntity.create({
      id: remoteCalendarActorId,
      actor_type: 'remote',
      actor_uri: sourceActorUri,
      remote_display_name: null,
      remote_domain: 'remote.instance',
      calendar_id: null,
      private_key: null,
    });
    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: testCalendar.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });
    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: sourceActorUri,
    });

    // Remote-origin event: calendarId is null.
    const event = new CalendarEvent(eventId, null);
    sandbox.stub(calendarInterface, 'getEventById').resolves(event);
    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();

    const repostedPayloads: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => repostedPayloads.push(payload));

    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    // Emission suppressed for remote-origin events; the auto-repost itself
    // (SharedEventEntity + outbox) still happened above.
    expect(repostedPayloads).toHaveLength(0);
  });

  it('should not emit activitypub:event:reposted when auto-repost policy is disabled', async () => {
    // Arrange
    const sourceActorUri = 'https://remote.instance/calendars/source-calendar';
    const eventApId = `https://remote.instance/events/${uuidv4()}`;

    const remoteCalendarActorId = uuidv4();
    await CalendarActorEntity.create({
      id: remoteCalendarActorId,
      actor_type: 'remote',
      actor_uri: sourceActorUri,
      remote_display_name: null,
      remote_domain: 'remote.instance',
      calendar_id: null,
      private_key: null,
    });

    // auto_repost_originals is false
    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: testCalendar.id,
      auto_repost_originals: false,
      auto_repost_reposts: false,
    });

    const emittedEvents: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => emittedEvents.push(payload));

    // Act
    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    // Assert - no emission when policy disabled
    expect(emittedEvents).toHaveLength(0);
  });

});

describe('ProcessInboxService - checkAndPerformAutoRepost dismissal gating', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  const sourceActorUri = 'https://remote.instance/calendars/source-calendar';

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('test-calendar-id', 'test-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Test Calendar';

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    // Ensure FK enforcement is off for this describe — other test files may
    // leave `PRAGMA foreign_keys = ON` set on the shared SQLite connection.
    // setupActivityPubSchema() does not sync the full EventEntity graph.
    const db = (await import('@/server/common/entity/db')).default;
    await db.query('PRAGMA foreign_keys = OFF');

    sandbox.stub(console, 'log');
    sandbox.stub(console, 'warn');
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
    // Restore connection-wide pragma so neighboring test files are not
    // affected by the OFF state set in beforeEach.
    const db = (await import('@/server/common/entity/db')).default;
    await db.query('PRAGMA foreign_keys = ON');
  });

  async function seedAutoRepostPrerequisites(eventId: string, eventApId: string) {
    const remoteCalendarActorId = uuidv4();
    await CalendarActorEntity.create({
      id: remoteCalendarActorId,
      actor_type: 'remote',
      actor_uri: sourceActorUri,
      remote_display_name: null,
      remote_domain: 'remote.instance',
      calendar_id: null,
      private_key: null,
    });

    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: testCalendar.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });

    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: sourceActorUri,
    });
  }

  it('skips SharedEventEntity creation and outbox write when a dismissal exists', async () => {
    // Arrange
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedAutoRepostPrerequisites(eventId, eventApId);

    // Sticky dismissal for this (event_id, calendar_id) pair
    await RepostDismissalEntity.create({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: testCalendar.id,
    });

    // Stubs for downstream calls that should NOT be reached. addToOutbox
    // persists via ActivityPubOutboxMessageEntity.build(...).save(), NOT
    // .create(), so the outbox guard must spy on prototype.save — a spy on
    // .create would pass vacuously even if the early return regressed and
    // addToOutbox actually ran.
    const sharedCreateSpy = sandbox.spy(SharedEventEntity, 'create');
    const outboxSaveSpy = sandbox.spy(ActivityPubOutboxMessageEntity.prototype, 'save');
    const categorySpy = sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
    const getEventByIdSpy = sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(eventId, null));

    const emittedEvents: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => emittedEvents.push(payload));

    // Act
    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    // Assert
    expect(sharedCreateSpy.called).toBe(false);
    expect(outboxSaveSpy.called).toBe(false);
    expect(categorySpy.called).toBe(false);
    expect(getEventByIdSpy.called).toBe(false);
    expect(emittedEvents).toHaveLength(0);

    // The dismissal row should still be present after the skip.
    const remaining = await RepostDismissalEntity.count({
      where: { event_id: eventId, calendar_id: testCalendar.id },
    });
    expect(remaining).toBe(1);

    // And no SharedEventEntity row should have been persisted.
    const shares = await SharedEventEntity.count({
      where: { event_id: eventId, calendar_id: testCalendar.id },
    });
    expect(shares).toBe(0);
  });

  it('creates SharedEventEntity normally when no dismissal exists', async () => {
    // Arrange
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedAutoRepostPrerequisites(eventId, eventApId);

    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
    // Locally-owned event so the happy path also fires the repost emission.
    sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(eventId, uuidv4()));

    // Counterpart to the skip-path guard: positively assert the outbox WAS
    // written on the non-dismissed happy path, spying on the same
    // prototype.save the real addToOutbox uses.
    const outboxSaveSpy = sandbox.spy(ActivityPubOutboxMessageEntity.prototype, 'save');

    const emittedEvents: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => emittedEvents.push(payload));

    // Act
    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    // Assert - the existing behavior is preserved.
    const shares = await SharedEventEntity.count({
      where: { event_id: eventId, calendar_id: testCalendar.id },
    });
    expect(shares).toBe(1);

    expect(emittedEvents).toHaveLength(1);

    // The auto-repost cascade must have enqueued at least one outbox message.
    expect(outboxSaveSpy.called).toBe(true);
  });

  it('isolates dismissals per calendar: a dismissal on calendar A does not affect calendar B', async () => {
    // Arrange — two calendars both follow the same remote source with
    // auto_repost_originals: true. Only calendar A has a dismissal for the
    // event. The inbox dismissal lookup MUST scope by calendar_id; otherwise
    // calendar B would incorrectly skip the share.
    const calendarA = testCalendar; // already set up in beforeEach
    const calendarBId = uuidv4();
    const calendarB = new Calendar(calendarBId, 'test-calendar-b');
    calendarB.addContent('en', new CalendarContent('en'));
    calendarB.content('en').title = 'Test Calendar B';

    await CalendarEntity.create({
      id: calendarB.id,
      url_name: calendarB.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;

    // Seed the remote actor + EventObjectEntity once
    const remoteCalendarActorId = uuidv4();
    await CalendarActorEntity.create({
      id: remoteCalendarActorId,
      actor_type: 'remote',
      actor_uri: sourceActorUri,
      remote_display_name: null,
      remote_domain: 'remote.instance',
      calendar_id: null,
      private_key: null,
    });

    // Both calendars follow the same remote actor
    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: calendarA.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });
    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: calendarB.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });

    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: sourceActorUri,
    });

    // Dismissal exists ONLY for (eventId, calendarA)
    await RepostDismissalEntity.create({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: calendarA.id,
    });

    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
    sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(eventId, null));

    // Act — calendar A first (should be skipped by dismissal guard)
    await (inboxService as any).checkAndPerformAutoRepost(
      calendarA, sourceActorUri, eventApId, true, true,
    );

    let sharesA = await SharedEventEntity.count({
      where: { event_id: eventId, calendar_id: calendarA.id },
    });
    expect(sharesA).toBe(0);

    // Act — calendar B next (no dismissal, should create the share)
    await (inboxService as any).checkAndPerformAutoRepost(
      calendarB, sourceActorUri, eventApId, true, true,
    );

    const sharesB = await SharedEventEntity.count({
      where: { event_id: eventId, calendar_id: calendarB.id },
    });
    expect(sharesB).toBe(1);

    // Re-confirm calendar A still has zero shares (calendar B's processing
    // must not have leaked into calendar A's state).
    sharesA = await SharedEventEntity.count({
      where: { event_id: eventId, calendar_id: calendarA.id },
    });
    expect(sharesA).toBe(0);

    // Calendar A's dismissal row should be untouched.
    const dismissalsA = await RepostDismissalEntity.count({
      where: { event_id: eventId, calendar_id: calendarA.id },
    });
    expect(dismissalsA).toBe(1);

    // Calendar B should have NO dismissal row (sharing does not create one).
    const dismissalsB = await RepostDismissalEntity.count({
      where: { event_id: eventId, calendar_id: calendarB.id },
    });
    expect(dismissalsB).toBe(0);
  });
});

describe('ProcessInboxService - checkAndPerformAutoRepost paired Note emission', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  const sourceActorUri = 'https://remote.instance/calendars/source-calendar';

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('test-calendar-id', 'test-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Test Calendar';

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    // Other test files may leave `PRAGMA foreign_keys = ON` on the shared
    // SQLite connection. The auto-repost path persists rows referencing
    // EventEntity which setupActivityPubSchema() does not sync.
    const db = (await import('@/server/common/entity/db')).default;
    await db.query('PRAGMA foreign_keys = OFF');

    sandbox.stub(console, 'log');
    sandbox.stub(console, 'warn');
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
    const db = (await import('@/server/common/entity/db')).default;
    await db.query('PRAGMA foreign_keys = ON');
  });

  async function seedAutoRepostPrerequisites(eventId: string, eventApId: string) {
    const remoteCalendarActorId = uuidv4();
    await CalendarActorEntity.create({
      id: remoteCalendarActorId,
      actor_type: 'remote',
      actor_uri: sourceActorUri,
      remote_display_name: null,
      remote_domain: 'remote.instance',
      calendar_id: null,
      private_key: null,
    });

    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: testCalendar.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });

    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: sourceActorUri,
    });
  }

  function buildReconstitutedEvent(eventId: string): CalendarEvent {
    // Mirrors the shape the inbox cascade hands to NoteObject: a CalendarEvent
    // with at least one language of content so the Note serialization produces
    // a non-empty `name`/`content` payload.
    const event = new CalendarEvent(eventId, null);
    event.addContent(new CalendarEventContent('en', 'Reposted Event', ''));
    return event;
  }

  it('emits paired Announce(Event) + Create(Note) on cascade, with Note attributed to the reposting calendar', async () => {
    // Arrange
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedAutoRepostPrerequisites(eventId, eventApId);

    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));

    // Capture activities at outbox-enqueue time so assertions see the
    // in-memory `NoteObject` instance (with its serialization methods
    // intact) rather than the JSON-stringified shape from the DB row.
    const enqueuedActivities: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueuedActivities.push(activity));

    // Act
    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    // Assert — paired Announce(Event) and Create(Note) in order.
    const announces = enqueuedActivities.filter(a => a.type === 'Announce');
    const creates = enqueuedActivities.filter(a => a.type === 'Create');
    expect(announces.length).toBe(1);
    expect(creates.length).toBe(1);

    // Announce wraps the remote event IRI directly (string object form).
    expect(announces[0].object).toBe(eventApId);
    expect(announces[0].to).toContain('https://www.w3.org/ns/activitystreams#Public');

    // Create wraps a NoteObject attributed to the reposting calendar's actor
    // URL. The remote canonical IRI is carried via `urlOverride` and surfaces
    // in the AS payload as `url` after `toActivityPubObject()` runs it through
    // sanitizeExternalUrlHref.
    const createActivity = creates[0];
    expect(createActivity.object.type).toBe('Note');
    expect(createActivity.object.attributedTo).toContain('/calendars/test-calendar');
    expect(createActivity.to).toContain('https://www.w3.org/ns/activitystreams#Public');
    expect(createActivity.cc[0]).toContain('/calendars/test-calendar/followers');

    // Serialize the Note via its toActivityPubObject() to verify the
    // post-sanitization `url` field — that path is what the wire payload
    // hits via ActivityPubActivity.toObject() at delivery time.
    const apForm = createActivity.object.toActivityPubObject();
    expect(apForm.url).toBe(eventApId);
  });

  it.each(['open', 'not_open'] as const)('addresses the Announce and Create(Note) of an event with audience %s', async (audience) => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedAutoRepostPrerequisites(eventId, eventApId);
    await FollowingCalendarEntity.update({ auto_repost_not_open: true }, { where: { calendar_id: testCalendar.id } });
    const event = buildReconstitutedEvent(eventId);
    event.audience = audience;
    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
    sandbox.stub(calendarInterface, 'getEventById').resolves(event);
    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    await inboxInternals(inboxService).checkAndPerformAutoRepost(testCalendar, sourceActorUri, eventApId, true, true);

    const addressing = addressingFor(testCalendar, audience);
    expect(enqueued.map(activity => activity.type)).toEqual(['Announce', 'Create']);
    expect(enqueued[0]).toMatchObject({ object: eventApId, ...addressing });
    expect(enqueued[1]).toMatchObject(addressing);
    expect(enqueued[1].object.toActivityPubObject()).toMatchObject({ type: 'Note', ...addressing });
  });

  it('suppresses both Announce(Event) and Create(Note) when a DEC-008 dismissal exists', async () => {
    // Arrange
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedAutoRepostPrerequisites(eventId, eventApId);

    // Sticky dismissal for this (event_id, calendar_id) pair — gate must
    // suppress BOTH paired activities together.
    await RepostDismissalEntity.create({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: testCalendar.id,
    });

    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));

    const enqueuedActivities: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueuedActivities.push(activity));

    // Act
    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    // Assert — neither Event nor Note activity should reach the outbox.
    expect(enqueuedActivities.filter(a => a.type === 'Announce').length).toBe(0);
    expect(enqueuedActivities.filter(a => a.type === 'Create').length).toBe(0);
  });

  it('emits the Note with `url` omitted when the remote canonical IRI uses an invalid scheme', async () => {
    // Arrange — remote canonical IRI uses a javascript: scheme. NoteObject
    // must validate via sanitizeExternalUrlHref and drop the `url` field
    // rather than propagating a dangerous href to Mastodon followers.
    const eventId = uuidv4();
    const eventApId = 'javascript:alert(1)';

    // Seed prerequisites manually because seedAutoRepostPrerequisites stores
    // attributed_to keyed off sourceActorUri but the EventObjectEntity needs
    // the malformed ap_id as the lookup key for checkAndPerformAutoRepost.
    const remoteCalendarActorId = uuidv4();
    await CalendarActorEntity.create({
      id: remoteCalendarActorId,
      actor_type: 'remote',
      actor_uri: sourceActorUri,
      remote_display_name: null,
      remote_domain: 'remote.instance',
      calendar_id: null,
      private_key: null,
    });
    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: testCalendar.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });
    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: sourceActorUri,
    });

    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));

    const enqueuedActivities: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueuedActivities.push(activity));

    // Act
    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    // Assert — paired Create(Note) still emitted, but the AP-serialized
    // payload omits `url` because sanitizeExternalUrlHref rejects the
    // javascript: scheme. The Note itself MUST still be emitted so
    // Mastodon followers still see a post for the re-shared event.
    const creates = enqueuedActivities.filter(a => a.type === 'Create');
    expect(creates.length).toBe(1);
    const note = creates[0].object;
    expect(note.type).toBe('Note');
    const apForm = note.toActivityPubObject();
    expect(apForm.url).toBeUndefined();
  });

  describe('addressing and audience guards', () => {
    const followersUrl = `${sourceActorUri}/followers`;
    let eventId: string;
    let eventApId: string;
    let event: CalendarEvent;
    let getEventByIdStub: sinon.SinonStub;

    beforeEach(async () => {
      eventId = uuidv4();
      eventApId = `https://remote.instance/events/${eventId}`;
      await seedAutoRepostPrerequisites(eventId, eventApId);
      sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
      event = buildReconstitutedEvent(eventId);
      getEventByIdStub = sandbox.stub(calendarInterface, 'getEventById').resolves(event);
    });

    const countShares = () => SharedEventEntity.count({ where: { event_id: eventId, calendar_id: testCalendar.id } });
    const outboxTypes = async () => (await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: testCalendar.id } }))
      .map(row => row.type)
      .sort();

    const createAddressedTo = (addressing: { to: string[]; cc?: string[] }) => CreateActivity.fromObject({
      type: 'Create',
      id: `${eventApId}/create`,
      actor: sourceActorUri,
      ...addressing,
      object: { type: 'Event', id: eventApId, attributedTo: sourceActorUri, name: 'Concert', ...addressing },
    })!;

    const announceAddressedTo = (addressing: { to?: string | string[]; cc?: string | string[] }) => AnnounceActivity.fromObject({
      type: 'Announce',
      id: `${sourceActorUri}/shares/${uuidv4()}`,
      actor: sourceActorUri,
      object: eventApId,
      ...addressing,
    })!;

    it('writes no share, outbox row or dismissal when isPubliclyAddressed is false', async () => {
      await (inboxService as any).checkAndPerformAutoRepost(
        testCalendar, sourceActorUri, eventApId, true, false,
      );

      expect(await countShares()).toBe(0);
      expect(await outboxTypes()).toEqual([]);
      expect(await RepostDismissalEntity.count({ where: { event_id: eventId } })).toBe(0);
    });

    it('skips a followers-only Create for a known event, then reposts a later public delivery of it', async () => {
      await inboxService.processCreateEvent(testCalendar, createAddressedTo({ to: [followersUrl] }));

      expect(await countShares()).toBe(0);
      expect(await outboxTypes()).toEqual([]);

      await inboxService.processCreateEvent(testCalendar, createAddressedTo({ to: [AS_PUBLIC], cc: [followersUrl] }));

      expect(await countShares()).toBe(1);
      expect(await outboxTypes()).toEqual(['Announce', 'Create']);
      const create = await ActivityPubOutboxMessageEntity.findOne({ where: { calendar_id: testCalendar.id, type: 'Create' } });
      expect((create!.message as any).object.type).toBe('Note');
    });

    it('skips a followers-only Announce from a followed calendar, then reposts on a public one', async () => {
      await inboxService.processShareEvent(testCalendar, announceAddressedTo({ to: [followersUrl] }));

      expect(await countShares()).toBe(0);
      expect(await outboxTypes()).toEqual([]);

      await inboxService.processShareEvent(testCalendar, announceAddressedTo({ to: [AS_PUBLIC], cc: [followersUrl] }));

      expect(await countShares()).toBe(1);
    });

    it.each(['to', 'cc'])('reposts an Announce naming as:Public as a bare string in %s', async (field) => {
      await inboxService.processShareEvent(testCalendar, announceAddressedTo({ [field]: AS_PUBLIC }));

      expect(await countShares()).toBe(1);
    });

    const setFollow = (values: Partial<FollowingCalendarEntity>) =>
      FollowingCalendarEntity.update(values, { where: { calendar_id: testCalendar.id } });

    const decide = () => inboxInternals(inboxService).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );

    /** A skip leaves no share, outbox row or dismissal, and notifies nobody. */
    async function expectSkipped(reposted: sinon.SinonSpy) {
      expect(await countShares()).toBe(0);
      expect(await outboxTypes()).toEqual([]);
      expect(await RepostDismissalEntity.count({ where: { event_id: eventId } })).toBe(0);
      expect(reposted.called).toBe(false);
    }

    it('skips a not-open event while the follow does not take those, then reposts it once it is open', async () => {
      const reposted = sandbox.spy();
      eventBus.on('activitypub:event:reposted', reposted);
      infoMock.mockClear();
      event.audience = 'not_open';

      await decide();

      await expectSkipped(reposted);
      expect(infoMock).toHaveBeenLastCalledWith({ event_id: eventId }, '[AUTO-REPOST] Skip: not open to the public');

      event.audience = 'open';
      await decide();

      expect(await countShares()).toBe(1);
      expect(await outboxTypes()).toEqual(['Announce', 'Create']);
    });

    it('reposts a not-open event when the follow takes those', async () => {
      await setFollow({ auto_repost_not_open: true });
      event.audience = 'not_open';

      await decide();

      expect(await countShares()).toBe(1);
      expect(await outboxTypes()).toEqual(['Announce', 'Create']);
    });

    it('applies the audience guard to an Announce under the reposts policy', async () => {
      await EventObjectEntity.update(
        { attributed_to: 'https://remote.instance/calendars/author' }, { where: { ap_id: eventApId } },
      );
      await setFollow({ auto_repost_originals: false, auto_repost_reposts: true });
      event.audience = 'not_open';

      await inboxService.processShareEvent(testCalendar, announceAddressedTo({ to: [AS_PUBLIC] }));

      expect(await countShares()).toBe(0);
      expect(await outboxTypes()).toEqual([]);

      await setFollow({ auto_repost_not_open: true });
      await inboxService.processShareEvent(testCalendar, announceAddressedTo({ to: [AS_PUBLIC] }));

      expect(await countShares()).toBe(1);
    });

    it.each([
      { name: 'is missing', arrange: () => getEventByIdStub.rejects(new EventNotFoundError()) },
      { name: 'reads as null', arrange: () => getEventByIdStub.resolves(null) },
    ])('skips an event that $name, even when the follow takes not-open events', async ({ arrange }) => {
      const reposted = sandbox.spy();
      eventBus.on('activitypub:event:reposted', reposted);
      await setFollow({ auto_repost_not_open: true });
      infoMock.mockClear();
      arrange();

      await decide();

      await expectSkipped(reposted);
      expect(infoMock).toHaveBeenLastCalledWith({ event_id: eventId }, '[AUTO-REPOST] Skip: event not readable');
    });

    it('does not treat a failed read as a missing event', async () => {
      getEventByIdStub.rejects(new Error('database unavailable'));

      await expect(decide()).rejects.toThrow('database unavailable');

      expect(await countShares()).toBe(0);
    });
  });
});

describe('ProcessInboxService - inbox-originated lifecycle Note cascade (pv-taf2)', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  const sourceActorUri = 'https://remote.instance/calendars/source-calendar';

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('test-calendar-id', 'test-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Test Calendar';

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    // Other test files may leave `PRAGMA foreign_keys = ON` on the shared
    // SQLite connection; share/dismissal rows reference EventEntity, which
    // setupActivityPubSchema() does not sync.
    const db = (await import('@/server/common/entity/db')).default;
    await db.query('PRAGMA foreign_keys = OFF');

    sandbox.stub(console, 'log');
    sandbox.stub(console, 'warn');
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
    const db = (await import('@/server/common/entity/db')).default;
    await db.query('PRAGMA foreign_keys = ON');
  });

  // calendarId is null for a remote copy; pass the owning calendar for a
  // locally-owned event.
  function buildReconstitutedEvent(eventId: string, calendarId: string | null = null): CalendarEvent {
    const event = new CalendarEvent(eventId, calendarId);
    event.addContent(new CalendarEventContent('en', 'Reposted Event', ''));
    return event;
  }

  async function seedEventObject(eventId: string, eventApId: string) {
    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: sourceActorUri,
    });
  }

  async function seedShare(
    eventId: string,
    calendarId: string = testCalendar.id,
    autoPosted: boolean = true,
  ): Promise<SharedEventEntity> {
    return SharedEventEntity.create({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: calendarId,
      auto_posted: autoPosted,
    });
  }

  // AC1: re-shared event Update → paired Update(Note) to the reposting calendar.
  it('emits a paired Update(Note) when an Update(Event) lands on a re-shared event', async () => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedEventObject(eventId, eventApId);
    await seedShare(eventId);

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));
    sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(buildReconstitutedEvent(eventId));

    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    const updateMessage = UpdateActivity.fromObject({
      type: 'Update',
      actor: sourceActorUri,
      object: { id: eventApId, type: 'Event', name: 'Updated Event' },
    });

    await inboxService.processUpdateEvent(testCalendar, updateMessage!);

    const updates = enqueued.filter(a => a.type === 'Update');
    expect(updates.length).toBe(1);
    const noteUpdate = updates[0];
    expect(noteUpdate.object.type).toBe('Note');
    expect(noteUpdate.object.attributedTo).toContain('/calendars/test-calendar');
    expect(noteUpdate.to).toContain('https://www.w3.org/ns/activitystreams#Public');
    expect(noteUpdate.cc[0]).toContain('/calendars/test-calendar/followers');
    // Serialized Note `url` equals the remote canonical IRI (urlOverride).
    expect(noteUpdate.object.toActivityPubObject().url).toBe(eventApId);
  });

  it.each(['open', 'not_open'] as const)('addresses the Update(Note) of an event with audience %s', async (audience) => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedEventObject(eventId, eventApId);
    await seedShare(eventId);
    const updatedEvent = buildReconstitutedEvent(eventId);
    updatedEvent.audience = audience;
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));
    sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(updatedEvent);
    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    await inboxService.processUpdateEvent(testCalendar, UpdateActivity.fromObject({
      type: 'Update',
      actor: sourceActorUri,
      object: { id: eventApId, type: 'Event', name: 'Updated Event' },
    })!);

    const addressing = addressingFor(testCalendar, audience);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ type: 'Update', ...addressing });
    expect(enqueued[0].object.toActivityPubObject()).toMatchObject({ type: 'Note', ...addressing });
  });

  // AC2: no share row → no Update(Note); failed update → no Update(Note).
  it('emits no Update(Note) when the event is not re-shared', async () => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedEventObject(eventId, eventApId);
    // No SharedEventEntity row.

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));
    sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(buildReconstitutedEvent(eventId));

    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    const updateMessage = UpdateActivity.fromObject({
      type: 'Update',
      actor: sourceActorUri,
      object: { id: eventApId, type: 'Event', name: 'Updated Event' },
    });

    await inboxService.processUpdateEvent(testCalendar, updateMessage!);

    expect(enqueued.filter(a => a.type === 'Update').length).toBe(0);
  });

  it('emits no Update(Note) when updateRemoteEvent returns null even with a share row', async () => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedEventObject(eventId, eventApId);
    await seedShare(eventId);

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));
    sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(null);

    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    const updateMessage = UpdateActivity.fromObject({
      type: 'Update',
      actor: sourceActorUri,
      object: { id: eventApId, type: 'Event', name: 'Updated Event' },
    });

    await inboxService.processUpdateEvent(testCalendar, updateMessage!);

    expect(enqueued.filter(a => a.type === 'Update').length).toBe(0);
  });

  // AC3: re-shared event Delete → paired Delete(Note), IRI string === noteUrl.
  it('emits a paired Delete(Note) when a Delete(Event) lands on a re-shared event', async () => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedEventObject(eventId, eventApId);
    await seedShare(eventId);

    const existingEvent = buildReconstitutedEvent(eventId);
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'getEventById').resolves(existingEvent);
    sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    const deleteMessage = DeleteActivity.fromObject({
      type: 'Delete',
      actor: sourceActorUri,
      object: eventApId,
    });

    await inboxService.processDeleteEvent(testCalendar, deleteMessage!);

    const deletes = enqueued.filter(a => a.type === 'Delete');
    expect(deletes.length).toBe(1);
    const noteDelete = deletes[0];
    // object is the Note IRI string, equal to noteUrl(calendar, event).
    expect(noteDelete.object).toBe(NoteObject.noteUrl(testCalendar, existingEvent));
    expect(noteDelete.to).toContain('https://www.w3.org/ns/activitystreams#Public');
    expect(noteDelete.cc[0]).toContain('/calendars/test-calendar/followers');
  });

  it.each(['open', 'not_open'] as const)('addresses each calendar\'s Delete(Note) of an event with audience %s', async (audience) => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedEventObject(eventId, eventApId);
    const otherCalendar = await createCalendarRow('other-calendar');
    await seedShare(eventId);
    await seedShare(eventId, otherCalendar.id);
    const existingEvent = buildReconstitutedEvent(eventId);
    existingEvent.audience = audience;
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'getEventById').resolves(existingEvent);
    sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    await inboxService.processDeleteEvent(testCalendar, new DeleteActivity(sourceActorUri, eventApId));

    for (const calendar of [testCalendar, otherCalendar]) {
      const deletes = await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: calendar.id, type: 'Delete' } });
      expect(deletes).toHaveLength(1);
      expect(deletes[0].message).toMatchObject({
        object: NoteObject.noteUrl(calendar, eventId),
        ...addressingFor(calendar, audience),
      });
    }
  });

  describe('origin delete of a re-shared event retracts the Announce', () => {
    let deleteRemoteEvent: sinon.SinonStub;

    beforeEach(() => {
      warnMock.mockClear();
      errorMock.mockClear();
      deleteRemoteEvent = sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();
      sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    });

    async function seedRemoteEvent() {
      const eventId = uuidv4();
      const eventApId = `https://remote.instance/events/${eventId}`;
      await seedEventObject(eventId, eventApId);
      return { eventId, eventApId };
    }

    async function runDelete(eventId: string, eventApId: string) {
      sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));
      const enqueued: any[] = [];
      eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));
      await inboxService.processDeleteEvent(testCalendar, new DeleteActivity(sourceActorUri, eventApId));
      return enqueued;
    }

    const outboxRows = (calendar: Calendar) =>
      ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: calendar.id } });

    /** The calendar's outbox holds exactly the share's Undo and Delete(Note), from its own actor. */
    async function expectRetractedOnce(calendar: Calendar, share: SharedEventEntity) {
      const actorUrl = ActivityPubActor.actorUrl(calendar);
      const noteUrl = NoteObject.noteUrl(calendar, share.event_id);
      const rows = await outboxRows(calendar);
      expect(rows.map(row => row.type).sort()).toEqual(['Delete', 'Undo']);

      const undo = rows.find(row => row.type === 'Undo')!.message as Record<string, any>;
      expect(undo).toMatchObject({ id: `${share.id}/undo`, actor: actorUrl, object: share.id });
      expect(undo).not.toHaveProperty('to');
      expect(undo).not.toHaveProperty('cc');

      expect(rows.find(row => row.type === 'Delete')!.message).toMatchObject({
        id: `${noteUrl}/delete`,
        actor: actorUrl,
        object: noteUrl,
        to: [AS_PUBLIC],
        cc: [`${actorUrl}/followers`],
      });
      expect(await SharedEventEntity.findByPk(share.id)).toBeNull();
    }

    it('emits Undo of the share id and writes no dismissal', async () => {
      const eventId = uuidv4();
      const eventApId = `https://remote.instance/events/${eventId}`;
      await seedEventObject(eventId, eventApId);
      await seedShare(eventId);
      const share = await SharedEventEntity.findOne({ where: { event_id: eventId, calendar_id: testCalendar.id } });

      const enqueued = await runDelete(eventId, eventApId);

      const undos = enqueued.filter(a => a.type === 'Undo');
      expect(undos.length).toBe(1);
      expect(undos[0].id).toBe(`${share!.id}/undo`);
      expect(undos[0].object).toBe(share!.id);
      expect(await RepostDismissalEntity.count({ where: { event_id: eventId } })).toBe(0);
    });

    it('emits no Undo when the event is not re-shared', async () => {
      const eventId = uuidv4();
      const eventApId = `https://remote.instance/events/${eventId}`;
      await seedEventObject(eventId, eventApId);

      const enqueued = await runDelete(eventId, eventApId);

      expect(enqueued.filter(a => a.type === 'Undo').length).toBe(0);
    });

    it('retracts another follower\'s share from that follower\'s own actor', async () => {
      const { eventId, eventApId } = await seedRemoteEvent();
      const otherCalendar = await createCalendarRow('other-calendar');
      const ownShare = await seedShare(eventId);
      const otherShare = await seedShare(eventId, otherCalendar.id);

      await runDelete(eventId, eventApId);

      await expectRetractedOnce(testCalendar, ownShare);
      await expectRetractedOnce(otherCalendar, otherShare);
      expect(await SharedEventEntity.count({ where: { event_id: eventId } })).toBe(0);
      expect(await RepostDismissalEntity.count({ where: { event_id: eventId } })).toBe(0);
    });

    it('retracts a manual share on a calendar the Delete never reached and leaves its share of another event', async () => {
      const { eventId, eventApId } = await seedRemoteEvent();
      const unreachedCalendar = await createCalendarRow('unreached-calendar');
      const manualShare = await seedShare(eventId, unreachedCalendar.id, false);
      const unrelatedShare = await seedShare(uuidv4(), unreachedCalendar.id);

      await runDelete(eventId, eventApId);

      // Exactly one Undo and one Delete, so nothing was written for the unrelated share.
      await expectRetractedOnce(unreachedCalendar, manualShare);
      expect(await SharedEventEntity.findByPk(unrelatedShare.id)).not.toBeNull();
    });

    it('retracts the other shares, keeps the failed one and deletes the event when one calendar\'s retraction write fails', async () => {
      const { eventId, eventApId } = await seedRemoteEvent();
      const failingCalendar = await createCalendarRow('failing-calendar');
      const lastCalendar = await createCalendarRow('last-calendar');
      const firstShare = await seedShare(eventId);
      const failingShare = await seedShare(eventId, failingCalendar.id);
      const lastShare = await seedShare(eventId, lastCalendar.id);
      const failingActor = ActivityPubActor.actorUrl(failingCalendar);
      eventBus.on('outboxMessageAdded', (activity) => {
        if (activity.actor === failingActor) {
          throw new TypeError('outbox down');
        }
      });

      const rejection = await runDelete(eventId, eventApId).catch(error => error);

      expect(rejection).toBeInstanceOf(AggregateError);
      expect(rejection.errors.map((error: Error) => error.message)).toEqual(['outbox down']);
      await expectRetractedOnce(testCalendar, firstShare);
      await expectRetractedOnce(lastCalendar, lastShare);
      const remaining = await SharedEventEntity.findAll({ where: { event_id: eventId } });
      expect(remaining.map(share => share.id)).toEqual([failingShare.id]);
      expect(deleteRemoteEvent.calledOnceWith(testCalendar, eventId)).toBe(true);
      expect(await EventObjectEntity.count({ where: { ap_id: eventApId } })).toBe(0);
      expect(errorMock).toHaveBeenCalledTimes(1);
      expect(errorMock.mock.calls[0][0]).toEqual({ errorName: 'TypeError', calendarId: failingCalendar.id });
    });

    it('destroys a share whose calendar no longer exists without emitting and retracts the rest', async () => {
      const { eventId, eventApId } = await seedRemoteEvent();
      const missingCalendarId = uuidv4();
      const orphanedShares = [
        await seedShare(eventId, missingCalendarId),
        await seedShare(eventId, missingCalendarId),
      ];
      const ownShare = await seedShare(eventId);
      const getCalendar = sandbox.spy(calendarInterface, 'getCalendar');

      await runDelete(eventId, eventApId);

      for (const orphanedShare of orphanedShares) {
        expect(await SharedEventEntity.findByPk(orphanedShare.id)).toBeNull();
        expect(warnMock).toHaveBeenCalledWith(
          { shareId: orphanedShare.id, calendarId: missingCalendarId },
          expect.any(String),
        );
      }
      expect(getCalendar.args).toEqual([[missingCalendarId]]);
      expect(await ActivityPubOutboxMessageEntity.count({ where: { calendar_id: missingCalendarId } })).toBe(0);
      await expectRetractedOnce(testCalendar, ownShare);
      expect(deleteRemoteEvent.calledOnce).toBe(true);
    });

    it('finishes a retraction an interrupted dispatch began without writing its Undo twice', async () => {
      const { eventId, eventApId } = await seedRemoteEvent();
      const share = await seedShare(eventId);
      const undo = new UndoActivity(ActivityPubActor.actorUrl(testCalendar), share.id);
      const messageTime = new Date('2026-01-01T00:00:00Z');
      await ActivityPubOutboxMessageEntity.create({
        id: undo.id,
        type: undo.type,
        calendar_id: testCalendar.id,
        message_time: messageTime,
        message: undo.toObject(),
      });

      const enqueued = await runDelete(eventId, eventApId);

      await expectRetractedOnce(testCalendar, share);
      const undoRow = await ActivityPubOutboxMessageEntity.findByPk(undo.id);
      expect(undoRow!.message_time).toEqual(messageTime);
      expect(undoRow!.processed_status ?? null).toBeNull();
      expect(enqueued.map(activity => activity.type)).toEqual(['Delete']);
      expect(deleteRemoteEvent.calledOnce).toBe(true);
    });

    it.each([
      ['error', true],
      ['skipped: superseded', true],
      ['ok', false],
    ])('retracts past an existing Undo row marked %s (warns: %s)', async (status, warns) => {
      const { eventId, eventApId } = await seedRemoteEvent();
      const share = await seedShare(eventId);
      const undo = new UndoActivity(ActivityPubActor.actorUrl(testCalendar), share.id);
      await ActivityPubOutboxMessageEntity.create({
        id: undo.id,
        type: undo.type,
        calendar_id: testCalendar.id,
        message_time: new Date(),
        message: undo.toObject(),
        processed_time: new Date(),
        processed_status: status,
      });

      await runDelete(eventId, eventApId);

      expect((await ActivityPubOutboxMessageEntity.findByPk(undo.id))!.processed_status).toBe(status);
      await expectRetractedOnce(testCalendar, share);
      expect(warnMock.mock.calls.map(call => call[0])).toEqual(
        warns ? [{ calendarId: testCalendar.id, status: status.split(':')[0] }] : [],
      );
    });

    it('writes nothing for a later recipient once the event is gone', async () => {
      const { eventId, eventApId } = await seedRemoteEvent();
      const laterCalendar = await createCalendarRow('later-calendar');
      await seedShare(eventId);
      await seedShare(eventId, laterCalendar.id);
      await runDelete(eventId, eventApId);
      const rowsAfterFirst = await ActivityPubOutboxMessageEntity.count();

      await inboxService.processDeleteEvent(laterCalendar, new DeleteActivity(sourceActorUri, eventApId));

      expect(await ActivityPubOutboxMessageEntity.count()).toBe(rowsAfterFirst);
      expect(deleteRemoteEvent.calledOnce).toBe(true);
    });

    it('ends without error when another dispatch deleted the event first', async () => {
      const { eventId, eventApId } = await seedRemoteEvent();
      const share = await seedShare(eventId);
      deleteRemoteEvent.rejects(new EventNotFoundError());

      await runDelete(eventId, eventApId);

      expect(await EventObjectEntity.count({ where: { ap_id: eventApId } })).toBe(0);
      await expectRetractedOnce(testCalendar, share);
    });
  });

  // AC4: Delete(Note) IRI equals the IRI the Create(Note) cascade minted for the
  // same (calendar, event) pair — executable cross-path parity (not a tautology).
  it('Delete(Note) IRI byte-matches the Create(Note) cascade IRI for the same (calendar, event)', async () => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;

    // Seed full auto-repost prerequisites so the real Create(Note) cascade runs.
    const remoteCalendarActorId = uuidv4();
    await CalendarActorEntity.create({
      id: remoteCalendarActorId,
      actor_type: 'remote',
      actor_uri: sourceActorUri,
      remote_display_name: null,
      remote_domain: 'remote.instance',
      calendar_id: null,
      private_key: null,
    });
    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: remoteCalendarActorId,
      calendar_id: testCalendar.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });
    await seedEventObject(eventId, eventApId);

    const event = buildReconstitutedEvent(eventId);
    sandbox.stub(calendarInterface.categoryMappingService, 'assignAutoRepostCategories').resolves();
    sandbox.stub(calendarInterface, 'getEventById').resolves(event);

    const cascadeEnqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => cascadeEnqueued.push(activity));

    // Run the real Create(Note) cascade.
    await (inboxService as any).checkAndPerformAutoRepost(
      testCalendar, sourceActorUri, eventApId, true, true,
    );
    const createNote = cascadeEnqueued.find(a => a.type === 'Create' && a.object?.type === 'Note');
    expect(createNote).toBeDefined();
    const createNoteIri = createNote.object.toActivityPubObject().id;

    // Now run the Delete(Event) for the same (calendar, event). The cascade
    // already created the SharedEventEntity row, so this is a true re-shared
    // event delete.
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    const deleteEnqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => deleteEnqueued.push(activity));

    const deleteMessage = DeleteActivity.fromObject({
      type: 'Delete',
      actor: sourceActorUri,
      object: eventApId,
    });
    await inboxService.processDeleteEvent(testCalendar, deleteMessage!);

    const deleteNote = deleteEnqueued.find(a => a.type === 'Delete');
    expect(deleteNote).toBeDefined();
    expect(deleteNote.object).toBe(createNoteIri);
  });

  // AC5: non-reshared event Delete → no Delete(Note).
  it('emits no Delete(Note) when the deleted event is not re-shared', async () => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedEventObject(eventId, eventApId);
    // No SharedEventEntity row.

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));
    sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    const deleteMessage = DeleteActivity.fromObject({
      type: 'Delete',
      actor: sourceActorUri,
      object: eventApId,
    });

    await inboxService.processDeleteEvent(testCalendar, deleteMessage!);

    expect(enqueued.filter(a => a.type === 'Delete').length).toBe(0);
  });

  // AC6: orphaned SharedEventEntity row removed on delete; no RepostDismissalEntity written.
  it('removes the orphaned SharedEventEntity row and writes no RepostDismissalEntity on delete', async () => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    await seedEventObject(eventId, eventApId);
    await seedShare(eventId);

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId));
    sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    const deleteMessage = DeleteActivity.fromObject({
      type: 'Delete',
      actor: sourceActorUri,
      object: eventApId,
    });

    await inboxService.processDeleteEvent(testCalendar, deleteMessage!);

    const remainingShares = await SharedEventEntity.count({
      where: { event_id: eventId, calendar_id: testCalendar.id },
    });
    expect(remainingShares).toBe(0);

    const dismissals = await RepostDismissalEntity.count({
      where: { event_id: eventId, calendar_id: testCalendar.id },
    });
    expect(dismissals).toBe(0);
  });

  // AC7: Person-actor update/delete of a locally-owned (non-reshared) event emits no Note.
  it('emits no Note on a Person-actor update of a locally-owned event with no share row', async () => {
    const personActorUri = 'https://user.instance/users/editor';
    const eventApId = 'https://remote.instance/events/owned-event';
    const eventId = uuidv4();
    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: 'https://remote.instance/calendars/source',
    });
    // No SharedEventEntity row — locally-owned events are never re-shared.

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(true);
    sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId, testCalendar.id));
    sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(buildReconstitutedEvent(eventId, testCalendar.id));

    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    const updateMessage = UpdateActivity.fromObject({
      type: 'Update',
      actor: personActorUri,
      object: {
        id: eventApId,
        type: 'Event',
        name: 'Editor Updated Event',
        eventParams: { id: eventId, name: 'Editor Updated Event' },
      },
    });

    await inboxService.processUpdateEvent(testCalendar, updateMessage!);

    expect(enqueued.filter(a => a.type === 'Update').length).toBe(0);
  });

  // Lock-in (pv-vq8z): a Person-actor Update resolving a locally-owned event via
  // eventParams.id that has NO EventObjectEntity row leaves apObject null. The
  // eventParams build dereferenced apObject.event_id, crashing with a TypeError.
  // The guard must no-op: no crash, no updateRemoteEvent, no eventUpdated, no Note.
  it('no-ops without crashing on a Person-actor Update when no AP object record exists', async () => {
    const personActorUri = 'https://user.instance/users/editor';
    const eventApId = 'https://remote.instance/events/never-federated';
    const eventId = uuidv4();
    // Deliberately NO EventObjectEntity row → apObject stays null on the
    // Person-actor path after both the ap_id and event_id re-lookups miss.

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(true);
    sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);
    // Event resolves only via the eventParams.id local UUID lookup.
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId, testCalendar.id));
    const updateRemoteEvent = sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(buildReconstitutedEvent(eventId, testCalendar.id));

    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));
    let eventUpdatedEmitted = false;
    eventBus.on('eventUpdated', () => { eventUpdatedEmitted = true; });

    const updateMessage = UpdateActivity.fromObject({
      type: 'Update',
      actor: personActorUri,
      object: {
        id: eventApId,
        type: 'Event',
        name: 'Editor Updated Event',
        eventParams: { id: eventId, name: 'Editor Updated Event' },
      },
    });

    const result = await inboxService.processUpdateEvent(testCalendar, updateMessage!);

    expect(result).toBeNull();
    expect(updateRemoteEvent.called).toBe(false);
    expect(eventUpdatedEmitted).toBe(false);
    expect(enqueued.length).toBe(0);
  });

  it('emits no Note on a Person-actor delete of a locally-owned event with no share row', async () => {
    const personActorUri = 'https://user.instance/users/editor';
    const eventApId = 'https://remote.instance/events/owned-event-2';
    const eventId = uuidv4();
    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: 'https://remote.instance/calendars/source',
    });
    // No SharedEventEntity row.

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(true);
    sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);
    sandbox.stub(calendarInterface, 'getEventById').resolves(buildReconstitutedEvent(eventId, testCalendar.id));
    sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    const enqueued: any[] = [];
    eventBus.on('outboxMessageAdded', (activity) => enqueued.push(activity));

    const deleteMessage = DeleteActivity.fromObject({
      type: 'Delete',
      actor: personActorUri,
      object: { id: eventApId, type: 'Tombstone', eventId },
    });

    await inboxService.processDeleteEvent(testCalendar, deleteMessage!);

    expect(enqueued.filter(a => a.type === 'Delete').length).toBe(0);
  });
});

describe('ProcessInboxService - processDeleteEvent calendar-actor ownership', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  const sourceActorUri = 'https://remote.instance/calendars/source-calendar';

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('delete-owner-calendar-id', 'delete-owner-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Delete Ownership Calendar';

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    sandbox.stub(console, 'log');
    sandbox.stub(console, 'warn');
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  async function seedRemoteCopy(eventApId: string, attributedTo: string): Promise<string> {
    const eventId = uuidv4();
    await EventObjectEntity.create({
      event_id: eventId,
      ap_id: eventApId,
      attributed_to: attributedTo,
    });
    sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(eventId, null));
    return eventId;
  }

  it('deletes the followed copy using the stored attributed_to, without re-fetching the deleted object', async () => {
    const eventApId = 'https://remote.instance/events/gone';
    const eventId = await seedRemoteCopy(eventApId, sourceActorUri);
    // The origin hard-deleted the object, so a re-fetch can only 404.
    const ownsObject = sandbox.stub(inboxService, 'actorOwnsObject').resolves(false);
    const deleteRemoteEvent = sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    await inboxService.processDeleteEvent(testCalendar, new DeleteActivity(sourceActorUri, eventApId));

    expect(ownsObject.called).toBe(false);
    expect(deleteRemoteEvent.calledOnceWith(testCalendar, eventId)).toBe(true);
    expect(await EventObjectEntity.findOne({ where: { ap_id: eventApId } })).toBeNull();
  });

  it('refuses a same-host Delete from an actor that is not the stored attributed_to', async () => {
    const eventApId = 'https://remote.instance/events/owned-by-source';
    await seedRemoteCopy(eventApId, sourceActorUri);
    const deleteRemoteEvent = sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    const otherActor = 'https://remote.instance/calendars/other-calendar';
    await inboxService.processDeleteEvent(testCalendar, new DeleteActivity(otherActor, eventApId));

    expect(deleteRemoteEvent.called).toBe(false);
    expect(await EventObjectEntity.findOne({ where: { ap_id: eventApId } })).not.toBeNull();
  });

  it('refuses a Delete whose actor host differs from the object IRI host', async () => {
    const eventApId = 'https://remote.instance/events/cross-host';
    const attackerActor = 'https://malicious.instance/calendars/attacker';
    // Even a stored attributed_to naming the attacker must not let another
    // host's object be deleted.
    await seedRemoteCopy(eventApId, attackerActor);
    const deleteRemoteEvent = sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    await inboxService.processDeleteEvent(testCalendar, new DeleteActivity(attackerActor, eventApId));

    expect(deleteRemoteEvent.called).toBe(false);
    expect(await EventObjectEntity.findOne({ where: { ap_id: eventApId } })).not.toBeNull();
  });

  it.each([
    {
      gate: 'the actor domain does not match the event',
      actor: 'https://malicious.instance/calendars/attacker',
      attributedTo: 'https://malicious.instance/calendars/attacker',
      local: false,
    },
    {
      gate: 'attributed_to names another actor',
      actor: 'https://remote.instance/calendars/other-calendar',
      attributedTo: sourceActorUri,
      local: false,
    },
    {
      gate: 'the event is local',
      actor: sourceActorUri,
      attributedTo: sourceActorUri,
      local: true,
    },
  ])('leaves every share and writes no outbox row when a gate refuses the Delete: $gate', async ({ actor, attributedTo, local }) => {
    const eventId = uuidv4();
    const eventApId = `https://remote.instance/events/${eventId}`;
    const otherCalendar = await createCalendarRow('other-sharing-calendar');
    await EventObjectEntity.create({ event_id: eventId, ap_id: eventApId, attributed_to: attributedTo });
    sandbox.stub(calendarInterface, 'getEventById')
      .resolves(new CalendarEvent(eventId, local ? testCalendar.id : null));
    const deleteRemoteEvent = sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();
    const calendarIds = [testCalendar.id, otherCalendar.id];
    for (const calendarId of calendarIds) {
      await SharedEventEntity.create({ id: uuidv4(), event_id: eventId, calendar_id: calendarId, auto_posted: true });
    }
    const counts = () => Promise.all(calendarIds.flatMap(calendarId => [
      SharedEventEntity.count({ where: { calendar_id: calendarId } }),
      ActivityPubOutboxMessageEntity.count({ where: { calendar_id: calendarId } }),
    ]));
    const before = await counts();

    await inboxService.processDeleteEvent(testCalendar, new DeleteActivity(actor, eventApId));

    expect(before).toEqual([1, 0, 1, 0]);
    expect(await counts()).toEqual(before);
    expect(deleteRemoteEvent.called).toBe(false);
  });

  it('is a no-op for an unknown object IRI and never fetches it', async () => {
    const getEventById = sandbox.stub(calendarInterface, 'getEventById').resolves(null);
    const ownsObject = sandbox.spy(inboxService, 'actorOwnsObject');
    const deleteRemoteEvent = sandbox.stub(calendarInterface, 'deleteRemoteEvent').resolves();

    await inboxService.processDeleteEvent(
      testCalendar,
      new DeleteActivity(sourceActorUri, 'https://remote.instance/events/never-seen'),
    );

    expect(getEventById.called).toBe(false);
    expect(ownsObject.called).toBe(false);
    expect(deleteRemoteEvent.called).toBe(false);
  });
});

describe('ProcessInboxService - processUpdateEvent', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('test-calendar-id', 'test-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Test Calendar';

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    // Suppress console output during tests
    sandbox.stub(console, 'log');
    sandbox.stub(console, 'warn');
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  describe('domain-of-origin verification', () => {
    it('should reject Update when actor domain does not match event object domain', async () => {
      // Arrange - actor from different domain than event
      const actorUri = 'https://malicious.instance/calendars/attacker';
      const eventApId = 'https://legitimate.instance/events/some-event';
      const eventId = uuidv4();

      // Create EventObjectEntity for the event
      await EventObjectEntity.create({
        event_id: eventId,
        ap_id: eventApId,
        attributed_to: 'https://legitimate.instance/calendars/source',
      });

      // Stub calendarInterface.getEventById
      const existingEvent = new CalendarEvent(eventId, null);
      sandbox.stub(calendarInterface, 'getEventById').resolves(existingEvent);

      // Stub isPersonActorUri to return false (calendar actor)
      sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);

      const updateMessage = UpdateActivity.fromObject({
        type: 'Update',
        actor: actorUri,
        object: {
          id: eventApId,
          type: 'Event',
          name: 'Spoofed Event',
        },
      });

      // Act
      const result = await inboxService.processUpdateEvent(testCalendar, updateMessage!);

      // Assert - should return null (rejected)
      expect(result).toBeNull();
    });

    it('should allow Update when actor domain matches event object domain', async () => {
      // Arrange - actor and event on same domain
      const actorUri = 'https://remote.instance/calendars/source-calendar';
      const eventApId = 'https://remote.instance/events/some-event';
      const eventId = uuidv4();

      await EventObjectEntity.create({
        event_id: eventId,
        ap_id: eventApId,
        attributed_to: actorUri,
      });

      const existingEvent = new CalendarEvent(eventId, null);
      sandbox.stub(calendarInterface, 'getEventById').resolves(existingEvent);
      sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);

      const updatedEvent = new CalendarEvent(eventId, null);
      sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(updatedEvent);

      const updateMessage = UpdateActivity.fromObject({
        type: 'Update',
        actor: actorUri,
        object: {
          id: eventApId,
          type: 'Event',
          name: 'Updated Event',
        },
      });

      // Act
      const result = await inboxService.processUpdateEvent(testCalendar, updateMessage!);

      // Assert - should return the updated event
      expect(result).not.toBeNull();
      expect(result).toBe(updatedEvent);
    });

    it('should skip domain check for Person actor updates', async () => {
      // Arrange - Person actor from different domain should still work
      // (authorization check handles Person actors separately)
      const personActorUri = 'https://user.instance/users/editor';
      const eventApId = 'https://remote.instance/events/some-event';
      const eventId = uuidv4();

      await EventObjectEntity.create({
        event_id: eventId,
        ap_id: eventApId,
        attributed_to: 'https://remote.instance/calendars/source',
      });

      // A remote editor updates an event owned by the calendar it edits.
      const existingEvent = new CalendarEvent(eventId, testCalendar.id);
      sandbox.stub(calendarInterface, 'getEventById').resolves(existingEvent);

      // This is a Person actor
      sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);

      const updatedEvent = new CalendarEvent(eventId, null);
      sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(updatedEvent);

      const updateMessage = UpdateActivity.fromObject({
        type: 'Update',
        actor: personActorUri,
        object: {
          id: eventApId,
          type: 'Event',
          name: 'Editor Updated Event',
          eventParams: { id: eventId, name: 'Editor Updated Event' },
        },
      });

      // Act
      const result = await inboxService.processUpdateEvent(testCalendar, updateMessage!);

      // Assert - Person actor bypasses domain check, uses editor authorization instead
      expect(result).not.toBeNull();
    });
  });

  describe('eventUpdated emission', () => {
    it('should emit eventUpdated with calendar: null after successful remote event update', async () => {
      // Arrange
      const actorUri = 'https://remote.instance/calendars/source-calendar';
      const eventApId = 'https://remote.instance/events/some-event';
      const eventId = uuidv4();

      await EventObjectEntity.create({
        event_id: eventId,
        ap_id: eventApId,
        attributed_to: actorUri,
      });

      const existingEvent = new CalendarEvent(eventId, null);
      sandbox.stub(calendarInterface, 'getEventById').resolves(existingEvent);
      sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);

      const updatedEvent = new CalendarEvent(eventId, null);
      sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(updatedEvent);

      const emittedEvents: any[] = [];
      eventBus.on('eventUpdated', (payload) => emittedEvents.push(payload));

      const updateMessage = UpdateActivity.fromObject({
        type: 'Update',
        actor: actorUri,
        object: {
          id: eventApId,
          type: 'Event',
          name: 'Updated Event',
        },
      });

      // Act
      await inboxService.processUpdateEvent(testCalendar, updateMessage!);

      // Assert
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].calendar).toBeNull();
      expect(emittedEvents[0].event).toBe(updatedEvent);
    });

    it('should not emit eventUpdated when updateRemoteEvent returns null', async () => {
      // Arrange
      const actorUri = 'https://remote.instance/calendars/source-calendar';
      const eventApId = 'https://remote.instance/events/some-event';
      const eventId = uuidv4();

      await EventObjectEntity.create({
        event_id: eventId,
        ap_id: eventApId,
        attributed_to: actorUri,
      });

      const existingEvent = new CalendarEvent(eventId, null);
      sandbox.stub(calendarInterface, 'getEventById').resolves(existingEvent);
      sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);

      // updateRemoteEvent returns null
      sandbox.stub(calendarInterface, 'updateRemoteEvent').resolves(null);

      const emittedEvents: any[] = [];
      eventBus.on('eventUpdated', (payload) => emittedEvents.push(payload));

      const updateMessage = UpdateActivity.fromObject({
        type: 'Update',
        actor: actorUri,
        object: {
          id: eventApId,
          type: 'Event',
          name: 'Updated Event',
        },
      });

      // Act
      await inboxService.processUpdateEvent(testCalendar, updateMessage!);

      // Assert - no emission when update fails
      expect(emittedEvents).toHaveLength(0);
    });

    it('should not emit eventUpdated when domain-of-origin check rejects the activity', async () => {
      // Arrange - actor domain mismatch
      const actorUri = 'https://malicious.instance/calendars/attacker';
      const eventApId = 'https://legitimate.instance/events/some-event';
      const eventId = uuidv4();

      await EventObjectEntity.create({
        event_id: eventId,
        ap_id: eventApId,
        attributed_to: 'https://legitimate.instance/calendars/source',
      });

      const existingEvent = new CalendarEvent(eventId, null);
      sandbox.stub(calendarInterface, 'getEventById').resolves(existingEvent);
      sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);

      const emittedEvents: any[] = [];
      eventBus.on('eventUpdated', (payload) => emittedEvents.push(payload));

      const updateMessage = UpdateActivity.fromObject({
        type: 'Update',
        actor: actorUri,
        object: {
          id: eventApId,
          type: 'Event',
          name: 'Spoofed Event',
        },
      });

      // Act
      await inboxService.processUpdateEvent(testCalendar, updateMessage!);

      // Assert - no emission when rejected
      expect(emittedEvents).toHaveLength(0);
    });
  });
});

describe('ProcessInboxService - processShareEvent SSRF Protection', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  // Actor on a legitimate remote domain — used as the announcer
  const LEGITIMATE_ACTOR = 'https://legitimate.example/calendars/events';

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('announce-ssrf-calendar-id', 'announce-ssrf-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Announce SSRF Test Calendar';

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });
  });

  afterEach(async () => {
    sandbox.restore();
    vi.restoreAllMocks();
    await teardownActivityPubSchema();
  });

  /**
   * Helper: assert that an Announce with an http:// object id never yields a stored event.
   * Non-localhost http:// ids are rejected by the protocol guard in processShareEvent
   * (validateActorUriProtocol) before any fetch. http://127.0.0.1 is allowed through that
   * guard in test/development, so it reaches the real fetchRemoteObject (spied, calling
   * through), whose resolvePublicAddress SSRF check must refuse it and return null.
   */
  async function assertBlockedViaFetch(actor: string, objectId: string, reachesFetch = false): Promise<void> {
    const fetchSpy = vi.spyOn(remoteFetch, 'fetchRemoteObject');
    const activity = new AnnounceActivity(actor, objectId);
    // processShareEvent should complete without throwing — SSRF protection blocks the fetch
    // and the function logs a warning and returns early without creating a SharedEventEntity.
    await inboxService.processShareEvent(testCalendar, activity);

    if (reachesFetch) {
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(objectId);
      await expect(fetchSpy.mock.results[0].value).resolves.toBeNull();
    }
    else {
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  }

  it('should block Announce whose object.id is a private IPv4 (10.x.x.x)', async () => {
    await assertBlockedViaFetch(LEGITIMATE_ACTOR, 'http://10.0.0.1/events/123');
  });

  it('should block Announce whose object.id is a private LAN address (192.168.x.x)', async () => {
    await assertBlockedViaFetch(LEGITIMATE_ACTOR, 'http://192.168.1.1/events/456');
  });

  it('should block Announce whose object.id is the loopback address (127.0.0.1)', async () => {
    await assertBlockedViaFetch(LEGITIMATE_ACTOR, 'http://127.0.0.1/events/789', true);
  });

  it('should block Announce whose object.id is the AWS metadata endpoint', async () => {
    await assertBlockedViaFetch(LEGITIMATE_ACTOR, 'http://169.254.169.254/latest/meta-data/');
  });

  it('should block Announce whose object.id is the IPv6 loopback (::1)', async () => {
    await assertBlockedViaFetch(LEGITIMATE_ACTOR, 'http://[::1]/events/999');
  });

  it('should block Announce whose object.id is the wildcard address (0.0.0.0)', async () => {
    await assertBlockedViaFetch(LEGITIMATE_ACTOR, 'http://0.0.0.0/events/000');
  });

  it('should allow cross-domain Announce (e.g. Bob on Beta reposts Alice on Alpha)', async () => {
    // Cross-instance reposts are valid ActivityPub behavior — Bob's actor on beta.example
    // legitimately announces Alice's event from alpha.example. The domain-match guard
    // was incorrectly blocking this; SSRF protection comes from validateUrlNotPrivate() only.
    const aliceEventUrl = 'https://alpha.example/events/alice-original';
    const bobActor = 'https://beta.example/calendars/bob';

    const findOneStub = sandbox.stub(EventObjectEntity, 'findOne').resolves({ event_id: uuidv4() } as any);
    vi.spyOn(remoteFetch, 'fetchRemoteObject').mockResolvedValue(null);

    const activity = new AnnounceActivity(bobActor, aliceEventUrl);
    await inboxService.processShareEvent(testCalendar, activity);

    // DB lookup is reached — the announce was not dropped early
    expect(findOneStub.calledOnce).toBe(true);
  });

  it('should allow a valid https:// public-domain Announce to proceed to DB lookup', async () => {
    // Verify https:// public-domain URLs pass SSRF checks and reach the DB lookup step.
    const publicEventUrl = 'https://legitimate.example/events/public-event-99';

    const findOneStub = sandbox.stub(EventObjectEntity, 'findOne').resolves({ event_id: uuidv4() } as any);
    vi.spyOn(remoteFetch, 'fetchRemoteObject').mockResolvedValue(null);

    const activity = new AnnounceActivity(LEGITIMATE_ACTOR, publicEventUrl);
    await inboxService.processShareEvent(testCalendar, activity);

    expect(findOneStub.calledOnce).toBe(true);
  });

  it('should reject an http:// Announce (non-HTTPS) before fetching', async () => {
    // processShareEvent's protocol guard rejects non-HTTPS object ids before any fetch.
    const httpObjectUrl = 'http://legitimate.example/events/insecure';

    sandbox.stub(EventObjectEntity, 'findOne').resolves(null);
    // vi.spyOn, not sandbox.stub: a sinon stub on the module namespace does not
    // replace the binding inbox.ts calls, so the real fetch ran.
    const fetchStub = vi.spyOn(remoteFetch, 'fetchRemoteObject').mockResolvedValue(null);

    const activity = new AnnounceActivity(LEGITIMATE_ACTOR, httpObjectUrl);
    // Should complete without throwing — fetch fails and function returns early
    await inboxService.processShareEvent(testCalendar, activity);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('should block Announce when same-domain actor DNS-resolves to a private IP', async () => {
    // actor and object.id share the same hostname (attacker.legitimate-looking.com),
    // so the domain-mismatch guard PASSES. But the SSRF protection inside
    // fetchRemoteObject would block the fetch when the hostname resolves to a
    // private IP (DNS-rebinding attack). We stub fetchRemoteObject directly —
    // the correct seam, since inbox.ts imports it from a separate remote-fetch.ts
    // module — to return null, simulating what happens when SSRF protection
    // (e.g. validateUrlNotPrivate throwing due to a private DNS resolution) causes
    // fetchRemoteObject to return null. processShareEvent must then log
    // announce_fetch_failed and never call addRemoteEvent.
    const actorUrl = 'https://attacker.legitimate-looking.com/calendars/evil';
    const objectId = 'https://attacker.legitimate-looking.com/events/internal';

    // Stub fetchRemoteObject to return null — simulates SSRF protection blocking
    // the fetch because the hostname resolves to a private IP (10.0.0.5).
    // vi.spyOn, not sandbox.stub: a sinon stub on the module namespace does not
    // replace the binding inbox.ts calls, so the real fetch ran.
    const fetchStub = vi.spyOn(remoteFetch, 'fetchRemoteObject').mockResolvedValue(null);

    // Event has not been seen before — triggers the fetchRemoteObject path
    sandbox.stub(EventObjectEntity, 'findOne').resolves(null);

    // Spy on addRemoteEvent to assert it is never called
    const addRemoteEventSpy = sandbox.stub(calendarInterface, 'addRemoteEvent');

    const activity = new AnnounceActivity(actorUrl, objectId);
    await inboxService.processShareEvent(testCalendar, activity);

    // The stub, not the real fetch, handled the request
    expect(fetchStub).toHaveBeenCalledExactlyOnceWith(objectId);

    // addRemoteEvent must NOT have been called — SSRF protection blocked the fetch
    expect(addRemoteEventSpy.called).toBe(false);
  });
});

/**
 * Pavillion's outbox emits a paired Create(Note)/Update(Note)/Delete(Note)
 * alongside every Announce(Event)/Update(Event)/Delete(Event) so Mastodon-class
 * peers render the post on profile timelines. Notes are interop-only — the
 * note.ts comment is explicit: "Pavillion never ingests remote Notes."
 *
 * Before this guard, the inbox dispatcher routed every Create/Update to
 * processCreateEvent/processUpdateEvent without inspecting object.type and
 * every Delete to processDeleteEvent without inspecting the target IRI.
 * A Create(Note) would therefore be parsed as a Create(Event), creating a
 * phantom EventEntity attributed to the source actor with the Note IRI as
 * eventSourceUrl. In mutual auto-repost setups (federation Scenario 5) the
 * phantom passed the loop-prevention guard and cascaded back to the source,
 * tripping rate-limits and crowding the real Announce(Event) out of the
 * test timeout window.
 */
describe('ProcessInboxService - Note-wrapped activities are skipped', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  const remoteActorUri = 'https://remote.instance/calendars/source-calendar';
  const eventApId = 'https://remote.instance/calendars/source-calendar/events/abc';
  const noteApId = `${eventApId}/note`;

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('note-skip-calendar-id', 'note-skip-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));
    testCalendar.content('en').title = 'Note Skip Test Calendar';

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    sandbox.stub(console, 'log');
    sandbox.stub(console, 'warn');
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  it('processCreateEvent skips Note-typed objects without creating an EventObjectEntity or calling addRemoteEvent', async () => {
    const addRemoteEventSpy = sandbox.stub(calendarInterface, 'addRemoteEvent');
    const ownsObjectSpy = sandbox.stub(inboxService, 'actorOwnsObject');

    const createNote = new CreateActivity(remoteActorUri, {
      id: noteApId,
      type: 'Note',
      attributedTo: remoteActorUri,
      name: 'Untrusted Note',
      content: '<p>arbitrary</p>',
    } as any);

    const result = await inboxService['processCreateEvent'](testCalendar, createNote);

    expect(result).toBeNull();
    expect(addRemoteEventSpy.called).toBe(false);
    // Short-circuit must happen before remote ownership verification: the
    // helper would otherwise dereference the Note IRI over HTTP.
    expect(ownsObjectSpy.called).toBe(false);

    const persistedPhantom = await EventObjectEntity.findOne({
      where: { ap_id: noteApId },
    });
    expect(persistedPhantom).toBeNull();
  });

  it('processUpdateEvent skips Note-typed objects even when a stale EventObjectEntity exists at the Note IRI', async () => {
    // Seed the kind of phantom row a pre-fix Create(Note) would have minted.
    // Without the Note-type guard, processUpdateEvent would find this row,
    // load its event, and forward the Note payload to updateRemoteEvent.
    const phantomEventId = uuidv4();
    await EventObjectEntity.create({
      event_id: phantomEventId,
      ap_id: noteApId,
      attributed_to: remoteActorUri,
    });
    sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(phantomEventId, null));
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);

    const updateSpy = sandbox.stub(calendarInterface, 'updateRemoteEvent');

    const updateNote = UpdateActivity.fromObject({
      type: 'Update',
      actor: remoteActorUri,
      object: {
        id: noteApId,
        type: 'Note',
        attributedTo: remoteActorUri,
        name: 'Untrusted Note',
        content: '<p>arbitrary</p>',
      },
    });

    const result = await inboxService.processUpdateEvent(testCalendar, updateNote!);

    expect(result).toBeNull();
    expect(updateSpy.called).toBe(false);
  });

  it('processDeleteEvent skips Note IRIs (object string ending in /note) even when an EventObjectEntity exists at that IRI', async () => {
    // Seed the kind of phantom row a pre-fix Create(Note) would have minted.
    // Without the Note IRI guard, processDeleteEvent would resolve this row,
    // verify ownership, and call deleteRemoteEvent — destroying a phantom
    // event the system never should have had in the first place.
    const phantomEventId = uuidv4();
    await EventObjectEntity.create({
      event_id: phantomEventId,
      ap_id: noteApId,
      attributed_to: remoteActorUri,
    });
    sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(phantomEventId, null));
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    // The seeded attributed_to matches the actor, so ownership verification
    // would pass: only the Note IRI guard can stop the delete.

    const deleteEventSpy = sandbox.stub(calendarInterface, 'deleteRemoteEvent');

    const deleteNote = new DeleteActivity(remoteActorUri, noteApId);
    await inboxService.processDeleteEvent(testCalendar, deleteNote);

    expect(deleteEventSpy.called).toBe(false);
  });

  it('processDeleteEvent skips Tombstone objects whose formerType is Note', async () => {
    const phantomEventId = uuidv4();
    await EventObjectEntity.create({
      event_id: phantomEventId,
      ap_id: noteApId,
      attributed_to: remoteActorUri,
    });
    sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(phantomEventId, null));
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);

    const deleteEventSpy = sandbox.stub(calendarInterface, 'deleteRemoteEvent');

    const deleteTombstone = DeleteActivity.fromObject({
      type: 'Delete',
      actor: remoteActorUri,
      object: {
        id: noteApId,
        type: 'Tombstone',
        formerType: 'Note',
      },
    });

    await inboxService.processDeleteEvent(testCalendar, deleteTombstone!);

    expect(deleteEventSpy.called).toBe(false);
  });
});

/**
 * A local Create whose object is a local event with no EventObjectEntity (an
 * older event never given a federation identity) resolves to that event on the
 * local dispatch path, instead of being copied as if it were remote.
 */
describe('ProcessInboxService - processCreateEvent for a local event with no event object', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  const domain = config.get<string>('domain');
  const organizerActorUri = `https://${domain}/calendars/organizer`;
  const eventId = uuidv4();
  const canonicalApId = `${organizerActorUri}/events/${eventId}`;
  // The URL the Create carries may differ from the row's canonical ap_id (here,
  // in the case of its host); the helper resolves the event by id either way.
  const createdApObjectId = `https://${domain.toUpperCase()}/calendars/organizer/events/${eventId}`;

  const localCreate = () => CreateActivity.fromObject({
    type: 'Create',
    id: `${organizerActorUri}/events/${eventId}/create`,
    actor: organizerActorUri,
    object: { type: 'Event', id: createdApObjectId, attributedTo: organizerActorUri, name: 'Concert', to: [AS_PUBLIC] },
  })!;

  const resolvedRow = (attributedTo: string) => ({
    event_id: eventId,
    ap_id: canonicalApId,
    attributed_to: attributedTo,
  }) as EventObjectEntity;

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);
    warnMock.mockClear();

    testCalendar = new Calendar(uuidv4(), 'curator');
    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });
  });

  afterEach(async () => {
    sandbox.restore();
    vi.restoreAllMocks();
    await teardownActivityPubSchema();
  });

  // The helper is replaced through vi.spyOn: sinon cannot patch vitest's ESM
  // module namespace, so a sandbox stub would leave the real helper in place.
  it('processCreateEvent under trustLocalOrigin auto-reposts a resolved local event by its canonical ap_id', async () => {
    const helper = vi.spyOn(localEventObject, 'findOrCreateLocalEventObject').mockResolvedValue(resolvedRow(organizerActorUri));
    const autoRepost = sandbox.stub(inboxInternals(inboxService), 'checkAndPerformAutoRepost').resolves();
    const addRemoteEvent = sandbox.stub(calendarInterface, 'addRemoteEvent');

    const result = await inboxService.processCreateEvent(testCalendar, localCreate(), { trustLocalOrigin: true });

    expect(result).toBeNull();
    expect(helper).toHaveBeenCalledTimes(1);
    expect(helper).toHaveBeenCalledWith(createdApObjectId, calendarInterface);
    expect(autoRepost.calledOnce).toBe(true);
    expect(autoRepost.firstCall.args).toEqual([testCalendar, organizerActorUri, canonicalApId, true, true]);
    expect(addRemoteEvent.called).toBe(false);
  });

  it('processCreateEvent under trustLocalOrigin skips a resolved local event attributed to another calendar, logging ids only', async () => {
    vi.spyOn(localEventObject, 'findOrCreateLocalEventObject').mockResolvedValue(resolvedRow(`https://${domain}/calendars/other`));
    const autoRepost = sandbox.stub(inboxInternals(inboxService), 'checkAndPerformAutoRepost').resolves();
    const addRemoteEvent = sandbox.stub(calendarInterface, 'addRemoteEvent');
    const create = localCreate();

    const result = await inboxService.processCreateEvent(testCalendar, create, { trustLocalOrigin: true });

    expect(result).toBeNull();
    expect(autoRepost.called).toBe(false);
    expect(addRemoteEvent.called).toBe(false);
    expect(await EventObjectEntity.count()).toBe(0);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock.mock.calls[0][0]).toEqual({ calendarId: testCalendar.id, activityId: create.id });
  });

  it('processCreateEvent under trustLocalOrigin falls through to ownership verification when the helper resolves nothing', async () => {
    vi.spyOn(localEventObject, 'findOrCreateLocalEventObject').mockResolvedValue(null);
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    const ownsObject = sandbox.stub(inboxService, 'actorOwnsObject').resolves(false);
    const autoRepost = sandbox.stub(inboxInternals(inboxService), 'checkAndPerformAutoRepost').resolves();

    const result = await inboxService.processCreateEvent(testCalendar, localCreate(), { trustLocalOrigin: true });

    expect(result).toBeNull();
    expect(ownsObject.calledOnce).toBe(true);
    expect(autoRepost.called).toBe(false);
  });

  it('processCreateEvent arriving over HTTP with a local event URL and no event object does not call the helper', async () => {
    const helper = vi.spyOn(localEventObject, 'findOrCreateLocalEventObject').mockResolvedValue(resolvedRow(organizerActorUri));
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(false);
    const ownsObject = sandbox.stub(inboxService, 'actorOwnsObject').resolves(false);

    const result = await inboxService.processCreateEvent(testCalendar, localCreate());

    expect(result).toBeNull();
    expect(helper).not.toHaveBeenCalled();
    expect(ownsObject.calledOnce).toBe(true);
  });
});

/**
 * The remote-editor envelope (`object.eventParams` on a Person-actor Create or
 * Update) is parsed by EventObject.parseRemoteEditorParams and overlaid key by
 * key; it is never merged raw. These tests pin what reaches the calendar
 * domain from each handler.
 */
describe('ProcessInboxService - remote-editor envelope', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let eventBus: EventEmitter;
  let testCalendar: Calendar;
  let calendarInterface: CalendarInterface;

  const editorUri = 'https://editor.example/users/alice';

  /** An envelope carrying markup plus every key the allow-list drops. */
  const hostileEnvelope = (id?: string) => ({
    ...(id ? { id } : {}),
    calendarId: 'some-other-calendar',
    eventSourceUrl: 'javascript:alert(1)',
    media: { id: 'local-media-id' },
    mediaId: 'local-media-id',
    mediaFocalPointX: 99,
    mediaZoom: 1000,
    series: { id: 'local-series-id' },
    categories: [{ id: 'local-category-id' }],
    locationId: 'local-location-id',
    spaceId: 'local-space-id',
    repostStatus: 'auto',
    status: 'cancelled',
    space: { id: 'local-space-id' },
    externalUrl: 'javascript:alert(1)',
    urlPrompt: 'tickets',
    content: {
      en: {
        name: '<b>Festival</b>',
        description: '<script>alert(1)</script>A fun time',
        accessibilityInfo: '<i>Ramp</i>',
        evil: 'raw',
      },
    },
  });

  const DROPPED_KEYS = [
    'media', 'mediaId', 'mediaFocalPointX', 'mediaZoom', 'series', 'categories',
    'locationId', 'spaceId', 'repostStatus', 'status', 'space',
  ];

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    testCalendar = new Calendar('test-calendar-id', 'test-calendar');
    testCalendar.addContent('en', new CalendarContent('en'));

    await CalendarEntity.create({
      id: testCalendar.id,
      url_name: testCalendar.urlName,
      account_id: uuidv4(),
      languages: 'en',
    });

    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(true);
    sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  describe('processCreateEvent', () => {
    it('passes sanitized content and none of the dropped keys to addRemoteEvent', async () => {
      const addRemoteEvent = sandbox.stub(calendarInterface, 'addRemoteEvent')
        .resolves(new CalendarEvent(uuidv4(), testCalendar.id));
      const apObjectId = `https://editor.example/events/${uuidv4()}`;

      await inboxService.processCreateEvent(testCalendar, CreateActivity.fromObject({
        type: 'Create',
        actor: editorUri,
        object: {
          type: 'Event',
          id: apObjectId,
          name: 'Festival',
          attributedTo: editorUri,
          eventParams: hostileEnvelope('attacker-chosen-id'),
        },
      })!);

      expect(addRemoteEvent.calledOnce).toBe(true);
      const params = addRemoteEvent.firstCall.args[1];
      expect(params.content.en.name).toBe('Festival');
      expect(params.content.en.description).toBe('alert(1)A fun time');
      expect(params.content.en.accessibilityInfo).toBe('Ramp');
      expect(params.content.en.evil).toBeUndefined();
      expect(params.externalUrl).toBeNull();
      expect(params.urlPrompt).toBeNull();
      expect(params.eventSourceUrl).toBe(apObjectId);
      expect(params.calendarId).toBe(testCalendar.id);
      expect(params.id).not.toBe('attacker-chosen-id');
      for (const key of DROPPED_KEYS) {
        expect(params).not.toHaveProperty(key);
      }
    });

    it('builds params from the ActivityStreams object alone when there is no envelope', async () => {
      const addRemoteEvent = sandbox.stub(calendarInterface, 'addRemoteEvent')
        .resolves(new CalendarEvent(uuidv4(), testCalendar.id));
      const apObjectId = `https://editor.example/events/${uuidv4()}`;

      await inboxService.processCreateEvent(testCalendar, CreateActivity.fromObject({
        type: 'Create',
        actor: editorUri,
        object: {
          type: 'Event',
          id: apObjectId,
          name: '<b>Festival</b>',
          summary: 'A fun time',
          startTime: '2030-01-01T10:00:00Z',
          attributedTo: editorUri,
        },
      })!);

      const params = addRemoteEvent.firstCall.args[1];
      expect(params.content).toEqual({ en: { name: 'Festival', description: 'A fun time' } });
      expect(params.schedules).toEqual([{ start: '2030-01-01T10:00:00Z' }]);
      expect(params.eventSourceUrl).toBe(apObjectId);
      expect(params.calendarId).toBe(testCalendar.id);
      expect(params.externalUrl).toBeNull();
      expect(params.urlPrompt).toBeNull();
    });
  });

  describe('processUpdateEvent', () => {
    it('passes sanitized content and none of the dropped keys to updateRemoteEvent', async () => {
      const eventId = uuidv4();
      const apObjectId = `https://editor.example/events/${eventId}`;
      await EventObjectEntity.create({ event_id: eventId, ap_id: apObjectId, attributed_to: editorUri });
      sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(eventId, testCalendar.id));
      const updateRemoteEvent = sandbox.stub(calendarInterface, 'updateRemoteEvent')
        .resolves(new CalendarEvent(eventId, testCalendar.id));

      await inboxService.processUpdateEvent(testCalendar, UpdateActivity.fromObject({
        type: 'Update',
        actor: editorUri,
        object: {
          type: 'Event',
          id: apObjectId,
          name: 'Festival',
          attributedTo: editorUri,
          eventParams: hostileEnvelope(eventId),
        },
      })!);

      expect(updateRemoteEvent.calledOnce).toBe(true);
      const params = updateRemoteEvent.firstCall.args[1];
      expect(params.id).toBe(eventId);
      expect(params.content.en.name).toBe('Festival');
      expect(params.content.en.description).toBe('alert(1)A fun time');
      expect(params.content.en.evil).toBeUndefined();
      expect(params.eventSourceUrl).toBe(apObjectId);
      expect(params).not.toHaveProperty('calendarId');
      for (const key of DROPPED_KEYS) {
        expect(params).not.toHaveProperty(key);
      }
    });

    it('builds params from the ActivityStreams object alone when there is no envelope', async () => {
      const eventId = uuidv4();
      const apObjectId = `https://editor.example/events/${eventId}`;
      await EventObjectEntity.create({ event_id: eventId, ap_id: apObjectId, attributed_to: editorUri });
      sandbox.stub(calendarInterface, 'getEventById').resolves(new CalendarEvent(eventId, testCalendar.id));
      const updateRemoteEvent = sandbox.stub(calendarInterface, 'updateRemoteEvent')
        .resolves(new CalendarEvent(eventId, testCalendar.id));

      await inboxService.processUpdateEvent(testCalendar, UpdateActivity.fromObject({
        type: 'Update',
        actor: editorUri,
        object: { type: 'Event', id: apObjectId, name: 'Renamed', attributedTo: editorUri },
      })!);

      const params = updateRemoteEvent.firstCall.args[1];
      expect(params.id).toBe(eventId);
      expect(params.content).toEqual({ en: { name: 'Renamed', description: '' } });
      expect(params.eventSourceUrl).toBe(apObjectId);
    });
  });
});

describe('ProcessInboxService - processInboxMessages skip window', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let dispatched: string[];

  const calendarId = 'skip-window-calendar-id';

  /**
   * Writes an unprocessed ap_inbox row whose write time (createdAt) is
   * `ageMs` in the past.
   */
  const insertInboxRow = async (id: string, ageMs: number): Promise<void> => {
    await ActivityPubInboxMessageEntity.create({
      id,
      type: 'Create',
      message_time: new Date(),
      message: {},
      calendar_id: calendarId,
    });
    const writtenAt = new Date(Date.now() - ageMs);
    await ActivityPubInboxMessageEntity.update(
      { createdAt: writtenAt, updatedAt: writtenAt },
      { where: { id }, silent: true },
    );
  };

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    const eventBus = new EventEmitter();
    inboxService = new ProcessInboxService(eventBus, new CalendarInterface(eventBus));

    await CalendarEntity.create({
      id: calendarId,
      url_name: 'skip-window-calendar',
      account_id: uuidv4(),
      languages: 'en',
    });

    // Record which rows are dispatched and mark them processed, as the real
    // processInboxMessage does, so the drain loop advances.
    dispatched = [];
    sandbox.stub(inboxService, 'processInboxMessage').callsFake(async (message: ActivityPubInboxMessageEntity) => {
      dispatched.push(message.id);
      await message.update({ processed_time: new Date(), processed_status: 'ok' });
    });
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  it('dispatches every unprocessed row when called without a window', async () => {
    await insertInboxRow('https://remote.instance/activities/old', 60_000);
    await insertInboxRow('https://remote.instance/activities/fresh', 0);

    await inboxService.processInboxMessages();

    expect(dispatched.sort()).toEqual([
      'https://remote.instance/activities/fresh',
      'https://remote.instance/activities/old',
    ]);
  });

  it('skips rows written inside the window and dispatches older ones', async () => {
    await insertInboxRow('https://remote.instance/activities/old', 60_000);
    await insertInboxRow('https://remote.instance/activities/fresh', 0);

    await inboxService.processInboxMessages({ skipNewerThanMs: 10_000 });

    expect(dispatched).toEqual(['https://remote.instance/activities/old']);
    const fresh = await ActivityPubInboxMessageEntity.findByPk('https://remote.instance/activities/fresh');
    expect(fresh!.processed_time).toBeNull();
  });

  it('returns when only rows inside the window remain unprocessed', async () => {
    await insertInboxRow('https://remote.instance/activities/fresh', 0);

    await inboxService.processInboxMessages({ skipNewerThanMs: 10_000 });

    expect(dispatched).toEqual([]);
  });
});

describe('ProcessInboxService - processInboxMessages ordering', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let dispatched: string[];

  const calendarId = 'ordering-calendar-id';

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    const eventBus = new EventEmitter();
    inboxService = new ProcessInboxService(eventBus, new CalendarInterface(eventBus));

    await CalendarEntity.create({
      id: calendarId,
      url_name: 'ordering-calendar',
      account_id: uuidv4(),
      languages: 'en',
    });

    dispatched = [];
    sandbox.stub(inboxService, 'processInboxMessage').callsFake(async (message: ActivityPubInboxMessageEntity) => {
      dispatched.push(message.id);
      await message.update({ processed_time: new Date(), processed_status: 'ok' });
    });
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  it('dispatches rows with equal message_time in the order they were written', async () => {
    // clampMessageTime pins every activity older than two years to the same
    // floor, so an old Announce and its Undo can share a message_time. The
    // backfill writes them oldest first, so createdAt breaks the tie.
    const sharedTime = new Date('2024-01-01T00:00:00Z');
    const announceId = 'https://remote.instance/activities/announce';
    const undoId = 'https://remote.instance/activities/undo';

    // Insert the Undo first so insertion order disagrees with createdAt.
    for (const id of [undoId, announceId]) {
      await ActivityPubInboxMessageEntity.create({
        id,
        type: id === undoId ? 'Undo' : 'Announce',
        message_time: sharedTime,
        message: {},
        calendar_id: calendarId,
      });
    }
    await ActivityPubInboxMessageEntity.update(
      { createdAt: new Date(Date.now() - 2_000) },
      { where: { id: announceId }, silent: true },
    );
    await ActivityPubInboxMessageEntity.update(
      { createdAt: new Date(Date.now() - 1_000) },
      { where: { id: undoId }, silent: true },
    );

    await inboxService.processInboxMessages();

    expect(dispatched).toEqual([announceId, undoId]);
  });
});

describe('ProcessInboxService - processInboxMessage calendar lookup failure', () => {
  let sandbox: sinon.SinonSandbox;
  let inboxService: ProcessInboxService;
  let calendarInterface: CalendarInterface;

  const calendarId = 'lookup-failure-calendar-id';
  const rowId = 'https://remote.instance/activities/lookup-failure';

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);

    await CalendarEntity.create({
      id: calendarId,
      url_name: 'lookup-failure-calendar',
      account_id: uuidv4(),
      languages: 'en',
    });
    await ActivityPubInboxMessageEntity.create({
      id: rowId,
      type: 'Ignore',
      message_time: new Date(),
      message: {},
      calendar_id: calendarId,
    });
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  it('marks the row as an error instead of failing the drain, so later drains move past it', async () => {
    sandbox.stub(calendarInterface, 'getCalendar').rejects(new Error('database unavailable'));

    await expect(inboxService.processInboxMessages()).resolves.toBeUndefined();

    const row = await ActivityPubInboxMessageEntity.findByPk(rowId);
    expect(row!.processed_status).toBe('error');
    expect(row!.processed_time).not.toBeNull();
  });
});
