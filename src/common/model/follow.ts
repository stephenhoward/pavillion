import { PrimaryModel } from './model';

/**
 * Model representing a calendar that the user is following
 */
class FollowingCalendar extends PrimaryModel {
  calendarActorId: string;
  calendarActorUuid: string;
  calendarId: string;
  autoRepostOriginals: boolean;
  autoRepostReposts: boolean;
  /** Whether to also auto-repost events that are not open to the public. */
  autoRepostNotOpen: boolean;

  constructor(
    id: string,
    calendarActorId: string,
    calendarId: string,
    autoRepostOriginals: boolean = false,
    autoRepostReposts: boolean = false,
    calendarActorUuid: string = '',
    autoRepostNotOpen: boolean = false,
  ) {
    super(id);
    this.calendarActorId = calendarActorId;
    this.calendarActorUuid = calendarActorUuid;
    this.calendarId = calendarId;
    this.autoRepostOriginals = autoRepostOriginals;
    this.autoRepostReposts = autoRepostReposts;
    this.autoRepostNotOpen = autoRepostNotOpen;
  }

  toObject(): Record<string, any> {
    return {
      id: this.id,
      calendarActorId: this.calendarActorId,
      calendarActorUuid: this.calendarActorUuid,
      calendarId: this.calendarId,
      autoRepostOriginals: this.autoRepostOriginals,
      autoRepostReposts: this.autoRepostReposts,
      autoRepostNotOpen: this.autoRepostNotOpen,
    };
  }

  static fromObject(obj: Record<string, any>): FollowingCalendar {
    return new FollowingCalendar(
      obj.id,
      obj.calendarActorId,
      obj.calendarId,
      obj.autoRepostOriginals ?? false,
      obj.autoRepostReposts ?? false,
      obj.calendarActorUuid ?? '',
      obj.autoRepostNotOpen ?? false,
    );
  }
}

/**
 * Model representing a calendar that is following the user
 */
class FollowerCalendar extends PrimaryModel {
  calendarActorId: string;
  calendarId: string;

  constructor(id: string, calendarActorId: string, calendarId: string) {
    super(id);
    this.calendarActorId = calendarActorId;
    this.calendarId = calendarId;
  }

  toObject(): Record<string, any> {
    return {
      id: this.id,
      calendarActorId: this.calendarActorId,
      calendarId: this.calendarId,
    };
  }

  static fromObject(obj: Record<string, any>): FollowerCalendar {
    return new FollowerCalendar(
      obj.id,
      obj.calendarActorId,
      obj.calendarId,
    );
  }
}

/**
 * Model representing an ActivityPub actor that may not follow a calendar, or
 * any calendar on the instance
 */
class BlockedActor extends PrimaryModel {
  /** The actor's URI in canonical form. */
  actorUri: string;
  /** Readable form of the URI: name@domain for a calendar, else the URI. */
  actorIdentifier: string;
  /** The calendar that blocked the actor; null when the block is instance-wide. */
  calendarId: string | null;
  createdAt: Date;

  constructor(
    id: string,
    actorUri: string,
    actorIdentifier: string,
    calendarId: string | null,
    createdAt: Date,
  ) {
    super(id);
    this.actorUri = actorUri;
    this.actorIdentifier = actorIdentifier;
    this.calendarId = calendarId;
    this.createdAt = createdAt;
  }

  toObject(): Record<string, any> {
    return {
      id: this.id,
      actorUri: this.actorUri,
      actorIdentifier: this.actorIdentifier,
      calendarId: this.calendarId,
      createdAt: this.createdAt,
    };
  }

  static fromObject(obj: Record<string, any>): BlockedActor {
    return new BlockedActor(
      obj.id,
      obj.actorUri,
      obj.actorIdentifier,
      obj.calendarId ?? null,
      new Date(obj.createdAt),
    );
  }
}

export { FollowingCalendar, FollowerCalendar, BlockedActor };
