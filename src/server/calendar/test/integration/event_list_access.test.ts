import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import request from 'supertest';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';

import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import EmailInterface from '@/server/email/interface';
import { CalendarMemberEntity } from '@/server/calendar/entity/calendar_member';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';

/**
 * GET /api/v1/calendars/:calendar/events follows the edit-permission rule:
 * the calendar's owner, its editors and instance administrators get the list.
 */
describe('Calendar event list access', () => {
  const PASSWORD = 'testpassword';
  const CALENDAR_NAME = 'eventlistaccess';

  let env: TestEnvironment;
  const tokens: Record<string, string> = {};
  let eventId: string;

  // Weekly from a UTC start a few days ahead, so the fixture does not age
  const firstDate = DateTime.utc().plus({ days: 3 }).set({ hour: 18, minute: 0, second: 0, millisecond: 0 });
  const cancelledDate = firstDate.plus({ weeks: 2 });

  function getEventList(token?: string, calendarName = CALENDAR_NAME) {
    const req = request(env.app).get(`/api/v1/calendars/${calendarName}/events`);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  }

  async function createCalendar(token: string, urlName: string): Promise<string> {
    const response = await env.authPost(token, '/api/v1/calendars', { urlName });
    expect(response.status, JSON.stringify(response.body)).toBeLessThan(300);
    return response.body.id;
  }

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const configurationInterface = new ConfigurationInterface();
    const accountService = new AccountService(
      new EventEmitter(),
      configurationInterface,
      new SetupInterface(configurationInterface),
      new EmailInterface(),
    );
    const { account: owner } = await accountService._setupAccount('list-owner@pavillion.dev', PASSWORD);
    const { account: editor } = await accountService._setupAccount('list-editor@pavillion.dev', PASSWORD);
    await accountService._setupAccount('list-other@pavillion.dev', PASSWORD);
    await env.createAdminAccount('list-admin@pavillion.dev', PASSWORD);
    for (const name of ['owner', 'editor', 'other', 'admin']) {
      tokens[name] = await env.login(`list-${name}@pavillion.dev`, PASSWORD);
    }

    const calendarId = await createCalendar(tokens.owner, CALENDAR_NAME);
    await createCalendar(tokens.other, 'eventlistother');
    await CalendarMemberEntity.create({
      id: uuidv4(),
      calendar_id: calendarId,
      account_id: editor.id,
      role: 'editor',
      granted_by: owner.id,
    });

    // Last, with its cancellation in the same request: a listener still writing
    // after an event is created can collide with a later write on the single
    // SQLite connection.
    const created = await env.authPost(tokens.owner, '/api/v1/events', {
      calendarId,
      content: { en: { name: 'Weekly Supper' } },
      schedules: [
        {
          start: firstDate.toISO(),
          eventEndTime: firstDate.plus({ hours: 2 }).toISO(),
          timezone: 'UTC',
          frequency: 'weekly',
          interval: 1,
          count: 6,
        },
        { start: cancelledDate.toISO(), timezone: 'UTC', isException: true, hideFromPublic: true },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    eventId = created.body.id;
  }, 60_000);

  afterAll(async () => {
    if (env) {
      // Queue behind any write still pending on the FIFO SQLite connection
      await EventInstanceEntity.count();
      await env.cleanup();
    }
  });

  it.each(['owner', 'editor', 'admin'])('returns the events and their cancellation rows to the %s', async (name) => {
    const response = await getEventList(tokens[name]);

    expect(response.status).toBe(200);
    expect(response.body.map((event: { id: string }) => event.id)).toEqual([eventId]);
    const cancellations = response.body[0].schedules
      .filter((schedule: { isException: boolean }) => schedule.isException);
    expect(cancellations).toHaveLength(1);
    expect(DateTime.fromISO(cancellations[0].start).toMillis()).toBe(cancelledDate.toMillis());
    expect(cancellations[0].hideFromPublic).toBe(true);
  });

  it('answers 403 to an account with no role on the calendar', async () => {
    const response = await getEventList(tokens.other);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      error: 'Insufficient permissions to modify this calendar',
      errorName: 'InsufficientCalendarPermissionsError',
    });
  });

  it('answers 404 for an unknown calendar', async () => {
    const response = await getEventList(tokens.other, 'nosuchcalendar');

    expect(response.status).toBe(404);
    expect(response.body.errorName).toBe('CalendarNotFoundError');
  });

  it('answers 401 without a token', async () => {
    const response = await getEventList();

    expect(response.status).toBe(401);
  });
});
