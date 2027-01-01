/**
 * Integration tests bounding what the calendar listing queries load.
 *
 * Each listing returns one row per stored occurrence, and each occurrence
 * carries its event's schedules, text and categories. Those per-event rows
 * must be read once per event, so the rows the listing's SQL returns stay
 * linear in occurrences + schedules + content rows rather than their
 * product.
 *
 * Each listing also converts an event's schedule rows into models once, and
 * the event's instances share them.
 *
 * Two groups:
 *   1. Equivalence: the four listing queries return the same events, in the
 *      same order, with the same cancelled dates, categories and languages
 *      for a multilingual, multi-schedule event with a shown cancellation.
 *   2. Row bound: for one daily event with many skipped dates, the total
 *      rows returned by every SELECT a listing issues stays within a linear
 *      bound, for the unfiltered list, the date-range list and the search.
 *
 * Fixture pattern: listing_with_reposts.test.ts. The locally constructed
 * CalendarInterface does not wire the eventCreated handler, so occurrences
 * are built explicitly (buildEventInstances, or direct EventInstanceEntity
 * rows for the row-bound fixture).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import { DateTime } from 'luxon';
import { QueryTypes } from 'sequelize';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import CalendarEventInstance from '@/common/model/event_instance';
import { EventCategory } from '@/common/model/event_category';
import CalendarInterface from '@/server/calendar/interface';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import EmailInterface from '@/server/email/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { EventScheduleEntity } from '@/server/calendar/entity/event';
import db from '@/server/common/entity/db';

type Projection = {
  eventId: string;
  start: string;
  cancelled: boolean;
  categories: string[];
  languages: string[];
  schedules: number;
};

function project(instance: CalendarEventInstance): Projection {
  return {
    eventId: instance.event.id,
    start: instance.start.toUTC().toISO()!,
    cancelled: instance.isCancelled,
    categories: instance.event.categories.map(c => c.id).sort(),
    languages: instance.event.getLanguages().sort(),
    schedules: instance.event.schedules.length,
  };
}

type CapturedSelect = { sql: string; rows: number };

/**
 * Runs `fn` while recording every SELECT issued on the shared connection,
 * then re-runs each one raw and records its flat row count. Sequelize
 * groups joined rows into nested instances, which hides how many rows the
 * database actually returned; the raw re-run exposes them.
 */
async function countSelectedRows<T>(fn: () => Promise<T>): Promise<{ result: T; rows: number; selects: CapturedSelect[] }> {
  const captured: string[] = [];
  const hookName = `listing-load-bound-${uuidv4()}`;
  db.addHook('afterQuery', hookName, (_options, query) => {
    const sql = (query as unknown as { sql?: string }).sql;
    if (sql && /^\s*SELECT/i.test(sql)) {
      captured.push(sql);
    }
  });
  let result: T;
  try {
    result = await fn();
  }
  finally {
    db.removeHook('afterQuery', hookName);
  }

  const selects: CapturedSelect[] = [];
  for (const sql of captured) {
    const raw = await db.query(sql, { type: QueryTypes.SELECT, raw: true });
    selects.push({ sql, rows: raw.length });
  }
  const rows = selects.reduce((sum, select) => sum + select.rows, 0);
  return { result: result!, rows, selects };
}

