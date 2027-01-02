import { EventEmitter } from "events";
import { Op } from 'sequelize';
import config from 'config';
import axios from 'axios';

import { createLogger } from '@/server/common/helper/logger';
import { activityPubGetHeaders } from '@/server/common/helper/federation-headers';

const logger = createLogger('activitypub');

import { Account } from "@/common/model/account";
import { Calendar } from "@/common/model/calendar";
import { CalendarEvent } from "@/common/model/events";
import { FollowingCalendar, FollowerCalendar, BlockedActor } from "@/common/model/follow";
import { ActivityPubActivity, ActivityPubActor } from "@/server/activitypub/model/base";
import FollowActivity from "@/server/activitypub/model/action/follow";
import AnnounceActivity from "@/server/activitypub/model/action/announce";
import { FollowingCalendarEntity, FollowerCalendarEntity, SharedEventEntity, RepostDismissalEntity, BlockedActorEntity } from "@/server/activitypub/entity/activitypub";
import { CalendarActorEntity, CalendarActor } from "@/server/activitypub/entity/calendar_actor";
import { EventObjectEntity } from "@/server/activitypub/entity/event_object";
import RemoteCalendarService from "@/server/activitypub/service/remote_calendar";
import UndoActivity from "../model/action/undo";
import RejectActivity from "@/server/activitypub/model/action/reject";
import db from "@/server/common/entity/db";
import CalendarInterface from "@/server/calendar/interface";
import { actorUriToIdentifier, canonicalActorUri } from "@/server/activitypub/helper/actor-uri";
import { lockActorFollows } from "@/server/activitypub/helper/blocked-actor";
import { addToOutbox as addToOutboxHelper } from "@/server/activitypub/helper/outbox";
import { findOrCreateLocalEventObject } from "@/server/activitypub/helper/local-event-object";
import { sanitizePeerPageUrl } from "@/server/activitypub/helper/url-sanitizer";
import { validateUrlNotPrivate } from "@/server/common/helper/ip-validation";
import { isValidUuidV4, looksLikeUuid } from "@/server/common/helper/uuid";
import { PUBLIC_KEY_FETCH_TIMEOUT_MS } from "@/server/common/constants";
import { isResolvableCalendarUrlName } from "@/common/validation/calendarUrlName";
import {
  InvalidRemoteCalendarIdentifierError,
  InvalidSharedEventUrlError,
  FollowRelationshipNotFoundError,
  BlockedActorNotFoundError,
  RemoteCalendarNotFoundError,
  RemoteDomainUnreachableError,
  ActivityPubNotSupportedError,
  RemoteProfileFetchError,
  SelfFollowError,
  AlreadyFollowingError,
  InvalidRepostPolicySettingsError,
} from '@/common/exceptions/activitypub';
import { InsufficientCalendarPermissionsError } from '@/common/exceptions/calendar';
import { ActivityPubCalendarUnfollowedPayload, ActivityPubEventRepostedPayload } from '@/server/activitypub/events/types';
import { ACTOR_PROFILE_MAX_BYTES } from '@/server/activitypub/helper/fetch-limits';
import { federationRequestBounds } from '@/server/activitypub/helper/request-bounds';

/** The most blocked actors one page lists. */
const MAX_BLOCKED_ACTORS_PAGE_SIZE = 100;

/** How many blocked actors a page lists unless asked otherwise. */
const DEFAULT_BLOCKED_ACTORS_PAGE_SIZE = 50;

/** The longest actor URI a block can store: the width of ap_blocked_actor.actor_uri. */
const MAX_ACTOR_URI_LENGTH = 255;

/** Truncates a paging value to an integer of at least 1, or the fallback when it has none. */
function toPagingInteger(value: number, fallback: number): number {
  const integer = Math.trunc(value);
  return Number.isSafeInteger(integer) ? Math.max(1, integer) : fallback;
}

/** One page of blocked actors, newest first. */
export interface BlockedActorListResult {
  blockedActors: BlockedActor[];
  pagination: {
    currentPage: number;
    totalPages: number;
    totalCount: number;
    limit: number;
  };
}

class ActivityPubService {
  calendarService: CalendarInterface;
  remoteCalendarService: RemoteCalendarService;

  constructor(
    private eventBus: EventEmitter,
    calendarInterface: CalendarInterface,
  ) {
    this.calendarService = calendarInterface;
    this.remoteCalendarService = new RemoteCalendarService();
  }

  async actorUrl(calendar: Calendar): Promise<string> {
    return 'https://' + config.get('domain') + '/calendars/' + calendar.urlName;
  }

  static isValidDomain(domain: string): boolean {
    return domain.match(/^((?!-)[A-Za-z0-9-]{1,63}(?<!-)\.)+[A-Za-z]{2,}$/) !== null;
  }

  static isValidUsername(username: string): boolean {
    return isResolvableCalendarUrlName(username);
  }

  static isValidOrgIdentifier(identifier: string): boolean {
    let parts = identifier.split('@');
    return parts.length === 2
            && ActivityPubService.isValidUsername(parts[0])
            && ActivityPubService.isValidDomain(parts[1]);
  }

  /**
   * Normalize a calendar identifier to canonical `username@domain` form.
   * Accepts either a fully qualified `username@domain` string or a bare
   * urlName (no `@`), which is resolved against the local instance domain.
   *
   * Username and domain are lowercased so downstream equality checks
   * (e.g. the self-follow guard) do not depend on input casing.
   *
   * @param identifier The user-supplied identifier
   * @returns The canonical `username@domain` identifier, or null if the
   *   identifier is not a valid form
   */
  static normalizeIdentifier(identifier: string): string | null {
    if (identifier.includes('@')) {
      if (!ActivityPubService.isValidOrgIdentifier(identifier)) {
        return null;
      }
      const [username, domain] = identifier.split('@');
      return `${username.toLowerCase()}@${domain.toLowerCase()}`;
    }
    // Bare urlName: a lookup, so the resolvable rule — the same gate as getCalendarByName and the client's add_calendar_modal.vue.
    if (!isResolvableCalendarUrlName(identifier)) {
      return null;
    }
    const localDomain = config.get('domain') as string;
    return `${identifier.toLowerCase()}@${localDomain.toLowerCase()}`;
  }

