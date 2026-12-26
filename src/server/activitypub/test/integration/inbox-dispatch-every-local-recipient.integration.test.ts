import { describe, it, expect, afterEach, beforeAll, beforeEach, afterAll, vi } from 'vitest';

// The signed-request path resolves the remote actor's hostname before the
// (stubbed) key fetch and pins the connection to the address it validated.
// The remote hostname here is fictional, so DNS is mocked to answer every
// name with one public address. vi.mock is hoisted, so ip-validation captures
// the mock when it promisifies dns.lookup at load time.
vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns') & { default: typeof import('dns') }>();
  return { ...actual, default: { ...actual.default, lookup: vi.fn() } };
});

import request from 'supertest';
import sinon from 'sinon';
import axios from 'axios';
import httpSignature from 'http-signature';
import express from 'express';
import { EventEmitter } from 'events';
import dns from 'dns';
import { mockDnsLookup, PUBLIC_IP } from '@/server/activitypub/test/helper/pinned-dns';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import { createFollowingRelationship } from '@/server/common/test/helpers/database';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import { NoteObject } from '@/server/activitypub/model/object/note';
import ActivityPubService from '@/server/activitypub/service/server';
import AccountService from '@/server/accounts/service/account';
import ActivityPubInterface from '@/server/activitypub/interface';
import AccountsInterface from '@/server/accounts/interface';
import { EventEntity } from '@/server/calendar/entity/event';
import {
  ActivityPubInboxMessageEntity,
  ActivityPubOutboxMessageEntity,
  RepostDismissalEntity,
  SharedEventEntity,
} from '@/server/activitypub/entity/activitypub';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import CalendarInterface from '@/server/calendar/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';

const findInboxForCalendar = async (calendarName: string, app: express.Application): Promise<string> => {
  const webFingerResponse = await request(app).get(`/.well-known/webfinger?resource=acct:${calendarName}@pavillion.dev`);
  expect(webFingerResponse.status, 'webfinger lookup succeeded').toBe(200);

  const profileLink = webFingerResponse.body.links.find((link: any) => link.rel === 'self');
  expect(profileLink, 'found an inbox url').toBeDefined();

  const profileResponse = await request(app).get(profileLink.href.replace('https://pavillion.dev', ''));
  expect(profileResponse.status, 'actor document fetched').toBe(200);

  return profileResponse.body.inbox.replace('https://pavillion.dev', '');
};

