import { DateTime } from "luxon";
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from "events";
import { logError } from '@/server/common/helper/error-logger';
import { logActivityRejection } from '../helper/rejection-logger';
import { flagActorHostUri } from '../helper/flag-actor-host';
import { ActivityIdOriginMismatchError, isActivityIdOnOrigin } from '../helper/activity-id-origin';
import { SenderInstanceBlockedError } from '../helper/sender-instance-blocked';
import { validateActorUriProtocol } from '@/server/common/helper/uri-validation';
import { looksLikeUuid } from '@/server/common/helper/uuid';
import { instanceHostFromOrigin, normalizeInstanceHost } from '@/server/common/helper/instance-host';
import { createLogger } from '@/server/common/helper/logger';

const logger = createLogger('activitypub');

import CreateActivity from "@/server/activitypub/model/action/create";
import UpdateActivity from "@/server/activitypub/model/action/update";
import DeleteActivity from "@/server/activitypub/model/action/delete";
import FollowActivity from "@/server/activitypub/model/action/follow";
import AcceptActivity from "@/server/activitypub/model/action/accept";
import RejectActivity from "@/server/activitypub/model/action/reject";
import IgnoreActivity from "@/server/activitypub/model/action/ignore";
import AnnounceActivity from "@/server/activitypub/model/action/announce";
import UndoActivity from "@/server/activitypub/model/action/undo";
import { ActivityPubInboxMessageEntity, ActivityPubOutboxMessageEntity, EventActivityEntity, FollowerCalendarEntity, FollowingCalendarEntity, RepostDismissalEntity, SharedEventEntity } from "@/server/activitypub/entity/activitypub";
import { EventObjectEntity } from "@/server/activitypub/entity/event_object";
import db from "@/server/common/entity/db";
import RemoteCalendarService from "@/server/activitypub/service/remote_calendar";
import type { InboxAuthContext } from "@/server/activitypub/service/server";
import { ActivityPubEventRepostedPayload, ActivityPubFollowAcceptedPayload } from "@/server/activitypub/events/types";
import { EventObject } from "@/server/activitypub/model/object/event";
import { NoteObject } from "@/server/activitypub/model/object/note";
import { ActivityPubActivity, ActivityPubActor } from "@/server/activitypub/model/base";
import CalendarInterface from "@/server/calendar/interface";
import ModerationInterface from "@/server/moderation/interface";
import { CalendarEvent } from "@/common/model/events";
import { ReportCategory } from "@/common/model/report";
import { FederatedReportRateLimitError } from "@/common/exceptions/report";
import { EventNotFoundError } from "@/common/exceptions/calendar";
import expressHelper from "@/server/common/helper/express";
import { Calendar } from "@/common/model/calendar";
import { addToOutbox } from "@/server/activitypub/helper/outbox";
import { canonicalActorUri } from "@/server/activitypub/helper/actor-uri";
import { isActorBlocked, lockActorFollows } from "@/server/activitypub/helper/blocked-actor";
import { isHostBlocked } from "@/server/activitypub/helper/blocked-host";
import { isPubliclyAddressed as isActivityPubliclyAddressed, isQuietlyAddressed } from "@/server/activitypub/helper/addressing";
import { verifiedOriginMatchesEvent } from "@/server/activitypub/helper/event-origin";
import { fetchRemoteObject } from "@/server/activitypub/helper/remote-fetch";
import { findOrCreateLocalEventObject } from "@/server/activitypub/helper/local-event-object";
import { parseInboundFepCategories, resolveFepCategoriesToLocalIds } from "@/server/activitypub/helper/fep_category_map";
import { Op, UniqueConstraintError } from "sequelize";
import config from "config";

/** Options for {@link ProcessInboxService.processInboxMessages}. */
export interface ProcessInboxMessagesOptions {
  /** Leave rows written (`createdAt`) less than this many ms ago. */
  skipNewerThanMs?: number;
}

/**
 * Cache entry for authorization results
 */
interface AuthorizationCacheEntry {
  authorized: boolean;
  expiresAt: number;
}

/**
 * LRU cache for authorization results with automatic expiration.
 * Extends Map to provide LRU eviction when size limit is reached.
 */
class AuthorizationLRUCache {
  private cache: Map<string, { value: AuthorizationCacheEntry, accessOrder: number }> = new Map();
  private accessCounter: number = 0;
  private maxSize: number;
  private ttl: number;

  constructor(maxSize: number = 1000, ttlMs: number = 5 * 60 * 1000) {
    this.maxSize = maxSize;
    this.ttl = ttlMs;
  }

  set(key: string, value: AuthorizationCacheEntry): void {
    // If key exists, remove it first to update access order
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }

    // Add new entry with current access order
    this.cache.set(key, { value, accessOrder: ++this.accessCounter });

    // Evict oldest entries if we exceeded max size
    if (this.cache.size > this.maxSize) {
      this.evictOldest();
    }
  }

  get(key: string): AuthorizationCacheEntry | undefined {
    const item = this.cache.get(key);
    if (!item) {
      return undefined;
    }

    // Update access order for LRU
    this.cache.delete(key);
    item.accessOrder = ++this.accessCounter;
    this.cache.set(key, item);

    return item.value;
  }

  delete(key: string): void {
    this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
    this.accessCounter = 0;
  }

  keys(): IterableIterator<string> {
    return this.cache.keys();
  }

  entries(): IterableIterator<[string, { value: AuthorizationCacheEntry, accessOrder: number }]> {
    return this.cache.entries();
  }

  get size(): number {
    return this.cache.size;
  }

  /**
   * Get cache statistics for monitoring
   * @returns Object with cache size, max size, and utilization percentage
   */
  getStats(): { size: number; maxSize: number; utilization: number } {
    const utilization = this.maxSize > 0 ? (this.cache.size / this.maxSize) * 100 : 0;
    return {
      size: this.cache.size,
      maxSize: this.maxSize,
      utilization: Math.round(utilization * 100) / 100, // Round to 2 decimal places
    };
  }

  /**
   * Evict the least recently used entries to maintain max size
   */
  private evictOldest(): void {
    const entriesToRemove = this.cache.size - this.maxSize;
    if (entriesToRemove <= 0) {
      return;
    }

    // Find entries with oldest access order
    const entries = Array.from(this.cache.entries());
    entries.sort((a, b) => a[1].accessOrder - b[1].accessOrder);

    for (let i = 0; i < entriesToRemove; i++) {
      this.cache.delete(entries[i][0]);
    }
  }
}

/**
 * Service responsible for processing incoming ActivityPub messages in the inbox.
 *
 * This service includes an in-memory cache for remote editor authorization checks
 * to improve performance by avoiding redundant database queries. Cache entries
 * are stored in an LRU cache with a maximum size of 1000 entries and a 5-minute TTL.
 *
 * The service also filters incoming content from blocked instances via the
 * ModerationInterface, rejecting activities early in the processing pipeline.
 */
class ProcessInboxService {
  calendarInterface: CalendarInterface;
  moderationInterface?: ModerationInterface;
  eventBus: EventEmitter;
  remoteCalendarService: RemoteCalendarService;

  /**
   * LRU cache for remote editor authorization checks.
   * Key format: `${calendarId}:${actorUri}`
   * Value: { authorized: boolean }
   * Max size: 1000 entries with LRU eviction
   */
  private authorizationCache: AuthorizationLRUCache;

  /**
   * Cache TTL in milliseconds (5 minutes)
   */
  private readonly CACHE_TTL = 5 * 60 * 1000;

  /**
   * Maximum cache size (number of entries)
   */
  private readonly CACHE_MAX_SIZE = 1000;

  constructor(eventBus: EventEmitter, calendarInterface: CalendarInterface, moderationInterface?: ModerationInterface) {
    this.eventBus = eventBus;
    this.calendarInterface = calendarInterface;
    this.moderationInterface = moderationInterface;
    this.remoteCalendarService = new RemoteCalendarService();
    this.authorizationCache = new AuthorizationLRUCache(this.CACHE_MAX_SIZE, this.CACHE_TTL);
  }

  /**
   * Extracts the normalized host from an actor URI: lowercased, one trailing
   * dot stripped, no port.
   *
   * @param actorUri - The actor URI to parse
   * @returns The normalized hostname, or empty string if parsing fails
   */
  private extractDomainFromActorUri(actorUri: string): string {
    try {
      const url = new URL(actorUri);
      return normalizeInstanceHost(url.hostname);
    }
    catch {
      return '';
    }
  }

  /**
   * Returns the first sending host of an inbound activity that the block list
   * covers, or null when none is.
   *
   * Two hosts are checked: the verified peer origin (the DEC-013 policy key:
   * `auth_origin` on a stored row, `InboxAuthContext.origin` before one
   * exists) and the payload's actor host. The actor host is a
   * claim, but a deny-list can only over-block, so a claim may add a
   * rejection of the claimant's own activity, never remove one. Neither
   * check branches on `auth_source`.
   *
   * `isHostBlocked` holds the rules for this instance's own host and for a
   * host with an empty label.
   *
   * @param authOrigin - The verified sender origin, if known
   * @param actorUri - The payload's actor, if any
   * @returns The matched host, or null
   */
  private async findBlockedSenderHost(
    authOrigin: InboxAuthContext['origin'] | undefined,
    actorUri: unknown,
  ): Promise<string | null> {
    if (!this.moderationInterface) {
      return null;
    }

    const hosts = new Set([
      instanceHostFromOrigin(authOrigin ?? null),
      actorUri ? this.extractDomainFromActorUri(String(actorUri)) : '',
    ]);

    for (const host of hosts) {
      if (await isHostBlocked(this.moderationInterface, host)) {
        return host;
      }
    }
    return null;
  }

  /**
   * Returns the host of an Announce's object IRI when the block list covers
   * it, or null.
   *
   * The IRI is a claim by the sender, which a deny-list may act on: it can
   * only add a rejection. The object is not fetched.
   *
   * @param message - The Announce payload
   * @returns The matched host, or null
   */
  private async findBlockedAnnouncedObjectHost(message: any): Promise<string | null> {
    if (!this.moderationInterface) {
      return null;
    }

    const object = message?.object;
    const iri = typeof object === 'string' ? object : object?.id;
    if (!iri || typeof iri !== 'string') {
      return null;
    }

    const host = this.extractDomainFromActorUri(iri);
    return await isHostBlocked(this.moderationInterface, host) ? host : null;
  }

  /**
   * Logs the refusal of an activity from a blocked instance. The caller
   * decides how much of the actor may be recorded.
   *
   * @param rejection.blockedHost - The host that matched the block list
   * @param rejection.activityType - The activity's type
   * @param rejection.loggableActorUri - The actor as it may appear in a log
   * @param rejection.calendar - The receiving calendar
   * @param rejection.activityId - The activity's id
   */
  private logBlockedSenderRejection(rejection: {
    blockedHost: string;
    activityType: string;
    loggableActorUri: string;
    calendar: Calendar;
    activityId: string;
  }): void {
    const { blockedHost, activityType, loggableActorUri, calendar, activityId } = rejection;

    logger.info({
      domain: blockedHost,
      activityType,
      calendarId: calendar.id,
      activityId,
      actorUri: loggableActorUri,
    }, '[INBOX] Rejected activity from blocked instance');

    logActivityRejection({
      rejection_type: 'blocked_instance',
      activity_type: activityType,
      actor_uri: loggableActorUri,
      actor_domain: blockedHost,
      calendar_id: calendar.id,
      calendar_url_name: calendar.urlName,
      reason: `Activity rejected from blocked instance: ${blockedHost}`,
      message_id: activityId,
    });
  }

  /**
   * Logs the refusal of an Announce whose object is on a blocked instance.
   * The object IRI is not recorded.
   *
   * @param rejection.blockedHost - The object host that matched the block list
   * @param rejection.actorUri - The announcing actor
   * @param rejection.calendar - The receiving calendar
   * @param rejection.activityId - The activity's id
   */
  private logBlockedObjectRejection(rejection: {
    blockedHost: string;
    actorUri: string;
    calendar: Calendar;
    activityId: string;
  }): void {
    const { blockedHost, actorUri, calendar, activityId } = rejection;

    logger.info({
      domain: blockedHost,
      activityType: 'Announce',
      calendarId: calendar.id,
      activityId,
      actorUri,
    }, '[INBOX] Rejected Announce of an object on a blocked instance');

    logActivityRejection({
      rejection_type: 'blocked_instance',
      activity_type: 'Announce',
      actor_uri: actorUri,
      actor_domain: this.extractDomainFromActorUri(actorUri) || 'unknown',
      calendar_id: calendar.id,
      calendar_url_name: calendar.urlName,
      reason: `Announce rejected: object is on blocked instance: ${blockedHost}`,
      message_id: activityId,
    });
  }

  /**
   * Extracts the domain from an actor URI for logging purposes.
   * Returns 'unknown' for invalid URIs.
   *
   * @param actorUri - The actor URI to parse
   * @returns The domain name or 'unknown'
   */
  private extractDomain(actorUri: string): string {
    try {
      const url = new URL(actorUri);
      return url.hostname;
    }
    catch {
      return 'unknown';
    }
  }

  /**
   * Processes all unprocessed inbox messages in batches.
   *
   * With `skipNewerThanMs`, rows written (`createdAt`) less than that many
   * milliseconds before the call are left alone. The cutoff is fixed when
   * the call starts, so rows inside the window are excluded by the query and
   * the loop ends once only they remain. `message_time` cannot serve here:
   * for live deliveries it is the sender's published time, not the write.
   * A zero window still fixes a cutoff, and a row written in the same
   * millisecond qualifies.
   *
   * Rows are taken by `message_time`, then by `createdAt`: `clampMessageTime`
   * floors every activity older than two years to the same instant, so an
   * old Announce and its Undo can tie, and the backfill writes them oldest
   * first. `createdAt` has millisecond resolution, so the tie-break is
   * best-effort: two rows written within the same millisecond can still tie.
   *
   * @param options.skipNewerThanMs - Minimum age of a row's write, in ms
   * @returns {Promise<void>}
   */
  async processInboxMessages(options: ProcessInboxMessagesOptions = {}) {

    const where: Record<string, unknown> = { processed_time: null };
    if ( options.skipNewerThanMs !== undefined ) {
      where.createdAt = { [Op.lte]: new Date(Date.now() - options.skipNewerThanMs) };
    }

    let messages: ActivityPubInboxMessageEntity[] = [];

    do {
      messages = await ActivityPubInboxMessageEntity.findAll({
        where,
        order: [ ['message_time', 'ASC'], ['createdAt', 'ASC'] ],
        limit: 1000,
      });

      for( const message of messages ) {
        await this.processInboxMessage(message);
      }
    } while( messages.length > 0 );
  }

  /**
   * Counts the rows the inbox drain has yet to process, and finds the
   * longest-waiting one.
   *
   * The predicate is the drain's own base (`processed_time IS NULL`) with no
   * age cutoff, so rows the drain leaves to live delivery are counted. The
   * oldest row is read by `createdAt`, the write time, because `message_time`
   * is the sender's clamped published time and would report false ages.
   *
   * @returns The unprocessed count and the oldest row's write time, or null
   *   when nothing is waiting
   */
  async getUnprocessedStats(): Promise<{ count: number; oldestStoredAt: Date | null }> {
    const where = { processed_time: null };
    const count = await ActivityPubInboxMessageEntity.count({ where });
    const oldest = count > 0 ? await ActivityPubInboxMessageEntity.min('createdAt', { where }) : null;

    return { count, oldestStoredAt: oldest ? new Date(oldest as Date) : null };
  }

