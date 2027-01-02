/**
 * Integration test: the `published` time of a signed Create, Update, Delete or
 * Announce delivery becomes the inbox row's `message_time`, the drain's first
 * ordering key (DEC-013).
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

describe('ActivityPub inbox: the published time of an activity', () => {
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

  /** Posts a signed activity and returns the row the inbox stored for it. */
  async function deliver(type: string, key: string, published: string): Promise<ActivityPubInboxMessageEntity | null> {
    const remoteActorUri = `https://${REMOTE_DOMAIN}/calendars/${REMOTE_CALENDAR}`;
    const remoteEventUrl = `https://${REMOTE_DOMAIN}/events/${key}`;
    const activityId = `${remoteEventUrl}/${type.toLowerCase()}`;
    const embedded = { id: remoteEventUrl, type: 'Event', attributedTo: remoteActorUri };

    const getStub = sandbox.stub(axios, 'get');
    sandbox.stub(httpSignature, 'verifySignature').returns(true);
    env.stubRemoteCalendar(getStub, REMOTE_DOMAIN, REMOTE_CALENDAR);

    const response = await env.signedPost(
      `/calendars/${CALENDAR_NAME}/inbox`,
      env.fakeRemoteAuth(REMOTE_DOMAIN, REMOTE_CALENDAR),
      {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: activityId,
        type,
        actor: remoteActorUri,
        published,
        object: type === 'Create' || type === 'Update' ? embedded : remoteEventUrl,
      });

    expect(response.status, 'inbox accepted the delivery').toBe(200);
    return ActivityPubInboxMessageEntity.findByPk(activityId);
  }

  describe.each(['Create', 'Update', 'Delete', 'Announce'])('%s', (type) => {
    const key = type.toLowerCase();

    it('stores a valid published time as message_time', async () => {
      const row = await deliver(type, `${key}-valid`, '2026-08-01T12:00:00Z');

      expect(row?.message_time).toEqual(new Date('2026-08-01T12:00:00Z'));
    });

    it.each([
      ['an impossible date', 'impossible', '2026-13-01T00:00:00Z'],
      ['a year-0000 date', 'year-zero', '0000-01-01T00:00:00Z'],
    ])('accepts %s and stores no message_time', async (_label, suffix, published) => {
      const row = await deliver(type, `${key}-${suffix}`, published);

      expect(row).not.toBeNull();
      expect(row!.message_time).toBeNull();
    });
  });
});
