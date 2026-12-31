import { EventEmitter } from "events";
import config from 'config';
import { Op } from 'sequelize';

import { createLogger } from '@/server/common/helper/logger';
import { Calendar } from "@/common/model/calendar";
import { WebFingerResponse } from "@/server/activitypub/model/webfinger";
import { UserProfileResponse } from "@/server/activitypub/model/userprofile";
import { ActivityPubActivity } from "@/server/activitypub/model/base";
import { ActivityPubInboxMessageEntity, ActivityPubOutboxMessageEntity, FollowerCalendarEntity } from "@/server/activitypub/entity/activitypub";
import { CalendarActorEntity } from "@/server/activitypub/entity/calendar_actor";
import { EventObjectEntity } from "@/server/activitypub/entity/event_object";
import CalendarInterface from "@/server/calendar/interface";
import AccountsInterface from "@/server/accounts/interface";
import CalendarActorService from "@/server/activitypub/service/calendar_actor";
import { ActivityIdOriginMismatchError, isActivityIdOnOrigin } from "@/server/activitypub/helper/activity-id-origin";
import { logActivityRejection } from "@/server/activitypub/helper/rejection-logger";
import { flagActorLogUri } from "@/server/activitypub/helper/flag-actor-host";
import { carriesFlag } from "@/server/activitypub/helper/inbox-acceptance-log";
import { OUTBOX_PAGE_SIZE, servedOutboxWhere } from "@/server/activitypub/helper/outbox";


const logger = createLogger('activitypub');

/** Host of a URI for rejection logging; 'unknown' when it does not parse. */
function hostOf(uri: string): string {
  try {
    return new URL(uri).hostname;
  }
  catch {
    return 'unknown';
  }
}

/**
 * Context describing how an inbound activity was authenticated before it was
 * admitted to a calendar's inbox (DEC-013).
 *
 * - `source`: open string enum identifying the auth mechanism. Known values
 *   are `'http_signature'` (live inbox POST verified by HTTP Signatures) and
 *   `'outbox_pull'` (follow-backfill signed-GET outbox crawl).
 * - `origin`: the cryptographically-verified origin (scheme + host) of the
 *   authenticating party — keyId origin for HTTP signatures, outbox host for
 *   `outbox_pull`. `null` when the origin cannot be determined (e.g., the
 *   live HTTP path could not parse keyId even though the middleware already
 *   verified the signature).
 *
 * This is an internal AP-domain trust signal. It MUST NOT appear in any API
 * response — leaking it discloses how the instance authenticates inbound
 * federation traffic.
 */
export interface InboxAuthContext {
  source: string;
  origin: string | null;
}

/**
 * Resolved fields for a single `ap_inbox` row, shared by both inbox entry
 * points ({@link ActivityPubService.addToInbox} and
 * {@link ActivityPubService.enqueueInboxRow}). Callers resolve `messageTime`
 * themselves so each path keeps control over its time policy: the live path
 * trusts `published` verbatim, while the backfill path clamps untrusted
 * outbox-pull timestamps through `clampMessageTime` before calling.
 */
export interface InboxRowInput {
  calendarId: string;
  id: string;
  type: string;
  messageTime: Date;
  message: object;
  auth: InboxAuthContext;
}

/**
 * The ActivityPub identity behind a displayed event, as the calendar domain
 * receives it across the interface boundary (DEC-003).
 *
 * `pageUrl` is the public page the source peer declared in its own actor
 * document, cached on `calendar_actor.page_url` when we followed it. A peer's
 * page URL is not ours to construct: since DEC-018 the public URL shape is
 * version-dependent, so templating our own route shape onto a peer's host is a
 * guess that can only be right about peers running our version.
 *
 * It is `null` whenever the cache has no answer — the peer declared no usable
 * `url`, or the actor row was created by an inbound activity that never
 * fetched the document — and the consumer falls back (see
 * `parseAttributedToUri`). This value is read from the local database and is
 * never fetched: every consumer is a request-synchronous public page read, and
 * an outbound fetch there would put an anonymous page's latency under a third
 * party's control and make one page view into one fetch per remote calendar.
 *
 * A display snapshot under DEC-015, never a policy surface: nothing may gate
 * authorization, trust, or routing on it.
 */
export interface EventSourceActor {
  actorUri: string;
  pageUrl: string | null;
}

