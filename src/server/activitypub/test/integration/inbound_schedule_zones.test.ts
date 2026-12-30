import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from 'events';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent, CalendarEventSchedule } from '@/common/model/events';
import CalendarInterface from '@/server/calendar/interface';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { EventObject } from '@/server/activitypub/model/object/event';
import { silentLifecycleRecorder } from '@/server/calendar/test/helpers/lifecycle-recorder';

/**
 * Inbound ActivityPub events whose `pavillion:schedules` carry more than one
 * zone are stored in one zone, the base schedule's (DEC-023 rule 6), at the
 * instants the peer sent. Exclusion rows are UTC instants and stay as sent.
 *
 * Path exercised, as the inbox drives a calendar-actor Create(Event) (no
 * calendarId on the stored event) and Update(Event):
 *
 *   AP Event payload
 *     -- EventObject.parseInboundEvent(apObject, { actorUri }) --> eventParams
 *     -- calendarInterface.addRemoteEvent / updateRemoteEvent --> stored rows
 *     -- getEventById --> CalendarEvent with schedules
 */
describe('Inbound mixed-zone schedules are stored in the base zone (integration)', () => {
  const ORIGIN = 'https://origin.example';
  const ACTOR = `${ORIGIN}/calendars/owner`;
  const BASE_ZONE = 'America/New_York';

  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let testAccount: Account;
  let receiverCalendar: Calendar;
  let eventBus: EventEmitter;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);

    calendarInterface.setActivityPubInterface({
      ...silentLifecycleRecorder,
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
    } as any);

    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    const info = await accountService._setupAccount('ap-inboundzones@pavillion.dev', 'testpassword');
    testAccount = info.account;
    receiverCalendar = await calendarInterface.createCalendar(testAccount, 'apinboundzones');
  });

  afterAll(async () => {
    if (eventBus) {
      eventBus.removeAllListeners();
    }
    await env.cleanup();
  });

  /** Base schedule: weekly from 2030-04-01 09:00 New York (13:00Z), four times. */
  function weeklyNewYorkSchedule(id?: string): Record<string, any> {
    return {
      ...(id ? { id } : {}),
      start: '2030-04-01T09:00:00-04:00',
      eventEndTime: '2030-04-01T10:00:00-04:00',
      timezone: BASE_ZONE,
      frequency: 'weekly',
      interval: 1,
      count: 4,
      isException: false,
    };
  }

  /** A later one-off schedule the peer expressed in Berlin. */
  function berlinSchedule(start: string, end: string, id?: string): Record<string, any> {
    return {
      ...(id ? { id } : {}),
      start,
      end,
      eventEndTime: end,
      timezone: 'Europe/Berlin',
      isException: false,
    };
  }

  /** Cancels the 2030-04-08 occurrence of the base schedule, as a UTC instant. */
  function exclusionRow(): Record<string, any> {
    return {
      start: '2030-04-08T13:00:00Z',
      timezone: 'UTC',
      isException: true,
    };
  }

  function makePayload(slug: string, schedules: Record<string, any>[]): Record<string, any> {
    return {
      type: 'Event',
      id: `${ACTOR}/events/${slug}`,
      attributedTo: ACTOR,
      name: 'Mixed Zone Event',
      'pavillion:content': {
        en: { name: 'Mixed Zone Event', description: '' },
      },
      'pavillion:schedules': schedules,
    };
  }

  function utc(dt: CalendarEventSchedule['startDate']): string | undefined {
    return dt?.toUTC().toISO() ?? undefined;
  }

  function positives(event: CalendarEvent): CalendarEventSchedule[] {
    return event.schedules.filter(s => !s.isExclusion);
  }

  function positiveStartingAt(event: CalendarEvent, isoUtc: string): CalendarEventSchedule {
    const match = positives(event).find(s => utc(s.startDate) === isoUtc);
    expect(match, `positive schedule starting at ${isoUtc}`).toBeDefined();
    return match!;
  }

  function expectExclusionUntouched(event: CalendarEvent): void {
    const exclusions = event.schedules.filter(s => s.isExclusion);
    expect(exclusions).toHaveLength(1);
    expect(exclusions[0].startDate!.zoneName).toBe('UTC');
    expect(utc(exclusions[0].startDate)).toBe('2030-04-08T13:00:00.000Z');
  }

  async function createRemote(slug: string, schedules: Record<string, any>[]): Promise<string> {
    const parsed = EventObject.parseInboundEvent(makePayload(slug, schedules), { actorUri: ACTOR });
    const storedEventId = uuidv4();
    await calendarInterface.addRemoteEvent(receiverCalendar, {
      ...parsed,
      id: storedEventId,
      calendarId: null,
    });
    return storedEventId;
  }

  async function updateRemote(eventId: string, slug: string, schedules: Record<string, any>[]): Promise<CalendarEvent> {
    const parsed = EventObject.parseInboundEvent(makePayload(slug, schedules), { actorUri: ACTOR });
    await calendarInterface.updateRemoteEvent(receiverCalendar, { ...parsed, id: eventId });
    return calendarInterface.getEventById(eventId);
  }

  it('stores a Create(Event) with two-zone schedules in the base zone at unchanged instants', async () => {
    const eventId = await createRemote('mixed-create', [
      berlinSchedule('2030-04-20T18:00:00+02:00', '2030-04-20T20:00:00+02:00'),
      exclusionRow(),
      weeklyNewYorkSchedule(),
    ]);

    const stored = await calendarInterface.getEventById(eventId);
    expect(positives(stored)).toHaveLength(2);
    for (const schedule of positives(stored)) {
      expect(schedule.startDate!.zoneName).toBe(BASE_ZONE);
    }

    const base = positiveStartingAt(stored, '2030-04-01T13:00:00.000Z');
    expect(utc(base.eventEndTime)).toBe('2030-04-01T14:00:00.000Z');

    const moved = positiveStartingAt(stored, '2030-04-20T16:00:00.000Z');
    expect(moved.eventEndTime!.zoneName).toBe(BASE_ZONE);
    expect(utc(moved.eventEndTime)).toBe('2030-04-20T18:00:00.000Z');
    expect(utc(moved.endDate)).toBe('2030-04-20T18:00:00.000Z');

    expectExclusionUntouched(stored);
  });

  it('stores an Update(Event) whose schedules carry no ids in the base zone at unchanged instants', async () => {
    const eventId = await createRemote('mixed-update-no-ids', [weeklyNewYorkSchedule()]);

    // Schedules without ids replace the stored rows outright.
    const stored = await updateRemote(eventId, 'mixed-update-no-ids', [
      weeklyNewYorkSchedule(),
      berlinSchedule('2030-04-27T11:30:00+02:00', '2030-04-27T12:30:00+02:00'),
      exclusionRow(),
    ]);

    expect(positives(stored)).toHaveLength(2);
    for (const schedule of positives(stored)) {
      expect(schedule.startDate!.zoneName).toBe(BASE_ZONE);
    }
    positiveStartingAt(stored, '2030-04-01T13:00:00.000Z');
    const moved = positiveStartingAt(stored, '2030-04-27T09:30:00.000Z');
    expect(utc(moved.eventEndTime)).toBe('2030-04-27T10:30:00.000Z');

    expectExclusionUntouched(stored);
  });

  it('stores a remote editor\'s Update(Event) that names stored schedule ids in the base zone at unchanged instants', async () => {
    // An event this instance owns: the only kind whose stored rows an inbound
    // Update names by id.
    const { id: eventId } = await calendarInterface.createEvent(testAccount, {
      calendarId: receiverCalendar.id,
      content: { en: { name: 'Mixed Zone Event', description: '' } },
      schedules: [
        weeklyNewYorkSchedule(),
        berlinSchedule('2030-04-20T18:00:00+02:00', '2030-04-20T20:00:00+02:00'),
      ],
    });
    const created = await calendarInterface.getEventById(eventId);
    const baseId = positiveStartingAt(created, '2030-04-01T13:00:00.000Z').id;
    const otherId = positiveStartingAt(created, '2030-04-20T16:00:00.000Z').id;

    const stored = await updateRemote(eventId, 'mixed-update-ids', [
      weeklyNewYorkSchedule(baseId),
      berlinSchedule('2030-04-21T08:00:00+02:00', '2030-04-21T09:00:00+02:00', otherId),
      exclusionRow(),
    ]);

    expect(positives(stored)).toHaveLength(2);
    for (const schedule of positives(stored)) {
      expect(schedule.startDate!.zoneName).toBe(BASE_ZONE);
    }
    expect(positiveStartingAt(stored, '2030-04-01T13:00:00.000Z').id).toBe(baseId);
    const moved = positiveStartingAt(stored, '2030-04-21T06:00:00.000Z');
    expect(moved.id).toBe(otherId);
    expect(moved.eventEndTime!.zoneName).toBe(BASE_ZONE);
    expect(utc(moved.eventEndTime)).toBe('2030-04-21T07:00:00.000Z');
    expect(utc(moved.endDate)).toBe('2030-04-21T07:00:00.000Z');

    expectExclusionUntouched(stored);
  });
});