  /**
   * Processes a single inbox message based on its type.
   * Checks if the source instance is blocked before processing.
   *
   * @param {ActivityPubInboxMessageEntity} message - The message entity to process
   * @returns {Promise<void>}
   */
  async processInboxMessage(message: ActivityPubInboxMessageEntity ) {
    try {
      // Inside the try: a lookup that throws marks this row as an error like
      // any other failure. Outside it, the throw would end the drain, and
      // every later drain would stop at the same row, which sorts first.
      const calendar = await this.calendarInterface.getCalendar(message.calendar_id);
      if ( ! calendar ) {
        throw new Error("No calendar found for inbox");
      }

      // Reject the row if its verified origin or its actor is on a blocked
      // instance (see findBlockedSenderHost), or if it is an Announce of an
      // object on one (see findBlockedAnnouncedObjectHost).
      const actorUri = (message.message as any)?.actor;
      const blockedHost = await this.findBlockedSenderHost(message.auth_origin, actorUri);
      if (blockedHost) {
        // A Flag's actor is a remote moderation reporter. Everywhere else
        // that identity is reduced to a bare instance host before anything
        // durable is written (see flagActorHostUri); the rejection logs
        // must not be the one place that records it in full.
        const loggableActorUri = message.type === 'Flag' || !actorUri
          ? flagActorHostUri(blockedHost)
          : String(actorUri);

        this.logBlockedSenderRejection({
          blockedHost,
          activityType: message.type || 'unknown',
          loggableActorUri,
          calendar,
          activityId: message.id,
        });

        await message.update({
          processed_time: DateTime.now().toJSDate(),
          processed_status: 'blocked',
        });

        return;
      }

      if (message.type === 'Announce') {
        const blockedObjectHost = await this.findBlockedAnnouncedObjectHost(message.message);
        if (blockedObjectHost) {
          this.logBlockedObjectRejection({
            blockedHost: blockedObjectHost,
            actorUri: String(actorUri),
            calendar,
            activityId: message.id,
          });

          await message.update({
            processed_time: DateTime.now().toJSDate(),
            processed_status: 'blocked',
          });

          return;
        }
      }

      // Relationship-based filtering for Calendar actors.
      //
      // Flag is deliberately NOT filtered: a moderation report from an
      // instance this calendar has no follow relationship with is the
      // expected case, not an anomaly, so unsolicited Flags are accepted.
      // The sender-side gates that do apply to a Flag are the blocked-instance
      // check above and the inbox route's per-actor and per-calendar rate
      // limiters.
      const FILTERED_TYPES = ['Create', 'Update', 'Delete', 'Announce'];
      if (actorUri && FILTERED_TYPES.includes(message.type)) {
        const isPersonActor = await this.isPersonActorUri(actorUri);
        if (!isPersonActor) {
          const hasRelationship = await this.hasRelationshipWithCalendar(calendar, actorUri, message);
          if (!hasRelationship) {
            const domain = this.extractDomainFromActorUri(actorUri);
            logActivityRejection({
              rejection_type: 'no_relationship',
              activity_type: message.type || 'unknown',
              actor_uri: actorUri,
              actor_domain: domain || 'unknown',
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: `Activity rejected: no follow relationship with sender`,
              message_id: message.id,
            });
            await message.update({
              processed_time: DateTime.now().toJSDate(),
              processed_status: 'rejected',
            });
            return;
          }
        }
      }
      await this.dispatchByType(calendar, message);
      await message.update({
        processed_time: DateTime.now().toJSDate(),
        processed_status: 'ok',
      });
    }
    catch (e) {
      logError(e, `Error processing inbox message for calendar ${message.calendar_id}`);
      await message.update({
        processed_time: DateTime.now().toJSDate(),
        processed_status: 'error',
      });
    }
  }

  /**
   * Dispatches a parsed inbox row to the per-type handler. Shared by
   * processInboxMessage (HTTP-arrived activities) and
   * handleLocalActivityDispatch (in-process activities from the local
   * outbox). The trust contract for the local path is documented at
   * `handleLocalActivityDispatch`.
   *
   * NOTE: the blocked-instance checks (sender host, and the object host of an
   * Announce) and the FILTERED_TYPES relationship check live on
   * `processInboxMessage` above and are intentionally NOT inside this helper.
   * Local dispatch bypasses all of them (you cannot block yourself; no
   * relationship requirement applies to your own outbound traffic).
   *
   * @param calendar - The calendar context for the activity
   * @param message - The persisted inbox row (HTTP path: row written by
   *   addToInbox; local path: row written by handleLocalActivityDispatch
   *   via the findOne-then-create idempotent insertion pattern)
   * @param options - When `trustLocalOrigin: true`, the per-type handlers
   *   skip remote `attributedTo` ownership verification because the
   *   activity's authenticity is established by row provenance. Set only
   *   on the local-dispatch path. HTTP callers omit the flag.
   */
  private async dispatchByType(
    calendar: Calendar,
    message: ActivityPubInboxMessageEntity,
    options: { trustLocalOrigin?: boolean } = {},
  ): Promise<void> {
    switch( message.type ) {
      case 'Create':
        {
          const activity = CreateActivity.fromObject(message.message);
          if (!activity) {
            const actorUri = (message.message as any)?.actor || 'unknown';
            logActivityRejection({
              rejection_type: 'parse_failure',
              activity_type: 'Create',
              actor_uri: actorUri,
              actor_domain: this.extractDomain(actorUri),
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: 'Failed to parse Create activity',
              message_id: message.id,
            });
            throw new Error('Failed to parse Create activity');
          }
          await this.processCreateEvent(calendar, activity, { ...options, authOrigin: message.auth_origin });
        }
        break;
      case 'Update':
        {
          const activity = UpdateActivity.fromObject(message.message);
          if (!activity) {
            const actorUri = (message.message as any)?.actor || 'unknown';
            logActivityRejection({
              rejection_type: 'parse_failure',
              activity_type: 'Update',
              actor_uri: actorUri,
              actor_domain: this.extractDomain(actorUri),
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: 'Failed to parse Update activity',
              message_id: message.id,
            });
            throw new Error('Failed to parse Update activity');
          }
          await this.processUpdateEvent(calendar, activity, { ...options, authOrigin: message.auth_origin });
        }
        break;
      case 'Delete':
        {
          const activity = DeleteActivity.fromObject(message.message);
          if (!activity) {
            const actorUri = (message.message as any)?.actor || 'unknown';
            logActivityRejection({
              rejection_type: 'parse_failure',
              activity_type: 'Delete',
              actor_uri: actorUri,
              actor_domain: this.extractDomain(actorUri),
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: 'Failed to parse Delete activity',
              message_id: message.id,
            });
            throw new Error('Failed to parse Delete activity');
          }
          await this.processDeleteEvent(calendar, activity, options);
        }
        break;
      case 'Follow':
        {
          const activity = FollowActivity.fromObject(message.message);
          if (!activity) {
            const actorUri = (message.message as any)?.actor || 'unknown';
            logActivityRejection({
              rejection_type: 'parse_failure',
              activity_type: 'Follow',
              actor_uri: actorUri,
              actor_domain: this.extractDomain(actorUri),
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: 'Failed to parse Follow activity',
              message_id: message.id,
            });
            throw new Error('Failed to parse Follow activity');
          }
          await this.processFollowAccount(calendar, activity);
        }
        break;
      case 'Accept':
        {
          const activity = AcceptActivity.fromObject(message.message);
          if (!activity) {
            const actorUri = (message.message as any)?.actor || 'unknown';
            logActivityRejection({
              rejection_type: 'parse_failure',
              activity_type: 'Accept',
              actor_uri: actorUri,
              actor_domain: this.extractDomain(actorUri),
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: 'Failed to parse Accept activity',
              message_id: message.id,
            });
            throw new Error('Failed to parse Accept activity');
          }
          await this.processAcceptActivity(calendar, activity);
        }
        break;
      case 'Reject':
        {
          const activity = RejectActivity.fromObject(message.message);
          if (!activity) {
            const actorUri = (message.message as any)?.actor || 'unknown';
            logActivityRejection({
              rejection_type: 'parse_failure',
              activity_type: 'Reject',
              actor_uri: actorUri,
              actor_domain: this.extractDomain(actorUri),
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: 'Failed to parse Reject activity',
              message_id: message.id,
            });
            throw new Error('Failed to parse Reject activity');
          }
          await this.processRejectActivity(calendar, activity);
        }
        break;
      case 'Announce':
        {
          const activity = AnnounceActivity.fromObject(message.message);
          if (!activity) {
            const actorUri = (message.message as any)?.actor || 'unknown';
            logActivityRejection({
              rejection_type: 'parse_failure',
              activity_type: 'Announce',
              actor_uri: actorUri,
              actor_domain: this.extractDomain(actorUri),
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: 'Failed to parse Announce activity',
              message_id: message.id,
            });
            throw new Error('Failed to parse Announce activity');
          }
          await this.processShareEvent(calendar, activity);
        }
        break;
      case 'Join':
        {
          // FEP-8a8e: Pavillion has no attendance model (events are emitted with
          // joinMode: 'none'), so an inbound Join is never actionable. The FEP
          // requires we respond with an Ignore rather than silently drop it.
          // No state is mutated here. The blocked-instance gate in
          // processInboxMessage already short-circuits Joins from blocked
          // instances before dispatch, so this handler only runs for allowed
          // senders.
          await this.processJoinActivity(calendar, message.message);
        }
        break;
      case 'Ignore':
        // FEP-8a8e's reply to an unhandled Join, in the receiving direction.
        // An Ignore is purely informational — it says the referenced activity
        // was seen and deliberately not acted on. Pavillion keeps no Join or
        // attendance state (DEC-004), so there is nothing to clear and nothing
        // to reply to; the persisted ap_inbox row IS the outcome.
        //
        // This is a per-type case rather than a general "recognized but
        // unhandled types are a no-op" default, because the `default: throw`
        // below is load-bearing: it is what marks a type dispatch genuinely
        // does not know about as processed_status: 'error'. Broadening the
        // default would silence that signal for every future type, including
        // ones added to the route switch but never wired into dispatch.
        // Attribute the row to the sending instance so a burst of Ignores —
        // which leaves no other operator-visible trace — can be traced.
        logger.info(
          {
            activityId: message.id,
            actor_domain: this.extractDomain((message.message as any)?.actor || 'unknown'),
            calendarUrlName: calendar.urlName,
          },
          '[INBOX] Recorded inbound Ignore; no action taken',
        );
        break;
      case 'Flag':
        {
          await this.processFlagActivity(calendar, message.message, message.auth_origin);
        }
        break;
      case 'Undo':
        {
          // The target may arrive as a URI or as the undone activity embedded
          // inline; only its id is used, and the stored row it names is what
          // gets undone.
          const undoTargetId = message.message && typeof message.message === 'object'
            ? UndoActivity.targetIdOf((message.message as any).object)
            : null;
          if (!undoTargetId) {
            const actorUri = (message.message as any)?.actor || 'unknown';
            logActivityRejection({
              rejection_type: 'invalid_object',
              activity_type: 'Undo',
              actor_uri: actorUri,
              actor_domain: this.extractDomain(actorUri),
              calendar_id: calendar.id,
              calendar_url_name: calendar.urlName,
              reason: 'Invalid Undo activity: missing target id',
              message_id: message.id,
            });
            throw new Error('Invalid Undo activity: missing target id');
          }

          const undoActor = (message.message as any).actor as string | undefined;
          const targetEntity = await ActivityPubInboxMessageEntity.findOne({
            where: { calendar_id: message.calendar_id, id: undoTargetId },
          });

          if ( targetEntity ) {
            switch( targetEntity.type ) {
              case 'Follow':
                await this.processUnfollowAccount(calendar, targetEntity, message, options);
                break;
              case 'Announce':
                await this.processUnshareEvent(calendar, targetEntity, undoActor, options);
                break;
            }
          }
          else {
            throw new Error('Undo target not found');
          }
        }
        break;
      default:
        throw new Error('bad message type');
    }
  }


  /**
   * Processes an inbound Join activity by replying with an Ignore.
   *
   * FEP-8a8e: Pavillion emits every Event with `joinMode: 'none'` and keeps no
   * attendance/RSVP state (DEC-004), so a Join is never actionable. Rather than
   * silently drop it, the FEP requires responding with an Ignore. This handler
   * therefore performs NO state mutation — it only queues an Ignore addressed
   * directly to the sender (never as:Public).
   *
   * The Ignore embeds the Join as its `object` (mirroring how Accept embeds
   * the Follow it answers), reduced by IgnoreActivity to the id/type/actor the
   * sender needs to correlate the reply — never the peer's full payload. The
   * outbox resolves delivery to `object.actor` — the Join sender — and the
   * explicit single-recipient `to` keeps the reply off the public timeline.
   *
   * @param calendar - The calendar that received the Join
   * @param message - The raw inbound Join activity payload
   * @returns {Promise<void>}
   */
  async processJoinActivity(calendar: Calendar, message: any): Promise<void> {
    const senderActor = message?.actor;
    if (!senderActor || typeof senderActor !== 'string') {
      logger.warn('[INBOX] Join activity missing actor; cannot reply with Ignore');
      return;
    }

    logger.info({ senderActor, calendarUrlName: calendar.urlName }, '[INBOX] Ignoring unhandled Join activity');

    const localActorUrl = ActivityPubActor.actorUrl(calendar);
    const ignoreActivity = new IgnoreActivity(localActorUrl, message);
    // Address the reply to the sender only — an Ignore is a private courtesy
    // response, never a public-timeline activity.
    ignoreActivity.to = [senderActor];

    await addToOutbox(this.eventBus, calendar, ignoreActivity);
  }

