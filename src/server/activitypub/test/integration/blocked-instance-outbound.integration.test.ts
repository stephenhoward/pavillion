/**
 * Outbox delivery to recipients on a blocked instance, against a real
 * database and the real block list.
 *
 * Rows are written through `addToOutbox` with an event bus nothing listens
 * to, and each test awaits `processOutboxMessage` itself, so "nothing was
 * requested" is asserted only once delivery has finished.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import axios from 'axios';
import config from 'config';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';

import { Calendar } from '@/common/model/calendar';
import ActivityPubInterface from '@/server/activitypub/interface';
import CalendarActorService from '@/server/activitypub/service/calendar_actor';
import { addToOutbox } from '@/server/activitypub/helper/outbox';
import CreateActivity from '@/server/activitypub/model/action/create';
import FlagActivity from '@/server/activitypub/model/action/flag';
import { ActivityPubActivity } from '@/server/activitypub/model/base';
import { ActivityPubOutboxMessageEntity, FollowerCalendarEntity } from '@/server/activitypub/entity/activitypub';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { AccountEntity } from '@/server/common/entity/account';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { BlockedInstanceEntity } from '@/server/moderation/entity/blocked_instance';
import AccountsInterface from '@/server/accounts/interface';
import CalendarInterface from '@/server/calendar/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import EmailInterface from '@/server/email/interface';
import ModerationInterface from '@/server/moderation/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

const DOMAIN = config.get<string>('domain');
const PEER = 'https://peer.example/calendars/follower';
const EVIL = 'https://evil.example/calendars/follower';
const EVIL_SUBDOMAIN = 'https://events.evil.example/calendars/follower';

/** The calendar's actor URI, as ActivityPubActor.actorUrl derives it. */
function calendarActorUri(calendar: Calendar): string {
  return `https://${DOMAIN}/calendars/${calendar.urlName}`;
}

/** Creates a local calendar with no followers. */
async function createLocalCalendar(urlName: string): Promise<Calendar> {
  const calendar = new Calendar(uuidv4(), urlName);
  await CalendarEntity.create({ id: calendar.id, url_name: urlName, account_id: uuidv4(), languages: 'en' });
  await CalendarActorEntity.create({
    id: uuidv4(),
    actor_type: 'local',
    calendar_id: calendar.id,
    actor_uri: calendarActorUri(calendar),
  });
  return calendar;
}

/** Makes the remote calendar at `actorUri` follow `calendar`; returns the follower row's id. */
async function addRemoteFollower(calendar: Calendar, actorUri: string): Promise<string> {
  const [actor] = await CalendarActorEntity.findOrCreate({
    where: { actor_uri: actorUri },
    defaults: {
      id: uuidv4(),
      actor_type: 'remote',
      calendar_id: null,
      actor_uri: actorUri,
      inbox_url: `${actorUri}/inbox`,
      remote_domain: new URL(actorUri).hostname,
    },
  });
  const follower = await FollowerCalendarEntity.create({
    id: uuidv4(),
    calendar_actor_id: actor.id,
    calendar_id: calendar.id,
  });
  return follower.id;
}

/** A Create(Event) by the calendar's own actor, addressed publicly. */
function publicCreate(calendar: Calendar, slug: string): CreateActivity {
  const actor = calendarActorUri(calendar);
  const activity = CreateActivity.fromObject({
    actor,
    object: { id: `${actor}/events/${slug}`, type: 'Event', attributedTo: actor },
  });
  if (!activity) {
    throw new Error('fixture: Create did not parse');
  }
  return activity.addressPublic(`${actor}/followers`);
}

