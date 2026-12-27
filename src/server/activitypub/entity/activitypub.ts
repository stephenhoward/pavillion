import { Model, Table, Column, PrimaryKey, BelongsTo, DataType, ForeignKey, Index, CreatedAt } from 'sequelize-typescript';

import { event_activity } from '@/common/model/events';
import { FollowingCalendar, FollowerCalendar, BlockedActor } from '@/common/model/follow';
import db from '@/server/common/entity/db';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { EventEntity } from '@/server/calendar/entity/event';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { actorUriToIdentifier } from '@/server/activitypub/helper/actor-uri';
import { ActivityPubActivity } from '@/server/activitypub/model/base';
import CreateActivity from '@/server/activitypub/model/action/create';
import UpdateActivity from '@/server/activitypub/model/action/update';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import AnnounceActivity from '@/server/activitypub/model/action/announce';
import FollowActivity from '@/server/activitypub/model/action/follow';
import AcceptActivity from '@/server/activitypub/model/action/accept';
import RejectActivity from '@/server/activitypub/model/action/reject';
import UndoActivity from '@/server/activitypub/model/action/undo';

class ActivityPubMessageEntity extends Model {

  @PrimaryKey
  @Column({
    type: DataType.STRING,
    allowNull: false,
  })
  declare id: string;

  @Column({ type: DataType.STRING })
  declare type: string;

  @Column({ type: DataType.DATE })
  declare message_time: Date;

  @Column({ type: DataType.JSON })
  declare message: object;

  @ForeignKey(() => CalendarEntity)
  @Column({ type: DataType.UUID })
  declare calendar_id: string;

  @Column({ type: DataType.DATE })
  declare processed_time: Date;

  @Column({ type: DataType.STRING })
  declare processed_status: string;

  @BelongsTo(() => CalendarEntity)
  declare calendar: CalendarEntity;

  toModel(): ActivityPubActivity {

    let builder;
    switch( this.type ) {
      case 'Create':
        builder = (object: any) => CreateActivity.fromObject(object);
        break;
      case 'Update':
        builder = (object: any) => UpdateActivity.fromObject(object);
        break;
      case 'Delete':
        builder = (object: any) => DeleteActivity.fromObject(object);
        break;
      case 'Follow':
        builder = (object: any) => FollowActivity.fromObject(object);
        break;
      case 'Accept':
        builder = (object: any) => AcceptActivity.fromObject(object);
        break;
      case 'Reject':
        builder = (object: any) => RejectActivity.fromObject(object);
        break;
      case 'Announce':
        builder = (object: any) => AnnounceActivity.fromObject(object);
        break;
      case 'Undo':
        builder = (object: any) => UndoActivity.fromObject(object);
        break;
    }

    if ( ! builder ) {
      throw new Error('Invalid message type: "' + this.type + '"');
    }

    const result = builder( this.message );
    if ( ! result ) {
      throw new Error('Failed to parse activity from message');
    }

    return result;
  }
}

// messages from calendars from across the web
@Table({ tableName: 'ap_inbox'})
class ActivityPubInboxMessageEntity extends ActivityPubMessageEntity {

  /**
   * The recipient calendar. Part of the primary key with `id` (migration
   * 0054): one activity delivered to several local calendars is one row per
   * recipient (DEC-013), so every row lookup must name both columns.
   */
  @PrimaryKey
  @Column({ type: DataType.UUID, allowNull: false })
  declare calendar_id: string;

  /**
   * Authentication mechanism that admitted this row to the inbox (DEC-013).
   * Open string enum; known values: `'http_signature'` (live inbox POST
   * verified by HTTP Signatures), `'outbox_pull'` (follow-backfill
   * signed-GET outbox crawl), and `'local_dispatch'` (in-process
   * outbox→inbox dispatch to same-instance recipients; structural trust,
   * `auth_origin` null). NOT NULL with a `'http_signature'` default
   * so pre-DEC-013 rows backfill on migration.
   *
   * Internal field. NOT serialized via `toModel()` and MUST NOT appear in
   * any API response — privacy: leaks how an instance authenticates inbound
   * federation traffic.
   */
  @Column({
    type: DataType.STRING(64),
    allowNull: false,
    defaultValue: 'http_signature',
  })
  declare auth_source: string;

  /**
   * Verified origin (scheme + host) of the authenticating party — keyId
   * origin for HTTP signatures, outbox host for `outbox_pull`. Nullable
   * because the live HTTP path may fail to parse keyId.
   *
   * Internal field. NOT serialized via `toModel()` and MUST NOT appear in
   * any API response — privacy: leaks the verified remote-server identity
   * tied to each inbound activity.
   */
  @Column({
    type: DataType.STRING(2048),
    allowNull: true,
  })
  declare auth_origin: string | null;
}

