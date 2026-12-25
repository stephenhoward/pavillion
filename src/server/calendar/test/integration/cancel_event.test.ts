import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import request from 'supertest';
import { DateTime } from 'luxon';
import { Op } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import AccountService from '@/server/accounts/service/account';
import { ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import { CalendarMemberEntity } from '@/server/calendar/entity/calendar_member';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventRepostEntity } from '@/server/calendar/entity/event_repost';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';

/**
 * Integration tests for the whole-event cancel / restore endpoints:
 *   - POST /api/v1/events/:eventId/cancel
 *   - DELETE /api/v1/events/:eventId/cancel
 */
describe('Cancel / Restore Event API (whole event)', () => {
  type Method = 'post' | 'delete';

  const NOT_FOUND = { error: 'Event not found', errorName: 'NotFoundError' };

  let env: TestEnvironment;
  let ownerToken: string;
  let editorToken: string;
  let strangerToken: string;
  let editor: Account;
  let remoteMember: Account;
  let remoteMemberToken: string;
  let ownerCalendarId: string;
  let strangerCalendarId: string;
  let eventId: string;

  async function createCalendar(token: string, urlName: string): Promise<string> {
    const response = await env.authPost(token, '/api/v1/calendars', { urlName, languages: 'en' });
    expect(response.status).toBe(200);
    return response.body.id;
  }

  function changeStatus(method: Method, id: string, token?: string) {
    const pending = request(env.app)[method](`/api/v1/events/${id}/cancel`);
    return token ? pending.set('Authorization', `Bearer ${token}`) : pending;
  }

  async function storedStatus(id: string): Promise<string> {
    return (await EventEntity.findByPk(id))!.status;
  }

  /** A copy of an event that belongs to the remote calendar `actorUri`. */
  async function createRemoteEvent(actorUri: string): Promise<string> {
    const id = uuidv4();
    const url = `${actorUri}/events/${id}`;
    await EventEntity.create({ id, calendar_id: null, event_source_url: url });
    await EventObjectEntity.create({ event_id: id, ap_id: url, attributed_to: actorUri });
    return id;
  }

  /** Both routes answer the same 404, from the status each would change. */
  async function expectNotFound(token: string, id: string) {
    for (const [method, before] of [['post', 'scheduled'], ['delete', 'cancelled']] as const) {
      await EventEntity.update({ status: before }, { where: { id } });
      const response = await changeStatus(method, id, token);
      expect(response.status).toBe(404);
      expect(response.body).toEqual(NOT_FOUND);
      expect(await storedStatus(id)).toBe(before);
    }
  }

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const accountService = new AccountService(new EventEmitter(), new ConfigurationInterface(), new SetupInterface());
    await accountService._setupAccount('owner-cancel@pavillion.dev', 'testpassword');
    editor = (await accountService._setupAccount('editor-cancel@pavillion.dev', 'testpassword')).account;
    await accountService._setupAccount('stranger-cancel@pavillion.dev', 'testpassword');
    remoteMember = (await accountService._setupAccount('remote-member-cancel@pavillion.dev', 'testpassword')).account;
    ownerToken = await env.login('owner-cancel@pavillion.dev', 'testpassword');
    editorToken = await env.login('editor-cancel@pavillion.dev', 'testpassword');
    strangerToken = await env.login('stranger-cancel@pavillion.dev', 'testpassword');
    remoteMemberToken = await env.login('remote-member-cancel@pavillion.dev', 'testpassword');

    ownerCalendarId = await createCalendar(ownerToken, 'ownercancel');
    strangerCalendarId = await createCalendar(strangerToken, 'strangercancel');
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(async () => {
    const start = DateTime.now().plus({ days: 10 }).set({ hour: 14, minute: 0, second: 0, millisecond: 0 });
    const response = await env.authPost(ownerToken, '/api/v1/events', {
      calendarId: ownerCalendarId,
      content: { en: { name: 'Street Fair', description: 'All day' } },
      schedules: [{
        start: start.toISO({ includeOffset: false }),
        eventEndTime: start.plus({ hours: 1 }).toISO({ includeOffset: false }),
      }],
    });
    expect(response.status).toBe(201);
    eventId = response.body.id;

    // POST /events returns before the eventCreated listeners finish. One opens
    // a transaction, which would collide with the cancel's own on the single
    // SQLite connection; it has committed once the event's outbox row exists.
    await waitFor(
      () => ActivityPubOutboxMessageEntity.findOne({ where: { id: { [Op.like]: `%${eventId}%` } } }),
      { timeoutMs: 8000 },
    );
  });

  it('cancels and restores for the owner, returning the event each time', async () => {
    for (const [method, status] of [['post', 'cancelled'], ['delete', 'scheduled']] as const) {
      const response = await changeStatus(method, eventId, ownerToken);

      expect(response.status).toBe(200);
      expect(response.body.id).toBe(eventId);
      expect(response.body.status).toBe(status);
      expect(response.body.content.en.name).toBe('Street Fair');
      expect(response.body.schedules).toHaveLength(1);
      expect(await storedStatus(eventId)).toBe(status);
    }
  });

  it('answers a repeat with the unchanged event', async () => {
    await changeStatus('post', eventId, ownerToken);
    const response = await changeStatus('post', eventId, ownerToken);

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('cancelled');
  });

  it('allows an editor who is not the owner, and refuses them once removed', async () => {
    // Written directly: granting or revoking over the API starts a notification
    // transaction nothing awaits, the same collision beforeEach waits out.
    const membership = await CalendarMemberEntity.create({
      calendar_id: ownerCalendarId,
      account_id: editor.id,
      role: 'editor',
    });

    const cancelled = await changeStatus('post', eventId, editorToken);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
    const restored = await changeStatus('delete', eventId, editorToken);
    expect(restored.status).toBe(200);
    expect(restored.body.status).toBe('scheduled');

    await membership.destroy();
    await expectNotFound(editorToken, eventId);
  });

  it('answers 404 to an account that cannot edit the calendar', async () => {
    await expectNotFound(strangerToken, eventId);
  });

  it('answers 404 to an editor of a calendar that only reposts the event', async () => {
    await EventRepostEntity.create({ event_id: eventId, calendar_id: strangerCalendarId });
    await expectNotFound(strangerToken, eventId);
  });

  it('answers 404 to an account whose only membership is of the remote calendar the event belongs to', async () => {
    const actorUri = 'https://remote.example/calendars/fair';
    const remoteCalendar = await CalendarActorEntity.create({
      id: uuidv4(),
      actor_type: 'remote',
      calendar_id: null,
      actor_uri: actorUri,
    });
    await CalendarMemberEntity.create({
      calendar_actor_id: remoteCalendar.id,
      account_id: remoteMember.id,
      role: 'editor',
    });
    const remoteEventId = await createRemoteEvent(actorUri);

    // The refusals below mean something only while this is the one membership.
    const memberships = await CalendarMemberEntity.findAll({ where: { account_id: remoteMember.id } });
    expect(memberships.map(m => [m.calendar_id ?? null, m.calendar_actor_id])).toEqual([[null, remoteCalendar.id]]);

    await expectNotFound(remoteMemberToken, remoteEventId);
    // It opens no local event either.
    await expectNotFound(remoteMemberToken, eventId);
  });

  it('answers 404 for a remote event to an editor of a calendar that reposts it', async () => {
    const remoteEventId = await createRemoteEvent('https://remote.example/calendars/market');
    await EventRepostEntity.create({ event_id: remoteEventId, calendar_id: strangerCalendarId });

    await expectNotFound(strangerToken, remoteEventId);
  });

  describe.each<Method>(['post', 'delete'])('%s request errors', (method) => {
    it('answers 404 for an unknown id', async () => {
      const response = await changeStatus(method, uuidv4(), ownerToken);
      expect(response.status).toBe(404);
      expect(response.body).toEqual(NOT_FOUND);
    });

    it('answers 400 for an invalid id', async () => {
      const response = await changeStatus(method, 'not-a-uuid', ownerToken);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'invalid UUID format in event ID',
        errorName: 'ValidationError',
      });
    });

    it('refuses a logged-out request', async () => {
      const before = method === 'post' ? 'scheduled' : 'cancelled';
      await EventEntity.update({ status: before }, { where: { id: eventId } });

      const response = await changeStatus(method, eventId);

      expect(response.status).toBe(401);
      expect(await storedStatus(eventId)).toBe(before);
    });
  });
});
