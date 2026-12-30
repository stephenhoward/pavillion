/**
 * What an event sends to other servers, by audience.
 *
 * One event goes through create, update and delete on a source calendar with a
 * remote follower and a same-instance follower that auto-reposts originals,
 * not-open ones included. Both calendars' audience settings are at their
 * non-default values, so a setting that leaked into an activity would show.
 *
 * Golden gate, for an ordinary (open) event: every activity stored in the two
 * calendars' outboxes must equal fixtures/event-audience-open-golden.json
 * exactly, once the audience label and its context prefix are removed.
 *
 * Do not regenerate the fixture to make a change pass, unless that change means
 * to alter what an open event sends. Then regenerate it in its own commit and
 * say so there.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import sinon from 'sinon';
import axios from 'axios';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import type { EventAudience } from '@/common/model/events';
import CalendarInterface from '@/server/calendar/interface';
import EventService from '@/server/calendar/service/events';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { EventScheduleEntity } from '@/server/calendar/entity/event';
import { LocationEntity, LocationContentEntity } from '@/server/calendar/entity/location';
import AccountsInterface from '@/server/accounts/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import EmailInterface from '@/server/email/interface';
import ActivityPubInterface from '@/server/activitypub/interface';
import ActivityPubEventHandlers from '@/server/activitypub/events';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import CalendarActorService from '@/server/activitypub/service/calendar_actor';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import {
  FollowingCalendarEntity,
  FollowerCalendarEntity,
  ActivityPubInboxMessageEntity,
  ActivityPubOutboxMessageEntity,
} from '@/server/activitypub/entity/activitypub';
import openEventGolden from '@/server/activitypub/test/fixtures/event-audience-open-golden.json';

const OPEN_EVENT_ID = '11111111-1111-4111-8111-111111111111';
const NOT_OPEN_EVENT_ID = '33333333-3333-4333-8333-333333333333';
const REPOSTED_NOT_OPEN_EVENT_ID = '44444444-4444-4444-8444-444444444444';
const LOCATION_ID = '22222222-2222-4222-8222-222222222222';

const CREATED_AT = new Date('2026-04-01T09:00:00.000Z');
const UPDATED_AT = new Date('2026-04-02T10:00:00.000Z');
const DELETED_AT = new Date('2026-04-03T11:00:00.000Z');

const REMOTE_ACTOR_URI = 'https://remote.example/calendars/d';
const REMOTE_INBOX_URL = `${REMOTE_ACTOR_URI}/inbox`;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The source's activities over one create, update and delete. */
const SOURCE_LABELS = [
  'Create(Event)', 'Create(Note)', 'Delete(Event)', 'Delete(Note)', 'Update(Event)', 'Update(Note)',
];

/** Dispatch rounds settle() allows; a lifecycle step needs only a few. */
const MAX_SETTLE_ROUNDS = 50;

type StoredActivity = Record<string, any>;

/**
 * Replaces the two kinds of id that are random at their source: the uuid that
 * ends an Update's or an Announce's activity id, and each schedule's id. A
 * missing or malformed schedule id is left as it is, so the golden catches it.
 * Nothing else in the activity is touched.
 */
function pinRandomIds(message: StoredActivity): StoredActivity {
  const pinned = structuredClone(message);
  pinned.id = pinned.id.replace(/\/(updates|shares)\/[0-9a-f-]{36}$/, '/$1/{uuid}');
  for (const schedule of pinned.object['pavillion:schedules'] ?? []) {
    if (UUID.test(schedule.id)) {
      schedule.id = '{schedule-id}';
    }
  }
  return pinned;
}

/** Names an activity by its type and the kind of object it carries, e.g. `Update(Note)`. */
function activityLabel(message: StoredActivity): string {
  // Delete and Announce carry only the object's IRI; a Note's ends in /note.
  const objectType = typeof message.object === 'string'
    ? (message.object.endsWith('/note') ? 'Note' : 'Event')
    : message.object.type;
  return `${message.type}(${objectType})`;
}

/**
 * Removes the audience label and the context prefix it needs: the only
 * additions to an open event's activities since the golden was recorded.
 */
function withoutAudienceLabel(message: StoredActivity): StoredActivity {
  const stripped = structuredClone(message);
  for (const term of stripped['@context']) {
    if (typeof term === 'object') {
      delete term.sc;
    }
  }
  if (typeof stripped.object === 'object') {
    delete stripped.object['sc:audience'];
  }
  return stripped;
}

