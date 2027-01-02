/**
 * A calendar's editor removes and blocks a follower, lists the blocks and
 * lifts one, over the real HTTP routes.
 *
 * Everything runs on the server's own event bus: calendars, events, blocks and
 * inbound Follows all arrive as HTTP requests, and outbound activities go
 * through the real outbox. Remote peers are stubbed at the axios boundary,
 * where each delivery is recorded. The private-address check is mocked out
 * because the peers' hosts do not resolve.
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

const FOLLOWED_EVENT = 'activitypub:calendar:followed';

interface TestCalendar {
  id: string;
  urlName: string;
  actorUri: string;
}

interface Delivery {
  inbox: string;
  activity: Record<string, any>;
}

describe('Blocking a follower (integration)', () => {
  let env: TestEnvironment;
  let ownerToken: string;
  let strangerToken: string;
  let calendar: TestCalendar;
  let testCount = 0;

  let sandbox: sinon.SinonSandbox;
  let emit: sinon.SinonSpy;
  let recordActivity: sinon.SinonSpy;
  let deliveries: Delivery[];

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const configurationInterface = new ConfigurationInterface();
    const accountService = new AccountService(new EventEmitter(), configurationInterface, new SetupInterface(configurationInterface), new EmailInterface());
    await accountService._setupAccount('follower-block-owner@pavillion.dev', 'testpassword');
    await accountService._setupAccount('follower-block-stranger@pavillion.dev', 'testpassword');
    ownerToken = await env.login('follower-block-owner@pavillion.dev', 'testpassword');
    strangerToken = await env.login('follower-block-stranger@pavillion.dev', 'testpassword');
  });

  beforeEach(async () => {
    vi.stubEnv('SKIP_SIGNATURES', 'true');
    deliveries = [];
    sandbox = sinon.createSandbox();
    emit = sandbox.spy(EventEmitter.prototype, 'emit');
    recordActivity = sandbox.spy(NotificationService.prototype, 'recordActivity');
    sandbox.stub(axios, 'get').callsFake(async (url: string) => ({ status: 200, data: { inbox: inboxOf(url) } }));
    sandbox.stub(axios, 'post').callsFake(async (url: string, body?: unknown) => {
      deliveries.push({ inbox: url, activity: JSON.parse(String(body)) });
      return { status: 202, data: '' };
    });

    testCount++;
    calendar = await createCalendar(ownerToken, `followerblock${testCount}`);
  });

  afterEach(async () => {
    await settle();
    sandbox.restore();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await env.cleanup();
  });

  /** The inbox the stubbed peer of an actor advertises, whatever form its URI takes. */
  const inboxOf = (actorUri: string) => `${new URL(actorUri).href}/inbox`;

  /** An actor URI on a peer, unique to the running test. */
  const remoteActor = (name: string) => `https://remote.example/calendars/${name}${testCount}`;

  const followedPayloads = () => emit.getCalls().filter(call => call.args[0] === FOLLOWED_EVENT).map(call => call.args[1]);

  /**
   * Waits until every stored activity is processed and every follow
   * notification is written. The test database has one connection, so a
   * notification transaction still open would break the next request's.
   */
  async function settle(): Promise<void> {
    await waitFor(
      async () => await ActivityPubInboxMessageEntity.count({ where: { processed_time: null } }) === 0
        && await ActivityPubOutboxMessageEntity.count({ where: { processed_time: null } }) === 0
        && recordActivity.callCount === followedPayloads().length,
      { label: 'activities and notifications settled' },
    );
    await Promise.allSettled(recordActivity.returnValues);
  }

  async function createCalendar(token: string, urlName: string): Promise<TestCalendar> {
    const response = await env.authPost(token, '/api/v1/calendars', { urlName, languages: 'en' });
    expect(response.status).toBe(200);
    const actor = await waitFor(
      async () => CalendarActorEntity.findOne({ where: { calendar_id: response.body.id, actor_type: 'local' } }),
      { label: `local actor of ${urlName}` },
    );
    return { id: response.body.id, urlName, actorUri: actor.actor_uri };
  }

  /** Delivers a Follow of the calendar from a remote actor, and waits for the answer to go out. */
  async function receiveFollow(actorUri: string): Promise<void> {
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

  /** The calendar's follower rows for exactly this stored actor URI. */
  const followersFrom = (actorUri: string) => FollowerCalendarEntity.findAll({
    where: { calendar_id: calendar.id },
    include: [{ model: CalendarActorEntity, as: 'calendarActor', where: { actor_uri: actorUri }, required: true }],
  });

  /** Has a remote actor follow the calendar, and returns the follower row's id. */
  async function addFollower(actorUri: string): Promise<string> {
    await receiveFollow(actorUri);
    const [follower] = await followersFrom(actorUri);
    expect(follower, `${actorUri} follows the calendar`).toBeDefined();
    return follower.id;
  }

  /** Has a calendar on this instance follow the calendar under test, through the follow API. */
  const follow = (follower: TestCalendar, token: string) =>
    env.authPost(token, '/api/v1/social/follows', {
      calendarId: follower.id,
      remoteCalendar: `${calendar.urlName}@${new URL(calendar.actorUri).hostname}`,
    });

  /** Creates an event on the calendar under test, and waits for it to reach every follower. */
  async function publishEvent(name: string): Promise<void> {
    const created = await env.authPost(ownerToken, '/api/v1/events', {
      calendarId: calendar.id,
      content: { en: { name, description: '' } },
      schedules: [{ start: '2030-05-08T18:00:00.000Z', eventEndTime: '2030-05-08T20:00:00.000Z', timezone: 'UTC' }],
    });
    expect(created.status).toBe(201);
    // The Create of the event and its paired Note.
    await waitFor(
      async () => await ActivityPubOutboxMessageEntity.count({ where: { calendar_id: calendar.id, type: 'Create' } }) === 2,
      { label: 'Create rows' },
    );
    await settle();
  }

  const block = (followerId: string, { token = ownerToken, calendarId = calendar.id } = {}) =>
    env.authPost(token, `/api/v1/social/followers/${followerId}/block`, { calendarId });

  const list = (query = '', token = ownerToken) =>
    env.authGet(token, `/api/v1/social/blocked-followers?calendarId=${calendar.id}${query}`);

  const unblock = (blockId: string, token = ownerToken) =>
    env.authDelete(token, `/api/v1/social/blocked-followers/${blockId}?calendarId=${calendar.id}`);

  it('removes the follower with a Reject, refuses its later Follows, and accepts one after Undo', async () => {
    const blocked = remoteActor('blocked');
    const bystander = remoteActor('bystander');
    const followerId = await addFollower(blocked);
    await addFollower(bystander);
    deliveries = [];

    const response = await block(followerId);
    await settle();

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ actorUri: blocked, calendarId: calendar.id });
    expect(await followersFrom(blocked)).toHaveLength(0);
    expect(await followersFrom(bystander)).toHaveLength(1);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].inbox).toBe(inboxOf(blocked));
    expect(deliveries[0].activity).toMatchObject({
      type: 'Reject',
      actor: calendar.actorUri,
      object: { type: 'Follow', actor: blocked, object: calendar.actorUri },
    });

    // The calendar's next event reaches the other follower only.
    deliveries = [];
    await publishEvent('After the block');
    expect(deliveries.map(d => [d.inbox, d.activity.type, d.activity.object.type])).toEqual([
      [inboxOf(bystander), 'Create', 'Event'],
      [inboxOf(bystander), 'Create', 'Note'],
    ]);

    // A new Follow is refused.
    deliveries = [];
    emit.resetHistory();
    recordActivity.resetHistory();
    await receiveFollow(blocked);
    expect(deliveries.map(d => [d.inbox, d.activity.type])).toEqual([[inboxOf(blocked), 'Reject']]);
    expect(await followersFrom(blocked)).toHaveLength(0);
    expect(followedPayloads()).toEqual([]);

    // Undo sends nothing and restores nothing; the next Follow is accepted.
    deliveries = [];
    const undone = await unblock(response.body.id);
    await settle();
    expect(undone.status).toBe(204);
    expect(deliveries).toEqual([]);
    expect(await followersFrom(blocked)).toHaveLength(0);

    await receiveFollow(blocked);
    expect(deliveries.map(d => [d.inbox, d.activity.type])).toEqual([[inboxOf(blocked), 'Accept']]);
    expect(await followersFrom(blocked)).toHaveLength(1);
    expect(followedPayloads()).toHaveLength(1);
  });

  it("removes a same-instance follower's own following row, and again when it follows after the block", async () => {
    const follower = await createCalendar(strangerToken, `followerblocklocal${testCount}`);
    // A second follower shows that the next event does reach followers here.
    const bystander = await createCalendar(ownerToken, `followerblockbystander${testCount}`);
    expect((await follow(bystander, ownerToken)).status).toBe(200);
    expect((await follow(follower, strangerToken)).status).toBe(200);
    const [row] = await waitFor(
      async () => {
        const rows = await followersFrom(follower.actorUri);
        return rows.length > 0 && rows;
      },
      { label: 'local follower row' },
    );
    await settle();
    const following = await FollowingCalendarEntity.findAll({
      where: { calendar_id: follower.id },
      include: [{ model: CalendarActorEntity, as: 'calendarActor' }],
    });
    expect(following).toHaveLength(1);
    // The Reject must match a 'local' actor row; a 'remote' one would not show that.
    expect(following[0].calendarActor.actor_type).toBe('local');

    const response = await block(row.id);
    await settle();

    expect(response.status).toBe(201);
    expect(await followersFrom(follower.actorUri)).toHaveLength(0);
    expect(await FollowingCalendarEntity.count({ where: { calendar_id: follower.id } })).toBe(0);

    // The follow API takes the new Follow; the Reject then removes its row.
    emit.resetHistory();
    recordActivity.resetHistory();
    expect((await follow(follower, strangerToken)).status).toBe(200);
    await waitFor(
      async () => await FollowingCalendarEntity.count({ where: { calendar_id: follower.id } }) === 0,
      { label: 'following row removed after the refused Follow' },
    );
    await settle();

    expect(await followersFrom(follower.actorUri)).toHaveLength(0);
    // One Reject for the follow the block ended, one for the refused Follow.
    expect(await ActivityPubOutboxMessageEntity.count({ where: { calendar_id: calendar.id, type: 'Reject' } })).toBe(2);
    expect(followedPayloads()).toEqual([]);

    await publishEvent('After the refused Follow');
    const createsReceivedBy = (calendarId: string) =>
      ActivityPubInboxMessageEntity.count({ where: { calendar_id: calendarId, type: 'Create' } });
    expect(await createsReceivedBy(bystander.id)).toBe(2);
    expect(await createsReceivedBy(follower.id)).toBe(0);
    expect(deliveries).toEqual([]);
  });

  it('lets an editor who is not the owner block a follower', async () => {
    const granted = await env.authPost(ownerToken, `/api/v1/calendars/${calendar.id}/editors`, {
      email: 'follower-block-stranger@pavillion.dev',
    });
    expect(granted.status).toBe(201);
    // The grant notifies the new editor. Let that finish, and leave it out of
    // the follow notifications that settle() counts.
    await waitFor(async () => recordActivity.callCount === 1, { label: 'editor notification' });
    await Promise.allSettled(recordActivity.returnValues);
    recordActivity.resetHistory();
    const actorUri = remoteActor('editorblocked');
    const followerId = await addFollower(actorUri);

    const response = await block(followerId, { token: strangerToken });
    await settle();

    expect(response.status).toBe(201);
    expect(await followersFrom(actorUri)).toHaveLength(0);
    expect(await BlockedActorEntity.count({ where: { actor_uri: actorUri, calendar_id: calendar.id } })).toBe(1);
  });

  it('refuses a Follow whose actor differs only by host case and an explicit default port', async () => {
    const actorUri = remoteActor('variant');
    await block(await addFollower(actorUri));
    await settle();
    deliveries = [];
    const variant = actorUri.replace('https://remote.example/', 'https://Remote.Example:443/');

    await receiveFollow(variant);

    expect(deliveries.map(d => [d.inbox, d.activity.type])).toEqual([[inboxOf(actorUri), 'Reject']]);
    expect(await FollowerCalendarEntity.count({ where: { calendar_id: calendar.id } })).toBe(0);
  });

  it('answers 200 with the existing block when the actor was already blocked', async () => {
    const actorUri = remoteActor('raced');
    const first = await block(await addFollower(actorUri));
    await settle();
    // A follow that slipped past the block, as a race can leave.
    const actor = await CalendarActorEntity.findOne({ where: { actor_uri: actorUri } });
    const raced = await FollowerCalendarEntity.create({ id: uuidv4(), calendar_id: calendar.id, calendar_actor_id: actor!.id });

    const second = await block(raced.id);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await followersFrom(actorUri)).toHaveLength(0);
  });

  it('lists 50 blocks a page by default and at most 100', async () => {
    await BlockedActorEntity.bulkCreate(Array.from({ length: 101 }, (_, i) => ({
      actor_uri: remoteActor(`listed-${i}-`),
      calendar_id: calendar.id,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
    })));

    const byDefault = await list();
    const capped = await list('&pageSize=500');
    const second = await list('&page=2&pageSize=100');

    expect(byDefault.status).toBe(200);
    expect(byDefault.body.blockedActors).toHaveLength(50);
    expect(byDefault.body.pagination).toEqual({ currentPage: 1, totalPages: 3, totalCount: 101, limit: 50 });
    expect(capped.body.blockedActors).toHaveLength(100);
    expect(capped.body.pagination.limit).toBe(100);
    expect(second.body.blockedActors).toEqual([{
      id: expect.any(String),
      actorUri: remoteActor('listed-0-'),
      actorIdentifier: `listed-0-${testCount}@remote.example`,
      calendarId: calendar.id,
      createdAt: '2026-01-01T00:00:00.000Z',
    }]);
  });

  it('answers 401 to a request with no token', async () => {
    const actorUri = remoteActor('anonymous');
    const followerId = await addFollower(actorUri);
    const stored = await BlockedActorEntity.create({ actor_uri: remoteActor('anonymousblock'), calendar_id: calendar.id });

    for (const response of [
      await request(env.app).post(`/api/v1/social/followers/${followerId}/block`).send({ calendarId: calendar.id }),
      await request(env.app).get(`/api/v1/social/blocked-followers?calendarId=${calendar.id}`),
      await request(env.app).delete(`/api/v1/social/blocked-followers/${stored.id}?calendarId=${calendar.id}`),
    ]) {
      expect(response.status).toBe(401);
    }
    expect(await followersFrom(actorUri)).toHaveLength(1);
    expect(await BlockedActorEntity.findByPk(stored.id)).not.toBeNull();
  });

  it('answers 403 to an account that cannot edit the calendar', async () => {
    const actorUri = remoteActor('guarded');
    const followerId = await addFollower(actorUri);
    const stored = await BlockedActorEntity.create({ actor_uri: remoteActor('guardedblock'), calendar_id: calendar.id });

    for (const response of [
      await block(followerId, { token: strangerToken }),
      await list('', strangerToken),
      await unblock(stored.id, strangerToken),
    ]) {
      expect(response.status).toBe(403);
      expect(response.body.errorName).toBe('InsufficientCalendarPermissionsError');
    }
    expect(await followersFrom(actorUri)).toHaveLength(1);
    expect(await BlockedActorEntity.count({ where: { calendar_id: calendar.id } })).toBe(1);
  });

  it("answers 404 for another calendar's follower", async () => {
    const actorUri = remoteActor('elsewhere');
    const followerId = await addFollower(actorUri);
    const other = await createCalendar(ownerToken, `followerblockother${testCount}`);

    const response = await block(followerId, { calendarId: other.id });

    expect(response.status).toBe(404);
    expect(response.body.errorName).toBe('FollowRelationshipNotFoundError');
    expect(await followersFrom(actorUri)).toHaveLength(1);
  });

  it("answers 404 for another calendar's block and for an instance-wide one", async () => {
    const other = await createCalendar(ownerToken, `followerblockother${testCount}`);
    for (const calendarId of [other.id, null]) {
      const stored = await BlockedActorEntity.create({ actor_uri: remoteActor('notours'), calendar_id: calendarId });

      const response = await unblock(stored.id);

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('BlockedActorNotFoundError');
      expect(await BlockedActorEntity.findByPk(stored.id)).not.toBeNull();
    }
  });

  it('answers 400, and keeps the follower, when its canonical address is longer than the column', async () => {
    // Canonicalising percent-encodes each 'é' to six characters: 76 stored, 256 canonical.
    const longAddress = 'https://remote.example/calendars/' + 'é'.repeat(36) + 'aaaaaaa';
    expect(new URL(longAddress).href).toHaveLength(256);
    const followerId = await addFollower(longAddress);

    const response = await block(followerId);

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('InvalidRemoteCalendarIdentifierError');
    expect(await followersFrom(longAddress)).toHaveLength(1);
  });

  it('answers 400 for an id that is not a UUID', async () => {
    for (const response of [await block('not-a-uuid'), await unblock('not-a-uuid')]) {
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    }
  });
});
