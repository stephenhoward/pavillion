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
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import { createFollowingRelationship } from '@/server/common/test/helpers/database';
import AccountService from '@/server/accounts/service/account';
import { EventEntity } from '@/server/calendar/entity/event';
import { ActivityPubInboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import CalendarInterface from '@/server/calendar/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import CreateActivity from '@/server/activitypub/model/action/create';

// Private members these tests stub; a rename fails under `tsc` instead of at runtime.
type InboxInternals = {
  isAuthorizedRemoteEditor: ProcessInboxService['isAuthorizedRemoteEditor'];
  isPersonActorUri: ProcessInboxService['isPersonActorUri'];
};
const inboxInternals = (s: ProcessInboxService) => s as unknown as InboxInternals;

const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const REMOTE_DOMAIN = 'peer.example';

type Addressing = { to?: unknown; cc?: unknown };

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

describe('ActivityPub inbox: stored audience of a new remote event', () => {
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

  /** Delivers one signed activity about a new event and returns the stored row. */
  async function deliver(type: 'Create' | 'Announce', testCase: AudienceCase): Promise<EventEntity> {
    const { key, envelope, object, extra } = testCase;
    const remoteCalendar = `source${key}`;
    const actorUri = `https://${REMOTE_DOMAIN}/calendars/${remoteCalendar}`;
    const followersUrl = `${actorUri}/followers`;
    const eventUrl = `https://${REMOTE_DOMAIN}/events/${key}`;
    const activityId = `${eventUrl}/${type.toLowerCase()}`;

    const follower = await calendarInterface.createCalendar(account, `follower${key}`);
    await createFollowingRelationship(follower.id, actorUri, false, false);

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

    const response = await env.signedPost(
      `/calendars/${follower.urlName}/inbox`,
      env.fakeRemoteAuth(REMOTE_DOMAIN, remoteCalendar),
      {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: activityId,
        type,
        actor: actorUri,
        ...envelope(followersUrl),
        object: type === 'Create' ? event : eventUrl,
      });
    expect(response.status, 'inbox accepted the delivery').toBe(200);

    const inboxRow = await waitFor(async () => {
      const row = await ActivityPubInboxMessageEntity.findByPk(activityId);
      return row?.processed_status ? row : null;
    });
    expect(inboxRow.processed_status, 'inbox message processed').toBe('ok');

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
});
