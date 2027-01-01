import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import CalendarInterface from '@/server/calendar/interface';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';

/**
 * A schedule whose count and interval are sent as digit text gives the same
 * dates as one sent with numbers, on the dates built from the event each write
 * returns.
 */
describe('Schedules with count and interval sent as text (integration)', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let account: Account;
  let calendar: Calendar;

  const start = DateTime.utc().plus({ days: 10 }).startOf('day').set({ hour: 9 });

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
      getEventSourceActors: async () => new Map(),
    } as never);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const info = await accountService._setupAccount('textrepeats@pavillion.dev', 'testpassword');
    account = info.account;
    calendar = await calendarInterface.createCalendar(account, 'textrepeats');
  });

  afterAll(async () => {
    await env.cleanup();
  });

  /** A daily schedule as a client or peer sends it. */
  function daily(interval: number | string, count: number | string): Record<string, any> {
    return {
      start: start.toISO(),
      eventEndTime: start.plus({ hours: 1 }).toISO(),
      timezone: 'UTC',
      frequency: 'daily',
      interval,
      count,
    };
  }

  function content(name: string) {
    return { en: { name, description: '' } };
  }

  /** Builds the dates from the event as a write returned it, without rereading its schedules. */
  async function builtStarts(event: CalendarEvent): Promise<string[]> {
    await calendarInterface.buildEventInstances(event);
    const instances = await EventInstanceEntity.findAll({ where: { event_id: event.id }, order: [['start_time', 'ASC']] });
    return instances.map(i => i.start_time.toISOString());
  }

  /** Three dates, two days apart. */
  const expected = [0, 2, 4].map(days => start.plus({ days }).toJSDate().toISOString());

  describe.each([
    ['numbers', 2, 3],
    ['text', '2', '3'],
  ])('sent as %s', (_label, interval, count) => {
    it('on an author\'s create', async () => {
      const event = await calendarInterface.createEvent(account, {
        calendarId: calendar.id,
        content: content('Created'),
        schedules: [daily(interval, count)],
      });

      expect(await builtStarts(event)).toEqual(expected);
    });

    it('on an author\'s update', async () => {
      const created = await calendarInterface.createEvent(account, {
        calendarId: calendar.id,
        content: content('Updated'),
        schedules: [daily(1, 1)],
      });

      const event = await calendarInterface.updateEvent(account, created.id, {
        schedules: [{ ...daily(interval, count), id: created.schedules[0].id }],
      });

      expect(await builtStarts(event)).toEqual(expected);
    });

    it('on an inbound event\'s create', async () => {
      const event = await calendarInterface.addRemoteEvent(calendar, {
        id: uuidv4(),
        content: content('Inbound'),
        schedules: [daily(interval, count)],
      });

      expect(await builtStarts(event)).toEqual(expected);
    });

    it('on an inbound update of a remote copy', async () => {
      const id = uuidv4();
      await calendarInterface.addRemoteEvent(calendar, { id, content: content('Copy'), schedules: [daily(1, 1)] });

      const event = await calendarInterface.updateRemoteEvent(calendar, { id, schedules: [daily(interval, count)] });

      expect(await builtStarts(event)).toEqual(expected);
    });

    it('on an inbound update of an event owned here', async () => {
      const created = await calendarInterface.createEvent(account, {
        calendarId: calendar.id,
        content: content('Owned'),
        schedules: [daily(1, 1)],
      });

      const event = await calendarInterface.updateRemoteEvent(calendar, {
        id: created.id,
        schedules: [{ ...daily(interval, count), id: created.schedules[0].id }],
      });

      expect(await builtStarts(event)).toEqual(expected);
    });
  });
});
