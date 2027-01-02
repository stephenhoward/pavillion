import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';
import { CalendarEvent, CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import EventInstanceService from '@/server/calendar/service/event_instance';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import db from '@/server/common/entity/db';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@/server/common/helper/logger', () => {
  const stub: Record<string, unknown> = { info: vi.fn(), error: vi.fn(), warn, debug: vi.fn() };
  stub.child = () => stub;
  return { createLogger: () => stub, default: stub };
});

const BUILD_AT = new Date('2026-01-01T00:00:00.000Z');
const FIRST_DAY = DateTime.fromISO('2026-01-05T09:00:00.000Z', { zone: 'utc' });
// Days from FIRST_DAY that start inside the 12 months after BUILD_AT.
const DAYS_IN_HORIZON = 362;

describe('EventInstanceService.buildEventInstances: upcoming date limit', () => {
  let service: EventInstanceService;
  let calendarId: string;

  /** An event repeating daily at `count` consecutive minutes from FIRST_DAY. */
  async function dailyEvent(count: number): Promise<CalendarEvent> {
    const event = new CalendarEvent(uuidv4(), calendarId);
    await EventEntity.create({ id: event.id, calendar_id: calendarId });
    // Latest first, so that schedule order is not date order.
    event.schedules = Array.from({ length: count }, (_, i) => {
      const schedule = new CalendarEventSchedule(uuidv4(), FIRST_DAY.plus({ minutes: count - 1 - i }));
      schedule.frequency = EventFrequency.DAILY;
      schedule.interval = 1;
      return schedule;
    });
    return event;
  }

  function addOneOff(event: CalendarEvent, start: DateTime): void {
    const schedule = new CalendarEventSchedule(uuidv4(), start);
    schedule.frequency = null;
    event.schedules.push(schedule);
  }

  /** The starts of `days` days of `count` schedules, beginning at day `from`. */
  function starts(count: number, from: number, days: number): string[] {
    return Array.from({ length: days }, (_, day) =>
      Array.from({ length: count }, (__, minute) =>
        FIRST_DAY.plus({ days: from + day, minutes: minute }).toJSDate().toISOString(),
      ),
    ).flat();
  }

  async function storedStarts(eventId: string): Promise<string[]> {
    const rows = await EventInstanceEntity.findAll({
      where: { event_id: eventId },
      order: [['start_time', 'ASC']],
    });
    return rows.map(row => row.start_time.toISOString());
  }

  beforeAll(async () => {
    await db.sync({ force: true });
    calendarId = uuidv4();
    await CalendarEntity.create({ id: calendarId, url_name: 'upcoming-limit-cal' });
  });

  beforeEach(() => {
    service = new EventInstanceService(new EventEmitter());
    warn.mockClear();
  });

  it('stores the 5,000 soonest dates across all schedules and logs what was left out', async () => {
    const event = await dailyEvent(100);
    // 1,000 cancellations: every date of the first ten days.
    for (const start of starts(100, 0, 10)) {
      const cancellation = new CalendarEventSchedule(uuidv4(), DateTime.fromISO(start, { zone: 'utc' }));
      cancellation.isExclusion = true;
      cancellation.hideFromPublic = true;
      event.schedules.push(cancellation);
    }

    await service.buildEventInstances(event, BUILD_AT);

    expect(await storedStarts(event.id)).toEqual(starts(100, 10, 50));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toEqual({
      eventId: event.id,
      generated: 100 * DAYS_IN_HORIZON - 1000,
      kept: 5000,
    });
  });

  it('keeps past one-off dates and removes stored dates past the limit', async () => {
    const event = await dailyEvent(20);
    const past = FIRST_DAY.minus({ years: 1 });
    addOneOff(event, past);
    // A date an earlier rebuild stored, beyond the 250 days that now fit.
    await EventInstanceEntity.create({
      id: uuidv4(),
      event_id: event.id,
      calendar_id: calendarId,
      start_time: FIRST_DAY.plus({ days: 300 }).toJSDate(),
    });

    await service.buildEventInstances(event, BUILD_AT);

    expect(await storedStarts(event.id)).toEqual([past.toJSDate().toISOString(), ...starts(20, 0, 250)]);
  });

  it('keeps every date of an event with a few daily schedules, logging nothing', async () => {
    const event = await dailyEvent(3);

    await service.buildEventInstances(event, BUILD_AT);

    expect(await storedStarts(event.id)).toEqual(starts(3, 0, DAYS_IN_HORIZON));
    expect(warn).not.toHaveBeenCalled();
  });
});