  /**
   * Validate that repost policy settings are consistent.
   *
   * autoRepostReposts=true requires autoRepostOriginals=true because you cannot
   * meaningfully repost reposts without also reposting the original events.
   */
  static validateRepostPolicySettings(autoRepostOriginals: boolean, autoRepostReposts: boolean): void {
    if (autoRepostReposts && !autoRepostOriginals) {
      throw new InvalidRepostPolicySettingsError('Cannot enable reposting of shared events without enabling reposting of original events');
    }
  }

  /**
     * Follow a calendar from another server
     * @param account The local account requesting to follow
     * @param calendar The local calendar that will follow the remote calendar
     * @param orgIdentifier The remote calendar identifier to follow
     * @param autoRepostOriginals Whether to auto-repost original events from the followed calendar
     * @param autoRepostReposts Whether to auto-repost shared events from the followed calendar
     */
  async followCalendar(
    account: Account,
    calendar: Calendar,
    orgIdentifier: string,
    autoRepostOriginals: boolean = false,
    autoRepostReposts: boolean = false,
  ) {
    const normalizedIdentifier = ActivityPubService.normalizeIdentifier(orgIdentifier);
    if (!normalizedIdentifier) {
      throw new InvalidRemoteCalendarIdentifierError('Invalid remote calendar identifier: ' + orgIdentifier);
    }

    if (!(await this.calendarService.userCanModifyCalendar(account, calendar))) {
      throw new InsufficientCalendarPermissionsError('User does not have permission to modify calendar: ' + calendar.id);
    }

    // Validate repost policy settings
    ActivityPubService.validateRepostPolicySettings(autoRepostOriginals, autoRepostReposts);

    // Prevent self-follows. Both sides are lowercased so casing in the
    // calendar's stored urlName or the user's input can't bypass the guard.
    const localDomain = config.get('domain') as string;
    const selfIdentifier = `${calendar.urlName.toLowerCase()}@${localDomain.toLowerCase()}`;
    if (normalizedIdentifier === selfIdentifier) {
      throw new SelfFollowError('A calendar cannot follow itself');
    }

    // Resolve the ActivityPub actor URL from the WebFinger identifier first
    const remoteProfile = await this.lookupRemoteCalendar(normalizedIdentifier);
    const remoteActorUrl = remoteProfile.actorUrl;

    // Get or create CalendarActorEntity
    // For LOCAL calendars (those with calendarId), create with actor_type='local'
    // For REMOTE calendars, use the remote calendar service
    let remoteCalendar;
    if (remoteProfile.calendarId) {
      // This is a local calendar - find or create with actor_type='local'
      const existing = await CalendarActorEntity.findOne({
        where: {
          actor_uri: remoteActorUrl,
          actor_type: 'local',
        },
      });

      if (existing) {
        remoteCalendar = existing.toModel();
      }
      else {
        const created = await CalendarActorEntity.create({
          actor_type: 'local',
          calendar_id: remoteProfile.calendarId,
          actor_uri: remoteActorUrl,
          remote_domain: null,
          private_key: null,
        });
        remoteCalendar = created.toModel();
      }
    }
    else {
      // This is a remote calendar - use the remote calendar service
      remoteCalendar = await this.remoteCalendarService.findOrCreateByActorUri(remoteActorUrl);

      // Update cached metadata from the profile we just fetched
      await this.remoteCalendarService.updateMetadata(remoteActorUrl, {
        displayName: remoteProfile.name,
        pageUrl: remoteProfile.pageUrl ?? null,
      });
    }

    // Check if we're already following this calendar (using the CalendarActorEntity UUID)
    let existingFollowEntity = await FollowingCalendarEntity.findOne({
      where: {
        calendar_actor_id: remoteCalendar.id,
        calendar_id: calendar.id,
      },
    });

    // Throw if a follow relationship already exists — do not silently modify it
    if (existingFollowEntity) {
      throw new AlreadyFollowingError('Already following this calendar');
    }

    let actor = await this.actorUrl(calendar);

    logger.info({ orgIdentifier, remoteActorUrl }, 'Following remote calendar');

    // Create Follow activity targeting the remote calendar's actor URL
    let followActivity = new FollowActivity(actor, remoteActorUrl);

    let followEntity = FollowingCalendarEntity.build({
      id: followActivity.id,
      calendar_actor_id: remoteCalendar.id,  // Store the CalendarActorEntity UUID
      calendar_id: calendar.id,
      auto_repost_originals: autoRepostOriginals,
      auto_repost_reposts: autoRepostReposts,
    });
    await followEntity.save();

    this.addToOutbox(calendar, followActivity);
  }

  async unfollowCalendar(account: Account, calendar: Calendar, orgIdentifier: string) {
    if (!(await this.calendarService.userCanModifyCalendar(account, calendar))) {
      throw new InsufficientCalendarPermissionsError('User does not have permission to modify calendar: ' + calendar.id);
    }

    // The orgIdentifier could be a WebFinger identifier (username@domain) or an AP URL
    // First, try to resolve it to an AP URL if it's a WebFinger identifier
    let remoteActorUrl = orgIdentifier;
    if (ActivityPubService.isValidOrgIdentifier(orgIdentifier)) {
      const remoteProfile = await this.lookupRemoteCalendar(orgIdentifier);
      remoteActorUrl = remoteProfile.actorUrl;
    }

    // Find the CalendarActorEntity by actor URI (works for both local and remote calendars)
    const calendarActor = await CalendarActorEntity.findOne({
      where: {
        actor_uri: remoteActorUrl,
      },
    });

    if (!calendarActor) {
      // No calendar actor found, nothing to unfollow
      return;
    }

    let followings = await FollowingCalendarEntity.findAll({
      where: {
        calendar_actor_id: calendarActor.id,
        calendar_id: calendar.id,
      },
    });

    let actor = await this.actorUrl(calendar);
    for (let following of followings) {
      // Undo carries the original Follow embedded (its id, our actor, the
      // followed actor) rather than the Follow id alone: peers match the
      // Undo to the relationship by the inline activity. Recipient is set
      // explicitly to the AP actor URL.
      const undoActivity = new UndoActivity(actor, {
        id: following.id,
        type: 'Follow',
        actor,
        object: calendarActor.actor_uri,
      });
      undoActivity.to = [calendarActor.actor_uri];

      this.addToOutbox(calendar, undoActivity);
      await following.destroy();
    }

    if (followings.length > 0) {
      // Let the calendar domain clear origin_uri stamps mirrored from the
      // unfollowed source (see ActivityPubCalendarUnfollowedPayload).
      const payload: ActivityPubCalendarUnfollowedPayload = {
        calendarId: calendar.id,
        sourceActorUri: calendarActor.actor_uri,
      };
      this.eventBus.emit('activitypub:calendar:unfollowed', payload);
    }
  }

