import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { Transaction } from 'sequelize';

import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import CalendarInterface from '@/server/calendar/interface';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { EventContentEntity, EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { EventObject } from '@/server/activitypub/model/object/event';
import db from '@/server/common/entity/db';
import { capInboundSchedules } from '@/server/calendar/service/schedule_limits';

// The real functions, recorded, so their order against the transaction can be checked.
vi.mock('@/server/calendar/service/schedule_limits', { spy: true });

/**
 * The logger is silent under test, so calls are recorded by domain: other
 * domains may log while the server runs, and only calendar's calls count here.
 */
const { logCalls } = vi.hoisted(() => ({
  logCalls: [] as Array<{ domain: string; level: string; args: unknown[] }>,
}));

vi.mock('@/server/common/helper/logger', () => {
  const loggerFor = (domain: string): Record<string, unknown> => {
    const record = (level: string) => (...args: unknown[]) => { logCalls.push({ domain, level, args }); };
    const stub: Record<string, unknown> = {
      trace: record('trace'),
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      fatal: record('fatal'),
      level: 'silent',
    };
    stub.child = () => stub;
    return stub;
  };
  return { createLogger: loggerFor, default: loggerFor('root') };
});

/**
 * Inbound ActivityPub events are stored without recurring exclusions, without
 * recurring schedules that start before 1900 and without recurring schedules
 * that have no start; everything else in the event is stored as sent.
 *
 * Path exercised, as the inbox drives a calendar-actor Create(Event) and
 * Update(Event):
 *
 *   AP Event payload
 *     -- EventObject.parseInboundEvent(apObject, { actorUri }) --> eventParams
 *     -- calendarInterface.addRemoteEvent / updateRemoteEvent --> stored rows
 *     -- getEventById --> CalendarEvent with schedules
 */
describe('Inbound schedules are filtered before they are stored (integration)', () => {
  const ORIGIN = 'https://origin.example';
  const ACTOR = `${ORIGIN}/calendars/owner`;

  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let receiverCalendar: Calendar;
  let eventBus: EventEmitter;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
    } as any);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const info = await accountService._setupAccount('ap-inboundfilter@pavillion.dev', 'testpassword');
    receiverCalendar = await calendarInterface.createCalendar(info.account, 'apinboundfilter');
  });

  beforeEach(() => {
    logCalls.length = 0;
  });

  afterAll(async () => {
    eventBus?.removeAllListeners();
    await env.cleanup();
  });

  function weekly(): Record<string, any> {
    return {
      start: '2030-04-01T09:00:00-04:00',
      eventEndTime: '2030-04-01T10:00:00-04:00',
      timezone: 'America/New_York',
      frequency: 'weekly',
      interval: 1,
      count: 4,
      isException: false,
    };
  }

  /** Cancels the 2030-04-08 occurrence of the weekly schedule. */
  function singleDateExclusion(): Record<string, any> {
    return { start: '2030-04-08T13:00:00Z', timezone: 'UTC', isException: true };
  }

  function recurringExclusion(): Record<string, any> {
    return { start: '2030-04-01T13:00:00Z', timezone: 'UTC', frequency: 'monthly', interval: 1, isException: true };
  }

  function ancientDaily(): Record<string, any> {
    return { start: '1000-01-01T00:00:00Z', timezone: 'Asia/Tokyo', frequency: 'daily', interval: 1, isException: false };
  }

  /** A repeating schedule with no start, and one whose start cannot be read. */
  function withoutStart(): Record<string, any>[] {
    return [
      { timezone: 'Asia/Tokyo', frequency: 'daily', interval: 1, isException: false },
      { start: 'someday', timezone: 'Asia/Tokyo', frequency: 'monthly', interval: 1, isException: false },
    ];
  }

  function parsePayload(slug: string, name: string, schedules: Record<string, any>[]): Record<string, any> {
    return EventObject.parseInboundEvent({
      type: 'Event',
      id: `${ACTOR}/events/${slug}`,
      attributedTo: ACTOR,
      name,
      location: { type: 'Place', name: 'Riverside Hall' },
      'pavillion:content': { en: { name, description: 'Bring a chair' } },
      'pavillion:schedules': schedules,
    }, { actorUri: ACTOR });
  }

  async function createRemote(slug: string, schedules: Record<string, any>[]): Promise<string> {
    const id = uuidv4();
    await calendarInterface.addRemoteEvent(receiverCalendar, {
      ...parsePayload(slug, 'Garden Party', schedules),
      id,
      calendarId: null,
    });
    return id;
  }

  async function updateRemote(id: string, slug: string, name: string, schedules: Record<string, any>[]): Promise<void> {
    await calendarInterface.updateRemoteEvent(receiverCalendar, { ...parsePayload(slug, name, schedules), id });
  }

  function calendarWarnings(): unknown[][] {
    return logCalls.filter(c => c.domain === 'calendar' && c.level === 'warn').map(c => c.args);
  }

  /** The weekly schedule, in its own zone, and the single-date exclusion; nothing else. */
  function expectOnlyWeeklyAndCancellation(event: CalendarEvent): void {
    expect(event.schedules).toHaveLength(2);

    const [schedule] = event.schedules.filter(s => !s.isExclusion);
    expect(schedule.frequency).toBe('weekly');
    expect(schedule.startDate!.zoneName).toBe('America/New_York');
    expect(schedule.startDate!.toUTC().toISO()).toBe('2030-04-01T13:00:00.000Z');

    const [exclusion] = event.schedules.filter(s => s.isExclusion);
    expect(exclusion.frequency).toBeNull();
    expect(exclusion.startDate!.toUTC().toISO()).toBe('2030-04-08T13:00:00.000Z');
  }

  function expectOneWarning(eventId: string, recurringExclusions: number, ancientStarts: number, missingStarts = 0): void {
    const warnings = calendarWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toEqual({ eventId, recurringExclusions, ancientStarts, missingStarts });

    const serialized = JSON.stringify(warnings);
    for (const text of [ORIGIN, 'Garden Party', 'Harvest Supper', 'Bring a chair', 'Riverside Hall', '1000-01-01', 'someday', '2030-04', 'Asia/Tokyo', 'monthly', 'daily']) {
      expect(serialized).not.toContain(text);
    }
  }

  it('stores a Create(Event) without its recurring exclusion and pre-1900 recurring schedule', async () => {
    const id = await createRemote('filter-create', [
      ancientDaily(), weekly(), recurringExclusion(), singleDateExclusion(),
    ]);

    const stored = await calendarInterface.getEventById(id);
    expectOnlyWeeklyAndCancellation(stored);
    expect(stored.content('en').name).toBe('Garden Party');
    expect(stored.content('en').description).toBe('Bring a chair');
    expect(stored.location?.name).toBe('Riverside Hall');
    expectOneWarning(id, 1, 1);
  });

  it('stores an Update(Event) without its recurring exclusion and pre-1900 recurring schedule', async () => {
    const id = await createRemote('filter-update', [weekly()]);
    logCalls.length = 0;

    await updateRemote(id, 'filter-update', 'Harvest Supper', [
      ancientDaily(), weekly(), recurringExclusion(), singleDateExclusion(),
    ]);

    const stored = await calendarInterface.getEventById(id);
    expectOnlyWeeklyAndCancellation(stored);
    expect(stored.content('en').name).toBe('Harvest Supper');
    expect(stored.content('en').description).toBe('Bring a chair');
    expect(stored.location?.name).toBe('Riverside Hall');
    expectOneWarning(id, 1, 1);
  });

  it('stores a Create(Event) with no schedules or instances when its only schedule is dropped', async () => {
    const id = await createRemote('filter-create-empty', [ancientDaily()]);

    const stored = await calendarInterface.getEventById(id);
    expect(stored.content('en').name).toBe('Garden Party');
    expect(stored.schedules).toHaveLength(0);
    expectOneWarning(id, 0, 1);

    // No event handlers are installed here, so build the instances directly.
    await calendarInterface.buildEventInstances(stored);
    expect(await EventInstanceEntity.count({ where: { event_id: id } })).toBe(0);
  });

  it('clears the stored schedules on an Update(Event) whose only schedule is dropped', async () => {
    const id = await createRemote('filter-update-empty', [weekly(), singleDateExclusion()]);
    logCalls.length = 0;

    await updateRemote(id, 'filter-update-empty', 'Harvest Supper', [recurringExclusion()]);

    const stored = await calendarInterface.getEventById(id);
    expect(stored.content('en').name).toBe('Harvest Supper');
    expect(stored.schedules).toHaveLength(0);
    expectOneWarning(id, 1, 0);
  });

  it('stores a Create(Event) without its repeating schedules that have no start', async () => {
    const id = await createRemote('startless-create', [...withoutStart(), weekly(), singleDateExclusion()]);

    expectOnlyWeeklyAndCancellation(await calendarInterface.getEventById(id));
    expectOneWarning(id, 0, 0, 2);
  });

  it('stores an Update(Event) without its repeating schedules that have no start', async () => {
    const id = await createRemote('startless-update', [weekly()]);
    logCalls.length = 0;

    await updateRemote(id, 'startless-update', 'Harvest Supper', [...withoutStart(), weekly(), singleDateExclusion()]);

    const stored = await calendarInterface.getEventById(id);
    expectOnlyWeeklyAndCancellation(stored);
    expect(stored.content('en').name).toBe('Harvest Supper');
    expectOneWarning(id, 0, 0, 2);
  });

  it('keeps an event whose only schedule repeats and has no start, with no dates', async () => {
    const id = await createRemote('startless-only', withoutStart().slice(0, 1));

    const stored = await calendarInterface.getEventById(id);
    expect(stored.content('en').name).toBe('Garden Party');
    expect(stored.schedules).toHaveLength(0);
    await calendarInterface.buildEventInstances(stored);
    expect(await EventInstanceEntity.count({ where: { event_id: id } })).toBe(0);
  });

  describe('schedules on an Update(Event) that carry ids', () => {
    async function storedRow(eventId: string, isExclusion: boolean): Promise<EventScheduleEntity> {
      const row = await EventScheduleEntity.findOne({ where: { event_id: eventId, is_exclusion: isExclusion } });
      expect(row).not.toBeNull();
      return row!;
    }

    it('replaces the stored schedules with the ones sent, under ids of its own', async () => {
      const id = await createRemote('ids-sender', [weekly()]);
      const before = await storedRow(id, false);
      const sentIds = [uuidv4(), uuidv4()];

      await updateRemote(id, 'ids-sender', 'Harvest Supper', [
        { ...weekly(), id: sentIds[0] }, { ...singleDateExclusion(), id: sentIds[1] },
      ]);

      expectOnlyWeeklyAndCancellation(await calendarInterface.getEventById(id));
      const rows = await EventScheduleEntity.findAll({ where: { event_id: id } });
      for (const row of rows) {
        expect([...sentIds, before.id]).not.toContain(row.id);
      }
    });

    it('does not complete an entry from the stored row its id names', async () => {
      const id = await createRemote('ids-stored', [weekly()]);
      const before = await storedRow(id, false);

      await updateRemote(id, 'ids-stored', 'Harvest Supper', [
        { id: before.id, start: '2030-05-01T13:00:00Z', timezone: 'UTC' },
      ]);

      const stored = await calendarInterface.getEventById(id);
      expect(stored.schedules).toHaveLength(1);
      expect(stored.schedules[0].id).not.toBe(before.id);
      expect(stored.schedules[0].frequency).toBeNull();
      expect(stored.schedules[0].startDate!.toUTC().toISO()).toBe('2030-05-01T13:00:00.000Z');
    });

    it.each([
      ['an exclusion flag for a recurring row', false, { isException: true }, { frequency: null, is_exclusion: true }],
      ['a year 1000 start for a recurring row', false, { start: '1000-01-01T00:00:00Z' }, { frequency: null, is_exclusion: null }],
      ['a frequency for a single-date exclusion', true, { frequency: 'daily', start: '2030-05-01T13:00:00Z' }, { frequency: 'daily', is_exclusion: null }],
    ])('stores only what the entry itself says when sent %s', async (_label, isExclusion, fields, expected) => {
      const slug = `ids-${uuidv4()}`;
      const id = await createRemote(slug, [weekly(), singleDateExclusion()]);
      const named = await storedRow(id, isExclusion);

      await updateRemote(id, slug, 'Harvest Supper', [{ id: named.id, ...fields }]);

      const rows = await EventScheduleEntity.findAll({ where: { event_id: id } });
      expect(rows).toHaveLength(1);
      expect(rows[0].id).not.toBe(named.id);
      expect(rows[0].frequency || null).toBe(expected.frequency);
      expect(rows[0].is_exclusion || null).toBe(expected.is_exclusion);
    });

    it('locks the event row before reading the content and schedules it replaces', async () => {
      const id = await createRemote('ids-lock', [weekly()]);
      const findByPk = vi.spyOn(EventEntity, 'findByPk');
      const findContent = vi.spyOn(EventContentEntity, 'findOne');
      const findAll = vi.spyOn(EventScheduleEntity, 'findAll');

      try {
        await updateRemote(id, 'ids-lock', 'Harvest Supper', [weekly()]);

        // SQLite ignores row locks, so the order of the calls is what is checked.
        const locking = findByPk.mock.calls.findIndex(([, options]) => options?.lock === Transaction.LOCK.NO_KEY_UPDATE);
        expect(locking).toBeGreaterThanOrEqual(0);
        expect(findByPk.mock.invocationCallOrder[locking]).toBeLessThan(findContent.mock.invocationCallOrder[0]);
        expect(findByPk.mock.invocationCallOrder[locking]).toBeLessThan(findAll.mock.invocationCallOrder[0]);
      }
      finally {
        findByPk.mockRestore();
        findContent.mockRestore();
        findAll.mockRestore();
      }
    });

    it('keeps every stored schedule when the new ones cannot be written', async () => {
      const id = await createRemote('ids-unwritable', [weekly(), singleDateExclusion()]);
      const idsOf = async () => (await EventScheduleEntity.findAll({ where: { event_id: id } })).map(r => r.id).sort();
      const before = await idsOf();

      const bulkCreate = vi.spyOn(EventScheduleEntity, 'bulkCreate').mockRejectedValueOnce(new Error('simulated write failure'));

      try {
        await expect(updateRemote(id, 'ids-unwritable', 'Harvest Supper', [weekly()])).rejects.toThrow('simulated write failure');
      }
      finally {
        bulkCreate.mockRestore();
      }

      expect(await idsOf()).toEqual(before);
    });
  });

  describe('more schedules than an event can have', () => {
    /** 101 one-offs and 1,001 single-date cancellations on successive days, the furthest first. */
    function tooMany(): Record<string, any>[] {
      const day = (year: number, i: number) => new Date(Date.UTC(year, 0, 1 + i, 13)).toISOString();
      return [
        ...Array.from({ length: 101 }, (_, i) => ({ start: day(2090, 100 - i), timezone: 'UTC', isException: false })),
        ...Array.from({ length: 1001 }, (_, i) => ({ start: day(2090, 1000 - i), timezone: 'UTC', isException: true })),
      ];
    }

    async function expectTrimmed(id: string): Promise<void> {
      const rows = await EventScheduleEntity.findAll({ where: { event_id: id }, order: [['start_date', 'DESC']] });
      const positives = rows.filter(r => !r.is_exclusion);
      const exclusions = rows.filter(r => r.is_exclusion);
      expect(positives).toHaveLength(100);
      expect(exclusions).toHaveLength(1000);
      expect(positives[0].start_date.toISOString()).toBe('2090-04-10T13:00:00.000Z');
      expect(exclusions[0].start_date.toISOString()).toBe(new Date(Date.UTC(2090, 0, 1000, 13)).toISOString());

      // An id and two counts, and nothing else.
      expect(calendarWarnings()).toEqual([
        [{ eventId: id, droppedSchedules: 1, droppedExclusions: 1 }, expect.any(String)],
      ]);
    }

    it('stores 100 schedules and 1,000 cancellations from a Create(Event)', async () => {
      await expectTrimmed(await createRemote('cap-create', tooMany()));
    });

    it('stores the same from an Update(Event), trimmed before the transaction and written in one statement', async () => {
      const id = await createRemote('cap-update', [weekly()]);
      logCalls.length = 0;
      vi.mocked(capInboundSchedules).mockClear();
      const transaction = vi.spyOn(db, 'transaction');
      const bulkCreate = vi.spyOn(EventScheduleEntity, 'bulkCreate');

      try {
        await updateRemote(id, 'cap-update', 'Harvest Supper', tooMany());

        expect(capInboundSchedules).toHaveBeenCalledTimes(1);
        expect(transaction).toHaveBeenCalled();
        expect(vi.mocked(capInboundSchedules).mock.invocationCallOrder[0])
          .toBeLessThan(transaction.mock.invocationCallOrder[0]);
        expect(bulkCreate).toHaveBeenCalledTimes(1);
        expect(bulkCreate.mock.calls[0][0]).toHaveLength(1100);
      }
      finally {
        transaction.mockRestore();
        bulkCreate.mockRestore();
      }
      await expectTrimmed(id);
    });

    it('expands a copy already stored with 5,000 schedules from 100, and changes no row', async () => {
      const id = await createRemote('cap-stored', []);
      const first = DateTime.utc().plus({ days: 10 }).startOf('day');
      await EventScheduleEntity.bulkCreate(Array.from({ length: 5000 }, (_, i) => ({
        id: uuidv4(), event_id: id, timezone: 'UTC', start_date: first.plus({ days: i }).toJSDate(),
      })));

      const stored = await calendarInterface.getEventById(id);
      expect(stored.schedules).toHaveLength(5000);
      await calendarInterface.buildEventInstances(stored);

      const instances = await EventInstanceEntity.findAll({ where: { event_id: id }, order: [['start_time', 'ASC']] });
      expect(instances.map(i => i.start_time)).toEqual(
        Array.from({ length: 100 }, (_, i) => first.plus({ days: i }).toJSDate()),
      );
      expect(await EventScheduleEntity.count({ where: { event_id: id } })).toBe(5000);
      expect(calendarWarnings()).toHaveLength(0);
      const trims = logCalls.filter(c => c.domain === 'calendar' && c.level === 'debug').map(c => c.args[0]);
      expect(trims).toContainEqual({
        eventId: id, recurringExclusions: 0, ancientStarts: 0, missingStarts: 0, droppedSchedules: 4900, droppedExclusions: 0,
      });
    });

    it('hands the new event on with each schedule once', async () => {
      const created = vi.fn();
      eventBus.once('eventCreated', created);
      await createRemote('cap-once', [weekly(), singleDateExclusion()]);
      expect(created.mock.calls[0][0].event.schedules).toHaveLength(2);
    });
  });

  it('logs no warning when every schedule is kept', async () => {
    const id = await createRemote('filter-none', [weekly(), singleDateExclusion()]);
    await updateRemote(id, 'filter-none', 'Harvest Supper', [weekly(), singleDateExclusion()]);

    expectOnlyWeeklyAndCancellation(await calendarInterface.getEventById(id));
    expect(calendarWarnings()).toHaveLength(0);
  });
});
