import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import request from 'supertest';
import { Op } from 'sequelize';

import { Calendar } from '@/common/model/calendar';
import { EVENT_AUDIENCE_VALUES, EventAudience } from '@/common/model/events';
import AccountService from '@/server/accounts/service/account';
import AccountsInterface from '@/server/accounts/interface';
import { ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import CalendarInterface from '@/server/calendar/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { EventEntity } from '@/server/calendar/entity/event';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * Who can attend an event, and the calendar's default for its new events,
 * driven through the real owner routes.
 */
describe('Event audience — HTTP API (integration)', () => {
  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let calendar: Calendar;
  let ownerKey: string;
  let editorKey: string;

  const password = 'testpassword';
  // Each case is wrapped, so it.each passes ['open'] as an array and not its element.
  const invalidValues = [['not_public'], ['OPEN'], [''], [null], [1], [true], [['open']], [{ audience: 'open' }]];

  const patchSettings = (authKey: string, body: Record<string, unknown>) =>
    request(env.app)
      .patch(`/api/v1/calendars/${calendar.id}/settings`)
      .set('Authorization', 'Bearer ' + authKey)
      .send(body);

  const postEvent = (body: Record<string, unknown> = {}) => env.authPost(ownerKey, '/api/v1/events', {
    calendarId: calendar.id,
    content: { en: { name: 'Staff meeting', description: 'Monthly' } },
    ...body,
  });

  const createEvent = async (audience: EventAudience): Promise<string> => {
    const response = await postEvent({ audience });
    expect(response.status).toBe(201);
    const eventId: string = response.body.id;

    // POST /events returns before the ActivityPub eventCreated handler is done.
    // It opens a transaction, which would collide with the one an update opens
    // on the single SQLite connection. Its last writes are the outbox rows for
    // the Event and its Note, so it is finished once both are delivered.
    await waitFor(async () => await ActivityPubOutboxMessageEntity.count({
      where: { id: { [Op.like]: `%${eventId}%` }, processed_time: { [Op.ne]: null } },
    }) === 2, { timeoutMs: 8000 });

    return eventId;
  };

  const setDefault = (audience: EventAudience) =>
    CalendarEntity.update({ default_event_audience: audience }, { where: { id: calendar.id } });

  const storedAudience = async (eventId: string) => (await EventEntity.findByPk(eventId))!.audience;
  const storedDefault = async () => (await CalendarEntity.findByPk(calendar.id))!.default_event_audience;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const accountsInterface = new AccountsInterface(eventBus, configurationInterface, setupInterface);
    const calendarInterface = new CalendarInterface(eventBus, accountsInterface, configurationInterface);
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    const { account: owner } = await accountService._setupAccount('audience-owner@pavillion.dev', password);
    await accountService._setupAccount('audience-editor@pavillion.dev', password);
    calendar = await calendarInterface.createCalendar(owner, 'audiencecalendar');
    await calendarInterface.grantEditAccessByEmail(owner, calendar.id, 'audience-editor@pavillion.dev');

    ownerKey = await env.login('audience-owner@pavillion.dev', password);
    editorKey = await env.login('audience-editor@pavillion.dev', password);
  });

  beforeEach(async () => {
    await setDefault('open');
  });

  afterAll(async () => {
    eventBus?.removeAllListeners();
    await env.cleanup();
  });

  describe('POST /events', () => {
    it.each(EVENT_AUDIENCE_VALUES)('stores the calendar default %s when the request has no audience', async (audience) => {
      await setDefault(audience);

      const response = await postEvent();

      expect(response.status).toBe(201);
      expect(response.body.audience).toBe(audience);
      expect(await storedAudience(response.body.id)).toBe(audience);
    });

    it.each([
      ['open', 'not_open'],
      ['not_open', 'open'],
    ] as const)('stores %s over a calendar default of %s', async (audience, calendarDefault) => {
      await setDefault(calendarDefault);

      const response = await postEvent({ audience });

      expect(response.status).toBe(201);
      expect(response.body.audience).toBe(audience);
      expect(await storedAudience(response.body.id)).toBe(audience);
    });

    it.each(invalidValues)('refuses %j with 400 and writes no event', async (audience) => {
      const before = await EventEntity.count();

      const response = await postEvent({ audience });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      expect(response.body.fields.audience).toEqual(['invalid']);
      expect(await EventEntity.count()).toBe(before);
    });
  });

  describe('PUT /events/:id', () => {
    it('leaves the audience alone when the request has none, whatever the calendar default', async () => {
      const eventId = await createEvent('not_open');

      const response = await env.authPut(ownerKey, `/api/v1/events/${eventId}`, {
        content: { en: { name: 'Renamed', description: 'Monthly' } },
      });

      expect(response.status).toBe(200);
      expect(response.body.audience).toBe('not_open');
      expect(await storedAudience(eventId)).toBe('not_open');
    });

    it.each([
      ['open', 'not_open'],
      ['not_open', 'open'],
    ] as const)('changes %s to %s, and the owner reads it back', async (from, to) => {
      const eventId = await createEvent(from);

      const response = await env.authPut(ownerKey, `/api/v1/events/${eventId}`, { audience: to });

      expect(response.status).toBe(200);
      expect(response.body.audience).toBe(to);
      expect(await storedAudience(eventId)).toBe(to);

      const reloaded = await env.authGet(ownerKey, `/api/v1/events/${eventId}`);
      expect(reloaded.body.audience).toBe(to);
    });

    it.each(invalidValues)('refuses %j with 400 and changes nothing', async (audience) => {
      const eventId = await createEvent('not_open');

      const response = await env.authPut(ownerKey, `/api/v1/events/${eventId}`, {
        audience,
        content: { en: { name: 'Renamed', description: 'Monthly' } },
      });

      expect(response.status).toBe(400);
      expect(response.body.fields.audience).toEqual(['invalid']);
      const reloaded = await env.authGet(ownerKey, `/api/v1/events/${eventId}`);
      expect(reloaded.body.audience).toBe('not_open');
      expect(reloaded.body.content.en.name).toBe('Staff meeting');
    });
  });

  describe('PATCH /calendars/:calendarId/settings', () => {
    it('saves the default, returns it to the owner, and leaves existing events alone', async () => {
      const openEvent = await createEvent('open');

      const response = await patchSettings(ownerKey, { defaultEventAudience: 'not_open' });

      expect(response.status).toBe(200);
      expect(response.body.defaultEventAudience).toBe('not_open');
      expect(await storedDefault()).toBe('not_open');
      expect(await storedAudience(openEvent)).toBe('open');

      const mine = await env.authGet(ownerKey, '/api/v1/calendars');
      expect(mine.body.find((c: { id: string }) => c.id === calendar.id).defaultEventAudience).toBe('not_open');
    });

    it('sets the default back to open', async () => {
      await setDefault('not_open');

      const response = await patchSettings(ownerKey, { defaultEventAudience: 'open' });

      expect(response.status).toBe(200);
      expect(await storedDefault()).toBe('open');
    });

    it('leaves the default alone when a save does not carry it', async () => {
      await setDefault('not_open');

      const response = await patchSettings(ownerKey, { listed: true });

      expect(response.status).toBe(200);
      expect(response.body.defaultEventAudience).toBe('not_open');
      expect(await storedDefault()).toBe('not_open');
    });

    it.each(invalidValues)('refuses %j with 400 and saves none of the request', async (defaultEventAudience) => {
      await setDefault('not_open');

      const response = await patchSettings(ownerKey, { listed: false, defaultEventAudience });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      expect(response.body.fields.defaultEventAudience).toEqual(['invalid']);
      expect(await storedDefault()).toBe('not_open');
      expect((await CalendarEntity.findByPk(calendar.id))!.listed).toBe(true);
    });

    it('refuses an editor who is not the owner with 403', async () => {
      const response = await patchSettings(editorKey, { defaultEventAudience: 'not_open' });

      expect(response.status).toBe(403);
      expect(response.body.errorName).toBe('CalendarEditorPermissionError');
      expect(await storedDefault()).toBe('open');
    });
  });
});
