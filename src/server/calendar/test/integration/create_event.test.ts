import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import sinon from 'sinon';
import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from 'events';
import { DateTime, Settings } from 'luxon';
import { Op } from 'sequelize';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import AccountService from '@/server/accounts/service/account';
import CalendarInterface from '@/server/calendar/interface';
import { EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import FollowActivity from '@/server/activitypub/model/action/follow';
import CalendarActorService from '@/server/activitypub/service/calendar_actor';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import EventService from '@/server/calendar/service/events';
import { expandScheduleOccurrences } from '@/server/calendar/service/event_instance';

describe('Event API', () => {
  let account: Account;
  let calendar: Calendar;
  let env: TestEnvironment;
  let userEmail: string = 'testcalendar@pavillion.dev';
  let userPassword: string = 'testpassword';

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface);
    let accountInfo = await accountService._setupAccount(userEmail,userPassword);
    account = accountInfo.account;
    calendar = await calendarInterface.createCalendar(account,'testcalendar');

    // Create a proper FollowActivity object
    let inboxService = new ProcessInboxService(eventBus, calendarInterface);
    const followActivity = new FollowActivity('testcalendar@remotedomain', 'testcalendar@pavillion.dev');
    followActivity.id = `https://remotedomain/users/testcalendar/follows/${uuidv4()}`;
    await inboxService.processFollowAccount(calendar, followActivity);

  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  it('createEvent: should fail without user', async () => {
    const response = await request(env.app)
      .post('/api/v1/events')
      .send({
        content: {
          en: {
            name: 'Test Event',
            description: 'This is a test event',
          },
        },
      });

    expect(response.status,"api call failed").toBe(401);
  });


  it('createEvent: should succeed', async () => {
    let getStub = sinon.stub(axios, 'get');
    let postStub = sinon.stub(axios, 'post');
    sinon.stub(CalendarActorService.prototype, 'signActivity').resolves({
      keyId: 'https://local.test/calendars/testcalendar#main-key',
      signature: 'mock-signature-base64',
      algorithm: 'rsa-sha256',
      headers: '(request-target) host date digest',
      date: new Date().toUTCString(),
    });
    env.stubRemoteCalendar(getStub, 'remotedomain', 'testcalendar');

    let authKey = await env.login(userEmail,userPassword);
    const response = await env.authPost(authKey, '/api/v1/events', {
      calendarId: calendar.id,
      content: {
        en: {
          name: 'Test Event',
          description: 'This is a test event',
        },
      },
    });
    let entity = await EventEntity.findOne({ where: { id: response.body.id } });

    // Poll for the outbox message to be processed — deterministic condition
    // wait, not a fixed drain (contended CI runners overrun any fixed
    // budget). Locally-created originals now federate as paired
    // Create(Event) + Create(Note) (Announce is reserved for reposts), so we
    // filter for the Create wrapping the full embedded Event object.
    // Filtering by activity + wrapped-object type protects against future
    // activity additions and removes order-dependence.
    let message: ActivityPubOutboxMessageEntity | null = null;
    await waitFor(async () => {
      const messages = await ActivityPubOutboxMessageEntity.findAll({
        where: { calendar_id: calendar.id },
        order: [['message_time', 'ASC']],
      });
      message = messages.find(
        m => (m.message as any)?.type === 'Create' && (m.message as any)?.object?.type === 'Event',
      ) ?? null;
      return message?.processed_time != null;
    }, { timeoutMs: 5000 }).catch(() => {
      // Timed out: fall through so the labelled assertions below report
      // whether the Create row is missing entirely or merely unprocessed.
    });

    expect(response.status,"api call succeeded").toBe(201);
    expect(response.body.id,"got back an object with an id").toBeDefined();
    expect(response.body.error,"no error in the response").toBeUndefined();
    // Assert non-null directly (not toBeDefined, which passes on null): if the
    // Create(Event) emission regressed to Announce or broke entirely, the poll
    // above leaves `message` null, and this test MUST fail rather than skip the
    // real assertions. Same for `entity`. This is the integration guard for the
    // epic's core wire-format change, so the failure signal has to be real.
    expect(entity,"found the event in the database").not.toBeNull();
    expect(message,"Create(Event) activity message was sent to outbox").not.toBeNull();

    // Use type assertion to access properties. Asserted unconditionally (no
    // `if (message && entity)` guard) so a missing Create row fails the test.
    const messageObj = message!.message as any;
    // Originals propagate as Create(Event) with the full embedded Event
    // object, not Announce (Announce is repost-only).
    expect(messageObj.type,"proper message type created").toBe('Create');
    expect(messageObj.object?.type,"Create wraps an Event object").toBe('Event');
    // The embedded object's id is the event URL, which should contain the event ID
    expect(messageObj.object?.id, "has an appropriate event URL").toContain(entity!.id);
    expect(message!.processed_time,"message in the outbox was processed").not.toBe(null);
    // Paired emission: Create(Event) + Create(Note) both post to follower
    // inboxes. The remote-post contract under test is "the event reached
    // federation" — assert at least one post happened.
    expect(postStub.called,"post to remote inbox").toBe(true);
  });

  describe('whole-event status', () => {
    beforeEach(() => {
      const getStub = sinon.stub(axios, 'get');
      sinon.stub(axios, 'post');
      sinon.stub(CalendarActorService.prototype, 'signActivity').resolves({
        keyId: 'https://local.test/calendars/testcalendar#main-key',
        signature: 'mock-signature-base64',
        algorithm: 'rsa-sha256',
        headers: '(request-target) host date digest',
        date: new Date().toUTCString(),
      });
      env.stubRemoteCalendar(getStub, 'remotedomain', 'testcalendar');
    });

    const createWithStatus = async (authKey: string, status: string) => {
      const created = await env.authPost(authKey, '/api/v1/events', {
        calendarId: calendar.id,
        content: { en: { name: 'Status Event', description: 'One event' } },
        status,
      });
      expect(created.status, 'event created').toBe(201);
      // The ActivityPub listener writes after the request returns, on the one
      // connection in-memory SQLite has; wait for its row before writing again.
      await waitFor(async () => (await EventObjectEntity.count({ where: { event_id: created.body.id } })) > 0);
      return created.body;
    };

    it('createEvent: should create a scheduled event when the body says cancelled', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const created = await createWithStatus(authKey, 'cancelled');

      expect(created.status, 'status in the response').toBe('scheduled');
      const stored = await EventEntity.findByPk(created.id);
      expect(stored?.status, 'status stored').toBe('scheduled');
    });

    it.each([
      { storedStatus: 'scheduled', sentStatus: 'cancelled' },
      { storedStatus: 'cancelled', sentStatus: 'scheduled' },
    ])('updateEvent: should leave a $storedStatus event $storedStatus when the body says $sentStatus', async ({ storedStatus, sentStatus }) => {
      const authKey = await env.login(userEmail, userPassword);
      const { id } = await createWithStatus(authKey, 'scheduled');
      await EventEntity.update({ status: storedStatus }, { where: { id } });

      const updated = await env.authPut(authKey, `/api/v1/events/${id}`, {
        calendarId: calendar.id,
        content: { en: { name: 'Edited Event', description: 'One event' } },
        externalUrl: 'https://example.com/edited',
        urlPrompt: 'more_info',
        status: sentStatus,
      });
      expect(updated.status, 'event updated').toBe(200);

      const stored = await EventEntity.findByPk(id);
      expect(stored?.external_url, 'the edit was saved').toBe('https://example.com/edited');
      expect(stored?.status, 'status stored').toBe(storedStatus);
    });
  });

  describe('schedule zone', () => {
    let savedDefaultZone: typeof Settings.defaultZone;

    // Pin the server's process zone away from the schedule zone, so the zone
    // can only come back by being carried on the wire.
    beforeEach(() => {
      savedDefaultZone = Settings.defaultZone;
      Settings.defaultZone = 'America/New_York';

      const getStub = sinon.stub(axios, 'get');
      sinon.stub(axios, 'post');
      sinon.stub(CalendarActorService.prototype, 'signActivity').resolves({
        keyId: 'https://local.test/calendars/testcalendar#main-key',
        signature: 'mock-signature-base64',
        algorithm: 'rsa-sha256',
        headers: '(request-target) host date digest',
        date: new Date().toUTCString(),
      });
      env.stubRemoteCalendar(getStub, 'remotedomain', 'testcalendar');
    });

    afterEach(() => {
      Settings.defaultZone = savedDefaultZone;
    });

    // What the editor sends: toObject() of a weekly schedule built in `zone`.
    const zonedSchedule = (zone: string, id: string = ''): Record<string, any> => {
      const start = DateTime.fromISO('2026-10-27T10:15', { zone });
      const schedule = new CalendarEventSchedule(id, start);
      schedule.eventEndTime = start.plus({ hours: 1 });
      schedule.frequency = EventFrequency.WEEKLY;
      schedule.interval = 1;
      schedule.byDay = ['TU'];
      return schedule.toObject();
    };

    const createWithSchedules = async (authKey: string, schedules: Record<string, any>[]) => {
      const created = await env.authPost(authKey, '/api/v1/events', {
        calendarId: calendar.id,
        content: { en: { name: 'Zoned Event', description: 'Weekly event' } },
        schedules,
      });
      expect(created.status, 'event created').toBe(201);
      // The ActivityPub eventCreated listener writes in its own transaction
      // after this request returns. In-memory SQLite shares one connection, so
      // a later request's transaction would collide with it; wait for its row.
      await waitFor(async () => (await EventObjectEntity.count({ where: { event_id: created.body.id } })) > 0);
      return created.body.id as string;
    };

    const createWithSchedule = (authKey: string, schedule: Record<string, any>) =>
      createWithSchedules(authKey, [schedule]);

    it('createEvent: should keep the schedule zone the client sent', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const eventId = await createWithSchedule(authKey, zonedSchedule('America/Los_Angeles'));

      const stored = await EventScheduleEntity.findOne({ where: { event_id: eventId } });
      expect(stored?.timezone, 'zone stored on the schedule row').toBe('America/Los_Angeles');

      const read = await env.authGet(authKey, `/api/v1/events/${eventId}`);
      expect(read.status, 'event read back').toBe(200);
      const wire = read.body.schedules[0];
      expect(wire.timezone, 'zone on the wire').toBe('America/Los_Angeles');

      const readBack = CalendarEventSchedule.fromObject(wire);
      expect(readBack.startDate?.zoneName).toBe('America/Los_Angeles');
      expect(readBack.startDate?.toFormat('HH:mm'), '10:15 local').toBe('10:15');
      expect(readBack.startDate?.toUTC().toISO(), '17:15Z').toBe('2026-10-27T17:15:00.000Z');
    });

    it('createEvent: should store the fallback zone, not the raw value, for an invalid zone', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const schedule = { ...zonedSchedule('America/Los_Angeles'), timezone: 'Not/AZone' };
      const eventId = await createWithSchedule(authKey, schedule);

      const stored = await EventScheduleEntity.findOne({ where: { event_id: eventId } });
      expect(stored?.timezone, 'process zone stored as the fallback').toBe('America/New_York');
    });

    it('updateEvent: should store the schedule zone the client sent', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const eventId = await createWithSchedule(authKey, zonedSchedule('America/New_York'));
      const existing = await EventScheduleEntity.findOne({ where: { event_id: eventId } });
      expect(existing?.timezone, 'zone before the edit').toBe('America/New_York');

      const updated = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
        calendarId: calendar.id,
        content: { en: { name: 'Zoned Event', description: 'Weekly event' } },
        schedules: [zonedSchedule('America/Los_Angeles', existing!.id)],
      });
      expect(updated.status, 'event updated').toBe(200);

      const stored = await EventScheduleEntity.findOne({ where: { event_id: eventId } });
      expect(stored?.id, 'same schedule row').toBe(existing!.id);
      expect(stored?.timezone, 'zone stored on the schedule row').toBe('America/Los_Angeles');
      expect(stored?.toModel().startDate?.toUTC().toISO(), '17:15Z').toBe('2026-10-27T17:15:00.000Z');
    });

    // The same edit with the zone left off: a bare offset start, as a client or
    // peer that does not know the zone would send it.
    const offsetScheduleWithoutZone = (id: string): Record<string, any> => {
      const { timezone: _dropped, ...rest } = zonedSchedule('America/Los_Angeles', id);
      return { ...rest, start: '2026-10-27T17:15:00.000Z', eventEndTime: '2026-10-27T18:15:00.000Z' };
    };

    // Occurrences read back from the stored row, across the 2026-11-01 DST change.
    const storedOccurrences = async (eventId: string): Promise<string[]> => {
      const stored = await EventScheduleEntity.findOne({ where: { event_id: eventId } });
      expect(stored?.timezone, 'zone kept on the schedule row').toBe('America/Los_Angeles');
      const model = stored!.toModel();
      return expandScheduleOccurrences(model, model, null, 3).map(d => d.toISOString());
    };

    const KEPT_OCCURRENCES = [
      '2026-10-27T17:15:00.000Z',
      '2026-11-03T18:15:00.000Z',
      '2026-11-10T18:15:00.000Z',
    ];

    it('updateEvent: should keep the stored zone when the schedule carries none', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const eventId = await createWithSchedule(authKey, zonedSchedule('America/Los_Angeles'));
      const existing = await EventScheduleEntity.findOne({ where: { event_id: eventId } });

      const updated = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
        calendarId: calendar.id,
        content: { en: { name: 'Zoned Event', description: 'Weekly event' } },
        schedules: [offsetScheduleWithoutZone(existing!.id)],
      });
      expect(updated.status, 'event updated').toBe(200);

      expect(await storedOccurrences(eventId), 'local time held across the DST change').toEqual(KEPT_OCCURRENCES);
    });

    // A one-hour one-off at `localStart` in `zone`, as the editor sends it.
    const oneOffSchedule = (zone: string, localStart: string, id: string = ''): Record<string, any> => {
      const start = DateTime.fromISO(localStart, { zone });
      const schedule = new CalendarEventSchedule(id, start, start.plus({ hours: 1 }));
      schedule.eventEndTime = start.plus({ hours: 1 });
      return schedule.toObject();
    };

    // Each stored schedule row's zone and instants, keyed by frequency.
    const storedRows = async (eventId: string) => {
      const rows = await EventScheduleEntity.findAll({ where: { event_id: eventId } });
      return Object.fromEntries(rows.map((row) => {
        const model = row.toModel();
        return [row.frequency ?? 'once', {
          id: row.id,
          timezone: row.timezone,
          start: model.startDate?.toUTC().toISO(),
          end: model.endDate?.toUTC().toISO() ?? null,
          eventEndTime: model.eventEndTime?.toUTC().toISO() ?? null,
        }];
      }));
    };

    it('createEvent: should store schedules sent in two zones in the base schedule\'s zone, at the same instants', async () => {
      const authKey = await env.login(userEmail, userPassword);
      // The weekly LA schedule starts first (17:15Z), so LA is the base zone.
      const eventId = await createWithSchedules(authKey, [
        oneOffSchedule('America/New_York', '2026-10-29T12:00'),
        zonedSchedule('America/Los_Angeles'),
      ]);

      const rows = await storedRows(eventId);
      expect(rows.weekly).toMatchObject({
        timezone: 'America/Los_Angeles', start: '2026-10-27T17:15:00.000Z', eventEndTime: '2026-10-27T18:15:00.000Z',
      });
      expect(rows.once).toMatchObject({
        timezone: 'America/Los_Angeles',
        start: '2026-10-29T16:00:00.000Z',
        end: '2026-10-29T17:00:00.000Z',
        eventEndTime: '2026-10-29T17:00:00.000Z',
      });
    });

    it('updateEvent: should store schedules sent in two zones in the base schedule\'s zone, at the same instants', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const eventId = await createWithSchedule(authKey, zonedSchedule('America/Los_Angeles'));
      const existing = await EventScheduleEntity.findOne({ where: { event_id: eventId } });

      const updated = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
        calendarId: calendar.id,
        content: { en: { name: 'Zoned Event', description: 'Weekly event' } },
        schedules: [
          zonedSchedule('America/Los_Angeles', existing!.id),
          oneOffSchedule('America/New_York', '2026-10-29T12:00'),
        ],
      });
      expect(updated.status, 'event updated').toBe(200);

      const rows = await storedRows(eventId);
      expect(rows.weekly).toMatchObject({
        id: existing!.id, timezone: 'America/Los_Angeles', start: '2026-10-27T17:15:00.000Z',
      });
      expect(rows.once).toMatchObject({
        timezone: 'America/Los_Angeles',
        start: '2026-10-29T16:00:00.000Z',
        eventEndTime: '2026-10-29T17:00:00.000Z',
      });
    });

    it('updateEvent: should move a schedule the payload names by id alone into the new base zone, at the same instants', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const eventId = await createWithSchedules(authKey, [
        zonedSchedule('America/Los_Angeles'),
        oneOffSchedule('America/Los_Angeles', '2026-10-29T09:00'),
      ]);
      const before = await storedRows(eventId);

      // The weekly base moves to New York (10:15 EDT, still the earliest
      // start); the one-off is sent as its id only, so its start, zone and
      // end come from the stored row.
      const updated = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
        calendarId: calendar.id,
        content: { en: { name: 'Zoned Event', description: 'Weekly event' } },
        schedules: [
          zonedSchedule('America/New_York', before.weekly.id),
          { id: before.once.id },
        ],
      });
      expect(updated.status, 'event updated').toBe(200);

      const rows = await storedRows(eventId);
      expect(rows.weekly).toMatchObject({ timezone: 'America/New_York', start: '2026-10-27T14:15:00.000Z' });
      expect(rows.once).toEqual({
        id: before.once.id,
        timezone: 'America/New_York',
        start: '2026-10-29T16:00:00.000Z',
        end: '2026-10-29T17:00:00.000Z',
        eventEndTime: '2026-10-29T17:00:00.000Z',
      });
    });

    it('updateRemoteEvent: should keep the stored zone when the schedule carries none', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const eventId = await createWithSchedule(authKey, zonedSchedule('America/Los_Angeles'));
      const existing = await EventScheduleEntity.findOne({ where: { event_id: eventId } });

      await new EventService(new EventEmitter()).updateRemoteEvent(calendar, {
        id: eventId,
        schedules: [offsetScheduleWithoutZone(existing!.id)],
      });

      expect(await storedOccurrences(eventId), 'local time held across the DST change').toEqual(KEPT_OCCURRENCES);
    });
  });

  describe('schedule limits', () => {
    const oneOff = { start: '2040-03-05T10:00:00Z', timezone: 'UTC' };
    const daily = { ...oneOff, frequency: 'daily', interval: 1 };
    const skipped = { ...oneOff, isException: true };
    const copies = (n: number, schedule: Record<string, unknown>) => Array.from({ length: n }, () => schedule);

    it.each([
      ['entries that are not schedules', [1, 1], ['must be a list of schedules']],
      ['schedules that are not a list', 'daily', ['must be a list of schedules']],
      ['an exception flag of 0', [{ ...oneOff, isException: 0 }], ['schedules[0].isException']],
      ['an exception flag of "false"', [{ ...oneOff, isException: 'false' }], ['schedules[0].isException']],
      ['an empty exception flag', [{ ...oneOff, isException: '' }], ['schedules[0].isException']],
      ['more than 100 schedules', copies(101, oneOff), ['at most 100 schedules']],
      ['more than 1,000 skipped dates', [oneOff, ...copies(1001, skipped)], ['at most 1000 skipped dates']],
      ['a skipped date that repeats', [oneOff, { ...skipped, frequency: 'weekly' }], ['schedules[1].frequency']],
      ['an interval of 0', [{ ...daily, interval: 0 }], ['schedules[0].interval']],
      ['an interval over 1,000', [{ ...daily, interval: 1001 }], ['schedules[0].interval']],
      ['a negative count', [{ ...daily, count: -1 }], ['schedules[0].count']],
      ['a count over 10,000', [{ ...daily, count: 10001 }], ['schedules[0].count']],
      ['counts needing over 10,000 steps together', copies(2, { ...daily, count: 5001 }), ['at most 10000 occurrences']],
      [
        'several limits at once',
        [{ ...daily, interval: 1001 }, { ...daily, count: 10001 }, ...copies(99, oneOff)],
        ['at most 100 schedules', 'schedules[0].interval', 'schedules[1].count', 'at most 10000 occurrences'],
      ],
    ])('createEvent: should refuse %s, naming each limit broken', async (_name, schedules, named) => {
      const authKey = await env.login(userEmail, userPassword);
      const eventsBefore = await EventEntity.count();

      const response = await env.authPost(authKey, '/api/v1/events', {
        calendarId: calendar.id,
        content: { en: { name: 'Over a limit', description: 'Never stored' } },
        schedules,
      });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      for (const text of named) {
        expect(response.body.error).toContain(text);
      }
      expect(await EventEntity.count(), 'nothing stored').toBe(eventsBefore);
    });
  });

  describe('replacing a schedule', () => {
    const first = DateTime.utc().plus({ days: 30 }).set({ hour: 14, minute: 0, second: 0, millisecond: 0 });
    const replacement = first.plus({ days: 7 });

    /**
     * Waits for the listeners of a create or an update, which write after the
     * request returns on the one connection in-memory SQLite has: the event's
     * date is rebuilt, and every outbox row so far is delivered (two per write,
     * for the Event and its Note).
     */
    async function settle(eventId: string, start: DateTime, outboxRows: number) {
      await waitFor(() => EventInstanceEntity.findOne({
        where: { event_id: eventId, start_time: start.toJSDate() },
      }), { timeoutMs: 8000 });
      await waitFor(async () => await ActivityPubOutboxMessageEntity.count({
        where: { id: { [Op.like]: `%${eventId}%` }, processed_time: { [Op.ne]: null } },
      }) === outboxRows, { timeoutMs: 8000 });
    }

    /** Creates an event through the API, its schedule sent without isException. */
    async function createWithoutFlag(authKey: string): Promise<string> {
      const response = await env.authPost(authKey, '/api/v1/events', {
        calendarId: calendar.id,
        content: { en: { name: 'Moved event', description: 'Its date changes' } },
        schedules: [{ start: first.toISO(), timezone: 'UTC' }],
      });
      expect(response.status).toBe(201);
      await settle(response.body.id, first, 2);
      return response.body.id;
    }

    async function replaceSchedule(authKey: string, eventId: string) {
      const response = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
        calendarId: calendar.id,
        schedules: [{ start: replacement.toISO(), timezone: 'UTC' }],
      });
      expect(response.status).toBe(200);
      await settle(eventId, replacement, 4);
    }

    const rowsOf = (eventId: string) => EventScheduleEntity.findAll({ where: { event_id: eventId } });

    it('leaves one positive row after an update of an event created without isException', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const eventId = await createWithoutFlag(authKey);

      await replaceSchedule(authKey, eventId);

      const rows = await rowsOf(eventId);
      expect(rows.map(row => [row.start_date.toISOString(), !!row.is_exclusion]))
        .toEqual([[replacement.toJSDate().toISOString(), false]]);
    });

    it('removes a replaced row stored with no flag, by a destroy that spares exclusion rows', async () => {
      const authKey = await env.login(userEmail, userPassword);
      const eventId = await createWithoutFlag(authKey);
      await EventScheduleEntity.update({ is_exclusion: null as unknown as boolean }, { where: { event_id: eventId } });
      // On no occurrence of either schedule, so the cancellation remap leaves it alone.
      const exclusionId = uuidv4();
      await EventScheduleEntity.create({
        id: exclusionId, event_id: eventId, timezone: 'UTC', start_date: first.plus({ days: 1 }).toJSDate(), is_exclusion: true,
      });
      const destroy = sinon.spy(EventScheduleEntity, 'destroy');

      await replaceSchedule(authKey, eventId);

      const rows = await rowsOf(eventId);
      expect(rows.filter(row => !row.is_exclusion).map(row => row.start_date.toISOString()))
        .toEqual([replacement.toJSDate().toISOString()]);
      expect(rows.filter(row => row.is_exclusion).map(row => row.id)).toEqual([exclusionId]);

      // Its own clause, handed the exclusion row's id, still does not match it.
      const where = destroy.firstCall.args[0]!.where as Record<string, unknown>;
      destroy.restore();
      expect(await EventScheduleEntity.destroy({ where: { ...where, id: [exclusionId] } })).toBe(0);
    });
  });
});
