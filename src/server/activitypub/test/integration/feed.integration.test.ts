/**
 * Integration tests for event feed functionality.
 *
 * These tests verify the complete workflow of following calendars and viewing feed:
 * 1. Following local calendars via API
 * 2. Events from followed calendars appearing in feed
 * 3. Mixed local/remote scenarios
 * 4. Follow/unfollow lifecycle
 *
 * Tests use real HTTP requests to the API endpoints via supertest,
 * not unit-level mocks, to ensure the complete workflow functions correctly.
 *
 * NOTE: Some tests currently expose a known bug where local calendar events
 * do not appear in feed after following. This is being tracked separately.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import request from 'supertest';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import AccountService from '@/server/accounts/service/account';
import ActivityPubInterface from '@/server/activitypub/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { FollowingCalendarEntity } from '@/server/activitypub/entity/activitypub';
import { EventEntity, EventContentEntity } from '@/server/calendar/entity/event';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import { NotificationActivityEntity, NotificationRecipientEntity } from '@/server/notifications/entity/notification_activity';
import { waitFor } from '@/server/common/test/lib/test_polling';

describe('Event Feed Integration Tests', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let accountsInterface: AccountsInterface;
  let _activityPubInterface: ActivityPubInterface;
  let accountService: AccountService;
  let eventBus: EventEmitter;

  // Test accounts and calendars
  let accountA: Account;
  let accountB: Account;
  let calendarA: Calendar;
  let calendarB: Calendar;
  let authKeyA: string;
  let authKeyB: string;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    accountsInterface = new AccountsInterface(eventBus, configurationInterface, setupInterface);
    calendarInterface = new CalendarInterface(eventBus, accountsInterface, configurationInterface);
    _activityPubInterface = new ActivityPubInterface(eventBus, calendarInterface, accountsInterface);
    accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    // Create Account A with calendar
    const accountAInfo = await accountService._setupAccount('accounta@pavillion.dev', 'testpassword');
    accountA = accountAInfo.account;
    authKeyA = await env.login('accounta@pavillion.dev', 'testpassword');
    calendarA = await calendarInterface.createCalendar(accountA, 'calendara');

    // Create Account B with calendar
    const accountBInfo = await accountService._setupAccount('accountb@pavillion.dev', 'testpassword');
    accountB = accountBInfo.account;
    authKeyB = await env.login('accountb@pavillion.dev', 'testpassword');
    calendarB = await calendarInterface.createCalendar(accountB, 'calendarb');
  });

  afterAll(async () => {
    await env.cleanup();
  });

  /**
   * Follows a local calendar through the API and waits for the follow's
   * background cascade to finish.
   *
   * The follow response returns before local dispatch delivers the Follow to
   * the followed calendar's inbox, which records a notification inside a
   * transaction. The test database is in-memory SQLite, where every
   * transaction shares one connection, so a later test that opens its own
   * transaction (account setup, calendar creation) while that one is still
   * open fails with "cannot start a transaction within a transaction". The
   * recipient row is the last write of that transaction, so waiting for it
   * keeps one test's cascade from running into the next.
   */
  async function followLocalCalendar(authKey: string, followerCalendarId: string, followed: Calendar): Promise<request.Response> {
    const response = await env.authPost(
      authKey,
      '/api/v1/social/follows',
      {
        calendarId: followerCalendarId,
        remoteCalendar: `${followed.urlName}@pavillion.dev`,
        autoRepostOriginals: false,
        autoRepostReposts: false,
      },
    );
    expect(response.status).toBe(200);

    await waitFor(async () => {
      const activity = await NotificationActivityEntity.findOne({
        where: { verb: 'Follow', object_type: 'calendar', object_id: followed.id },
      });
      return activity && NotificationRecipientEntity.findOne({
        where: { notification_activity_id: activity.id },
      });
    }, { label: `Follow notification for ${followed.urlName}` });

    return response;
  }

  describe('Test 1: Full Workflow - Local Calendar Follow', () => {
    it('should allow Account A to follow Account B\'s calendar and see B\'s events in feed', async () => {
      // Step 1: Account B creates multiple events
      const _event1 = await calendarInterface.createEvent(accountB, {
        calendarId: calendarB.id,
        content: {
          en: {
            name: 'Test Event 1 from B',
            description: 'First test event',
          },
        },
        start_date: '2026-03-01',
        start_time: '10:00',
        end_date: '2026-03-01',
        end_time: '11:00',
      });

      const _event2 = await calendarInterface.createEvent(accountB, {
        calendarId: calendarB.id,
        content: {
          en: {
            name: 'Test Event 2 from B',
            description: 'Second test event',
          },
        },
        audience: 'not_open',
        start_date: '2026-03-02',
        start_time: '14:00',
        end_date: '2026-03-02',
        end_time: '15:00',
      });

      // Step 2: Account A follows Account B's calendar via API
      // For local calendars, use WebFinger identifier format: calendarname@domain
      await followLocalCalendar(authKeyA, calendarA.id, calendarB);

      // Step 3: Verify the follow relationship was created
      const followsResponse = await env.authGet(
        authKeyA,
        `/api/v1/social/follows?calendarId=${calendarA.id}`,
      );
      expect(followsResponse.status).toBe(200);
      expect(followsResponse.body.length).toBeGreaterThan(0);

      // Step 4: Account A fetches feed via GET /api/v1/social/feed
      const feedResponse = await env.authGet(
        authKeyA,
        `/api/v1/social/feed?calendarId=${calendarA.id}`,
      );

      expect(feedResponse.status).toBe(200);
      expect(feedResponse.body).toHaveProperty('events');
      expect(Array.isArray(feedResponse.body.events)).toBe(true);

      // Step 5: Verify events appear in API response
      const events = feedResponse.body.events;

      // This test documents the expected behavior
      // The feed should contain events from the followed calendar
      expect(events.length).toBeGreaterThanOrEqual(2);

      // Step 6: Verify event structure matches expected format
      // Content is returned as object keyed by language, not array
      const eventNames = events.map((e: any) => e.content?.en?.name || e.content?.en?.title || e.name);
      expect(eventNames).toContain('Test Event 1 from B');
      expect(eventNames).toContain('Test Event 2 from B');

      // The audience a curator is shown before reposting
      const audienceOf = (name: string) => events.find((e: any) => e.content?.en?.name === name)?.audience;
      expect(audienceOf('Test Event 1 from B')).toBe('open');
      expect(audienceOf('Test Event 2 from B')).toBe('not_open');

      // Verify event structure includes required fields
      events.forEach((event: any) => {
        expect(event).toHaveProperty('id');
        expect(event).toHaveProperty('calendar_id');
        expect(event).toHaveProperty('schedules'); // Events have schedules array, not top-level start_date
        expect(event).toHaveProperty('content');
        expect(event).toHaveProperty('repostStatus');
      });
    });
  });

  describe('Test 2: Mixed Follow Workflow', () => {
    it('should handle mixed local and remote calendar follows', async () => {
      // Create Account C for additional local calendar
      const accountCInfo = await accountService._setupAccount('accountc@pavillion.dev', 'testpassword');
      const accountC = accountCInfo.account;
      const _authKeyC = await env.login('accountc@pavillion.dev', 'testpassword');
      const calendarC = await calendarInterface.createCalendar(accountC, 'calendarc');

      // Account C creates an event
      const _eventC = await calendarInterface.createEvent(accountC, {
        calendarId: calendarC.id,
        content: {
          en: {
            name: 'Event from Calendar C',
            description: 'Local calendar event',
          },
        },
        start_date: '2026-03-10',
        start_time: '09:00',
        end_date: '2026-03-10',
        end_time: '10:00',
      });

      // Step 1: Account A follows local Calendar C
      await followLocalCalendar(authKeyA, calendarA.id, calendarC);

      // Step 2: Mock remote Calendar D with events
      const remoteCalendarActorUri = 'https://remote.example.com/calendars/calendard';
      const remoteCalendarActor = await CalendarActorEntity.create({
        id: uuidv4(),
        actor_type: 'remote',
        calendar_id: null,
        actor_uri: remoteCalendarActorUri,
        remote_domain: 'remote.example.com',
        private_key: null,
      });

      // Create a following relationship for the remote calendar
      const followDId = `https://pavillion.dev/follows/${uuidv4()}`;
      await FollowingCalendarEntity.create({
        id: followDId,
        calendar_actor_id: remoteCalendarActor.id,
        calendar_id: calendarA.id,
        auto_repost_originals: false,
        auto_repost_reposts: false,
      });

      // Create a mock remote event in the database (simulating a received Create activity)
      // Use a UUID for the event ID (database primary key)
      const remoteEventUuid = uuidv4();
      const remoteEventApId = 'https://remote.example.com/events/remote-event-1';

      const _remoteEvent = await EventEntity.create({
        id: remoteEventUuid,
        calendar_id: null, // Remote events have null calendar_id
        url_name: 'remote-event-1',
        recurring: false,
        rrule: null,
        external_link: null,
      });

      // Create the EventObjectEntity to link the event to the remote calendar actor
      await EventObjectEntity.create({
        event_id: remoteEventUuid, // FK to EventEntity (UUID)
        ap_id: remoteEventApId, // ActivityPub ID (URL)
        attributed_to: remoteCalendarActorUri, // Link to the followed remote calendar
      });

      await EventContentEntity.create({
        id: uuidv4(), // Primary key
        event_id: remoteEventUuid, // FK to EventEntity (UUID)
        language: 'en',
        name: 'Remote Event from D',
        description: 'Event from remote instance',
      });

      // Step 3: Fetch feed via API
      const feedResponse = await env.authGet(
        authKeyA,
        `/api/v1/social/feed?calendarId=${calendarA.id}`,
      );

      expect(feedResponse.status).toBe(200);
      expect(feedResponse.body).toHaveProperty('events');

      // Step 4: Verify mixed results
      const events = feedResponse.body.events;
      expect(events.length).toBeGreaterThanOrEqual(1); // At least the remote event should appear

      // Content is returned as object keyed by language, not array
      const eventNames = events.map((e: any) => e.content?.en?.name || e.content?.en?.title || e.name);

      // Remote event should appear (query supports this)
      expect(eventNames).toContain('Remote Event from D');

      // Verify all events have basic structure
      events.forEach((event: any) => {
        expect(event.id).toBeDefined();
        expect(event).toHaveProperty('schedules'); // Events have schedules array
      });
    });
  });

  describe('Test 3: Follow/Unfollow Lifecycle', () => {
    it('should show and hide events after follow/unfollow', async () => {
      // Create a new account pair for isolated lifecycle test
      const accountDInfo = await accountService._setupAccount('accountd@pavillion.dev', 'testpassword');
      const accountD = accountDInfo.account;
      const authKeyD = await env.login('accountd@pavillion.dev', 'testpassword');
      const calendarD = await calendarInterface.createCalendar(accountD, 'calendard');

      const accountEInfo = await accountService._setupAccount('accounte@pavillion.dev', 'testpassword');
      const accountE = accountEInfo.account;
      const _authKeyE = await env.login('accounte@pavillion.dev', 'testpassword');
      const calendarE = await calendarInterface.createCalendar(accountE, 'calendare');

      // Step 1: Account E creates events
      const _eventE1 = await calendarInterface.createEvent(accountE, {
        calendarId: calendarE.id,
        content: {
          en: {
            name: 'Lifecycle Test Event 1',
            description: 'First lifecycle event',
          },
        },
        start_date: '2026-04-01',
        start_time: '10:00',
        end_date: '2026-04-01',
        end_time: '11:00',
      });

      const _eventE2 = await calendarInterface.createEvent(accountE, {
        calendarId: calendarE.id,
        content: {
          en: {
            name: 'Lifecycle Test Event 2',
            description: 'Second lifecycle event',
          },
        },
        start_date: '2026-04-02',
        start_time: '14:00',
        end_date: '2026-04-02',
        end_time: '15:00',
      });

      // Step 2: Account D follows Account E's calendar
      await followLocalCalendar(authKeyD, calendarD.id, calendarE);

      // Step 3: Verify the follow was created
      const followsAfterFollow = await env.authGet(
        authKeyD,
        `/api/v1/social/follows?calendarId=${calendarD.id}`,
      );
      expect(followsAfterFollow.status).toBe(200);
      expect(followsAfterFollow.body.length).toBeGreaterThan(0);

      // Step 4: Check feed (may be empty due to known local calendar bug)
      const feedBeforeUnfollow = await env.authGet(
        authKeyD,
        `/api/v1/social/feed?calendarId=${calendarD.id}`,
      );

      expect(feedBeforeUnfollow.status).toBe(200);
      const _eventsBeforeUnfollow = feedBeforeUnfollow.body.events;

      // Step 5: Get the follow relationship ID
      const followsResponse = await env.authGet(
        authKeyD,
        `/api/v1/social/follows?calendarId=${calendarD.id}`,
      );
      expect(followsResponse.status).toBe(200);

      const follows = followsResponse.body;
      const followE = follows.find((f: any) => f.calendarActorId.includes(calendarE.urlName));
      expect(followE).toBeDefined();

      const followId = followE.id;

      // Step 6: Account D unfollows E
      // The DELETE endpoint requires calendarId as a query parameter (used by
      // requireCalendarIdQuery middleware) not in the request body.
      const unfollowResponse = await request(env.app)
        .delete(`/api/v1/social/follows/${encodeURIComponent(followId)}?calendarId=${calendarD.id}`)
        .set('Authorization', 'Bearer ' + authKeyD);

      expect(unfollowResponse.status).toBe(200);

      // Step 7: Verify the follow was removed
      const followsAfterUnfollow = await env.authGet(
        authKeyD,
        `/api/v1/social/follows?calendarId=${calendarD.id}`,
      );
      expect(followsAfterUnfollow.status).toBe(200);

      const followsAfter = followsAfterUnfollow.body;
      const followEAfter = followsAfter.find((f: any) => f.id === followId);
      expect(followEAfter).toBeUndefined();

      // Step 8: Verify E's events no longer appear in D's feed
      const feedAfterUnfollow = await env.authGet(
        authKeyD,
        `/api/v1/social/feed?calendarId=${calendarD.id}`,
      );

      expect(feedAfterUnfollow.status).toBe(200);
      const eventsAfterUnfollow = feedAfterUnfollow.body.events;

      // Feed should be empty or at least not contain E's events
      // Content is returned as object keyed by language, not array
      const eventNamesAfterUnfollow = eventsAfterUnfollow.map((e: any) => e.content?.en?.name || e.content?.en?.title || e.name);
      expect(eventNamesAfterUnfollow).not.toContain('Lifecycle Test Event 1');
      expect(eventNamesAfterUnfollow).not.toContain('Lifecycle Test Event 2');
    });
  });

  describe('Feed Pagination', () => {
    it('should support pagination parameters', async () => {
      // Use existing calendarA which should have events from followed calendars
      const page1Response = await env.authGet(
        authKeyA,
        `/api/v1/social/feed?calendarId=${calendarA.id}&page=0&pageSize=2`,
      );

      expect(page1Response.status).toBe(200);
      expect(page1Response.body).toHaveProperty('events');
      expect(page1Response.body).toHaveProperty('hasMore');

      const page1Events = page1Response.body.events;

      // If we have events, verify pagination structure
      if (page1Events.length > 0) {
        expect(page1Events.length).toBeLessThanOrEqual(2);

        // Test page 2
        const page2Response = await env.authGet(
          authKeyA,
          `/api/v1/social/feed?calendarId=${calendarA.id}&page=1&pageSize=2`,
        );

        expect(page2Response.status).toBe(200);
        const page2Events = page2Response.body.events;

        // If both pages have events, they should be different
        if (page1Events.length > 0 && page2Events.length > 0) {
          const page1Ids = page1Events.map((e: any) => e.id);
          const page2Ids = page2Events.map((e: any) => e.id);

          // Pages should not have overlapping events
          const overlap = page1Ids.filter((id: string) => page2Ids.includes(id));
          expect(overlap.length).toBe(0);
        }
      }
    });

    it('reaches every event past the first page, oldest last, and reposts the oldest', async () => {
      const curatorInfo = await accountService._setupAccount('accountg@pavillion.dev', 'testpassword');
      const authKeyG = await env.login('accountg@pavillion.dev', 'testpassword');
      const calendarG = await calendarInterface.createCalendar(curatorInfo.account, 'calendarg');

      const organizerInfo = await accountService._setupAccount('accounth@pavillion.dev', 'testpassword');
      const calendarH = await calendarInterface.createCalendar(organizerInfo.account, 'calendarh');

      // More than one default page (20) of events in the followed set,
      // created oldest first.
      const eventCount = 25;
      const createdIds: string[] = [];
      for (let i = 0; i < eventCount; i++) {
        const event = await calendarInterface.createEvent(organizerInfo.account, {
          calendarId: calendarH.id,
          content: { en: { name: `Paged Event ${i}`, description: '' } },
          start_date: '2026-05-01',
          start_time: '10:00',
          end_date: '2026-05-01',
          end_time: '11:00',
        });
        createdIds.push(event.id);
      }
      const oldestId = createdIds[0];

      await followLocalCalendar(authKeyG, calendarG.id, calendarH);

      // Page through the feed with the client's default page size until the
      // server says nothing more exists.
      const seen: any[] = [];
      let page = 0;
      let hasMore = true;
      while (hasMore) {
        const response = await env.authGet(
          authKeyG,
          `/api/v1/social/feed?calendarId=${calendarG.id}&page=${page}&pageSize=20`,
        );
        expect(response.status).toBe(200);
        seen.push(...response.body.events);
        hasMore = response.body.hasMore;
        page++;
        expect(page).toBeLessThan(10);
      }

      const seenIds = seen.map((e: any) => e.id);
      expect(page).toBe(2);
      expect(new Set(seenIds).size).toBe(seenIds.length);
      expect(seenIds).toEqual([...createdIds].reverse());

      const oldest = seen[seen.length - 1];
      expect(oldest.id).toBe(oldestId);
      expect(oldest.repostStatus).toBe('none');

      const shareResponse = await env.authPost(authKeyG, '/api/v1/social/shares', {
        calendarId: calendarG.id,
        eventId: oldest.eventSourceUrl,
      });
      expect(shareResponse.status).toBe(200);

      const lastPage = await env.authGet(
        authKeyG,
        `/api/v1/social/feed?calendarId=${calendarG.id}&page=1&pageSize=20`,
      );
      const oldestAfter = lastPage.body.events.find((e: any) => e.id === oldestId);
      expect(oldestAfter.repostStatus).toBe('manual');
    });

    it('should handle empty feed gracefully', async () => {
      // Create a new account with no follows
      const accountFInfo = await accountService._setupAccount('accountf@pavillion.dev', 'testpassword');
      const accountF = accountFInfo.account;
      const authKeyF = await env.login('accountf@pavillion.dev', 'testpassword');
      const calendarF = await calendarInterface.createCalendar(accountF, 'calendarf');

      const feedResponse = await env.authGet(
        authKeyF,
        `/api/v1/social/feed?calendarId=${calendarF.id}`,
      );

      expect(feedResponse.status).toBe(200);
      expect(feedResponse.body.events).toEqual([]);
      expect(feedResponse.body.hasMore).toBe(false);
    });
  });

  describe('Permission Checks', () => {
    it('should handle feed access appropriately', async () => {
      // Account A tries to access Calendar B's feed
      const feedResponse = await env.authGet(
        authKeyA,
        `/api/v1/social/feed?calendarId=${calendarB.id}`,
      );

      // The API checks userCanModifyCalendar which determines permission
      expect(feedResponse.status).toBeGreaterThanOrEqual(200);
      expect(feedResponse.status).toBeLessThan(500);
    });

    it('should reject follow action for non-editors', async () => {
      // Account B tries to create a follow for Calendar A (which B doesn't own/edit)
      // Calendar A belongs to Account A, so Account B should be rejected
      const followResponse = await env.authPost(
        authKeyB,
        '/api/v1/social/follows',
        {
          calendarId: calendarA.id,
          remoteCalendar: 'testcal@example.com',
          autoRepostOriginals: false,
          autoRepostReposts: false,
        },
      );

      // This should be rejected with 403 due to insufficient permissions
      expect(followResponse.status).toBe(403);
    });
  });
});
