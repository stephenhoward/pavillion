/**
 * A Mastodon account's Follow of a calendar is answered with an Accept that
 * reaches the follower's inbox.
 *
 * Mastodon content-negotiates an actor URL: it serves the actor document only
 * to an ActivityPub Accept header, and redirects any other request to the HTML
 * profile. The outbox resolves the follower's inbox with `maxRedirects: 0`, so
 * a request without that header never learns the inbox and the Accept is
 * never delivered, leaving the follow pending on the Mastodon side.
 *
 * The peer is stubbed at the axios boundary: its actor URL behaves as
 * Mastodon's does, and its inbox records each POST. The private-address check
 * is mocked out because mastodon.example does not resolve.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import axios from 'axios';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import EmailInterface from '@/server/email/interface';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import ProcessOutboxService from '@/server/activitypub/service/outbox';
import CalendarActorService from '@/server/activitypub/service/calendar_actor';
import FollowActivity from '@/server/activitypub/model/action/follow';
import { ActivityPubActor } from '@/server/activitypub/model/base';
import { ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

vi.mock('@/server/common/helper/ip-validation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/common/helper/ip-validation')>()),
  validateUrlNotPrivate: vi.fn(async () => {}),
}));

const FOLLOWER_ACTOR = 'https://mastodon.example/users/alice';
const FOLLOWER_INBOX = 'https://mastodon.example/users/alice/inbox';

/** Whether an Accept header asks for ActivityPub JSON without a browser-style `*\/*` fallback. */
function asksForActivityPub(accept: string | undefined): boolean {
  return !!accept && accept.includes('application/activity+json') && !accept.includes('*/*');
}

describe('Accepting a Mastodon follow', () => {
  let env: TestEnvironment;
  let calendar: Calendar;
  let eventBus: EventEmitter;
  let calendarInterface: CalendarInterface;
  let sandbox: sinon.SinonSandbox;
  let posts: { url: string; body: string }[];

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    // Bare EventEmitter with no outbox subscriber, so the queued Accept is
    // written but only delivered when the test processes it.
    eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    await configurationInterface.setSetting('registrationMode', 'open');
    const accountsInterface = new AccountsInterface(
      eventBus, configurationInterface, new SetupInterface(configurationInterface), new EmailInterface(),
    );
    calendarInterface = new CalendarInterface(eventBus, accountsInterface);

    const account = await accountsInterface.registerNewAccount('mastodon-follow@pavillion.dev') as Account;
    calendar = await calendarInterface.createCalendar(account, 'mastodonfollowcal');
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(() => {
    posts = [];
    sandbox = sinon.createSandbox();
    sandbox.stub(CalendarActorService.prototype, 'signActivity').callsFake(async (actorUri: string) => ({
      keyId: `${actorUri}#main-key`,
      signature: 'mock-signature-base64',
      algorithm: 'rsa-sha256',
      headers: '(request-target) host date digest',
      date: new Date().toUTCString(),
    }));
    sandbox.stub(axios, 'get').callsFake(async (url: string, cfg?: { headers?: Record<string, string> }) => {
      if (url === FOLLOWER_ACTOR && asksForActivityPub(cfg?.headers?.Accept)) {
        return {
          status: 200,
          data: {
            '@context': 'https://www.w3.org/ns/activitystreams',
            id: FOLLOWER_ACTOR,
            type: 'Person',
            inbox: FOLLOWER_INBOX,
          },
        };
      }
      // What axios raises under maxRedirects: 0 when Mastodon redirects a
      // non-ActivityPub request to the HTML profile.
      throw Object.assign(new Error('Request failed with status code 301'), {
        isAxiosError: true,
        response: { status: 301, headers: { location: 'https://mastodon.example/@alice' } },
      });
    });
    sandbox.stub(axios, 'post').callsFake(async (url: string, body?: any) => {
      posts.push({ url, body: String(body) });
      return { status: 202, data: '' };
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('delivers one Accept embedding the Follow to the follower inbox', async () => {
    const calendarActor = ActivityPubActor.actorUrl(calendar);
    const followId = `https://mastodon.example/${uuidv4()}`;
    const follow = FollowActivity.fromObject({
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: followId,
      type: 'Follow',
      actor: FOLLOWER_ACTOR,
      object: calendarActor,
    });
    expect(follow).not.toBeNull();

    const inbox = new ProcessInboxService(eventBus, calendarInterface);
    await inbox.processFollowAccount(calendar, follow!);

    const row = await ActivityPubOutboxMessageEntity.findOne({
      where: { calendar_id: calendar.id, type: 'Accept' },
    });
    expect(row).not.toBeNull();

    await new ProcessOutboxService(eventBus, inbox).processOutboxMessage(row!);

    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(FOLLOWER_INBOX);
    const body = JSON.parse(posts[0].body);
    expect(body.type).toBe('Accept');
    expect(body.actor).toBe(calendarActor);
    expect(body.object.id).toBe(followId);

    await row!.reload();
    expect(row!.processed_status).toBe('ok');
  });
});