const OCCURRENCE_TABLE = /FROM\s+[`"]event_instance[`"]/i;
const PER_EVENT_JOIN = /JOIN\s+[`"]?(event_content|event_schedule|event_category_assignments)[`"]?\s/i;

/**
 * The occurrence query reads one row per occurrence and joins none of the
 * event's has-many rows (content, schedules, category assignments); those
 * are read by their own queries, once per event.
 */
function expectOccurrenceQueryBounded(selects: CapturedSelect[], occurrences: number): void {
  const occurrenceSelects = selects.filter(select => OCCURRENCE_TABLE.test(select.sql));
  expect(occurrenceSelects).toHaveLength(1);
  expect(occurrenceSelects[0].rows).toBeLessThanOrEqual(occurrences);
  expect(occurrenceSelects[0].sql).not.toMatch(PER_EVENT_JOIN);
}

describe('Calendar listing load bound', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let account: Account;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      getSharedEventIds: async () => [],
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
      getEventSourceActors: async () => new Map(),
    } as never);

    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface(configurationInterface);
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface, new EmailInterface());
    const info = await accountService._setupAccount('listing-load-bound@pavillion.dev', 'testpassword');
    account = info.account;
  });

  afterAll(async () => {
    await env.cleanup();
  });

  describe('equivalence of the listing queries', () => {
    let calendar: Calendar;
    let harbour: CalendarEvent;
    let library: CalendarEvent;
    let music: EventCategory;
    let outdoors: EventCategory;
    let weeklyStart: DateTime;
    let extraStart: DateTime;
    let libraryStart: DateTime;

    beforeAll(async () => {
      calendar = await calendarInterface.createCalendar(account, 'listingequivalence');
      music = await calendarInterface.createCategory(account, calendar.id, { name: 'Music', language: 'en' });
      outdoors = await calendarInterface.createCategory(account, calendar.id, { name: 'Outdoors', language: 'en' });

      const base = DateTime.utc().plus({ days: 3 }).set({ hour: 18, minute: 0, second: 0, millisecond: 0 });
      weeklyStart = base;
      extraStart = base.plus({ days: 37 }).set({ hour: 12 });
      libraryStart = base.plus({ days: 2 }).set({ hour: 10 });

      harbour = await calendarInterface.createEvent(account, {
        calendarId: calendar.id,
        content: {
          en: { name: 'Harbour concert', description: 'Music by the water' },
          fr: { name: 'Concert du port', description: 'Musique au bord de l\'eau' },
        },
        schedules: [
          {
            start: weeklyStart.toISO(),
            eventEndTime: weeklyStart.plus({ hours: 2 }).toISO(),
            timezone: 'UTC',
            frequency: 'weekly',
            interval: 1,
            count: 4,
          },
          {
            start: extraStart.toISO(),
            eventEndTime: extraStart.plus({ hours: 2 }).toISO(),
            timezone: 'UTC',
          },
        ],
      });
      await calendarInterface.buildEventInstances(harbour);
      // Third schedule row: a shown cancellation of the second weekly date.
      await calendarInterface.cancelOccurrenceByDate(account, harbour.id, weeklyStart.plus({ weeks: 1 }), false);
      await calendarInterface.setCategoriesForEvent(account, harbour.id, [music.id, outdoors.id]);

      library = await calendarInterface.createEvent(account, {
        calendarId: calendar.id,
        content: { en: { name: 'Library talk', description: 'Local history' } },
        schedules: [{
          start: libraryStart.toISO(),
          eventEndTime: libraryStart.plus({ hours: 1 }).toISO(),
          timezone: 'UTC',
        }],
      });
      await calendarInterface.buildEventInstances(library);
    });

    function harbourRow(start: DateTime, cancelled: boolean, categories: string[]): Projection {
      return {
        eventId: harbour.id,
        start: start.toUTC().toISO()!,
        cancelled,
        categories: [...categories].sort(),
        languages: ['en', 'fr'],
        schedules: 3,
      };
    }

    function libraryRow(categories: string[] = []): Projection {
      return {
        eventId: library.id,
        start: libraryStart.toUTC().toISO()!,
        cancelled: false,
        categories,
        languages: ['en'],
        schedules: 1,
      };
    }

    function expectedListing(categories: string[]): Projection[] {
      return [
        harbourRow(weeklyStart, false, categories),
        libraryRow(),
        harbourRow(weeklyStart.plus({ weeks: 1 }), true, categories),
        harbourRow(weeklyStart.plus({ weeks: 2 }), false, categories),
        harbourRow(weeklyStart.plus({ weeks: 3 }), false, categories),
        harbourRow(extraStart, false, categories),
      ];
    }

    it('lists one event\'s instances with its schedules, cancelled date and languages', async () => {
      const instances = await calendarInterface.listEventInstances(harbour);
      const rows = instances.map(project).sort((a, b) => a.start.localeCompare(b.start));
      expect(rows).toEqual(expectedListing([]).filter(r => r.eventId === harbour.id));
    });

    it('lists a calendar\'s instances in start order with cancelled dates and languages', async () => {
      const instances = await calendarInterface.listEventInstancesForCalendar(calendar);
      expect(instances.map(project)).toEqual(expectedListing([]));
    });

    it('lists a calendar\'s instances for a date range with categories on the display calendar', async () => {
      const instances = await calendarInterface.listEventInstancesWithFilters(calendar, {
        startDate: weeklyStart.minus({ days: 1 }).toISODate()!,
        endDate: extraStart.plus({ days: 1 }).toISODate()!,
      });
      expect(instances.map(project)).toEqual(expectedListing([music.id, outdoors.id]));
    });

    it.each([
      ['a calendar\'s listing', () => calendarInterface.listEventInstancesForCalendar(calendar), 4],
      ['a date-range listing', () => calendarInterface.listEventInstancesWithFilters(calendar, {
        startDate: weeklyStart.minus({ days: 1 }).toISODate()!,
        endDate: extraStart.plus({ days: 1 }).toISODate()!,
      }), 4],
      ['a search', () => calendarInterface.listEventInstancesWithFilters(calendar, { search: 'concert' }), 3],
      ['one event\'s listing', () => calendarInterface.listEventInstances(harbour), 3],
    ])('converts each schedule row once for %s', async (_name, list, scheduleRows) => {
      const toModel = sinon.spy(EventScheduleEntity.prototype, 'toModel');
      try {
        const instances = await list();

        expect(toModel.callCount).toBe(scheduleRows);
        const [first, second] = instances.filter(i => i.event.id === harbour.id);
        expect(second.event.schedules).toBe(first.event.schedules);
      }
      finally {
        toModel.restore();
      }
    });

    it('returns a single instance by id with its categories and languages', async () => {
      const listed = await calendarInterface.listEventInstancesForCalendar(calendar);
      const cancelled = listed.find(i => i.isCancelled)!;
      const instance = await calendarInterface.getEventInstanceById(cancelled.id);
      expect(instance).not.toBeNull();
      expect(instance!.event.id).toBe(harbour.id);
      expect(instance!.start.toUTC().toISO()).toBe(weeklyStart.plus({ weeks: 1 }).toUTC().toISO());
      expect(instance!.event.categories.map(c => c.id).sort()).toEqual([music.id, outdoors.id].sort());
      expect(instance!.event.getLanguages().sort()).toEqual(['en', 'fr']);
    });

    it('returns the same events in the same order for a search matching every language', async () => {
      const instances = await calendarInterface.listEventInstancesWithFilters(calendar, { search: 'CONCERT' });
      expect(instances.map(project)).toEqual(
        expectedListing([music.id, outdoors.id]).filter(r => r.eventId === harbour.id),
      );
    });

    it('attaches every language to an event found by a search matching one language', async () => {
      const instances = await calendarInterface.listEventInstancesWithFilters(calendar, { search: 'port' });
      expect(instances.map(i => i.event.id)).toEqual(Array(5).fill(harbour.id));
      for (const instance of instances) {
        expect(instance.event.getLanguages().sort()).toEqual(['en', 'fr']);
      }
    });

    it('returns only events with a matching category, attaching only the matching categories', async () => {
      const instances = await calendarInterface.listEventInstancesWithFilters(calendar, { categories: [music.id] });
      expect(instances.map(project)).toEqual(
        expectedListing([music.id]).filter(r => r.eventId === harbour.id),
      );
    });

    it('returns nothing for a category no event carries', async () => {
      const unused = await calendarInterface.createCategory(account, calendar.id, { name: 'Unused', language: 'en' });
      const instances = await calendarInterface.listEventInstancesWithFilters(calendar, { categories: [unused.id] });
      expect(instances).toEqual([]);
    });

    it('treats quotes, comment markers and placeholder names in filters as plain values', async () => {
      const instances = await calendarInterface.listEventInstancesWithFilters(calendar, {
        search: 'concert\' " -- :categoryIds',
        categories: [music.id, '\':search', '\'); DROP TABLE event_content; --'],
      });
      expect(instances).toEqual([]);

      // The filters bound as values: the tables are intact and a plain
      // listing still returns every occurrence.
      const after = await calendarInterface.listEventInstancesForCalendar(calendar);
      expect(after.map(project)).toEqual(expectedListing([]));
    });
  });

  describe('rows read for a daily event with many skipped dates', () => {
    const OCCURRENCES = 60;
    const SKIPPED_DATES = 300;
    const LANGUAGES = 2;
    const CATEGORY_ROWS = 1;
    // Every positive and exclusion schedule row on the event.
    const SCHEDULE_ROWS = SKIPPED_DATES + 1;
    // Visible-id lookups, the calendar and similar small reads.
    const SLACK = 10;

    let calendar: Calendar;
    let event: CalendarEvent;
    let firstStart: DateTime;

    beforeAll(async () => {
      calendar = await calendarInterface.createCalendar(account, 'listingloadbound');
      const today = DateTime.utc().startOf('day');
      firstStart = today.plus({ days: 1, hours: 9 });
      const scheduleStart = today.minus({ days: SKIPPED_DATES + 1 }).plus({ hours: 9 });

      event = await calendarInterface.createEvent(account, {
        calendarId: calendar.id,
        content: {
          en: { name: 'Morning swim', description: 'Daily lane swim' },
          fr: { name: 'Nage du matin', description: 'Nage quotidienne' },
        },
        schedules: [{
          start: scheduleStart.toISO(),
          eventEndTime: scheduleStart.plus({ hours: 1 }).toISO(),
          timezone: 'UTC',
          frequency: 'daily',
          interval: 1,
        }],
      });
      const category = await calendarInterface.createCategory(account, calendar.id, { name: 'Sport', language: 'en' });
      await calendarInterface.setCategoriesForEvent(account, event.id, [category.id]);

      await EventScheduleEntity.bulkCreate(Array.from({ length: SKIPPED_DATES }, (_, i) => {
        const skipped = scheduleStart.plus({ days: i + 1 });
        return {
          id: uuidv4(),
          event_id: event.id,
          timezone: 'UTC',
          start_date: EventScheduleEntity.toStorageDate(skipped),
          end_date: null,
          frequency: null,
          interval: 0,
          count: 0,
          by_day: '',
          is_exclusion: true,
          hide_from_public: true,
        };
      }));

      await EventInstanceEntity.bulkCreate(Array.from({ length: OCCURRENCES }, (_, i) => {
        const start = firstStart.plus({ days: i });
        return {
          id: uuidv4(),
          event_id: event.id,
          calendar_id: calendar.id,
          start_time: start.toJSDate(),
          end_time: start.plus({ hours: 1 }).toJSDate(),
        };
      }));
    });

    function bound(occurrences: number): number {
      return occurrences + SCHEDULE_ROWS + LANGUAGES + CATEGORY_ROWS + SLACK;
    }

    it('reads a bounded number of rows for the unfiltered listing', async () => {
      const { result, rows, selects } = await countSelectedRows(
        () => calendarInterface.listEventInstancesForCalendar(calendar),
      );
      expect(result).toHaveLength(OCCURRENCES);
      expect(result[0].event.schedules).toHaveLength(SCHEDULE_ROWS);
      expect(rows).toBeLessThanOrEqual(bound(OCCURRENCES));
      expectOccurrenceQueryBounded(selects, OCCURRENCES);
    });

    it('reads a bounded number of rows for the date-range listing', async () => {
      const days = 30;
      const { result, rows, selects } = await countSelectedRows(
        () => calendarInterface.listEventInstancesWithFilters(calendar, {
          startDate: firstStart.toISODate()!,
          endDate: firstStart.plus({ days: days - 1 }).toISODate()!,
        }),
      );
      expect(result).toHaveLength(days);
      expect(result[0].event.categories).toHaveLength(CATEGORY_ROWS);
      expect(rows).toBeLessThanOrEqual(bound(days));
      expectOccurrenceQueryBounded(selects, days);
    });

    it('reads a bounded number of rows for the search', async () => {
      const { result, rows, selects } = await countSelectedRows(
        () => calendarInterface.listEventInstancesWithFilters(calendar, { search: 'swim' }),
      );
      expect(result).toHaveLength(OCCURRENCES);
      expect(rows).toBeLessThanOrEqual(bound(OCCURRENCES));
      expectOccurrenceQueryBounded(selects, OCCURRENCES);
    });

    it('reads a bounded number of rows for one event\'s listing', async () => {
      const { result, rows, selects } = await countSelectedRows(
        () => calendarInterface.listEventInstances(event),
      );
      expect(result).toHaveLength(OCCURRENCES);
      expect(rows).toBeLessThanOrEqual(bound(OCCURRENCES));
      expectOccurrenceQueryBounded(selects, OCCURRENCES);
    });
  });
});
