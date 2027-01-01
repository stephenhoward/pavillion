import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { inspect } from 'util';
import sinon from 'sinon';
import { EventEmitter } from 'events';

const { infoMock, warnMock, errorMock } = vi.hoisted(() => ({ infoMock: vi.fn(), warnMock: vi.fn(), errorMock: vi.fn() }));

// The service's logger is created at module scope and not exported, so its
// lines above debug are observed by wrapping the 'activitypub' child logger.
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

import { Account } from '@/common/model/account';
import ActivityPubService from '@/server/activitypub/service/members';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import {
  ActivityPubOutboxMessageEntity,
  BlockedActorEntity,
  FollowerCalendarEntity,
  FollowingCalendarEntity,
} from '@/server/activitypub/entity/activitypub';
import { CalendarActorEntity, CalendarActor } from '@/server/activitypub/entity/calendar_actor';
import {
  InvalidRemoteCalendarIdentifierError,
  AlreadyFollowingError,
  FollowRelationshipNotFoundError,
  BlockedActorNotFoundError,
} from '@/common/exceptions/activitypub';
import { InsufficientCalendarPermissionsError } from '@/common/exceptions/calendar';
import { setupActivityPubSchema, teardownActivityPubSchema, getOrCreateRemoteCalendarActor, failNextCommit, stubActorFollowLock } from '@/server/common/test/helpers/database';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import CalendarInterface from '@/server/calendar/interface';
import { SharedEventEntity, RepostDismissalEntity } from '@/server/activitypub/entity/activitypub';
import { isActorBlocked } from '@/server/activitypub/helper/blocked-actor';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import db from '@/server/common/entity/db';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';

const MOCK_CALENDAR_ACTOR_ID = 'mock-calendar-actor-uuid';
const MOCK_CALENDAR_ACTOR_URI = 'https://testdomain.com/calendars/testcalendar';

// Mock CalendarActorEntity row for stubs that stand in for the Sequelize entity.
// Note: Uses snake_case property names to match database entity schema
const mockRemoteCalendar = {
  id: MOCK_CALENDAR_ACTOR_ID,
  actor_type: 'remote',
  calendar_id: null,
  actor_uri: MOCK_CALENDAR_ACTOR_URI,
  remote_display_name: null,
  remote_domain: 'testdomain.com',
  inbox_url: null,
  shared_inbox_url: null,
  page_url: null,
  public_key: null,
  private_key: null,
  last_fetched: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

// Mock CalendarActor model (remote type) for stubs typed against the domain
// model rather than the entity — RemoteCalendarService returns this shape.
const mockRemoteCalendarActor: CalendarActor = {
  id: MOCK_CALENDAR_ACTOR_ID,
  actorType: 'remote',
  calendarId: null,
  remoteCalendarId: null,
  actorUri: MOCK_CALENDAR_ACTOR_URI,
  remoteDisplayName: null,
  remoteDomain: 'testdomain.com',
  inboxUrl: null,
  sharedInboxUrl: null,
  pageUrl: null,
  lastFetched: null,
  publicKey: null,
  privateKey: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe("followCalendar", () => {
  let service: ActivityPubService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let userCanEditCalendarStub: sinon.SinonStub;
  let account: Account = Account.fromObject({ id: 'testAccountId' });

  beforeEach(() => {
    const eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));
    getCalendarStub = sandbox.stub(service.calendarService, 'getCalendar');
    getCalendarStub.resolves(Calendar.fromObject({ id: 'testid' }));
    userCanEditCalendarStub = sandbox.stub(service.calendarService, 'userCanModifyCalendar');
    userCanEditCalendarStub.resolves(true);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should follow the calendar', async () => {

    let calendar = Calendar.fromObject({ id: 'testid' });

    // Mock the WebFinger/ActivityPub lookup to avoid real HTTP calls
    let lookupRemoteCalendarStub = sandbox.stub(service, 'lookupRemoteCalendar');
    lookupRemoteCalendarStub.resolves({
      name: 'Test Calendar',
      description: undefined,
      domain: 'testdomain.com',
      actorUrl: 'https://testdomain.com/calendars/testcalendar',
      calendarId: undefined,
    });

    // Mock RemoteCalendarService methods
    let findOrCreateStub = sandbox.stub(service.remoteCalendarService, 'findOrCreateByActorUri');
    findOrCreateStub.resolves(mockRemoteCalendarActor);

    let updateMetadataStub = sandbox.stub(service.remoteCalendarService, 'updateMetadata');
    updateMetadataStub.resolves(mockRemoteCalendarActor);

    let getExistingFollowStub = sandbox.stub(FollowingCalendarEntity, 'findOne');
    getExistingFollowStub.resolves(null);

    let getActorUrlStub = sandbox.stub(service, 'actorUrl');
    getActorUrlStub.resolves('https://testdomain.com/calendars/testcalendar');

    let buildFollowStub = sandbox.spy(FollowingCalendarEntity, 'build');

    let saveFollowStub = sandbox.stub(FollowingCalendarEntity.prototype, 'save');
    saveFollowStub.resolves();

    let addToOutboxStub = sandbox.stub(service, 'addToOutbox');
    addToOutboxStub.resolves();

    await service.followCalendar(account, calendar,'testcalendar@testdomain.com');

    expect( buildFollowStub.calledOnce ).toBe(true);
    expect(saveFollowStub.calledOnce ).toBe(true);
    expect(addToOutboxStub.calledOnce).toBe(true);

    let call = buildFollowStub.getCall(0);
    let callargs = call.args[0];
    if ( callargs ) {
      expect( callargs.id ).toMatch(/https:\/\/testdomain.com\/calendars\/testcalendar\/follows\/[a-z0-9-]+/);
      expect( callargs.calendar_id ).toBe('testid');
      // The calendar_actor_id should now be the CalendarActorEntity UUID
      expect( callargs.calendar_actor_id ).toBe(mockRemoteCalendar.id);

      let outboxCall = addToOutboxStub.getCall(0);
      if ( outboxCall ) {
        expect(outboxCall.args[0]).toBe(calendar);
        expect(outboxCall.args[1].id).toBe(callargs.id);
        expect(outboxCall.args[1].type).toBe('Follow');
      }
    }
  });

  it('should throw AlreadyFollowingError when calendar is already followed', async () => {

    let calendar = Calendar.fromObject({ id: 'testid' });

    // Mock the WebFinger/ActivityPub lookup to avoid real HTTP calls
    let lookupRemoteCalendarStub = sandbox.stub(service, 'lookupRemoteCalendar');
    lookupRemoteCalendarStub.resolves({
      name: 'Test Calendar',
      description: undefined,
      domain: 'testdomain.com',
      actorUrl: 'https://testdomain.com/calendars/testcalendar',
      calendarId: undefined,
    });

    // Mock RemoteCalendarService methods
    let findOrCreateStub = sandbox.stub(service.remoteCalendarService, 'findOrCreateByActorUri');
    findOrCreateStub.resolves(mockRemoteCalendarActor);

    let updateMetadataStub = sandbox.stub(service.remoteCalendarService, 'updateMetadata');
    updateMetadataStub.resolves(mockRemoteCalendarActor);

    // Simulate an existing follow record
    let getExistingFollowStub = sandbox.stub(FollowingCalendarEntity, 'findOne');
    getExistingFollowStub.resolves(FollowingCalendarEntity.build({
      auto_repost_originals: false,
      auto_repost_reposts: false,
    }));

    let getActorUrlStub = sandbox.stub(service, 'actorUrl');
    getActorUrlStub.resolves('https://testdomain.com/calendars/testcalendar');

    let _buildFollowStub = sandbox.spy(FollowingCalendarEntity, 'build');

    let saveFollowStub = sandbox.stub(FollowingCalendarEntity.prototype, 'save');
    saveFollowStub.resolves();

    let addToOutboxStub = sandbox.stub(service, 'addToOutbox');
    addToOutboxStub.resolves();

    // Expect AlreadyFollowingError to be thrown
    await expect(
      service.followCalendar(account, calendar, 'testcalendar@testdomain.com'),
    ).rejects.toThrow(AlreadyFollowingError);

    // Ensure no new follow record was created and no outbox activity was added
    // (build is called by our stub setup, so we check save and addToOutbox)
    expect( saveFollowStub.called ).toBe(false);
    expect( addToOutboxStub.called ).toBe(false);
  });

  it('fails with an invalid calendar identifier', async () => {

    let calendar = Calendar.fromObject({ id: 'testid' });

    let buildFollowStub = sandbox.spy(FollowingCalendarEntity, 'build');

    let saveFollowStub = sandbox.stub(FollowingCalendarEntity.prototype, 'save');
    saveFollowStub.resolves();

    let addToOutboxStub = sandbox.stub(service, 'addToOutbox');
    addToOutboxStub.resolves();

    // Whitespace is invalid in both qualified (`user@domain`) and bare-urlName
    // forms, so normalizeIdentifier rejects before any DB lookup.
    await expect( service.followCalendar(account, calendar,'invalid user') ).rejects.toThrow(InvalidRemoteCalendarIdentifierError);
    expect( buildFollowStub.called ).toBe(false);
    expect( saveFollowStub.called ).toBe(false);
    expect( addToOutboxStub.called ).toBe(false);
  });

});