export default class ActivityPubService {
  private eventBus: EventEmitter;
  public calendarService: CalendarInterface;
  public accountsService: AccountsInterface;
  private calendarActorService: CalendarActorService;

  constructor( eventBus: EventEmitter, calendarInterface: CalendarInterface, accountsInterface: AccountsInterface ) {
    this.eventBus = eventBus;
    this.calendarService = calendarInterface;
    this.accountsService = accountsInterface;
    this.calendarActorService = new CalendarActorService(calendarInterface);
  }

  /**
   * Parse WebFinger resource format into type, name, and domain
   *
   * Supports three formats:
   * - @user@domain - Person actor (user)
   * - calendar@domain - Group actor (calendar)
   * - https://{our-domain}/users/{name} or /calendars/{name} - the actor's own
   *   URL form (RFC 7033 §4.5), the inverse of the hrefs WebFingerLink emits.
   *
   * @param resource - WebFinger resource string (e.g., "acct:@alice@example.com", "community@example.com", or "https://events.example/users/alice")
   * @returns { type: 'user' | 'calendar' | 'unknown', name: string, domain: string }
   */
  parseWebFingerResource(resource: string): { type: 'user' | 'calendar' | 'unknown', name: string, domain: string } {
    // Remove acct: prefix if present (no-op on an https:// URL)
    resource = resource.replace('acct:', '');

    // Check if empty
    if (!resource || resource.length === 0) {
      return { type: 'unknown', name: '', domain: '' };
    }

    // URL form (RFC 7033 §4.5): the actor's own self-link URL, the inverse of
    // the href WebFingerLink emits (model/webfinger.ts). A peer that read our
    // WebFinger response and re-probes by actor URL gets a resolvable answer.
    if (resource.startsWith('https://')) {
      let url: URL;
      try {
        url = new URL(resource);
      }
      catch {
        return { type: 'unknown', name: '', domain: '' };
      }

      // Only resolve actors on our own domain — no cross-host resolution, no
      // outbound fetch. Compare url.host (not url.hostname) so the port in
      // config.get('domain') (e.g. 'localhost:3000') matches. This enforces the
      // same locality rule lookupWebFinger applies to the extracted domain,
      // here applied to the raw URL as defense in depth.
      if (url.host !== config.get('domain')) {
        return { type: 'unknown', name: '', domain: '' };
      }

      const userMatch = url.pathname.match(/^\/users\/([^/]+)$/);
      if (userMatch) {
        return { type: 'user', name: userMatch[1], domain: url.host };
      }

      const calendarMatch = url.pathname.match(/^\/calendars\/([^/]+)$/);
      if (calendarMatch) {
        return { type: 'calendar', name: calendarMatch[1], domain: url.host };
      }

      return { type: 'unknown', name: '', domain: '' };
    }

    // User handle: starts with @
    // Format: @username@domain or @username@domain (without acct:)
    if (resource.startsWith('@')) {
      // Remove leading @
      const withoutAt = resource.substring(1);
      const parts = withoutAt.split('@');

      if (parts.length === 2 && parts[0].length > 0 && parts[1].length > 0) {
        return { type: 'user', name: parts[0], domain: parts[1] };
      }

      return { type: 'unknown', name: '', domain: '' };
    }

    // Calendar handle: no @ prefix
    // Format: calendar@domain
    const parts = resource.split('@');

    if (parts.length === 2 && parts[0].length > 0 && parts[1].length > 0) {
      return { type: 'calendar', name: parts[0], domain: parts[1] };
    }

    return { type: 'unknown', name: '', domain: '' };
  }

  /**
   * Generate a webfinger response for the provided name and type
   *
   * @param name - Username or calendar URL name
   * @param domain - Domain of the resource
   * @param type - Resource type ('user' or 'calendar')
   * @returns WebFingerResponse message or null if not found
   */
  async lookupWebFinger(name: string, domain: string, type: 'user' | 'calendar'): Promise<WebFingerResponse|null> {
    logger.info({ name, domain, type, configDomain: config.get('domain') }, 'WebFinger lookup request');

    // Only respond for our domain
    if (domain !== config.get('domain')) {
      logger.info({ domain }, 'WebFinger domain mismatch, returning null');
      return null;
    }

    if (type === 'user') {
      logger.info({ name }, 'WebFinger looking up user');
      const account = await this.accountsService.getAccountByUsername(name);
      logger.info({ name, found: !!account }, 'WebFinger account lookup result');
      if (account) {
        return new WebFingerResponse(name, domain, 'user');
      }
    }
    else if (type === 'calendar') {
      logger.info({ name }, 'WebFinger looking up calendar');
      const calendar = await this.calendarService.getCalendarByName(name);
      logger.info({ name, found: !!calendar }, 'WebFinger calendar lookup result');
      if (calendar) {
        return new WebFingerResponse(calendar.urlName, domain, 'calendar');
      }
    }

    logger.info('WebFinger returning null - not found');
    return null;
  }

