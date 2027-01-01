import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { ValidationError } from '@/common/exceptions/base';
import CalendarInterface from '@/server/calendar/interface';
import EventService from '@/server/calendar/service/events';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { EventContentEntity, EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';

/**
 * EventService.updateEvent opens its own transaction when the caller passes
 * none, so an update through the API path is all-or-nothing: a failure or a
 * refused schedule payload leaves no partial content or schedule state, and
 * `eventUpdated` fires only after commit.
 */
describe('EventService.updateEvent — atomic without a caller transaction (integration)', () => {
  let env: TestEnvironment;
  let eventService: EventService;
  let testAccount: Account;
  let testCalendar: Calendar;
  let eventBus: EventEmitter;

  const start = DateTime.utc().plus({ days: 10 }).set({ hour: 14, minute: 0, second: 0, millisecond: 0 });
  const newStart = start.plus({ days: 5 });

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
    } as never);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const info = await accountService._setupAccount('atomicupdate@pavillion.dev', 'testpassword');
    testAccount = info.account;
    testCalendar = await calendarInterface.createCalendar(testAccount, 'atomicupdatecalendar');

    eventService = (calendarInterface as unknown as { eventService: EventService }).eventService;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    eventBus.removeAllListeners();
  });

  afterAll(async () => {
    await env.cleanup();
  });

  async function seed(name: string) {
    return eventService.createEvent(testAccount, {
      calendarId: testCalendar.id,
      content: { en: { name, description: 'original description' } },
      schedules: [{ start: start.toISO(), eventEndTime: start.plus({ hours: 1 }).toISO() }],
    });
  }

  async function readState(eventId: string) {
    const content = await EventContentEntity.findAll({ where: { event_id: eventId } });
    const schedules = await EventScheduleEntity.findAll({ where: { event_id: eventId } });
    return {
      names: content.map(c => c.name),
      starts: schedules.map(s => s.start_date?.toISOString() ?? null),
    };
  }

  async function expectNoEmit(observed: unknown[]) {
    // Bounded absence window: nothing arrives, so there is no signal to poll.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(observed).toHaveLength(0);
  }

  it('rolls back content and schedule edits and emits nothing when a write fails mid-update', async () => {
    const seeded = await seed('Atomic original');
    const before = await readState(seeded.id);
    expect(before.names).toEqual(['Atomic original']);

    const observed: unknown[] = [];
    eventBus.on('eventUpdated', (p: unknown) => observed.push(p));

    vi.spyOn(EventEntity.prototype, 'save').mockRejectedValue(new Error('simulated write failure'));

    await expect(
      eventService.updateEvent(testAccount, seeded.id, {
        content: { en: { name: 'Atomic edited', description: 'edited' } },
        schedules: [{ id: seeded.schedules[0].id, start: newStart.toISO() }],
      }),
    ).rejects.toThrow('simulated write failure');

    vi.restoreAllMocks();

    expect(await readState(seeded.id)).toEqual(before);
    await expectNoEmit(observed);
  });

  it('keeps content unchanged when the schedule payload is refused', async () => {
    const seeded = await seed('Refused original');
    const before = await readState(seeded.id);

    await expect(
      eventService.updateEvent(testAccount, seeded.id, {
        content: { en: { name: 'Refused edited', description: 'edited' } },
        schedules: [{ start: newStart.toISO(), isException: true }],
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    expect(await readState(seeded.id)).toEqual(before);
  });

  it('refuses a payload that lists the same stored schedule twice, and changes nothing', async () => {
    const seeded = await seed('Listed twice');
    const before = await readState(seeded.id);
    const id = seeded.schedules[0].id;

    const update = eventService.updateEvent(testAccount, seeded.id, {
      content: { en: { name: 'Listed twice, edited', description: 'edited' } },
      schedules: [{ id, start: newStart.toISO() }, { id, frequency: 'daily', interval: 1 }],
    });

    await expect(update).rejects.toBeInstanceOf(ValidationError);
    await expect(update).rejects.toThrow('schedules: a schedule can be listed only once');
    expect(await readState(seeded.id)).toEqual(before);
  });

  it('commits the update and emits eventUpdated after commit', async () => {
    const seeded = await seed('Success original');

    const visible: string[] = [];
    eventBus.on('eventUpdated', async (p: { event: { id: string } }) => {
      const rows = await EventContentEntity.findAll({ where: { event_id: p.event.id } });
      visible.push(...rows.map(r => r.name));
    });

    await eventService.updateEvent(testAccount, seeded.id, {
      content: { en: { name: 'Success edited', description: 'edited' } },
    });

    await waitFor(() => visible.length === 1);
    expect(visible).toEqual(['Success edited']);
  });

  describe('schedule limits', () => {
    /**
     * An event with `count` schedules, a day apart and past the generation
     * horizon: one-offs, but for the last when `last` says otherwise.
     */
    async function seedWithSchedules(name: string, count: number, last: Record<string, unknown> = {}) {
      const first = DateTime.fromISO('2040-03-05T10:00:00Z', { zone: 'utc' });
      const seeded = await eventService.createEvent(testAccount, {
        calendarId: testCalendar.id,
        content: { en: { name, description: 'original description' } },
        schedules: [{ start: first.toISO(), timezone: 'UTC', isException: false }],
      });
      // Written directly: rows over the limit can only predate it.
      await EventScheduleEntity.bulkCreate(Array.from({ length: count - 1 }, (_, i) => ({
        id: uuidv4(),
        event_id: seeded.id,
        timezone: 'UTC',
        start_date: first.plus({ days: i + 1 }).toJSDate(),
        interval: 0,
        count: 0,
        is_exclusion: false,
        ...(i === count - 2 ? last : {}),
      })));
      return seeded.id;
    }

    async function readSchedules(authKey: string, eventId: string) {
      const read = await env.authGet(authKey, `/api/v1/events/${eventId}`);
      expect(read.status).toBe(200);
      return read.body.schedules as Record<string, unknown>[];
    }

    it('PUT refuses the 101st schedule and stores nothing', async () => {
      const eventId = await seedWithSchedules('Hundred original', 100);
      const before = await readState(eventId);
      const authKey = await env.login('atomicupdate@pavillion.dev', 'testpassword');

      const response = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
        calendarId: testCalendar.id,
        content: { en: { name: 'Hundred edited', description: 'edited' } },
        schedules: [
          ...await readSchedules(authKey, eventId),
          { start: '2041-03-05T10:00:00Z', timezone: 'UTC' },
        ],
      });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      expect(response.body.error).toContain('at most 100 schedules');
      expect(await readState(eventId)).toEqual(before);
    });

    it('PUT saves a new title on an event stored with 150 schedules', async () => {
      const eventId = await seedWithSchedules('Many original', 150, {
        frequency: 'daily', interval: 5000, count: 20000,
      });
      const before = await readState(eventId);
      const authKey = await env.login('atomicupdate@pavillion.dev', 'testpassword');

      const response = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
        calendarId: testCalendar.id,
        content: { en: { name: 'Many edited', description: 'original description' } },
        schedules: await readSchedules(authKey, eventId),
      });

      expect(response.status).toBe(200);
      const after = await readState(eventId);
      expect(after.names).toEqual(['Many edited']);
      expect(after.starts).toHaveLength(150);
      expect(after.starts.sort()).toEqual(before.starts.sort());
      const recurring = await EventScheduleEntity.findAll({ where: { event_id: eventId, frequency: 'daily' } });
      expect(recurring.map(s => [s.interval, s.count])).toEqual([[5000, 20000]]);
    });

    it('POST refuses a repeating schedule with no start', async () => {
      const authKey = await env.login('atomicupdate@pavillion.dev', 'testpassword');

      const response = await env.authPost(authKey, '/api/v1/events', {
        calendarId: testCalendar.id,
        content: { en: { name: 'Startless', description: '' } },
        schedules: [{ timezone: 'UTC', frequency: 'weekly', interval: 1 }],
      });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      expect(response.body.error).toContain('schedules[0].start');
      expect(await EventContentEntity.count({ where: { name: 'Startless' } })).toBe(0);
    });

    it('PUT saves a new title on an event stored with a repeating schedule that has no start', async () => {
      const eventId = await seedWithSchedules('Startless original', 2, { frequency: 'weekly', interval: 1, start_date: null });
      const before = await readState(eventId);
      expect(before.starts).toContain(null);
      const authKey = await env.login('atomicupdate@pavillion.dev', 'testpassword');

      const response = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
        calendarId: testCalendar.id,
        content: { en: { name: 'Startless edited', description: 'original description' } },
        schedules: await readSchedules(authKey, eventId),
      });

      expect(response.status).toBe(200);
      const after = await readState(eventId);
      expect(after.names).toEqual(['Startless edited']);
      expect(after.starts.sort()).toEqual(before.starts.sort());
    });

    it.each([['left out', {}], ['not readable', { start: 'someday' }]])(
      'PUT makes a stored schedule repeat and keeps its start when the one sent is %s', async (_label, fields) => {
        const eventId = await seedWithSchedules('Kept start', 1);
        const before = await readState(eventId);
        const authKey = await env.login('atomicupdate@pavillion.dev', 'testpassword');
        const [{ id }] = await readSchedules(authKey, eventId);

        const response = await env.authPut(authKey, `/api/v1/events/${eventId}`, {
          calendarId: testCalendar.id,
          schedules: [{ id, frequency: 'weekly', interval: 1, ...fields }],
        });

        expect(response.status).toBe(200);
        expect((await readState(eventId)).starts).toEqual(before.starts);
        const [row] = await EventScheduleEntity.findAll({ where: { event_id: eventId } });
        expect([row.id, row.frequency]).toEqual([id, 'weekly']);
      });

    it('an import may store an interval over the limit on an existing event', async () => {
      const eventId = await seedWithSchedules('Imported', 1);

      await eventService.updateEvent(testAccount, eventId, {
        schedules: [{ start: '2040-03-05T10:00:00Z', timezone: 'UTC', frequency: 'daily', interval: 5000 }],
      }, { source: 'import' });

      const rows = await EventScheduleEntity.findAll({ where: { event_id: eventId } });
      expect(rows.map(r => r.interval)).toEqual([5000]);
    });
  });
});
