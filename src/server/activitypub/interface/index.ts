import { EventEmitter } from 'events';
import { Transaction } from 'sequelize';
import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { Report } from '@/common/model/report';
import { CalendarEvent } from '@/common/model/events';
import { ActivityPubActivity } from '@/server/activitypub/model/base';
import { WebFingerResponse } from '@/server/activitypub/model/webfinger';
import { UserProfileResponse } from '@/server/activitypub/model/userprofile';
import { FollowingCalendar, FollowerCalendar, BlockedActor } from '@/common/model/follow';
import ActivityPubMemberService, { type BlockedActorListResult } from '@/server/activitypub/service/members';
import ActivityPubServerService, { EventSourceActor, InboxAuthContext, InboxRowInput } from '@/server/activitypub/service/server';
import UserActorService from '@/server/activitypub/service/user_actor';
import CalendarActorService from '@/server/activitypub/service/calendar_actor';
import ProcessInboxService, { type ProcessInboxMessagesOptions } from '../service/inbox';
import ProcessOutboxService, { type ProcessOutboxMessagesOptions } from '../service/outbox';
import FederationPublisher, {
  FederationEventInput,
  FederationRemoteUserActor,
} from '@/server/activitypub/service/federation_publisher';
import EventLifecyclePublisherService from '@/server/activitypub/service/event_lifecycle_publisher';
import { ActivityPubOutboxMessageEntity, ActivityPubInboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { CalendarActor } from '@/server/activitypub/entity/calendar_actor';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';

export type { BlockedActorListResult } from '@/server/activitypub/service/members';
export type { EventSourceActor, InboxAuthContext, InboxRowInput } from '@/server/activitypub/service/server';
import ModerationInterface from '@/server/moderation/interface';
import CreateActivity from '@/server/activitypub/model/action/create';
import UpdateActivity from '@/server/activitypub/model/action/update';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import FlagActivityBuilder from '@/server/activitypub/service/flag-activity-builder';

/** Unprocessed-row backlog for one direction of federation traffic. */
export interface UnprocessedActivityStats {
  direction: 'inbound' | 'outbound';
  count: number;
  /** When the longest-waiting row was stored; null when nothing is waiting. */
  oldestStoredAt: Date | null;
}

/**
 * Records the activities announcing a local event's creation, edit or
 * deletion inside the transaction that makes the change, so the two commit or
 * roll back together.
 *
 * Each method writes the outbox rows in `tx` and returns their ids in order,
 * or an empty list when the event does not belong to the calendar. Nothing is
 * delivered: after the commit, the ids go out as `outboxIds` on the lifecycle
 * event. A failed write rejects.
 *
 * The event is federated as passed in. For a create or an update it must carry
 * the status and audience the transaction leaves stored: read them in `tx`
 * under a row lock on the event that is held to commit, because a plain
 * re-read can go stale before the commit. A delete passes the event as it
 * stood before the delete.
 */
export interface EventLifecycleRecorder {
  recordEventCreated(calendar: Calendar, event: CalendarEvent, tx: Transaction): Promise<string[]>;
  recordEventUpdated(calendar: Calendar, event: CalendarEvent, tx: Transaction): Promise<string[]>;
  recordEventDeleted(calendar: Calendar, event: CalendarEvent, tx: Transaction): Promise<string[]>;
}

/**
 * Implementation of the ActivityPub internal API interface
 * Aggregates functionality from both member and server services
 */
export default class ActivityPubInterface implements EventLifecycleRecorder {
  private memberService: ActivityPubMemberService;
  private serverService: ActivityPubServerService;
  private userActorService: UserActorService;
  private calendarActorService: CalendarActorService;
  private inboxService: ProcessInboxService;
  private outboxService: ProcessOutboxService;
  private federationPublisher: FederationPublisher;
  private eventLifecyclePublisher: EventLifecyclePublisherService;
  private calendarInterface: CalendarInterface;

  constructor(
    eventBus: EventEmitter,
    calendarInterface: CalendarInterface,
    accountsInterface: AccountsInterface,
    moderationInterface?: ModerationInterface,
  ) {
    this.calendarInterface = calendarInterface;
    this.memberService = new ActivityPubMemberService(eventBus, calendarInterface);
    this.serverService = new ActivityPubServerService(eventBus, calendarInterface, accountsInterface);
    this.userActorService = new UserActorService(calendarInterface);
    this.calendarActorService = new CalendarActorService(calendarInterface);
    this.inboxService = new ProcessInboxService(eventBus, this.calendarInterface, moderationInterface);
    this.outboxService = new ProcessOutboxService(eventBus, this.inboxService, moderationInterface);
    this.federationPublisher = new FederationPublisher(eventBus, calendarInterface, this.outboxService);
    this.eventLifecyclePublisher = new EventLifecyclePublisherService(eventBus);
  }

  /**
   * See {@link EventLifecycleRecorder}. This and the two methods below also
   * take a null `tx`: each row then commits and is delivered at once. Only the
   * ActivityPub listeners' fallback passes it.
   */
  async recordEventCreated(calendar: Calendar, event: CalendarEvent, tx: Transaction | null): Promise<string[]> {
    return this.eventLifecyclePublisher.recordEventCreated(calendar, event, tx);
  }

  /** See {@link EventLifecycleRecorder}. */
  async recordEventUpdated(calendar: Calendar, event: CalendarEvent, tx: Transaction | null): Promise<string[]> {
    return this.eventLifecyclePublisher.recordEventUpdated(calendar, event, tx);
  }

  /** See {@link EventLifecycleRecorder}. */
  async recordEventDeleted(calendar: Calendar, event: CalendarEvent, tx: Transaction | null): Promise<string[]> {
    return this.eventLifecyclePublisher.recordEventDeleted(calendar, event, tx);
  }

  /**
   * Reports how many inbox and outbox rows are stored but not yet processed,
   * and when the oldest of each was stored. Read by the operational metrics
   * endpoint; counts only, never row content.
   *
   * @returns One entry per direction, inbound first
   */
  async getUnprocessedActivityStats(): Promise<UnprocessedActivityStats[]> {
    const [inbound, outbound] = await Promise.all([
      this.inboxService.getUnprocessedStats(),
      this.outboxService.getUnprocessedStats(),
    ]);

    return [
      { direction: 'inbound', ...inbound },
      { direction: 'outbound', ...outbound },
    ];
  }

  async actorUrl(calendar: Calendar): Promise<string> {
    return this.memberService.actorUrl(calendar);
  }

  async followCalendar(
    account: Account,
    calendar: Calendar,
    orgIdentifier: string,
    autoRepostOriginals: boolean = false,
    autoRepostReposts: boolean = false,
  ): Promise<void> {
    return this.memberService.followCalendar(account, calendar, orgIdentifier, autoRepostOriginals, autoRepostReposts);
  }

  async unfollowCalendar(account: Account, calendar: Calendar, orgIdentifier: string): Promise<void> {
    return this.memberService.unfollowCalendar(account, calendar, orgIdentifier);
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
    return this.memberService.unfollowCalendarById(account, calendar, followId);
  }

  /**
   * Share (repost) an event to a calendar.
   *
   * @param account The account performing the sharing
   * @param calendar The calendar to share to
   * @param eventUrl The ActivityPub URL of the event to share
   * @param autoPosted Whether this share was created automatically by the auto-post system
   * @param categoryIds Optional local category IDs to assign to the shared event
   */
  async shareEvent(
    account: Account,
    calendar: Calendar,
    eventUrl: string,
    autoPosted: boolean = false,
    categoryIds?: string[],
  ): Promise<void> {
    return this.memberService.shareEvent(account, calendar, eventUrl, autoPosted, categoryIds);
  }

  async unshareEvent(account: Account, calendar: Calendar, eventUrl: string): Promise<void> {
    return this.memberService.unshareEvent(account, calendar, eventUrl);
  }

  /**
   * AP-internal transport primitive: enqueues a pre-built ActivityPub activity
   * onto a calendar's outbox so the worker signs it and fans it out to every
   * configured recipient asynchronously.
   *
   * **Non-AP callers should NOT use this method.** Use the typed publish/send
   * methods instead, which own activity construction inside the AP domain:
   *   - `publishEventCreate` / `publishEventUpdate` / `publishEventDelete`
   *     for event lifecycle activities.
   *   - `sendEditorInvite` for Add(remoteUserActor) editor invites.
   *
   * This method remains exposed because AP-internal services (members service
   * for follow/unfollow/share/unshare, inbox forwarding for announce/accept)
   * legitimately enqueue activities they have already constructed.
   *
   * @param calendar The calendar that owns the outbox.
   * @param message The activity to enqueue for delivery.
   */
  async addToOutbox(calendar: Calendar, message: ActivityPubActivity): Promise<void> {
    return this.memberService.addToOutbox(calendar, message);
  }

  /**
   * AP-internal transport primitive: escape hatch for synchronous signed
   * federation delivery. Used when the AP domain needs to read the remote
   * response body (currently only Create(Event) delivery qualifies, because
   * the local CalendarEvent model is built from the remote echo).
   *
   * **Non-AP callers should NOT use this method.** Use `publishEventCreate`
   * instead — it owns activity construction, signing-actor resolution, and
   * the synchronous response handling inside the AP domain.
   *
   * The signing actor URI must equal `activity.actor` so the keyId is valid
   * at the receiver. The activity is JSON-stringified once and the same
   * bytes are used for both the SHA-256 Digest header and the HTTP body.
   *
   * Errors:
   *   - Network / TLS / timeout / signing failure  -> throws FederationDeliveryError
   *   - Non-2xx HTTP response                       -> resolves with `{ status, data: null }`
   *   - 202 Accepted with empty body                -> resolves with `{ status: 202, data: null }`
   *   - 2xx with body                               -> resolves with `{ status, data: <parsed JSON> }`
   *
   * Callers MUST guard `data?.id` (or whatever response field they consume).
   *
   * @param signingActorUri The actor URI used to sign the request. Must equal `activity.actor`.
   * @param activity The ActivityPub activity to deliver.
   * @param inboxUrl The remote inbox URL to POST to.
   */
  async deliverActivitySigned(
    signingActorUri: string,
    activity: Record<string, any>,
    inboxUrl: string,
  ): Promise<{ status: number; data: any }> {
    return this.outboxService.deliverActivitySigned(signingActorUri, activity, inboxUrl);
  }

  /**
   * Publishes a Create(Event) activity to a remote calendar synchronously.
   * The AP domain owns activity construction, signing-actor resolution, and
   * remote response handling; the caller passes typed domain inputs and
   * receives the local CalendarEvent built from the remote echo.
   *
   * Use this when creating an event on a remote (federated) calendar. Errors
   * are mapped to `InsufficientCalendarPermissionsError` on 403 from the
   * remote inbox; other non-2xx responses surface as a generic Error.
   *
   * @param account The local account creating the event.
   * @param event The event input (eventId + raw eventParams).
   * @param remoteCalendarActor The remote calendar's CalendarActor.
   * @returns The created CalendarEvent (from remote response).
   */
  async publishEventCreate(
    account: Account,
    event: FederationEventInput,
    remoteCalendarActor: CalendarActor,
  ): Promise<CalendarEvent> {
    return this.federationPublisher.publishEventCreate(account, event, remoteCalendarActor);
  }

  /**
   * Publishes an Update(Event) activity to a remote calendar via the outbox
   * (fire-and-forget). The AP domain owns activity construction and outbox
   * anchor resolution; the caller passes typed domain inputs.
   *
   * @param account The local account updating the event.
   * @param event The event input (eventId + raw eventParams).
   * @param remoteCalendarActor The remote calendar's CalendarActor.
   */
  async publishEventUpdate(
    account: Account,
    event: FederationEventInput,
    remoteCalendarActor: CalendarActor,
  ): Promise<void> {
    return this.federationPublisher.publishEventUpdate(account, event, remoteCalendarActor);
  }

  /**
   * Publishes a Delete(Tombstone) activity to a remote calendar via the
   * outbox (fire-and-forget). The AP domain owns activity construction and
   * outbox anchor resolution; the caller passes the local event id.
   *
   * @param account The local account deleting the event.
   * @param eventId The local event id to delete.
   * @param remoteCalendarActor The remote calendar's CalendarActor.
   */
  async publishEventDelete(
    account: Account,
    eventId: string,
    remoteCalendarActor: CalendarActor,
  ): Promise<void> {
    return this.federationPublisher.publishEventDelete(account, eventId, remoteCalendarActor);
  }

  /**
   * Sends an Add(remoteUserActor) editor-invite activity from a local
   * calendar to a remote user actor via the outbox (fire-and-forget). The
   * activity is signed by the calendar actor (per pv-dyyw signing table)
   * and anchored on the calendar's own outbox.
   *
   * @param calendar The local calendar inviting the editor.
   * @param remoteUserActor The remote user actor being invited.
   */
  async sendEditorInvite(
    calendar: Calendar,
    remoteUserActor: FederationRemoteUserActor,
  ): Promise<void> {
    return this.federationPublisher.sendEditorInvite(calendar, remoteUserActor);
  }

  /**
   * Sends a Remove(remoteUserActor) editor-revoke activity from a local
   * calendar to a remote user actor via the outbox (fire-and-forget). The
   * activity is signed by the calendar actor (per pv-dyyw signing table)
   * and anchored on the calendar's own outbox. Symmetric with
   * `sendEditorInvite`: Add/Remove is the AS2 §8.13 pair for
   * collection-membership management.
   *
   * @param calendar The local calendar revoking the editor.
   * @param remoteUserActorUri The remote user actor URI whose editor
   *   access is being revoked.
   */
  async sendEditorRevoke(
    calendar: Calendar,
    remoteUserActorUri: string,
  ): Promise<void> {
    return this.federationPublisher.sendEditorRevoke(calendar, remoteUserActorUri);
  }

  /**
   * Publishes a moderation report across a federation boundary as a `Flag`
   * activity, from a local calendar's outbox.
   *
   * The moderation domain passes its own `Report` and the event it is about;
   * this method owns the translation into ActivityPub. Nothing AP-shaped
   * crosses the interface in either direction: the caller neither builds the
   * activity nor sees it, and gets back only the IRI the Flag went out under,
   * which is what the report row records as `forwarded_report_id`.
   *
   * @param calendar The local calendar signing and anchoring the Flag. Its
   *   actor URI becomes the Flag's `actor`, so the HTTP-Signature `keyId`
   *   matches the activity actor.
   * @param report The report being forwarded.
   * @param event The event the report is about.
   * @param recipientActorUri The actor the Flag is addressed to.
   * @returns The IRI minted for the published Flag.
   */
  async publishFlag(
    calendar: Calendar,
    report: Report,
    event: CalendarEvent,
    recipientActorUri: string,
  ): Promise<string> {
    const activity = new FlagActivityBuilder().build(
      report,
      event,
      await this.actorUrl(calendar),
      recipientActorUri,
    );
    await this.memberService.addToOutbox(calendar, activity);
    return activity.id;
  }

  async addToInbox(calendar: Calendar, message: ActivityPubActivity, auth: InboxAuthContext): Promise<null> {
    return this.serverService.addToInbox(calendar, message, auth);
  }

  /**
   * Deferred inbox write that does NOT emit `inboxMessageAdded`. The caller
   * does not drain: the row waits for the web process's inbox drain, which
   * runs with the domain handlers installed. See
   * {@link ActivityPubServerService.enqueueInboxRow}.
   */
  async enqueueInboxRow(input: InboxRowInput): Promise<{ created: boolean }> {
    return this.serverService.enqueueInboxRow(input);
  }

  async readOutbox(calendarId: string, cursor?: Date, limit?: number): Promise<{ items: ActivityPubOutboxMessageEntity[], totalItems: number }> {
    return this.serverService.readOutbox(calendarId, cursor, limit);
  }

  async isObjectDeleted(calendar: Calendar, objectUrl: string): Promise<boolean> {
    return this.serverService.isObjectDeleted(calendar, objectUrl);
  }

  parseWebFingerResource(resource: string): { type: 'user' | 'calendar' | 'unknown'; name: string; domain: string } {
    return this.serverService.parseWebFingerResource(resource);
  }

  async lookupWebFinger(urlName: string, domain: string, type: 'user' | 'calendar'): Promise<WebFingerResponse | null> {
    return this.serverService.lookupWebFinger(urlName, domain, type);
  }

  async lookupUserProfile(calendarName: string): Promise<UserProfileResponse | null> {
    return this.serverService.lookupUserProfile(calendarName);
  }

  async addFollower(calendarActorId: string, localCalendar: Calendar, followActivityId: string): Promise<void> {
    return this.serverService.addFollower(calendarActorId, localCalendar, followActivityId);
  }

  async removeFollower(calendarActorId: string, localCalendar: Calendar): Promise<void> {
    return this.serverService.removeFollower(calendarActorId, localCalendar);
  }

  async getFeed(calendar: Calendar, page?: number, pageSize?: number): Promise<Record<string, any>[]> {
    return this.memberService.getFeed(calendar, page, pageSize);
  }

  async getFollowing(calendar: Calendar): Promise<FollowingCalendar[]> {
    return this.memberService.getFollowing(calendar);
  }

  async getFollowers(calendar: Calendar): Promise<FollowerCalendar[]> {
    return this.memberService.getFollowers(calendar);
  }

  /**
   * Removes a follower of a calendar and refuses its later Follows.
   *
   * @param account - The account blocking the follower
   * @param calendar - The followed calendar
   * @param followerId - Id of the follower relationship
   * @returns The block, and whether this call created it
   * @throws {InsufficientCalendarPermissionsError} If the account may not modify the calendar
   * @throws {FollowRelationshipNotFoundError} If the calendar has no such follower
   */
  async blockFollower(
    account: Account,
    calendar: Calendar,
    followerId: string,
  ): Promise<{ blockedActor: BlockedActor; created: boolean }> {
    return this.memberService.blockFollower(account, calendar, followerId);
  }

  /**
   * Lists the actors a calendar has blocked, newest first. Instance-wide
   * blocks are not included.
   *
   * @param account - The account asking
   * @param calendar - The calendar whose blocks to list
   * @param page - Page number, from 1
   * @param pageSize - Blocks per page, at most 100
   * @throws {InsufficientCalendarPermissionsError} If the account may not modify the calendar
   */
  async listBlockedFollowers(
    account: Account,
    calendar: Calendar,
    page?: number,
    pageSize?: number,
  ): Promise<BlockedActorListResult> {
    return this.memberService.listBlockedFollowers(account, calendar, page, pageSize);
  }

  /**
   * Lifts a calendar's block of an actor. The actor has to follow again.
   *
   * @param account - The account lifting the block
   * @param calendar - The calendar that blocked the actor
   * @param blockId - Id of the block
   * @throws {InsufficientCalendarPermissionsError} If the account may not modify the calendar
   * @throws {BlockedActorNotFoundError} If the calendar has no such block
   */
  async unblockFollower(account: Account, calendar: Calendar, blockId: string): Promise<void> {
    return this.memberService.unblockFollower(account, calendar, blockId);
  }

  /**
   * Keeps an actor from following any calendar on this instance, and ends every
   * follow it has here. The caller must be an administrator; this does not check it.
   *
   * @param actor - The actor's URI, or a calendar's name@domain handle
   * @returns The block, and whether this call created it
   * @throws {InvalidRemoteCalendarIdentifierError} If the input names no actor that can be blocked
   * @throws {RemoteCalendarNotFoundError} If the handle names no calendar
   * @throws {RemoteDomainUnreachableError} If the handle's domain cannot be reached
   * @throws {ActivityPubNotSupportedError} If the handle has no ActivityPub actor
   * @throws {RemoteProfileFetchError} If looking up the handle fails otherwise
   */
  async blockActorInstanceWide(actor: string): Promise<{ blockedActor: BlockedActor; created: boolean }> {
    return this.memberService.blockActorInstanceWide(actor);
  }

  /**
   * Lists the actors blocked instance-wide, newest first. The caller must be an
   * administrator; this does not check it.
   *
   * @param page - Page number, from 1
   * @param pageSize - Blocks per page, at most 100
   */
  async listInstanceBlockedActors(page?: number, pageSize?: number): Promise<BlockedActorListResult> {
    return this.memberService.listInstanceBlockedActors(page, pageSize);
  }

  /**
   * Lifts an instance-wide block. A calendar's own block of the actor stays.
   * The caller must be an administrator; this does not check it.
   *
   * @param blockId - Id of the block
   * @throws {BlockedActorNotFoundError} If there is no such instance-wide block
   */
  async unblockActorInstanceWide(blockId: string): Promise<void> {
    return this.memberService.unblockActorInstanceWide(blockId);
  }

  async updateFollowPolicy(
    calendar: Calendar,
    followId: string,
    autoRepostOriginals: boolean,
    autoRepostReposts: boolean,
    autoRepostNotOpen?: boolean,
  ): Promise<void> {
    return this.memberService.updateFollowPolicy(calendar, followId, autoRepostOriginals, autoRepostReposts, autoRepostNotOpen);
  }

  async lookupRemoteCalendar(identifier: string): Promise<{
    name: string;
    description?: string;
    domain: string;
    actorUrl: string;
    pageUrl?: string | null;
    calendarId?: string;
  }> {
    return this.memberService.lookupRemoteCalendar(identifier);
  }

  isValidDomain(domain: string): boolean {
    return ActivityPubMemberService.isValidDomain(domain);
  }

  isValidUsername(username: string): boolean {
    return ActivityPubMemberService.isValidUsername(username);
  }

  isValidOrgIdentifier(identifier: string): boolean {
    return ActivityPubMemberService.isValidOrgIdentifier(identifier);
  }

  async processOutboxMessage(message: ActivityPubOutboxMessageEntity): Promise<void> {
    await this.outboxService.processOutboxMessage(message);
  }

  /**
   * Drains the outbox (DEC-024 rule 6). Web process only: delivery runs local
   * dispatch, which needs every domain's handlers, so the worker's bare
   * `ActivityPubInterface` must never call this.
   *
   * @param options.skipNewerThanMs - Leave rows newer than this many ms
   * @returns {Promise<void>}
   */
  async processOutboxMessages(options: ProcessOutboxMessagesOptions = {}): Promise<void> {
    return this.outboxService.processOutboxMessages(options);
  }

  /**
   * Marks an outbox row whose processing threw as `error:`, bounded for the
   * `processed_status` column. The live `outboxMessageAdded` handler and the
   * drain share this one write.
   *
   * @param message - The outbox row whose processing threw
   * @param error - What it threw
   * @returns {Promise<void>}
   */
  async markOutboxMessageFailed(message: ActivityPubOutboxMessageEntity, error: unknown): Promise<void> {
    return this.outboxService.markOutboxMessageFailed(message, error);
  }

  /**
   * Catches a local calendar up on a calendar on this instance it just
   * followed, by replaying the followed calendar's served outbox to it.
   * Web process only, like the outbox drain: it runs local dispatch.
   *
   * @param followerCalendarId - The local calendar that sent the Follow
   * @param followedCalendarId - The local calendar it followed
   * @returns {Promise<void>}
   */
  async catchUpLocalFollower(followerCalendarId: string, followedCalendarId: string): Promise<void> {
    return this.outboxService.catchUpLocalFollower(followerCalendarId, followedCalendarId);
  }

  async processInboxMessage(message: ActivityPubInboxMessageEntity): Promise<void> {
    await this.inboxService.processInboxMessage(message);
  }

  /**
   * Drains the inbox by processing all unprocessed messages in chronological
   * order (`message_time`, then `createdAt`, over `processed_time: null`).
   * Called by the web process's inbox drain (`ActivityPubDomain.startInboxDrain`):
   * once at startup with `skipNewerThanMs: 0`, taking only rows written before
   * the drain began, and on each interval
   * tick with `skipNewerThanMs`, leaving fresh rows to live dispatch.
   *
   * `skipNewerThanMs` leaves rows written within that many milliseconds
   * unprocessed; omit it to drain every unprocessed row.
   *
   * @param options.skipNewerThanMs - Minimum age of a row's write, in ms
   * @returns {Promise<void>}
   */
  async processInboxMessages(options: ProcessInboxMessagesOptions = {}): Promise<void> {
    return this.inboxService.processInboxMessages(options);
  }

  /**
   * Deletes processed inbox messages older than the configured retention period.
   * Delegates to the inbox service cleanup method.
   *
   * @param retentionDays - Number of days to retain processed messages (defaults to config value)
   * @param batchSize - Maximum number of messages to delete per run (defaults to config value)
   * @returns Number of messages deleted
   */
  async cleanupProcessedInboxMessages(retentionDays?: number, batchSize?: number): Promise<number> {
    return this.inboxService.cleanupProcessedInboxMessages(retentionDays, batchSize);
  }

  /**
   * Checks if an actor URI is a Person actor (vs calendar actor)
   */
  isPersonActorUri(actorUri: string): boolean {
    return actorUri.includes('/users/');
  }

  /**
   * Process a Person actor activity synchronously
   * Used for cross-instance editor operations where immediate response is needed
   */
  async processPersonActorActivity(
    calendar: Calendar,
    activity: CreateActivity | UpdateActivity | DeleteActivity,
  ): Promise<CalendarEvent | null> {
    return this.inboxService.processPersonActorActivity(calendar, activity);
  }

  /**
   * Invalidates the authorization cache entry for a specific calendar and actor.
   * Should be called when editor membership changes to ensure immediate effect.
   *
   * @param calendarId - The calendar ID
   * @param actorUri - The Person actor URI
   */
  invalidateAuthorizationCache(calendarId: string, actorUri: string): void {
    this.inboxService.invalidateAuthorizationCache(calendarId, actorUri);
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
    return this.serverService.getEventSourceActorUri(eventId);
  }

  /**
   * Finds the CalendarActor for a given calendar ID.
   * Checks remote_calendar_id first (for remote calendars whose UUID was sent
   * in an Add activity), then falls back to calendar_id (for local actors).
   *
   * @param calendarId - The calendar UUID to look up
   * @returns The CalendarActor model, or null if not found
   */
  async findCalendarActorByCalendarId(calendarId: string): Promise<CalendarActor | null> {
    return this.calendarActorService.findCalendarActorByCalendarId(calendarId);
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
    return this.memberService.getSharedEventStatusMap(calendarId);
  }

  /**
   * Gets the IDs of all calendars that have shared (reposted) a given event.
   *
   * @param eventId - The event UUID
   * @returns Array of calendar ID strings
   */
  async getCalendarIdsForSharedEvent(eventId: string): Promise<string[]> {
    return this.memberService.getCalendarIdsForSharedEvent(eventId);
  }

  /**
   * Gets the ActivityPub actor URI for a user account.
   *
   * @param accountId - The account UUID
   * @returns The actor URI string, or null if no user actor exists
   */
  async getUserActorUri(accountId: string): Promise<string | null> {
    const userActor = await this.userActorService.getActorByAccountId(accountId);
    return userActor?.actorUri ?? null;
  }

  /**
   * Finds a user actor by its ActivityPub URI.
   *
   * @param actorUri - The ActivityPub actor URI to look up
   * @returns Plain object with id and actorUri, or null if not found
   */
  async findUserActorByUri(actorUri: string): Promise<{ id: string; actorUri: string } | null> {
    const userActor = await this.userActorService.getActorByUri(actorUri);
    if (!userActor) {
      return null;
    }
    return { id: userActor.id, actorUri: userActor.actorUri };
  }

  /**
   * Finds or creates a remote user actor entity.
   * Used when processing federation activities from remote Person actors.
   *
   * @param actorUri - The remote actor's ActivityPub URI
   * @param preferredUsername - The remote actor's preferred username
   * @param domain - The remote actor's domain
   * @param publicKey - Optional public key for HTTP signature verification
   * @returns Object with the actor's id
   */
  async findOrCreateRemoteUserActor(
    actorUri: string,
    preferredUsername: string,
    domain: string,
    publicKey?: string,
  ): Promise<{ id: string }> {
    const userActor = await this.userActorService.findOrCreateRemoteActor(actorUri, preferredUsername, domain, publicKey);
    return { id: userActor.id };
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
    return this.memberService.getActorInFollowing(calendarId, actorId);
  }

  /**
   * The events a calendar auto-reposted that the given followed calendar
   * authored, each with the source categories recorded when it arrived
   * (empty when none were recorded).
   *
   * @param calendarId - The local calendar that auto-reposted
   * @param sourceActorId - The CalendarActor entity ID of the followed calendar
   */
  async listAutoRepostedOriginals(calendarId: string, sourceActorId: string): Promise<{ eventId: string; sourceCategories: { id: string }[] }[]> {
    return this.memberService.listAutoRepostedOriginals(calendarId, sourceActorId);
  }

  /**
   * Batch-resolves the source actor for a set of event IDs — the
   * `attributed_to` actor URI plus the peer's cached public page URL.
   *
   * This is the only door the calendar domain has onto a remote peer's page
   * URL (DEC-003). It reads the local cache and never fetches; see
   * {@link EventSourceActor}.
   *
   * @param eventIds - Array of event UUIDs to look up
   * @returns Map from event ID to its source actor URI and cached page URL
   */
  async getEventSourceActors(eventIds: string[]): Promise<Map<string, EventSourceActor>> {
    return this.serverService.getEventSourceActors(eventIds);
  }
}
