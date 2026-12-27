import { describe, it, expect, assertType, beforeEach } from 'vitest';
import { UniqueConstraintError } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';

import CreateActivity from '@/server/activitypub/model/action/create';
import UpdateActivity from '@/server/activitypub/model/action/update';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import FollowActivity from '@/server/activitypub/model/action/follow';
import AnnounceActivity from '@/server/activitypub/model/action/announce';
import UndoActivity from '@/server/activitypub/model/action/undo';
import {
  ActivityPubInboxMessageEntity,
  RepostDismissalEntity,
  BlockedActorEntity,
} from '@/server/activitypub/entity/activitypub';
import { BlockedActor } from '@/common/model/follow';
import { CalendarActorEntity, type CalendarActor } from '@/server/activitypub/entity/calendar_actor';
import { EventEntity } from '@/server/calendar/entity/event';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import db from '@/server/common/entity/db';

describe('toModel', () => {
  it('should fail to make a message', async () => {
    let testEntity = ActivityPubInboxMessageEntity.build({
      type: 'NotAValidType',
    });

    expect( () => testEntity.toModel() ).toThrowError('Invalid message type: "NotAValidType"');
  });

  it('should make a create message', async () => {

    let testEntity = ActivityPubInboxMessageEntity.build({
      id: 'testId1',
      type: 'Create',
      message: {
        actor: 'https://example.com/users/1',
        object: { id: 'testObjectId' },
      },
    });

    assertType<CreateActivity>( testEntity.toModel() );
  });

  it('should make an update message', async () => {

    let testEntity = ActivityPubInboxMessageEntity.build({
      id: 'testId1',
      type: 'Update',
      message: {
        actor: 'https://example.com/users/1',
        object: { id: 'testObjectId' },
      },
    });

    assertType<UpdateActivity>( testEntity.toModel() );
  });

  it('should make a delete message', async () => {

    let testEntity = ActivityPubInboxMessageEntity.build({
      id: 'testId1',
      type: 'Delete',
      message: {
        actor: 'https://example.com/users/1',
        object: 'https://example.com/events/1',
      },
    });

    assertType<DeleteActivity>( testEntity.toModel() );
  });

  it('should make a follow message', async () => {

    let testEntity = ActivityPubInboxMessageEntity.build({
      id: 'testId1',
      type: 'Follow',
      message: {
        actor: 'https://example.com/users/1',
        object: 'https://example.com/users/2',
      },
    });

    assertType<FollowActivity>( testEntity.toModel() );
  });

  it('should make an announce message', async () => {

    let testEntity = ActivityPubInboxMessageEntity.build({
      id: 'testId1',
      type: 'Announce',
      message: {
        actor: 'https://example.com/users/1',
        object: 'https://example.com/events/1',
      },
    });

    assertType<AnnounceActivity>( testEntity.toModel() );
  });

  it('should make an undo message', async () => {

    let testEntity = ActivityPubInboxMessageEntity.build({
      id: 'testId1',
      type: 'Undo',
      message: {
        actor: 'https://example.com/users/1',
        object: 'https://example.com/activities/follow/1',
      },
    });

    assertType<UndoActivity>( testEntity.toModel() );
  });
});

/**
 * The column-name mapping is the one thing nothing else in the peer-page-URL
 * path exercises: the service tests hand-build a `toModel` stub rather than
 * calling the prototype method, and the integration test reads `page_url` back
 * through an explicit `attributes` list. A typo in either direction of this
 * mapping would survive both, so it is asserted against a real instance.
 */
