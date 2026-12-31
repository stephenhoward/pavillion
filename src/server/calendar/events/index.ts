import { EventEmitter } from 'events';
import pLimit from 'p-limit';
import { DomainEventHandlers } from '@/server/common/types/domain';
import { guardEventHandler, type HandlerOutcome } from '@/server/common/helper/guard-event-handler';
import { CalendarEvent } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';
import CalendarInterface from '../interface';

/**
 * Payload for the eventInstanceCancelled event bus emission.
 * Emitted by EventInstanceService.cancelOccurrenceByDate when a calendar
 * editor cancels a single occurrence of a (possibly recurring) event.
 *
 * Downstream responsibility:
 *   - Propagate the change to federation followers through the existing
 *     AP Update(Event) outbound path (via a re-emission of `eventUpdated`,
 *     which the ActivityPub domain handler listens on).
 *
 * `event` is the full event as it stands after the write, because ActivityPub
 * serializes the `eventUpdated` payload without reading the event again.
 *
 * Note: cancellation state lives in EventScheduleEntity exclusion rows, not
 * on event_instance rows (there is no is_cancelled column). The cancel /
 * restore handlers therefore intentionally do NOT call buildEventInstances
 * — read-time queries derive cancelled state from exclusions. Calling
 * buildEventInstances here would only delete-then-reinsert identical rows,
 * and racing dangling promises from rapid cancel→restore sequences could
 * collide with the unique (event_id, start_time) index restored in
 * pv-hr72.3, surfacing as SequelizeUniqueConstraintError.
 *
 * Note on naming: the bus event name `eventInstanceCancelled` intentionally
 * retains the legacy camelCase shape rather than the `{domain}:{resource}:{action}`
 * convention, because ActivityPub domain handlers already subscribe to this
 * exact name. Renaming would silently break federation propagation.
 */
export interface EventInstanceCancelledPayload {
  calendar: Calendar;
  event: CalendarEvent;
  hideFromPublic: boolean;
}

/**
 * Payload for the eventInstanceRestored event bus emission.
 * Emitted by EventInstanceService.restoreOccurrenceByDate when a calendar
 * editor reverses a previous occurrence cancellation.
 *
 * Downstream responsibility matches {@link EventInstanceCancelledPayload}:
 * re-emit `eventUpdated` so the AP outbound Update(Event) is sent to
 * followers. No instance row regeneration — cancellation state is
 * exclusion-row-based.
 *
 * `event` is the full event as it stands after the write, because ActivityPub
 * serializes the `eventUpdated` payload without reading the event again.
 *
 * Note on naming: the bus event name `eventInstanceRestored` intentionally
 * retains the legacy camelCase shape rather than the `{domain}:{resource}:{action}`
 * convention, because ActivityPub domain handlers already subscribe to this
 * exact name. Renaming would silently break federation propagation.
 */
export interface EventInstanceRestoredPayload {
  calendar: Calendar;
  event: CalendarEvent;
}

/**
 * Payload for the eventCreated event bus emission.
 *
 * `calendar` may be null when the event originated from a remote instance
 * (emitted by EventService.addRemoteEvent). The calendar-domain handler
 * calls buildEventInstances on the event regardless, while the AP handler
 * early-returns on null to avoid re-Announcing a remote-origin event back
 * to federation. Mirrors EventUpdatedPayload's nullable shape.
 */
export interface EventCreatedPayload {
  calendar: Calendar | null;
  event: CalendarEvent;
}

/**
 * Payload for the eventUpdated event bus emission.
 *
 * `skipRebuild` is an internal flag set by the cancel / restore handlers
 * when re-emitting eventUpdated solely to drive AP outbound propagation.
 * It instructs the calendar-domain eventUpdated handler to skip the
 * buildEventInstances call, which would otherwise delete-then-reinsert
 * the canonical instance rows. Skipping the rebuild is correct because
 * cancellation state lives in exclusion rows, not on event_instance, and
 * dangling rebuild promises racing across cancel→restore can collide with
 * the unique (event_id, start_time) index.
 *
 * The ActivityPub eventUpdated handler ignores the flag — outbound
 * Update(Event) propagation must still run.
 */
