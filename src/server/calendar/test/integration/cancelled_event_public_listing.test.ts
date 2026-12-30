import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { formatInstanceSlug } from '@/common/utils/instance-slug';
import CalendarInterface from '@/server/calendar/interface';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { EventRepostEntity } from '@/server/calendar/entity/event_repost';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { silentLifecycleRecorder } from '@/server/calendar/test/helpers/lifecycle-recorder';

/**
 * What the public API shows of a cancelled event, on the calendar that owns it
 * and on a local calendar that reposted it.
 *
 * Events are written through a CalendarInterface on its own event bus, so
 * instance rows are built explicitly; reads go through the public HTTP API
 * against the same database.
 */
describe('Public listing of a cancelled event (integration, real DB)', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let owner: Account;
  let ownCalendar: Calendar;
  let repostingCalendar: Calendar;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      ...silentLifecycleRecorder,
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
      getEventSourceActors: async () => new Map(),
    } as never);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    owner = (await accountService._setupAccount('cancelled-owner@pavillion.dev', 'testpassword')).account;
    const reposter = (await accountService._setupAccount('cancelled-reposter@pavillion.dev', 'testpassword')).account;
    ownCalendar = await calendarInterface.createCalendar(owner, 'cancelledowner');
    repostingCalendar = await calendarInterface.createCalendar(reposter, 'cancelledreposter');
  });

  afterAll(async () => {
    await env.cleanup();
  });

  /** The starts of four weekly occurrences, the first ten days from now. */
  function weeklyStarts(): DateTime[] {
    const first = DateTime.utc().plus({ days: 10 }).set({ hour: 14, minute: 0, second: 0, millisecond: 0 });
    return [0, 1, 2, 3].map(weeks => first.plus({ weeks }));
  }

  /** A weekly event over `starts`, with instance rows, reposted to the other calendar. */
  async function createRepostedEvent(starts: DateTime[]): Promise<CalendarEvent> {
    const event = await calendarInterface.createEvent(owner, {
      calendarId: ownCalendar.id,
      content: { en: { name: 'Street Fair', description: 'Every week' } },
      schedules: [{
        timezone: 'UTC',
        start: starts[0].toISO(),
        eventEndTime: starts[0].plus({ hours: 1 }).toISO(),
        frequency: 'weekly',
        interval: 1,
        count: starts.length,
      }],
    });
    await calendarInterface.buildEventInstances(event);
    await EventRepostEntity.create({ event_id: event.id, calendar_id: repostingCalendar.id });
    return event;
  }

  /** Each occurrence of the event in a public listing, as [start, isCancelled], with its event status. */
  async function publicListing(calendar: Calendar, eventId: string, query: Record<string, string> = {}) {
    const response = await request(env.app)
      .get(`/api/public/v1/calendar/${calendar.urlName}/events`)
      .query(query);
    expect(response.status).toBe(200);
    const rows = response.body.filter((row: any) => row.event.id === eventId);
    for (const row of rows) {
      expect(row.event).not.toHaveProperty('schedules');
    }
    return {
      occurrences: rows.map((row: any) => [DateTime.fromISO(row.start).toMillis(), row.isCancelled]),
      statuses: [...new Set(rows.map((row: any) => row.event.status))],
    };
  }

  /** Both listing paths (unfiltered and date-filtered) on both calendars. */
  async function allPublicListings(eventId: string, starts: DateTime[]) {
    const range = {
      startDate: starts[0].minus({ days: 1 }).toISODate()!,
      endDate: starts[starts.length - 1].plus({ days: 1 }).toISODate()!,
    };
    return [
      await publicListing(ownCalendar, eventId),
      await publicListing(ownCalendar, eventId, range),
      await publicListing(repostingCalendar, eventId),
      await publicListing(repostingCalendar, eventId, range),
    ];
  }

  it('marks every listed occurrence while cancelled, only the single cancelled date after a restore, and never lists a hidden date', async () => {
    const starts = weeklyStarts();
    const [first, hidden, shown, last] = starts;
    const event = await createRepostedEvent(starts);
    await calendarInterface.cancelOccurrenceByDate(owner, event.id, hidden, true);
    await calendarInterface.cancelOccurrenceByDate(owner, event.id, shown, false);

    const onlyShownDateMarked = {
      occurrences: [[first.toMillis(), false], [shown.toMillis(), true], [last.toMillis(), false]],
      statuses: ['scheduled'],
    };
    const everyDateMarked = {
      occurrences: [[first.toMillis(), true], [shown.toMillis(), true], [last.toMillis(), true]],
      statuses: ['cancelled'],
    };

    for (const listing of await allPublicListings(event.id, starts)) {
      expect(listing).toEqual(onlyShownDateMarked);
    }

    await calendarInterface.cancelEvent(owner, event.id);
    for (const listing of await allPublicListings(event.id, starts)) {
      expect(listing).toEqual(everyDateMarked);
    }

    await calendarInterface.restoreEvent(owner, event.id);
    for (const listing of await allPublicListings(event.id, starts)) {
      expect(listing).toEqual(onlyShownDateMarked);
    }
  });

  it('serves the status on the event endpoint and the mark on the occurrence endpoint', async () => {
    const starts = weeklyStarts();
    const [first, hidden] = starts;
    const event = await createRepostedEvent(starts);
    await calendarInterface.cancelOccurrenceByDate(owner, event.id, hidden, true);

    const getEvent = () => request(env.app).get(`/api/public/v1/events/${event.id}`);
    const getOccurrence = (start: DateTime) =>
      request(env.app).get(`/api/public/v1/events/${event.id}/instances/${formatInstanceSlug(start)}`);

    for (const [change, status] of [['cancelEvent', 'cancelled'], ['restoreEvent', 'scheduled']] as const) {
      await calendarInterface[change](owner, event.id);

      const eventResponse = await getEvent();
      expect(eventResponse.status).toBe(200);
      expect(eventResponse.body.status).toBe(status);
      expect(eventResponse.body).not.toHaveProperty('schedules');

      const occurrence = await getOccurrence(first);
      expect(occurrence.status).toBe(200);
      expect(occurrence.body.isCancelled).toBe(status === 'cancelled');
      expect((await getOccurrence(hidden)).status).toBe(404);
    }
  });
});
