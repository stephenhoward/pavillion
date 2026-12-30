import { EventEmitter } from 'events';
import { Transaction } from 'sequelize';

import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import { addToOutbox } from '@/server/activitypub/helper/outbox';
import CreateActivity from '@/server/activitypub/model/action/create';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import UpdateActivity from '@/server/activitypub/model/action/update';
import { ActivityPubActivity, ActivityPubActor } from '@/server/activitypub/model/base';
import { EventObject } from '@/server/activitypub/model/object/event';
import { NoteObject } from '@/server/activitypub/model/object/note';
import { createLogger } from '@/server/common/helper/logger';

const logger = createLogger('activitypub');

/**
 * Records the activities that announce a local event's creation, edit or
 * deletion. The only place these activities are built.
 *
 * Given a transaction, every method does database work only, all of it in that
 * transaction: it contacts no peer and emits nothing. The caller starts
 * delivery of the returned rows once the transaction commits. A failed write
 * is never caught here, because PostgreSQL refuses every statement after one
 * in the same transaction.
 *
 * `tx` is null only for the ActivityPub listeners' temporary fallback, whose
 * change has already committed: each row then commits on its own and
 * `addToOutbox` starts its delivery, so the caller must not. pv-whz95 removes
 * that caller and the null.
 *
 * The event is federated as passed in and never re-read, so the caller must
 * pass its current status and audience.
 *
 * An event that does not belong to the given calendar is not ours to publish:
 * a warning is logged, nothing is written and the result is empty. The actor
 * comes from the calendar alone, never from the event.
 */
export default class EventLifecyclePublisherService {

  constructor(private eventBus: EventEmitter) {}

  /**
   * Records Create(Event) and its paired Create(Note), after making sure the
   * event has its ActivityPub identity.
   *
   * New local events federate as Create with the full embedded Event object.
   * Announce is reserved for reposts, and event platforms (Mobilizon, Gancio)
   * ingest events through Create (DEC-014).
   *
   * @param calendar - The local calendar that owns the event
   * @param event - The event as stored
   * @param tx - The transaction that makes the change; null when there is none
   * @returns The ids of the outbox rows written, in order
   */
  async recordEventCreated(calendar: Calendar, event: CalendarEvent, tx: Transaction | null): Promise<string[]> {
    if (!this.ownsEvent(calendar, event)) {
      return [];
    }
    const actorUrl = ActivityPubActor.actorUrl(calendar);

    // The identity is written before the outbox rows: the auto-repost cascade
    // that local delivery triggers reads attributed_to for its attribution and
    // loop-guard checks.
    const [eventObject, created] = await EventObjectEntity.findOrCreate({
      where: { event_id: event.id },
      defaults: {
        event_id: event.id,
        ap_id: EventObject.eventUrl(calendar, event),
        attributed_to: actorUrl,
      },
      transaction: tx,
    });

    // SECURITY: a row that already existed (e.g. a remote Announce arrived for
    // this event id before its local creation) must name this calendar's
    // actor. A mismatch is an integrity signal: it is logged and the row is
    // left alone, but it does not refuse the owner's change.
    if (!created && eventObject.attributed_to !== actorUrl) {
      logger.warn(
        {
          calendarId: calendar.id,
          eventId: event.id,
          expected: actorUrl,
          found: eventObject.attributed_to,
        },
        '[EVENT-CREATED] Pre-existing EventObjectEntity has unexpected attributed_to — not updating',
      );
    }

    return this.record(calendar, event, tx, [
      new CreateActivity(actorUrl, new EventObject(calendar, event)),
      new CreateActivity(actorUrl, new NoteObject(calendar, event)),
    ]);
  }

  /**
   * Records Update(Event) and its paired Update(Note).
   *
   * @param calendar - The local calendar that owns the event
   * @param event - The event as stored
   * @param tx - The transaction that makes the change; null when there is none
   * @returns The ids of the outbox rows written, in order
   */
  async recordEventUpdated(calendar: Calendar, event: CalendarEvent, tx: Transaction | null): Promise<string[]> {
    if (!this.ownsEvent(calendar, event)) {
      return [];
    }
    const actorUrl = ActivityPubActor.actorUrl(calendar);

    return this.record(calendar, event, tx, [
      new UpdateActivity(actorUrl, new EventObject(calendar, event)),
      new UpdateActivity(actorUrl, new NoteObject(calendar, event)),
    ]);
  }

  /**
   * Records Delete(Event) and its paired Delete(Note). Each names its object
   * by IRI.
   *
   * @param calendar - The local calendar that owned the event
   * @param event - The event as it stood before the delete
   * @param tx - The transaction that makes the change; null when there is none
   * @returns The ids of the outbox rows written, in order
   */
  async recordEventDeleted(calendar: Calendar, event: CalendarEvent, tx: Transaction | null): Promise<string[]> {
    if (!this.ownsEvent(calendar, event)) {
      return [];
    }
    const actorUrl = ActivityPubActor.actorUrl(calendar);

    return this.record(calendar, event, tx, [
      new DeleteActivity(actorUrl, EventObject.eventUrl(calendar, event)),
      new DeleteActivity(actorUrl, NoteObject.noteUrl(calendar, event)),
    ]);
  }

  /**
   * Whether the event belongs to the calendar. A mismatch is a caller's
   * mistake that the empty result would otherwise hide, so it is logged.
   */
  private ownsEvent(calendar: Calendar, event: CalendarEvent): boolean {
    if (event.calendarId === calendar.id) {
      return true;
    }
    logger.warn(
      { eventId: event.id, calendarId: calendar.id, eventCalendarId: event.calendarId },
      '[ActivityPub] Event does not belong to the calendar given; not recording its lifecycle activities',
    );
    return false;
  }

  /**
   * Addresses each activity for the event's audience and writes its outbox
   * row. The Event activity goes first; the Note is for Mastodon-class peers,
   * which ignore Event-typed activities on profile timelines.
   */
  private async record(
    calendar: Calendar,
    event: CalendarEvent,
    tx: Transaction | null,
    activities: ActivityPubActivity[],
  ): Promise<string[]> {
    const followersUrl = ActivityPubActor.followersUrl(calendar);
    const ids: string[] = [];
    for (const activity of activities) {
      ids.push(await addToOutbox(
        this.eventBus,
        calendar,
        activity.addressForAudience(followersUrl, event.audience),
        tx ?? undefined,
      ));
    }
    return ids;
  }
}