  /**
     * Generate an actor message for the provided username
     * @param calendarName
     * @param domain
     * @returns UserProfileResponse message
     */
  async lookupUserProfile(calendarName: string): Promise<UserProfileResponse|null> {
    let calendar = await this.calendarService.getCalendarByName(calendarName);

    if ( calendar ) {
      // Get the public key from CalendarActorEntity
      const publicKey = await this.calendarActorService.getPublicKeyByUrlName(calendarName);
      return new UserProfileResponse(calendar.urlName, config.get('domain'), publicKey || undefined);
    }

    return null;
  }

  /**
     * Record a new follower for a local calendar
     * @param calendarActorId The calendar actor ID (UUID of CalendarActorEntity)
     * @param localCalendar The local calendar being followed
     * @param followActivityId The ID of the follow activity
     */
  async addFollower(calendarActorId: string, localCalendar: Calendar, followActivityId: string) {
    // Check if this follower already exists
    let existingFollower = await FollowerCalendarEntity.findOne({
      where: {
        calendar_actor_id: calendarActorId,
        calendar_id: localCalendar.id,
      },
    });

    if (existingFollower) {
      return; // Already following
    }

    // Create new follower record
    let followerEntity = FollowerCalendarEntity.build({
      id: followActivityId,
      calendar_actor_id: calendarActorId,
      calendar_id: localCalendar.id,
    });

    await followerEntity.save();
  }

  /**
     * Remove a follower from a local calendar
     * @param calendarActorId The calendar actor ID (UUID of CalendarActorEntity)
     * @param localCalendar The local calendar being unfollowed
     */
  async removeFollower(calendarActorId: string, localCalendar: Calendar) {
    let followers = await FollowerCalendarEntity.findAll({
      where: {
        calendar_actor_id: calendarActorId,
        calendar_id: localCalendar.id,
      },
    });

    for (let follower of followers) {
      await follower.destroy();
    }
  }

  /**
   * Single writer for the `ap_inbox` table, shared by both inbox entry points.
   * This is the ONLY method that constructs an inbox row.
   *
   * Idempotent per recipient on `(calendar_id, id)` via `findOrCreate` (first
   * writer wins, no upgrade on conflict): a backfill row and a later live POST
   * of the same activity to the same calendar collapse to one row regardless
   * of arrival order, while each local calendar the activity reaches gets its
   * own row and its own dispatch. The non-optional
   * `auth` keeps the DEC-013 invariant — "authenticated by some recorded
   * mechanism" — enforced in one place.
   *
   * Because first writer wins, the id must be owned by whoever authenticated
   * the activity: before any row is written, the id's host must equal the
   * verified origin's host (`auth.origin`; DEC-013's policy key, never the
   * self-asserted `actor`). A mismatch, or an unknown origin, is refused here
   * so that no peer can claim another host's deterministic Delete or Undo id
   * ahead of the genuine activity. Both remote entry points pass through this
   * gate; in-process local dispatch writes its own rows and is exempt, as it
   * is from the other ownership gates.
   *
   * This method is time-policy- and emission-agnostic: callers resolve
   * `messageTime` and decide whether to emit `inboxMessageAdded`.
   *
   * @param input Resolved row fields including auth context.
   * @returns `{ created }` — true when this call inserted the row, false when
   *   this calendar already had a row with the same id.
   * @throws ActivityIdOriginMismatchError when the id is not on the verified
   *   origin; no row is written.
   */
  private async writeInboxRow(input: InboxRowInput): Promise<{ created: boolean }> {
    if (!isActivityIdOnOrigin(input.id, input.auth.origin)) {
      const actor = (input.message as { actor?: unknown }).actor;
      const actorUri = typeof actor === 'string' ? actor : 'unknown';
      logActivityRejection({
        rejection_type: 'activity_id_origin_mismatch',
        activity_type: input.type,
        actor_uri: carriesFlag(input.message) ? flagActorLogUri(actorUri) : actorUri,
        actor_domain: hostOf(actorUri),
        calendar_id: input.calendarId,
        reason: 'activity id is not on the origin that authenticated it',
        message_id: input.id,
        additional_context: { authSource: input.auth.source, verifiedOrigin: input.auth.origin },
      });
      throw new ActivityIdOriginMismatchError();
    }

    const [, created] = await ActivityPubInboxMessageEntity.findOrCreate({
      where: { calendar_id: input.calendarId, id: input.id },
      defaults: {
        id: input.id,
        calendar_id: input.calendarId,
        type: input.type,
        message_time: input.messageTime,
        message: input.message,
        auth_source: input.auth.source,
        auth_origin: input.auth.origin,
      },
    });
    return { created };
  }