  /**
   * Unfollow a calendar by follow relationship ID.
   * Resolves the actor URI from the follow entity and delegates to unfollowCalendar.
   *
   * @param account The account performing the unfollow
   * @param calendar The local calendar that owns the follow relationship
   * @param followId The ID of the follow relationship to remove
   */
  async unfollowCalendarById(account: Account, calendar: Calendar, followId: string): Promise<void> {
    const followEntity = await FollowingCalendarEntity.findOne({
      where: {
        id: followId,
        calendar_id: calendar.id,
      },
      include: [{ model: CalendarActorEntity, as: 'calendarActor' }],
    });

    if (!followEntity) {
      throw new FollowRelationshipNotFoundError('Follow relationship not found: ' + followId);
    }

    const actorUri = followEntity.calendarActor?.actor_uri;
    if (!actorUri) {
      throw new FollowRelationshipNotFoundError('Calendar actor not found for follow relationship: ' + followId);
    }

    await this.unfollowCalendar(account, calendar, actorUri);
  }

  /**
     * user on this server shares an event from someone else
     * @param account The account performing the sharing
     * @param calendar The calendar to share to
     * @param eventUrl URL of remote event
     * @param autoPosted Whether this share was created automatically by the auto-post system
     * @param categoryIds Optional local category IDs to assign to the shared event
     */
  async shareEvent(
    account: Account,
    calendar: Calendar,
    eventUrl: string,
    autoPosted = false,
    categoryIds?: string[],
  ) {

    if ( ! await this.calendarService.userCanModifyCalendar(account, calendar) ) {
      throw new InsufficientCalendarPermissionsError('User does not have permission to modify calendar: ' + calendar.id);
    }

    if (!eventUrl.match("^https:\/\/")) {
      logger.warn({ eventUrl }, 'shareEvent rejected invalid event URL (not https)');
      throw new InvalidSharedEventUrlError('Invalid shared event URL');
    }

    // Resolve AP URL to local event UUID for consistent storage.
    // SharedEventEntity.event_id must always be a UUID — never a full URL.
    //
    // Step 1: Try to find by ap_id (handles remote events and properly-formed local URLs)
    let eventObject = await EventObjectEntity.findOne({
      where: { ap_id: eventUrl },
    });

    // Step 2: If not found, this may be a local same-instance event URL (for
    // example getFeed's synthetic URL for a seed event that has no row yet).
    // Resolve it to the event's row, created if missing, and announce the
    // row's canonical ap_id.
    let canonicalEventUrl = eventUrl;

    if (!eventObject) {
      eventObject = await findOrCreateLocalEventObject(eventUrl, this.calendarService);
      if (eventObject) {
        canonicalEventUrl = eventObject.ap_id;
      }
    }

    // Step 3: If we still have no EventObjectEntity, the provided URL does not correspond
    // to a valid local event or a known remote event. Reject the request.
    if (!eventObject) {
      logger.warn({ eventUrl }, 'shareEvent: no EventObjectEntity found for URL');
      throw new InvalidSharedEventUrlError('Invalid shared event URL');
    }

    const localEventId = eventObject.event_id;

    let existingShareEntity = await SharedEventEntity.findOne({
      where: {
        event_id: localEventId,
        calendar_id: calendar.id,
      },
    });

    if (existingShareEntity) {
      return;
    }

    let actor = await this.actorUrl(calendar);
    const event = await this.readEventForShare(localEventId, eventUrl);
    // An event that cannot be read is addressed quietly: if it is not open,
    // public addressing would reach further than its owner chose.
    let shareActivity = new AnnounceActivity(actor, canonicalEventUrl)
      .addressForAudience(ActivityPubActor.followersUrl(calendar), event?.audience ?? 'not_open');

    // A manual (or auto) share is an explicit opt-in that supersedes any prior
    // dismissal. Delete any existing RepostDismissalEntity for this
    // (event_id, calendar_id) in the same transaction as the SharedEventEntity
    // creation so partial failure rolls both changes back together.
    await db.transaction(async (t) => {
      await RepostDismissalEntity.destroy({
        where: {
          event_id: localEventId,
          calendar_id: calendar.id,
        },
        transaction: t,
      });

      await SharedEventEntity.create({
        id: shareActivity.id,
        event_id: localEventId,
        calendar_id: calendar.id,
        auto_posted: autoPosted,
      }, { transaction: t });
    });

    this.addToOutbox(calendar, shareActivity);

    // Assign categories to the shared event if provided
    if (categoryIds && categoryIds.length > 0) {
      await this.calendarService.assignManualRepostCategories(localEventId, categoryIds);
    }

    // Emit the canonical repost signal for the notifications domain so the
    // source-calendar editors learn about the share. Gated on
    // event.calendarId: a remote-origin event copied locally has no source
    // calendar on this instance to address. No instance-row side effects
    // hang off this event — under the single-producer model (pv-hr72) the
    // originating calendar's rows already exist and listing derives repost
    // visibility through the visible-id union.
    if (event && event.calendarId !== null) {
      const payload: ActivityPubEventRepostedPayload = {
        eventId: event.id,
        calendarId: event.calendarId,
        provenance: autoPosted ? 'local-auto' : 'local-manual',
        // Display name computed here while the reposting Calendar is in
        // hand; empty (unnamed calendar) collapses to undefined so the
        // notifications handler falls back to its URI resolution.
        reposterDisplayName: calendar.displayName('') || undefined,
        reposterUrl: actor,
        // Local-repost discriminator: the notifications handler excludes
        // the reposting calendar's editors from the source-calendar
        // audience so the reposter does not receive their own row.
        reposterCalendarId: calendar.id,
      };
      this.eventBus.emit('activitypub:event:reposted', payload);
    }
  }