export interface EventUpdatedPayload {
  calendar: Calendar | null;
  event: CalendarEvent;
  skipRebuild?: boolean;
}

/**
 * Payload for the eventDeleted event bus emission, emitted by
 * EventService.deleteEvent after its transaction commits. Mirrors the
 * `{ calendar, event }` shape of the other event-lifecycle payloads.
 */
export interface EventDeletedPayload {
  calendar: Calendar;
  event: CalendarEvent;
}

/**
 * Payload for the activitypub:calendar:unfollowed event bus emission.
 * Emitted by the AP members service after a local calendar unfollows a
 * remote calendar. Mirrors ActivityPubCalendarUnfollowedPayload in the
 * ActivityPub domain; declared here so the calendar domain does not import
 * across the boundary.
 */
export interface CalendarUnfollowedPayload {
  calendarId: string;
  sourceActorUri: string;
}

/**
 * Instance rebuilds allowed in flight at once. One import can emit thousands
 * of events, and each rebuild runs several queries; unbounded, they would
 * drain the connection pool that requests share.
 */
const MAX_CONCURRENT_REBUILDS = 4;

export default class CalendarEventHandlers implements DomainEventHandlers {
  private service: CalendarInterface;

  /** Shared by every listener that rebuilds, so the bound covers them together. */
  private readonly rebuildLimit = pLimit(MAX_CONCURRENT_REBUILDS);

  constructor(service: CalendarInterface) {
    this.service = service;
  }

  /**
   * Queues a rebuild of an event's instance rows behind
   * {@link MAX_CONCURRENT_REBUILDS}.
   *
   * The returned promise never rejects: a failure is logged with the event id
   * and resolves `'failed'`, which frees the slot and lets a caller waiting on
   * its listeners (`invokeListeners`) count it. Listeners must return this
   * promise directly, because wrapping it in another guard would report
   * `'completed'`. A failed rebuild never leaves the event without its future
   * rows (see EventInstanceService.buildEventInstances).
   *
   * Nothing run inside the limiter may await another listener's promise: that
   * listener may be queued behind the slot doing the waiting.
   */
  private rebuildInstances(event: CalendarEvent): Promise<HandlerOutcome> {
    const rebuild = guardEventHandler(
      this.rebuildUnlessDeleted.bind(this),
      `[Calendar] Instance rebuild failed for event ${event?.id}`,
    );
    return this.rebuildLimit(() => rebuild(event));
  }

  /**
   * Rebuilds the event's rows, or does nothing if it was deleted while queued.
   * The check and the rebuild are not atomic, so a delete that arrives while
   * the rebuild is running is not covered.
   */
  private async rebuildUnlessDeleted(event: CalendarEvent): Promise<void> {
    if (await this.service.getStoredEventState(event.id) === null) {
      return;
    }
    await this.service.buildEventInstances(event);
  }

