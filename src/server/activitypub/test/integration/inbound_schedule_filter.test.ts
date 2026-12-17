import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from 'events';

import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import CalendarInterface from '@/server/calendar/interface';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { EventObject } from '@/server/activitypub/model/object/event';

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
 * Inbound ActivityPub events are stored without recurring exclusions and
 * without recurring schedules that start before 1900; everything else in the
 * event is stored as sent.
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

  function expectOneWarning(eventId: string, recurringExclusions: number, ancientStarts: number): void {
    const warnings = calendarWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toEqual({ eventId, recurringExclusions, ancientStarts });

    const serialized = JSON.stringify(warnings);
    for (const text of [ORIGIN, 'Garden Party', 'Harvest Supper', 'Bring a chair', 'Riverside Hall', '1000-01-01', '2030-04', 'Asia/Tokyo', 'monthly', 'daily']) {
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

  it('logs no warning when every schedule is kept', async () => {
    const id = await createRemote('filter-none', [weekly(), singleDateExclusion()]);
    await updateRemote(id, 'filter-none', 'Harvest Supper', [weekly(), singleDateExclusion()]);

    expectOnlyWeeklyAndCancellation(await calendarInterface.getEventById(id));
    expect(calendarWarnings()).toHaveLength(0);
  });
});