  /**
   * Reads the event a share announces. A failed read must not stop the share,
   * so it is logged by its error class and answered with null.
   */
  private async readEventForShare(eventId: string, eventUrl: string): Promise<CalendarEvent | null> {
    const unreadable = 'shareEvent: event could not be read, sharing it with quiet addressing';
    try {
      const event = await this.calendarService.getEventById(eventId);
      if (!event) {
        logger.warn({ eventUrl }, unreadable);
      }
      return event;
    }
    catch (error) {
      logger.warn({
        eventUrl,
        errorName: error instanceof Error ? error.constructor.name : typeof error,
      }, unreadable);
      return null;
    }
  }

  /**
   * Remove a shared event from a calendar.
   * Resolves the AP URL to a local event UUID via EventObjectEntity before
   * querying SharedEventEntity, since event_id stores UUIDs not AP URLs.
   *
   * Writes a sticky RepostDismissalEntity row for (event_id, calendar_id) in
   * the same transaction as the SharedEventEntity destroy so future auto-repost
   * attempts can detect and skip the dismissal.
   *
   * @param account The account performing the unsharing
   * @param calendar The calendar to remove the share from
   * @param eventIdOrUrl Either the local EventEntity UUID or the ActivityPub URL of the event to unshare
   */
  async unshareEvent(account: Account, calendar: Calendar, eventIdOrUrl: string) {

    if (!await this.calendarService.userCanModifyCalendar(account, calendar)) {
      throw new InsufficientCalendarPermissionsError('User does not have permission to modify calendar: ' + calendar.id);
    }

    // Resolve input to a local event UUID. The production path (DELETE
    // /api/v1/social/shares/:id) passes the local EventEntity UUID from the
    // frontend; service-level callers historically passed a full ActivityPub
    // URL and expected an EventObjectEntity lookup. Accept both so legacy
    // tests and the production API share a single code path.
    //
    // SharedEventEntity.event_id and RepostDismissalEntity.event_id both store
    // UUIDs, so we must resolve to a UUID before hitting either table.
    let localEventId: string;
    if (looksLikeUuid(eventIdOrUrl)) {
      localEventId = eventIdOrUrl;
    }
    else {
      const eventObject = await EventObjectEntity.findOne({
        where: { ap_id: eventIdOrUrl },
      });
      if (!eventObject) {
        // Event doesn't exist locally, nothing to unshare
        return;
      }
      localEventId = eventObject.event_id;
    }

    let shares = await SharedEventEntity.findAll({
      where: {
        event_id: localEventId,
        calendar_id: calendar.id,
      },
    });
    let actorUrl = await this.actorUrl(calendar);
    for (let share of shares) {
      // Capture event_id before destroy so it survives for the dismissal upsert.
      const eventId = share.event_id;
      const shareActivityId = share.id;

      // Destroy the SharedEventEntity and upsert a RepostDismissalEntity row
      // for (event_id, calendar_id) in the same transaction so partial failure
      // rolls both changes back together. findOrCreate is used for idempotency:
      // a second unshareEvent call on an already-dismissed event is a no-op for
      // the dismissal row (the unique index on event_id+calendar_id ensures no
      // duplicate rows are created).
      await db.transaction(async (t) => {
        await share.destroy({ transaction: t });
        await RepostDismissalEntity.findOrCreate({
          where: {
            event_id: eventId,
            calendar_id: calendar.id,
          },
          transaction: t,
        });
      });

      // Side effects fire only after the transaction commits — mirrors
      // shareEvent. No bus emission here: the legacy `eventUnreposted`
      // event was retired with the repost dual-emit collapse (its only
      // subscriber was a no-op stub). If un-repost ever needs to drive
      // notification dismissal, introduce a canonical
      // `activitypub:event:unreposted` payload carrying the actor URI.
      this.addToOutbox(calendar, new UndoActivity(actorUrl, shareActivityId));
    }
  }

  /**
   * Gets a map of shared event IDs to their repost status ('auto' or 'manual')
   * for a given calendar. Derived from SharedEventEntity.auto_posted.
   *
   * Events NOT present in the returned map are not shared via SharedEventEntity
   * for the given calendar and their repost status must be determined by other
   * means (e.g., ownership or legacy EventRepostEntity).
   *
   * @param calendarId - The calendar UUID
   * @returns Map from event_id (UUID string) to 'auto' | 'manual'
   */
  async getSharedEventStatusMap(calendarId: string): Promise<Map<string, 'auto' | 'manual'>> {
    const sharedEvents = await SharedEventEntity.findAll({
      where: { calendar_id: calendarId },
      attributes: ['event_id', 'auto_posted'],
    });
    const result = new Map<string, 'auto' | 'manual'>();
    for (const se of sharedEvents) {
      result.set(se.event_id, se.auto_posted ? 'auto' : 'manual');
    }
    return result;
  }

  /**
   * Gets the IDs of all calendars that have shared (reposted) a given event.
   *
   * @param eventId - The event UUID
   * @returns Array of calendar ID strings
   */
  async getCalendarIdsForSharedEvent(eventId: string): Promise<string[]> {
    const sharedEvents = await SharedEventEntity.findAll({
      where: { event_id: eventId },
    });
    return sharedEvents.map((se) => se.calendar_id);
  }

  /**
   * Get list of calendars that this calendar is following
   * @param calendar The calendar whose followings to retrieve
   * @returns Array of FollowingCalendar objects with human-readable calendarActorId
   */
  async getFollowing(calendar: Calendar): Promise<FollowingCalendar[]> {
    const entities = await FollowingCalendarEntity.findAll({
      where: {
        calendar_id: calendar.id,
      },
      include: [{ model: CalendarActorEntity, as: 'calendarActor' }],
    });
    return entities.map(entity => {
      // Convert actor_uri to human-readable calendar@domain format
      const calendarActorId = entity.calendarActor
        ? actorUriToIdentifier(entity.calendarActor.actor_uri)
        : entity.calendar_actor_id;
      return new FollowingCalendar(
        entity.id,
        calendarActorId,
        entity.calendar_id,
        entity.auto_repost_originals,
        entity.auto_repost_reposts,
        entity.calendar_actor_id,
        entity.auto_repost_not_open,
      );
    });
  }

