/**
 * Integration tests bounding what the single-event lookups load.
 *
 * An event's schedules and its per-language content are both has-many rows.
 * Joined in one statement they return schedules x languages rows, so the
 * edit-page lookup and the dated detail lookups must read them in separate
 * statements while still returning the complete event.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import { DateTime } from 'luxon';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { EventLocation } from '@/common/model/location';
import { EventSeries } from '@/common/model/event_series';
import CalendarInterface from '@/server/calendar/interface';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import EmailInterface from '@/server/email/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { EventContentEntity, EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import db from '@/server/common/entity/db';

const SCHEDULES = 50;
const CONTENT = {
  en: { name: 'Harbour concert', description: 'Music by the water' },
  es: { name: 'Concierto del puerto', description: 'Música junto al agua' },
  fr: { name: 'Concert du port', description: 'Musique au bord de l\'eau' },
};

/** Runs `fn` while recording every statement Sequelize logs. */
async function captureStatements<T>(fn: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
  const statements: string[] = [];
  const previous = db.options.logging;
  db.options.logging = (sql: string) => {
    statements.push(sql);
  };
  try {
    return { result: await fn(), statements };
  }
  finally {
    db.options.logging = previous;
  }
}

const namesSchedules = (sql: string) => /[`"]event_schedule[`"]/.test(sql);
const namesContent = (sql: string) => /[`"]event_content[`"]/.test(sql);
const namingBoth = (statements: string[]) => statements.filter(sql => namesSchedules(sql) && namesContent(sql));

/** Each table was read, and never both in the same statement. */
function expectReadSeparately(statements: string[]): void {
  expect(statements.some(namesSchedules)).toBe(true);
  expect(statements.some(namesContent)).toBe(true);
  expect(namingBoth(statements)).toEqual([]);
}

describe('Single-event lookups read schedules and content separately', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let account: Account;
  let calendar: Calendar;
  let location: EventLocation;
  let series: EventSeries;
  let eventId: string;
  let starts: DateTime[];
  let hiddenCancellation: DateTime;
  let shownCancellation: DateTime;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      findCalendarActorByCalendarId: async () => null,
      getEventSourceActors: async () => new Map(),
    } as never);

    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface(configurationInterface);
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface, new EmailInterface());
    account = (await accountService._setupAccount('event-detail-queries@pavillion.dev', 'testpassword')).account;
    calendar = await calendarInterface.createCalendar(account, 'eventdetailqueries');
    location = await calendarInterface.createLocation(
      calendar,
      new EventLocation(undefined, 'Harbour Stage', '1 Quay Street'),
    );
    series = await calendarInterface.createSeries(account, calendar.id, {
      urlName: 'harbour-season',
      content: { en: { name: 'Harbour Season' } },
    });

    const first = DateTime.utc().plus({ days: 3 }).set({ hour: 18, minute: 0, second: 0, millisecond: 0 });
    starts = Array.from({ length: SCHEDULES }, (_, i) => first.plus({ days: i }));

    const event = await calendarInterface.createEvent(account, {
      calendarId: calendar.id,
      locationId: location.id,
      series: { id: series.id },
      content: CONTENT,
      schedules: starts.map(start => ({
        start: start.toISO(),
        eventEndTime: start.plus({ hours: 2 }).toISO(),
        timezone: 'UTC',
      })),
    });
    eventId = event.id;

    // Each cancellation adds an exclusion row to the 50 dated schedules.
    hiddenCancellation = starts[2];
    shownCancellation = starts[3];
    await calendarInterface.cancelOccurrenceByDate(account, eventId, hiddenCancellation, true);
    await calendarInterface.cancelOccurrenceByDate(account, eventId, shownCancellation, false);
  });

  afterAll(async () => {
    await env.cleanup();
  });

  function expectCompleteEvent(event: CalendarEvent): void {
    expect(event.id).toBe(eventId);
    expect(event.getLanguages().sort()).toEqual(Object.keys(CONTENT));
    for (const [language, content] of Object.entries(CONTENT)) {
      expect(event.content(language)).toMatchObject(content);
    }

    const byStart = [...event.schedules].sort((a, b) => a.startDate!.toMillis() - b.startDate!.toMillis());
    expect(byStart.filter(s => !s.isExclusion).map(s => ({
      start: s.startDate!.toMillis(),
      end: s.eventEndTime?.toMillis(),
    }))).toEqual(starts.map(start => ({
      start: start.toMillis(),
      end: start.plus({ hours: 2 }).toMillis(),
    })));
    expect(byStart.filter(s => s.isExclusion).map(s => ({
      start: s.startDate!.toMillis(),
      hidden: s.hideFromPublic,
    }))).toEqual([
      { start: hiddenCancellation.toMillis(), hidden: true },
      { start: shownCancellation.toMillis(), hidden: false },
    ]);

    expect(event.location?.id).toBe(location.id);
    expect(event.location?.name).toBe('Harbour Stage');
    expect(event.series?.id).toBe(series.id);
    expect(event.series?.content('en').name).toBe('Harbour Season');
  }

  it('detects a statement that joins the two tables', async () => {
    const { statements } = await captureStatements(() => EventEntity.findOne({
      where: { id: eventId },
      include: [EventContentEntity, EventScheduleEntity],
    }));
    expect(namingBoth(statements)).toHaveLength(1);
  });

  it('getEventById returns the whole event without joining them', async () => {
    const { result, statements } = await captureStatements(() => calendarInterface.getEventById(eventId));
    expectCompleteEvent(result);
    expectReadSeparately(statements);
  });

  it('getEventInstanceWithDetails returns the whole event without joining them', async () => {
    const row = await EventInstanceEntity.create({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: calendar.id,
      start_time: starts[0].toJSDate(),
      end_time: starts[0].plus({ hours: 2 }).toJSDate(),
    });

    const { result, statements } = await captureStatements(
      () => calendarInterface.getEventInstanceWithDetails(row.id),
    );
    expect(result?.id).toBe(row.id);
    expectCompleteEvent(result!.event);
    expectReadSeparately(statements);
  });

  it('findOrMaterializeInstanceWithDetails does not join them on a new date or a stored one', async () => {
    const lookup = () => calendarInterface.findOrMaterializeInstanceWithDetails(eventId, starts[1]);
    const where = { event_id: eventId, start_time: starts[1].toJSDate() };
    expect(await EventInstanceEntity.count({ where })).toBe(0);

    const materialized = await captureStatements(lookup);
    expect(await EventInstanceEntity.count({ where })).toBe(1);
    expectCompleteEvent(materialized.result!.event);
    expectReadSeparately(materialized.statements);

    const stored = await captureStatements(lookup);
    expect(stored.result!.id).toBe(materialized.result!.id);
    expectCompleteEvent(stored.result!.event);
    expectReadSeparately(stored.statements);
  });

  it('findOrMaterializeInstanceWithDetails does not join them on a shown cancelled date', async () => {
    const { result, statements } = await captureStatements(
      () => calendarInterface.findOrMaterializeInstanceWithDetails(eventId, shownCancellation),
    );
    // Built in memory from the loaded event rather than from a stored row.
    expect(result?.id).toBe(`transient-${shownCancellation.toMillis()}`);
    expect(result!.isCancelled).toBe(true);
    expectCompleteEvent(result!.event);
    expectReadSeparately(statements);
  });
});
