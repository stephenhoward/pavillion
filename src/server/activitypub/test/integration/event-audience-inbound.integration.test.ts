import { describe, it, expect, afterEach, beforeAll, beforeEach, afterAll, vi } from 'vitest';

// The signed-request path resolves the remote actor's hostname before the
// (stubbed) key fetch and pins the connection to the address it validated.
// The remote hostnames here are reserved test names, so DNS is mocked to
// answer every name with one public address. vi.mock is hoisted, so
// ip-validation captures the mock when it promisifies dns.lookup at load time.
vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns') & { default: typeof import('dns') }>();
  return { ...actual, default: { ...actual.default, lookup: vi.fn() } };
});

import sinon from 'sinon';
import { DateTime } from 'luxon';
import axios from 'axios';
import httpSignature from 'http-signature';
import { EventEmitter } from 'events';
import dns from 'dns';
import { mockDnsLookup, PUBLIC_IP } from '@/server/activitypub/test/helper/pinned-dns';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import { createFollowingRelationship } from '@/server/common/test/helpers/database';
import AccountService from '@/server/accounts/service/account';
import { EventEntity } from '@/server/calendar/entity/event';
import {
  ActivityPubInboxMessageEntity,
  ActivityPubOutboxMessageEntity,
  SharedEventEntity,
} from '@/server/activitypub/entity/activitypub';
import CalendarInterface from '@/server/calendar/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import CreateActivity from '@/server/activitypub/model/action/create';
import UpdateActivity from '@/server/activitypub/model/action/update';
import { ActivityPubActor } from '@/server/activitypub/model/base';

// Private members these tests stub; a rename fails under `tsc` instead of at runtime.
type InboxInternals = {
  isAuthorizedRemoteEditor: ProcessInboxService['isAuthorizedRemoteEditor'];
  isPersonActorUri: ProcessInboxService['isPersonActorUri'];
};
const inboxInternals = (s: ProcessInboxService) => s as unknown as InboxInternals;

const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const REMOTE_DOMAIN = 'peer.example';

type Addressing = { to?: unknown; cc?: unknown };
type FollowPolicy = { originals?: boolean; notOpen?: boolean };

const publicTo = (followers: string): Addressing => ({ to: [AS_PUBLIC], cc: [followers] });
const quiet = (followers: string): Addressing => ({ to: [followers], cc: [AS_PUBLIC] });
const followersOnly = (followers: string): Addressing => ({ to: [followers] });
const unaddressed = (): Addressing => ({});

const label = (audienceType: unknown) => ({
  'sc:audience': { type: 'sc:Audience', 'sc:audienceType': audienceType },
});

interface AudienceCase {
  name: string;
  /** Distinguishes the case's sender, follower calendar, event and activity. */
  key: string;
  /** Addressing of the activity envelope. */
  envelope: (followersUrl: string) => Addressing;
  /** Addressing of the Event: embedded in a Create, fetched for an Announce. */
  object: (followersUrl: string) => Addressing;
  /** Further keys on the Event. */
  extra?: Record<string, unknown>;
  expected: 'open' | 'not_open';
}

const CREATE_CASES: AudienceCase[] = [
  { name: 'cc-only as:Public, no label', key: 'cquiet', envelope: quiet, object: quiet, expected: 'not_open' },
  { name: 'unaddressed object in a quiet envelope', key: 'cquietenv', envelope: quiet, object: unaddressed, expected: 'not_open' },
  { name: 'public in to, labelled not_open', key: 'clabelpub', envelope: publicTo, object: publicTo, extra: label('not_open'), expected: 'not_open' },
  { name: 'followers only, labelled not_open', key: 'clabelfol', envelope: followersOnly, object: followersOnly, extra: label('not_open'), expected: 'not_open' },
  { name: 'cc-only as:Public, labelled open', key: 'cquietopen', envelope: quiet, object: quiet, extra: label('open'), expected: 'not_open' },
  { name: 'public in to, no label', key: 'cpublic', envelope: publicTo, object: publicTo, expected: 'open' },
  { name: 'public in to, labelled open', key: 'cpublicopen', envelope: publicTo, object: publicTo, extra: label('open'), expected: 'open' },
  { name: 'followers only, no label', key: 'cfollowers', envelope: followersOnly, object: followersOnly, expected: 'open' },
  { name: 'public object in a quiet envelope', key: 'cpubobj', envelope: quiet, object: publicTo, expected: 'open' },
  { name: 'public in to, unknown label token', key: 'cunknown', envelope: publicTo, object: publicTo, extra: label('members'), expected: 'open' },
];