  /**
   * Get list of calendars that are following this calendar
   * @param calendar The calendar whose followers to retrieve
   * @returns Array of FollowerCalendar objects with human-readable calendarActorId
   */
  async getFollowers(calendar: Calendar): Promise<FollowerCalendar[]> {
    const entities = await FollowerCalendarEntity.findAll({
      where: {
        calendar_id: calendar.id,
      },
      include: [{ model: CalendarActorEntity, as: 'calendarActor' }],
    });
    return entities.map(entity => {
      // Convert actor_uri to human-readable calendar@domain format
      const calendarActorId = entity.calendarActor
        ? actorUriToIdentifier(entity.calendarActor.actor_uri)
        : entity.calendar_actor_id;
      return new FollowerCalendar(
        entity.id,
        calendarActorId,
        entity.calendar_id,
      );
    });
  }

  /**
   * Removes a follower of a calendar and refuses its later Follows. Every
   * follow the actor has with the calendar ends, not only the named one, and
   * the follower is told with a Reject.
   *
   * @param account - The account blocking the follower
   * @param calendar - The followed calendar
   * @param followerId - Id of the follower relationship
   * @returns The block, and whether this call created it
   * @throws {InsufficientCalendarPermissionsError} If the account may not modify the calendar
   * @throws {FollowRelationshipNotFoundError} If the calendar has no such follower
   * @throws {InvalidRemoteCalendarIdentifierError} If the follower's canonical
   *   address is too long to store
   */
  async blockFollower(
    account: Account,
    calendar: Calendar,
    followerId: string,
  ): Promise<{ blockedActor: BlockedActor; created: boolean }> {
    await this.assertCanModifyCalendar(account, calendar);

    const follower = await FollowerCalendarEntity.findOne({
      where: { id: followerId, calendar_id: calendar.id },
      include: [{ model: CalendarActorEntity, as: 'calendarActor' }],
    });
    const actor = follower?.calendarActor;
    const canonicalUri = actor ? canonicalActorUri(actor.actor_uri) : null;
    if (!actor || !canonicalUri) {
      throw new FollowRelationshipNotFoundError();
    }

    return this.blockActor(canonicalUri, calendar, actor.id);
  }

  /**
   * Lists the actors a calendar has blocked, newest first. Instance-wide
   * blocks are not included.
   *
   * @param account - The account asking
   * @param calendar - The calendar whose blocks to list
   * @param page - Page number, from 1. A value that is not a number means 1
   * @param pageSize - Blocks per page, 1 to 100. A value that is not a number means 50
   * @throws {InsufficientCalendarPermissionsError} If the account may not modify the calendar
   */
  async listBlockedFollowers(
    account: Account,
    calendar: Calendar,
    page: number = 1,
    pageSize: number = DEFAULT_BLOCKED_ACTORS_PAGE_SIZE,
  ): Promise<BlockedActorListResult> {
    await this.assertCanModifyCalendar(account, calendar);
    return this.listBlockedActors(calendar.id, page, pageSize);
  }

  /**
   * Lifts a calendar's block of an actor. Nothing is sent and no follow is
   * restored: the actor has to follow again.
   *
   * @param account - The account lifting the block
   * @param calendar - The calendar that blocked the actor
   * @param blockId - Id of the block
   * @throws {InsufficientCalendarPermissionsError} If the account may not modify the calendar
   * @throws {BlockedActorNotFoundError} If the calendar has no such block; an
   *   instance-wide block is not the calendar's
   */
  async unblockFollower(account: Account, calendar: Calendar, blockId: string): Promise<void> {
    await this.assertCanModifyCalendar(account, calendar);
    await this.removeBlock(blockId, calendar.id);
    logger.info({ calendarId: calendar.id, blockId }, 'Unblocked a follower');
  }

  /**
   * Keeps an actor from following any calendar on this instance, those created
   * later included, and ends every follow it has here with a Reject each. The
   * caller must be an administrator; this does not check it.
   *
   * @param actor - The actor's URI, or a calendar's name@domain handle
   * @returns The block, and whether this call created it
   * @throws {InvalidRemoteCalendarIdentifierError} If the input is neither, or
   *   names a URI no accepted actor can have
   * @throws {RemoteCalendarNotFoundError} If the handle names no calendar
   * @throws {RemoteDomainUnreachableError} If the handle's domain cannot be reached
   * @throws {ActivityPubNotSupportedError} If the handle has no ActivityPub actor
   * @throws {RemoteProfileFetchError} If looking up the handle fails otherwise
   */
  async blockActorInstanceWide(actor: string): Promise<{ blockedActor: BlockedActor; created: boolean }> {
    const input = actor.trim();
    const actorUri = URL.canParse(input) ? input : (await this.lookupRemoteCalendar(input)).actorUrl;
    const canonicalUri = canonicalActorUri(actorUri);
    // An inbound actor with a query is never accepted, so blocking one would
    // look like it worked and refuse nothing.
    if (!canonicalUri || canonicalUri.includes('?')) {
      throw new InvalidRemoteCalendarIdentifierError('Not the address of an actor that can be blocked');
    }

    return this.blockActor(canonicalUri, null);
  }

  /**
   * Lists the actors blocked instance-wide, newest first. Calendars' own blocks
   * are not included. The caller must be an administrator; this does not check it.
   *
   * @param page - Page number, from 1. A value that is not a number means 1
   * @param pageSize - Blocks per page, 1 to 100. A value that is not a number means 50
   */
  async listInstanceBlockedActors(
    page: number = 1,
    pageSize: number = DEFAULT_BLOCKED_ACTORS_PAGE_SIZE,
  ): Promise<BlockedActorListResult> {
    return this.listBlockedActors(null, page, pageSize);
  }

  /**
   * Lifts an instance-wide block. Nothing is sent, no follow is restored, and a
   * calendar's own block of the same actor stays in force. The caller must be
   * an administrator; this does not check it.
   *
   * @param blockId - Id of the block
   * @throws {BlockedActorNotFoundError} If there is no such instance-wide block
   */
  async unblockActorInstanceWide(blockId: string): Promise<void> {
    await this.removeBlock(blockId, null);
    logger.info({ blockId }, 'Lifted an instance-wide block of an actor');
  }

  /**
   * Deletes a block of a calendar, or of the instance when null.
   *
   * @throws {BlockedActorNotFoundError} If that scope has no such block
   */
  private async removeBlock(blockId: string, calendarId: string | null): Promise<void> {
    // PostgreSQL errors on comparing a UUID column to any other text.
    const removed = isValidUuidV4(blockId)
      ? await BlockedActorEntity.destroy({ where: { id: blockId, calendar_id: calendarId } })
      : 0;
    if (removed === 0) {
      throw new BlockedActorNotFoundError();
    }
  }

