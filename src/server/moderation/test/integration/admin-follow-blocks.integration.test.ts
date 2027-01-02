/**
 * An administrator blocks an actor from following any calendar, lists those
 * blocks and lifts one, over the real HTTP routes.
 *
 * Everything runs on the server's own event bus: calendars, blocks and inbound
 * Follows all arrive as HTTP requests, and outbound activities go through the
 * real outbox. Remote peers are stubbed at the axios boundary, where each
 * delivery is recorded. The private-address check is mocked out because the
 * peers' hosts do not resolve.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import request from 'supertest';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';

import AccountService from '@/server/accounts/service/account';
import {
  ActivityPubInboxMessageEntity,
  ActivityPubOutboxMessageEntity,
  BlockedActorEntity,
  FollowerCalendarEntity,
  FollowingCalendarEntity,
} from '@/server/activitypub/entity/activitypub';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor } from '@/server/common/test/lib/test_polling';
import ConfigurationInterface from '@/server/configuration/interface';
import EmailInterface from '@/server/email/interface';
import NotificationService from '@/server/notifications/service/notification';
import SetupInterface from '@/server/setup/interface';

vi.mock('@/server/common/helper/ip-validation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/common/helper/ip-validation')>()),
  validateUrlNotPrivate: vi.fn(async () => {}),
}));

const ROUTE = '/api/v1/admin/moderation/follow-blocks';

interface TestCalendar {
  id: string;
  urlName: string;
  actorUri: string;
}

interface Delivery {
  inbox: string;
  activity: Record<string, any>;
}

describe('Blocking an actor from following any calendar (integration)', () => {
  let env: TestEnvironment;
  let adminToken: string;
  let ownerToken: string;
  let first: TestCalendar;
  let second: TestCalendar;
  let testCount = 0;

  let sandbox: sinon.SinonSandbox;
  let get: sinon.SinonStub;
  let emit: sinon.SinonSpy;
  let recordActivity: sinon.SinonSpy;
  let deliveries: Delivery[];

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    await env.createAdminAccount('follow-blocks-admin@pavillion.dev', 'testpassword');
    const configurationInterface = new ConfigurationInterface();
    const accountService = new AccountService(new EventEmitter(), configurationInterface, new SetupInterface(configurationInterface), new EmailInterface());
    await accountService._setupAccount('follow-blocks-owner@pavillion.dev', 'testpassword');
    adminToken = await env.login('follow-blocks-admin@pavillion.dev', 'testpassword');
    ownerToken = await env.login('follow-blocks-owner@pavillion.dev', 'testpassword');
  });

  beforeEach(async () => {
    vi.stubEnv('SKIP_SIGNATURES', 'true');
    deliveries = [];
    sandbox = sinon.createSandbox();
    emit = sandbox.spy(EventEmitter.prototype, 'emit');
    recordActivity = sandbox.spy(NotificationService.prototype, 'recordActivity');
    get = sandbox.stub(axios, 'get');
    get.callsFake(async (url: string) => ({ status: 200, data: { inbox: inboxOf(url) } }));
    sandbox.stub(axios, 'post').callsFake(async (url: string, body?: unknown) => {
      deliveries.push({ inbox: url, activity: JSON.parse(String(body)) });
      return { status: 202, data: '' };
    });

    testCount++;
    first = await createCalendar(`followblocksone${testCount}`);
    second = await createCalendar(`followblockstwo${testCount}`);
  });

  afterEach(async () => {
    await settle();
    sandbox.restore();
    vi.unstubAllEnvs();
    await BlockedActorEntity.destroy({ where: {} });
  });

  afterAll(async () => {
    await env.cleanup();
  });

  /** The inbox the stubbed peer of an actor advertises. */
  const inboxOf = (actorUri: string) => `${actorUri}/inbox`;

  /** An actor URI on a peer, unique to the running test. */
  const remoteActor = (name: string) => `https://remote.example/calendars/${name}${testCount}`;

  /**
   * Waits until every stored activity is processed and every follow
   * notification is written. The test database has one connection, so a
   * notification transaction still open would break the next request's.
   */
  async function settle(): Promise<void> {
    await waitFor(
      async () => await ActivityPubInboxMessageEntity.count({ where: { processed_time: null } }) === 0
        && await ActivityPubOutboxMessageEntity.count({ where: { processed_time: null } }) === 0
        && recordActivity.callCount === emit.getCalls().filter(call => call.args[0] === 'activitypub:calendar:followed').length,
      { label: 'activities and notifications settled' },
    );
    await Promise.allSettled(recordActivity.returnValues);
  }

  async function createCalendar(urlName: string): Promise<TestCalendar> {
    const response = await env.authPost(ownerToken, '/api/v1/calendars', { urlName, languages: 'en' });
    expect(response.status).toBe(200);
    const actor = await waitFor(
      async () => CalendarActorEntity.findOne({ where: { calendar_id: response.body.id, actor_type: 'local' } }),
      { label: `local actor of ${urlName}` },
    );
    return { id: response.body.id, urlName, actorUri: actor.actor_uri };
  }

  /** Delivers a Follow from a remote actor, and waits for the answer to go out. */
  async function receiveFollow(calendar: TestCalendar, actorUri: string): Promise<void> {
    const activity = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `https://remote.example/follows/${uuidv4()}`,
      type: 'Follow',
      actor: actorUri,
      object: calendar.actorUri,
    };
    const response = await request(env.app)
      .post(`/calendars/${calendar.urlName}/inbox`)
      .set('Content-Type', 'application/activity+json')
      .set('Date', new Date().toUTCString())
      .set('Signature', `keyId="${actorUri}#main-key",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="fakeSignature"`)
      .set('Digest', `SHA-256=${crypto.createHash('sha256').update(JSON.stringify(activity)).digest('base64')}`)
      .send(activity);
    expect(response.status).toBe(200);
    await settle();
  }

  /** Ids of the calendars this actor follows. */
  async function followedBy(actorUri: string): Promise<string[]> {
    const rows = await FollowerCalendarEntity.findAll({
      include: [{ model: CalendarActorEntity, as: 'calendarActor', where: { actor_uri: actorUri }, required: true }],
    });
    return rows.map(row => row.calendar_id).sort();
  }

  /** What went out, as [recipient inbox, activity type, sending calendar]. */
  const sent = () => deliveries.map(d => [d.inbox, d.activity.type, d.activity.actor]).sort();

  /** Has one calendar on this instance follow another, through the follow API. */
  const follow = (follower: TestCalendar, followed: TestCalendar) =>
    env.authPost(ownerToken, '/api/v1/social/follows', {
      calendarId: follower.id,
      remoteCalendar: `${followed.urlName}@${new URL(followed.actorUri).hostname}`,
    });

  const block = (actor: unknown, token = adminToken) => env.authPost(token, ROUTE, { actor });
  const list = (query = '', token = adminToken) => env.authGet(token, `${ROUTE}${query}`);
  const unblock = (blockId: string, token = adminToken) => env.authDelete(token, `${ROUTE}/${blockId}`);

  it('ends every follow by the actor with one Reject each, and refuses its Follows to any calendar', async () => {
    const blocked = remoteActor('blocked');
    const bystander = remoteActor('bystander');
    for (const calendar of [first, second]) {
      await receiveFollow(calendar, blocked);
      await receiveFollow(calendar, bystander);
    }
    expect(await followedBy(blocked)).toHaveLength(2);
    deliveries = [];

    const response = await block(blocked);
    await settle();

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      id: expect.any(String),
      actorUri: blocked,
      actorIdentifier: `blocked${testCount}@remote.example`,
      calendarId: null,
      createdAt: expect.any(String),
    });
    expect(await followedBy(blocked)).toEqual([]);
    expect(await followedBy(bystander)).toEqual([first.id, second.id].sort());
    expect(sent()).toEqual([
      [inboxOf(blocked), 'Reject', first.actorUri],
      [inboxOf(blocked), 'Reject', second.actorUri],
    ].sort());
    for (const { activity } of deliveries) {
      expect(activity.object).toEqual({ type: 'Follow', actor: blocked, object: activity.actor });
    }

    // A calendar that did not exist when the block was made is covered too.
    const later = await createCalendar(`followblockslater${testCount}`);
    for (const calendar of [first, second, later]) {
      deliveries = [];
      await receiveFollow(calendar, blocked);
      expect(sent()).toEqual([[inboxOf(blocked), 'Reject', calendar.actorUri]]);
    }
    expect(await followedBy(blocked)).toEqual([]);
  });

  it('ends the follows of a calendar on this instance, and refuses it when it follows again', async () => {
    const follower = await createCalendar(`followblockslocal${testCount}`);
    // A second follower shows that the next event does reach followers here.
    const bystander = await createCalendar(`followblocksbystander${testCount}`);
    expect((await follow(bystander, first)).status).toBe(200);
    expect((await follow(follower, first)).status).toBe(200);
    await waitFor(async () => (await followedBy(follower.actorUri)).length === 1, { label: 'local follower row' });
    await settle();
    expect(await FollowingCalendarEntity.count({ where: { calendar_id: follower.id } })).toBe(1);

    // A bare name is a calendar on this instance.
    const response = await block(follower.urlName);
    await settle();

    expect(response.status).toBe(201);
    expect(response.body.actorUri).toBe(follower.actorUri);
    expect(await followedBy(follower.actorUri)).toEqual([]);
    expect(await FollowingCalendarEntity.count({ where: { calendar_id: follower.id } })).toBe(0);

    // The follow API takes the new Follow; the Reject then removes its row.
    expect((await follow(follower, first)).status).toBe(200);
    await waitFor(
      async () => await FollowingCalendarEntity.count({ where: { calendar_id: follower.id } }) === 0,
      { label: 'following row removed after the refused Follow' },
    );
    await settle();

    expect(await followedBy(follower.actorUri)).toEqual([]);
    // One Reject for the follow the block ended, one for the refused Follow.
    expect(await ActivityPubOutboxMessageEntity.count({ where: { calendar_id: first.id, type: 'Reject' } })).toBe(2);

    const created = await env.authPost(ownerToken, '/api/v1/events', {
      calendarId: first.id,
      content: { en: { name: 'After the refused Follow', description: '' } },
      schedules: [{ start: '2030-05-08T18:00:00.000Z', eventEndTime: '2030-05-08T20:00:00.000Z', timezone: 'UTC' }],
    });
    expect(created.status).toBe(201);
    // The Create of the event and its paired Note.
    await waitFor(
      async () => await ActivityPubOutboxMessageEntity.count({ where: { calendar_id: first.id, type: 'Create' } }) === 2,
      { label: 'Create rows' },
    );
    await settle();
    const createsReceivedBy = (calendarId: string) =>
      ActivityPubInboxMessageEntity.count({ where: { calendar_id: calendarId, type: 'Create' } });
    expect(await createsReceivedBy(bystander.id)).toBe(2);
    expect(await createsReceivedBy(follower.id)).toBe(0);
    expect(deliveries).toEqual([]);
  });

  it('answers a repeat block with the existing one and sends nothing', async () => {
    const actorUri = remoteActor('repeat');
    await receiveFollow(first, actorUri);
    const created = await block(actorUri);
    await settle();
    deliveries = [];

    const repeated = await block(actorUri);
    await settle();

    expect(created.status).toBe(201);
    expect(repeated.status).toBe(200);
    expect(repeated.body).toEqual(created.body);
    expect(await BlockedActorEntity.count({ where: { actor_uri: actorUri } })).toBe(1);
    expect(deliveries).toEqual([]);
  });

  it('blocks the actor a handle resolves to', async () => {
    const actorUri = remoteActor('byhandle');
    get.withArgs(sinon.match('/.well-known/webfinger')).resolves({
      status: 200,
      data: { links: [{ rel: 'self', type: 'application/activity+json', href: actorUri }] },
    });

    const response = await block(`byhandle${testCount}@remote.example`);

    expect(response.status).toBe(201);
    expect(response.body.actorUri).toBe(actorUri);
  });

  it("lifts the instance-wide block only, sends nothing, and leaves a calendar's own block in force", async () => {
    const actorUri = remoteActor('undone');
    await BlockedActorEntity.create({ actor_uri: actorUri, calendar_id: first.id });
    const { body: { id } } = await block(actorUri);
    await settle();
    deliveries = [];

    const response = await unblock(id);
    await settle();

    expect(response.status).toBe(204);
    expect(deliveries).toEqual([]);
    expect((await BlockedActorEntity.findAll()).map(row => row.calendar_id)).toEqual([first.id]);

    await receiveFollow(first, actorUri);
    await receiveFollow(second, actorUri);
    expect(await followedBy(actorUri)).toEqual([second.id]);
  });

  it("answers 404 for a calendar's own block and for an unknown one", async () => {
    const own = await BlockedActorEntity.create({ actor_uri: remoteActor('owned'), calendar_id: first.id });

    for (const id of [own.id, uuidv4()]) {
      const response = await unblock(id);
      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('BlockedActorNotFoundError');
    }
    expect(await BlockedActorEntity.count()).toBe(1);
  });

  it('lists instance-wide blocks only, newest first, at most 100 a page', async () => {
    await BlockedActorEntity.bulkCreate(Array.from({ length: 101 }, (_, i) => ({
      actor_uri: remoteActor(`listed-${i}-`),
      calendar_id: null,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
    })));
    await BlockedActorEntity.create({ actor_uri: remoteActor('owned'), calendar_id: first.id });

    const byDefault = await list();
    const capped = await list('?pageSize=500');
    const last = await list('?page=2&pageSize=100');

    expect(byDefault.status).toBe(200);
    expect(byDefault.body.blockedActors).toHaveLength(50);
    expect(byDefault.body.blockedActors[0].actorUri).toBe(remoteActor('listed-100-'));
    expect(byDefault.body.pagination).toEqual({ currentPage: 1, totalPages: 3, totalCount: 101, limit: 50 });
    expect(capped.body.blockedActors).toHaveLength(100);
    expect(capped.body.pagination.limit).toBe(100);
    expect(last.body.blockedActors).toEqual([{
      id: expect.any(String),
      actorUri: remoteActor('listed-0-'),
      actorIdentifier: `listed-0-${testCount}@remote.example`,
      calendarId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    }]);
  });

  it.each([
    ['no actor', undefined],
    ['a blank actor', '  '],
    ['an actor that is not text', { uri: 'https://remote.example/users/a' }],
    ['neither a URI nor a handle', 'not a handle'],
    ['a URI with a query', 'https://remote.example/actor?id=1'],
    ['a URI too long to store', `https://remote.example/users/${'a'.repeat(255)}`],
  ])('answers 400 to %s', async (_label, actor) => {
    const response = await block(actor);

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('InvalidRemoteCalendarIdentifierError');
    expect(await BlockedActorEntity.count()).toBe(0);
  });

  it.each([
    ['its server does not know it', 'RemoteCalendarNotFoundError', { response: { status: 404 } }],
    ['its server cannot be reached', 'RemoteDomainUnreachableError', { code: 'ENOTFOUND' }],
    ['its server fails', 'RemoteProfileFetchError', { response: { status: 500 } }],
  ])('answers 400 to a handle when %s', async (_label, errorName, failure) => {
    get.withArgs(sinon.match('/.well-known/webfinger')).rejects(Object.assign(new Error('lookup failed'), failure));

    const response = await block('nobody@remote.example');

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe(errorName);
    expect(response.body.error).not.toContain('lookup failed');
    expect(await BlockedActorEntity.count()).toBe(0);
  });

  it('answers 400 to a handle whose server has no ActivityPub actor for it', async () => {
    get.withArgs(sinon.match('/.well-known/webfinger')).resolves({ status: 200, data: { links: [] } });

    const response = await block('nobody@remote.example');

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('ActivityPubNotSupportedError');
  });

  it('answers an unexpected error with a generic 500', async () => {
    sandbox.stub(BlockedActorEntity, 'findOrCreate').rejects(new Error('internal detail'));

    const response = await block(remoteActor('failing'));

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'An unexpected error occurred', errorName: 'UnknownError' });
  });

  it('answers 400 to a block id that is not a UUID', async () => {
    const response = await unblock('not-a-uuid');

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('ValidationError');
  });

  it('refuses an account that is not an administrator, and a request with no token', async () => {
    const stored = await BlockedActorEntity.create({ actor_uri: remoteActor('guarded'), calendar_id: null });

    for (const response of [
      await block(remoteActor('other'), ownerToken),
      await list('', ownerToken),
      await unblock(stored.id, ownerToken),
    ]) {
      expect(response.status).toBe(403);
    }
    for (const response of [
      await request(env.app).post(ROUTE).send({ actor: remoteActor('other') }),
      await request(env.app).get(ROUTE),
      await request(env.app).delete(`${ROUTE}/${stored.id}`),
    ]) {
      expect(response.status).toBe(401);
    }
    expect((await BlockedActorEntity.findAll()).map(row => row.id)).toEqual([stored.id]);
  });
});