// messages from the calendar holder to their followers/ the public
// The indexes serve per-calendar outbox paging (readOutbox, migration 0048)
// and the outbox drain (partial over unprocessed rows, migration 0051);
// declared here so sync-built schemas match the migrations.
@Table({
  tableName: 'ap_outbox',
  indexes: [
    {
      fields: ['calendar_id', 'message_time'],
      name: 'idx_ap_outbox_calendar_message_time',
    },
    {
      fields: ['message_time'],
      name: 'idx_ap_outbox_unprocessed',
      where: { processed_time: null },
    },
  ],
})
class ActivityPubOutboxMessageEntity extends ActivityPubMessageEntity {

  /**
   * Whether this row belongs in the calendar's public outbox (DEC-024): a
   * write-once fact derived from the row's own message, set at insert by
   * `isPublicOutboxActivity` and, for rows that predate it, by migration
   * 0050's backfill. Read only by `readOutbox`; it never answers whether an
   * activity is visible now.
   *
   * Meaningful only for the types `readOutbox` serves (Create, Announce,
   * Update, Delete). The backfill set it true on unaddressed rows of other
   * types too (Follow, Accept, Flag, Undo, Add, Remove), so on those it is not
   * evidence that the activity is public (DEC-024 rule 5).
   */
  @Column({
    type: DataType.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  })
  declare is_public: boolean;
}

/**
 * Base class for calendar follow relationships with common properties.
 *
 * Note: calendar_actor_id references CalendarActorEntity (remote actors only).
 * The actual AP actor URL is stored in CalendarActorEntity.actor_uri.
 */
abstract class BaseFollowEntity extends Model {
  @PrimaryKey
  @Column({
    type: DataType.STRING,
    allowNull: false,
  })
  declare id: string;

  @ForeignKey(() => CalendarActorEntity)
  @Column({ type: DataType.UUID })
  declare calendar_actor_id: string;

  @BelongsTo(() => CalendarActorEntity)
  declare calendarActor: CalendarActorEntity;

  @ForeignKey(() => CalendarEntity)
  @Column({ type: DataType.UUID })
  declare calendar_id: string;

  @BelongsTo(() => CalendarEntity)
  declare calendar: CalendarEntity;
}

/**
 * Represents a remote calendar that the local calendar is following
 * This entity stores information about calendars we follow, including
 * auto-repost policy settings
 */
@Table({ tableName: 'ap_following'})
class FollowingCalendarEntity extends BaseFollowEntity {
  @Column({
    type: DataType.BOOLEAN,
    defaultValue: false,
    allowNull: false,
  })
  declare auto_repost_originals: boolean;

  @Column({
    type: DataType.BOOLEAN,
    defaultValue: false,
    allowNull: false,
  })
  declare auto_repost_reposts: boolean;

  /** Whether to also auto-repost events that are not open to the public. */
  @Column({
    type: DataType.BOOLEAN,
    defaultValue: false,
    allowNull: false,
  })
  declare auto_repost_not_open: boolean;

  toModel(): FollowingCalendar {
    return new FollowingCalendar(
      this.id,
      this.calendar_actor_id,
      this.calendar_id,
      this.auto_repost_originals,
      this.auto_repost_reposts,
      '', // calendarActorUuid: only getFollowing fills it in
      this.auto_repost_not_open,
    );
  }
}

/**
 * Represents a remote calendar that is following the local calendar
 * This entity stores information about our followers
 */
@Table({ tableName: 'ap_follower'})
class FollowerCalendarEntity extends BaseFollowEntity {
  toModel(): FollowerCalendar {
    return new FollowerCalendar(
      this.id,
      this.calendar_actor_id,
      this.calendar_id,
    );
  }
}

// a list of remote events the calendar has chosen to repost (share)
@Table({ tableName: 'ap_shared_event'})
class SharedEventEntity extends Model {

  @PrimaryKey
  @Column({
    type: DataType.STRING,
    allowNull: false,
  })
  declare id: string;

  @Column({ type: DataType.UUID })
  declare event_id: string;

  @Column({ type: DataType.UUID })
  declare calendar_id: string;

  @Column({
    type: DataType.BOOLEAN,
    defaultValue: false,
    allowNull: false,
  })
  declare auto_posted: boolean;
}

/**
 * Sticky dismissals of reposted events. A row here means "calendar X has
 * explicitly said this event should not appear on its calendar via
 * auto-repost." It gates only auto-repost creation; a manual re-share by
 * the calendar owner supersedes the dismissal.
 *
 * The unique index on (event_id, calendar_id) enforces the one-row-per-pair
 * invariant. Both the event_id and calendar_id FKs cascade on delete so
 * dismissals are cleaned up automatically when the underlying local event
 * or calendar row is deleted.
 *
 * Internal lookup table: like the adjacent SharedEventEntity and
 * EventActivityEntity, it has no domain-model counterpart in
 * src/common/model/ and therefore intentionally omits toModel()/fromModel().
 */