  private async assertCanModifyCalendar(account: Account, calendar: Calendar): Promise<void> {
    if (!(await this.calendarService.userCanModifyCalendar(account, calendar))) {
      throw new InsufficientCalendarPermissionsError('User does not have permission to modify calendar: ' + calendar.id);
    }
  }

  /**
   * Stores a block and deletes every follow it ends in one transaction, then
   * queues one Reject(Follow) per calendar and stored actor URI this call
   * removed.
   *
   * The actor can hold several follower rows, since stored URIs that differ
   * only in form (a trailing dot on the host, say) are separate actor rows. A
   * block ends them all.
   *
   * The Rejects wait for the commit: one sent for a block that rolled back
   * would make the peer drop a follow we keep.
   *
   * @param canonicalUri - The actor to block, in canonical form
   * @param calendar - The blocking calendar, or null for the whole instance
   * @param knownActorId - Id of a stored actor known to be the one to block, if any
   */
  private async blockActor(
    canonicalUri: string,
    calendar: Calendar | null,
    knownActorId?: string,
  ): Promise<{ blockedActor: BlockedActor; created: boolean }> {
    // Canonicalising can lengthen an address that fit the column as received.
    if (canonicalUri.length > MAX_ACTOR_URI_LENGTH) {
      throw new InvalidRemoteCalendarIdentifierError('Not the address of an actor that can be blocked');
    }

    const calendarId = calendar?.id ?? null;

    // The canonical form is not stored, so SQL narrows to the actors that could
    // match and isSameActor decides. remote_domain can be missing or out of
    // step with the URI, so rows without one are read too, and so is the actor
    // the caller already found.
    const host = new URL(canonicalUri).hostname;
    const couldBeActor = {
      [Op.or]: [
        { remote_domain: [host, `${host}.`] },
        { remote_domain: null },
        { actor_type: 'local' },
        ...(knownActorId ? [{ id: knownActorId }] : []),
      ],
    };
    const isSameActor = (actor: CalendarActorEntity) => canonicalActorUri(actor.actor_uri) === canonicalUri;

    const { block, created, removed } = await db.transaction(async (transaction) => {
      // Serializes with an inbound Follow that is already past its first check:
      // processFollowAccount takes the same lock before it checks again and
      // stores the follower.
      await lockActorFollows(canonicalUri, transaction);

      const [block, created] = await BlockedActorEntity.findOrCreate({
        where: { actor_uri: canonicalUri, calendar_id: calendarId },
        transaction,
      });

      const followers = await FollowerCalendarEntity.findAll({
        where: calendarId ? { calendar_id: calendarId } : {},
        include: [{ model: CalendarActorEntity, as: 'calendarActor', where: couldBeActor, required: true }],
        transaction,
      });
      // Keyed by calendar and actor, so duplicate rows get one Reject.
      const removed = new Map<string, { calendarId: string; actorUri: string }>();
      for (const follower of followers.filter(row => isSameActor(row.calendarActor))) {
        // Zero when an Undo deleted the row first: nothing is left to reject.
        const deleted = await FollowerCalendarEntity.destroy({ where: { id: follower.id }, transaction });
        if (deleted > 0) {
          removed.set(`${follower.calendar_id} ${follower.calendar_actor_id}`, {
            calendarId: follower.calendar_id,
            actorUri: follower.calendarActor.actor_uri,
          });
        }
      }
      return { block, created, removed: [...removed.values()] };
    });

    for (const { calendarId: followedId, actorUri } of removed) {
      // The block is stored, so a Reject that cannot be queued neither fails
      // the call nor holds back the others.
      try {
        const followed = calendar ?? await this.calendarService.getCalendar(followedId);
        if (!followed) {
          continue;
        }
        // Peers match a Reject(Follow) by the Follow's actor and object. The
        // follower row stores no Follow id, so none is sent. The actor is the
        // stored URI: the one the peer knows itself by.
        const calendarActorUrl = ActivityPubActor.actorUrl(followed);
        await this.addToOutbox(followed, new RejectActivity(calendarActorUrl, {
          type: 'Follow',
          actor: actorUri,
          object: calendarActorUrl,
        }));
      }
      catch {
        // The error is left out: its text could name the actor.
        logger.error({ calendarId: followedId, blockId: block.id }, 'Could not queue the Reject for a follow a block removed');
      }
    }

    logger.info({ calendarId, blockId: block.id, created, removedFollows: removed.length }, 'Blocked an actor from following');
    return { blockedActor: block.toModel(), created };
  }

  /** One page of the blocks of a calendar, or of the instance when null. */
  private async listBlockedActors(
    calendarId: string | null,
    page: number,
    pageSize: number,
  ): Promise<BlockedActorListResult> {
    const currentPage = toPagingInteger(page, 1);
    const limit = Math.min(
      MAX_BLOCKED_ACTORS_PAGE_SIZE,
      toPagingInteger(pageSize, DEFAULT_BLOCKED_ACTORS_PAGE_SIZE),
    );

    const { rows, count } = await BlockedActorEntity.findAndCountAll({
      where: { calendar_id: calendarId },
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit,
      offset: (currentPage - 1) * limit,
    });
    return {
      blockedActors: rows.map(row => row.toModel()),
      pagination: {
        currentPage,
        totalPages: Math.ceil(count / limit),
        totalCount: count,
        limit,
      },
    };
  }

  /**
   * Validates that a calendar actor exists and is in the following list for a calendar.
   * Throws if the actor is not found or is not being followed.
   *
   * @param calendarId - The calendar UUID
   * @param actorId - The calendar actor UUID
   * @returns The CalendarActor model
   * @throws Error if actor not found or not in following list
   */
  async getActorInFollowing(calendarId: string, actorId: string): Promise<CalendarActor> {
    const actor = await CalendarActorEntity.findByPk(actorId);
    if (!actor) {
      throw new Error('actor not found');
    }

    const follow = await FollowingCalendarEntity.findOne({
      where: { calendar_actor_id: actorId, calendar_id: calendarId },
    });
    if (!follow) {
      throw new Error('actor is not in the following list for this calendar');
    }

    return actor.toModel();
  }