  /**
   * Live inbox entry point: persist a message AND emit `inboxMessageAdded` so
   * the inbox subscription drains it immediately. Used by the signed-POST HTTP
   * path. Rate limiting, HTTP signature auth, and blocked-instance checks are
   * handled upstream: see inbox POST middleware in api/v1/server.ts and
   * InboxService.processInboxMessage() for block-list filtering.
   *
   * `message_time` is taken from `message.published` verbatim — the live path
   * trusts the timestamp on a signature-verified activity. For untrusted pull
   * ingest that needs timestamp clamping and deferred draining, use
   * {@link enqueueInboxRow} instead.
   *
   * The `auth` context records how this row was admitted (DEC-013). Callers
   * must always supply it — there is no default — so future callers cannot
   * accidentally elide the trust signal.
   *
   * @param calendar
   * @param message
   * @param auth Authentication context (auth_source + verified origin).
   * @returns null
   * @throws ActivityIdOriginMismatchError when the activity id is not on the
   *   verified origin (see {@link writeInboxRow}); nothing is written or emitted.
   */
  async addToInbox(
    calendar: Calendar,
    message: ActivityPubActivity,
    auth: InboxAuthContext,
  ): Promise<null> {
    let foundCalendar = await this.calendarService.getCalendar(calendar.id);

    if ( foundCalendar === null ) {
      throw new Error('Account not found');
    }

    await this.writeInboxRow({
      calendarId: calendar.id,
      id: message.id,
      type: message.type,
      messageTime: message.published as Date,
      message: message,
      auth,
    });

    this.eventBus.emit('inboxMessageAdded', { calendar_id: calendar.id, id: message.id });

    return null;
  }

  /**
   * Deferred inbox entry point: persist a row WITHOUT emitting
   * `inboxMessageAdded`. The caller does not drain: the row waits for the web
   * process's inbox drain, which dispatches in chronological `message_time`
   * order with the domain handlers installed. Used by the follow-backfill
   * worker, which buffers an entire outbox crawl and writes it oldest first
   * rather than one row per arrival.
   *
   * `messageTime` is supplied already resolved (e.g. clamped through
   * `clampMessageTime` for untrusted outbox-pull timestamps): this path does
   * not touch a clock, so callers retain control over time policy and test
   * determinism.
   *
   * @param input Resolved row fields including auth context.
   * @returns `{ created }` — true when a new row was inserted, false on an
   *   idempotent no-op against this calendar's existing row for the id.
   */
  async enqueueInboxRow(input: InboxRowInput): Promise<{ created: boolean }> {
    return this.writeInboxRow(input);
  }

  /**
   * Retrieve paginated outbox messages for a calendar.
   *
   * Serves the calendar's own public activities (DEC-024): rows marked
   * `is_public`, of a public activity type (Create, Announce, Update,
   * Delete), that have been processed and whose processing did not fail —
   * whatever their delivery outcome, so a `partial:` row is served — minus
   * any Announce this calendar has since undone, which a peer backfilling the
   * outbox would otherwise show as a repost the calendar withdrew.
   *
   * An `error:` status means processing threw and `bad message type` means the
   * type is unknown; neither row was published. A `skipped:` row was retracted or replaced
   * before the drain delivered it, so it stays unpublished too; the Delete or
   * Undo that retracted it is served. An unprocessed row has not
   * been validated yet. Every writer sets `processed_status` together with
   * `processed_time`, so a processed row with no status does not occur.
   *
   * @param calendarId - The calendar ID to query
   * @param cursor - Optional ISO 8601 timestamp cursor for paging (exclusive upper bound)
   * @param limit - Page size (default 20)
   * @returns Object with items array and totalItems count
   */
  async readOutbox(calendarId: string, cursor?: Date, limit: number = OUTBOX_PAGE_SIZE): Promise<{ items: ActivityPubOutboxMessageEntity[], totalItems: number }> {
    const baseWhere = servedOutboxWhere(calendarId);

    const pageWhere: Record<string, any> = { ...baseWhere };
    if (cursor) {
      pageWhere.message_time = { [Op.lt]: cursor };
    }

    const [items, totalItems] = await Promise.all([
      ActivityPubOutboxMessageEntity.findAll({
        where: pageWhere,
        order: [['message_time', 'DESC']],
        limit,
      }),
      ActivityPubOutboxMessageEntity.count({ where: baseWhere }),
    ]);

    return { items, totalItems };
  }