/** A calendar's outbox rows as sorted [label, row] pairs, so a duplicate or extra row shows. */
async function storedOutbox(calendar: Calendar): Promise<[string, ActivityPubOutboxMessageEntity][]> {
  const rows = await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: calendar.id } });
  return rows
    .map((row): [string, ActivityPubOutboxMessageEntity] => [activityLabel(row.message as StoredActivity), row])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Outbox pairs as a label-to-activity map in the golden's form. */
function goldenForm(outbox: [string, ActivityPubOutboxMessageEntity][]): Record<string, StoredActivity> {
  return Object.fromEntries(outbox.map(([label, row]) => [
    label, withoutAudienceLabel(pinRandomIds(row.message as StoredActivity)),
  ]));
}

/**
 * Activities keyed by id, in the JSON form a peer receives. A Create's own
 * `published` is left out: delivery drops it, because CreateActivity.fromObject
 * does not read it back from the stored row.
 */
function peerForm(activities: StoredActivity[]): Record<string, StoredActivity> {
  return Object.fromEntries(activities.map((activity) => {
    const body = JSON.parse(JSON.stringify(activity));
    if (body.type === 'Create') {
      delete body.published;
    }
    return [body.id, body];
  }));
}

describe('Outbound activities of an event, by audience', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let handlers: ActivityPubEventHandlers;
  let account: Account;
  let source: Calendar;
  let follower: Calendar;
  let axiosPostStub: sinon.SinonStub;
  const sandbox = sinon.createSandbox();

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    await configurationInterface.setSetting('registrationMode', 'open');
    const emailInterface = new EmailInterface();
    const accountsInterface = new AccountsInterface(
      eventBus, configurationInterface, new SetupInterface(configurationInterface), emailInterface,
    );
    calendarInterface = new CalendarInterface(eventBus, accountsInterface, emailInterface);
    const apInterface = new ActivityPubInterface(eventBus, calendarInterface, accountsInterface);
    calendarInterface.setActivityPubInterface(apInterface);

    account = await accountsInterface.registerNewAccount('open-golden-source@pavillion.dev') as Account;
    source = await calendarInterface.createCalendar(account, 'opengoldensource');
    const followerAccount = await accountsInterface.registerNewAccount('open-golden-follower@pavillion.dev') as Account;
    follower = await calendarInterface.createCalendar(followerAccount, 'opengoldenfollower');

    const sourceActor = await CalendarActorEntity.create({
      id: uuidv4(),
      actor_type: 'local',
      calendar_id: source.id,
      actor_uri: ActivityPubActor.actorUrl(source),
    });
    const followerActor = await CalendarActorEntity.create({
      id: uuidv4(),
      actor_type: 'local',
      calendar_id: follower.id,
      actor_uri: ActivityPubActor.actorUrl(follower),
    });
    const remoteActor = await CalendarActorEntity.create({
      id: uuidv4(),
      actor_type: 'remote',
      calendar_id: null,
      actor_uri: REMOTE_ACTOR_URI,
      inbox_url: REMOTE_INBOX_URL,
      remote_domain: 'remote.example',
    });

    await FollowingCalendarEntity.create({
      id: uuidv4(),
      calendar_actor_id: sourceActor.id,
      calendar_id: follower.id,
      auto_repost_originals: true,
      auto_repost_reposts: false,
      auto_repost_not_open: true,
    });
    await CalendarEntity.update(
      { default_event_audience: 'not_open' },
      { where: { id: [source.id, follower.id] } },
    );
    for (const actor of [followerActor, remoteActor]) {
      await FollowerCalendarEntity.create({
        id: uuidv4(),
        calendar_actor_id: actor.id,
        calendar_id: source.id,
      });
    }

    await LocationEntity.create({
      id: LOCATION_ID,
      calendar_id: source.id,
      name: 'Riverside Hall',
      address: '12 Mill Lane',
      city: 'Portland',
      state: 'OR',
      postal_code: '97201',
      country: 'US',
    });
    await LocationContentEntity.create({
      id: uuidv4(),
      location_id: LOCATION_ID,
      language: 'en',
      accessibility_info: 'Step-free entrance on Mill Lane',
    });

    // Installed after the calendars exist, so calendar.created does not make a
    // second actor row for them.
    handlers = new ActivityPubEventHandlers(apInterface, calendarInterface, { publishJob: async () => {} } as any);
    handlers.install(eventBus);
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(async () => {
    await ActivityPubOutboxMessageEntity.destroy({ where: {} });
    await ActivityPubInboxMessageEntity.destroy({ where: {} });

    // Only Date is faked, so awaited I/O still runs.
    vi.useFakeTimers({ toFake: ['Date'], now: CREATED_AT });

    // The actor rows above hold no private keys, so signing is stubbed.
    sandbox.stub(CalendarActorService.prototype, 'signActivity').callsFake(async (actorUri: string) => ({
      keyId: `${actorUri}#main-key`,
      signature: 'mock-signature-base64',
      algorithm: 'rsa-sha256',
      headers: '(request-target) host date digest',
      date: new Date().toUTCString(),
    }));
    axiosPostStub = sandbox.stub(axios, 'post').resolves({ status: 202, data: {} } as any);
    sandbox.stub(axios, 'get').callsFake(async (url: string) => {
      if (url === REMOTE_ACTOR_URI) {
        return { status: 200, data: { inbox: REMOTE_INBOX_URL } } as any;
      }
      throw new Error(`Stubbed: no network in test (unexpected GET: ${url})`);
    });
  });

  afterEach(() => {
    sandbox.restore();
    vi.useRealTimers();
  });

  /**
   * Waits until every handler has run and every outbox row is delivered. The
   * shared polling helpers time out on Date, which is frozen here, so this
   * waits on the handlers' own queue instead.
   */
  async function settle(): Promise<void> {
    // emitAfterTx emits one setImmediate after commit; let that emit queue its handler first.
    await new Promise(resolve => setImmediate(resolve));
    for (let round = 0; round < MAX_SETTLE_ROUNDS; round++) {
      await handlers.runSerialized(async () => {});
      if (await ActivityPubOutboxMessageEntity.count({ where: { processed_time: null } }) === 0) {
        return;
      }
    }
    throw new Error(`Outbox rows still undelivered after ${MAX_SETTLE_ROUNDS} dispatch rounds`);
  }

  /** The id of the event's only stored schedule. */
  async function storedScheduleId(eventId: string): Promise<string> {
    const schedules = await EventScheduleEntity.findAll({ where: { event_id: eventId } });
    expect(schedules).toHaveLength(1);
    return schedules[0].id;
  }

  /**
   * Creates, updates and deletes one event on the source calendar, settling
   * after each step.
   *
   * @returns The stored schedule id after the create and after the update
   */
  async function runLifecycle(
    eventId: string, audience: EventAudience,
  ): Promise<{ created: string; updated: string }> {
    sandbox.stub(EventService.prototype, 'generateEventId').returns(eventId);
    await calendarInterface.createEvent(account, {
      audience,
      calendarId: source.id,
      locationId: LOCATION_ID,
      externalUrl: 'https://tickets.example/spring-concert',
      urlPrompt: 'tickets',
      content: {
        en: { name: 'Spring Concert', description: 'An evening of songs & stories' },
        es: { name: 'Concierto de primavera', description: 'Una noche de canciones' },
      },
      schedules: [{
        start: '2026-05-01T18:00:00.000-07:00',
        eventEndTime: '2026-05-01T20:00:00.000-07:00',
        timezone: 'America/Los_Angeles',
      }],
    });
    await settle();
    const createdScheduleId = await storedScheduleId(eventId);

    vi.setSystemTime(UPDATED_AT);
    await calendarInterface.updateEvent(account, eventId, {
      locationId: LOCATION_ID,
      content: {
        en: { name: 'Spring Concert (new time)', description: 'An evening of songs & stories' },
        es: { name: 'Concierto de primavera (nueva hora)', description: 'Una noche de canciones' },
      },
      schedules: [{
        id: createdScheduleId,
        start: '2026-05-01T19:00:00.000-07:00',
        eventEndTime: '2026-05-01T21:00:00.000-07:00',
        timezone: 'America/Los_Angeles',
      }],
    });
    await settle();
    const updatedScheduleId = await storedScheduleId(eventId);

    vi.setSystemTime(DELETED_AT);
    await calendarInterface.deleteEvent(account, eventId);
    await settle();

    return { created: createdScheduleId, updated: updatedScheduleId };
  }

  /** The source's six activities, and nothing else, reached the remote follower as stored. */
  function expectDeliveredToRemote(sourceOutbox: [string, ActivityPubOutboxMessageEntity][]): void {
    const posts = axiosPostStub.getCalls();
    expect(posts.map(call => call.args[0])).toStrictEqual(Array(6).fill(REMOTE_INBOX_URL));
    expect(peerForm(posts.map(call => JSON.parse(call.args[1]))))
      .toStrictEqual(peerForm(sourceOutbox.map(([, row]) => row.message as StoredActivity)));
  }

  /** No activity names the calendar or follow setting that chose its audience. */
  function expectNoAudienceSettings(outbox: [string, ActivityPubOutboxMessageEntity][]): void {
    for (const [label, row] of outbox) {
      expect(JSON.stringify(row.message), label)
        .not.toMatch(/defaultEventAudience|default_event_audience|autoRepostNotOpen|auto_repost_not_open/);
    }
  }

  it('match the committed golden for an open event, apart from its audience label', async () => {
    const scheduleIds = await runLifecycle(OPEN_EVENT_ID, 'open');

    const sourceOutbox = await storedOutbox(source);
    const followerOutbox = await storedOutbox(follower);

    // The labels are checked first: the maps below would hide a duplicate row.
    expect(sourceOutbox.map(([label]) => label)).toStrictEqual(SOURCE_LABELS);
    expect(followerOutbox.map(([label]) => label)).toStrictEqual(['Announce(Event)', 'Create(Note)']);

    expect({
      source: goldenForm(sourceOutbox),
      follower: goldenForm(followerOutbox),
    }).toStrictEqual(openEventGolden);

    // The golden masks schedule ids, so check the real ones here.
    const sent = Object.fromEntries(sourceOutbox.map(([label, row]) => [label, row.message as StoredActivity]));
    expect(sent['Create(Event)'].object['pavillion:schedules'][0].id).toBe(scheduleIds.created);
    expect(sent['Update(Event)'].object['pavillion:schedules'][0].id).toBe(scheduleIds.updated);

    for (const label of ['Create(Event)', 'Update(Event)']) {
      expect(sent[label].object['sc:audience'], label)
        .toStrictEqual({ type: 'sc:Audience', 'sc:audienceType': 'open' });
    }

    expectNoAudienceSettings([...sourceOutbox, ...followerOutbox]);
    expectDeliveredToRemote(sourceOutbox);
  });

  it('go out quiet and labelled for a not-open event, and still reach every follower', async () => {
    await runLifecycle(NOT_OPEN_EVENT_ID, 'not_open');

    const sourceOutbox = await storedOutbox(source);
    expect(sourceOutbox.map(([label]) => label)).toStrictEqual(SOURCE_LABELS);

    const quiet = { to: [ActivityPubActor.followersUrl(source)], cc: [AS_PUBLIC] };
    for (const [label, row] of sourceOutbox) {
      const message = row.message as StoredActivity;
      expect({ to: message.to, cc: message.cc }, label).toStrictEqual(quiet);
      expect(row.is_public, label).toBe(true);
      expect(message['@context'], label).toContainEqual(expect.objectContaining({ sc: 'http://schema.org#' }));
      expect(message, label).not.toHaveProperty('audience');

      // A Delete carries only the object's IRI.
      if (typeof message.object === 'object') {
        expect({ to: message.object.to, cc: message.object.cc }, `${label} object`).toStrictEqual(quiet);
        expect(message.object, `${label} object`).not.toHaveProperty('audience');
        expect(message.object['sc:audience'], `${label} object`).toStrictEqual(
          message.object.type === 'Event' ? { type: 'sc:Audience', 'sc:audienceType': 'not_open' } : undefined,
        );
      }
    }

    expectDeliveredToRemote(sourceOutbox);

    // The same-instance follower received all six and processed them, whatever
    // the audience, except Delete(Event): the shared event row is already gone
    // when it is dispatched, so its handler throws (an open event's does too).
    // That is a known bug, pinned here so that fixing it updates this test.
    const inboxRows = await ActivityPubInboxMessageEntity.findAll({ where: { calendar_id: follower.id } });
    const inboxStatus = new Map(inboxRows.map(row => [row.id, row.processed_status]));
    expect([...inboxStatus.keys()].sort()).toStrictEqual(sourceOutbox.map(([, row]) => row.id).sort());
    for (const [label, row] of sourceOutbox) {
      expect(inboxStatus.get(row.id), label).toBe(label === 'Delete(Event)' ? 'error' : 'ok');
    }
  });

  it('go out quiet from a calendar that auto-reposts a not-open event', async () => {
    await runLifecycle(REPOSTED_NOT_OPEN_EVENT_ID, 'not_open');

    const followerOutbox = await storedOutbox(follower);
    expect(followerOutbox.map(([label]) => label)).toStrictEqual(['Announce(Event)', 'Create(Note)']);

    const quiet = { to: [ActivityPubActor.followersUrl(follower)], cc: [AS_PUBLIC] };
    for (const [label, row] of followerOutbox) {
      expect(row.message, label).toMatchObject(quiet);
      expect(row.is_public, label).toBe(true);
    }

    const [announce, createNote] = followerOutbox.map(([, row]) => row.message as StoredActivity);
    // The IRI only: a repost carries neither the event nor its label (DEC-014).
    expect(announce.object).toBe(`${ActivityPubActor.actorUrl(source)}/events/${REPOSTED_NOT_OPEN_EVENT_ID}`);
    expect(createNote.object).toMatchObject(quiet);

    expectNoAudienceSettings([...await storedOutbox(source), ...followerOutbox]);
  });
});