  /**
   * Processes a Flag activity by creating a federated report.
   * Extracts event information from the object URI, parses category from hashtags,
   * and creates a Report with reporterType='federation'.
   *
   * The Flag must be addressed to the inbox of the calendar that owns the
   * reported event — the ActivityPub convention that a Flag goes to the
   * object's host. A Flag about an event owned by some other calendar is
   * logged and dropped. Without that check the receiving inbox was decorative:
   * the report was always filed against the event's owning calendar, so a
   * sender could push reports about one event through any number of enumerable
   * calendar inboxes and stay under the per-calendar rate limiter each time.
   *
   * The sending host — the per-event cap key, the stored
   * `forwarded_from_instance` and the host in this method's logs — comes from
   * the row's verified origin, never from the self-asserted actor (DEC-013).
   * See {@link flagSenderHost}.
   *
   * @param calendar - The calendar receiving the flag
   * @param message - The Flag activity message
   * @param authOrigin - The ap_inbox row's verified origin (`auth_origin`),
   *   or null when no remote party authenticated it (local dispatch)
   * @returns Promise<void>
   */
  async processFlagActivity(calendar: Calendar, message: any, authOrigin: string | null): Promise<void> {
    if (!this.moderationInterface) {
      logger.warn('[INBOX] processFlagActivity called but moderationInterface not available');
      return;
    }

    if (!message || !message.object) {
      logger.warn('[INBOX] Flag activity missing object');
      return;
    }

    // Extract event ID from object URI
    const objectUri = typeof message.object === 'string' ? message.object : message.object.id;
    if (!objectUri) {
      logger.warn('[INBOX] Flag activity object missing id');
      return;
    }

    // Parse event ID from URI (last path segment)
    const eventIdMatch = objectUri.match(/\/events\/([a-f0-9-]+)$/i);
    if (!eventIdMatch) {
      logger.warn({ objectUri }, '[INBOX] Could not parse event ID from object URI');
      return;
    }
    const eventId = eventIdMatch[1];

    // Everything logged about a Flag sender is reduced to this host by
    // flagActorHostUri: the per-actor URI is never written durably (see the
    // blocked-instance branch in processInboxMessage).
    const actorUri = message.actor;
    const domain = this.flagSenderHost(authOrigin, actorUri);

    // No verified remote origin and not one of our own actors: nothing vouches
    // for the sender, so there is no host to charge the report to. A policy
    // outcome, settled as processed like a misdirected Flag; the log carries
    // no sender identity at all.
    if (!domain) {
      logger.warn(
        { calendarId: calendar.id, activityId: message.id },
        '[INBOX] Dropped Flag with no verified sending host',
      );
      return;
    }

    // A Flag naming an event this instance cannot resolve is a policy outcome,
    // not a processing failure: it settles the ingest row as ok with a warn-
    // level rejection, the same way a misdirected Flag does. Letting it throw
    // would settle as error and hand any unblocked remote an error-log
    // generator at rate-limit speed. The id is checked before lookup because
    // the URI regex admits hex-dash strings that are not UUIDs, and those
    // would fail with a cast error on the UUID column rather than a clean miss.
    const rejectUnresolvable = (reason: string) => logActivityRejection({
      rejection_type: 'invalid_object',
      activity_type: 'Flag',
      actor_uri: flagActorHostUri(domain),
      actor_domain: domain,
      calendar_id: calendar.id,
      calendar_url_name: calendar.urlName,
      reason,
      message_id: message.id,
    });

    if (!expressHelper.isValidUUID(eventId)) {
      rejectUnresolvable('Flag object id is not a valid event id');
      return;
    }

    let event: CalendarEvent;
    try {
      event = await this.calendarInterface.getEventById(eventId);
    }
    catch (error) {
      if (error instanceof EventNotFoundError) {
        rejectUnresolvable('Flag references an event that does not exist');
        return;
      }
      throw error;
    }

    // The Flag must arrive at the inbox of the calendar that owns the event.
    if (event.calendarId !== calendar.id) {
      logActivityRejection({
        rejection_type: 'misdirected_activity',
        activity_type: 'Flag',
        actor_uri: flagActorHostUri(domain),
        actor_domain: domain,
        calendar_id: calendar.id,
        calendar_url_name: calendar.urlName,
        reason: 'Flag delivered to a calendar that does not own the reported event',
        message_id: message.id,
      });
      return;
    }

    // Extract category from hashtags
    let category: ReportCategory = ReportCategory.OTHER;
    if (message.tag && Array.isArray(message.tag)) {
      for (const tag of message.tag) {
        if (tag.type === 'Hashtag' && tag.name) {
          const categoryName = tag.name.replace(/^#/, '');
          if (Object.values(ReportCategory).includes(categoryName as ReportCategory)) {
            category = categoryName as ReportCategory;
            break;
          }
        }
      }
    }

    // Create report via ModerationInterface. The actor URI is forwarded
    // so moderation can carry it on the `moderation:report:flagged`
    // bus payload — the notifications domain extracts the reporting
    // instance host from it for Flag attribution (https://<host>).
    // Notifications never stores the URI itself; the anonymizer
    // discards everything but the derived host. The AP inbox does NOT
    // call the notifications domain directly: trust is established
    // upstream (HTTP signature verification, rate-limiting), the Report
    // is created here, and moderation emits the bus event that the
    // notifications domain subscribes to.
    try {
      const report = await this.moderationInterface.receiveRemoteReport({
        eventId: event.id,
        category,
        description: message.content || '',
        forwardedFromInstance: domain,
        forwardedReportId: message.id,
        actorUri,
      });

      logger.info({ reportId: report.id, eventId, domain }, '[INBOX] Created federation report');

      // Emit domain event
      this.eventBus.emit('reportReceived', { report });
    }
    catch (error) {
      if (error instanceof FederatedReportRateLimitError) {
        // The reporting instance has hit its cap for this event. The activity
        // was understood and deliberately not filed, so this is a policy
        // outcome rather than a processing failure: swallow it so the
        // ap_inbox row settles as processed. The row itself remains the
        // durable record that the Flag arrived (DEC-013), and the moderation
        // service logs the suppression.
        logger.info({ eventId, domain }, '[INBOX] Federated report suppressed by per-instance cap');
        return;
      }
      logError(error, `[INBOX] Failed to create federation report for event ${eventId}`);
      throw error;
    }
  }

  /**
   * Returns the host a Flag is charged to: the normalized host of the row's
   * verified origin. A row with no verified origin (local dispatch) is
   * accepted only when its actor names this instance's own host, which is
   * then returned. Any other case returns '' and the Flag is dropped.
   *
   * @param authOrigin - The ap_inbox row's verified origin, or null
   * @param actorUri - The Flag's self-asserted actor
   * @returns The sending host, or '' when nothing vouches for one
   */
  private flagSenderHost(authOrigin: string | null, actorUri: unknown): string {
    const verifiedHost = instanceHostFromOrigin(authOrigin);
    if (verifiedHost) {
      return verifiedHost;
    }
    if (typeof actorUri !== 'string') {
      return '';
    }
    const ownHost = instanceHostFromOrigin(`https://${config.get<string>('domain')}`);
    const actorHost = normalizeInstanceHost(this.extractDomainFromActorUri(actorUri));
    return actorHost && actorHost === ownHost ? ownHost : '';
  }

  /**
   * The one shape rule for an ActivityStreams `attributedTo` value: a URI
   * string, an object carrying a string `id`, or an array of either. Returns
   * the non-empty URI strings found, in order; any other shape — including a
   * nested array or a non-string `id` — contributes nothing. Values are not
   * trimmed.
   *
   * @param value - A raw `attributedTo` value from an ActivityPub object
   * @returns The candidate actor URIs
   */
  private attributedToCandidates(value: unknown): string[] {
    const entries = Array.isArray(value) ? value : [value];
    const candidates: string[] = [];
    for (const entry of entries) {
      const uri = typeof entry === 'string'
        ? entry
        : (typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined);
      if (typeof uri === 'string' && uri.length > 0) {
        candidates.push(uri);
      }
    }
    return candidates;
  }

  /** Length of the `ap_event_object.attributed_to` column, VARCHAR(255). */
  private static readonly ATTRIBUTED_TO_MAX_LENGTH = 255;

  /**
   * Picks the author to record for an object fetched on an Announce, pinned
   * to the host that served the object. The trust anchor is the fetch
   * origin: `fetchRemoteObject` follows no redirects, so the body came from
   * `apObjectId`'s host. Hosts compare by `URL.hostname`; ports are not
   * significant.
   *
   * - A body whose own `id` names another host yields null.
   * - A URI longer than the `attributed_to` column holds is unusable, like
   *   one on another host.
   * - With no `attributedTo` (absent or null), the announcer is used if it is
   *   a valid actor URI on the object host. `announcer` is the verified sender
   *   on every path that reaches `processShareEvent`, so this bounds the stored
   *   value by the fetch origin rather than re-deriving a sender gate.
   * - Otherwise, among the trimmed `attributedTo` candidates that are valid
   *   actor URIs on the object host, the announcer is preferred (keeping
   *   `isOriginal` correct for a multi-valued `[person, group]`), then the
   *   first. A present value with no usable candidate yields null and never
   *   falls back to the announcer.
   *
   * @param remoteData - The fetched object body
   * @param apObjectId - The IRI the object was fetched from
   * @param announcer - The Announce's actor
   * @returns The actor URI to store as `attributed_to`, or null to reject
   */
  private pinAnnounceAttribution(remoteData: Record<string, any>, apObjectId: string, announcer: string): string | null {
    const hostOf = (uri: string): string | null => {
      try {
        return new URL(uri).hostname;
      }
      catch {
        return null;
      }
    };
    const objectHost = hostOf(apObjectId);
    if (!objectHost) {
      return null;
    }
    let overLongLength: number | undefined;
    const onObjectHost = (uri: string): boolean => {
      if (!validateActorUriProtocol(uri) || hostOf(uri) !== objectHost) {
        return false;
      }
      if (uri.length > ProcessInboxService.ATTRIBUTED_TO_MAX_LENGTH) {
        overLongLength ??= uri.length;
        return false;
      }
      return true;
    };
    const warnIfOverLong = (): void => {
      if (overLongLength !== undefined) {
        logger.warn({ apObjectId, length: overLongLength }, '[INBOX] Skipping actor URI too long to store as attributed_to');
      }
    };

    if (remoteData.id !== undefined && remoteData.id !== null
      && (typeof remoteData.id !== 'string' || hostOf(remoteData.id) !== objectHost)) {
      return null;
    }

    if (remoteData.attributedTo === undefined || remoteData.attributedTo === null) {
      const usable = onObjectHost(announcer);
      warnIfOverLong();
      return usable ? announcer : null;
    }

    const kept = this.attributedToCandidates(remoteData.attributedTo)
      .map((uri) => uri.trim())
      .filter(onObjectHost);
    warnIfOverLong();
    if (kept.includes(announcer)) {
      return announcer;
    }
    return kept[0] ?? null;
  }

  /**
   * Verifies that an actor owns the object they're trying to modify by fetching
   * the object from its origin server and checking the attributedTo field.
   *
   * This provides security against spoofed activities where an attacker claims
   * to own an object they don't actually control.
   *
   * @param {any} message - The message containing actor and object information
   * @param {{ trustLocalOrigin?: boolean }} [options] - When `trustLocalOrigin`
   *   is `true`, ownership is treated as established by row provenance and the
   *   remote attributedTo fetch is skipped. This flag is ONLY safe to set from
   *   the local in-process dispatch path (`handleLocalActivityDispatch`),
   *   where the activity originates from an `ActivityPubOutboxMessageEntity`
   *   row written by local service code via `addToOutbox()`. The HTTP-arrived
   *   path MUST omit this flag (default `false`) and run the full
   *   `fetchRemoteObject` + `attributedTo` verification.
   *
   *   THREAT MODEL the flag protects against:
   *     The previous design short-circuited whenever the actor URI's hostname
   *     equalled this instance's domain. HTTP signature verification proves
   *     actor identity, NOT object ownership: a local actor A could
   *     HTTP-sign a `Delete` whose `object` is a cached remote event A does
   *     not own and unilaterally delete it. By gating the short-circuit on
   *     a call-site flag instead of the URI hostname, HTTP-arrived activities
   *     always run full attributedTo verification regardless of whose name
   *     appears in the actor field.
   *
   * @returns {Promise<boolean>} True if the actor owns the object, false otherwise
   */
  async actorOwnsObject(
    message: any,
    options: { trustLocalOrigin?: boolean } = {},
  ): Promise<boolean> {
    // Get the object URI - could be a string or an object with id
    const objectUri = typeof message.object === 'string'
      ? message.object
      : message.object?.id;

    if (!objectUri) {
      logger.warn('[INBOX] actorOwnsObject: No object URI found in message');
      return false;
    }

    // Local-dispatch trust short-circuit. Only fires when the caller is the
    // in-process dispatch path (`handleLocalActivityDispatch`), which sets
    // `trustLocalOrigin: true`. Ownership on that path is established by row
    // provenance: the activity came out of our own outbox row, written by
    // local service code via `addToOutbox()`, so there is no remote actor
    // identity to verify and no remote object to fetch.
    //
    // HTTP-arrived activities MUST NOT take this branch — see the threat-
    // model note in the JSDoc above.
    if (options.trustLocalOrigin === true) {
      return true;
    }

    const actorUri = message.actor;

    // Fetch the object from its origin server
    const remoteObject = await fetchRemoteObject(objectUri);

    if (!remoteObject) {
      logger.warn({ objectUri }, '[INBOX] actorOwnsObject: Failed to fetch remote object');
      return false;
    }

    // Get the attributedTo from the fetched object
    const attributedTo = remoteObject.attributedTo;

    if (!attributedTo) {
      logger.warn({ objectUri }, '[INBOX] actorOwnsObject: No attributedTo found on remote object');
      return false;
    }

    const candidates = this.attributedToCandidates(attributedTo);

    if (candidates.length === 0) {
      logger.warn({ objectUri }, '[INBOX] actorOwnsObject: Unexpected attributedTo format on remote object');
      return false;
    }

    return candidates.includes(actorUri);
  }

  /**
   * Processes a Create activity by creating a new event if it doesn't exist.
   * Handles both:
   * - Create from calendar actors (federated event sharing)
   * - Create from Person actors (remote editors creating events)
   *
   * @param {Calendar} calendar - The calendar context for the event
   * @param {CreateActivity} message - The Create activity message
   * @param {{ trustLocalOrigin?: boolean; authOrigin?: string | null }} [options] -
   *   When `trustLocalOrigin` is `true`, the actorOwnsObject remote attributedTo
   *   fetch is skipped (ownership trusted by outbox row provenance). Set only by
   *   the local-dispatch path; HTTP callers omit it. `authOrigin` is the
   *   ap_inbox row's verified origin (`auth_origin`); without it the event's
   *   `eventStatus` is not applied.
   * @returns {Promise<void>}
   */
  async processCreateEvent(
    calendar: Calendar,
    message: CreateActivity,
    options: { trustLocalOrigin?: boolean; authOrigin?: string | null } = {},
  ): Promise<CalendarEvent | null> {
    if (!message.object || !message.object.id) {
      logger.warn('[INBOX] Create activity missing object or object.id');
      logActivityRejection({
        rejection_type: 'invalid_object',
        activity_type: 'Create',
        actor_uri: message.actor,
        actor_domain: this.extractDomain(message.actor),
        calendar_id: calendar.id,
        calendar_url_name: calendar.urlName,
        reason: 'Create activity missing object or object.id',
      });
      return null;
    }

    // Pavillion never ingests remote Notes — they are interop-only, minted on
    // the wire to wrap a peer's canonical Event for Mastodon-class consumers
    // (see note.ts). Parsing a Note payload through EventObject.parseInboundEvent
    // produces a phantom event that, in mutual auto-repost setups, cascades back
    // to the source and trips federation rate-limits.
    if ((message.object as any).type === 'Note') {
      return null;
    }

    const apObjectId = message.object.id;
    const actorUri = message.actor;

    // SECURITY: Validate eventSourceUrl protocol before storing
    if (!validateActorUriProtocol(apObjectId)) {
      logger.warn({ apObjectId, actorUri }, '[INBOX] Create activity object ID has invalid URI scheme');
      logActivityRejection({
        rejection_type: 'invalid_object_uri_scheme',
        activity_type: 'Create',
        actor_uri: actorUri,
        actor_domain: this.extractDomain(actorUri),
        calendar_id: calendar.id,
        calendar_url_name: calendar.urlName,
        reason: 'Object ID does not use HTTPS scheme',
      });
      return null;
    }

    // Check if we already have this AP object by looking up EventObjectEntity
    const existingApObject = await EventObjectEntity.findOne({
      where: { ap_id: apObjectId },
    });

    if (existingApObject) {
      // The event is already known on this instance, but not necessarily to
      // this calendar, so the event is not ingested again while this
      // calendar's auto-repost still runs:
      //   - On the local in-process dispatch path (`trustLocalOrigin`), the
      //     EventObjectEntity is written by handleEventCreated BEFORE the
      //     outbox fans the Create out to same-instance followers. Local
      //     originals federate as Create(Event) (Announce is reserved for
      //     reposts), so this is where their followers' cascade is driven.
      //   - A peer delivers one Create to each local follower's inbox, each
      //     with its own ap_inbox row (DEC-013); the first ingests the event
      //     and every later follower arrives here.
      // checkAndPerformAutoRepost holds every guard (listed in DEC-014 rule 2),
      // so a genuine re-delivery to the same calendar is a no-op.
      // isOriginal is true because a Create is always authored by its actor
      // (matches the trailing call below).
      // The embedded Event's and the Create envelope's own addressing decide.
      await this.checkAndPerformAutoRepost(calendar, actorUri, apObjectId, true, isActivityPubliclyAddressed(message, message.object));
      return null;
    }

    // An older local event may have no EventObjectEntity at all, because it
    // was never given a federation identity; local dispatch (live fan-out and
    // catch-up) still carries its Create. Resolve it to the local event
    // (creating the row) rather than copying it as a remote one, gated on the
    // row's attribution matching the Create's actor (DEC-014 rule 2).
    if (options.trustLocalOrigin) {
      const localObject = await findOrCreateLocalEventObject(apObjectId, this.calendarInterface);
      if (localObject) {
        if (localObject.attributed_to !== actorUri) {
          logger.warn({ calendarId: calendar.id, activityId: message.id }, '[INBOX] Local Create names an event of another calendar: skipping');
          return null;
        }
        // The embedded Event's and the Create envelope's own addressing decide.
        await this.checkAndPerformAutoRepost(calendar, actorUri, localObject.ap_id, true, isActivityPubliclyAddressed(message, message.object));
        return null;
      }
    }

    // Check if this is from a Person actor (remote editor) vs a calendar actor
    const isPersonActor = await this.isPersonActorUri(actorUri);

    if (isPersonActor) {
      // Verify the Person is an authorized editor of this calendar
      const isAuthorizedEditor = await this.isAuthorizedRemoteEditor(calendar.id, actorUri);

      if (!isAuthorizedEditor) {
        logger.warn({ actorUri, calendarUrlName: calendar.urlName }, '[INBOX] Person actor is not authorized to create events on calendar');
        logActivityRejection({
          rejection_type: 'unauthorized_editor',
          activity_type: 'Create',
          actor_uri: actorUri,
          actor_domain: this.extractDomain(actorUri),
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Person actor is not an authorized editor of calendar ${calendar.urlName}`,
        });
        throw new Error('Actor is not an authorized editor of this calendar');
      }

      logger.info({ actorUri }, '[INBOX] Processing Create from authorized remote editor');
    }
    else {
      // Traditional calendar-to-calendar federation - verify ownership
      const ok = await this.actorOwnsObject(message, options);
      if (!ok) {
        logger.warn({ apObjectId }, '[INBOX] Actor ownership verification failed for event');
        logActivityRejection({
          rejection_type: 'ownership_verification_failed',
          activity_type: 'Create',
          actor_uri: actorUri,
          actor_domain: this.extractDomain(actorUri),
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Actor ownership verification failed for event ${apObjectId}`,
        });
        return null;
      }
    }

    // Extract source categories from AP payload (defensive parsing)
    let sourceCategories: Array<{id: string, name?: string}> | null = null;
    try {
      if (Array.isArray(message.object?.categories) && message.object.categories.length > 0) {
        const parsed = (message.object.categories as unknown[])
          .filter((uri): uri is string => typeof uri === 'string')
          .map((uri: string) => {
            const parts = uri.split('/');
            const id = parts[parts.length - 1];
            return { id };
          })
          .filter((cat) => looksLikeUuid(cat.id));
        sourceCategories = parsed.length > 0 ? parsed : null;
      }
    }
    catch {
      // ignore parse failures - proceed without categories
    }

    // Extract source series from AP payload (strict allowlist validation)
    let sourceSeries: { id: string; name?: string; description?: string } | null = null;
    try {
      sourceSeries = this.parseSourceSeries(message.object?.series, actorUri);
    }
    catch {
      // ignore parse failures - proceed without series
    }

    // Atomically find or create the EventObjectEntity to avoid race conditions
    const localEventId = uuidv4();
    const [, created] = await EventObjectEntity.findOrCreate({
      where: { ap_id: apObjectId },
      defaults: {
        event_id: localEventId,
        ap_id: apObjectId,
        attributed_to: actorUri,
        source_categories: sourceCategories,
        source_series: sourceSeries,
      },
    });

    if (!created) {
      // Another concurrent request already created this record, skip
      return null;
    }

    // Create the event
    // calendarId is null for calendar-actor federation: a remote event belongs
    // to no local calendar, whatever the wire object claims. The Person-actor
    // branch below assigns the receiving calendar afterwards.
    // Pass actorUri so parseInboundEvent can origin-gate privileged
    // schedule fields (hideFromPublic) — a remote Person editor cannot
    // forge cancellation state for an event on a non-matching origin.
    // A Person actor gets no verified origin, so it cannot set the event's
    // status: an editor's object names the editor's own instance in id and
    // attributedTo, which would match the origin gate.
    const eventParams: Record<string, any> = {
      ...EventObject.parseInboundEvent(message.object, {
        actorUri,
        verifiedOrigin: isPersonActor ? null : options.authOrigin,
        quietlyAddressed: isQuietlyAddressed(message, message.object),
      }),
      id: localEventId,
      eventSourceUrl: apObjectId,
      calendarId: null,
    };

    // For Person actor creates, overlay what the remote-editor envelope may
    // set. The envelope is parsed, never merged raw: the parser strips markup,
    // closes the key set and drops ids, media and routing state.
    if (isPersonActor) {
      if (message.object.eventParams) {
        this.overlayRemoteEditorParams(eventParams, message.object, actorUri);
        // Belt and braces: the parser never emits id or calendarId.
        eventParams.id = localEventId;
      }
      eventParams.calendarId = calendar.id;
    }

    const createdEvent = await this.calendarInterface.addRemoteEvent(calendar, eventParams);

    logger.info({ localEventId, actorType: isPersonActor ? 'Person' : 'Calendar', actorUri }, '[INBOX] Created event');

    // Check for auto-repost (skip if Person actor or no event created)
    if (!isPersonActor && createdEvent) {
      // The embedded Event's and the Create envelope's own addressing decide.
      await this.checkAndPerformAutoRepost(calendar, actorUri, apObjectId, true, isActivityPubliclyAddressed(message, message.object));
    }

    // pavillion:categories always takes precedence — the FEP-8a8e fallback
    // only runs when the payload carried none (sourceCategories === null).
    if (createdEvent && sourceCategories === null) {
      await this.assignFepFallbackCategories(calendar, (message.object as any)?.category, createdEvent);
    }

    return createdEvent;
  }

  /**
   * Checks auto-repost policy and performs automatic repost if conditions are met.
   * Enforces loop prevention and security guards.
   * After creating the SharedEventEntity, applies category mappings from the stored
   * AP event data and creates EventCategoryAssignmentEntity records (failure-safe).
   *
   * @param calendar - The local calendar receiving the event
   * @param sourceActorUri - The actor URI of the event source
   * @param eventApId - The ActivityPub ID of the event
   * @param isOriginal - True for Create activities, false for Announce activities
   * @param isPubliclyAddressed - Whether the delivery names as:Public in to or cc
   * @returns Promise<void>
   */
  private async checkAndPerformAutoRepost(
    calendar: Calendar,
    sourceActorUri: string,
    eventApId: string,
    isOriginal: boolean,
    isPubliclyAddressed: boolean,
  ): Promise<void> {
    logger.info({ calendarId: calendar.id, sourceActorUri, eventApId, isOriginal }, '[AUTO-REPOST] Called');

    // Find CalendarActorEntity for sourceActorUri
    const remoteCalendar = await this.remoteCalendarService.findOrCreateByActorUri(sourceActorUri);

    // Find FollowingCalendarEntity
    const follow = await FollowingCalendarEntity.findOne({
      where: {
        calendar_actor_id: remoteCalendar.id,
        calendar_id: calendar.id,
      },
    });

    if (!follow) {
      logger.info({ sourceActorUri, calendarId: calendar.id }, '[AUTO-REPOST] Skip: Not following source');
      // Not following this source, skip
      return;
    }

    logger.info({
      followId: follow.id,
      autoRepostOriginals: follow.auto_repost_originals,
      autoRepostReposts: follow.auto_repost_reposts,
      isOriginal,
    }, '[AUTO-REPOST] Follow found');

    // Check policy
    const shouldRepost = isOriginal ? follow.auto_repost_originals : follow.auto_repost_reposts;
    logger.info({ shouldRepost, isOriginal, policy: isOriginal ? 'originals' : 'reposts' }, '[AUTO-REPOST] Policy check');
    if (!shouldRepost) {
      logger.info('[AUTO-REPOST] Skip: Policy disabled');
      return;
    }

    // Auto-repost requires as:Public in to or cc. Nothing is recorded, so a
    // later publicly addressed delivery of the same event can still repost it.
    if (!isPubliclyAddressed) {
      logger.info('[AUTO-REPOST] Skip: not publicly addressed');
      return;
    }

    // SECURITY: Verify EventObjectEntity.attributed_to matches sourceActorUri
    const eventObject = await EventObjectEntity.findOne({
      where: { ap_id: eventApId },
    });

    if (!eventObject) {
      logger.warn({ eventApId }, '[INBOX] Auto-repost skipped: EventObjectEntity not found');
      return;
    }

    // For original events (Create), verify the actor owns the event.
    // For reposts (Announce), the sharer intentionally differs from the original author.
    if (isOriginal && eventObject.attributed_to !== sourceActorUri) {
      logger.warn({ sourceActorUri, attributedTo: eventObject.attributed_to }, '[AUTO-REPOST] Skip: attributed_to mismatch');
      return;
    }

    logger.info({ attributed_to: eventObject.attributed_to }, '[AUTO-REPOST] Attribution verified');

    // LOOP GUARD: Never repost own events
    const localActorUrl = ActivityPubActor.actorUrl(calendar);
    if (eventObject.attributed_to === localActorUrl) {
      logger.info('[AUTO-REPOST] Skip: Loop prevention - event originated from this calendar');
      return;
    }

    // DISMISSAL GUARD: Check for sticky unpost dismissal by this calendar owner.
    // If present, skip share creation entirely. Update activities that modify
    // the underlying event still process normally elsewhere in the inbox.
    const dismissal = await RepostDismissalEntity.findOne({
      where: {
        event_id: eventObject.event_id,
        calendar_id: calendar.id,
      },
    });

    if (dismissal) {
      logger.info({ event_id: eventObject.event_id, calendar_id: calendar.id }, '[AUTO-REPOST] Skip: previously dismissed by calendar owner');
      return;
    }

    // LOOP GUARD: Check SharedEventEntity for duplicates
    const existingShare = await SharedEventEntity.findOne({
      where: {
        event_id: eventObject.event_id,  // Query by local UUID, not AP URL
        calendar_id: calendar.id,
      },
    });

    if (existingShare) {
      logger.info({ existingShareId: existingShare.id, autoPosted: existingShare.auto_posted }, '[AUTO-REPOST] Skip: Already shared');
      // Already shared, skip
      return;
    }

    // HISTORY GUARD: an event whose every occurrence has ended is not
    // auto-reposted. A follow's backfill or same-instance catch-up delivers
    // the source's history, and reposting it would re-federate past events to
    // this calendar's followers. Keyed on the event's own end time, never on
    // how the activity arrived (DEC-013). An event that cannot be read is
    // skipped, since neither this guard nor the next can be decided for it.
    let event: CalendarEvent | null = null;
    try {
      event = await this.calendarInterface.getEventById(eventObject.event_id);
    }
    catch (error) {
      if (!(error instanceof EventNotFoundError)) {
        throw error;
      }
    }
    if (!event) {
      logger.info({ event_id: eventObject.event_id }, '[AUTO-REPOST] Skip: event not readable');
      return;
    }
    if (this.calendarInterface.hasEventEnded(event)) {
      logger.info({ event_id: eventObject.event_id }, '[AUTO-REPOST] Skip: event has ended');
      return;
    }

    // AUDIENCE GUARD: a not-open event is reposted only when this follow takes
    // those (DEC-026). Reads the stored event, never the activity, and records
    // nothing, so a later delivery is decided afresh.
    if (event.audience === 'not_open' && !follow.auto_repost_not_open) {
      logger.info({ event_id: eventObject.event_id }, '[AUTO-REPOST] Skip: not open to the public');
      return;
    }
    logger.info('Creating SharedEventEntity and adding to outbox...');

    // Create SharedEventEntity with auto_posted: true
    const followersUrl = ActivityPubActor.followersUrl(calendar);
    const announceActivity = new AnnounceActivity(localActorUrl, eventApId)
      .addressForAudience(followersUrl, event.audience);
    await SharedEventEntity.create({
      id: announceActivity.id,
      event_id: eventObject.event_id,  // Use local event UUID, not AP URL
      calendar_id: calendar.id,
      auto_posted: true,
    });

    // Add to outbox
    await addToOutbox(this.eventBus, calendar, announceActivity);

    // Paired Create(Note) emission for Mastodon-class peers that ignore
    // Announce(Event) on profile timelines. The Note is attributed to the
    // reposting calendar (this calendar's actor URL) and carries the remote
    // event's canonical IRI as `urlOverride`; NoteObject runs that override
    // through `sanitizeExternalUrlHref` so a malicious or malformed scheme
    // falls back to omitting `url` rather than landing in the wire payload.
    // Both emissions live below the DEC-008 dismissal gate above, so a
    // dismissed event suppresses both Announce(Event) and Create(Note)
    // together.
    const noteActivity = new CreateActivity(
      localActorUrl,
      new NoteObject(calendar, event, { urlOverride: eventApId }),
    ).addressForAudience(followersUrl, event.audience);
    await addToOutbox(this.eventBus, calendar, noteActivity);

    // Apply category mappings from stored AP payload (failure-safe)
    // remoteCalendar.id is the CalendarActorEntity UUID used as the source actor key
    try {
      await this.calendarInterface.categoryMappingService.assignAutoRepostCategories(
        calendar.id,
        remoteCalendar.id,
        eventObject.event_id,
        eventObject.source_categories ?? [],
      );
    }
    catch (error) {
      logger.warn({ err: error }, 'Category mapping or assignment failed, proceeding without categories');
    }

    // Emit the canonical repost signal for the notifications domain so the
    // source-calendar editors learn about the auto-repost. Only fires when
    // the auto-reposted event is locally owned — `event.calendarId !== null`
    // — because remote-origin events have no local source calendar to
    // address. No instance-row side effects hang off this event (single-
    // producer model, pv-hr72).
    // Note: Update(Event) / Delete(Event) cascades for SharedEventEntity-bound
    // events do not exist as distinct inbox emission sites — `processUpdateEvent`
    // emits `eventUpdated` with `calendar: null` (which the outbox handler
    // returns from early), and `processDeleteEvent` makes no bus emission.
    // The paired Note Update/Delete propagation for locally-owned events lives
    // in the outbox event handlers (handleEventUpdated/handleEventDeleted) and
    // is covered by sibling pv-l35p.2.
    if (event.calendarId !== null) {
      const repostedPayload: ActivityPubEventRepostedPayload = {
        eventId: event.id,
        calendarId: event.calendarId,
        provenance: 'local-auto',
        // Display name computed here while the reposting Calendar is in
        // hand; empty (unnamed calendar) collapses to undefined so the
        // notifications handler falls back to its URI resolution.
        reposterDisplayName: calendar.displayName('') || undefined,
        reposterUrl: localActorUrl,
        reposterCalendarId: calendar.id,
      };
      this.eventBus.emit('activitypub:event:reposted', repostedPayload);
    }

    logger.info({ eventApId, sourceActorUri, isOriginal }, 'Auto-reposted event');
  }

  /**
   * Processes a Person actor activity synchronously and returns the result.
   * Used by the API layer for cross-instance editor operations.
   *
   * This path writes no inbox row and never reaches processInboxMessage, so
   * it runs the instance block itself, and refuses when it cannot.
   *
   * @param calendar - The calendar receiving the activity
   * @param activity - The activity to process (Create, Update, Delete)
   * @param auth - How the request was authenticated; the block keys on its origin
   * @returns The created/updated event or null
   * @throws SenderInstanceBlockedError when the sender is on a blocked instance
   */
  async processPersonActorActivity(
    calendar: Calendar,
    activity: CreateActivity | UpdateActivity | DeleteActivity,
    auth: InboxAuthContext,
  ): Promise<CalendarEvent | null> {
    const actorUri = activity.actor;

    // Verify this is from a Person actor
    const isPersonActor = await this.isPersonActorUri(actorUri);
    if (!isPersonActor) {
      throw new Error('Activity is not from a Person actor');
    }

    // findBlockedSenderHost returns null when no moderation interface is
    // wired. This path requires the check, so it refuses instead.
    if (!this.moderationInterface) {
      throw new Error('Instance block check unavailable');
    }

    const blockedHost = await this.findBlockedSenderHost(auth.origin, actorUri);
    if (blockedHost) {
      this.logBlockedSenderRejection({
        blockedHost,
        activityType: activity.type,
        // The actor is a person, and the block is per host: log the host only.
        loggableActorUri: flagActorHostUri(blockedHost),
        calendar,
        activityId: activity.id,
      });
      throw new SenderInstanceBlockedError();
    }

    // Verify the Person is an authorized editor
    const isAuthorizedEditor = await this.isAuthorizedRemoteEditor(calendar.id, actorUri);
    if (!isAuthorizedEditor) {
      throw new Error('Actor is not an authorized editor of this calendar');
    }

    switch (activity.type) {
      case 'Create':
        return this.processCreateEvent(calendar, activity as CreateActivity);
      case 'Update':
        return this.processUpdateEvent(calendar, activity as UpdateActivity);
      case 'Delete':
        await this.processDeleteEvent(calendar, activity as DeleteActivity);
        return null;
      default:
        throw new Error(`Unsupported activity type: ${(activity as any).type}`);
    }
  }

  /**
   * Overlays the remote-editor envelope (`apObject.eventParams`) onto
   * eventParams already built by parseInboundEvent. Only keys
   * EventObject.parseRemoteEditorParams emitted are written, so the envelope
   * can replace sanitized content, schedules, location, space and the external
   * link, and nothing else. Called only on the authorized Person-actor path.
   *
   * @param eventParams - Params built from the AS object (mutated)
   * @param apObject - The inbound AS object carrying the envelope
   * @param actorUri - The editor's actor URI
   */
  private overlayRemoteEditorParams(
    eventParams: Record<string, any>,
    apObject: Record<string, any>,
    actorUri: string,
  ): void {
    const editorParams: Record<string, unknown> = EventObject.parseRemoteEditorParams(
      apObject.eventParams,
      { actorUri, apObject },
    );
    for (const key of Object.keys(editorParams)) {
      if (editorParams[key] !== undefined) {
        eventParams[key] = editorParams[key];
      }
    }
  }

  /**
   * Checks if an actor URI is likely a Person actor (user) vs a calendar actor
   * Person actors typically have /users/ in the path
   *
   * @param actorUri - The actor URI to check
   * @returns True if this appears to be a Person actor
   */
  private async isPersonActorUri(actorUri: string): Promise<boolean> {
    return actorUri.includes('/users/');
  }

  /**
   * Checks whether a Calendar actor has any relationship with the local calendar.
   *
   * Returns true if ANY of:
   * - The message's to/cc/bto/bcc fields contain the local calendar's actor URI
   * - A FollowingCalendarEntity exists linking local calendar → sender's CalendarActor (we follow them)
   * - A FollowerCalendarEntity exists linking sender's CalendarActor → local calendar (they follow us)
   *
   * Uses getByActorUri (not findOrCreate) so unknown actors yield null without creating DB entries.
   *
   * @param calendar - The local calendar receiving the message
   * @param actorUri - The sender's ActivityPub actor URI
   * @param message - The raw inbox message entity
   * @returns True if a relationship exists, false otherwise
   */
  private async hasRelationshipWithCalendar(
    calendar: Calendar,
    actorUri: string,
    message: ActivityPubInboxMessageEntity,
  ): Promise<boolean> {
    // 1. Check explicit addressing in raw message
    const rawMessage = message.message as any;
    const localActorUri = ActivityPubActor.actorUrl(calendar);
    const addressedFields = [rawMessage.to, rawMessage.cc, rawMessage.bto, rawMessage.bcc]
      .flat()
      .filter(Boolean);
    if (addressedFields.includes(localActorUri)) {
      return true;
    }

    // 2. Look up CalendarActorEntity — use getByActorUri (returns null if unknown)
    const remoteCalendar = await this.remoteCalendarService.getByActorUri(actorUri);
    if (!remoteCalendar) {
      return false; // Unknown actor, no relationship
    }

    // 3. Check if we follow them (local calendar follows remote)
    const following = await FollowingCalendarEntity.findOne({
      where: { calendar_actor_id: remoteCalendar.id, calendar_id: calendar.id },
    });
    if (following) {
      return true;
    }

    // 4. Check if they follow us (remote follows local calendar)
    const follower = await FollowerCalendarEntity.findOne({
      where: { calendar_actor_id: remoteCalendar.id, calendar_id: calendar.id },
    });
    return !!follower;
  }


  /**
   * Parses and validates the series field from an incoming ActivityPub event payload.
   * Applies a strict allowlist schema: only id, name, and description are accepted.
   * The id must be a valid HTTPS URL whose domain matches the actor's domain.
   * String fields are stored as plain text (HTML tags stripped) with max lengths enforced.
   * Returns null if the series field is absent, malformed, or fails validation.
   *
   * @param seriesRaw - The raw series field value from the AP event payload
   * @param actorUri - The actor URI used to validate the series id domain
   * @returns Validated series object or null
   */
  private parseSourceSeries(
    seriesRaw: unknown,
    actorUri: string,
  ): { id: string; name?: string; description?: string } | null {
    if (!seriesRaw || typeof seriesRaw !== 'object' || Array.isArray(seriesRaw)) {
      return null;
    }
    const raw = seriesRaw as Record<string, unknown>;

    // id is required and must be a valid HTTPS URL
    if (typeof raw.id !== 'string' || !raw.id) {
      return null;
    }
    let seriesUrl: URL;
    try {
      seriesUrl = new URL(raw.id);
    }
    catch {
      return null;
    }
    if (seriesUrl.protocol !== 'https:') {
      return null;
    }

    // Validate series id domain matches actor domain
    let actorDomain: string;
    try {
      actorDomain = new URL(actorUri).hostname;
    }
    catch {
      return null;
    }
    if (seriesUrl.hostname !== actorDomain) {
      return null;
    }

    // Helper: strip HTML tags and enforce max length
    const toPlainText = (value: unknown, maxLen: number): string | undefined => {
      if (typeof value !== 'string') return undefined;
      const stripped = value.replace(/<[^>]*>/g, '').trim();
      return stripped.length > 0 ? stripped.slice(0, maxLen) : undefined;
    };

    const result: { id: string; name?: string; description?: string } = {
      id: raw.id,
    };

    const name = toPlainText(raw.name, 255);
    if (name !== undefined) result.name = name;

    const description = toPlainText(raw.description, 2000);
    if (description !== undefined) result.description = description;

    return result;
  }

  /**
   * FEP-8a8e category fallback: when an inbound event payload carries NO
   * pavillion:categories / bare categories URIs (a non-Pavillion peer such as
   * Mobilizon/Gancio), fall back to the bare FEP-8a8e `category` enum. Resolve
   * those enum values onto this calendar's EXISTING local categories by name
   * heuristic and assign the matches, so the federated event lands with usable
   * categories. Federation input NEVER creates categories: only pre-existing
   * local categories can match.
   *
   * Failure-safe: category assignment must never abort event ingest, so every
   * error is logged and swallowed.
   *
   * @param calendar - The receiving calendar whose local categories are matched
   * @param categoryRaw - The raw FEP-8a8e `category` field from the AP payload
   * @param createdEvent - The event just created from the payload
   */
  private async assignFepFallbackCategories(
    calendar: Calendar,
    categoryRaw: unknown,
    createdEvent: CalendarEvent,
  ): Promise<void> {
    try {
      const inboundFep = parseInboundFepCategories(categoryRaw);
      if (inboundFep.length > 0) {
        const localCategories = await this.calendarInterface.getCategories(calendar.id);
        const localIds = resolveFepCategoriesToLocalIds(inboundFep, localCategories);
        if (localIds.length > 0) {
          // assignManualRepostCategories assigns the given local category ids
          // to the event with no permission check; the ids here are resolved
          // from this calendar's own categories, so they are trusted by
          // construction.
          await this.calendarInterface.assignManualRepostCategories(createdEvent.id, localIds);
        }
      }
    }
    catch (error) {
      logger.warn({ err: error }, '[INBOX] FEP category fallback mapping failed, proceeding without categories');
    }
  }

  /**
   * Checks if a Person actor is an authorized remote editor of a calendar.
   * Delegates to CalendarInterface to look up membership.
   * Results are cached for 5 minutes to improve performance.
   *
   * @param calendarId - The calendar ID
   * @param actorUri - The Person actor URI
   * @returns True if authorized
   */
  private async isAuthorizedRemoteEditor(calendarId: string, actorUri: string): Promise<boolean> {
    const cacheKey = `${calendarId}:${actorUri}`;
    const now = Date.now();

    // Check cache first
    const cached = this.authorizationCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.authorized;
    }

    // Cache miss or expired - check via calendar interface
    const authorized = await this.calendarInterface.isEditorOfCalendar(actorUri, calendarId);

    // Cache the result
    this.authorizationCache.set(cacheKey, {
      authorized,
      expiresAt: now + this.CACHE_TTL,
    });

    return authorized;
  }