  /**
   * The events a calendar auto-reposted that the given followed calendar
   * authored (`attributed_to` is its actor), each with the source categories
   * recorded when it arrived (empty when none were recorded).
   *
   * @param calendarId - The local calendar that auto-reposted
   * @param sourceActorId - The CalendarActor entity ID of the followed calendar
   */
  async listAutoRepostedOriginals(calendarId: string, sourceActorId: string): Promise<{ eventId: string; sourceCategories: { id: string }[] }[]> {
    const actor = await CalendarActorEntity.findByPk(sourceActorId);
    if (!actor) {
      return [];
    }

    const shares = await SharedEventEntity.findAll({
      where: { calendar_id: calendarId, auto_posted: true },
      attributes: ['event_id'],
    });
    if (shares.length === 0) {
      return [];
    }

    const eventObjects = await EventObjectEntity.findAll({
      where: {
        event_id: shares.map(share => share.event_id),
        attributed_to: actor.actor_uri,
      },
    });
    return eventObjects.map(eventObject => ({
      eventId: eventObject.event_id,
      sourceCategories: eventObject.source_categories ?? [],
    }));
  }

  /**
   * Update the auto-repost policy for a follow relationship
   * @param calendar The local calendar that owns the follow relationship
   * @param followId The ID of the follow relationship to update
   * @param autoRepostOriginals Whether to auto-repost original events
   * @param autoRepostReposts Whether to auto-repost shared events
   * @param autoRepostNotOpen Whether to also auto-repost events that are not
   *   open to the public; omitted leaves the stored value unchanged
   */
  async updateFollowPolicy(
    calendar: Calendar,
    followId: string,
    autoRepostOriginals: boolean,
    autoRepostReposts: boolean,
    autoRepostNotOpen?: boolean,
  ): Promise<void> {
    // Validate policy settings
    ActivityPubService.validateRepostPolicySettings(autoRepostOriginals, autoRepostReposts);

    const followEntity = await FollowingCalendarEntity.findOne({
      where: {
        id: followId,
        calendar_id: calendar.id,
      },
    });

    if (!followEntity) {
      throw new FollowRelationshipNotFoundError('Follow relationship not found: ' + followId);
    }

    followEntity.auto_repost_originals = autoRepostOriginals;
    followEntity.auto_repost_reposts = autoRepostReposts;
    if (autoRepostNotOpen !== undefined) {
      followEntity.auto_repost_not_open = autoRepostNotOpen;
    }
    await followEntity.save();
  }

  /**
   * Lookup a remote calendar by identifier using WebFinger protocol
   * @param identifier The remote calendar identifier (username@domain)
   * @returns Preview information for the remote calendar. `pageUrl` is the
   *   public page the peer declares in its actor document, already sanitized
   *   and origin-pinned; null when the peer declared nothing usable, and absent
   *   for a local calendar (whose page URL we build ourselves).
   */
  async lookupRemoteCalendar(identifier: string): Promise<{
    name: string;
    description?: string;
    domain: string;
    actorUrl: string;
    pageUrl?: string | null;
    calendarId?: string;
  }> {
    const normalizedIdentifier = ActivityPubService.normalizeIdentifier(identifier);
    if (!normalizedIdentifier) {
      throw new InvalidRemoteCalendarIdentifierError('Invalid calendar identifier format');
    }

    const [username, domain] = normalizedIdentifier.split('@');
    const localDomain = config.get('domain') as string;

    // Check if this is a local calendar
    if (domain === localDomain) {
      const calendar = await this.calendarService.getCalendarByName(username);
      if (!calendar) {
        throw new RemoteCalendarNotFoundError(`Calendar "${username}" not found`);
      }

      return {
        name: calendar.content('en').title || username,
        description: calendar.content('en').description || undefined,
        domain: localDomain,
        actorUrl: await this.actorUrl(calendar),
        calendarId: calendar.id,
      };
    }

    // Perform WebFinger lookup for remote calendars. Use the normalized
    // identifier so the WebFinger resource parameter matches the values
    // used for validation and local-domain comparison.
    const webfingerUrl = `https://${domain}/.well-known/webfinger?resource=acct:${normalizedIdentifier}`;
    let webfingerResponse;

    try {
      await validateUrlNotPrivate(webfingerUrl);
      webfingerResponse = await axios.get(webfingerUrl, {
        timeout: PUBLIC_KEY_FETCH_TIMEOUT_MS,
        maxRedirects: 0,
        ...federationRequestBounds(ACTOR_PROFILE_MAX_BYTES),
      });
    }
    catch (error: any) {
      if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED') {
        throw new RemoteDomainUnreachableError(`Could not connect to ${domain}`);
      }
      if (error.response?.status === 404) {
        throw new RemoteCalendarNotFoundError(`Calendar "${username}" not found on ${domain}`);
      }
      logger.warn({ err: error, domain, stage: 'webfinger' }, 'Remote calendar lookup failed');
      throw new RemoteProfileFetchError();
    }

    // Find the ActivityPub actor URL from WebFinger links
    const actorLink = webfingerResponse.data.links?.find(
      (link: any) => link.rel === 'self' && link.type === 'application/activity+json',
    );

    if (!actorLink || !actorLink.href) {
      throw new ActivityPubNotSupportedError('Calendar does not support ActivityPub federation');
    }

    const actorUrl = actorLink.href;

    // Fetch the actor profile
    let profileResponse;
    try {
      await validateUrlNotPrivate(actorUrl);
      profileResponse = await axios.get(actorUrl, {
        headers: activityPubGetHeaders(),
        timeout: PUBLIC_KEY_FETCH_TIMEOUT_MS,
        maxRedirects: 0,
        // Caps the *response* body and the total time.
        ...federationRequestBounds(ACTOR_PROFILE_MAX_BYTES),
      });
    }
    catch (error: any) {
      if (error.response?.status === 404) {
        throw new RemoteCalendarNotFoundError();
      }
      logger.warn({ err: error, domain, stage: 'actor' }, 'Remote calendar lookup failed');
      throw new RemoteProfileFetchError();
    }

    const profile = profileResponse.data;