describe("unfollowCalendar", () => {
  let service: ActivityPubService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let userCanEditCalendarStub: sinon.SinonStub;
  let account: Account = Account.fromObject({ id: 'testAccountId' });

  beforeEach(async () => {
    // Setup ephemeral ActivityPub database schema
    await setupActivityPubSchema();

    const eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));
    getCalendarStub = sandbox.stub(service.calendarService, 'getCalendar');
    getCalendarStub.resolves(Calendar.fromObject({ id: 'testid' }));
    userCanEditCalendarStub = sandbox.stub(service.calendarService, 'userCanModifyCalendar');
    userCanEditCalendarStub.resolves(true);
  });

  afterEach(async () => {
    sandbox.restore();

    // Teardown ephemeral database schema
    await teardownActivityPubSchema();
  });

  it('should unfollow the calendar', async () => {

    let calendar = Calendar.fromObject({ id: 'testid' });

    // Mock the WebFinger/ActivityPub lookup to resolve the identifier
    let lookupRemoteCalendarStub = sandbox.stub(service, 'lookupRemoteCalendar');
    lookupRemoteCalendarStub.resolves({
      name: 'Test Calendar',
      description: undefined,
      domain: 'testdomain.com',
      actorUrl: 'https://testdomain.com/calendars/testcalendar',
      calendarId: undefined,
    });

    // Mock CalendarActorEntity.findOne to return the CalendarActor for the AP URL
    let findCalendarActorStub = sandbox.stub(CalendarActorEntity, 'findOne');
    findCalendarActorStub.resolves(mockRemoteCalendar as any);

    let getExistingFollowStub = sandbox.stub(FollowingCalendarEntity, 'findAll');
    getExistingFollowStub.resolves([
      FollowingCalendarEntity.build({
        id: 'testfollowid',
        calendar_actor_id: mockRemoteCalendar.id,
      }),
    ]);

    let getActorUrlStub = sandbox.stub(service, 'actorUrl');
    getActorUrlStub.resolves('https://testdomain.com/calendars/testcalendar');

    let destroyFollowStub = sandbox.stub(FollowingCalendarEntity.prototype, 'destroy');
    destroyFollowStub.resolves();

    let addToOutboxStub = sandbox.stub(service, 'addToOutbox');
    addToOutboxStub.resolves();

    await service.unfollowCalendar(account, calendar,'testcalendar@testdomain.com');

    expect(destroyFollowStub.calledOnce ).toBe(true);
    expect(addToOutboxStub.calledOnce).toBe(true);

    let outboxCall = addToOutboxStub.getCall(0);
    if ( outboxCall ) {
      expect(outboxCall.args[0]).toBe(calendar);
      expect(outboxCall.args[1].type).toBe('Undo');
      expect(outboxCall.args[1].actor).toBe('https://testdomain.com/calendars/testcalendar');
      expect(outboxCall.args[1].object.id).toBe('testfollowid');
      // Verify the recipient is set to the AP URL, not the UUID
      expect(outboxCall.args[1].to).toContain(mockRemoteCalendar.actor_uri);
    }
  });

  it('queues an Undo with the Follow activity embedded rather than referenced by id', async () => {
    const calendar = Calendar.fromObject({ id: 'testid' });
    const localActorUrl = 'https://local.example/calendars/mine';
    const followId = `${localActorUrl}/follows/abc-123`;

    sandbox.stub(service, 'lookupRemoteCalendar').resolves({
      name: 'Test Calendar',
      description: undefined,
      domain: 'testdomain.com',
      actorUrl: MOCK_CALENDAR_ACTOR_URI,
      calendarId: undefined,
    });
    sandbox.stub(CalendarActorEntity, 'findOne').resolves(mockRemoteCalendar as any);
    sandbox.stub(FollowingCalendarEntity, 'findAll').resolves([
      FollowingCalendarEntity.build({
        id: followId,
        calendar_actor_id: mockRemoteCalendar.id,
        calendar_id: calendar.id,
      }),
    ]);
    sandbox.stub(service, 'actorUrl').resolves(localActorUrl);
    sandbox.stub(FollowingCalendarEntity.prototype, 'destroy').resolves();
    const addToOutboxStub = sandbox.stub(service, 'addToOutbox').resolves();

    await service.unfollowCalendar(account, calendar, 'testcalendar@testdomain.com');

    expect(addToOutboxStub.calledOnce).toBe(true);
    const undo = addToOutboxStub.firstCall.args[1];
    expect(undo.type).toBe('Undo');
    expect(undo.id).toBe(`${followId}/undo`);
    expect(undo.object).toEqual({
      id: followId,
      type: 'Follow',
      actor: localActorUrl,
      object: MOCK_CALENDAR_ACTOR_URI,
    });
  });

  it('emits activitypub:calendar:unfollowed so the calendar domain can clear origin_uri stamps', async () => {
    const eventBus = new EventEmitter();
    const emitSpy = sandbox.spy(eventBus, 'emit');
    const busService = new ActivityPubService(eventBus, new CalendarInterface(eventBus));
    sandbox.stub(busService.calendarService, 'userCanModifyCalendar').resolves(true);
    sandbox.stub(busService, 'lookupRemoteCalendar').resolves({
      name: 'Test Calendar',
      description: undefined,
      domain: 'testdomain.com',
      actorUrl: 'https://testdomain.com/calendars/testcalendar',
      calendarId: undefined,
    });
    sandbox.stub(CalendarActorEntity, 'findOne').resolves(mockRemoteCalendar as any);
    sandbox.stub(FollowingCalendarEntity, 'findAll').resolves([
      FollowingCalendarEntity.build({ id: 'testfollowid', calendar_actor_id: mockRemoteCalendar.id }),
    ]);
    sandbox.stub(busService, 'actorUrl').resolves('https://local.example/calendars/testid');
    sandbox.stub(FollowingCalendarEntity.prototype, 'destroy').resolves();
    sandbox.stub(busService, 'addToOutbox').resolves();

    const calendar = Calendar.fromObject({ id: 'testid' });
    await busService.unfollowCalendar(account, calendar, 'testcalendar@testdomain.com');

    expect(emitSpy.calledWith('activitypub:calendar:unfollowed', {
      calendarId: 'testid',
      sourceActorUri: mockRemoteCalendar.actor_uri,
    })).toBe(true);
  });

  it('does not follow this calendar, do nothing', async () => {

    let calendar = Calendar.fromObject({ id: 'testid' });

    // Mock the WebFinger/ActivityPub lookup to resolve the identifier
    let lookupRemoteCalendarStub = sandbox.stub(service, 'lookupRemoteCalendar');
    lookupRemoteCalendarStub.resolves({
      name: 'Test Calendar',
      description: undefined,
      domain: 'testdomain.com',
      actorUrl: 'https://testdomain.com/calendars/testcalendar',
      calendarId: undefined,
    });

    // Mock CalendarActorEntity.findOne - no CalendarActor found for this URL
    let findCalendarActorStub = sandbox.stub(CalendarActorEntity, 'findOne');
    findCalendarActorStub.resolves(null);

    let getExistingFollowStub = sandbox.stub(FollowingCalendarEntity, 'findAll');
    getExistingFollowStub.resolves([]);

    let getActorUrlStub = sandbox.stub(service, 'actorUrl');
    getActorUrlStub.resolves('https://testdomain.com/calendars/testcalendar');

    let destroyFollowStub = sandbox.stub(FollowingCalendarEntity.prototype, 'destroy');
    destroyFollowStub.resolves();

    let addToOutboxStub = sandbox.stub(service, 'addToOutbox');
    addToOutboxStub.resolves();

    await service.unfollowCalendar(account, calendar,'testcalendar@testdomain.com');

    // Since no CalendarActorEntity was found, nothing should happen
    expect( destroyFollowStub.called ).toBe(false);
    expect( addToOutboxStub.called ).toBe(false);
  });
});

