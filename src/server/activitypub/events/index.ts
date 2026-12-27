import { EventEmitter } from 'events';
import config from 'config';
import pLimit from 'p-limit';

import { DomainEventHandlers } from '@/server/common/types/domain';
import {
  ActivityPubEventCreatedPayload,
  ActivityPubEventUpdatedPayload,
  ActivityPubEventDeletedPayload,
  AccountCreatedPayload,
  CalendarCreatedPayload,
  RemoteEditorRevokedPayload,
  ActivityPubFollowAcceptedPayload,
} from './types';
import ActivityPubInterface from '../interface';
import CreateActivity from '../model/action/create';
import UpdateActivity from '../model/action/update';
import DeleteActivity from '../model/action/delete';
import { ActivityPubActor } from '../model/base';
import { EventObject } from '../model/object/event';
import { NoteObject } from '../model/object/note';
import { ActivityPubOutboxMessageEntity, ActivityPubInboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import UserActorService from '../service/user_actor';
import CalendarActorService from '../service/calendar_actor';
import CalendarInterface from '@/server/calendar/interface';
import HousekeepingInterface from '@/server/housekeeping/interface';
import {
  BACKFILL_RETRY_LIMIT,
  BACKFILL_RETRY_DELAY_SECONDS,
  BACKFILL_RETRY_BACKOFF,
  BACKFILL_EXPIRE_SECONDS,
} from '@/server/activitypub/service/backfill';
import { Account } from '@/common/model/account';
import { logError } from '@/server/common/helper/error-logger';
import { guardEventHandler, type HandlerOutcome } from '@/server/common/helper/guard-event-handler';
import { Calendar } from '@/common/model/calendar';
import type { CalendarEvent } from '@/common/model/events';
import { createLogger } from '@/server/common/helper/logger';

const logger = createLogger('activitypub');

/**
 * Most event-lifecycle handlers (`eventCreated`, `eventUpdated`,
 * `eventDeleted`) allowed in flight at once on PostgreSQL.
 *
 * Each of these handlers opens database transactions, and a batch emission
 * (a multi-VEVENT ICS import fires one `eventCreated` per event from a single
 * `afterCommit`) would otherwise start them all at once and drain the
 * connection pool. The resource being protected is `database.pool.max` in
 * `config/default.yaml`; this value must stay well below it.
 *
 * It ceilings these three handlers only. Outbox delivery, inbox dispatch and
 * the other listeners installed here are not counted against it, so it is
 * not a connection reservation: those paths can still claim pool connections
 * alongside the handlers it admits.
 */
const MAX_CONCURRENT_EVENT_HANDLERS = 4;

/**
 * Queued lifecycle handlers at which one warning is logged. Reaching it means
 * emissions are outpacing dispatch; nothing is dropped. The warning fires as
 * the queue reaches this size, so a backlog that stays above it logs once.
 */
const EVENT_HANDLER_BACKLOG_WARN = 1000;

export default class ActivityPubEventHandlers implements DomainEventHandlers {
  private service: ActivityPubInterface;
  private userActorService: UserActorService;
  private calendarActorService: CalendarActorService;
  private housekeepingInterface: HousekeepingInterface;
  private calendarInterface: CalendarInterface;

  /**
   * @param housekeepingInterface Cross-domain handle used to publish
   *   background jobs (e.g. `activitypub:follow:backfill`) through the
   *   housekeeping-owned pg-boss queue.
   */
  constructor(
    service: ActivityPubInterface,
    calendarInterface: CalendarInterface,
    housekeepingInterface: HousekeepingInterface,
  ) {
    this.service = service;
    this.calendarInterface = calendarInterface;
    this.userActorService = new UserActorService(calendarInterface);
    this.calendarActorService = new CalendarActorService(calendarInterface);
    this.housekeepingInterface = housekeepingInterface;
  }

  /**
   * Whether to run domain-event handlers strictly one at a time.
   *
   * Every handler installed below opens its own DB transaction. On SQLite
   * (dev/test) the process holds a single shared connection that cannot BEGIN
   * a second transaction while one is open — "cannot start a transaction
   * within a transaction" — so every handler joins one serialized chain,
   * matching DEC-013's single chronological pipeline. PostgreSQL (production)
   * draws a separate pooled connection per transaction: there the
   * event-lifecycle handlers run concurrently up to
   * {@link MAX_CONCURRENT_EVENT_HANDLERS} so a batch emission cannot drain the
   * pool, and every other handler runs concurrently without a bound.
   */
  private readonly serializeDispatch: boolean =
    config.get<string>('database.dialect') === 'sqlite';

  /** Tail of the serialized-dispatch chain; only advanced when {@link serializeDispatch}. */
  private dispatchQueue: Promise<void> = Promise.resolve();

  /** Bounds the event-lifecycle handlers on PostgreSQL; unused on SQLite. */
  private readonly lifecycleLimit = pLimit(MAX_CONCURRENT_EVENT_HANDLERS);

  /**
   * Event-lifecycle handlers queued behind {@link MAX_CONCURRENT_EVENT_HANDLERS}
   * and not yet started. Always 0 on SQLite, where they wait on the serialized
   * chain instead.
   */
  get pendingDispatchCount(): number {
    return this.serializeDispatch ? 0 : this.lifecycleLimit.pendingCount;
  }

  /**
   * Adapt a domain-event handler for installation on the bus.
   *
   * On every dialect the handler runs through the shared
   * {@link guardEventHandler} so a failed background dispatch is logged rather
   * than surfacing as a process-killing unhandled rejection. On SQLite each
   * invocation joins {@link dispatchQueue} so no two handler transactions
   * overlap; on PostgreSQL invocations run concurrently.
   *
   * The listener returns this invocation's own {@link HandlerOutcome} and
   * never rejects. `emit` discards it; `invokeListeners` awaits it to count
   * failures for the operation that emitted the event. On SQLite that is the
   * handler's own link in {@link dispatchQueue}, never the queue tail, so a
   * handler queued later cannot change the outcome reported for this one.
   *
   * Nothing running inside any limiter slot — a link in {@link dispatchQueue}
   * or a {@link lifecycleLimit} slot — may await another listener's promise:
   * that listener may be queued behind the slot doing the waiting, and the two
   * would deadlock. Only `invokeListeners` awaits listener promises, and it
   * runs outside any slot. `src/server/test/activitypub-listener-await.test.ts`
   * enforces this.
   *
   * `lifecycleLimit.clearQueue()` drops queued invocations without settling
   * them, so each cleared listener promise stays pending forever and anything
   * awaiting it (a tallied emission) only resolves at the tally deadline. It is
   * therefore test-only and must not be called from production code.
   */
  private serialize<T>(handler: (payload: T) => Promise<void> | void): (payload: T) => Promise<HandlerOutcome> {
    const run = guardEventHandler(handler, '[ActivityPub] Domain-event handler failed');

    if (!this.serializeDispatch) {
      return run;
    }
    return (payload: T): Promise<HandlerOutcome> => {
      const link = this.dispatchQueue.then(() => run(payload));
      this.dispatchQueue = link.then(() => {});
      return link;
    };
  }

  /**
   * {@link serialize} for the event-lifecycle handlers. On SQLite it is
   * exactly {@link serialize}. On PostgreSQL the guarded handler runs through
   * {@link lifecycleLimit}, so at most {@link MAX_CONCURRENT_EVENT_HANDLERS}
   * are in flight; the rest queue in emission order. The guard always
   * resolves, so a failing handler frees its slot. The listener returns the
   * limiter's promise for this invocation, which resolves the handler's
   * {@link HandlerOutcome}; the no-await rule in {@link serialize} applies.
   */
  private serializeLifecycle<T>(handler: (payload: T) => Promise<void>): (payload: T) => Promise<HandlerOutcome> {
    if (this.serializeDispatch) {
      return this.serialize(handler);
    }
    const run = guardEventHandler(handler, '[ActivityPub] Domain-event handler failed');

    return (payload: T): Promise<HandlerOutcome> => {
      const outcome = this.lifecycleLimit(() => run(payload));
      const pendingCount = this.lifecycleLimit.pendingCount;
      if (pendingCount === EVENT_HANDLER_BACKLOG_WARN) {
        logger.warn({ pendingCount }, '[ActivityPub] Event-lifecycle handler backlog reached warning threshold');
      }
      return outcome;
    };
  }

  /**
   * Run `task` on the dispatch path the installed handlers use, for work that
   * is not a bus event (the web process's inbox drain).
   *
   * On SQLite the task joins {@link dispatchQueue}: it starts after every
   * handler already queued and holds back every handler queued after it, so
   * its transactions never overlap theirs. On PostgreSQL it runs at once. A
   * rejection reaches the caller and does not stall the chain.
   */
  runSerialized(task: () => Promise<void>): Promise<void> {
    if (!this.serializeDispatch) {
      return task();
    }
    const run = this.dispatchQueue.then(task);
    this.dispatchQueue = run.catch(() => {});
    return run;
  }

  install(eventBus: EventEmitter): void {
    eventBus.on('eventCreated', this.serializeLifecycle(this.handleEventCreated.bind(this)));
    eventBus.on('eventUpdated', this.serializeLifecycle(this.handleEventUpdated.bind(this)));
    eventBus.on('eventDeleted', this.serializeLifecycle(this.handleEventDeleted.bind(this)));
    eventBus.on('outboxMessageAdded', this.serialize(this.processOutboxMessage.bind(this)));
    // No limiter or queue goes ahead of live inbox dispatch: DEC-013's inbox
    // drain leaves rows under 10 seconds old (INBOX_DRAIN_SKIP_NEWER_THAN_MS)
    // to this handler, a window that assumes a live POST is dispatched as it
    // arrives.
    eventBus.on('inboxMessageAdded', this.serialize(this.processInboxMessage.bind(this)));
    eventBus.on('account.created', this.serialize(this.handleAccountCreated.bind(this)));
    eventBus.on('calendar.created', this.serialize(this.handleCalendarCreated.bind(this)));
    eventBus.on('remoteEditorRevoked', this.serialize(this.handleRemoteEditorRevoked.bind(this)));
    eventBus.on('activitypub:follow:accepted', this.serialize(this.handleFollowAccepted.bind(this)));
  }

  /**
   * The stored status and audience of the event a Create or Update handler is
   * about to federate, or null when the event has been deleted since it was
   * emitted.
   *
   * The payload's copy can be older than the row. An edit emits the event as
   * it read it before its transaction, so a cancel or an audience change
   * committed meanwhile is missing from it; and on PostgreSQL the handler can
   * wait behind {@link MAX_CONCURRENT_EVENT_HANDLERS} for the length of a
   * backlog.
   *
   * The read and the outbox writes that follow are not atomic: a delete or
   * cancel committed between them still lets one older Create or Update
   * through.
   */
  private async currentState(eventId: string): Promise<Pick<CalendarEvent, 'status' | 'audience'> | null> {
    const state = await this.calendarInterface.getStoredEventState(eventId);
    if (state === null) {
      logger.debug({ eventId }, '[ActivityPub] Event deleted before its lifecycle handler ran; not federating');
    }
    return state;
  }

  /**
   * Dispatch an outbound Create(Event) for a locally-created event.
   * Returns early when payload.calendar is null/undefined, which indicates
   * the event originated from a remote instance (incoming AP Create routed
   * via EventService.addRemoteEvent). Without this guard, processing a
   * remote create would trigger an outbound Create back to federation,
   * creating a loop. Mirrors the handleEventUpdated guard. Also returns
   * without writing when the event was deleted before this handler ran
   * (see {@link currentState}).
   */
  private async handleEventCreated(payload: ActivityPubEventCreatedPayload): Promise<void> {
    if (!payload.calendar) {
      return;
    }
    const state = await this.currentState(payload.event.id);
    if (state === null) {
      return;
    }

    const actorUrl = await this.service.actorUrl(payload.calendar);
    const followersUrl = ActivityPubActor.followersUrl(payload.calendar);
    const eventUrl = EventObject.eventUrl(payload.calendar, payload.event);

    // Ensure the AP identity for this event exists before dispatching.
    // checkAndPerformAutoRepost() in the inbox pipeline relies on
    // EventObjectEntity.attributed_to for attribution and loop-guard checks.
    const [eventObject, created] = await EventObjectEntity.findOrCreate({
      where: { event_id: payload.event.id },
      defaults: {
        event_id: payload.event.id,
        ap_id: eventUrl,
        attributed_to: actorUrl,
      },
    });

    // SECURITY: If a row already existed (e.g., a remote Announce arrived
    // for this event ID before its local creation), verify the attribution
    // matches this calendar's actor URL. A mismatch is an integrity signal
    // that must not be silently accepted.
    if (!created && eventObject.attributed_to !== actorUrl) {
      logger.warn(
        {
          eventId: payload.event.id,
          expected: actorUrl,
          found: eventObject.attributed_to,
        },
        '[EVENT-CREATED] Pre-existing EventObjectEntity has unexpected attributed_to — not updating',
      );
    }

    // The outbox dispatcher fans out to both local and remote followers.
    // Local followers are routed in-process via ProcessInboxService.
    //
    // New local events federate as Create with the full embedded Event object
    // (deterministic id `{eventUrl}/create`), mirroring the Update(Event) shape
    // emitted by handleEventUpdated. Announce is reserved for reposts (sharing
    // another calendar's event) — see the auto-repost cascade in inbox.ts. Per
    // FEP-8a8e, event platforms (Mobilizon, Gancio) ingest events via Create,
    // so originals must be Create(Event), not a URL-only Announce.
    await this.service.addToOutbox(
      payload.calendar,
      new CreateActivity(
        actorUrl,
        new EventObject(payload.calendar, payload.event, state),
      ).addressForAudience(followersUrl, state.audience),
    );

    // Paired Create(Note) emission for Mastodon-class peers that ignore
    // Event-typed activities on profile timelines. The Note wraps the same
    // canonical event so the activity renders in Mastodon profile feeds.
    await this.service.addToOutbox(
      payload.calendar,
      new CreateActivity(
        actorUrl,
        new NoteObject(payload.calendar, payload.event, { audience: state.audience }),
      ).addressForAudience(followersUrl, state.audience),
    );
  }

  /**
   * Re-broadcast a local event update to federation followers.
   * Returns early when payload.calendar is null/undefined, which indicates
   * the event update originated from a remote instance (incoming AP Update).
   * Without this guard, processing a remote update would trigger an outbound
   * Update back to federation, creating an infinite loop. Also returns
   * without writing when the event was deleted before this handler ran
   * (see {@link currentState}).
   */
  private async handleEventUpdated(payload: ActivityPubEventUpdatedPayload): Promise<void> {
    if (!payload.calendar) {
      return;
    }
    const state = await this.currentState(payload.event.id);
    if (state === null) {
      return;
    }

    const actorUrl = await this.service.actorUrl(payload.calendar);
    const followersUrl = ActivityPubActor.followersUrl(payload.calendar);
    await this.service.addToOutbox(
      payload.calendar,
      new UpdateActivity(
        actorUrl,
        new EventObject(payload.calendar, payload.event, state),
      ).addressForAudience(followersUrl, state.audience),
    );

    // Paired Update(Note) emission so Mastodon-class peers see edits reflected
    // in profile timelines alongside the Pavillion-native Update(Event).
    await this.service.addToOutbox(
      payload.calendar,
      new UpdateActivity(
        actorUrl,
        new NoteObject(payload.calendar, payload.event, { audience: state.audience }),
      ).addressForAudience(followersUrl, state.audience),
    );
  }

  private async handleEventDeleted(payload: ActivityPubEventDeletedPayload): Promise<void> {
    const actorUrl = await this.service.actorUrl(payload.calendar);
    const followersUrl = ActivityPubActor.followersUrl(payload.calendar);
    await this.service.addToOutbox(
      payload.calendar,
      new DeleteActivity(
        actorUrl,
        EventObject.eventUrl(payload.calendar, payload.event),
      ).addressForAudience(followersUrl, payload.event.audience),
    );

    // Paired Delete(Note) emission. Uses the Note IRI string form because
    // DeleteActivity takes the object URL directly, mirroring the Event
    // Delete shape.
    await this.service.addToOutbox(
      payload.calendar,
      new DeleteActivity(
        actorUrl,
        NoteObject.noteUrl(payload.calendar, payload.event),
      ).addressForAudience(followersUrl, payload.event.audience),
    );
  }

  /**
   * Live delivery of a freshly written outbox row. A row that already has
   * `processed_time` was delivered by the outbox drain while this handler sat
   * queued (on SQLite the drain holds the dispatch chain), so it is skipped,
   * as the inbox handler skips a processed inbox row.
   */
  private async processOutboxMessage(e) {
    let message = await ActivityPubOutboxMessageEntity.findByPk(e.id);
    if ( ! message ) {
      logger.error('Outbox message not found for processing');
      return;
    }
    if ( message.processed_time ) {
      return;
    }
    try {
      await this.service.processOutboxMessage(message);
    }
    catch (error) {
      // Marked processed with an error status so it is not retried.
      await this.service.markOutboxMessageFailed(message, error);
    }
  }

  private async processInboxMessage(e) {
    let message = await ActivityPubInboxMessageEntity.findOne({
      where: { calendar_id: e.calendar_id, id: e.id },
    });

    if ( ! message ) {
      logger.error('Inbox message not found for processing');
      return;
    }
    if ( ! message.processed_time ) {
      await this.service.processInboxMessage(message);
    }
  }

  private async handleAccountCreated(payload: AccountCreatedPayload): Promise<void> {
    try {
      // Only create UserActor if username is set
      if (!payload.username) {
        logger.info({ accountId: payload.accountId }, 'Skipping UserActor creation: no username set');
        return;
      }

      const domain = payload.domain || config.get<string>('domain');
      if (!domain) {
        logger.error({ accountId: payload.accountId }, 'Cannot create UserActor: domain not configured');
        return;
      }

      // Create a minimal Account object for the service
      const account = new Account(payload.accountId, payload.username, '');

      await this.userActorService.createActor(account, domain);
      logger.info({ username: payload.username, accountId: payload.accountId }, 'Created UserActor for account');
    }
    catch (error) {
      // Log error but don't throw - UserActor creation failure should not break account creation
      logError(error, `[ActivityPub] Failed to create UserActor for account ${payload.accountId}`);
    }
  }

  private handleRemoteEditorRevoked(payload: RemoteEditorRevokedPayload): void {
    this.service.invalidateAuthorizationCache(payload.calendarId, payload.actorUri);
    logger.info({ actorUri: payload.actorUri, calendarId: payload.calendarId }, 'Invalidated authorization cache for actor');
  }

  /**
   * Catch the follower up on the followed calendar's history once an
   * Accept(Follow) confirms a follow we initiated.
   *
   * A followed calendar on this instance is replayed to the follower here, in
   * the web process, through local dispatch (`catchUpLocalFollower`): the
   * worker could only pull our own outbox back over HTTP, and rows it wrote
   * would not dispatch as local ones do.
   *
   * For a remote calendar this handler publishes a follow-backfill job. The
   * actual outbox pull is performed by the worker (pv-wy2u.2.4); this handler
   * only enqueues the job and returns synchronously — no HTTP work happens on
   * this code path.
   *
   * The retry policy is set here at publish time: a backfill that pauses on an
   * exhausted per-host rate budget throws `BackfillRateLimitError`, and the
   * BACKFILL_RETRY_DELAY_SECONDS delay (≥ the rate window) lets pg-boss re-run
   * the job once the sliding window has reset so the remaining outbox pages get
   * walked. The re-walk is idempotent via findOrCreate.
   *
   * Errors from the publish call are logged but not re-thrown. EventEmitter
   * surfaces unhandled async errors as `error` events with no listeners,
   * which terminates the Node process; swallowing here keeps a transient
   * pg-boss outage from crashing the server, at the cost of a missed
   * backfill that the next Accept (or manual trigger) will re-enqueue.
   */
  private async handleFollowAccepted(payload: ActivityPubFollowAcceptedPayload): Promise<void> {
    if (payload.followedCalendarId) {
      await this.service.catchUpLocalFollower(payload.followingCalendarId, payload.followedCalendarId);
      return;
    }
    try {
      await this.housekeepingInterface.publishJob('activitypub:follow:backfill', payload, {
        retryLimit: BACKFILL_RETRY_LIMIT,
        retryDelaySeconds: BACKFILL_RETRY_DELAY_SECONDS,
        retryBackoff: BACKFILL_RETRY_BACKOFF,
        expireInSeconds: BACKFILL_EXPIRE_SECONDS,
      });
    }
    catch (error) {
      logError(error, '[ActivityPub] Failed to publish activitypub:follow:backfill job');
    }
  }

  private async handleCalendarCreated(payload: CalendarCreatedPayload): Promise<void> {
    try {
      // Only create CalendarActor if urlName is set
      if (!payload.urlName) {
        logger.info({ calendarId: payload.calendarId }, 'Skipping CalendarActor creation: no urlName set');
        return;
      }

      const domain = payload.domain || config.get<string>('domain');
      if (!domain) {
        logger.error({ calendarId: payload.calendarId }, 'Cannot create CalendarActor: domain not configured');
        return;
      }

      // Create a minimal Calendar object for the service
      const calendar = new Calendar(payload.calendarId, payload.urlName);

      await this.calendarActorService.createActor(calendar, domain);
      logger.info({ urlName: payload.urlName, calendarId: payload.calendarId }, 'Created CalendarActor for calendar');
    }
    catch (error) {
      // Log error but don't throw - CalendarActor creation failure should not break calendar creation
      logError(error, `[ActivityPub] Failed to create CalendarActor for calendar ${payload.calendarId}`);
    }
  }

}