@Table({ tableName: 'ap_repost_dismissal' })
class RepostDismissalEntity extends Model {

  @PrimaryKey
  @Column({
    type: DataType.UUID,
    defaultValue: DataType.UUIDV4,
    allowNull: false,
  })
  declare id: string;

  @ForeignKey(() => EventEntity)
  @Index({ name: 'idx_ap_repost_dismissal_event_calendar', unique: true })
  @Column({ type: DataType.UUID, allowNull: false })
  declare event_id: string;

  @ForeignKey(() => CalendarEntity)
  @Index({ name: 'idx_ap_repost_dismissal_event_calendar', unique: true })
  @Column({ type: DataType.UUID, allowNull: false })
  declare calendar_id: string;

  @Column({
    type: DataType.DATE,
    allowNull: false,
    defaultValue: DataType.NOW,
  })
  declare dismissed_at: Date;

  @BelongsTo(() => EventEntity, { foreignKey: 'event_id', onDelete: 'CASCADE' })
  declare event: EventEntity;

  @BelongsTo(() => CalendarEntity, { foreignKey: 'calendar_id', onDelete: 'CASCADE' })
  declare calendar: CalendarEntity;
}

/**
 * An actor refused as a follower: by one calendar, or by the whole instance
 * where calendar_id is null. The two scopes are independent rows, so undoing
 * one leaves the other in force.
 *
 * A row is kept until the block is undone or its calendar is deleted
 * (cascade). Which account blocked is deliberately not recorded.
 */
@Table({
  tableName: 'ap_blocked_actor',
  indexes: [
    {
      unique: true,
      fields: ['calendar_id', 'actor_uri'],
      name: 'idx_ap_blocked_actor_calendar_actor',
    },
    {
      // NULLs compare as distinct, so the index above does not hold
      // instance-wide rows to one per actor.
      unique: true,
      fields: ['actor_uri'],
      where: { calendar_id: null },
      name: 'idx_ap_blocked_actor_instance_wide',
    },
  ],
})
class BlockedActorEntity extends Model {

  @PrimaryKey
  @Column({
    type: DataType.UUID,
    defaultValue: DataType.UUIDV4,
    allowNull: false,
  })
  declare id: string;

  /** Canonical form only: pass every value through `canonicalActorUri`. */
  @Column({ type: DataType.STRING, allowNull: false })
  declare actor_uri: string;

  @ForeignKey(() => CalendarEntity)
  @Column({ type: DataType.UUID, allowNull: true })
  declare calendar_id: string | null;

  /** When the actor was blocked. */
  @CreatedAt
  declare createdAt: Date;

  @BelongsTo(() => CalendarEntity, { foreignKey: 'calendar_id', onDelete: 'CASCADE' })
  declare calendar: CalendarEntity;

  toModel(): BlockedActor {
    return new BlockedActor(
      this.id,
      this.actor_uri,
      actorUriToIdentifier(this.actor_uri),
      this.calendar_id,
      this.createdAt,
    );
  }

  /** `createdAt` is left out: Sequelize sets it when the row is inserted. */
  static fromModel(blockedActor: BlockedActor): BlockedActorEntity {
    return BlockedActorEntity.build({
      id: blockedActor.id,
      actor_uri: blockedActor.actorUri,
      calendar_id: blockedActor.calendarId,
    });
  }
}

/**
 * A list of activities (shares, etc) that other calendars have done to a calendar's
 * own events.
 *
 * Note: calendar_actor_id references CalendarActorEntity (remote actors only).
 * The actual AP actor URL is stored in CalendarActorEntity.actor_uri.
 */
@Table({ tableName: 'ap_event_activity'})
class EventActivityEntity extends Model {

  @Column({ type: DataType.STRING })
  declare event_id: string;

  // TODO: Make this a proper enum? Or convert from enum in model to string in entity
  @Column({ type: DataType.STRING })
  declare type: event_activity;

  @ForeignKey(() => CalendarActorEntity)
  @Column({ type: DataType.UUID })
  declare calendar_actor_id: string;

  @BelongsTo(() => CalendarActorEntity)
  declare calendarActor: CalendarActorEntity;
}

db.addModels([
  ActivityPubInboxMessageEntity,
  ActivityPubOutboxMessageEntity,
  FollowingCalendarEntity,
  FollowerCalendarEntity,
  SharedEventEntity,
  RepostDismissalEntity,
  BlockedActorEntity,
  EventActivityEntity,
]);

export {
  ActivityPubMessageEntity,
  ActivityPubInboxMessageEntity,
  ActivityPubOutboxMessageEntity,
  FollowingCalendarEntity,
  FollowerCalendarEntity,
  SharedEventEntity,
  RepostDismissalEntity,
  BlockedActorEntity,
  EventActivityEntity,
};