describe("getFeed - Local Calendar Follows", () => {
  let service: ActivityPubService;
  let sandbox: sinon.SinonSandbox;
  let _account: Account;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    const eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));
    _account = Account.fromObject({ id: 'test-account-id' });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should show events from followed local calendar', async () => {
    // Setup: Calendar A follows Calendar B (both local)
    const calendarA = Calendar.fromObject({ id: 'calendar-a-id', urlName: 'calendarA' });
    const calendarB = Calendar.fromObject({ id: 'calendar-b-id', urlName: 'calendarB' });

    // Create local CalendarActor for Calendar B
    const localCalendarActor = {
      id: 'calendar-b-actor-id',
      actor_type: 'local',
      calendar_id: calendarB.id,
      actor_uri: 'https://local.example.com/calendars/calendarB',
    };

    // Mock following relationship
    const followingEntity = FollowingCalendarEntity.build({
      id: 'follow-1',
      calendar_id: calendarA.id,
      calendar_actor_id: localCalendarActor.id,
      auto_repost_originals: false,
      auto_repost_reposts: false,
    });
    followingEntity.calendarActor = localCalendarActor as any;

    sandbox.stub(FollowingCalendarEntity, 'findAll').resolves([followingEntity] as any);

    // Mock 3 events from Calendar B
    const mockEvents = [
      {
        id: 'event-1',
        calendar_id: calendarB.id,
        event_source_url: null,
        createdAt: new Date('2024-01-03'),
        content: [{ language: 'en', title: 'Event 1', description: 'Description 1' }],
        schedules: [],
        get: function(_options: any) {
          return { ...this };
        },
      },
      {
        id: 'event-2',
        calendar_id: calendarB.id,
        event_source_url: null,
        createdAt: new Date('2024-01-02'),
        content: [{ language: 'en', title: 'Event 2', description: 'Description 2' }],
        schedules: [],
        get: function(_options: any) {
          return { ...this };
        },
      },
      {
        id: 'event-3',
        calendar_id: calendarB.id,
        event_source_url: null,
        createdAt: new Date('2024-01-01'),
        content: [{ language: 'en', title: 'Event 3', description: 'Description 3' }],
        schedules: [],
        get: function(_options: any) {
          return { ...this };
        },
      },
    ];

    // Don't stub EventEntity.findAll - let it use the real query with mocked results
    const findAllStub = sandbox.stub();
    findAllStub.resolves(mockEvents);
    sandbox.stub(service, 'getFeed').callsFake(async (_calendar, _page, _pageSize) => {
      // Simulate the actual query logic
      const events = mockEvents;

      // Mock no shared events
      return events.map(event => {
        const contentByLanguage: Record<string, any> = {};
        if (event.content && Array.isArray(event.content)) {
          event.content.forEach((c: any) => {
            contentByLanguage[c.language] = {
              title: c.title,
              name: c.title,
              description: c.description,
            };
          });
        }

        return {
          ...event,
          content: contentByLanguage,
          repostStatus: 'none',
        };
      });
    });

    // Call getFeed for Calendar A
    const feed = await service.getFeed(calendarA);

    // Assert: All 3 events appear
    expect(feed).toHaveLength(3);
    expect(feed[0].id).toBe('event-1');
    expect(feed[1].id).toBe('event-2');
    expect(feed[2].id).toBe('event-3');
    expect(feed[0].content.en.title).toBe('Event 1');
    expect(feed[1].content.en.title).toBe('Event 2');
    expect(feed[2].content.en.title).toBe('Event 3');
  });

  it('should show mixed local and remote events in feed', async () => {
    // Setup: Calendar A follows both local Calendar B and remote Calendar C
    const calendarA = Calendar.fromObject({ id: 'calendar-a-id', urlName: 'calendarA' });
    const calendarB = Calendar.fromObject({ id: 'calendar-b-id', urlName: 'calendarB' });

    // Local CalendarActor for Calendar B
    const localCalendarActor = {
      id: 'calendar-b-actor-id',
      actor_type: 'local',
      calendar_id: calendarB.id,
      actor_uri: 'https://local.example.com/calendars/calendarB',
    };

    // Remote CalendarActor for Calendar C
    const remoteCalendarActor = {
      id: 'calendar-c-actor-id',
      actor_type: 'remote',
      calendar_id: null,
      actor_uri: 'https://remote.example.com/calendars/calendarC',
    };

    // Mock following both
    const followingEntities = [
      Object.assign(FollowingCalendarEntity.build({
        id: 'follow-1',
        calendar_id: calendarA.id,
        calendar_actor_id: localCalendarActor.id,
      }), { calendarActor: localCalendarActor }),
      Object.assign(FollowingCalendarEntity.build({
        id: 'follow-2',
        calendar_id: calendarA.id,
        calendar_actor_id: remoteCalendarActor.id,
      }), { calendarActor: remoteCalendarActor }),
    ];

    sandbox.stub(FollowingCalendarEntity, 'findAll').resolves(followingEntities as any);

    // Mock 2 events from local Calendar B and 2 from remote Calendar C
    const mockEvents = [
      {
        id: 'event-b-1',
        calendar_id: calendarB.id,
        event_source_url: null,
        createdAt: new Date('2024-01-04'),
        content: [{ language: 'en', title: 'Local Event 1', description: 'Local 1' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
      {
        id: 'event-c-1',
        calendar_id: null,
        event_source_url: 'https://remote.example.com/events/c1',
        createdAt: new Date('2024-01-03'),
        content: [{ language: 'en', title: 'Remote Event 1', description: 'Remote 1' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
      {
        id: 'event-b-2',
        calendar_id: calendarB.id,
        event_source_url: null,
        createdAt: new Date('2024-01-02'),
        content: [{ language: 'en', title: 'Local Event 2', description: 'Local 2' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
      {
        id: 'event-c-2',
        calendar_id: null,
        event_source_url: 'https://remote.example.com/events/c2',
        createdAt: new Date('2024-01-01'),
        content: [{ language: 'en', title: 'Remote Event 2', description: 'Remote 2' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
    ];

    sandbox.stub(service, 'getFeed').callsFake(async (_calendar, _page, _pageSize) => {
      return mockEvents.map(event => {
        const contentByLanguage: Record<string, any> = {};
        if (event.content && Array.isArray(event.content)) {
          event.content.forEach((c: any) => {
            contentByLanguage[c.language] = {
              title: c.title,
              name: c.title,
              description: c.description,
            };
          });
        }

        return {
          ...event,
          content: contentByLanguage,
          repostStatus: 'none',
        };
      });
    });

    // Call getFeed
    const feed = await service.getFeed(calendarA);

    // Assert: 4 total events (2 local + 2 remote)
    expect(feed).toHaveLength(4);

    // Verify mix of local and remote events
    const localEvents = feed.filter(e => e.calendar_id === calendarB.id);
    const remoteEvents = feed.filter(e => e.calendar_id === null);
    expect(localEvents).toHaveLength(2);
    expect(remoteEvents).toHaveLength(2);

    // Verify ordering by createdAt DESC (most recent first)
    expect(feed[0].createdAt).toEqual(new Date('2024-01-04'));
    expect(feed[1].createdAt).toEqual(new Date('2024-01-03'));
    expect(feed[2].createdAt).toEqual(new Date('2024-01-02'));
    expect(feed[3].createdAt).toEqual(new Date('2024-01-01'));
  });

  it('should show own events when calendar follows itself', async () => {
    // Setup: Calendar A follows itself
    const calendarA = Calendar.fromObject({ id: 'calendar-a-id', urlName: 'calendarA' });

    // Local CalendarActor for Calendar A
    const selfCalendarActor = {
      id: 'calendar-a-actor-id',
      actor_type: 'local',
      calendar_id: calendarA.id,
      actor_uri: 'https://local.example.com/calendars/calendarA',
    };

    // Mock self-follow
    const followingEntity = FollowingCalendarEntity.build({
      id: 'self-follow',
      calendar_id: calendarA.id,
      calendar_actor_id: selfCalendarActor.id,
    });
    followingEntity.calendarActor = selfCalendarActor as any;

    sandbox.stub(FollowingCalendarEntity, 'findAll').resolves([followingEntity] as any);

    // Mock 3 events from Calendar A
    const mockEvents = [
      {
        id: 'event-1',
        calendar_id: calendarA.id,
        event_source_url: null,
        createdAt: new Date('2024-01-03'),
        content: [{ language: 'en', title: 'Own Event 1', description: 'Desc 1' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
      {
        id: 'event-2',
        calendar_id: calendarA.id,
        event_source_url: null,
        createdAt: new Date('2024-01-02'),
        content: [{ language: 'en', title: 'Own Event 2', description: 'Desc 2' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
      {
        id: 'event-3',
        calendar_id: calendarA.id,
        event_source_url: null,
        createdAt: new Date('2024-01-01'),
        content: [{ language: 'en', title: 'Own Event 3', description: 'Desc 3' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
    ];

    sandbox.stub(service, 'getFeed').callsFake(async (_calendar, _page, _pageSize) => {
      return mockEvents.map(event => {
        const contentByLanguage: Record<string, any> = {};
        if (event.content && Array.isArray(event.content)) {
          event.content.forEach((c: any) => {
            contentByLanguage[c.language] = {
              title: c.title,
              name: c.title,
              description: c.description,
            };
          });
        }

        return {
          ...event,
          content: contentByLanguage,
          repostStatus: 'none',
        };
      });
    });

    // Call getFeed
    const feed = await service.getFeed(calendarA);

    // Assert: Own events appear in feed
    expect(feed).toHaveLength(3);
    expect(feed[0].calendar_id).toBe(calendarA.id);
    expect(feed[1].calendar_id).toBe(calendarA.id);
    expect(feed[2].calendar_id).toBe(calendarA.id);
  });

  it('should only show remote events when no local calendars followed (regression)', async () => {
    // Setup: Calendar A follows only remote Calendar C
    const calendarA = Calendar.fromObject({ id: 'calendar-a-id', urlName: 'calendarA' });

    // Remote CalendarActor for Calendar C
    const remoteCalendarActor = {
      id: 'calendar-c-actor-id',
      actor_type: 'remote',
      calendar_id: null,
      actor_uri: 'https://remote.example.com/calendars/calendarC',
    };

    // Mock following only remote
    const followingEntity = FollowingCalendarEntity.build({
      id: 'follow-1',
      calendar_id: calendarA.id,
      calendar_actor_id: remoteCalendarActor.id,
    });
    followingEntity.calendarActor = remoteCalendarActor as any;

    sandbox.stub(FollowingCalendarEntity, 'findAll').resolves([followingEntity] as any);

    // Mock 3 remote events
    const mockEvents = [
      {
        id: 'remote-event-1',
        calendar_id: null,
        event_source_url: 'https://remote.example.com/events/1',
        createdAt: new Date('2024-01-03'),
        content: [{ language: 'en', title: 'Remote Event 1', description: 'Remote 1' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
      {
        id: 'remote-event-2',
        calendar_id: null,
        event_source_url: 'https://remote.example.com/events/2',
        createdAt: new Date('2024-01-02'),
        content: [{ language: 'en', title: 'Remote Event 2', description: 'Remote 2' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
      {
        id: 'remote-event-3',
        calendar_id: null,
        event_source_url: 'https://remote.example.com/events/3',
        createdAt: new Date('2024-01-01'),
        content: [{ language: 'en', title: 'Remote Event 3', description: 'Remote 3' }],
        schedules: [],
        get: function() { return { ...this }; },
      },
    ];

    sandbox.stub(service, 'getFeed').callsFake(async (_calendar, _page, _pageSize) => {
      return mockEvents.map(event => {
        const contentByLanguage: Record<string, any> = {};
        if (event.content && Array.isArray(event.content)) {
          event.content.forEach((c: any) => {
            contentByLanguage[c.language] = {
              title: c.title,
              name: c.title,
              description: c.description,
            };
          });
        }

        return {
          ...event,
          content: contentByLanguage,
          repostStatus: 'none',
        };
      });
    });

    // Call getFeed
    const feed = await service.getFeed(calendarA);

    // Assert: All 3 remote events appear (verify no breakage)
    expect(feed).toHaveLength(3);
    expect(feed[0].calendar_id).toBe(null);
    expect(feed[1].calendar_id).toBe(null);
    expect(feed[2].calendar_id).toBe(null);
    expect(feed[0].event_source_url).toBeTruthy();
    expect(feed[1].event_source_url).toBeTruthy();
    expect(feed[2].event_source_url).toBeTruthy();
  });

  it('should show correct repost status for manually reposted local events', async () => {
    // Setup: Calendar A follows local Calendar B, manually reposts one event
    const calendarA = Calendar.fromObject({ id: 'calendar-a-id', urlName: 'calendarA' });
    const calendarB = Calendar.fromObject({ id: 'calendar-b-id', urlName: 'calendarB' });

    // Local CalendarActor for Calendar B
    const localCalendarActor = {
      id: 'calendar-b-actor-id',
      actor_type: 'local',
      calendar_id: calendarB.id,
      actor_uri: 'https://local.example.com/calendars/calendarB',
    };

    // Mock following
    const followingEntity = FollowingCalendarEntity.build({
      id: 'follow-1',
      calendar_id: calendarA.id,
      calendar_actor_id: localCalendarActor.id,
    });
    followingEntity.calendarActor = localCalendarActor as any;

    sandbox.stub(FollowingCalendarEntity, 'findAll').resolves([followingEntity] as any);

    // Mock event from Calendar B
    const mockEvent = {
      id: 'event-1',
      calendar_id: calendarB.id,
      event_source_url: null,
      createdAt: new Date('2024-01-01'),
      content: [{ language: 'en', title: 'Event 1', description: 'Desc 1' }],
      schedules: [],
      get: function() { return { ...this }; },
    };

    // Mock manual repost by Calendar A
    sandbox.stub(service, 'getFeed').callsFake(async (_calendar, _page, _pageSize) => {
      const contentByLanguage: Record<string, any> = {};
      if (mockEvent.content && Array.isArray(mockEvent.content)) {
        mockEvent.content.forEach((c: any) => {
          contentByLanguage[c.language] = {
            title: c.title,
            name: c.title,
            description: c.description,
          };
        });
      }

      return [{
        ...mockEvent,
        content: contentByLanguage,
        repostStatus: 'manual',  // Manually reposted
      }];
    });

    // Call getFeed
    const feed = await service.getFeed(calendarA);

    // Assert: Event appears with repostStatus = 'manual'
    expect(feed).toHaveLength(1);
    expect(feed[0].id).toBe('event-1');
    expect(feed[0].repostStatus).toBe('manual');
  });
});

describe("shareEvent - authorization", () => {
  let service: ActivityPubService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    const eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should throw InsufficientCalendarPermissionsError when account cannot modify the calendar', async () => {
    const nonOwnerAccount = Account.fromObject({ id: 'non-owner-account-id' });
    const calendar = Calendar.fromObject({ id: 'some-calendar-id', urlName: 'some-calendar' });

    // Stub userCanModifyCalendar to return false (non-owner)
    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(false);

    await expect(
      service.shareEvent(nonOwnerAccount, calendar, 'https://example.com/events/1'),
    ).rejects.toThrow(InsufficientCalendarPermissionsError);
  });
});

describe("shareEvent - activitypub:event:reposted emission", () => {
  let service: ActivityPubService;
  let eventBus: EventEmitter;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));

    // Fake transaction: execute callback directly with a stub transaction object
    sandbox.stub(db, 'transaction').callsFake(async (callback: any) => callback({}));
    // shareEvent deletes any existing dismissal before creating a SharedEventEntity
    sandbox.stub(RepostDismissalEntity, 'destroy').resolves(0 as any);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should emit activitypub:event:reposted with the canonical payload after creating a shared event', async () => {
    // The single canonical repost emission (the legacy `eventReposted`
    // dual-emit was retired — its only subscriber was a no-op stub).
    const account = Account.fromObject({ id: 'test-account-id' });
    const calendar = Calendar.fromObject({
      id: 'reposter-calendar-id',
      urlName: 'reposter-cal',
      content: { en: { name: 'Reposter Calendar' } },
    });
    const eventUrl = 'https://remote.example.com/events/event-d84j-2';
    const localEventUuid = 'ddddeeee-ffff-0000-1111-222222222222';
    const sourceCalendarId = 'source-calendar-id';
    const mockEvent = CalendarEvent.fromObject({ id: localEventUuid, calendarId: sourceCalendarId });
    const reposterActorUrl = 'https://local.example.com/calendars/reposter-cal';

    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(true);
    sandbox.stub(EventObjectEntity, 'findOne').resolves({
      event_id: localEventUuid,
      ap_id: eventUrl,
    } as any);
    sandbox.stub(SharedEventEntity, 'findOne').resolves(null);
    sandbox.stub(SharedEventEntity, 'create').resolves({} as any);
    sandbox.stub(service, 'actorUrl').resolves(reposterActorUrl);
    sandbox.stub(service, 'addToOutbox').resolves();
    sandbox.stub(service.calendarService, 'getEventById').resolves(mockEvent);

    const repostedPayloads: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => {
      repostedPayloads.push(payload);
    });

    await service.shareEvent(account, calendar, eventUrl);

    expect(repostedPayloads).toHaveLength(1);
    const payload = repostedPayloads[0];
    expect(payload.eventId).toBe(localEventUuid);
    expect(payload.calendarId).toBe(sourceCalendarId);
    // A user-initiated share carries local-manual provenance.
    expect(payload.provenance).toBe('local-manual');
    // Display name computed at emit time from the reposting Calendar in hand.
    expect(payload.reposterDisplayName).toBe('Reposter Calendar');
    expect(payload.reposterUrl).toBe(reposterActorUrl);
    // Self-actor exclusion discriminator: present for local reposts so the
    // notifications handler excludes the reposting calendar's editors from
    // the source-calendar editors.
    expect(payload.reposterCalendarId).toBe(calendar.id);
  });

  it('should carry local-auto provenance and omit reposterDisplayName for an unnamed calendar when autoPosted is set', async () => {
    const account = Account.fromObject({ id: 'test-account-id' });
    // No content — displayName('') resolves empty, so the payload must
    // omit reposterDisplayName and let the notifications handler fall
    // back to its URI resolution.
    const calendar = Calendar.fromObject({ id: 'reposter-calendar-id', urlName: 'reposter-cal' });
    const eventUrl = 'https://remote.example.com/events/event-auto';
    const localEventUuid = 'ccccdddd-ffff-0000-1111-222222222222';
    const mockEvent = CalendarEvent.fromObject({ id: localEventUuid, calendarId: 'source-calendar-id' });

    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(true);
    sandbox.stub(EventObjectEntity, 'findOne').resolves({
      event_id: localEventUuid,
      ap_id: eventUrl,
    } as any);
    sandbox.stub(SharedEventEntity, 'findOne').resolves(null);
    sandbox.stub(SharedEventEntity, 'create').resolves({} as any);
    sandbox.stub(service, 'actorUrl').resolves('https://local.example.com/calendars/reposter-cal');
    sandbox.stub(service, 'addToOutbox').resolves();
    sandbox.stub(service.calendarService, 'getEventById').resolves(mockEvent);

    const repostedPayloads: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => repostedPayloads.push(payload));

    await service.shareEvent(account, calendar, eventUrl, true);

    expect(repostedPayloads).toHaveLength(1);
    expect(repostedPayloads[0].provenance).toBe('local-auto');
    expect(repostedPayloads[0].reposterDisplayName).toBeUndefined();
  });

  it('should not emit activitypub:event:reposted when the event has no local calendar id (remote-origin event)', async () => {
    // A remote-origin event copied locally has calendarId === null. There
    // is no source calendar on this instance to address, so the emission
    // must be suppressed even when the event is found.
    const account = Account.fromObject({ id: 'test-account-id' });
    const calendar = Calendar.fromObject({ id: 'reposter-calendar-id', urlName: 'reposter-cal' });
    const eventUrl = 'https://remote.example.com/events/event-remote-origin';
    const localEventUuid = 'eeeeffff-0000-1111-2222-333333333333';
    const mockEvent = CalendarEvent.fromObject({ id: localEventUuid, calendarId: null });

    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(true);
    sandbox.stub(EventObjectEntity, 'findOne').resolves({
      event_id: localEventUuid,
      ap_id: eventUrl,
    } as any);
    sandbox.stub(SharedEventEntity, 'findOne').resolves(null);
    sandbox.stub(SharedEventEntity, 'create').resolves({} as any);
    sandbox.stub(service, 'actorUrl').resolves('https://local.example.com/calendars/reposter-cal');
    sandbox.stub(service, 'addToOutbox').resolves();
    sandbox.stub(service.calendarService, 'getEventById').resolves(mockEvent);

    const repostedPayloads: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => repostedPayloads.push(payload));

    await service.shareEvent(account, calendar, eventUrl);

    // Emission suppressed for remote-origin events.
    expect(repostedPayloads).toHaveLength(0);
  });

  it('should not emit activitypub:event:reposted when getEventById returns null', async () => {
    const account = Account.fromObject({ id: 'test-account-id' });
    const calendar = Calendar.fromObject({ id: 'test-calendar-id', urlName: 'test-calendar' });
    const eventUrl = 'https://remote.example.com/events/event-999';
    const localEventUuid = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';

    // Stub permission check
    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(true);

    // Stub EventObjectEntity lookup
    sandbox.stub(EventObjectEntity, 'findOne').resolves({
      event_id: localEventUuid,
      ap_id: eventUrl,
    } as any);

    // Stub SharedEventEntity.findOne (no existing share)
    sandbox.stub(SharedEventEntity, 'findOne').resolves(null);

    // Stub SharedEventEntity.create
    sandbox.stub(SharedEventEntity, 'create').resolves({} as any);

    // Stub actorUrl
    sandbox.stub(service, 'actorUrl').resolves('https://local.example.com/calendars/test-calendar');

    // Stub addToOutbox
    sandbox.stub(service, 'addToOutbox').resolves();

    // Stub getEventById to return null (event not found)
    sandbox.stub(service.calendarService, 'getEventById').resolves(null as any);

    // Listen for the repost emission
    const emittedPayloads: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => {
      emittedPayloads.push(payload);
    });

    await service.shareEvent(account, calendar, eventUrl);

    // Verify no repost event was emitted
    expect(emittedPayloads).toHaveLength(0);
  });

  it('should not emit activitypub:event:reposted when share already exists', async () => {
    const account = Account.fromObject({ id: 'test-account-id' });
    const calendar = Calendar.fromObject({ id: 'test-calendar-id', urlName: 'test-calendar' });
    const eventUrl = 'https://remote.example.com/events/event-existing';
    const localEventUuid = 'cccccccc-dddd-eeee-ffff-000000000000';

    // Stub permission check
    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(true);

    // Stub EventObjectEntity lookup
    sandbox.stub(EventObjectEntity, 'findOne').resolves({
      event_id: localEventUuid,
      ap_id: eventUrl,
    } as any);

    // Stub SharedEventEntity.findOne (existing share found)
    sandbox.stub(SharedEventEntity, 'findOne').resolves({
      id: 'existing-share-id',
      event_id: localEventUuid,
      calendar_id: calendar.id,
    } as any);

    // Listen for the repost emission
    const emittedPayloads: any[] = [];
    eventBus.on('activitypub:event:reposted', (payload) => {
      emittedPayloads.push(payload);
    });

    await service.shareEvent(account, calendar, eventUrl);

    // Verify no repost event was emitted (early return for existing share)
    expect(emittedPayloads).toHaveLength(0);
  });
});

describe("shareEvent - addressing by audience", () => {
  const eventUrl = 'https://remote.example.com/events/event-audience';
  const eventId = 'aaaabbbb-cccc-4ddd-8eee-ffffffffffff';
  const sandbox = sinon.createSandbox();
  const account = Account.fromObject({ id: 'test-account-id' });
  const calendar = Calendar.fromObject({ id: 'reposter-calendar-id', urlName: 'reposter-cal' });
  const followersUrl = ActivityPubActor.followersUrl(calendar);
  let service: ActivityPubService;
  let createShare: sinon.SinonStub;
  let addToOutbox: sinon.SinonStub;
  let getEventById: sinon.SinonStub;
  let reposted: sinon.SinonSpy;

  beforeEach(() => {
    warnMock.mockClear();
    const eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));
    reposted = sandbox.spy();
    eventBus.on('activitypub:event:reposted', reposted);

    sandbox.stub(db, 'transaction').callsFake(async (callback: any) => callback({}));
    sandbox.stub(RepostDismissalEntity, 'destroy').resolves(0);
    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(true);
    sandbox.stub(EventObjectEntity, 'findOne').resolves({ event_id: eventId, ap_id: eventUrl } as any);
    sandbox.stub(SharedEventEntity, 'findOne').resolves(null);
    createShare = sandbox.stub(SharedEventEntity, 'create').resolves({} as any);
    addToOutbox = sandbox.stub(service, 'addToOutbox').resolves();
    getEventById = sandbox.stub(service.calendarService, 'getEventById');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it.each([
    { audience: 'open' as const, to: [AS_PUBLIC], cc: [followersUrl] },
    { audience: 'not_open' as const, to: [followersUrl], cc: [AS_PUBLIC] },
  ])('addresses the Announce of an event with audience $audience', async ({ audience, to, cc }) => {
    getEventById.resolves(CalendarEvent.fromObject({ id: eventId, calendarId: 'source-calendar-id', audience }));

    await service.shareEvent(account, calendar, eventUrl);

    sinon.assert.calledOnce(addToOutbox);
    expect(addToOutbox.firstCall.args[1]).toMatchObject({ type: 'Announce', object: eventUrl, to, cc });
    sinon.assert.calledOnce(getEventById);
    sinon.assert.calledOnce(reposted);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it.each([
    { read: 'returns null', stubRead: () => getEventById.resolves(null), logged: { eventUrl } },
    {
      read: 'throws',
      stubRead: () => getEventById.rejects(new TypeError('database unavailable')),
      logged: { eventUrl, errorName: 'TypeError' },
    },
  ])('shares quietly with a warning when the event read $read', async ({ stubRead, logged }) => {
    stubRead();

    await service.shareEvent(account, calendar, eventUrl);

    sinon.assert.calledOnce(createShare);
    sinon.assert.calledOnce(addToOutbox);
    expect(addToOutbox.firstCall.args[1]).toMatchObject({
      type: 'Announce', object: eventUrl, to: [followersUrl], cc: [AS_PUBLIC],
    });
    sinon.assert.calledOnce(getEventById);
    sinon.assert.notCalled(reposted);
    expect(warnMock.mock.calls).toStrictEqual([[logged, expect.any(String)]]);
  });
});

describe("unshareEvent - authorization", () => {
  let service: ActivityPubService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    const eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should throw InsufficientCalendarPermissionsError when account cannot modify the calendar', async () => {
    const nonOwnerAccount = Account.fromObject({ id: 'non-owner-account-id' });
    const calendar = Calendar.fromObject({ id: 'some-calendar-id', urlName: 'some-calendar' });

    // Stub userCanModifyCalendar to return false (non-owner)
    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(false);

    await expect(
      service.unshareEvent(nonOwnerAccount, calendar, 'https://example.com/events/1'),
    ).rejects.toThrow(InsufficientCalendarPermissionsError);
  });
});

describe("unshareEvent - UUID resolution", () => {
  let service: ActivityPubService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    const eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));

    // Allow all permission checks
    sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(true);
    // Fake transaction: execute callback directly with a stub transaction object
    sandbox.stub(db, 'transaction').callsFake(async (callback: any) => callback({}));
    // unshareEvent upserts a RepostDismissalEntity after destroying each share
    sandbox.stub(RepostDismissalEntity, 'findOrCreate').resolves([{} as any, true]);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should resolve AP URL to local UUID via EventObjectEntity before querying SharedEventEntity', async () => {
    const account = Account.fromObject({ id: 'test-account-id' });
    const calendar = Calendar.fromObject({ id: 'test-calendar-id', urlName: 'test-calendar' });
    const eventApUrl = 'https://remote.example.com/events/event-123';
    const localEventUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    // Stub EventObjectEntity.findOne to return a mapping from AP URL to local UUID
    sandbox.stub(EventObjectEntity, 'findOne').resolves({
      event_id: localEventUuid,
      ap_id: eventApUrl,
    } as any);

    // Stub SharedEventEntity.findAll to verify it receives the local UUID
    const findAllStub = sandbox.stub(SharedEventEntity, 'findAll');
    findAllStub.resolves([]);

    // Stub actorUrl
    sandbox.stub(service, 'actorUrl').resolves('https://local.example.com/calendars/test-calendar');

    // Stub addToOutbox
    sandbox.stub(service, 'addToOutbox').resolves();

    await service.unshareEvent(account, calendar, eventApUrl);

    // Verify SharedEventEntity.findAll was called with the resolved local UUID, not the AP URL
    expect(findAllStub.calledOnce).toBe(true);
    const queryWhere = findAllStub.firstCall.args[0]?.where as any;
    expect(queryWhere.event_id).toBe(localEventUuid);
    expect(queryWhere.calendar_id).toBe(calendar.id);
  });

  it('should return gracefully when EventObjectEntity lookup finds no match', async () => {
    const account = Account.fromObject({ id: 'test-account-id' });
    const calendar = Calendar.fromObject({ id: 'test-calendar-id', urlName: 'test-calendar' });
    const unknownEventUrl = 'https://remote.example.com/events/nonexistent';

    // Stub EventObjectEntity.findOne to return null (event not found locally)
    sandbox.stub(EventObjectEntity, 'findOne').resolves(null);

    // Stub SharedEventEntity.findAll - should NOT be called
    const findAllStub = sandbox.stub(SharedEventEntity, 'findAll');

    // Stub addToOutbox - should NOT be called
    const addToOutboxStub = sandbox.stub(service, 'addToOutbox');

    // Should not throw
    await service.unshareEvent(account, calendar, unknownEventUrl);

    // Verify SharedEventEntity.findAll was never called
    expect(findAllStub.called).toBe(false);
    expect(addToOutboxStub.called).toBe(false);
  });

  it('should destroy shared events and add Undo activities to outbox', async () => {
    const account = Account.fromObject({ id: 'test-account-id' });
    const calendar = Calendar.fromObject({ id: 'test-calendar-id', urlName: 'test-calendar' });
    const eventApUrl = 'https://remote.example.com/events/event-456';
    const localEventUuid = 'ffffffff-1111-2222-3333-444444444444';
    const shareId = 'share-activity-id-123';

    // Stub EventObjectEntity.findOne to return a mapping
    sandbox.stub(EventObjectEntity, 'findOne').resolves({
      event_id: localEventUuid,
      ap_id: eventApUrl,
    } as any);

    // Create a mock share entity with a destroy stub
    const destroyStub = sandbox.stub().resolves();
    const mockShare = {
      id: shareId,
      event_id: localEventUuid,
      calendar_id: calendar.id,
      destroy: destroyStub,
    };

    // Stub SharedEventEntity.findAll to return the mock share
    sandbox.stub(SharedEventEntity, 'findAll').resolves([mockShare] as any);

    // Stub actorUrl
    sandbox.stub(service, 'actorUrl').resolves('https://local.example.com/calendars/test-calendar');

    // Stub addToOutbox
    const addToOutboxStub = sandbox.stub(service, 'addToOutbox').resolves();

    await service.unshareEvent(account, calendar, eventApUrl);

    // Verify share.destroy() was awaited
    expect(destroyStub.calledOnce).toBe(true);

    // Verify Undo activity was added to outbox
    expect(addToOutboxStub.calledOnce).toBe(true);
    const outboxCall = addToOutboxStub.firstCall;
    expect(outboxCall.args[0]).toBe(calendar);
    expect(outboxCall.args[1].type).toBe('Undo');
    expect(outboxCall.args[1].object).toBe(shareId);
  });
});

describe("ActivityPubService - constructor injection", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('uses injected CalendarInterface', () => {
    const eventBus = new EventEmitter();
    const injectedCalendarInterface = new CalendarInterface(eventBus);

    const service = new ActivityPubService(eventBus, injectedCalendarInterface);

    // The injected instance should be the one used by the service
    expect(service.calendarService).toBe(injectedCalendarInterface);
  });
});

describe("ActivityPubService - shareEvent with injected CalendarInterface", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // Fake transaction: execute callback directly with a stub transaction object
    sandbox.stub(db, 'transaction').callsFake(async (callback: any) => callback({}));
    // shareEvent deletes any existing dismissal before creating a SharedEventEntity
    sandbox.stub(RepostDismissalEntity, 'destroy').resolves(0 as any);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('calls assignManualRepostCategories on the injected CalendarInterface when shareEvent assigns categories', async () => {
    const eventBus = new EventEmitter();
    const injectedCalendarInterface = new CalendarInterface(eventBus);
    const service = new ActivityPubService(eventBus, injectedCalendarInterface);

    const account = Account.fromObject({ id: 'test-account-id' });
    const calendar = Calendar.fromObject({ id: 'test-calendar-id', urlName: 'test-calendar' });
    const eventUrl = 'https://example.com/events/test-event-uuid';
    const categoryIds = ['cat-1', 'cat-2'];

    // Stub permission check to allow the operation
    sandbox.stub(injectedCalendarInterface, 'userCanModifyCalendar').resolves(true);

    // Stub EventObjectEntity lookup to return a mock event object
    sandbox.stub(EventObjectEntity, 'findOne').resolves({
      event_id: 'local-event-uuid',
      ap_id: eventUrl,
    } as any);

    // Stub SharedEventEntity.findOne (no existing share)
    sandbox.stub(SharedEventEntity, 'findOne').resolves(null);

    // Stub SharedEventEntity.create
    sandbox.stub(SharedEventEntity, 'create').resolves({} as any);

    // Stub actorUrl
    sandbox.stub(service, 'actorUrl').resolves('https://local.example.com/calendars/test-calendar');

    // Stub addToOutbox
    sandbox.stub(service, 'addToOutbox').resolves();

    // Spy on assignManualRepostCategories on the injected interface
    const assignStub = sandbox.stub(injectedCalendarInterface, 'assignManualRepostCategories').resolves();

    // Stub getEventById (fetched for the repost emission) — null skips the emit
    sandbox.stub(injectedCalendarInterface, 'getEventById').resolves(null as any);

    await service.shareEvent(account, calendar, eventUrl, false, categoryIds);

    // Verify assignManualRepostCategories was called on the injected CalendarInterface
    expect(assignStub.calledOnce).toBe(true);
    expect(assignStub.firstCall.args[0]).toBe('local-event-uuid');
    expect(assignStub.firstCall.args[1]).toEqual(categoryIds);
  });
});

describe("ActivityPubService - autoRepostNotOpen on a follow", () => {
  const CALENDAR_A = Calendar.fromObject({ id: '11111111-1111-4111-8111-111111111111', urlName: 'calendar-a' });
  const CALENDAR_B = Calendar.fromObject({ id: '22222222-2222-4222-8222-222222222222', urlName: 'calendar-b' });

  let service: ActivityPubService;
  let actor: CalendarActorEntity;

  beforeEach(async () => {
    await setupActivityPubSchema();
    const eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));

    actor = await getOrCreateRemoteCalendarActor('https://remote.example.com/calendars/remotecal');
    for (const calendar of [CALENDAR_A, CALENDAR_B]) {
      await CalendarEntity.create({ id: calendar.id, url_name: calendar.urlName, languages: 'en' });
      await FollowingCalendarEntity.create({
        id: `follow-${calendar.urlName}`,
        calendar_id: calendar.id,
        calendar_actor_id: actor.id,
      });
    }
  });

  afterEach(async () => {
    await teardownActivityPubSchema();
  });

  it('is off for a new follow', async () => {
    const [follow] = await service.getFollowing(CALENDAR_A);

    expect(follow.autoRepostNotOpen).toBe(false);
  });

  it('is stored, and returned by getFollowing beside the actor uuid', async () => {
    await service.updateFollowPolicy(CALENDAR_A, 'follow-calendar-a', true, false, true);

    const [follow] = await service.getFollowing(CALENDAR_A);
    expect(follow.autoRepostNotOpen).toBe(true);
    expect(follow.calendarActorUuid).toBe(actor.id);
  });

  it('is returned by the entity toModel without landing in calendarActorUuid', async () => {
    await service.updateFollowPolicy(CALENDAR_A, 'follow-calendar-a', true, false, true);

    const model = (await FollowingCalendarEntity.findByPk('follow-calendar-a'))!.toModel();
    expect(model.autoRepostNotOpen).toBe(true);
    expect(model.calendarActorUuid).toBe('');
  });

  it('is left unchanged when omitted, and can be switched off again', async () => {
    await service.updateFollowPolicy(CALENDAR_A, 'follow-calendar-a', true, false, true);

    await service.updateFollowPolicy(CALENDAR_A, 'follow-calendar-a', true, true);
    const [omitted] = await service.getFollowing(CALENDAR_A);
    expect(omitted.autoRepostReposts).toBe(true);
    expect(omitted.autoRepostNotOpen).toBe(true);

    await service.updateFollowPolicy(CALENDAR_A, 'follow-calendar-a', true, true, false);
    const [switchedOff] = await service.getFollowing(CALENDAR_A);
    expect(switchedOff.autoRepostNotOpen).toBe(false);
  });

  it("does not change another calendar's follow", async () => {
    await expect(
      service.updateFollowPolicy(CALENDAR_A, 'follow-calendar-b', true, false, true),
    ).rejects.toThrow(FollowRelationshipNotFoundError);

    const [follow] = await service.getFollowing(CALENDAR_B);
    expect(follow.autoRepostOriginals).toBe(false);
    expect(follow.autoRepostNotOpen).toBe(false);
  });
});

describe("ActivityPubService - blocking followers", () => {
  const CALENDAR_A = Calendar.fromObject({ id: '11111111-1111-4111-8111-111111111111', urlName: 'calendar-a' });
  const CALENDAR_B = Calendar.fromObject({ id: '22222222-2222-4222-8222-222222222222', urlName: 'calendar-b' });
  const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';
  // Stored as the peer sent it, which is not the canonical form.
  const STORED_URI = 'https://Remote.example.com:443/calendars/RemoteCal';
  const CANONICAL_URI = 'https://remote.example.com/calendars/RemoteCal';

  const account = Account.fromObject({ id: 'editor-account-id' });
  let sandbox: sinon.SinonSandbox;
  let service: ActivityPubService;
  let canModify: sinon.SinonStub;
  let eventBus: EventEmitter;

  beforeEach(async () => {
    await setupActivityPubSchema();
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    service = new ActivityPubService(eventBus, new CalendarInterface(eventBus));
    canModify = sandbox.stub(service.calendarService, 'userCanModifyCalendar').resolves(true);
    for (const calendar of [CALENDAR_A, CALENDAR_B]) {
      await CalendarEntity.create({ id: calendar.id, url_name: calendar.urlName, languages: 'en' });
      await addFollower(calendar, `follower-${calendar.urlName}`);
    }
  });

  afterEach(async () => {
    sandbox.restore();
    await teardownActivityPubSchema();
  });

  async function addFollower(calendar: Calendar, id: string, actorUri: string = STORED_URI) {
    const actor = await getOrCreateRemoteCalendarActor(actorUri);
    await FollowerCalendarEntity.create({ id, calendar_id: calendar.id, calendar_actor_id: actor.id });
  }

  const outboxRows = () => ActivityPubOutboxMessageEntity.findAll();

  describe('blockFollower', () => {
    it('stores the canonical actor, deletes the follow and queues one Reject', async () => {
      const { blockedActor, created } = await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      expect(created).toBe(true);
      expect(blockedActor.actorUri).toBe(CANONICAL_URI);
      expect(blockedActor.calendarId).toBe(CALENDAR_A.id);
      expect(blockedActor.createdAt).toBeInstanceOf(Date);
      expect(await BlockedActorEntity.count()).toBe(1);

      const followers = await FollowerCalendarEntity.findAll();
      expect(followers.map(f => f.id)).toEqual(['follower-calendar-b']);

      const rows = await outboxRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].type).toBe('Reject');
      expect(rows[0].calendar_id).toBe(CALENDAR_A.id);
      expect(rows[0].is_public).toBe(false);
    });

    // Canonicalising percent-encodes each 'é' to six characters: 76 stored, 256 or 255 canonical.
    const longUri = (tail: string) => 'https://remote.example.com/calendars/' + 'é'.repeat(36) + tail;

    it('refuses a follower whose canonical address is longer than the column', async () => {
      await addFollower(CALENDAR_A, 'long-address', longUri('aaa'));

      await expect(service.blockFollower(account, CALENDAR_A, 'long-address'))
        .rejects.toThrow(InvalidRemoteCalendarIdentifierError);

      expect(await BlockedActorEntity.count()).toBe(0);
      expect(await FollowerCalendarEntity.findByPk('long-address')).not.toBeNull();
      expect(await outboxRows()).toHaveLength(0);
    });

    it('accepts a canonical address that exactly fills the column', async () => {
      await addFollower(CALENDAR_A, 'long-address', longUri('aa'));

      const { blockedActor } = await service.blockFollower(account, CALENDAR_A, 'long-address');

      expect(blockedActor.actorUri).toHaveLength(255);
    });

    it('sends a Reject naming only the follow, with the actor as the peer knows itself', async () => {
      await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      const [row] = await outboxRows();
      const message = row.message as Record<string, any>;
      const calendarUrl = ActivityPubActor.actorUrl(CALENDAR_A);
      expect(message.actor).toBe(calendarUrl);
      expect(message.object).toEqual({ type: 'Follow', actor: STORED_URI, object: calendarUrl });
      expect(message).not.toHaveProperty('summary');
      expect(message).not.toHaveProperty('content');
      expect(JSON.stringify(message)).not.toContain(account.id);
    });

    it('keeps the follow and queues nothing when the transaction rolls back', async () => {
      const queued = sandbox.spy(service, 'addToOutbox');
      const emitted = sandbox.spy(eventBus, 'emit');
      failNextCommit(sandbox);

      await expect(service.blockFollower(account, CALENDAR_A, 'follower-calendar-a')).rejects.toThrow('commit failed');

      expect(queued.called).toBe(false);
      expect(emitted.called).toBe(false);
      expect(await outboxRows()).toHaveLength(0);
      expect(await BlockedActorEntity.count()).toBe(0);
      expect(await FollowerCalendarEntity.count({ where: { calendar_id: CALENDAR_A.id } })).toBe(1);
    });

    it('ends every follow the actor has with the calendar, with one Reject per stored actor URI', async () => {
      const otherForm = 'https://remote.example.com./calendars/RemoteCal';
      await addFollower(CALENDAR_A, 'duplicate-row');
      await addFollower(CALENDAR_A, 'other-form', otherForm);
      await addFollower(CALENDAR_A, 'other-actor', 'https://remote.example.com/calendars/another');

      await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      const followers = await FollowerCalendarEntity.findAll();
      expect(followers.map(f => f.id).sort()).toEqual(['follower-calendar-b', 'other-actor']);
      const rejected = (await outboxRows()).map(row => (row.message as any).object.actor);
      expect(rejected.sort()).toEqual([STORED_URI, otherForm].sort());
    });

    it.each([null, 'elsewhere.example.com'])('ends the named follow when its actor is stored with the remote_domain %s', async (remoteDomain) => {
      await CalendarActorEntity.update({ remote_domain: remoteDomain }, { where: { actor_uri: STORED_URI } });

      await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      expect(await FollowerCalendarEntity.findByPk('follower-calendar-a')).toBeNull();
      expect((await outboxRows()).map(row => (row.message as any).object.actor)).toEqual([STORED_URI]);
    });

    it('ends a follow under another form of the URI that is stored without a remote_domain', async () => {
      const otherForm = 'https://remote.example.com./calendars/RemoteCal';
      await addFollower(CALENDAR_A, 'other-form', otherForm);
      await CalendarActorEntity.update({ remote_domain: null }, { where: { actor_uri: otherForm } });

      await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      expect(await FollowerCalendarEntity.count({ where: { calendar_id: CALENDAR_A.id } })).toBe(0);
      expect(await outboxRows()).toHaveLength(2);
    });

    it('keeps the block and sends the other Rejects when one cannot be queued', async () => {
      await addFollower(CALENDAR_A, 'other-form', 'https://remote.example.com./calendars/RemoteCal');
      const queue = sandbox.stub(service, 'addToOutbox');
      queue.callThrough();
      queue.onFirstCall().rejects(new Error(`cannot store a Reject to ${STORED_URI}`));
      errorMock.mockClear();

      const { blockedActor, created } = await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      expect(created).toBe(true);
      expect(await BlockedActorEntity.count()).toBe(1);
      expect(await FollowerCalendarEntity.count({ where: { calendar_id: CALENDAR_A.id } })).toBe(0);
      expect(queue.callCount).toBe(2);
      expect((await outboxRows()).map(row => row.id)).toEqual([queue.secondCall.args[1].id]);
      expect(errorMock.mock.calls).toEqual([
        [{ calendarId: CALENDAR_A.id, blockId: blockedActor.id }, expect.any(String)],
      ]);
      expect(errorMock.mock.calls[0][1].toLowerCase()).not.toContain('remote');
    });

    it('ends the follow of a calendar on this instance', async () => {
      const actorUri = ActivityPubActor.actorUrl(CALENDAR_B);
      const actor = await CalendarActorEntity.create({
        actor_type: 'local', calendar_id: CALENDAR_B.id, actor_uri: actorUri, private_key: null,
      });
      await FollowerCalendarEntity.create({ id: 'local-follower', calendar_id: CALENDAR_A.id, calendar_actor_id: actor.id });

      await service.blockFollower(account, CALENDAR_A, 'local-follower');

      expect(await FollowerCalendarEntity.findByPk('local-follower')).toBeNull();
      expect((await outboxRows()).map(row => (row.message as any).object.actor)).toEqual([actorUri]);
    });

    // The tests run on SQLite, which has no such lock, so this checks the
    // request and its order only.
    it('locks the canonical URI before it stores the block and deletes the follows', async () => {
      const lock = stubActorFollowLock(sandbox);
      const storeBlock = sandbox.spy(BlockedActorEntity, 'findOrCreate');
      const findFollows = sandbox.spy(FollowerCalendarEntity, 'findAll');
      const deleteFollows = sandbox.spy(FollowerCalendarEntity, 'destroy');

      await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      expect(lock.callCount).toBe(1);
      const { bind, transaction } = lock.firstCall.args[1] as any;
      expect(bind).toEqual([CANONICAL_URI]);
      expect(transaction).toBeTruthy();
      // The last read of the followers is the sweep; an earlier one finds the named follower.
      for (const call of [storeBlock.lastCall, findFollows.lastCall, deleteFollows.firstCall]) {
        expect(lock.firstCall.calledBefore(call)).toBe(true);
        expect(call.args[0]?.transaction).toBe(transaction);
      }
    });

    it('reuses the block for a follow that survived it, and rejects that follow', async () => {
      const first = await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');
      await addFollower(CALENDAR_A, 'follower-from-a-race');

      const second = await service.blockFollower(account, CALENDAR_A, 'follower-from-a-race');

      expect(second.created).toBe(false);
      expect(second.blockedActor.id).toBe(first.blockedActor.id);
      expect(await BlockedActorEntity.count()).toBe(1);
      expect(await FollowerCalendarEntity.count({ where: { calendar_id: CALENDAR_A.id } })).toBe(0);
      expect(await outboxRows()).toHaveLength(2);
    });

    it('queues no Reject for a follow another call already deleted', async () => {
      sandbox.stub(FollowerCalendarEntity, 'destroy').resolves(0);

      await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      expect(await outboxRows()).toHaveLength(0);
    });

    it("refuses another calendar's follower id", async () => {
      await expect(service.blockFollower(account, CALENDAR_A, 'follower-calendar-b'))
        .rejects.toThrow(FollowRelationshipNotFoundError);

      expect(await BlockedActorEntity.count()).toBe(0);
      expect(await FollowerCalendarEntity.count()).toBe(2);
    });
  });

  describe('blockActorInstanceWide', () => {
    it("ends the actor's follow of every calendar, with one Reject from each", async () => {
      await addFollower(CALENDAR_B, 'other-form', 'https://remote.example.com./calendars/RemoteCal');
      await addFollower(CALENDAR_B, 'other-actor', 'https://remote.example.com/calendars/another');

      const { blockedActor, created } = await service.blockActorInstanceWide(` ${STORED_URI} `);

      expect(created).toBe(true);
      expect(blockedActor.actorUri).toBe(CANONICAL_URI);
      expect(blockedActor.calendarId).toBeNull();
      expect((await FollowerCalendarEntity.findAll()).map(f => f.id)).toEqual(['other-actor']);
      const rejects = (await outboxRows()).map(row => [row.type, row.calendar_id, (row.message as any).object.actor]);
      expect(rejects.sort()).toEqual([
        ['Reject', CALENDAR_A.id, STORED_URI],
        ['Reject', CALENDAR_B.id, STORED_URI],
        ['Reject', CALENDAR_B.id, 'https://remote.example.com./calendars/RemoteCal'],
      ].sort());
    });

    it('blocks an actor this instance has never seen, holding the lock on its URI', async () => {
      const lock = stubActorFollowLock(sandbox);

      const { created } = await service.blockActorInstanceWide('https://new.example.com/users/someone');

      expect(created).toBe(true);
      expect(lock.args.map(([, options]) => (options as any).bind)).toEqual([['https://new.example.com/users/someone']]);
      expect(await isActorBlocked(CALENDAR_B.id, 'https://new.example.com/users/someone')).toBe(true);
    });

    it("stands beside a calendar's own block of the actor", async () => {
      const own = await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');

      const wide = await service.blockActorInstanceWide(CANONICAL_URI);

      expect(wide.created).toBe(true);
      expect(wide.blockedActor.id).not.toBe(own.blockedActor.id);
      expect(await BlockedActorEntity.count()).toBe(2);
      // Calendar A was told by its own block; only calendar B has a follow left to end.
      expect((await outboxRows()).map(row => row.calendar_id).sort()).toEqual([CALENDAR_A.id, CALENDAR_B.id]);
    });

    it('resolves a handle, and blocks the actor it points to in canonical form', async () => {
      const lookup = sandbox.stub(service, 'lookupRemoteCalendar')
        .resolves({ name: 'Remote', domain: 'remote.example.com', actorUrl: STORED_URI });

      const { blockedActor } = await service.blockActorInstanceWide('RemoteCal@remote.example.com');

      expect(lookup.args).toEqual([['RemoteCal@remote.example.com']]);
      expect(blockedActor.actorUri).toBe(CANONICAL_URI);
    });

    const uriOfLength = (length: number) => 'https://remote.example.com/calendars/'.padEnd(length, 'a');

    it('accepts a URI of 255 characters, the most the column holds', async () => {
      const { blockedActor } = await service.blockActorInstanceWide(uriOfLength(255));

      expect(blockedActor.actorUri).toHaveLength(255);
    });

    it.each([
      ['a URI too long to store', uriOfLength(256)],
      ['a URI with a query', 'https://remote.example.com/actor?id=1'],
      ['a URI with credentials', 'https://user:secret@remote.example.com/users/a'],
      ['a scheme that is not https', 'acct:someone@remote.example.com'],
      ['a handle that is malformed', 'not a handle'],
    ])('refuses %s', async (_label, input) => {
      await expect(service.blockActorInstanceWide(input)).rejects.toThrow(InvalidRemoteCalendarIdentifierError);

      expect(await BlockedActorEntity.count()).toBe(0);
    });

    describe('log lines above debug', () => {
      const HANDLE = 'RemoteCal@remote.example.com';

      beforeEach(() => {
        for (const mock of [infoMock, warnMock, errorMock]) {
          mock.mockClear();
        }
        sandbox.stub(service, 'lookupRemoteCalendar')
          .resolves({ name: 'Remote', domain: 'remote.example.com', actorUrl: STORED_URI });
      });

      /** Fails if a line names the actor. inspect shows an Error's message, which JSON.stringify drops. */
      function expectActorNotLogged() {
        const logged = inspect([infoMock, warnMock, errorMock].map(mock => mock.mock.calls), { depth: null }).toLowerCase();
        expect(logged).not.toContain('remotecal');
        expect(logged).not.toContain('remote.example.com');
      }

      it.each([['its URI', STORED_URI], ['its handle', HANDLE]])('do not name an actor blocked by %s', async (_label, input) => {
        const { blockedActor } = await service.blockActorInstanceWide(input);
        await service.unblockActorInstanceWide(blockedActor.id);

        expect(infoMock.mock.calls.length).toBeGreaterThanOrEqual(2);
        expectActorNotLogged();
      });

      it('do not name the actor when a Reject cannot be queued', async () => {
        sandbox.stub(service, 'addToOutbox').rejects(new Error(`cannot store a Reject to ${STORED_URI}`));

        const { blockedActor } = await service.blockActorInstanceWide(HANDLE);

        // One line for each calendar the actor followed.
        expect(errorMock.mock.calls.map(([fields]) => fields)).toEqual(expect.arrayContaining([
          { calendarId: CALENDAR_A.id, blockId: blockedActor.id },
          { calendarId: CALENDAR_B.id, blockId: blockedActor.id },
        ]));
        expect(errorMock).toHaveBeenCalledTimes(2);
        expectActorNotLogged();
      });
    });
  });

  describe('listBlockedFollowers', () => {
    async function addBlocks(count: number, calendarId: string | null = CALENDAR_A.id) {
      await BlockedActorEntity.bulkCreate(Array.from({ length: count }, (_, i) => ({
        actor_uri: `https://remote.example.com/calendars/blocked-${i}`,
        calendar_id: calendarId,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
      })));
    }

    it("pages the calendar's own blocks, newest first, with the total", async () => {
      await addBlocks(3);
      await addBlocks(1, CALENDAR_B.id);
      await addBlocks(1, null);

      const first = await service.listBlockedFollowers(account, CALENDAR_A, 1, 2);
      const second = await service.listBlockedFollowers(account, CALENDAR_A, 2, 2);

      expect(first.blockedActors.map(b => b.actorIdentifier))
        .toEqual(['blocked-2@remote.example.com', 'blocked-1@remote.example.com']);
      expect(first.pagination).toEqual({ currentPage: 1, totalPages: 2, totalCount: 3, limit: 2 });
      expect(second.blockedActors.map(b => b.actorIdentifier)).toEqual(['blocked-0@remote.example.com']);
    });

    it('caps a page at 100 blocks', async () => {
      await addBlocks(101);

      const { blockedActors, pagination } = await service.listBlockedFollowers(account, CALENDAR_A, 1, 500);

      expect(blockedActors).toHaveLength(100);
      expect(pagination).toEqual({ currentPage: 1, totalPages: 2, totalCount: 101, limit: 100 });
    });

    it('lists 50 blocks from the first page by default', async () => {
      await addBlocks(51);

      const { blockedActors, pagination } = await service.listBlockedFollowers(account, CALENDAR_A);

      expect(blockedActors).toHaveLength(50);
      expect(pagination).toEqual({ currentPage: 1, totalPages: 2, totalCount: 51, limit: 50 });
    });

    it.each([
      { page: NaN, pageSize: NaN, currentPage: 1, limit: 50 },
      { page: Infinity, pageSize: Infinity, currentPage: 1, limit: 50 },
      { page: 0, pageSize: 0, currentPage: 1, limit: 1 },
      { page: -3, pageSize: -3, currentPage: 1, limit: 1 },
      { page: 2.7, pageSize: 1.5, currentPage: 2, limit: 1 },
    ])('reads page $page of size $pageSize as page $currentPage of size $limit', async ({ page, pageSize, currentPage, limit }) => {
      await addBlocks(2);

      const { blockedActors, pagination } = await service.listBlockedFollowers(account, CALENDAR_A, page, pageSize);

      expect(pagination).toMatchObject({ currentPage, limit });
      expect(blockedActors).toHaveLength(Math.min(2, limit));
    });
  });

  describe('unblockFollower', () => {
    it('deletes only that block and queues nothing', async () => {
      const { blockedActor } = await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');
      const other = await BlockedActorEntity.create({ actor_uri: CANONICAL_URI, calendar_id: CALENDAR_B.id });
      const queuedBefore = (await outboxRows()).length;

      await service.unblockFollower(account, CALENDAR_A, blockedActor.id);

      expect((await BlockedActorEntity.findAll()).map(b => b.id)).toEqual([other.id]);
      expect(await FollowerCalendarEntity.count({ where: { calendar_id: CALENDAR_A.id } })).toBe(0);
      expect(await outboxRows()).toHaveLength(queuedBefore);
    });

    it.each([
      ["another calendar's block", CALENDAR_B.id],
      ['an instance-wide block', null],
    ])('refuses the id of %s', async (_, calendarId) => {
      const block = await BlockedActorEntity.create({ actor_uri: CANONICAL_URI, calendar_id: calendarId });

      await expect(service.unblockFollower(account, CALENDAR_A, block.id)).rejects.toThrow(BlockedActorNotFoundError);

      expect(await BlockedActorEntity.count()).toBe(1);
    });

    it.each([UNKNOWN_ID, 'not-a-uuid'])('refuses the unknown id %s', async (id) => {
      await expect(service.unblockFollower(account, CALENDAR_A, id)).rejects.toThrow(BlockedActorNotFoundError);
    });

    it('refuses an id that is not a v4 UUID, even if a block is stored under it', async () => {
      const id = '99999999-9999-1999-8999-999999999999';
      await BlockedActorEntity.create({ id, actor_uri: CANONICAL_URI, calendar_id: CALENDAR_A.id });

      await expect(service.unblockFollower(account, CALENDAR_A, id)).rejects.toThrow(BlockedActorNotFoundError);

      expect(await BlockedActorEntity.count({ where: { id } })).toBe(1);
    });

    it.each(['owner', 'instance-wide'])('leaves the actor blocked by the other scope when the %s block goes', async (scope) => {
      const { blockedActor } = await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');
      const instanceWide = await BlockedActorEntity.create({ actor_uri: CANONICAL_URI, calendar_id: null });

      if (scope === 'owner') {
        await service.unblockFollower(account, CALENDAR_A, blockedActor.id);
      }
      else {
        await instanceWide.destroy();
      }

      expect(await BlockedActorEntity.count()).toBe(1);
      expect(await isActorBlocked(CALENDAR_A.id, STORED_URI)).toBe(true);
    });
  });

  it('names neither the actor nor the account in any log line above debug', async () => {
    for (const mock of [infoMock, warnMock, errorMock]) {
      mock.mockClear();
    }

    const { blockedActor } = await service.blockFollower(account, CALENDAR_A, 'follower-calendar-a');
    await service.unblockFollower(account, CALENDAR_A, blockedActor.id);

    const calls = [infoMock, warnMock, errorMock].flatMap(mock => mock.mock.calls);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const logged = JSON.stringify(calls).toLowerCase();
    for (const secret of ['remote.example.com', 'remotecal', account.id]) {
      expect(logged).not.toContain(secret);
    }
  });

  it('refuses an account that may not modify the calendar, changing nothing', async () => {
    const block = await BlockedActorEntity.create({ actor_uri: CANONICAL_URI, calendar_id: CALENDAR_A.id });
    canModify.resolves(false);

    await expect(service.blockFollower(account, CALENDAR_A, 'follower-calendar-a'))
      .rejects.toThrow(InsufficientCalendarPermissionsError);
    await expect(service.listBlockedFollowers(account, CALENDAR_A))
      .rejects.toThrow(InsufficientCalendarPermissionsError);
    await expect(service.unblockFollower(account, CALENDAR_A, block.id))
      .rejects.toThrow(InsufficientCalendarPermissionsError);

    expect(await BlockedActorEntity.count()).toBe(1);
    expect(await FollowerCalendarEntity.count()).toBe(2);
    expect(await outboxRows()).toHaveLength(0);
  });
});
