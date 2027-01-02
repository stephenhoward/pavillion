import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';
import { CalendarEvent, CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import CalendarInterface from '@/server/calendar/interface';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { EventContentEntity, EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * The date an undated event page states in its link preview, requested through
 * the whole server. Schedules are stored directly and the occurrence rows are
 * built by the real calendar service.
 */
describe('Event page preview date', () => {
  const DESCRIPTION = 'Bring a friend';
  const RESPONSE_BOUND_MS = 2000;
  // Hours away from the clock, so no occurrence starts while the tests run.
  const NEXT_START = DateTime.utc().plus({ hours: 6 }).startOf('minute');

  const calendarId = uuidv4();
  const urlName = `preview_${uuidv4().slice(0, 8)}`;
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
    await CalendarEntity.create({ id: calendarId, url_name: urlName, languages: 'en' });
    calendarInterface = new CalendarInterface(new EventEmitter());
  });

  afterAll(async () => {
    await env.cleanup();
  });

  function recurringSchedule(start: DateTime, frequency: EventFrequency, end?: DateTime): CalendarEventSchedule {
    const schedule = new CalendarEventSchedule(uuidv4(), start, end);
    schedule.frequency = frequency;
    schedule.interval = 1;
    return schedule;
  }

  function hiddenExclusion(schedule: CalendarEventSchedule): CalendarEventSchedule {
    schedule.isExclusion = true;
    schedule.hideFromPublic = true;
    return schedule;
  }

  async function storeSchedule(eventId: string, schedule: CalendarEventSchedule): Promise<void> {
    const entity = EventScheduleEntity.fromModel(schedule);
    entity.event_id = eventId;
    await entity.save();
  }

  /** Stores an event with the given schedules and builds its occurrence rows. */
  async function storeEvent(...schedules: CalendarEventSchedule[]): Promise<string> {
    const eventId = uuidv4();
    await EventEntity.create({ id: eventId, calendar_id: calendarId });
    await EventContentEntity.create({
      id: uuidv4(),
      event_id: eventId,
      language: 'en',
      name: 'Open studio',
      description: DESCRIPTION,
    });
    for (const schedule of schedules) {
      await storeSchedule(eventId, schedule);
    }
    await calendarInterface.buildEventInstances(new CalendarEvent(eventId, calendarId));
    return eventId;
  }

  /** Requests the undated event page, timing the request alone. */
  async function requestPage(eventId: string) {
    const startedAt = performance.now();
    const response = await request(env.app).get(`/${urlName}/events/${eventId}`);
    const elapsedMs = performance.now() - startedAt;
    const description = response.text.match(/<meta property="og:description" content="([^"]*)"/)?.[1];
    return { status: response.status, elapsedMs, description };
  }

  /**
   * Matches a description stating `start`, then the event's text. ICU varies
   * in how it joins date and time and in the space before AM/PM.
   */
  function statesDate(start: DateTime): RegExp {
    const day = start.toFormat('cccc, LLLL d', { locale: 'en' });
    const time = start.toFormat('h:mm', { locale: 'en' });
    const meridiem = start.toFormat('a', { locale: 'en' });
    return new RegExp(`^${day}(?:,|\\sat)\\s${time}\\s${meridiem}\\sUTC · ${DESCRIPTION}$`);
  }

  it('answers promptly with no date when a hidden daily exclusion matches a daily rule', async () => {
    const start = NEXT_START.minus({ years: 25 });
    const end = NEXT_START.plus({ years: 2 });
    const eventId = await storeEvent(
      recurringSchedule(start, EventFrequency.DAILY, end),
      hiddenExclusion(recurringSchedule(start, EventFrequency.DAILY, end)),
    );

    const page = await requestPage(eventId);

    expect(page.status).toBe(200);
    expect(page.elapsedMs).toBeLessThan(RESPONSE_BOUND_MS);
    // The event's own text, so a page with no meta tags at all cannot pass.
    expect(page.description).toBe(DESCRIPTION);
  });

  it('answers promptly with the next date of a daily rule that started in the year 1000', async () => {
    const eventId = await storeEvent(
      recurringSchedule(NEXT_START.set({ year: 1000 }), EventFrequency.DAILY),
    );

    const page = await requestPage(eventId);

    expect(page.status).toBe(200);
    expect(page.elapsedMs).toBeLessThan(RESPONSE_BOUND_MS);
    expect(page.description).toMatch(statesDate(NEXT_START));
  });

  it('states the occurrence after a hidden one', async () => {
    const eventId = await storeEvent(
      recurringSchedule(NEXT_START.minus({ weeks: 3 }), EventFrequency.WEEKLY),
    );
    // Hidden after the rows are built, as cancelling an occurrence does, so
    // the hidden occurrence still has its row.
    await storeSchedule(eventId, hiddenExclusion(new CalendarEventSchedule(uuidv4(), NEXT_START)));
    const hiddenRows = await EventInstanceEntity.count({
      where: { event_id: eventId, start_time: NEXT_START.toJSDate() },
    });
    expect(hiddenRows).toBe(1);

    const page = await requestPage(eventId);

    expect(page.status).toBe(200);
    expect(page.description).toMatch(statesDate(NEXT_START.plus({ weeks: 1 })));
  });

  it('states the next date of an event with several dates, not a past one', async () => {
    const eventId = await storeEvent(
      new CalendarEventSchedule(uuidv4(), NEXT_START.minus({ weeks: 2 })),
      new CalendarEventSchedule(uuidv4(), NEXT_START),
    );

    const page = await requestPage(eventId);

    expect(page.status).toBe(200);
    expect(page.description).toMatch(statesDate(NEXT_START));
  });

  it('never states a hidden date of an event with several dates', async () => {
    const eventId = await storeEvent(
      new CalendarEventSchedule(uuidv4(), NEXT_START),
      new CalendarEventSchedule(uuidv4(), NEXT_START.plus({ weeks: 1 })),
    );
    await storeSchedule(eventId, hiddenExclusion(new CalendarEventSchedule(uuidv4(), NEXT_START)));

    const page = await requestPage(eventId);

    expect(page.status).toBe(200);
    expect(page.description).toMatch(statesDate(NEXT_START.plus({ weeks: 1 })));
  });
});