  /**
   * Invalidates the authorization cache for a specific calendar and actor.
   * This should be called when membership changes.
   *
   * @param calendarId - The calendar ID
   * @param actorUri - The Person actor URI
   */
  invalidateAuthorizationCache(calendarId: string, actorUri: string): void {
    const cacheKey = `${calendarId}:${actorUri}`;
    this.authorizationCache.delete(cacheKey);
  }

  /**
   * Invalidates all authorization cache entries for a specific calendar.
   * This should be called when calendar membership changes significantly.
   *
   * @param calendarId - The calendar ID
   */
  invalidateCalendarAuthorizationCache(calendarId: string): void {
    for (const key of this.authorizationCache.keys()) {
      if (key.startsWith(`${calendarId}:`)) {
        this.authorizationCache.delete(key);
      }
    }
  }

  /**
   * Clears all expired entries from the authorization cache.
   * This can be called periodically to prevent unbounded cache growth.
   */
  clearExpiredAuthorizationCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.authorizationCache.entries()) {
      if (entry.expiresAt <= now) {
        this.authorizationCache.delete(key);
      }
    }
  }

  /**
   * Clears the entire authorization cache.
   * Useful for testing or when a full cache reset is needed.
   */
  clearAuthorizationCache(): void {
    this.authorizationCache.clear();
  }

  /**
   * Get authorization cache statistics for monitoring.
   * @returns Object with cache size, max size, and utilization percentage
   */
  getAuthorizationCacheStats(): { size: number; maxSize: number; utilization: number } {
    return this.authorizationCache.getStats();
  }

  /**
   * Determines if an event originated from the local server.
   * Local events have a non-null calendar_id, while remote events have null.
   *
   * @param {CalendarEvent} event - The event to check
   * @returns {boolean} True if the event is local, false otherwise
   */
  isLocalEvent(event: CalendarEvent): boolean {
    return event.isLocal();
  }

  /**
   * Processes an Update activity by updating the local copy of a remote event.
   * Handles both:
   * - Update from calendar actors (federated event sharing)
   * - Update from Person actors (remote editors updating events)
   *
   * @param {Calendar} calendar - The calendar context for the event
   * @param {UpdateActivity} message - The Update activity message
   * @param {{ trustLocalOrigin?: boolean; authOrigin?: string | null }} [options] -
   *   `authOrigin` is the ap_inbox row's verified origin (`auth_origin`);
   *   without it the event's `eventStatus` and audience are not applied.
   *   `trustLocalOrigin` is accepted for signature parity with the dispatch
   *   helper and has no effect: ownership is verified against the
   *   locally-stored `attributed_to` column, not by a remote fetch.
   * @returns {Promise<CalendarEvent | null>}
   */
  async processUpdateEvent(
    calendar: Calendar,
    message: UpdateActivity,
    options: { trustLocalOrigin?: boolean; authOrigin?: string | null } = {},
  ): Promise<CalendarEvent | null> {
    if (!message.object || !message.object.id) {
      logger.warn(`Update activity missing object or object.id`);
      logActivityRejection({
        rejection_type: 'invalid_object',
        activity_type: 'Update',
        actor_uri: message.actor,
        actor_domain: this.extractDomain(message.actor),
        calendar_id: calendar.id,
        calendar_url_name: calendar.urlName,
        reason: 'Update activity missing object or object.id',
      });
      return null;
    }

    // See processCreateEvent: Pavillion never ingests remote Notes. An Update
    // of a Note must short-circuit so it cannot find a stale EventObjectEntity
    // (from any pre-fix Create(Note) ingest) and mutate it.
    if ((message.object as any).type === 'Note') {
      return null;
    }

    const apObjectId = message.object.id;
    const actorUri = message.actor;

    // SECURITY: Validate eventSourceUrl protocol before storing
    if (!validateActorUriProtocol(apObjectId)) {
      logger.warn({ apObjectId, actorUri }, '[INBOX] Update activity object ID has invalid URI scheme');
      logActivityRejection({
        rejection_type: 'invalid_object_uri_scheme',
        activity_type: 'Update',
        actor_uri: actorUri,
        actor_domain: this.extractDomain(actorUri),
        calendar_id: calendar.id,
        calendar_url_name: calendar.urlName,
        reason: 'Object ID does not use HTTPS scheme',
      });
      return null;
    }

    // Look up the local event by its AP ID
    let apObject = await EventObjectEntity.findOne({
      where: { ap_id: apObjectId },
    });

    let existingEvent: CalendarEvent | null = null;

    if (apObject) {
      existingEvent = await this.calendarInterface.getEventById(apObject.event_id);
    }

    // For Person actor updates, also try looking up by local event ID
    // (the object.id path may contain the local event ID instead of the original AP ID)
    if (!existingEvent && message.object.eventParams?.id) {
      const localEventId = message.object.eventParams.id;
      existingEvent = await this.calendarInterface.getEventById(localEventId);

      // If found, also try to find the corresponding AP object
      if (existingEvent && !apObject) {
        apObject = await EventObjectEntity.findOne({
          where: { event_id: localEventId },
        });
      }
    }

    if (!existingEvent) {
      // SECURITY: No-op when the `ap_event_object → EventEntity` lookup
      // returns null (pv-wy2u.3.1). This prevents Update-after-Delete
      // resurrection via backdated `published`: an attacker cannot bring
      // back a Deleted event by sending an Update for it. Logged at debug
      // because missing target is expected after a legitimate Delete and
      // should not be noisy.
      logger.debug({ apObjectId, actorUri }, '[INBOX] Update activity for unknown event — no-op');
      return null;
    }

    // Check if this is from a Person actor (remote editor) vs a calendar actor
    const isPersonActor = await this.isPersonActorUri(actorUri);

    if (isPersonActor) {
      // Verify the Person is an authorized editor of this calendar
      const isAuthorizedEditor = await this.isAuthorizedRemoteEditor(calendar.id, actorUri);

      if (!isAuthorizedEditor) {
        logger.warn(`Person actor ${actorUri} is not authorized to update events on calendar ${calendar.urlName}`);
        logActivityRejection({
          rejection_type: 'unauthorized_editor',
          activity_type: 'Update',
          actor_uri: actorUri,
          actor_domain: this.extractDomain(actorUri),
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Person actor is not an authorized editor of calendar ${calendar.urlName}`,
        });
        throw new Error('Actor is not an authorized editor of this calendar');
      }

      // SECURITY: editor membership was checked against the receiving
      // calendar, so the event must belong to that calendar. The event may
      // have been resolved by eventParams.id, which is not scoped to it.
      if (existingEvent.calendarId !== calendar.id) {
        logger.warn(`Person actor ${actorUri} sent an Update to calendar ${calendar.urlName} for an event it does not own`);
        logActivityRejection({
          rejection_type: 'misdirected_activity',
          activity_type: 'Update',
          actor_uri: actorUri,
          actor_domain: this.extractDomain(actorUri),
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Update delivered to calendar ${calendar.urlName}, which does not own the target event`,
        });
        throw new Error('Event does not belong to this calendar');
      }

      logger.info(`Processing Update from authorized remote editor: ${actorUri}`);
    }
    else {
      // Traditional calendar-to-calendar federation

      // SECURITY: Domain-of-origin verification - ensure the actor's domain matches
      // the event object's origin domain to prevent cross-domain spoofing of Update activities.
      const actorDomain = new URL(actorUri).hostname;
      const eventDomain = new URL(apObjectId).hostname;
      if (actorDomain !== eventDomain) {
        logActivityRejection({
          rejection_type: 'domain_mismatch',
          activity_type: 'Update',
          actor_uri: actorUri,
          actor_domain: actorDomain,
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Actor domain ${actorDomain} does not match event domain ${eventDomain}`,
        });
        return null;
      }

      if (this.isLocalEvent(existingEvent)) {
        // Can't update local events via federation from calendar actors
        return null;
      }

      // Verify ownership using locally-stored attributed_to field.
      // This avoids a remote fetch (which would be blocked by SSRF protection in
      // some environments) while still ensuring the actor owns the event.
      // The attributed_to field was stored when the event was first received.
      if (!apObject || apObject.attributed_to !== actorUri) {
        logActivityRejection({
          rejection_type: 'ownership_verification_failed',
          activity_type: 'Update',
          actor_uri: actorUri,
          actor_domain: this.extractDomain(actorUri),
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Actor ownership verification failed for event ${apObjectId}`,
        });
        return null;
      }
    }

    // SAFETY: apObject can be null on the Person-actor path. An authorized
    // remote editor may resolve a locally-owned event via
    // message.object.eventParams.id (local UUID lookup) that was never
    // federated and therefore has no EventObjectEntity row, leaving apObject
    // null after the re-lookup. The eventParams build below and the
    // SharedEventEntity / Note cascade all dereference apObject.event_id, so
    // without an AP object record there is nothing to update remotely. No-op
    // rather than crash, and emit no Note and no eventUpdated. The
    // calendar-actor path already returned above on !apObject (ownership check).
    if (!apObject) {
      logger.debug({ apObjectId, actorUri }, '[INBOX] Update activity has no AP object record — no-op');
      return null;
    }

    // Create event params with local UUID for database.
    // Pass actorUri so parseInboundEvent can origin-gate privileged fields
    // (hideFromPublic on schedules). For the Person-actor path (remote editor),
    // this prevents non-origin editors from forging cancellation state. For
    // the calendar-actor path, domain-of-origin is already enforced above
    // in this method, but passing actorUri here is harmless and makes the origin
    // invariant explicit at the parse boundary.
    // A Person actor gets no verified origin, so it cannot set the event's
    // status (see processCreateEvent). For a calendar actor the attributed_to
    // check above is also load-bearing: the origin gate alone would let one
    // calendar change the status of another calendar's event on the same host.
    const eventParams: Record<string, any> = {
      ...EventObject.parseInboundEvent(message.object, {
        actorUri,
        verifiedOrigin: isPersonActor ? null : options.authOrigin,
        quietlyAddressed: isQuietlyAddressed(message, message.object),
      }),
      id: apObject.event_id,
      eventSourceUrl: apObjectId,
    };

    // SECURITY: the audience decides other calendars' reposts, so only the
    // event's own calendar at its verified origin may change it. Without the
    // key, updateRemoteEvent keeps the stored value.
    if (isPersonActor || !verifiedOriginMatchesEvent(message.object, options.authOrigin)) {
      delete eventParams.audience;
    }

    // For Person actor updates, overlay what the remote-editor envelope may
    // set (parsed, never merged raw — see processCreateEvent).
    if (isPersonActor && message.object.eventParams) {
      this.overlayRemoteEditorParams(eventParams, message.object, actorUri);
      // Belt and braces: the parser never emits id.
      eventParams.id = apObject.event_id;
    }

    const updatedEvent = await this.calendarInterface.updateRemoteEvent(calendar, eventParams);

    // Emit eventUpdated with calendar: null to signal this is a remote event.
    // The null calendar tells both the Calendar handler (skip buildEventInstances for owning calendar)
    // and the AP handler (skip re-broadcast to federation) that this originated remotely.
    if (updatedEvent) {
      this.eventBus.emit('eventUpdated', { calendar: null, event: updatedEvent });

      // Paired Update(Note) cascade for inbox-originated updates of a remote
      // event THIS calendar has re-shared. The `eventUpdated { calendar: null }`
      // emission above is the remote loop guard — the outbox handler early-returns
      // on the null calendar, so it emits no Note. We mirror the Create(Note)
      // cascade in checkAndPerformAutoRepost here so Mastodon-class followers of
      // a reposting calendar see edits replace the post.
      //
      // Gate on CURRENT sharing state — does this calendar have a
      // SharedEventEntity row for this event? — NOT on RepostDismissalEntity
      // (DEC-008): the dismissal record governs the separate re-share-creation
      // path; an unposted calendar already has its SharedEventEntity row
      // destroyed (members.ts unshareEvent), so it is naturally skipped here.
      //
      // A locally-owned event is excluded here by the SharedEventEntity lookup
      // returning null: a calendar never re-shares its own event (the loop guard
      // in checkAndPerformAutoRepost), so no share row exists for it. `apObject`
      // is non-null on every path that reaches this point — the eventParams
      // build above already dereferences `apObject.event_id` — so the lookup
      // below is safe.
      const share = await SharedEventEntity.findOne({
        where: { event_id: apObject.event_id, calendar_id: calendar.id },
      });
      if (share) {
        const actorUrl = ActivityPubActor.actorUrl(calendar);
        // Reconstruct the Note identically to the Create(Note) cascade so the
        // Update(Note) IRI byte-matches the original — a mismatch makes
        // Mastodon silently no-op the edit.
        await addToOutbox(
          this.eventBus,
          calendar,
          new UpdateActivity(
            actorUrl,
            new NoteObject(calendar, updatedEvent, { urlOverride: apObjectId }),
          ).addressForAudience(ActivityPubActor.followersUrl(calendar), updatedEvent.audience),
        );
      }
    }

    // Update source_series on the AP object record (strict allowlist validation)
    if (apObject) {
      try {
        const updatedSourceSeries = this.parseSourceSeries(message.object?.series, actorUri);
        await apObject.update({ source_series: updatedSourceSeries });
      }
      catch {
        // ignore update failures - event was already updated successfully
      }
    }

    logger.info(`Updated event ${apObject.event_id} from ${isPersonActor ? 'Person' : 'Calendar'} actor ${actorUri}`);

    return updatedEvent;
  }

  /**
   * Processes a Delete activity by deleting the local copy of an event.
   * Handles both:
   * - Delete from calendar actors (federated event sharing)
   * - Delete from Person actors (remote editors deleting events)
   *
   * Every local recipient of a peer's Delete gets its own dispatch (DEC-013),
   * but only the first finds the event. That dispatch therefore retracts the
   * repost of every local calendar, not just the receiving one, before the
   * event is destroyed; later recipients stop at the unknown-event guard.
   *
   * SECURITY: the retraction writes to other calendars' outboxes, so it runs
   * only after the calendar-actor gates (not a local event, actor domain
   * matches the object's, stored `attributed_to` is the actor). The only
   * shares retracted are those of the event these gates just authenticated as
   * owned by the deleting actor.
   *
   * If a calendar's retraction fails, the event is still deleted, honouring
   * the origin, and the dispatch then throws so the inbox row ends `error`.
   * Nothing retries that row: the failed calendar's share row is kept as the
   * record of the Announce id still to be retracted.
   *
   * @param {Calendar} calendar - The calendar context for the event
   * @param {DeleteActivity} message - The Delete activity message
   * @param {{ trustLocalOrigin?: boolean }} [_options] - Accepted for
   *   signature parity with the dispatch helper. processDeleteEvent verifies
   *   ownership against the locally-stored `attributed_to` column rather
   *   than via remote fetch (the origin has deleted the object, so a fetch
   *   can only 404), so the flag is currently unused here. Kept on the
   *   signature so all dispatchByType branches share the same shape.
   * @returns {Promise<void>}
   * @throws {AggregateError} When the event was deleted but one or more
   *   calendars' reposts could not be retracted
   */
  async processDeleteEvent(
    calendar: Calendar,
    message: DeleteActivity,
    _options: { trustLocalOrigin?: boolean } = {},
  ) {
    // Validate that the object field is present and has an identifiable AP ID.
    // message.object can be a string URL (standard federation) or a Tombstone object
    // with an 'id' field (cross-instance editor delete).
    const objectPresent = message.object &&
      (typeof message.object === 'string'
        ? message.object.length > 0
        : !!(message.object as any).id);

    if (!objectPresent) {
      logger.warn(`Delete activity missing object or object.id`);
      logActivityRejection({
        rejection_type: 'invalid_object',
        activity_type: 'Delete',
        actor_uri: message.actor,
        actor_domain: this.extractDomain(message.actor),
        calendar_id: calendar.id,
        calendar_url_name: calendar.urlName,
        reason: 'Delete activity missing object or object.id',
      });
      return;
    }

    // message.object can be a string URL (standard federation) or a Tombstone object
    // (cross-instance editor delete). Extract the AP object ID from either format.
    const objectValue = message.object as any;
    const apObjectId = typeof objectValue === 'string' ? objectValue : objectValue.id;
    const actorUri = message.actor;

    // See processCreateEvent: Pavillion never ingests remote Notes. A Delete
    // targeting a Note IRI — string form ending in `/note` or a Tombstone
    // whose `formerType` is `Note` — must short-circuit so it cannot resolve
    // and remove a phantom event.
    const targetsNote = (typeof apObjectId === 'string' && apObjectId.endsWith('/note'))
      || (typeof objectValue === 'object' && objectValue !== null
        && (objectValue.formerType === 'Note' || objectValue.type === 'Note'));
    if (targetsNote) {
      return;
    }

    // Look up the local event by its AP ID
    let apObject = await EventObjectEntity.findOne({
      where: { ap_id: apObjectId },
    });

    let existingEvent: CalendarEvent | null = null;
    let eventIdToDelete: string | null = null;

    if (apObject) {
      existingEvent = await this.calendarInterface.getEventById(apObject.event_id);
      eventIdToDelete = apObject.event_id;
    }

    // For Person actor deletes, also try looking up by local event ID
    // (the object.id path may contain the local event ID instead of the original AP ID)
    const objectEventId = typeof objectValue === 'object' ? objectValue.eventId : undefined;
    if (!existingEvent && objectEventId) {
      const localEventId = objectEventId;
      existingEvent = await this.calendarInterface.getEventById(localEventId);
      eventIdToDelete = localEventId;

      // If found, also try to find the corresponding AP object
      if (existingEvent && !apObject) {
        apObject = await EventObjectEntity.findOne({
          where: { event_id: localEventId },
        });
      }
    }

    if (!existingEvent || !eventIdToDelete) {
      // Event not found - nothing to delete
      logger.warn(`Delete activity for unknown event: ${apObjectId}`);
      return;
    }

    // Check if this is from a Person actor (remote editor) vs a calendar actor
    const isPersonActor = await this.isPersonActorUri(actorUri);

    let retractionFailures: unknown[] = [];

    // The Person-actor branch deletes a local event and retracts nothing;
    // local reposts of a local event are not handled here (pv-kl4u).
    if (isPersonActor) {
      // Verify the Person is an authorized editor of this calendar
      const isAuthorizedEditor = await this.isAuthorizedRemoteEditor(calendar.id, actorUri);

      if (!isAuthorizedEditor) {
        logger.warn(`Person actor ${actorUri} is not authorized to delete events on calendar ${calendar.urlName}`);
        logActivityRejection({
          rejection_type: 'unauthorized_editor',
          activity_type: 'Delete',
          actor_uri: actorUri,
          actor_domain: this.extractDomain(actorUri),
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Person actor is not an authorized editor of calendar ${calendar.urlName}`,
        });
        throw new Error('Actor is not an authorized editor of this calendar');
      }

      // SECURITY: editor membership was checked against the receiving
      // calendar, so the event must belong to that calendar. The event may
      // have been resolved by the Tombstone's eventId, which is not scoped
      // to it, and that field is a payload claim — compare against live
      // ownership, never against the Tombstone's own calendarId.
      if (existingEvent.calendarId !== calendar.id) {
        logger.warn(`Person actor ${actorUri} sent a Delete to calendar ${calendar.urlName} for an event it does not own`);
        logActivityRejection({
          rejection_type: 'misdirected_activity',
          activity_type: 'Delete',
          actor_uri: actorUri,
          actor_domain: this.extractDomain(actorUri),
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Delete delivered to calendar ${calendar.urlName}, which does not own the target event`,
        });
        throw new Error('Event does not belong to this calendar');
      }

      logger.info(`Processing Delete from authorized remote editor: ${actorUri}`);
    }
    else {
      // Traditional calendar-to-calendar federation
      if (this.isLocalEvent(existingEvent)) {
        // Can't delete local events via federation from calendar actors
        return;
      }

      // SECURITY: Domain-of-origin verification - ensure the actor's domain matches
      // the event object's origin domain to prevent cross-domain spoofing of Delete activities.
      const actorDomain = new URL(actorUri).hostname;
      const eventDomain = new URL(apObjectId).hostname;
      if (actorDomain !== eventDomain) {
        logActivityRejection({
          rejection_type: 'domain_mismatch',
          activity_type: 'Delete',
          actor_uri: actorUri,
          actor_domain: actorDomain,
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Actor domain ${actorDomain} does not match event domain ${eventDomain}`,
        });
        return;
      }

      // Verify ownership using the locally-stored attributed_to field, as
      // processUpdateEvent does. A Delete means the origin removed the
      // object, so re-fetching it to read attributedTo can only 404. The
      // attributed_to field was stored when the event was first received.
      if (!apObject || apObject.attributed_to !== actorUri) {
        logActivityRejection({
          rejection_type: 'ownership_verification_failed',
          activity_type: 'Delete',
          actor_uri: actorUri,
          actor_domain: this.extractDomain(actorUri),
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `Actor ownership verification failed for event ${apObjectId}`,
        });
        return;
      }

      // Before the destroy: an interrupted dispatch that is run again still
      // finds the event, and so the shares left to retract.
      retractionFailures = await this.retractLocalShares(existingEvent, calendar);
    }

    try {
      await this.calendarInterface.deleteRemoteEvent(calendar, eventIdToDelete);
    }
    catch (error) {
      if (!(error instanceof EventNotFoundError)) {
        throw error;
      }
      // A concurrent dispatch to another recipient got here first.
      logger.info({ eventId: eventIdToDelete, calendarId: calendar.id }, 'Event already deleted by another recipient\'s dispatch');
    }

    // Also delete the EventObjectEntity record if it exists
    if (apObject) {
      await apObject.destroy();
    }

    if (retractionFailures.length > 0) {
      throw new AggregateError(
        retractionFailures,
        `Retraction failed for ${retractionFailures.length} reposting calendar(s)`,
      );
    }

    logger.info(`Deleted event ${eventIdToDelete} from ${isPersonActor ? 'Person' : 'Calendar'} actor ${actorUri}`);
  }

  /**
   * Retracts every local calendar's repost of a remote event its origin has
   * deleted. Each share is withdrawn from the sharing calendar's own outbox
   * and actor with an Undo of its Announce (`share.id` is the Announce id) and
   * a Delete of its Note, and its row is then destroyed.
   *
   * SECURITY: call only once the calendar-actor gates in processDeleteEvent
   * have passed. The only shares retracted are those of the event these gates
   * just authenticated as owned by the deleting actor: the query is keyed on
   * that event's id alone, and nothing in the payload widens it.
   *
   * A manual share gets the same Undo and Delete(Note) as an automatic one.
   * Only auto-reposts mint a Note, but a Delete of a never-published Note is
   * harmless to peers and makes its IRI answer 410.
   *
   * No RepostDismissalEntity is written: an origin's delete is not an owner's
   * unpost (DEC-008).
   *
   * A share whose retraction fails keeps its row, and the rest are still
   * retracted.
   *
   * @param event - The deleted event, already authenticated by the caller
   * @param receivingCalendar - The calendar whose dispatch is running
   * @returns The errors of the shares that could not be retracted; empty on success
   */
  private async retractLocalShares(event: CalendarEvent, receivingCalendar: Calendar): Promise<unknown[]> {
    // Both retraction ids are deterministic ({share.id}/undo and
    // {noteUrl}/delete), so an existing row with the same id is this same
    // retraction, written by an interrupted or concurrent dispatch, and is
    // left as it is. That holds only while no other path mints a Delete of a
    // repost Note: if an unpost comes to emit one (pv-bvh2), a re-share
    // followed by an origin delete would collide on {noteUrl}/delete and the
    // second retraction would be silently skipped here.
    const addToOutboxOnce = async (shareCalendar: Calendar, activity: ActivityPubActivity): Promise<void> => {
      try {
        await addToOutbox(this.eventBus, shareCalendar, activity);
      }
      catch (error) {
        if (!(error instanceof UniqueConstraintError)) {
          throw error;
        }
        const existing = await ActivityPubOutboxMessageEntity.findByPk(activity.id);
        if (!existing) {
          throw error;
        }
        const status = existing.processed_status?.split(':')[0];
        if (status === 'error' || status === 'skipped') {
          logger.warn({ calendarId: shareCalendar.id, status }, 'Existing repost retraction was never delivered');
        }
      }
    };

    const shares = await SharedEventEntity.findAll({ where: { event_id: event.id } });
    const calendars = new Map<string, Calendar | null>([[receivingCalendar.id, receivingCalendar]]);
    const failures: unknown[] = [];

    for (const share of shares) {
      try {
        let shareCalendar = calendars.get(share.calendar_id);
        if (shareCalendar === undefined) {
          shareCalendar = await this.calendarInterface.getCalendar(share.calendar_id);
          calendars.set(share.calendar_id, shareCalendar);
        }

        if (shareCalendar) {
          const actorUrl = ActivityPubActor.actorUrl(shareCalendar);
          // Unaddressed, as unshareEvent sends it.
          await addToOutboxOnce(shareCalendar, new UndoActivity(actorUrl, share.id));
          await addToOutboxOnce(
            shareCalendar,
            new DeleteActivity(actorUrl, NoteObject.noteUrl(shareCalendar, event))
              .addressForAudience(ActivityPubActor.followersUrl(shareCalendar), event.audience),
          );
        }
        else {
          // No actor is left to retract from.
          logger.warn({ shareId: share.id, calendarId: share.calendar_id }, 'Dropping a repost whose calendar no longer exists');
        }

        await share.destroy();
      }
      catch (error) {
        failures.push(error);
        logger.error({
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          calendarId: share.calendar_id,
        }, 'Failed to retract a repost of a deleted event');
      }
    }

    return failures;
  }

  /**
   * Processes a Follow activity by creating a new follower relationship
   * and queuing an Accept activity for asynchronous delivery. A Follow from
   * an actor that is already a follower queues a fresh Accept and changes
   * nothing else. A Follow from a blocked actor queues a Reject and changes
   * nothing else.
   *
   * @param {Calendar} calendar - The calendar being followed
   * @param {FollowActivity} message - The Follow activity message
   * @returns {Promise<void>}
   */
  async processFollowAccount(calendar: Calendar, message: FollowActivity) {
    // Ahead of everything else, the re-Accept below included: a refused Follow
    // stores no actor and no follower, and its sender is logged at debug only.
    if (await isActorBlocked(calendar.id, message.actor)) {
      await this.refuseBlockedFollow(calendar, message);
      return;
    }

    logger.debug({ calendarId: calendar.id, actorUri: message.actor }, 'Processing Follow');

    // Get or create CalendarActorEntity for the follower
    const remoteCalendar = await this.remoteCalendarService.findOrCreateByActorUri(message.actor);

    const outcome = await db.transaction(async (transaction) => {
      // A block may have been stored since the check above, and it cannot
      // delete a follower row that does not exist yet. Blocking takes the same
      // lock, so either the block sees the follower created here, or the
      // second check sees the block.
      const canonicalUri = canonicalActorUri(message.actor);
      if (canonicalUri) {
        await lockActorFollows(canonicalUri, transaction);
      }
      if (await isActorBlocked(calendar.id, message.actor, transaction)) {
        return 'blocked';
      }

      const existingFollow = await FollowerCalendarEntity.findOne({
        where: {
          calendar_actor_id: remoteCalendar.id,
          calendar_id: calendar.id,
        },
        transaction,
      });
      if (existingFollow) {
        return 'existing';
      }

      await FollowerCalendarEntity.create({
        id: uuidv4(),
        calendar_actor_id: remoteCalendar.id,
        calendar_id: calendar.id,
      }, { transaction });
      return 'created';
    });

    // Replies and the notification wait for the commit: a rolled-back Follow
    // must not be answered.
    if (outcome === 'blocked') {
      await this.refuseBlockedFollow(calendar, message);
    }
    else if (outcome === 'created') {
      logger.info({ calendarId: calendar.id }, 'Follower relationship created');

      await this.queueAccept(calendar, message);

      logger.info({ calendarId: calendar.id }, 'Accept queued for new follower');

      // Emit domain event for notification system (fire-and-forget)
      this.eventBus.emit('activitypub:calendar:followed', {
        calendarId: calendar.id,
        followerName: remoteCalendar.remoteDisplayName ?? message.actor,
        followerUrl: message.actor,
      });
    }
    else {
      // Re-accept rather than skip (DEC-025). Accepting
      // again is idempotent: no second row, no second notification. Answering
      // a repeat Follow with a fresh Accept is the fediverse norm for a follow
      // stuck pending, which is how a follower left by a stale row recovers.
      // And an inbound Follow means one thing on this path whatever state we
      // hold. A second Accept is safe on the peer side: a Pavillion peer
      // re-runs its backfill, which the ap_inbox key makes idempotent
      // (DEC-013), and other servers treat it as a confirmation.
      await this.queueAccept(calendar, message);

      logger.info({ calendarId: calendar.id, activityId: message.id }, 'Re-accepted Follow from an existing follower');
    }
  }

  /** Answers a blocked actor's Follow with a Reject. Its URI is logged at debug only. */
  private async refuseBlockedFollow(calendar: Calendar, message: FollowActivity): Promise<void> {
    await this.queueReject(calendar, message);
    logger.info({ calendarId: calendar.id }, 'Refused a Follow from a blocked actor');
    logger.debug({ calendarId: calendar.id, actorUri: message.actor }, 'Blocked actor tried to follow');
  }

  /**
   * Queues an Accept for a Follow on the followed calendar's outbox. Delivery
   * goes to the embedded Follow's actor.
   *
   * @param calendar - The calendar being followed
   * @param message - The Follow being accepted
   */
  private async queueAccept(calendar: Calendar, message: FollowActivity): Promise<void> {
    const acceptActivity = new AcceptActivity(ActivityPubActor.actorUrl(calendar), message);
    await addToOutbox(this.eventBus, calendar, acceptActivity);
  }

  /**
   * Queues a Reject for a Follow on the followed calendar's outbox. Delivery
   * goes to the embedded Follow's actor.
   *
   * @param calendar - The calendar that refuses the Follow
   * @param message - The Follow being refused
   */
  private async queueReject(calendar: Calendar, message: FollowActivity): Promise<void> {
    const rejectActivity = new RejectActivity(ActivityPubActor.actorUrl(calendar), message);
    await addToOutbox(this.eventBus, calendar, rejectActivity);
  }

  /**
   * Processes an Accept activity received in response to a Follow or Flag request.
   * For Follow: Confirms the follow relationship on the initiating side.
   * For Flag: Updates the forward_status to 'acknowledged' on the forwarded report.
   *
   * Security note: This method assumes that HTTP signature verification has already
   * been completed upstream by the ActivityPub middleware, ensuring the message
   * authenticity before processing.
   *
   * @param {Calendar} calendar - The calendar that initiated the Follow/Flag
   * @param {AcceptActivity} message - The Accept activity message
   * @returns {Promise<void>}
   */
  async processRejectActivity(calendar: Calendar, message: RejectActivity) {
    const rejectedObject = message.object;

    if (!rejectedObject) {
      logger.warn('Reject activity missing object');
      return;
    }

    // Only the followed actor may refuse a Follow of it, so unlike the Accept
    // path this matches the sender exactly rather than by host.
    let followedActorUri: string | null = null;
    let followId: string | null = null;

    if (typeof rejectedObject === 'string') {
      followId = rejectedObject;
    }
    else if (rejectedObject.type === 'Follow' && typeof rejectedObject.object === 'string') {
      followedActorUri = rejectedObject.object;
      if (followedActorUri !== message.actor) {
        logger.warn(`Reject from ${message.actor} names a different followed actor: ${followedActorUri}`);
        return;
      }
    }

    if (!followedActorUri && !followId) {
      this.logRejectNoOp(calendar, message);
      return;
    }

    // The followed calendar may be on this instance, stored as a local actor.
    const followedActor = await this.remoteCalendarService.getAnyTypeByActorUri(message.actor);
    let followingRecord: FollowingCalendarEntity | null = null;

    if (followedActor) {
      followingRecord = followId
        ? await FollowingCalendarEntity.findOne({ where: { id: followId, calendar_id: calendar.id } })
        : await FollowingCalendarEntity.findOne({
          where: { calendar_actor_id: followedActor.id, calendar_id: calendar.id },
        });
      if (followingRecord && followingRecord.calendar_actor_id !== followedActor.id) {
        logger.warn(`Reject from ${message.actor} does not match the actor of the referenced Follow`);
        return;
      }
    }

    if (!followingRecord) {
      this.logRejectNoOp(calendar, message);
      return;
    }

    await followingRecord.destroy();
    logger.info(`Follow of ${message.actor} removed for calendar ${calendar.urlName} after Reject`);
    this.eventBus.emit('activitypub:calendar:unfollowed', {
      calendarId: calendar.id,
      sourceActorUri: message.actor,
    });
  }

  private logRejectNoOp(calendar: Calendar, message: RejectActivity) {
    logger.info(
      {
        activityId: message.id,
        actor_domain: this.extractDomain(message.actor || 'unknown'),
        calendarUrlName: calendar.urlName,
      },
      '[INBOX] Recorded inbound Reject; no action taken',
    );
  }

  async processAcceptActivity(calendar: Calendar, message: AcceptActivity) {
    logger.info(`Processing Accept activity from ${message.actor} for calendar ${calendar.urlName}`);

    // The Accept activity's object should be the original activity (Follow or Flag)
    const acceptedObject = message.object;

    if (!acceptedObject) {
      logger.warn(`Accept activity missing object`);
      return;
    }

    // Check if this is an Accept for a Flag activity (object is inline Flag object)
    if (typeof acceptedObject === 'object' && acceptedObject.type === 'Flag') {
      logger.info(`Accept confirms Flag activity`);

      const flagId = acceptedObject.id;

      if (!flagId) {
        logger.warn(`Accept for Flag missing Flag ID`);
        return;
      }

      if (this.moderationInterface) {
        const acknowledged = await this.moderationInterface.acknowledgeForwardedReport(flagId, message.actor);
        if (acknowledged) {
          logger.info(`Updated forward_status to 'acknowledged' for Flag ID: ${flagId}`);
        }
        else {
          logger.warn(`No report found for Flag ID: ${flagId}`);
        }
      }
      else {
        logger.warn('Accept for Flag received but moderationInterface not available');
      }
      return;
    }

    // Handle Accept where object is a string URI (per ActivityPub spec, object can be a URI)
    if (typeof acceptedObject === 'string') {
      try {
        if (!validateActorUriProtocol(acceptedObject)) {
          logger.warn(`Accept activity has object URI with invalid scheme: ${acceptedObject}`);
          return;
        }

        const objectHostname = new URL(acceptedObject).hostname;
        const actorHostname = new URL(message.actor).hostname;

        if (objectHostname !== actorHostname) {
          // Domain mismatch: defense-in-depth guard against cross-domain spoofing.
          // The object URI references a different host than the actor sending the Accept.
          // Try as a Flag acknowledgment (our local Flag URI sent to the remote instance).
          if (this.moderationInterface) {
            const acknowledged = await this.moderationInterface.acknowledgeForwardedReport(acceptedObject, message.actor);
            if (acknowledged) {
              logger.info(`Updated forward_status to 'acknowledged' for Flag URI: ${acceptedObject}`);
              return;
            }
          }

          logger.warn(`Accept with string URI object has hostname mismatch and no matching forwarded report: ${acceptedObject}`);
          return;
        }

        // Hostnames match: treat as a Follow Accept. Use message.actor to find the followed calendar.
        if (await this.confirmFollow(calendar, message.actor)) {
          logger.info(`Follow relationship confirmed for calendar ${calendar.id} via string URI Accept from ${message.actor}`);
          return;
        }

        logger.warn(`Accept with string URI object could not be matched to a known Follow: ${acceptedObject}`);
      }
      catch {
        logger.warn(`Accept activity has invalid URI as object: ${acceptedObject}`);
      }
      return;
    }

    // Verify this Accept corresponds to a Follow we sent (object is inline Follow object)
    if (typeof acceptedObject === 'object' && acceptedObject.type === 'Follow') {
      const followActivity = acceptedObject as FollowActivity;

      logger.info(`Accept confirms Follow of ${followActivity.object}`);

      // Find the CalendarActorEntity for the remote calendar we're following
      const remoteActorUrl = followActivity.object as string;

      // Same hostname guard as the string-URI branch: only the followed
      // actor's host may accept a Follow of it. Without this, any signed
      // actor that knows a (local calendar, followed remote) pair could
      // trigger backfill against the followed remote's host.
      let hostnamesMatch = false;
      try {
        hostnamesMatch = new URL(remoteActorUrl).hostname === new URL(message.actor).hostname;
      }
      catch {
        hostnamesMatch = false;
      }
      if (!hostnamesMatch) {
        logger.warn(`Accept from ${message.actor} names a followed actor on a different host: ${remoteActorUrl}`);
        return;
      }

      if (await this.confirmFollow(calendar, remoteActorUrl)) {
        logger.info(`Follow relationship confirmed for calendar ${calendar.id} following ${remoteActorUrl}`);
      }
      else {
        logger.warn(`No follow of ${remoteActorUrl} by calendar ${calendar.id}, Accept may be for unknown follow`);
      }
    }
    else {
      logger.warn(`Accept activity does not contain valid Follow or Flag object`);
    }
  }

  /**
   * Confirms that `calendar` follows the accepting actor and emits
   * `activitypub:follow:accepted`, which catches the follower up on the
   * followed calendar's history. Returns false, emitting nothing, when the
   * actor is unknown or `calendar` does not follow it.
   *
   * The followed actor may be a calendar on this instance, stored as
   * `actor_type: 'local'`; the payload then carries its calendar id.
   *
   * @param calendar - The local calendar that sent the Follow
   * @param followedActorUri - Actor URI of the calendar that accepted it
   */
  private async confirmFollow(calendar: Calendar, followedActorUri: string): Promise<boolean> {
    const followed = await this.remoteCalendarService.getAnyTypeByActorUri(followedActorUri);
    if (!followed) {
      return false;
    }

    const followingRecord = await FollowingCalendarEntity.findOne({
      where: {
        calendar_actor_id: followed.id,
        calendar_id: calendar.id,
      },
    });
    if (!followingRecord) {
      return false;
    }

    const payload: ActivityPubFollowAcceptedPayload = {
      followingCalendarId: calendar.id,
      calendarActorId: followed.id,
      sourceActorUri: followedActorUri,
    };
    if (followed.actorType === 'local' && followed.calendarId) {
      payload.followedCalendarId = followed.calendarId;
    }
    this.eventBus.emit('activitypub:follow:accepted', payload);
    return true;
  }

  /**
   * Processes an Unfollow action (via Undo) by removing a follower relationship.
   *
   * SECURITY: only the actor that sent the Follow may undo it. Before the
   * follower row is removed, the Undo must pass an ownership gate made of
   * two checks:
   *
   *   - Actor equality: the Undo's `actor` equals the stored Follow's
   *     `actor` exactly (URI equality, so one calendar on a multi-calendar
   *     peer cannot unfollow a sibling). It needs no verified origin.
   *   - Origin: the Undo row's verified `auth_origin` host equals that
   *     actor's host. `auth_origin` is the sender's verified identity; the
   *     Follow's `actor` only identifies the follower being removed. The
   *     stored Follow row's own `auth_origin` is not consulted, so a Follow
   *     stored before that column existed can still be undone by its sender.
   *
   * Which checks run depends on the path:
   *
   *   - HTTP (`trustLocalOrigin` unset): both checks run. A missing Undo row
   *     or Undo actor, a different actor, a null `auth_origin`, a host
   *     mismatch, or an unparseable URL rejects.
   *   - Local in-process dispatch (`trustLocalOrigin` set): the origin check
   *     is skipped, because local rows carry no `auth_origin` (DEC-013) and
   *     no remote party exists to authenticate. Actor equality runs only
   *     when an Undo row is supplied; a missing or different Undo actor then
   *     rejects. A call with no Undo row has nothing to compare and skips it.
   *     The one production caller, the `Undo` case of `dispatchByType`,
   *     always passes the Undo row, so every local Undo(Follow) is
   *     actor-checked.
   *
   * A rejection is logged and returns without removing anything and without
   * throwing, so the Undo row is still marked processed.
   *
   * @param {Calendar} calendar - The calendar being unfollowed
   * @param {ActivityPubInboxMessageEntity} message - The original Follow inbox message entity
   * @param {ActivityPubInboxMessageEntity} [undoMessage] - The inbound Undo inbox message entity
   * @param {{ trustLocalOrigin?: boolean }} [options] - When `trustLocalOrigin`
   *   is true, the origin check is skipped and actor equality runs only if
   *   `undoMessage` is supplied.
   * @returns {Promise<void>}
   */
  async processUnfollowAccount(
    calendar: Calendar,
    message: ActivityPubInboxMessageEntity,
    undoMessage?: ActivityPubInboxMessageEntity,
    options: { trustLocalOrigin?: boolean } = {},
  ) {
    // Extract the actor from the original Follow activity's stored JSON
    const activityJson = message.message as Record<string, unknown> | undefined;
    if (!activityJson) {
      logger.warn(`Unfollow message missing required actor information`);
      return;
    }

    const actor = activityJson.actor as string | undefined;

    if (!actor) {
      logger.warn(`Unfollow message actor is null or undefined`);
      return;
    }

    const rawUndoActor = (undoMessage?.message as any)?.actor;
    const undoActor = typeof rawUndoActor === 'string' ? rawUndoActor : undefined;
    const reject = (reason: string) => logActivityRejection({
      rejection_type: 'ownership_verification_failed',
      activity_type: 'Undo',
      actor_uri: undoActor ?? 'unknown',
      actor_domain: this.extractDomain(undoActor ?? 'unknown'),
      calendar_id: calendar.id,
      calendar_url_name: calendar.urlName,
      reason,
      message_id: undoMessage?.id,
      additional_context: { followId: message.id },
    });

    // The Undo's actor must be the Follow's actor. This needs no verified
    // origin, so it runs on the local dispatch path too; a direct local
    // call that supplies no Undo row has nothing to compare.
    if (!options.trustLocalOrigin || undoMessage) {
      if (!undoActor) {
        reject('Undo(Follow) rejected: Undo carries no actor to verify');
        return;
      }
      if (undoActor !== actor) {
        reject('Undo(Follow) rejected: Undo actor is not the actor of the Follow');
        return;
      }
    }

    if (!options.trustLocalOrigin) {
      if (!undoMessage?.auth_origin) {
        reject('Undo(Follow) rejected: Undo has no verified origin');
        return;
      }
      try {
        if (new URL(undoMessage.auth_origin).host !== new URL(actor).host) {
          reject('Undo(Follow) rejected: verified origin does not match the host of the Follow actor');
          return;
        }
      }
      catch {
        reject('Undo(Follow) rejected: could not parse verified origin or Follow actor as URL');
        return;
      }
    }

    // Find the follower's CalendarActorEntity. A follower on this instance
    // is stored as a local actor, so the lookup matches either type; on the
    // HTTP path the gate above has already pinned the actor's host to the
    // verified origin, so a remote sender cannot name a local actor.
    const followerActor = await this.remoteCalendarService.getAnyTypeByActorUri(actor);
    if (!followerActor) {
      logger.warn({ calendarId: calendar.id }, 'No actor record for unfollow; nothing removed');
      logger.debug({ calendarId: calendar.id, actorUri: actor }, 'Unfollow from unknown actor');
      return;
    }

    await FollowerCalendarEntity.destroy({
      where: {
        calendar_actor_id: followerActor.id,
        calendar_id: calendar.id,
      },
    });
  }

  /**
   * Public entry point for in-process local dispatch of an activity from
   * the outbox. Called by ProcessOutboxService when a recipient resolves
   * to a local CalendarActorEntity.
   *
   * Covered activity types: Create, Update, Delete, Follow, Accept, Reject,
   * Flag, Announce, Undo. Local dispatch writes an ActivityPubInboxMessageEntity
   * row keyed on (calendar_id, id), then routes the row through the same
   * private `dispatchByType` helper that processInboxMessage uses for
   * HTTP-arrived activities. The row insertion mirrors the existing
   * `addToInbox` lookup-then-build pattern so the persisted shape matches
   * the HTTP path exactly. Idempotency: dispatching the same outbox row
   * twice produces exactly one inbox row.
   *
   * TRUST CONTRACT (SECURITY-CRITICAL):
   *   This method SKIPS HTTP signature verification AND skips the remote
   *   `attributedTo` ownership fetch inside `actorOwnsObject` (via the
   *   `trustLocalOrigin: true` flag plumbed through `dispatchByType`).
   *   Every other step — inbox row insertion and the dispatch switch — runs
   *   identically to the HTTP-arrived path. The trust anchor is the outbox
   *   row itself: ActivityPubOutboxMessageEntity rows are written exclusively
   *   by local service code via addToOutbox(), so anything the outbox builds
   *   the inbox can dispatch. This invariant is type-agnostic — the row
   *   provenance argument does not depend on the activity payload shape.
   *
   *   Per-handler audit:
   *     - Follow / Accept / Reject / Flag: no remote fetches; no inbox-row
   *       dependency on the local path beyond the row this method writes
   *       (Follow's row is what Undo(Follow) later looks up). Safe by
   *       inspection.
   *     - Create / Update / Delete: `actorOwnsObject` is the only remote
   *       fetch in this group. The `trustLocalOrigin: true` call-site flag
   *       short-circuits the fetch on this path — the HTTP path does NOT
   *       pass the flag and therefore still runs the full attributedTo
   *       check. This split closes the earlier spoofing window where any
   *       activity carrying a local-hostname actor URI would have bypassed
   *       ownership verification regardless of how it arrived: an
   *       HTTP-signed Delete from local actor A targeting a cached remote
   *       event A does not own would have been honored, because signature
   *       verification proves actor identity but not object ownership. The
   *       flag is now gated by call site, not URI hostname.
   *     - Announce: identical to the previous Announce-only path, plus
   *       the inbox row now exists for later Undo(Announce) lookup.
   *     - Undo: depends on the inbox-row lookup at the Undo case in
   *       `dispatchByType`. Because this method writes the inbox row before
   *       dispatching, Undo of a locally-dispatched Follow or Announce now
   *       resolves correctly. (Before this method existed, same-instance
   *       Undo of an Announce was silently broken — no inbox row existed
   *       to resolve.)
   *
   *   NOT part of `dispatchByType`: the blocked-instance check
   *   (processInboxMessage at the moderationInterface gate) and the
   *   FILTERED_TYPES relationship-filter check. Both remain on
   *   `processInboxMessage` and are intentionally bypassed by local
   *   dispatch — you cannot block your own instance from itself, and
   *   relationship filtering does not apply to a calendar's own outbound
   *   traffic. The row-provenance trust anchor covers both bypasses.
   *
   *   INVARIANT: no remote-origin activity ever reaches
   *   `handleLocalActivityDispatch`. ProcessOutboxService.processOutboxMessage
   *   gates entry on CalendarActorService.getLocalCalendarByActorUri
   *   returning a non-null local calendar, and catchUpLocalFollower loads
   *   the recipient as a local calendar by id; those lookups are the
   *   structural guarantee that the recipient (and therefore the row we're
   *   about to write) belongs to this instance. Both pass only activities
   *   parsed from `ap_outbox` rows. DO NOT call this method from any code path that has
   *   not established this guarantee. In particular, do NOT call it with
   *   activity data originating from HTTP request bodies, user input, or
   *   untrusted external sources. New callers must uphold the same contract.
   *   The method enforces the id half of this itself: it throws
   *   ActivityIdOriginMismatchError, writing no row, for an activity whose id
   *   is not on the configured instance domain.
   *
   *   Current authorized callers: ProcessOutboxService.processOutboxMessage,
   *   and ProcessOutboxService.catchUpLocalFollower, which replays rows read
   *   from `ap_outbox` to a follower calendar it loaded by id.
   */
  async handleLocalActivityDispatch(calendar: Calendar, activity: ActivityPubActivity): Promise<void> {
    if (!activity.id || !activity.type) {
      logger.warn({ activityType: activity.type, activityId: activity.id }, '[LOCAL-DISPATCH] Activity missing id or type');
      return;
    }

    // Only activities minted by this instance may be dispatched locally. Their
    // ids are built on the configured domain, so an id on any other host is
    // refused before a row is written or a handler runs. The skip-if-ok rule
    // below depends on this: it trusts an existing 'ok' row only because rows
    // under our own ids are written by this method alone (writeInboxRow
    // refuses a peer's activity whose id is not on its authenticated origin).
    // Keyed on the id's host, never on a row's auth_source (DEC-013).
    if (!isActivityIdOnOrigin(activity.id, `https://${config.get<string>('domain')}`)) {
      throw new ActivityIdOriginMismatchError('Local dispatch refused: activity id is not on this instance\'s domain');
    }

    // Idempotent inbox row insertion and idempotent dispatch: a row already
    // marked 'ok' is not dispatched again (see the check after this block).
    // Mirrors the same lookup-then-build
    // pattern used by ProcessActivityPubServerService.addToInbox so the
    // shape of the persisted row (id == activity AP id, calendar_id ==
    // recipient calendar) matches the HTTP-arrived path exactly. The
    // (calendar_id, id) lookup key matches the Undo target lookup in the
    // dispatch switch — see the Undo case in dispatchByType, which
    // resolves Undo.object against the same column. Dispatching the same
    // outbox row twice produces exactly one inbox row; on the race where
    // two concurrent dispatchers both miss the findOne, the second
    // create() lands on the primary-key constraint and we treat the
    // pre-existing row as the canonical winner.
    //
    // The lookup is scoped by `(calendar_id, id)` — NOT `findByPk(activity.id)`
    // — because a single AP activity ID can legitimately appear in multiple
    // local calendars' inboxes on the same instance (e.g., two local
    // followers of the same remote actor both receive the same Announce).
    // Scoping by calendar guarantees idempotency per recipient while
    // preserving one row per (recipient, activity) pair.
    //
    // Note: `findOrCreate` would also satisfy idempotency, but it always
    // opens an internal Sequelize transaction, and SQLite (used in unit /
    // integration tests with a shared in-memory connection) does not
    // support nested transactions. When the outbox dispatches multiple
    // activities for the same event in close succession (e.g., paired
    // Announce + Create(Note) per pv-l35p), the second dispatcher's
    // findOrCreate raced into a nested-transaction error. The
    // findOne-then-create pattern uses no implicit transaction and
    // matches the existing addToInbox convention for this table.
    const messagePayload = activity.toObject();
    const publishedDate = activity.published ?? new Date();
    let messageEntity = await ActivityPubInboxMessageEntity.findOne({
      where: { calendar_id: calendar.id, id: activity.id },
    });
    if (!messageEntity) {
      try {
        messageEntity = await ActivityPubInboxMessageEntity.create({
          id: activity.id,
          calendar_id: calendar.id,
          type: activity.type,
          message_time: publishedDate,
          message: messagePayload,
          // Provenance for in-process outbox→inbox dispatch to a same-instance
          // recipient. These rows are NOT produced by a signed HTTP POST, so
          // they must not inherit the column default 'http_signature' (DEC-013).
          // auth_origin is null because there is no remote authenticating party.
          auth_source: 'local_dispatch',
          auth_origin: null,
        });
      }
      catch (createError: any) {
        // Race: a concurrent dispatcher inserted the same row between our
        // findOne and create. Re-fetch and proceed; the existing row is the
        // canonical winner.
        messageEntity = await ActivityPubInboxMessageEntity.findOne({
          where: { calendar_id: calendar.id, id: activity.id },
        });
        if (!messageEntity) {
          throw createError;
        }
      }
    }

    // Dispatching the same activity to the same recipient twice has the
    // effect of once: a row this recipient already processed successfully is
    // not run again. Any other status ('error', or null on a fresh row)
    // dispatches, so a failed delivery can be retried. The check sits after
    // the find-or-create block so the create-race path gets it too. Trusting
    // an 'ok' row is safe because of the own-domain guard at the top of this
    // method: the id is ours, and a peer cannot write a row under one of our
    // ids (writeInboxRow refuses an id not on the authenticated origin).
    //
    // This covers repeat dispatch, not concurrent dispatch: two overlapping
    // calls can both see a non-ok status and both dispatch.
    if (messageEntity.processed_status === 'ok') {
      return;
    }

    try {
      await this.dispatchByType(calendar, messageEntity, { trustLocalOrigin: true });
      await messageEntity.update({
        processed_time: DateTime.now().toJSDate(),
        processed_status: 'ok',
      });
    }
    catch (e) {
      logError(e, `[LOCAL-DISPATCH] Error dispatching local activity for calendar ${calendar.id}`);
      await messageEntity.update({
        processed_time: DateTime.now().toJSDate(),
        processed_status: 'error',
      });
      throw e;
    }
  }

  /**
   * Processes an Announce (Share) activity for an event.
   *
   * @param {Calendar} calendar - The calendar context for the share
   * @param {AnnounceActivity} message - The Announce activity message
   * @returns {Promise<void>}
   */
  async processShareEvent(calendar: Calendar, message: AnnounceActivity) {
    // Extract event URL from the object (either a string URL or an object with id)
    if (!message.object) {
      logger.warn(`Announce activity missing object`);
      return;
    }

    const apObjectId = typeof message.object === 'string'
      ? message.object
      : (message.object as any)?.id;

    if (!apObjectId || typeof apObjectId !== 'string') {
      logger.warn(`Announce activity object missing id`);
      return;
    }

    // SECURITY: Validate eventSourceUrl protocol before storing
    if (!validateActorUriProtocol(apObjectId)) {
      logger.warn({ apObjectId, actorUri: message.actor }, '[INBOX] Announce activity object ID has invalid URI scheme');
      logActivityRejection({
        rejection_type: 'invalid_object_uri_scheme',
        activity_type: 'Announce',
        actor_uri: message.actor,
        actor_domain: this.extractDomain(message.actor),
        calendar_id: calendar.id,
        calendar_url_name: calendar.urlName,
        reason: 'Object ID does not use HTTPS scheme',
      });
      return;
    }

    // Check if we already have this AP object
    let apObject = await EventObjectEntity.findOne({
      where: { ap_id: apObjectId },
    });

    // If event doesn't exist locally, fetch and store it
    if (!apObject) {
      // SECURITY: fetchRemoteObject validates the URL against private IP ranges (SSRF protection)
      const remoteData = await fetchRemoteObject(apObjectId);
      if (!remoteData) {
        logger.warn({ actorId: message.actor, objectId: apObjectId, activityType: 'Announce' }, 'Failed to fetch remote event object — network error');
        return;
      }

      // SECURITY: the stored author is the object host's claim about its own
      // author, so it must live on the host that served the object.
      const attributedTo = this.pinAnnounceAttribution(remoteData, apObjectId, message.actor);
      if (!attributedTo) {
        const objectHost = this.extractDomain(apObjectId);
        const announcerHost = this.extractDomain(message.actor);
        logActivityRejection({
          rejection_type: 'domain_mismatch',
          activity_type: 'Announce',
          actor_uri: message.actor,
          actor_domain: announcerHost,
          calendar_id: calendar.id,
          calendar_url_name: calendar.urlName,
          reason: `attributedTo not pinned to object host ${objectHost} (announcer host ${announcerHost === 'unknown' ? 'unparseable' : announcerHost})`,
        });
        logger.warn({ apObjectId, actorUri: message.actor }, '[INBOX] Announce object attribution is not on the object host');
        return;
      }

      // Generate a new UUID for the local event record
      const localEventId = uuidv4();

      // Store the event locally with null calendar_id (remote event).
      // Normalize the fetched AP object into internal eventParams shape.
      // Pass the pinned attributedTo so parseInboundEvent can origin-gate
      // privileged schedule fields (hideFromPublic). An Announce reshared into
      // this calendar can carry arbitrary payload, but cancellation state must
      // only stick when the owning-actor domain matches the event origin.
      // The verified origin is the URL actually fetched (no redirects are
      // followed), not anything the fetched object says about itself.
      // Only the fetched object's addressing is read: the Announce's own is
      // the reposter's, not the event's.
      const eventParams = {
        ...EventObject.parseInboundEvent(
          remoteData as Record<string, any>,
          {
            actorUri: attributedTo,
            verifiedOrigin: apObjectId,
            quietlyAddressed: isQuietlyAddressed(remoteData),
          },
        ),
        id: localEventId,
        eventSourceUrl: apObjectId,
        calendarId: null,
      };

      await this.calendarInterface.addRemoteEvent(calendar, eventParams);

      // Create EventObjectEntity to track the AP identity
      apObject = await EventObjectEntity.create({
        event_id: localEventId,
        ap_id: apObjectId,
        attributed_to: attributedTo,
      });
    }

    // Track the Announce activity - use CalendarActorEntity reference
    const sharerRemoteCalendar = await this.remoteCalendarService.findOrCreateByActorUri(message.actor);

    const existingShare = await EventActivityEntity.findOne({
      where: {
        event_id: apObjectId,
        calendar_actor_id: sharerRemoteCalendar.id,
        type: 'share',
      },
    });

    if (!existingShare) {
      await EventActivityEntity.create({
        event_id: apObjectId,
        calendar_actor_id: sharerRemoteCalendar.id,
        type: 'share',
      });
    }

    // Emit domain event for notification system if the reposted event is
    // local, once per (event, sharer): only when this share is first
    // recorded. The same Announce reaches every local follower of the sharer,
    // and a same-instance follow replays the sharer's past Announces to the
    // new follower; neither is a new repost to tell the event's editors about.
    if (apObject && !existingShare) {
      try {
        const localEvent = await this.calendarInterface.getEventById(apObject.event_id);
        if (localEvent && localEvent.calendarId !== null) {
          const repostedPayload: ActivityPubEventRepostedPayload = {
            eventId: localEvent.id,
            calendarId: localEvent.calendarId,
            provenance: 'federated-inbound',
            // Cached remote display name when we have one; otherwise omitted
            // so the notifications handler falls back to its local-actor URI
            // resolution (which covers DEC-013 local_dispatch round-trips of
            // a local share) and finally to the actor URI itself.
            reposterDisplayName: sharerRemoteCalendar.remoteDisplayName ?? undefined,
            reposterUrl: message.actor,
          };
          this.eventBus.emit('activitypub:event:reposted', repostedPayload);
        }
      }
      catch (error) {
        // Non-critical: log and continue without blocking processing
        logError(error, `[INBOX] Failed to emit repost event for ${apObjectId}`);
      }
    }

    // Check for auto-repost
    // Determine if this is an original (announcer is author) or a repost (announcer is sharing)
    const isOriginal = apObject?.attributed_to === message.actor;
    // The Announce's own addressing decides; it carries the event by IRI only.
    await this.checkAndPerformAutoRepost(calendar, message.actor, apObjectId, isOriginal, isActivityPubliclyAddressed(message));
  }

  /**
   * Processes an Unshare action (via Undo) for an event.
   *
   * Strict cross-check (pv-wy2u.3.1): the referenced Announce row in `ap_inbox`
   * must have a non-null `auth_origin`, and its host must equal the host of
   * the Undo's own actor. This is the dispatch-time federation-correctness
   * gate that prevents a third-party actor from forging an Undo against
   * someone else's Announce. `auth_origin` is the cryptographic signal
   * (HTTP-signature keyId origin or outbox-pull host); actor claims alone
   * are not sufficient. The cross-check is skipped when `trustLocalOrigin`
   * is true (local in-process dispatch path) because row provenance
   * establishes authenticity for that path.
   *
   * @param {Calendar} calendar - The calendar context for the unshare
   * @param {ActivityPubInboxMessageEntity} message - The original Announce inbox message entity
   * @param {string | undefined} undoActor - Actor URI of the incoming Undo activity
   * @param {{ trustLocalOrigin?: boolean }} [options] - When `trustLocalOrigin`
   *   is true, the dispatch-time cross-check is skipped because the row is
   *   already trusted by local provenance.
   * @returns {Promise<void>}
   */
  async processUnshareEvent(
    calendar: Calendar,
    message: ActivityPubInboxMessageEntity,
    undoActor?: string,
    options: { trustLocalOrigin?: boolean } = {},
  ) {
    // Extract event ID and actor from the original Announce activity's stored JSON
    const activityJson = message.message as Record<string, unknown> | undefined;
    if (!activityJson) {
      logger.warn(`Unshare message missing object`);
      return;
    }

    const objectField = activityJson.object;
    const eventId = typeof objectField === 'string'
      ? objectField
      : (objectField as Record<string, unknown> | undefined)?.id as string | undefined;

    if (!eventId) {
      logger.warn(`Unshare message object missing id`);
      return;
    }

    // Extract the actor from the original Announce activity message
    const actor = activityJson.actor as string | undefined;

    if (!actor) {
      logger.warn(`Unshare message actor is null or undefined`);
      return;
    }

    // SECURITY: Strict Undo cross-check (pv-wy2u.3.1).
    // The Announce row's verified `auth_origin` must match the Undo actor's
    // host. A missing `auth_origin` is a hard fail (we cannot establish
    // origin → cannot grant Undo authority over this Announce). A missing
    // `undoActor` is also a hard fail — the gate fails closed for any
    // federation-path dispatch that does not supply an actor to verify.
    // Skipped only for local in-process dispatch where row provenance
    // establishes trust.
    if (!options.trustLocalOrigin) {
      if (!undoActor) {
        logger.debug(
          { announceId: message.id },
          '[INBOX] Undo cross-check failed: dispatch did not supply undoActor',
        );
        return;
      }
      if (!message.auth_origin) {
        logger.debug(
          { announceId: message.id, undoActor },
          '[INBOX] Undo cross-check failed: referenced Announce has null auth_origin',
        );
        return;
      }
      try {
        const announceHost = new URL(message.auth_origin).host;
        const undoHost = new URL(undoActor).host;
        if (announceHost !== undoHost) {
          logger.debug(
            { announceId: message.id, announceHost, undoHost },
            '[INBOX] Undo cross-check failed: auth_origin host mismatch',
          );
          return;
        }
      }
      catch {
        logger.debug(
          { announceId: message.id, authOrigin: message.auth_origin, undoActor },
          '[INBOX] Undo cross-check failed: could not parse auth_origin or undo actor as URL',
        );
        return;
      }
    }

    // Find the CalendarActorEntity for this actor
    const remoteCalendar = await this.remoteCalendarService.getByActorUri(actor);
    if (!remoteCalendar) {
      logger.warn(`No CalendarActorEntity found for ${actor}, cannot unshare`);
      return;
    }

    let existingShare = await EventActivityEntity.findOne({
      where: {
        event_id: eventId,
        calendar_actor_id: remoteCalendar.id,
        type: 'share',
      },
    });
    if ( existingShare ) {
      await existingShare.destroy();
      // IF it's a event local to this server, send to all followers and sharers
    };
  }

  /**
   * Deletes old processed inbox messages to keep the ap_inbox table manageable.
   *
   * Excludes Follow and Announce activity types from cleanup because the Undo
   * handler looks up original Follow/Announce messages by ID in ap_inbox.
   * Deleting these would break Undo/Follow and Undo/Announce processing.
   *
   * @param retentionDays - Days to keep processed messages (default from config)
   * @param batchSize - Max rows to delete per call (default from config)
   * @returns Number of messages deleted
   */
  public async cleanupProcessedInboxMessages(
    retentionDays?: number,
    batchSize?: number,
  ): Promise<number> {
    const days = retentionDays ?? config.get<number>("housekeeping.inbox.retentionDays");
    const batch = batchSize ?? config.get<number>("housekeeping.inbox.batchSize");

    const cutoff = DateTime.now().minus({ days }).toJSDate();

    const count = await ActivityPubInboxMessageEntity.destroy({
      where: {
        processed_time: { [Op.lt]: cutoff, [Op.ne]: null },
        type: { [Op.notIn]: ["Follow", "Announce"] },
      },
      limit: batch,
    });

    return count;
  }
}

export default ProcessInboxService;
