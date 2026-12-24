/**
 * Golden gate: what an ordinary (open) event sends to other servers.
 *
 * One event goes through create, update and delete on a source calendar with a
 * remote follower and a same-instance follower that auto-reposts originals.
 * Every activity stored in the two calendars' outboxes must equal
 * fixtures/event-audience-open-golden.json exactly.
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
import CalendarInterface from '@/server/calendar/interface';
import EventService from '@/server/calendar/service/events';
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
import { ActivityPubActor } from '@/server/activitypub/model/base';
import {
  FollowingCalendarEntity,
  FollowerCalendarEntity,
  ActivityPubOutboxMessageEntity,
} from '@/server/activitypub/entity/activitypub';
import openEventGolden from '@/server/activitypub/test/fixtures/event-audience-open-golden.json';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const LOCATION_ID = '22222222-2222-4222-8222-222222222222';

const CREATED_AT = new Date('2026-04-01T09:00:00.000Z');
const UPDATED_AT = new Date('2026-04-02T10:00:00.000Z');
const DELETED_AT = new Date('2026-04-03T11:00:00.000Z');

const REMOTE_ACTOR_URI = 'https://remote.example/calendars/d';
const REMOTE_INBOX_URL = `${REMOTE_ACTOR_URI}/inbox`;

type StoredActivity = Record<string, any>;

/**
 * Replaces the two kinds of id that are random at their source: the uuid that
 * ends an Update's or an Announce's activity id, and each schedule's id.
 * Nothing else in the activity is touched.
 */
function pinRandomIds(message: StoredActivity): StoredActivity {
  const pinned = structuredClone(message);
  pinned.id = pinned.id.replace(/\/(updates|shares)\/[0-9a-f-]{36}$/, '/$1/{uuid}');
  for (const schedule of pinned.object['pavillion:schedules'] ?? []) {
    schedule.id = '{schedule-id}';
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

/** A calendar's stored outbox as sorted [label, activity] pairs, so a duplicate or extra row shows. */
async function storedOutbox(calendar: Calendar): Promise<[string, StoredActivity][]> {
  const rows = await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: calendar.id } });
  return rows
    .map((row): [string, StoredActivity] => {
      const message = row.message as StoredActivity;
      return [activityLabel(message), pinRandomIds(message)];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

describe('Outbound activities of an open event', () => {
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
    });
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

  beforeEach(() => {
    // Only Date is faked, so awaited I/O still runs.
    vi.useFakeTimers({ toFake: ['Date'], now: CREATED_AT });

    sandbox.stub(EventService.prototype, 'generateEventId').returns(EVENT_ID);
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
    do {
      await handlers.runSerialized(async () => {});
    } while (await ActivityPubOutboxMessageEntity.count({ where: { processed_time: null } }) > 0);
  }

  it('match the committed golden through create, update and delete', async () => {
    const created = await calendarInterface.createEvent(account, {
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

    vi.setSystemTime(UPDATED_AT);
    await calendarInterface.updateEvent(account, EVENT_ID, {
      locationId: LOCATION_ID,
      content: {
        en: { name: 'Spring Concert (new time)', description: 'An evening of songs & stories' },
        es: { name: 'Concierto de primavera (nueva hora)', description: 'Una noche de canciones' },
      },
      schedules: [{
        id: created.schedules[0].id,
        start: '2026-05-01T19:00:00.000-07:00',
        eventEndTime: '2026-05-01T21:00:00.000-07:00',
        timezone: 'America/Los_Angeles',
      }],
    });
    await settle();

    vi.setSystemTime(DELETED_AT);
    await calendarInterface.deleteEvent(account, EVENT_ID);
    await settle();

    const sourceOutbox = await storedOutbox(source);
    const followerOutbox = await storedOutbox(follower);

    // The labels are checked first: the maps below would hide a duplicate row.
    expect(sourceOutbox.map(([label]) => label)).toStrictEqual([
      'Create(Event)', 'Create(Note)', 'Delete(Event)', 'Delete(Note)', 'Update(Event)', 'Update(Note)',
    ]);
    expect(followerOutbox.map(([label]) => label)).toStrictEqual(['Announce(Event)', 'Create(Note)']);

    expect({
      source: Object.fromEntries(sourceOutbox),
      follower: Object.fromEntries(followerOutbox),
    }).toStrictEqual(openEventGolden);

    // All six of the source's activities, and nothing else, reached the remote follower.
    const remoteDeliveries = axiosPostStub.getCalls().map(call => call.args[0]);
    expect(remoteDeliveries).toStrictEqual(Array(6).fill(REMOTE_INBOX_URL));
  });
});
