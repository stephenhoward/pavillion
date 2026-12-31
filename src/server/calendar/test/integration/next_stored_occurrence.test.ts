import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';
import { CalendarEvent, CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import EventInstanceService from '@/server/calendar/service/event_instance';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import db from '@/server/common/entity/db';

/**
 * Rows are inserted directly rather than built from the schedules, so a
 * cancelled occurrence can have a row.
 */
describe('EventInstanceService.findNextStoredOccurrence', () => {
  // A non-UTC zone, so the UTC assertion cannot pass by echoing the input.
  const AFTER = DateTime.fromISO('2026-03-01T05:00:00', { zone: 'America/New_York' });
  const FIRST_START = DateTime.fromISO('2026-03-02T10:00:00Z', { zone: 'utc' });

  let service: EventInstanceService;
  let calendarId: string;
  let event: CalendarEvent;

  /** Start of the nth daily occurrence after AFTER, counting from 0. */
  function occurrence(n: number): DateTime {
    return FIRST_START.plus({ days: n });
  }

  async function storeRows(...starts: DateTime[]): Promise<void> {
    for (const start of starts) {
      await EventInstanceEntity.create({
        id: uuidv4(),
        event_id: event.id,
        calendar_id: calendarId,
        start_time: start.toJSDate(),
        end_time: null,
      });
    }
  }

  function dailySchedule(): CalendarEventSchedule {
    const schedule = new CalendarEventSchedule(uuidv4(), FIRST_START);
    schedule.frequency = EventFrequency.DAILY;
    schedule.interval = 1;
    return schedule;
  }

  function cancellation(start: DateTime, hideFromPublic: boolean): CalendarEventSchedule {
    const schedule = new CalendarEventSchedule(uuidv4(), start);
    schedule.isExclusion = true;
    schedule.hideFromPublic = hideFromPublic;
    return schedule;
  }

  function expectUtcStart(result: DateTime | null, expected: DateTime): void {
    expect(result?.toISO()).toBe(expected.toUTC().toISO());
  }

  beforeEach(async () => {
    await db.sync({ force: true });
    calendarId = uuidv4();
    await CalendarEntity.create({ id: calendarId, url_name: 'next-stored-cal' });
    event = new CalendarEvent(uuidv4(), calendarId);
    event.schedules = [dailySchedule()];
    await EventEntity.create({ id: event.id, calendar_id: calendarId });
    service = new EventInstanceService(new EventEmitter());
  });

  afterEach(() => {
    sinon.restore();
  });

  it('returns the earliest row strictly after the given time, in UTC', async () => {
    await storeRows(occurrence(2), occurrence(0), AFTER, AFTER.minus({ days: 1 }), occurrence(1));

    expectUtcStart(await service.findNextStoredOccurrence(event, AFTER), occurrence(0));
  });

  it('ignores the rows of other events', async () => {
    const otherEventId = uuidv4();
    await EventEntity.create({ id: otherEventId, calendar_id: calendarId });
    await EventInstanceEntity.create({
      id: uuidv4(),
      event_id: otherEventId,
      calendar_id: calendarId,
      start_time: occurrence(0).toJSDate(),
      end_time: null,
    });
    await storeRows(occurrence(1));

    expectUtcStart(await service.findNextStoredOccurrence(event, AFTER), occurrence(1));
  });

  it('skips a hidden cancellation', async () => {
    event.schedules.push(cancellation(occurrence(0), true));
    await storeRows(occurrence(0), occurrence(1));

    expectUtcStart(await service.findNextStoredOccurrence(event, AFTER), occurrence(1));
  });

  it('skips a shown cancellation', async () => {
    event.schedules.push(cancellation(occurrence(0), false));
    await storeRows(occurrence(0), occurrence(1));

    expectUtcStart(await service.findNextStoredOccurrence(event, AFTER), occurrence(1));
  });

  it('matches a cancellation whose start carries seconds to the row of its minute', async () => {
    event.schedules.push(cancellation(occurrence(0).plus({ seconds: 42, milliseconds: 500 }), true));
    await storeRows(occurrence(0), occurrence(1));

    expectUtcStart(await service.findNextStoredOccurrence(event, AFTER), occurrence(1));
  });

  it('returns null when the event has no stored rows', async () => {
    expect(await service.findNextStoredOccurrence(event, AFTER)).toBeNull();
  });

  it('finds the next row behind a long run of cancelled ones', async () => {
    const cancelled = Array.from({ length: 12 }, (_, n) => occurrence(n));
    event.schedules.push(...cancelled.map(start => cancellation(start, false)));
    await storeRows(...cancelled, occurrence(12));

    expectUtcStart(await service.findNextStoredOccurrence(event, AFTER), occurrence(12));
  });

  it('returns null when every stored row is cancelled', async () => {
    event.schedules.push(cancellation(occurrence(0), true), cancellation(occurrence(1), false));
    await storeRows(occurrence(0), occurrence(1));

    expect(await service.findNextStoredOccurrence(event, AFTER)).toBeNull();
  });

  it('returns null without querying when no schedules are loaded', async () => {
    event.schedules = [];
    await storeRows(occurrence(0));
    const findOne = sinon.spy(EventInstanceEntity, 'findOne');

    expect(await service.findNextStoredOccurrence(event, AFTER)).toBeNull();
    expect(findOne.called).toBe(false);
  });

  it('returns null without querying when only cancellations are loaded', async () => {
    event.schedules = [cancellation(occurrence(0), false)];
    await storeRows(occurrence(0), occurrence(1));
    const findOne = sinon.spy(EventInstanceEntity, 'findOne');

    expect(await service.findNextStoredOccurrence(event, AFTER)).toBeNull();
    expect(findOne.called).toBe(false);
  });

  it('returns null without querying when an exclusion recurs', async () => {
    const recurringExclusion = cancellation(occurrence(0), false);
    recurringExclusion.frequency = EventFrequency.WEEKLY;
    event.schedules.push(recurringExclusion);
    await storeRows(occurrence(0), occurrence(1));
    const findOne = sinon.spy(EventInstanceEntity, 'findOne');

    expect(await service.findNextStoredOccurrence(event, AFTER)).toBeNull();
    expect(findOne.called).toBe(false);
  });

  it('skips a date of a remote copy that a cancellation past the limit covers', async () => {
    const day = (n: number) => DateTime.fromISO('2090-01-01T10:00:00Z', { zone: 'utc' }).plus({ days: n });
    event = new CalendarEvent(event.id, null);
    event.schedules = [dailySchedule(), ...Array.from({ length: 1001 }, (_, n) => cancellation(day(n), true))];
    await storeRows(day(1000), day(1001));

    // Day 1000 is the cancellation furthest from now, so the one the expansion leaves out.
    expect(service['rrules'](event).between(day(999).toJSDate(), day(1000).toJSDate())).toEqual([day(1000).toJSDate()]);
    expectUtcStart(await service.findNextStoredOccurrence(event, day(-1)), day(1001));
  });
});