describe('CalendarActorEntity page_url mapping', () => {
  it('exposes the stored column as pageUrl on the model', () => {
    const entity = CalendarActorEntity.build({
      id: uuidv4(),
      actor_type: 'remote',
      calendar_id: null,
      actor_uri: 'https://remote.example/calendars/events',
      page_url: 'https://remote.example/events',
    });

    expect(entity.toModel().pageUrl).toBe('https://remote.example/events');
  });

  it('maps a null column to a null model field', () => {
    const entity = CalendarActorEntity.build({
      id: uuidv4(),
      actor_type: 'remote',
      calendar_id: null,
      actor_uri: 'https://remote.example/calendars/events',
    });

    expect(entity.toModel().pageUrl).toBeNull();
  });

  it('writes the model field back onto the column', () => {
    const model: CalendarActor = {
      id: uuidv4(),
      actorType: 'remote',
      calendarId: null,
      remoteCalendarId: null,
      actorUri: 'https://remote.example/calendars/events',
      remoteDisplayName: null,
      remoteDomain: 'remote.example',
      inboxUrl: null,
      sharedInboxUrl: null,
      pageUrl: 'https://remote.example/events',
      lastFetched: null,
      publicKey: null,
      privateKey: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const entity = CalendarActorEntity.fromModel(model);

    expect(entity.page_url).toBe('https://remote.example/events');
    expect(entity.toModel().pageUrl).toBe('https://remote.example/events');
  });
});

describe('RepostDismissalEntity', () => {
  let calendarId: string;
  let eventId: string;

  beforeEach(async () => {
    await db.sync({ force: true });
    // Enable SQLite foreign-key enforcement so ON DELETE CASCADE is honored.
    // (SQLite :memory: defaults to foreign_keys = OFF.)
    await db.query('PRAGMA foreign_keys = ON');

    calendarId = uuidv4();
    await CalendarEntity.create({
      id: calendarId,
      url_name: 'dismissal_cal',
      languages: 'en',
    });

    eventId = uuidv4();
    await EventEntity.create({
      id: eventId,
      calendar_id: calendarId,
    });
  });

  it('allows inserting a dismissal for a valid (event_id, calendar_id) pair', async () => {
    const row = await RepostDismissalEntity.create({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: calendarId,
    });

    expect(row.event_id).toBe(eventId);
    expect(row.calendar_id).toBe(calendarId);
    expect(row.dismissed_at).toBeInstanceOf(Date);
  });

  it('rejects a duplicate (event_id, calendar_id) pair via the unique index', async () => {
    await RepostDismissalEntity.create({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: calendarId,
    });

    await expect(
      RepostDismissalEntity.create({
        id: uuidv4(),
        event_id: eventId,
        calendar_id: calendarId,
      }),
    ).rejects.toThrow();

    const count = await RepostDismissalEntity.count({
      where: { event_id: eventId, calendar_id: calendarId },
    });
    expect(count).toBe(1);
  });

  it('cascades and removes the dismissal row when its event is deleted', async () => {
    await RepostDismissalEntity.create({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: calendarId,
    });

    const before = await RepostDismissalEntity.count({ where: { event_id: eventId } });
    expect(before).toBe(1);

    await EventEntity.destroy({ where: { id: eventId } });

    const after = await RepostDismissalEntity.count({ where: { event_id: eventId } });
    expect(after).toBe(0);
  });
});

describe('BlockedActorEntity', () => {
  const actorUri = 'https://remote.example/calendars/events';
  let calendarId: string;

  beforeEach(async () => {
    await db.sync({ force: true });
    await db.query('PRAGMA foreign_keys = ON');

    calendarId = uuidv4();
    await CalendarEntity.create({
      id: calendarId,
      url_name: 'blocking_cal',
      languages: 'en',
    });
  });

  it('maps a stored calendar block to the model, deriving the identifier', async () => {
    const created = await BlockedActorEntity.create({ actor_uri: actorUri, calendar_id: calendarId });

    const model = (await BlockedActorEntity.findByPk(created.id))!.toModel();

    expect(model).toBeInstanceOf(BlockedActor);
    expect(model.id).toBe(created.id);
    expect(model.actorUri).toBe(actorUri);
    expect(model.actorIdentifier).toBe('events@remote.example');
    expect(model.calendarId).toBe(calendarId);
    expect(created.createdAt).toBeInstanceOf(Date);
    expect(model.createdAt).toEqual(created.createdAt);
  });

  it('stores a calendar block from the model under that calendar', async () => {
    const id = uuidv4();
    await BlockedActorEntity.fromModel(
      new BlockedActor(id, actorUri, 'events@remote.example', calendarId, new Date()),
    ).save();

    const stored = await BlockedActorEntity.findByPk(id);

    expect(stored!.actor_uri).toBe(actorUri);
    expect(stored!.calendar_id).toBe(calendarId);
  });

  it('stores an instance-wide block from the model with a null calendar', async () => {
    const id = uuidv4();
    await BlockedActorEntity.fromModel(
      new BlockedActor(id, actorUri, 'events@remote.example', null, new Date()),
    ).save();

    const stored = await BlockedActorEntity.findByPk(id);

    expect(stored!.actor_uri).toBe(actorUri);
    expect(stored!.toModel().calendarId).toBeNull();
  });

  it('holds one row per scope in a synced schema, as the migration does', async () => {
    await BlockedActorEntity.create({ actor_uri: actorUri, calendar_id: calendarId });
    await BlockedActorEntity.create({ actor_uri: actorUri, calendar_id: null });

    await expect(
      BlockedActorEntity.create({ actor_uri: actorUri, calendar_id: calendarId }),
    ).rejects.toThrow(UniqueConstraintError);
    await expect(
      BlockedActorEntity.create({ actor_uri: actorUri, calendar_id: null }),
    ).rejects.toThrow(UniqueConstraintError);
  });

  it('removes a calendar\'s blocks with the calendar and keeps instance-wide ones', async () => {
    await BlockedActorEntity.create({ actor_uri: actorUri, calendar_id: calendarId });
    const instanceWide = await BlockedActorEntity.create({ actor_uri: actorUri, calendar_id: null });

    await CalendarEntity.destroy({ where: { id: calendarId } });

    const remaining = await BlockedActorEntity.findAll();
    expect(remaining.map((row) => row.id)).toEqual([instanceWide.id]);
  });
});