  /**
   * Whether this calendar published a public Delete for an object IRI.
   *
   * An existence probe for the object routes to tell a deleted object (410)
   * from one that never existed (404). It reads the stored Delete by its
   * deterministic id (`{objectUrl}/delete`) and returns a boolean; row content
   * never leaves this method. It deliberately skips the served-set filter
   * (`servedOutboxWhere`): `processed_time` is only written after delivery to
   * every recipient finishes, and a peer that re-fetches on receiving the
   * Delete must already see 410. A Delete marked `error:` still describes an
   * object that is gone locally. `is_public` and `calendar_id` keep another
   * calendar's, or a user actor's, Delete out of the answer (DEC-024).
   *
   * @param calendar - The calendar whose path the IRI was requested under
   * @param objectUrl - The full object IRI (event or Note)
   * @returns True when the calendar holds a public Delete for that IRI
   */
  async isObjectDeleted(calendar: Calendar, objectUrl: string): Promise<boolean> {
    const row = await ActivityPubOutboxMessageEntity.findOne({
      attributes: ['id'],
      where: {
        id: objectUrl + '/delete',
        type: 'Delete',
        calendar_id: calendar.id,
        is_public: true,
      },
    });
    return row !== null;
  }

  /**
   * Looks up the ActivityPub actor URI a given event is attributed to.
   * Returns the attributed_to field from the EventObjectEntity: for a local
   * event, the owning local calendar actor; for a remote event, the actor the
   * object's author claims, which depends on the ingest path (see the
   * EventObjectEntity class comment). The value may be peer-supplied and
   * unverified, so it is not a verified identity.
   *
   * @param eventId - The local event UUID
   * @returns The actor URI string, or null if no AP identity exists for this event
   */
  async getEventSourceActorUri(eventId: string): Promise<string | null> {
    const eventObject = await EventObjectEntity.findOne({ where: { event_id: eventId } });
    return eventObject?.attributed_to ?? null;
  }

  /**
   * Batch-resolves the source actor for a set of event IDs.
   *
   * Two indexed batch queries, never a per-event lookup: this serves public
   * list endpoints that render N remote events in a single page, so anything
   * per-event here is an N+1 on an anonymous page render. The page URL is read
   * from the local `calendar_actor` cache — **no network fetch happens on this
   * path**, by design (see {@link EventSourceActor}).
   *
   * @param eventIds - Array of event UUIDs to look up
   * @returns Map from event ID to its source actor URI and cached page URL
   */
  async getEventSourceActors(eventIds: string[]): Promise<Map<string, EventSourceActor>> {
    if (eventIds.length === 0) {
      return new Map();
    }

    const eventObjects = await EventObjectEntity.findAll({
      where: { event_id: { [Op.in]: eventIds } },
    });

    const actorUris = [...new Set(
      eventObjects.map(obj => obj.attributed_to).filter((uri): uri is string => !!uri),
    )];
    const actors = actorUris.length === 0
      ? []
      : await CalendarActorEntity.findAll({
        where: { actor_uri: { [Op.in]: actorUris } },
        attributes: ['actor_uri', 'page_url'],
      });
    const pageUrlByActorUri = new Map(actors.map(actor => [actor.actor_uri, actor.page_url ?? null]));

    const result = new Map<string, EventSourceActor>();
    for (const obj of eventObjects) {
      if (obj.attributed_to) {
        result.set(obj.event_id, {
          actorUri: obj.attributed_to,
          pageUrl: pageUrlByActorUri.get(obj.attributed_to) ?? null,
        });
      }
    }
    return result;
  }

}