const ANNOUNCE_CASES: AudienceCase[] = [
  { name: 'quiet object, public Announce', key: 'aquiet', envelope: publicTo, object: quiet, expected: 'not_open' },
  { name: 'object labelled not_open, public Announce', key: 'alabel', envelope: publicTo, object: publicTo, extra: label('not_open'), expected: 'not_open' },
  { name: 'public object, quiet Announce', key: 'apublic', envelope: quiet, object: publicTo, expected: 'open' },
  { name: 'unaddressed object, quiet Announce', key: 'aunaddressed', envelope: quiet, object: unaddressed, expected: 'open' },
];

beforeEach(() => {
  mockDnsLookup(vi.mocked(dns.lookup), [PUBLIC_IP]);
});

describe('ActivityPub inbox: stored audience of a remote event', () => {
  let env: TestEnvironment;
  let account: Account;
  let calendarInterface: CalendarInterface;
  let inboxService: ProcessInboxService;
  const sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    inboxService = new ProcessInboxService(eventBus, calendarInterface);
    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    account = (await accountService._setupAccount('audience@pavillion.dev', 'testpassword')).account;
  });

  afterEach(() => {
    sandbox.restore();
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  /** Posts a signed activity to the calendar's inbox and waits until it is processed. */
  async function postToInbox(
    follower: Calendar, remoteCalendar: string, activity: Record<string, unknown> & { id: string },
  ): Promise<void> {
    const response = await env.signedPost(
      `/calendars/${follower.urlName}/inbox`,
      env.fakeRemoteAuth(REMOTE_DOMAIN, remoteCalendar),
      { '@context': 'https://www.w3.org/ns/activitystreams', ...activity },
    );
    expect(response.status, 'inbox accepted the delivery').toBe(200);

    const inboxRow = await waitFor(async () => {
      const row = await ActivityPubInboxMessageEntity.findOne({
        where: { id: activity.id, calendar_id: follower.id },
      });
      return row?.processed_status ? row : null;
    });
    expect(inboxRow.processed_status, 'inbox message processed').toBe('ok');
  }

  /** Follows the actor; `policy` turns on auto-repost of originals and of not-open events. */
  async function follow(follower: Calendar, actorUri: string, policy: FollowPolicy): Promise<void> {
    const { following } = await createFollowingRelationship(follower.id, actorUri, policy.originals ?? false, false);
    await following.update({ auto_repost_not_open: policy.notOpen ?? false });
  }

  /** Delivers one signed activity about a new event and returns the stored row. */
  async function deliver(
    type: 'Create' | 'Announce', testCase: AudienceCase, policy: FollowPolicy = {},
  ): Promise<EventEntity> {
    const { key, envelope, object, extra } = testCase;
    const remoteCalendar = `source${key}`;
    const actorUri = `https://${REMOTE_DOMAIN}/calendars/${remoteCalendar}`;
    const followersUrl = `${actorUri}/followers`;
    const eventUrl = `https://${REMOTE_DOMAIN}/events/${key}`;
    const activityId = `${eventUrl}/${type.toLowerCase()}`;

    const follower = await calendarInterface.createCalendar(account, `follower${key}`);
    await follow(follower, actorUri, policy);

    const event = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: eventUrl,
      type: 'Event',
      attributedTo: actorUri,
      ...object(followersUrl),
      ...extra,
      startTime: DateTime.utc().plus({ days: 7 }).startOf('hour').toISO(),
      content: { en: { name: `Audience ${key}`, description: 'x' } },
    };

    const getStub = sandbox.stub(axios, 'get');
    getStub.callsFake(async (url: string) => {
      throw new Error(`unexpected axios.get ${url}`);
    });
    sandbox.stub(httpSignature, 'verifySignature').returns(true);
    env.stubRemoteCalendar(getStub, REMOTE_DOMAIN, remoteCalendar);
    // Create re-fetches the object to verify ownership; Announce fetches it to
    // store it.
    getStub.withArgs(eventUrl).resolves({ status: 200, data: event });

    await postToInbox(follower, remoteCalendar, {
      id: activityId,
      type,
      actor: actorUri,
      ...envelope(followersUrl),
      object: type === 'Create' ? event : eventUrl,
    });

    const stored = await EventEntity.findOne({ where: { event_source_url: eventUrl } });
    expect(stored, 'event stored').not.toBeNull();
    return stored!;
  }

  it.each(CREATE_CASES)('stores a Create as $expected: $name', async (testCase) => {
    const stored = await deliver('Create', testCase);
    expect(stored.audience).toBe(testCase.expected);
  });

  it.each(ANNOUNCE_CASES)('stores the first sighting by Announce as $expected: $name', async (testCase) => {
    const stored = await deliver('Announce', testCase);
    expect(stored.audience).toBe(testCase.expected);
  });

  // The Person-actor classification and the editor-membership lookup are
  // stubbed; everything downstream of them is real.
  it.each([
    { name: 'cc-only as:Public, no label', key: 'equiet', addressing: quiet, envelopeAudience: {}, expected: 'not_open' },
    { name: 'public in to, not_open only in eventParams', key: 'eparams', addressing: publicTo, envelopeAudience: { audience: 'not_open' }, expected: 'open' },
  ])('stores a remote editor\'s Create as $expected: $name', async ({ key, addressing, envelopeAudience, expected }) => {
    const editorUri = 'https://editor.example/users/alice';
    const eventUrl = `https://editor.example/events/${key}`;
    const calendar = await calendarInterface.createCalendar(account, `edited${key}`);
    sandbox.stub(inboxInternals(inboxService), 'isPersonActorUri').resolves(true);
    sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);

    const addressed = addressing(`${editorUri}/followers`);
    await inboxService.processCreateEvent(calendar, CreateActivity.fromObject({
      type: 'Create',
      actor: editorUri,
      ...addressed,
      object: {
        type: 'Event',
        id: eventUrl,
        name: 'Remote Event',
        attributedTo: editorUri,
        ...addressed,
        eventParams: { content: { en: { name: 'From the envelope' } }, ...envelopeAudience },
      },
    })!);

    const stored = await EventEntity.findOne({ where: { event_source_url: eventUrl } });
    expect(stored, 'event stored').not.toBeNull();
    // Only a Person actor's event belongs to the receiving calendar.
    expect(stored!.calendar_id, 'stored as a remote editor\'s event').toBe(calendar.id);
    expect(stored!.audience).toBe(expected);
  });

  describe('auto-repost', () => {
    it.each([
      { name: 'skips a not-open event', key: 'rquietoff', addressing: quiet, notOpen: false, expected: null },
      { name: 'reposts a not-open event quietly when the follow takes those', key: 'rquieton', addressing: quiet, notOpen: true, expected: quiet },
      { name: 'reposts an open event publicly', key: 'ropen', addressing: publicTo, notOpen: false, expected: publicTo },
    ])('$name', async ({ key, addressing, notOpen, expected }) => {
      const stored = await deliver('Create', {
        name: key, key, envelope: addressing, object: addressing, expected: addressing === quiet ? 'not_open' : 'open',
      }, { originals: true, notOpen });
      const follower = (await calendarInterface.getCalendarByName(`follower${key}`))!;

      const shares = await SharedEventEntity.count({ where: { event_id: stored.id, calendar_id: follower.id } });
      const outbox = await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: follower.id } });

      expect(shares).toBe(expected ? 1 : 0);
      expect(outbox.map(row => row.type).sort()).toEqual(expected ? ['Announce', 'Create'] : []);
      for (const row of outbox) {
        expect(row.message, row.type).toMatchObject(expected!(ActivityPubActor.followersUrl(follower)));
      }
    });
  });

  describe('Update', () => {
    const OTHER_ORIGIN = 'https://other.example';
    const ORIGIN = `https://${REMOTE_DOMAIN}`;

    interface KnownEvent {
      follower: Calendar;
      remoteCalendar: string;
      eventUrl: string;
      ownerUri: string;
      eventId: string;
    }

    /** Stores the owner's event by a signed Create. */
    async function knownEvent(
      key: string, audience: 'open' | 'not_open', policy: FollowPolicy = {},
    ): Promise<KnownEvent> {
      const addressing = audience === 'open' ? publicTo : quiet;
      const stored = await deliver('Create', {
        name: key, key, envelope: addressing, object: addressing, expected: audience,
        extra: audience === 'open' ? {} : label('not_open'),
      }, policy);
      expect(stored.audience, 'audience before the Update').toBe(audience);
      const remoteCalendar = `source${key}`;
      return {
        follower: (await calendarInterface.getCalendarByName(`follower${key}`))!,
        remoteCalendar,
        eventUrl: stored.event_source_url,
        ownerUri: `${ORIGIN}/calendars/${remoteCalendar}`,
        eventId: stored.id,
      };
    }

    function updateOf(
      known: KnownEvent,
      addressing: (followersUrl: string) => Addressing,
      extra: Record<string, unknown> = {},
      actor = known.ownerUri,
    ) {
      const addressed = addressing(`${actor}/followers`);
      return {
        id: `${known.eventUrl}/updates/1`,
        type: 'Update',
        actor,
        ...addressed,
        object: {
          id: known.eventUrl,
          type: 'Event',
          attributedTo: known.ownerUri,
          ...addressed,
          content: { en: { name: 'Renamed', description: 'x' } },
          ...extra,
        },
      };
    }

    async function storedAudience(known: KnownEvent): Promise<string> {
      return (await EventEntity.findByPk(known.eventId))!.audience;
    }

    async function storedName(known: KnownEvent): Promise<string> {
      return (await calendarInterface.getEventById(known.eventId)).content('en').name;
    }

    it('stores the owner\'s change to not open, keeping the share and writing no Undo', async () => {
      const known = await knownEvent('uclose', 'open');
      await SharedEventEntity.create({
        id: `${known.eventUrl}/share`, event_id: known.eventId, calendar_id: known.follower.id,
      });

      await postToInbox(known.follower, known.remoteCalendar, updateOf(known, quiet, label('not_open')));

      expect(await storedAudience(known)).toBe('not_open');
      expect(await SharedEventEntity.count({
        where: { event_id: known.eventId, calendar_id: known.follower.id },
      })).toBe(1);
      // The repost's Update(Note) is the only activity, addressed by the new value.
      const outbox = await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: known.follower.id } });
      expect(outbox.map(row => row.type)).toEqual(['Update']);
      const note = outbox[0].message as Record<string, any>;
      expect(note.object.type).toBe('Note');
      expect(note.to).not.toContain(AS_PUBLIC);
      expect(note.cc).toContain(AS_PUBLIC);
    });

    it('keeps an earlier auto-repost after the owner\'s change to not open, and a later follower does not repost', async () => {
      const known = await knownEvent('ulate', 'open', { originals: true });
      const sharesOf = (calendar: Calendar) => SharedEventEntity.count({
        where: { event_id: known.eventId, calendar_id: calendar.id },
      });
      const outboxTypesOf = async (calendar: Calendar) => (await ActivityPubOutboxMessageEntity.findAll({
        where: { calendar_id: calendar.id },
      })).map(row => row.type).sort();
      expect(await sharesOf(known.follower), 'reposted while open').toBe(1);

      await postToInbox(known.follower, known.remoteCalendar, updateOf(known, quiet, label('not_open')));

      // The late delivery is addressed publicly: the stored event decides, not the activity.
      const late = await calendarInterface.createCalendar(account, 'lateulate');
      await follow(late, known.ownerUri, { originals: true });
      await postToInbox(late, known.remoteCalendar, {
        ...updateOf(known, publicTo),
        id: `${known.eventUrl}/create`,
        type: 'Create',
      });

      expect(await storedAudience(known)).toBe('not_open');
      expect(await sharesOf(late)).toBe(0);
      expect(await outboxTypesOf(late)).toEqual([]);
      expect(await sharesOf(known.follower)).toBe(1);
      // The Update is the repost's Note; there is no Undo.
      expect(await outboxTypesOf(known.follower)).toEqual(['Announce', 'Create', 'Update']);
    });

    it('stores the event as open when the owner drops the label and addresses it publicly', async () => {
      const known = await knownEvent('ureopen', 'not_open');

      await postToInbox(known.follower, known.remoteCalendar, updateOf(known, publicTo));

      expect(await storedAudience(known)).toBe('open');
    });

    it('stores the owner\'s change to not open when only the addressing says so', async () => {
      const known = await knownEvent('uquiet', 'open');

      await postToInbox(known.follower, known.remoteCalendar, updateOf(known, quiet));

      expect(await storedAudience(known)).toBe('not_open');
    });

    it.each([
      { name: 'another verified origin', key: 'uother', authOrigin: OTHER_ORIGIN, before: 'open' },
      { name: 'no verified origin', key: 'unull', authOrigin: null, before: 'open' },
      { name: 'another verified origin', key: 'uotherno', authOrigin: OTHER_ORIGIN, before: 'not_open' },
      { name: 'no verified origin', key: 'unullno', authOrigin: null, before: 'not_open' },
    ] as const)('applies the content but leaves $before stored given $name', async ({ key, authOrigin, before }) => {
      const known = await knownEvent(key, before);
      const update = before === 'open' ? updateOf(known, quiet, label('not_open')) : updateOf(known, publicTo);

      await inboxService.processUpdateEvent(known.follower, UpdateActivity.fromObject(update)!, { authOrigin });

      expect(await storedName(known)).toBe('Renamed');
      expect(await storedAudience(known)).toBe(before);
    });

    it('leaves the audience alone given another calendar on the owner\'s instance', async () => {
      const known = await knownEvent('usibling', 'open');
      const update = updateOf(known, quiet, label('not_open'), `${ORIGIN}/calendars/sibling`);

      const result = await inboxService.processUpdateEvent(
        known.follower, UpdateActivity.fromObject(update)!, { authOrigin: ORIGIN },
      );

      expect(result).toBeNull();
      expect(await storedAudience(known)).toBe('open');
    });

    // The editor's own instance is the verified origin and is named by both id
    // and attributedTo, so the origin check alone would let the value through.
    it.each([
      { key: 'ueditor', before: 'open', addressing: quiet, extra: label('not_open'), audience: 'not_open' },
      { key: 'ueditorno', before: 'not_open', addressing: publicTo, extra: {}, audience: 'open' },
    ] as const)('applies a remote editor\'s content but leaves $before stored', async ({ key, before, addressing, extra, audience }) => {
      const editorOrigin = 'https://editor.example';
      const editorUri = `${editorOrigin}/users/alice`;
      const calendar = await calendarInterface.createCalendar(account, `edited${key}`);
      sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);
      const send = (addressed: Addressing) => ({
        actor: editorUri,
        ...addressed,
        object: { type: 'Event', id: `${editorOrigin}/events/${key}`, attributedTo: editorUri, name: 'Edited', ...addressed },
      });
      const followersUrl = `${editorUri}/followers`;
      const created = await inboxService.processCreateEvent(
        calendar, CreateActivity.fromObject(send((before === 'open' ? publicTo : quiet)(followersUrl)))!, { authOrigin: editorOrigin },
      );
      expect((await EventEntity.findByPk(created!.id))!.audience, 'audience before the Update').toBe(before);

      const update = send(addressing(followersUrl));
      await inboxService.processUpdateEvent(calendar, UpdateActivity.fromObject({
        ...update,
        object: { ...update.object, ...extra, eventParams: { audience, content: { en: { name: 'Renamed' } } } },
      })!, { authOrigin: editorOrigin });

      expect((await calendarInterface.getEventById(created!.id)).content('en').name).toBe('Renamed');
      expect((await EventEntity.findByPk(created!.id))!.audience).toBe(before);
    });
  });
});