describe('ActivityPub inbox dispatch when two local calendars follow one remote', () => {
  let env: TestEnvironment;
  let account: Account;
  let calendarInterface: CalendarInterface;
  let activityPubService: ActivityPubService;
  let firstFollower: Calendar;
  let secondFollower: Calendar;
  const firstFollowerName = 'firstfollower';
  const secondFollowerName = 'secondfollower';
  const userEmail = 'twofollowers@pavillion.dev';
  const userPassword = 'testpassword';
  const sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    // listEvents reads shared-event links through the AP interface.
    calendarInterface.setActivityPubInterface(
      new ActivityPubInterface(eventBus, calendarInterface, new AccountsInterface()),
    );
    activityPubService = new ActivityPubService(eventBus, calendarInterface, new AccountsInterface());
    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());

    const accountInfo = await accountService._setupAccount(userEmail, userPassword);
    account = accountInfo.account;
    firstFollower = await calendarInterface.createCalendar(account, firstFollowerName);
    secondFollower = await calendarInterface.createCalendar(account, secondFollowerName);
  });

  beforeEach(() => {
    mockDnsLookup(vi.mocked(dns.lookup), [PUBLIC_IP]);
  });

  afterEach(() => {
    sandbox.restore();
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  // Invariant (DEC-013): every local recipient of an activity is dispatched
  // to. The design is one `ap_inbox` row per (recipient calendar, activity).
  // The table is keyed on (calendar_id, id), so the second follower's
  // delivery gets its own row and its own dispatch rather than collapsing onto
  // the first follower's.
  it('delivers one Create(Event) to both local followers of the same remote calendar', async () => {
    const remoteDomain = 'remotedomain.dev';
    const remoteCalendar = 'sharedsource';
    const remoteActorUri = `https://${remoteDomain}/calendars/${remoteCalendar}`;
    const remoteEventUrl = `https://${remoteDomain}/api/v1/events/shared-1`;
    const activityId = `${remoteEventUrl}/create`;

    // The relationship gate admits Creates only from a followed calendar;
    // auto_repost_originals=true on both so each is expected to repost.
    await createFollowingRelationship(firstFollower.id, remoteActorUri, true, false);
    await createFollowingRelationship(secondFollower.id, remoteActorUri, true, false);

    const firstInboxUrl = await findInboxForCalendar(firstFollowerName, env.app);
    const secondInboxUrl = await findInboxForCalendar(secondFollowerName, env.app);
    const getStub = sandbox.stub(axios, 'get');
    sandbox.stub(httpSignature, 'verifySignature').returns(true);
    env.stubRemoteCalendar(getStub, remoteDomain, remoteCalendar);

    // processCreateEvent verifies ownership by re-fetching the object from
    // its origin; serve the remote event document from the axios stub.
    getStub.withArgs(remoteEventUrl).resolves({
      status: 200,
      data: { id: remoteEventUrl, type: 'Event', attributedTo: remoteActorUri },
    });

    const createActivity = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: activityId,
      type: 'Create',
      actor: remoteActorUri,
      object: {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: remoteEventUrl,
        type: 'Event',
        attributedTo: remoteActorUri,
        to: [AS_PUBLIC],
        content: { en: { name: 'Shared Event', description: 'x' } },
      },
    };

    // A peer addresses one activity to each follower's inbox: the same
    // activity id arrives at both local inboxes.
    const auth = env.fakeRemoteAuth(remoteDomain, remoteCalendar);
    const firstResponse = await env.signedPost(firstInboxUrl, auth, createActivity);
    expect(firstResponse.status, 'first follower inbox accepted the delivery').toBe(200);
    const secondResponse = await env.signedPost(secondInboxUrl, auth, createActivity);
    expect(secondResponse.status, 'second follower inbox accepted the delivery').toBe(200);

    // The emit happens inside the awaited inbox POST, so poll for each
    // recipient's row reaching a terminal processed state.
    const firstRow = await waitFor(async () => {
      const row = await ActivityPubInboxMessageEntity.findOne({
        where: { calendar_id: firstFollower.id, id: activityId },
      });
      return row?.processed_status ? row : null;
    });
    expect(firstRow.processed_status, 'first follower processed the activity').toBe('ok');

    const secondRow = await waitFor(async () => {
      const row = await ActivityPubInboxMessageEntity.findOne({
        where: { calendar_id: secondFollower.id, id: activityId },
      });
      return row?.processed_status ? row : null;
    }).catch(() => null);
    expect(secondRow, 'second follower has its own processed ap_inbox row for the activity').not.toBeNull();
    expect(secondRow!.processed_status, 'second follower processed the activity').toBe('ok');

    const entity = await EventEntity.findOne({ where: { event_source_url: remoteEventUrl } });
    expect(entity, 'remote event was ingested once').not.toBeNull();

    for (const follower of [firstFollower, secondFollower]) {
      const label = follower.urlName;

      const share = await SharedEventEntity.findOne({ where: { event_id: entity!.id, calendar_id: follower.id } });
      expect(share, `${label}: auto-repost recorded a shared event`).not.toBeNull();
      expect(share!.auto_posted, `${label}: share was auto-posted`).toBe(true);

      const visible = await calendarInterface.listEvents(follower);
      expect(visible.find(e => e.id === entity!.id), `${label}: event is visible on the calendar`).toBeDefined();

      const announce = await ActivityPubOutboxMessageEntity.findOne({
        where: { calendar_id: follower.id, type: 'Announce' },
      });
      expect(announce, `${label}: repost was queued in the outbox as an Announce`).not.toBeNull();
      expect((announce!.message as any).object, `${label}: Announce carries the canonical event IRI`).toBe(remoteEventUrl);
    }
  });

  it('retracts both local followers\' reposts when the origin\'s Delete reaches each of them', async () => {
    const remoteDomain = 'remotedomain.dev';
    const remoteCalendar = 'deletingsource';
    const remoteActorUri = `https://${remoteDomain}/calendars/${remoteCalendar}`;
    const remoteEventUrl = `https://${remoteDomain}/api/v1/events/deleted-1`;
    const createId = `${remoteEventUrl}/create`;
    const deleteId = `${remoteEventUrl}/delete`;
    const followers = [firstFollower, secondFollower];

    const inboxUrls = new Map<string, string>();
    for (const follower of followers) {
      await createFollowingRelationship(follower.id, remoteActorUri, true, false);
      inboxUrls.set(follower.id, await findInboxForCalendar(follower.urlName, env.app));
    }
    const getStub = sandbox.stub(axios, 'get');
    sandbox.stub(httpSignature, 'verifySignature').returns(true);
    env.stubRemoteCalendar(getStub, remoteDomain, remoteCalendar);
    getStub.withArgs(remoteEventUrl).resolves({
      status: 200,
      data: { id: remoteEventUrl, type: 'Event', attributedTo: remoteActorUri },
    });
    const auth = env.fakeRemoteAuth(remoteDomain, remoteCalendar);

    const deliver = async (follower: Calendar, activity: { id: string }) => {
      const response = await env.signedPost(inboxUrls.get(follower.id)!, auth, activity);
      expect(response.status, `${follower.urlName}: inbox accepted the delivery`).toBe(200);
      const row = await waitFor(async () => {
        const found = await ActivityPubInboxMessageEntity.findOne({
          where: { calendar_id: follower.id, id: activity.id },
        });
        return found?.processed_status ? found : null;
      });
      expect(row.processed_status, `${follower.urlName}: processed ${activity.id}`).toBe('ok');
    };

    for (const follower of followers) {
      await deliver(follower, {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: createId,
        type: 'Create',
        actor: remoteActorUri,
        object: {
          id: remoteEventUrl,
          type: 'Event',
          attributedTo: remoteActorUri,
          to: [AS_PUBLIC],
          content: { en: { name: 'Doomed Event', description: 'x' } },
        },
      } as { id: string });
    }

    const eventId = (await EventEntity.findOne({ where: { event_source_url: remoteEventUrl } }))!.id;

    // Each repost is served before the Delete, so its later absence is meaningful.
    const reposts = new Map<string, { shareId: string; totalItems: number }>();
    for (const follower of followers) {
      const share = await SharedEventEntity.findOne({ where: { event_id: eventId, calendar_id: follower.id } });
      expect(share, `${follower.urlName}: auto-repost recorded a share`).not.toBeNull();
      // Wait for the paired Create(Note) too: totalItems counts processed rows only.
      await waitFor(async () => {
        const pending = await ActivityPubOutboxMessageEntity.count({
          where: { calendar_id: follower.id, processed_time: null },
        });
        return pending === 0 ? true : null;
      });
      const { items, totalItems } = await activityPubService.readOutbox(follower.id);
      expect(items.map(item => item.id), `${follower.urlName}: Announce is served`).toContain(share!.id);
      reposts.set(follower.id, { shareId: share!.id, totalItems });
    }

    // One after the other: the second recipient arrives after the event is gone.
    for (const follower of followers) {
      await deliver(follower, {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: deleteId,
        type: 'Delete',
        actor: remoteActorUri,
        object: remoteEventUrl,
      } as { id: string });
    }

    for (const follower of followers) {
      const label = follower.urlName;
      const { shareId, totalItems: totalBefore } = reposts.get(follower.id)!;

      const undo = await ActivityPubOutboxMessageEntity.findByPk(`${shareId}/undo`);
      expect(undo, `${label}: the repost's Undo was recorded`).not.toBeNull();
      expect(undo!.type).toBe('Undo');
      expect(undo!.calendar_id).toBe(follower.id);
      expect((undo!.message as any).object).toBe(shareId);

      const noteUrl = NoteObject.noteUrl(follower, eventId);
      const noteDelete = await waitFor(async () => {
        const row = await ActivityPubOutboxMessageEntity.findByPk(`${noteUrl}/delete`);
        return row?.processed_time ? row : null;
      });
      expect(noteDelete.type).toBe('Delete');
      expect(noteDelete.calendar_id).toBe(follower.id);
      expect(noteDelete.message).toMatchObject({
        object: noteUrl,
        to: [AS_PUBLIC],
        cc: [`${ActivityPubActor.actorUrl(follower)}/followers`],
      });

      const { items, totalItems } = await activityPubService.readOutbox(follower.id);
      expect(items.map(item => item.id), `${label}: Announce is no longer served`).not.toContain(shareId);
      expect(items.map(item => item.type), `${label}: no Undo is served`).not.toContain('Undo');
      // The Announce leaves the collection and the public Delete(Note) joins it.
      expect(totalItems, `${label}: only the Delete(Note) replaced the Announce`).toBe(totalBefore);
    }

    expect(await RepostDismissalEntity.count({ where: { event_id: eventId } })).toBe(0);
    expect(await SharedEventEntity.count({ where: { event_id: eventId } })).toBe(0);
    expect(await EventEntity.findByPk(eventId)).toBeNull();
    expect(await EventObjectEntity.count({ where: { ap_id: remoteEventUrl } })).toBe(0);
  });
});