  install(eventBus: EventEmitter): void {
    // Every registration goes through the failure-catching wrapper: the bus
    // never awaits a listener, so a bare rejection would be an unhandled
    // rejection that terminates the process. The early-return payload guards
    // inside the handlers are validation, not error handling, and stay.
    // The two rebuilding listeners are guarded inside rebuildInstances.
    const guard = <T>(handler: (payload: T) => Promise<void> | void) =>
      guardEventHandler(handler, '[Calendar] Domain-event handler failed');

    // Single-producer model (pv-hr72): only the originating calendar
    // materializes instance rows. When `calendar` is present, the create
    // originated locally — rebuild on the owning calendar. When `calendar`
    // is absent (emitted by EventService.addRemoteEvent), the create
    // originated from a remote instance (incoming AP Create); we still call
    // buildEventInstances so the canonical row(s) for the remote event are
    // materialized at receive time. Without this, list views on follower
    // calendars would miss freshly-federated remote events (pv-13xg).
    eventBus.on('eventCreated', (e: EventCreatedPayload) => this.rebuildInstances(e?.event));

    eventBus.on('eventUpdated', async (e: EventUpdatedPayload): Promise<HandlerOutcome> => {
      // Cancel / restore handlers re-emit eventUpdated with skipRebuild:true
      // purely to drive AP outbound propagation. Rebuilding here would
      // race with concurrent cancel↔restore writes against the unique
      // (event_id, start_time) index — and is unnecessary work besides,
      // since cancellation state lives in exclusion rows, not event_instance.
      if (e?.skipRebuild) {
        return 'completed';
      }
      // Single-producer model (pv-hr72): only the originating calendar
      // materializes instance rows. When `calendar` is present, the update
      // originated locally — rebuild on the owning calendar. When `calendar`
      // is absent, the update originated from a remote instance (incoming AP
      // Update) and the event is owned remotely; we still call
      // buildEventInstances against the event so its canonical row(s) reflect
      // the new schedule. Repost-display calendars derive visibility through
      // the listing-time union (EventService.listEventIdsForCalendar) and
      // need no per-calendar fan-out.
      return this.rebuildInstances(e?.event);
    });

    eventBus.on('eventDeleted', guard(async (e: EventDeletedPayload) => this.service.removeEventInstances(e.event)));

    // No repost/unrepost subscriptions: under the single-producer model
    // (pv-hr72) creating or removing a repost link never touches instance
    // rows — the originating calendar's rows already exist, and listing
    // derives repost visibility through the visible-id union. Reposts now
    // signal solely via `activitypub:event:reposted` (consumed by the
    // notifications domain); the legacy `eventReposted` / `eventUnreposted`
    // no-op stubs were retired with the dual-emit collapse.

    // A follower that unfollows a remote source no longer receives that
    // source's Place/Space updates, so the origin_uri dedup stamps mirrored
    // from it are cleared. The Place/Space rows themselves stay — reposted
    // events still reference them.
    eventBus.on('activitypub:calendar:unfollowed', guard(async (e: CalendarUnfollowedPayload) => {
      if (!e?.calendarId || !e?.sourceActorUri) {
        return;
      }
      await this.service.clearOriginUrisFromSource(e.calendarId, e.sourceActorUri);
    }));

    eventBus.on('eventInstanceCancelled', guard(async (e: EventInstanceCancelledPayload) => {
      // Runtime guard: protect against malformed payloads missing the
      // required event/calendar identity before outbound emit.
      if (!e.event?.id || !e.calendar?.id) {
        return;
      }
      // No buildEventInstances call: cancellation state is represented by
      // EventScheduleEntity exclusion rows (already written by
      // cancelOccurrenceByDate). event_instance has no is_cancelled column,
      // so a rebuild here would only delete-then-reinsert identical rows
      // and risk racing the unique (event_id, start_time) index across
      // rapid cancel→restore sequences.
      //
      // Re-emit eventUpdated so the existing AP handler dispatches an
      // outbound Update(Event) to federation followers. skipRebuild:true
      // tells the calendar-domain eventUpdated handler to skip its
      // buildEventInstances call for the same race-avoidance reason.
      // Payload shape matches ActivityPubEventUpdatedPayload (extra
      // skipRebuild field is ignored by the AP handler).
      eventBus.emit('eventUpdated', {
        calendar: e.calendar,
        event: e.event,
        skipRebuild: true,
      });
    }));

    eventBus.on('eventInstanceRestored', guard(async (e: EventInstanceRestoredPayload) => {
      // Runtime guard: mirror the cancellation handler.
      if (!e.event?.id || !e.calendar?.id) {
        return;
      }
      // See eventInstanceCancelled: no rebuild on restore either, because
      // exclusion-row deletion (already done by restoreOccurrenceByDate) is
      // the sole state change and event_instance rows are unaffected.
      eventBus.emit('eventUpdated', {
        calendar: e.calendar,
        event: e.event,
        skipRebuild: true,
      });
    }));
  }
}