describe('Outbox delivery to a blocked instance', () => {
  let env: TestEnvironment;
  let sandbox: sinon.SinonSandbox;
  let adminId: string;
  let moderationInterface: ModerationInterface;
  let activityPubInterface: ActivityPubInterface;
  /** Every URL requested, GET or POST, in call order. */
  let requested: string[];

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
    adminId = uuidv4();
    await AccountEntity.create({ id: adminId, username: 'block-admin', email: 'block-admin@example.com' });
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  beforeEach(async () => {
    await ActivityPubOutboxMessageEntity.destroy({ where: {} });
    await BlockedInstanceEntity.destroy({ where: {} });

    sandbox = sinon.createSandbox();
    requested = [];
    sandbox.stub(CalendarActorService.prototype, 'signActivity').callsFake(async (actorUri: string) => ({
      keyId: `${actorUri}#main-key`,
      signature: 'mock-signature-base64',
      algorithm: 'rsa-sha256',
      headers: '(request-target) host date digest',
      date: new Date().toUTCString(),
    }));
    sandbox.stub(axios, 'get').callsFake(async (url: string) => {
      requested.push(url);
      return { status: 200, data: { inbox: `${url}/inbox` } } as any;
    });
    sandbox.stub(axios, 'post').callsFake(async (url: string) => {
      requested.push(url);
      return { status: 202, data: {} } as any;
    });

    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    const accountsInterface = new AccountsInterface();
    moderationInterface = new ModerationInterface(
      eventBus,
      calendarInterface,
      accountsInterface,
      sandbox.createStubInstance(EmailInterface) as unknown as EmailInterface,
      sandbox.createStubInstance(ConfigurationInterface) as unknown as ConfigurationInterface,
      sandbox.createStubInstance(ActivityPubInterface) as unknown as ActivityPubInterface,
    );
    activityPubInterface = new ActivityPubInterface(
      eventBus,
      calendarInterface,
      accountsInterface,
      moderationInterface,
    );
  });

  afterEach(() => {
    sandbox.restore();
  });

  /** Writes `activity` to the calendar's outbox, delivers it, and returns the stored row. */
  async function deliver(calendar: Calendar, activity: ActivityPubActivity): Promise<ActivityPubOutboxMessageEntity> {
    await addToOutbox(new EventEmitter(), calendar, activity);
    const row = await ActivityPubOutboxMessageEntity.findByPk(activity.id);
    if (!row) {
      throw new Error(`fixture: outbox row ${activity.id} was not written`);
    }
    await activityPubInterface.processOutboxMessage(row);
    return row.reload();
  }

  it('skips a blocked follower, still reaches the others, and resumes after an unblock', async () => {
    const calendar = await createLocalCalendar('blockedoutbound');
    const evilFollowerId = await addRemoteFollower(calendar, EVIL);
    await addRemoteFollower(calendar, PEER);
    const block = await moderationInterface.blockInstance('evil.example', 'spam', adminId);

    const during = await deliver(calendar, publicCreate(calendar, 'during'));

    expect(requested).toEqual([PEER, `${PEER}/inbox`]);
    expect(during.processed_status).toBe('ok');
    const served = await activityPubInterface.readOutbox(calendar.id);
    expect(served.items.map(item => item.id)).toEqual([during.id]);

    await moderationInterface.unblockInstance(block.domain);
    requested = [];
    const after = await deliver(calendar, publicCreate(calendar, 'after'));

    expect([...requested].sort()).toEqual([EVIL, `${EVIL}/inbox`, PEER, `${PEER}/inbox`].sort());
    expect(after.processed_status).toBe('ok');
    const followers = await FollowerCalendarEntity.findAll({ where: { calendar_id: calendar.id } });
    expect(followers).toHaveLength(2);
    expect(followers.map(follower => follower.id)).toContain(evilFollowerId);
  });

  it('skips a follower on a subdomain of a blocked domain', async () => {
    const calendar = await createLocalCalendar('blockedsubdomain');
    await addRemoteFollower(calendar, EVIL_SUBDOMAIN);
    await moderationInterface.blockInstance('evil.example', 'spam', adminId);

    const row = await deliver(calendar, publicCreate(calendar, 'subdomain'));

    expect(requested).toEqual([]);
    expect(row.processed_status).toBe('ok');
  });

  it('does not send a Flag addressed to an actor on a blocked domain', async () => {
    const calendar = await createLocalCalendar('blockedflag');
    await moderationInterface.blockInstance('evil.example', 'spam', adminId);
    const flag = new FlagActivity(
      `https://${DOMAIN}/flags/${uuidv4()}`,
      calendarActorUri(calendar),
      `${EVIL}/events/reported`,
    );
    flag.to = [EVIL];

    const row = await deliver(calendar, flag);

    expect(requested).toEqual([]);
    expect(row.processed_status).toBe('ok');
  });
});