    return {
      name: profile.name || profile.preferredUsername || username,
      description: profile.summary || undefined,
      domain,
      actorUrl,
      // The peer's own answer to "where does a human see this calendar?".
      // Reading it here is the only network fetch involved: the display path
      // reads the cached value and never fetches.
      pageUrl: sanitizePeerPageUrl(profile.url, actorUrl),
    };
  }

  async addToOutbox(calendar: Calendar, message: ActivityPubActivity) {
    await addToOutboxHelper(this.eventBus, calendar, message);
  }

  async getFeed(calendar: Calendar, page?: number, pageSize?: number): Promise<Record<string, any>[]> {
    // Use CalendarInterface to get events from followed sources.
    // This keeps the calendar domain boundary intact: EventEntity is accessed
    // only within the calendar domain, not here in the ActivityPub domain.
    const events = await this.calendarService.getEventsFromFollowedSources(calendar, page, pageSize);

    // Batch fetch all shared events for these events in a single query.
    //
    // SharedEventEntity.event_id always stores a UUID (EventEntity.id).
    // This invariant is enforced by shareEvent(), which throws if no
    // EventObjectEntity exists (and therefore no UUID can be resolved).
    const eventIds = events.map(event => event.id);

    const sharedEvents = await SharedEventEntity.findAll({
      where: {
        event_id: eventIds,
        calendar_id: calendar.id,
      },
    });

    // Build a lookup map for O(1) access
    const sharedEventMap = new Map(
      sharedEvents.map(shared => [shared.event_id, shared]),
    );

    // Batch fetch EventObjectEntity records for all events to resolve:
    // - attributed_to (actor_uri) for source calendar identification
    // - ap_id (full ActivityPub URL) for eventSourceUrl returned to the client
    //
    // Remote events (calendarId = null) always have EventObjectEntity records.
    // Local events may also have EventObjectEntity records if they have been published via AP.
    const eventObjects = eventIds.length > 0
      ? await EventObjectEntity.findAll({
        where: { event_id: eventIds },
      })
      : [];

    // Build a map from event_id -> attributed_to (actor_uri) for remote events
    const eventActorMap = new Map(
      eventObjects.map(eo => [eo.event_id, eo.attributed_to]),
    );

    // Build a map from event_id -> ap_id (full AP URL) for eventSourceUrl
    const eventApUrlMap = new Map(
      eventObjects.map(eo => [eo.event_id, eo.ap_id]),
    );

    // Build a map from local calendarId -> actor_uri for local events in the feed
    // Only needed when there are local events (calendarId != null)
    const localCalendarIds = [...new Set(
      events
        .filter(event => event.calendarId !== null)
        .map(event => event.calendarId as string),
    )];

    const localCalendarActors = localCalendarIds.length > 0
      ? await CalendarActorEntity.findAll({
        where: {
          calendar_id: localCalendarIds,
          actor_type: 'local',
        },
      })
      : [];

    // Build a map from calendarId -> actor_uri for local calendars
    const localCalendarActorMap = new Map(
      localCalendarActors.map(ca => [ca.calendar_id as string, ca.actor_uri]),
    );

    // Map events with repost status and source calendar actor ID using the lookup maps
    const eventsWithRepostStatus = events.map((event) => {
      // SharedEventEntity.event_id is always a UUID — look up by event.id directly
      const sharedEvent = sharedEventMap.get(event.id);

      let repostStatus: 'none' | 'manual' | 'auto' = 'none';
      if (sharedEvent) {
        repostStatus = sharedEvent.auto_posted ? 'auto' : 'manual';
      }

      // Resolve the source calendar actor URI and convert to human-readable identifier
      let sourceCalendarActorId: string | null = null;
      if (event.calendarId === null) {
        // Remote event: look up actor_uri from EventObjectEntity
        const actorUri = eventActorMap.get(event.id);
        if (actorUri) {
          sourceCalendarActorId = actorUriToIdentifier(actorUri);
        }
      }
      else {
        // Local event: look up actor_uri from CalendarActorEntity
        const actorUri = localCalendarActorMap.get(event.calendarId);
        if (actorUri) {
          sourceCalendarActorId = actorUriToIdentifier(actorUri);
        }
      }

      // Build content object keyed by language from CalendarEvent._content
      const contentByLanguage: Record<string, any> = {};
      for (const [language, c] of Object.entries(event._content)) {
        contentByLanguage[language] = {
          title: c.name || '',
          name: c.name || '',
          description: c.description,
        };
      }

      // Transform schedules from CalendarEventSchedule domain models to the
      // wire format expected by the client (ISO strings for start/end dates).
      // CalendarEventSchedule.startDate is already timezone-corrected by
      // EventScheduleEntity.toModel(), so we just call toISO() directly.
      const schedules = event.schedules.map((s: any) => ({
        id: s.id,
        start: s.startDate ? s.startDate.toISO() : null,
        end: s.endDate ? s.endDate.toISO() : null,
        frequency: s.frequency,
        interval: s.interval,
        count: s.count,
        byDay: s.byDay || [],
        isException: s.isExclusion,
      }));

      // Extract category IDs from the CalendarEvent.categories array
      // (populated by getEventsFromFollowedSources from categoryAssignments)
      const categoryIds = (event.categories || []).map((c: any) => c.id);

      // eventSourceUrl must be the full ActivityPub URL for the event.
      // The client uses this to call shareEvent(), which validates that it starts with https://.
      // Look up the AP URL from EventObjectEntity; this is the canonical AP identifier.
      // For local events that have never been published via ActivityPub (no EventObjectEntity
      // record), derive the canonical AP URL from the calendar actor URI so reposting works.
      let eventSourceUrl = eventApUrlMap.get(event.id) ?? '';
      if (!eventSourceUrl && event.calendarId !== null) {
        const localActorUri = localCalendarActorMap.get(event.calendarId);
        if (localActorUri) {
          eventSourceUrl = `${localActorUri}/events/${event.id}`;
        }
      }

      // Build location object in camelCase format for the client
      const location = event.location ? {
        id: event.location.id,
        name: event.location.name,
        address: event.location.address,
        city: event.location.city,
        state: event.location.state,
        postalCode: event.location.postalCode,
        country: event.location.country,
      } : null;

      const transformedEvent = {
        id: event.id,
        calendar_id: event.calendarId,
        content: contentByLanguage,
        schedules,
        categoryIds,
        location,
        audience: event.audience,
        repostStatus,
        sourceCalendarActorId,
        eventSourceUrl,
      };

      return transformedEvent;
    });

    return eventsWithRepostStatus;
  }
}

export default ActivityPubService;
