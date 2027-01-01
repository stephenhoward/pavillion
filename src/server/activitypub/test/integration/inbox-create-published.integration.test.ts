/**
 * Integration test: the `published` time of a signed Create delivery becomes
 * the inbox row's `message_time`, the drain's first ordering key (DEC-013).
 */

import { describe, it, expect, afterEach, beforeAll, beforeEach, afterAll, vi } from 'vitest';

vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns') & { default: typeof import('dns') }>();
  return { ...actual, default: { ...actual.default, lookup: vi.fn() } };
});

import sinon from 'sinon';
import axios from 'axios';
import httpSignature from 'http-signature';
import { EventEmitter } from 'events';
import dns from 'dns';
import { mockDnsLookup, PUBLIC_IP } from '@/server/activitypub/test/helper/pinned-dns';

import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { ActivityPubInboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import AccountService from '@/server/accounts/service/account';
import CalendarInterface from '@/server/calendar/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';

const REMOTE_DOMAIN = 'peer.example';
const REMOTE_CALENDAR = 'publishedsender';
const CALENDAR_NAME = 'publishedcalendar';

beforeEach(() => {
  mockDnsLookup(vi.mocked(dns.lookup), [PUBLIC_IP]);
});

describe('ActivityPub inbox: the published time of a Create', () => {
  let env: TestEnvironment;
  const sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const accountInfo = await accountService._setupAccount('published@pavillion.dev', 'testpassword');
    await calendarInterface.createCalendar(accountInfo.account, CALENDAR_NAME);
  });

  afterEach(() => {
    sandbox.restore();
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  /** Posts a signed Create(Event) and returns the row the inbox stored for it. */
  async function deliverCreate(key: string, published: string): Promise<ActivityPubInboxMessageEntity | null> {
    const remoteActorUri = `https://${REMOTE_DOMAIN}/calendars/${REMOTE_CALENDAR}`;
    const remoteEventUrl = `https://${REMOTE_DOMAIN}/events/${key}`;

    const getStub = sandbox.stub(axios, 'get');
    sandbox.stub(httpSignature, 'verifySignature').returns(true);
    env.stubRemoteCalendar(getStub, REMOTE_DOMAIN, REMOTE_CALENDAR);

    const response = await env.signedPost(
      `/calendars/${CALENDAR_NAME}/inbox`,
      env.fakeRemoteAuth(REMOTE_DOMAIN, REMOTE_CALENDAR),
      {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: `${remoteEventUrl}/create`,
        type: 'Create',
        actor: remoteActorUri,
        published,
        object: { id: remoteEventUrl, type: 'Event', attributedTo: remoteActorUri },
      });

    expect(response.status, 'inbox accepted the delivery').toBe(200);
    return ActivityPubInboxMessageEntity.findByPk(`${remoteEventUrl}/create`);
  }

  it('stores a valid published time as message_time', async () => {
    const row = await deliverCreate('valid', '2026-08-01T12:00:00Z');

    expect(row?.message_time).toEqual(new Date('2026-08-01T12:00:00Z'));
  });

  it('accepts a Create with an impossible date and stores no message_time', async () => {
    const row = await deliverCreate('impossible', '2026-13-01T00:00:00Z');

    expect(row).not.toBeNull();
    expect(row!.message_time).toBeNull();
  });
});
