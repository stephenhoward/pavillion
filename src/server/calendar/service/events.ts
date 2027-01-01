import { v4 as uuidv4 } from 'uuid';
import config from 'config';
import { DateTime } from 'luxon';

import { Account } from "@/common/model/account";
import { Calendar } from "@/common/model/calendar";
import { CalendarMemberEntity } from "@/server/calendar/entity/calendar_member";
import type { CalendarActor } from "@/server/activitypub/entity/calendar_actor";
import { CalendarEvent, CalendarEventContent, compareEventsByStart, CalendarEventSchedule, EventStatus, EVENT_STATUS_VALUES, UrlPrompt, URL_PROMPT_VALUES } from "@/common/model/events";
import { EventCategory } from "@/common/model/event_category";
import { EventLocation, validateLocationHierarchy } from "@/common/model/location";
import { EventContentEntity, EventEntity, EventScheduleEntity } from "@/server/calendar/entity/event";
import { EventImportOriginEntity } from "@/server/calendar/entity/event_import_origin";
import CalendarService from "@/server/calendar/service/calendar";
import { LocationEntity, LocationContentEntity } from "@/server/calendar/entity/location";
import { LocationSpaceEntity, LocationSpaceContentEntity } from "@/server/calendar/entity/location_space";
// TODO: MediaEntity is still needed here for Sequelize eager-load association includes
// (e.g., include: [MediaEntity] in queries). Removing this cross-domain import requires
// either restructuring entity associations or moving eager-loading to the media domain.
import { MediaEntity } from "@/server/media/entity/media";
import LocationService, { spacesIncludeWithEventCount } from "@/server/calendar/service/locations";
import { EventEmitter } from 'events';
import { emitAfterTx } from '@/server/common/helper/emit-after-tx';
import { createLogger } from '@/server/common/helper/logger';
import { isValidUuidV4, looksLikeUuid } from '@/server/common/helper/uuid';
import type MediaInterface from '@/server/media/interface';
import type ActivityPubInterface from '@/server/activitypub/interface';
import { EventNotFoundError, InsufficientCalendarPermissionsError, CalendarNotFoundError, BulkEventsNotFoundError, MixedCalendarEventsError, CategoriesNotFoundError, LocationValidationError, SpaceLocationMismatchError } from '@/common/exceptions/calendar';
import { ValidationError } from '@/common/exceptions/base';
import { EventAudience, isEventAudience } from '@/common/model/events';
import { sanitizeImageAlt, validateContentImageAlts, validateImageAlt } from '@/server/calendar/service/image_alt';
import { truncateDescription } from '@/server/calendar/service/description_limit';
import { normalizeExternalUrl } from '@/server/calendar/service/external_url';
import { validateContentLanguages, foldContentLanguages } from '@/server/calendar/service/language_code';
import { validateMediaTransform } from '@/server/calendar/service/media_transform';
import { validateSchedulesByDay, validateSchedulesEndTime } from '@/server/calendar/service/schedule_by_day';
import { capInboundSchedules, validateSchedulesWithinLimits } from '@/server/calendar/service/schedule_limits';
import { remapCancellations } from '@/server/calendar/service/cancellation_remap';
import { normalizeScheduleZones, withStoredStartAndZone } from '@/server/calendar/service/schedule_zones';
import { filterInboundSchedules, matchedToStoredRows, readableScheduleEntries, withBooleanExclusionFlags, withoutScheduleIds } from '@/server/calendar/service/inbound_schedules';
import CategoryService from './categories';
import { EventCategoryEntity } from '@/server/calendar/entity/event_category';
import { EventSeriesEntity, EventSeriesContentEntity } from '@/server/calendar/entity/event_series';
import { EventCategoryContentEntity } from '@/server/calendar/entity/event_category_content';
import { EventCategoryAssignmentEntity } from '@/server/calendar/entity/event_category_assignment';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { EventRepostEntity } from '@/server/calendar/entity/event_repost';
import db from '@/server/common/entity/db';
import { Op, where, fn, col, Transaction } from 'sequelize';

export { validateMediaTransform } from './media_transform';
export { validateSchedulesByDay, validateSchedulesEndTime } from './schedule_by_day';

const logger = createLogger('calendar');

/**
 * Validates a urlPrompt value against the {@link URL_PROMPT_VALUES} whitelist.
 * Returns null when the input is null/undefined; throws {@link ValidationError}
 * when the input is a non-string or an unknown enum value.
 */
function validateUrlPrompt(value: unknown): UrlPrompt | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !URL_PROMPT_VALUES.includes(value as UrlPrompt)) {
    throw new ValidationError('invalid url prompt', { urlPrompt: ['invalid'] });
  }
  return value as UrlPrompt;
}

/**
 * Validates an audience the caller supplied. Unlike urlPrompt, null is refused:
 * every event has an audience, so there is nothing to clear.
 */
function validateAudience(value: unknown): EventAudience {
  if (typeof value !== 'string' || !isEventAudience(value)) {
    throw new ValidationError('invalid audience', { audience: ['invalid'] });
  }
  return value;
}

/**
 * Copies event params without the audience, which the remote-editor envelope
 * does not carry. The calendar's own instance stores 'open' for a new event,
 * whatever that calendar's default, and leaves an existing event's as it is.
 */
function withoutAudience(eventParams: Record<string, any>): Record<string, any> {
  const params = { ...eventParams };
  delete params.audience;
  return params;
}

/**
 * Enforces the cross-field invariant that externalUrl and urlPrompt must be
 * set or cleared together. When exactly one is null, throws a
 * {@link ValidationError} whose `fields` map highlights both inputs so the
 * editor can flag them simultaneously.
 */
function validateExternalUrlPair(externalUrl: string | null, urlPrompt: UrlPrompt | null): void {
  const urlNull = externalUrl === null;
  const promptNull = urlPrompt === null;
  if (urlNull !== promptNull) {
    throw new ValidationError(
      'externalUrl and urlPrompt must be set or cleared together',
      {
        externalUrl: ['required when urlPrompt is set'],
        urlPrompt: ['required when externalUrl is set'],
      },
    );
  }
}

/**
 * Scrubs an external URL for safe inclusion in structured logs.
 *
 * External URLs may contain sensitive material in their query string or
 * fragment (OAuth tokens, session IDs, personal identifiers). This helper
 * preserves only the origin and pathname so log lines retain enough
 * context for debugging without leaking secrets.
 *
 * - null/undefined → null
 * - unparseable URL → null (do not log a malformed value verbatim)
 * - otherwise → `${origin}${pathname}` with query and fragment stripped
 *
 * @param externalUrl - The candidate external URL value (already normalized
 *                      via {@link normalizeExternalUrl} in production code,
 *                      but this helper tolerates any string defensively).
 * @returns A safe-for-logging form of the URL, or null when the input is
 *          missing or unparseable.
 */
export function scrubExternalUrlForLog(externalUrl: string | null | undefined): string | null {
  if (externalUrl == null) return null;
  try {
    const u = new URL(externalUrl);
    return `${u.origin}${u.pathname}`;
  }
  catch {
    return null;
  }
}

/**
 * Originator context for EventService mutations.
 *
 * Distinguishes user-driven mutations (HTTP handlers, UI actions) from
 * import-driven mutations (ICS sync orchestrator). The service layer — not
 * entity hooks — owns the rule because hooks cannot distinguish caller
 * intent. See architecture-playbook (no entity hooks for caller-intent
 * rules).
 *
 * - `'user'` (default): user-initiated mutation. On updateEvent, the
 *   service looks up the `EventImportOriginEntity` sibling row (if any)
 *   and flips `locally_edited=true` so future sync runs know not to
 *   overwrite this event's content. On createEvent, no-op.
 * - `'import'`: ICS sync orchestrator. Origin bookkeeping is a no-op at
 *   the EventService layer — it lives on the sibling table and is owned by
 *   sync.ts's stampImportOrigin, which runs in the same transaction. On
 *   createEvent and updateEvent, `'import'` selects the non-throwing
 *   alt-text normalizer (`sanitizeImageAlt`) instead of the rejecting
 *   validator: the sync pipeline's only error surface is a sanitized run
 *   outcome, so a field-level rejection has no one to reach and would
 *   instead roll back the whole run.
 *
 * Event-bus emissions fire on BOTH paths (critical — imported events must
 * still federate via AP through the existing emission machinery).
 */
export type EventOriginatorContext = {
  source: 'user' | 'import';
};

/**
 * Settles the zone of an edited schedule row (DEC-023 rule 1: recurrence
 * expands in the base schedule's zone).
 *
 * A payload that carries a valid IANA zone sets it. One that carries none (a
 * bare offset ISO string with no `timezone`) must not rewrite the stored
 * zone to a fixed offset, so the stored zone is kept and the parsed dates are
 * re-expressed in it (same instants) before they are stored or expanded.
 *
 * @param schedule - the wire schedule from the payload
 * @param parsed - the schedule parsed from it; its dates are updated in place
 * @param storedZone - the zone already stored on the row
 * @returns the zone to store
 */
function applyScheduleZone(
  schedule: Record<string, any>,
  parsed: CalendarEventSchedule,
  storedZone: string,
): string {
  const payloadZone = CalendarEventSchedule.parseZone(schedule.timezone);
  if (payloadZone) {
    return payloadZone;
  }
  const inStored = (dt: DateTime | null): DateTime | null => {
    const moved = dt?.setZone(storedZone);
    return moved?.isValid ? moved : dt;
  };
  parsed.startDate = inStored(parsed.startDate);
  parsed.endDate = inStored(parsed.endDate);
  parsed.eventEndTime = inStored(parsed.eventEndTime);
  return storedZone;
}

/**
 * The schedules of an inbound event that may be stored
 * ({@link filterInboundSchedules}). Logs one warning when any were left out:
 * this instance's event id and the counts, never what the peer sent.
 *
 * @param eventId - this instance's own id for the event
 * @param schedules - the wire `schedules` value from the payload
 * @param storedIds - ids of the event's stored rows, where entries are matched to them
 * @returns the schedules to store
 */
function storableInboundSchedules<T>(eventId: string, schedules: T, storedIds?: ReadonlySet<string>): T {
  const { schedules: kept, dropped } = filterInboundSchedules(schedules, storedIds);
  if (Object.values(dropped).some(count => count > 0)) {
    logger.warn({ eventId, ...dropped }, 'Ignored unsupported schedules on an inbound event');
  }
  return kept;
}

/**
 * The schedules of an inbound event that fit the limits
 * ({@link capInboundSchedules}). Logs one warning when any were left out: this
 * instance's event id and the counts, never what the peer sent.
 *
 * @param eventId - this instance's own id for the event
 * @param schedules - the wire `schedules` value from the payload
 * @param keepIds - ids of entries to keep whatever the limits
 * @returns the schedules to store
 */
function schedulesWithinLimits<T>(eventId: string, schedules: T, keepIds?: ReadonlySet<string>): T {
  const { schedules: kept, dropped } = capInboundSchedules(schedules, DateTime.now(), keepIds);
  if (dropped.droppedSchedules > 0 || dropped.droppedExclusions > 0) {
    logger.warn({ eventId, ...dropped }, 'Left out schedules past the limits on an inbound event');
  }
  return kept;
}

/** Refuses an update whose entries name a schedule the event does not have. */
function assertSchedulesStored(schedules: any[], storedIds: Iterable<string>): void {
  const known = new Set(storedIds);
  if (schedules.some(entry => entry?.id && !known.has(entry.id))) {
    throw new Error('Schedule not found for event');
  }
}

/** A new schedule row built from wire fields, and the schedule it holds. */
function buildNewSchedule(eventId: string, scheduleParams: Record<string, any>): { schedule: CalendarEventSchedule; entity: EventScheduleEntity } {
  const schedule = CalendarEventSchedule.fromObject(scheduleParams);

  // For non-recurring events, sync endDate to eventEndTime so the database
  // consistently reflects when the event ends for both instance generation
  // and direct schedule queries.
  if (!schedule.frequency && schedule.eventEndTime) {
    schedule.endDate = schedule.eventEndTime;
  }

  schedule.id = uuidv4();
  const entity = EventScheduleEntity.fromModel(schedule);
  entity.event_id = eventId;
  return { schedule, entity };
}

/** An update entry to write, and the zone it would be stored in had it not been normalized. */
interface NormalizedUpdateEntry {
  schedule: Record<string, any>;
  mergedZone: string | null;
}

/**
 * Normalizes an update payload's schedules to one zone after the merge
 * (DEC-023 rule 6): entries that name a stored row first take its start, zone and
 * exclusion flag for any the payload omitted ({@link withStoredStartAndZone}),
 * so a partial update cannot pick a different base, or keep a different
 * zone, than the stored result. Entries naming no stored row are left for
 * the caller's own check.
 *
 * @param incoming - the update payload's schedule entries, in order
 * @param stored - the event's stored schedule rows
 * @returns each entry as it will be written, with its pre-normalization zone
 */
function normalizeUpdateSchedules(
  incoming: any[],
  stored: EventScheduleEntity[],
): NormalizedUpdateEntry[] {
  const storedById = new Map(stored.map(s => [s.id, s]));
  const merged = incoming.map((schedule) => {
    const row = schedule?.id ? storedById.get(schedule.id) : undefined;
    return row ? withStoredStartAndZone(schedule, row.toModel()) : schedule;
  });
  return normalizeScheduleZones(merged).map((schedule, i) => {
    const row = merged[i]?.id ? storedById.get(merged[i].id) : undefined;
    return {
      schedule,
      mergedZone: row ? (CalendarEventSchedule.parseZone(merged[i].timezone) ?? row.timezone) : null,
    };
  });
}

/**
 * A stored date column the payload did not send, kept at the instant it
 * would have stood for in `fromZone` once its row is written in `toZone`.
 * Columns hold wall-clock digits read in the row's zone, so changing the zone
 * without rewriting them would move the instant.
 *
 * @param stored - the column as stored
 * @param fromZone - the zone the row would be stored in without normalization
 * @param toZone - the zone the row is written in
 * @returns the column to write
 */
function storedDateInZone(stored: Date | null, fromZone: string | null, toZone: string): Date | null {
  if (!stored || !fromZone || fromZone === toZone) {
    return stored;
  }
  const wall = DateTime.fromJSDate(stored, { zone: 'UTC' }).setZone(fromZone, { keepLocalTime: true });
  return EventScheduleEntity.toStorageDate(wall.setZone(toZone)) ?? stored;
}

const DEFAULT_ORIGINATOR_CONTEXT: EventOriginatorContext = { source: 'user' };

/**
 * Service class for managing events
 *
 * @remarks
 * Use this class to manage the lifecycle of events in the system
 */
class EventService {
  private locationService: LocationService;
  private calendarService: CalendarService;
  private categoryService: CategoryService;
  private eventBus: EventEmitter;
  private mediaInterface?: MediaInterface;
  private activityPubInterface?: ActivityPubInterface;

  constructor(eventBus: EventEmitter) {
    this.locationService = new LocationService();
    this.calendarService = new CalendarService();
    this.categoryService = new CategoryService(this.calendarService);
    this.eventBus = eventBus;
  }

  setMediaInterface(mediaInterface: MediaInterface): void {
    this.mediaInterface = mediaInterface;
  }

  setActivityPubInterface(apInterface: ActivityPubInterface): void {
    this.activityPubInterface = apInterface;
  }

  /**
   * Cross-entity invariant: when an event references both a Place (locationId)
   * and a Space (spaceId), the Space must belong to that Place.
   *
   * Defensive backstop for direct API callers and inbound ActivityPub —
   * the picker UI never produces a mismatched pair, but lower-trust callers
   * could. Throws {@link SpaceLocationMismatchError} on mismatch (or when the
   * Space row is missing entirely, with `actualPlaceId='unknown'`).
   *
   * No-op when either id is null/undefined — those cases are handled by the
   * caller's own location/space resolution.
   *
   * @private
   */
  private async validateSpaceMatchesPlace(locationId: string, spaceId: string): Promise<void> {
    const space = await LocationSpaceEntity.findByPk(spaceId);
    if (!space) {
      throw new SpaceLocationMismatchError(spaceId, locationId, 'unknown');
    }
    if (space.place_id !== locationId) {
      throw new SpaceLocationMismatchError(spaceId, locationId, space.place_id);
    }
  }

  /**
   * Resolve the Place (EventLocation) and optional Space for an inbound
   * federated event payload.
   *
   * Branching contract for `eventParams.location`:
   *   - When `location.originUri` is present, route through
   *     LocationsService.findOrCreatePlaceByOriginUri so two events sharing
   *     the same `pavillion:place.id` produce only one LocationEntity row
   *     for this calendar.
   *   - When `location.originUri` is absent, fall through to the existing
   *     flat-create path (findOrCreateLocation) unchanged. This preserves
   *     backward compatibility with non-aware peers (Mobilizon, Mastodon,
   *     Gancio) whose Place objects carry no Pavillion identity hint.
   *
   * The same branching is applied to `eventParams.space`. Space resolution
   * is anchored on the resolved Place (not on the calendar) because Spaces
   * are scoped per-place; the per-calendar isolation is established by the
   * caller having already resolved the Place against this calendar.
   *
   * Post-resolution, when both Place and Space are resolved, this helper
   * runs the same `validateSpaceMatchesPlace` invariant that direct API
   * callers do. The inbound path is lower-trust than an authenticated API
   * caller, so the defense matters more here, not less. A mismatch throws
   * SpaceLocationMismatchError and prevents persistence.
   *
   * Both findOrCreate*ByOriginUri helpers do their own existence-check
   * before write, so re-running this on the update path is idempotent.
   *
   * @param calendar - The local calendar receiving the event
   * @param eventParams - Parsed inbound event params (mutated: location and
   *                      space are replaced with copies whose content
   *                      language keys are folded; both stay set)
   * @returns Object with optional resolved location and space
   * @private
   */
  private async resolveRemoteLocationAndSpace(
    calendar: Calendar,
    eventParams: Record<string, any>,
  ): Promise<{ location: EventLocation | null; space: LocationSpaceEntity | null }> {
    let resolvedLocation: EventLocation | null = null;
    let resolvedSpace: LocationSpaceEntity | null = null;

    // Peer-supplied place and space content is keyed by language; fold the keys
    // to bare ISO 639-1 codes before anything writes a row from them.
    if (eventParams.location?.content) {
      eventParams.location = { ...eventParams.location, content: foldContentLanguages(eventParams.location.content) };
    }
    if (eventParams.space?.content) {
      eventParams.space = { ...eventParams.space, content: foldContentLanguages(eventParams.space.content) };
    }

    if (eventParams.location) {
      const originUri: string | undefined = typeof eventParams.location.originUri === 'string'
        ? eventParams.location.originUri
        : undefined;

      if (originUri) {
        // Route through dedup helper. Two inbound events sharing the same
        // pavillion:place.id resolve to the same LocationEntity row.
        const placeData = EventLocation.fromObject(eventParams.location);
        resolvedLocation = await this.locationService.findOrCreatePlaceByOriginUri(
          calendar,
          originUri,
          placeData,
        );
      }
      else {
        // Flat-create path unchanged for non-aware peers.
        resolvedLocation = await this.locationService.findOrCreateLocation(
          calendar,
          eventParams.location,
        );
      }
    }

    if (eventParams.space && resolvedLocation) {
      const spaceOriginUri: string | undefined = typeof eventParams.space.originUri === 'string'
        ? eventParams.space.originUri
        : undefined;

      if (spaceOriginUri) {
        // Build the language-keyed content map the helper expects.
        const contentByLang: Record<string, { name: string; accessibilityInfo: string }> = {};
        const spaceContent = eventParams.space.content;
        if (spaceContent && typeof spaceContent === 'object' && !Array.isArray(spaceContent)) {
          for (const lang of Object.keys(spaceContent)) {
            const entry = spaceContent[lang];
            if (entry && typeof entry === 'object') {
              contentByLang[lang] = {
                name: typeof entry.name === 'string' ? entry.name : '',
                accessibilityInfo: typeof entry.accessibilityInfo === 'string' ? entry.accessibilityInfo : '',
              };
            }
          }
        }

        const spaceModel = await this.locationService.findOrCreateSpaceByOriginUri(
          calendar,
          resolvedLocation,
          spaceOriginUri,
          contentByLang,
        );
        // Re-load as entity so callers can read place_id / origin_uri directly
        // and so EventEntity persistence reads space.id consistently with the
        // local-create paths.
        resolvedSpace = await LocationSpaceEntity.findByPk(spaceModel.id);
      }
    }

    // Cross-entity invariant: when both Place and Space are resolved, the
    // Space must belong to that Place. Defensive backstop for the inbox
    // path. For the dedup-by-origin_uri path the parent
    // anchoring is structural (we passed the resolved Place into the Space
    // helper), so this only fires on the unlikely race where a sender
    // mismatches its own pavillion:place.id and pavillion:space.id parent
    // path — but we run it unconditionally so the invariant is enforced
    // identically to the direct API path.
    if (resolvedLocation && resolvedSpace) {
      await this.validateSpaceMatchesPlace(resolvedLocation.id, resolvedSpace.id);
    }

    return { location: resolvedLocation, space: resolvedSpace };
  }


  /**
   * Returns the deduped set of event ids visible on the given calendar.
   *
   * The set is the union of three sources:
   *   - own events (`event.calendar_id = calendar.id`)
   *   - events linked via `event_repost` (legacy direct-repost link)
   *   - events linked via `ap_shared_event` (auto-repost / manual share)
   *
   * Non-UUID identifiers from `ap_shared_event` (legacy AP URL rows) are
   * filtered out so callers can safely use the result with `Op.in` against
   * `EventEntity.id`.
   *
   * Public so intra-domain consumers (e.g. `EventInstanceService`) can drive
   * listing under the single-producer model without re-deriving the union.
   *
   * @param calendar - the calendar whose visible event ids to enumerate
   * @returns deduped string[] of event ids visible on the calendar
   */
  async listEventIdsForCalendar(calendar: Calendar): Promise<string[]> {
    // Filter to valid UUIDs for safety since old ap_shared_event rows may
    // carry AP URLs rather than EventEntity ids — see `looksLikeUuid`.
    const [ownedEvents, reposts, sharedStatusMap] = await Promise.all([
      EventEntity.findAll({
        where: { calendar_id: calendar.id },
        attributes: ['id'],
      }),
      EventRepostEntity.findAll({
        where: { calendar_id: calendar.id },
        attributes: ['event_id'],
      }),
      this.activityPubInterface!.getSharedEventStatusMap(calendar.id),
    ]);

    const ids = new Set<string>();
    for (const e of ownedEvents) {
      ids.add(e.id);
    }
    for (const r of reposts) {
      ids.add(r.event_id);
    }
    for (const sharedId of sharedStatusMap.keys()) {
      if (looksLikeUuid(sharedId)) {
        ids.add(sharedId);
      }
    }

    return Array.from(ids);
  }

  /**
   * Whether an event is visible on the given calendar.
   *
   * The per-event form of {@link listEventIdsForCalendar}: it must answer from
   * the same three sources — own events (`event.calendar_id`), `event_repost`
   * links, and `ap_shared_event` rows (reached through the ActivityPub
   * interface, which also covers remote-origin events with a null
   * `calendar_id` that this calendar reposts). Keep the two in step.
   *
   * @param eventId - the event to check
   * @param calendarId - the calendar the event would be shown on
   * @returns true when the calendar owns or reposts the event
   */
  async isEventVisibleOnCalendar(eventId: string, calendarId: string): Promise<boolean> {
    const [ownedCount, repostCount, sharedCalendarIds] = await Promise.all([
      EventEntity.count({ where: { id: eventId, calendar_id: calendarId } }),
      EventRepostEntity.count({ where: { event_id: eventId, calendar_id: calendarId } }),
      this.activityPubInterface!.getCalendarIdsForSharedEvent(eventId),
    ]);

    return ownedCount > 0 || repostCount > 0 || sharedCalendarIds.includes(calendarId);
  }

  /**
   * An event's stored status and audience, by primary key, without loading its
   * content, schedules, media or series.
   *
   * @param eventId - the event to read
   * @returns the status and audience, or null when the event does not exist
   */
  async getStoredEventState(eventId: string): Promise<Pick<CalendarEvent, 'status' | 'audience'> | null> {
    const event = await EventEntity.findByPk(eventId, {
      attributes: ['id', 'status', 'audience'],
    });
    if (!event) {
      return null;
    }
    return {
      status: EVENT_STATUS_VALUES.find(status => status === event.status) ?? 'scheduled',
      audience: isEventAudience(event.audience) ? event.audience : 'open',
    };
  }

  /**
   * Resolve the repostStatus lookup for a calendar's reposted/shared events.
   *
   * Consults both repost sources for the calendar and builds a unified map
   * keyed by event id, with this precedence:
   *   - SharedEventEntity (via the AP interface) is authoritative and carries
   *     the auto/manual distinction (derived from auto_posted). Non-UUID keys
   *     (legacy AP-URL rows) are filtered out — see `looksLikeUuid`.
   *   - EventRepostEntity is a legacy direct-repost link with no auto/manual
   *     distinction; entries present only there default to 'manual'.
   * Events absent from the returned map are owned by the calendar; call sites
   * report them as 'none' via `map.get(id) ?? 'none'`.
   *
   * A single pair of queries is issued per call regardless of event count.
   *
   * @param calendarId - the acting calendar whose repost status to resolve
   * @returns map of event id -> 'auto' | 'manual' for reposted/shared events
   */
  private async resolveRepostStatusForCalendar(
    calendarId: string,
  ): Promise<Map<string, 'auto' | 'manual'>> {
    const [reposts, sharedStatusMap] = await Promise.all([
      EventRepostEntity.findAll({
        where: { calendar_id: calendarId },
        attributes: ['event_id'],
      }),
      this.activityPubInterface!.getSharedEventStatusMap(calendarId),
    ]);

    const repostStatusByEventId = new Map<string, 'auto' | 'manual'>();
    for (const [eventId, status] of sharedStatusMap.entries()) {
      if (looksLikeUuid(eventId)) {
        repostStatusByEventId.set(eventId, status);
      }
    }
    for (const r of reposts) {
      if (!repostStatusByEventId.has(r.event_id)) {
        repostStatusByEventId.set(r.event_id, 'manual');
      }
    }

    return repostStatusByEventId;
  }

  /**
   * Retrieves events for the provided calendar.
   * Returns events that are either:
   * - Owned by the calendar (calendar_id matches)
   * - Reposted by the calendar (via EventRepostEntity)
   * - Shared by the calendar (via SharedEventEntity - auto-repost or manual share)
   *
   * Each event is returned with its location, schedules, media, series,
   * categories and content eager-loaded.
   *
   * Events are ordered by the start of their base schedule, earliest first
   * (see compareEventsByStart): events with no schedule come last, ties are
   * broken by id, recurring events are keyed by their first schedule, and past
   * events are neither filtered nor moved.
   *
   * @param calendar - the calendar to retrieve events for
   * @param options - optional search and filter parameters
   * @returns a promise that resolves to the ordered list of events
   */
  async listEvents(calendar: Calendar, options?: {
    search?: string;
    categories?: string[];
  }): Promise<CalendarEvent[]> {

    // Get the repostStatus lookup for events reposted or shared by this
    // calendar (SharedEventEntity auto/manual, EventRepostEntity-only as
    // 'manual', owned events as 'none'). See resolveRepostStatusForCalendar.
    const repostStatusByEventId = await this.resolveRepostStatusForCalendar(calendar.id);

    // Query events owned by calendar OR reposted/shared by calendar.
    // Source set is the union of own events, event_repost links, and
    // ap_shared_event links — see listEventIdsForCalendar() for the canonical
    // derivation. listEvents retains its own repostStatus map (above) because
    // the helper returns ids only; the status map drives the repostStatus
    // field on each returned model.
    const visibleEventIds = await this.listEventIdsForCalendar(calendar);

    const queryOptions: any = {
      where: {
        id: { [Op.in]: visibleEventIds },
      },
      include: [
        LocationEntity,
        EventScheduleEntity,
        MediaEntity,
        { model: EventSeriesEntity, include: [EventSeriesContentEntity] },
        {
          model: EventCategoryAssignmentEntity,
          as: 'categoryAssignments',
          include: [{
            model: EventCategoryEntity,
            as: 'category',
            include: [EventCategoryContentEntity],
          }],
        },
      ],
    };

    // Handle search parameter
    if (options?.search && options.search.trim()) {
      // Use LOWER() for case-insensitive search that works on both PostgreSQL and SQLite
      const searchTerm = options.search.trim().toLowerCase();
      queryOptions.include.push({
        model: EventContentEntity,
        as: 'content',  // Use the association alias
        where: {
          [Op.or]: [
            where(fn('LOWER', col('content.name')), {
              [Op.like]: `%${searchTerm}%`,
            }),
            where(fn('LOWER', col('content.description')), {
              [Op.like]: `%${searchTerm}%`,
            }),
          ],
        },
        required: true, // INNER JOIN to only include events with matching content
      });
    }
    else {
      // Always include content, but without search filter
      queryOptions.include.push(EventContentEntity);
    }

    // Handle category filter
    if (options?.categories && options.categories.length > 0) {
      // Find the category assignment include that we added above
      const categoryAssignmentInclude = queryOptions.include.find(
        (inc: any) => inc.model === EventCategoryAssignmentEntity || inc === EventCategoryAssignmentEntity,
      );

      if (categoryAssignmentInclude && typeof categoryAssignmentInclude === 'object') {
        // Add the filter to the existing category assignment include
        categoryAssignmentInclude.where = {
          category_id: {
            [Op.in]: options.categories,
          },
        };
        categoryAssignmentInclude.required = true; // INNER JOIN to only include events with matching categories
      }
    }


    const events = await EventEntity.findAll(queryOptions);

    const mappedEvents = events.map( (event) => {
      let e = event.toModel();
      if ( event.content ) {
        for ( let c of event.content ) {
          e.addContent( c.toModel() );
        }
      }
      if ( event.location ) {
        e.location = event.location.toModel();
      }
      if ( event.schedules ) {
        for ( let s of event.schedules ) {
          e.addSchedule( s.toModel() );
        }
      }

      // Map categories from eagerly loaded data
      // Access via getDataValue since we don't have a declared property
      const categoryAssignments = event.getDataValue('categoryAssignments') as EventCategoryAssignmentEntity[] | undefined;
      if (categoryAssignments) {
        e.categories = categoryAssignments.map(assignment => assignment.category.toModel());
      }

      e.repostStatus = repostStatusByEventId.get(e.id) ?? 'none';

      return e;
    });

    return mappedEvents.sort(compareEventsByStart);
  }

  generateEventId(): string {
    return uuidv4();
  }

  generateEventUrl(eventId: string): string {
    const domain = config.get('domain');
    return 'https://' + domain + '/events/' + eventId;
  }

  /**
   * Creates an event on a remote calendar by delegating to the AP domain's
   * typed publisher. The publisher owns activity construction, signing-actor
   * resolution, and remote response handling.
   *
   * @param account - The local account creating the event
   * @param remoteCalendarActor - The CalendarActor representing the remote calendar
   * @param eventParams - The parameters for the new event
   * @returns A promise that resolves to the created event (from remote response)
   */
  private async createRemoteEvent(
    account: Account,
    remoteCalendarActor: CalendarActor,
    eventParams: Record<string, any>,
  ): Promise<CalendarEvent> {
    const eventId = this.generateEventId();
    return this.activityPubInterface!.publishEventCreate(
      account,
      { eventId, eventParams },
      remoteCalendarActor,
    );
  }

  /**
   * Updates an event on a remote calendar by delegating to the AP domain's
   * typed publisher (fire-and-forget). Constructs a local CalendarEvent
   * representation from the inputs for the caller — the publisher returns
   * void.
   *
   * @param account - The local account updating the event
   * @param remoteCalendarActor - The CalendarActor representing the remote calendar
   * @param eventId - The ID of the event to update
   * @param eventParams - The updated event parameters
   * @returns A promise that resolves to a local representation of the updated event
   */
  private async updateRemoteEventViaActivityPub(
    account: Account,
    remoteCalendarActor: CalendarActor,
    eventId: string,
    eventParams: Record<string, any>,
  ): Promise<CalendarEvent> {
    await this.activityPubInterface!.publishEventUpdate(
      account,
      { eventId, eventParams },
      remoteCalendarActor,
    );

    // Construct a local representation of the updated event for the caller.
    const event = new CalendarEvent(
      eventId,
      remoteCalendarActor.id,
      this.generateEventUrl(eventId),
      false,
    );

    if (eventParams.content) {
      for (const [language, content] of Object.entries(eventParams.content)) {
        // A null entry is a removed translation, forwarded to the remote
        // calendar as-is; it has no content to reflect locally.
        if (!content) {
          continue;
        }
        const contentObj = content as any;
        event.addContent(new CalendarEventContent(language, contentObj.name || '', contentObj.description || ''));
      }
    }

    return event;
  }

  /**
   * Deletes an event on a remote calendar by delegating to the AP domain's
   * typed publisher (fire-and-forget).
   *
   * @param account - The local account deleting the event
   * @param remoteCalendarActor - The CalendarActor representing the remote calendar
   * @param eventId - The ID of the event to delete
   * @returns A promise that resolves when the delete is enqueued
   */
  private async deleteRemoteEventViaActivityPub(
    account: Account,
    remoteCalendarActor: CalendarActor,
    eventId: string,
  ): Promise<void> {
    await this.activityPubInterface!.publishEventDelete(account, eventId, remoteCalendarActor);
  }

  /**
     * Creates a new event for the provided account.
     *
     * The `context` originator-context parameter decides how `imageAlt` is
     * handled: `{ source: 'import' }` (the ICS-import sync orchestrator)
     * normalizes an invalid alt text away, because a rejection there has no
     * one to reach; the default `'user'` context rejects it. Origin-provenance
     * bookkeeping does not branch here — it lives on the sibling
     * EventImportOriginEntity written by the orchestrator in the same
     * transaction.
     *
     * @param account - account the event belongs to
     * @param eventParams - the parameters for the new event
     * @returns a promise that resolves to the created Event
     */
  async createEvent(
    account: Account,
    eventParams: Record<string, any>,
    context: EventOriginatorContext = DEFAULT_ORIGINATOR_CONTEXT,
    tx?: Transaction,
  ): Promise<CalendarEvent> {
    const untrusted = context.source === 'import';

    // Bounds-check media transform values before any persistence.
    validateMediaTransform(eventParams);

    // One zone per event (DEC-023 rule 6), before anything reads the schedules, so
    // the remote-calendar delegation below sends one zone too.
    if (eventParams.schedules) {
      eventParams.schedules = normalizeScheduleZones(eventParams.schedules);
    }

    // Validate every language's imageAlt before the event row or any content
    // row is written — the per-language loop below throws, and this method
    // holds no transaction when called without one. Import writes normalize
    // instead of throwing, so they skip the pre-pass.
    if (!untrusted) {
      validateContentLanguages(eventParams.content);
      validateContentImageAlts(eventParams.content);
      validateSchedulesByDay(eventParams.schedules);
      validateSchedulesWithinLimits(eventParams.schedules);
      validateSchedulesEndTime(eventParams.schedules);
    }

    const calendar = await this.calendarService.getCalendar(eventParams.calendarId);
    const calendars = await this.calendarService.editableCalendarsForUser(account);

    // Check if this is a local calendar
    if (calendar) {
      if (!calendars.some(c => c.id == calendar.id)) {
        throw new InsufficientCalendarPermissionsError('Insufficient permissions to modify events in this calendar');
      }
      // Continue with local event creation below
    }
    else {
      // Calendar not found locally - check if it's a remote calendar we have access to.
      // Look up the CalendarActorEntity by the provided calendar UUID, then find membership.
      const calendarActor = await this.activityPubInterface!.findCalendarActorByCalendarId(eventParams.calendarId);
      if (calendarActor) {
        const remoteMembership = await CalendarMemberEntity.findOne({
          where: {
            account_id: account.id,
            calendar_actor_id: calendarActor.id,
            calendar_id: null, // Ensure this is remote calendar membership
          },
          include: [{ association: 'calendarActor' }],
        });

        if (remoteMembership && remoteMembership.calendarActor) {
          // This is a remote calendar - delegate to remote event creation
          const remoteCalendarActor = remoteMembership.calendarActor.toModel();
          return this.createRemoteEvent(account, remoteCalendarActor, withoutAudience(eventParams));
        }
      }

      throw new CalendarNotFoundError('Calendar for event does not exist');
    }

    eventParams.id = this.generateEventId();
    eventParams.calendarId = calendar.id;

    // Validate + normalize externalUrl / urlPrompt pair before constructing
    // the model so the canonicalized values are what gets persisted.
    const normalizedExternalUrl = normalizeExternalUrl(eventParams.externalUrl);
    const validatedUrlPrompt = validateUrlPrompt(eventParams.urlPrompt);
    validateExternalUrlPair(normalizedExternalUrl, validatedUrlPrompt);
    eventParams.externalUrl = normalizedExternalUrl;
    eventParams.urlPrompt = validatedUrlPrompt;

    // Without an answer, a new event takes its calendar's default.
    eventParams.audience = eventParams.audience === undefined
      ? calendar.defaultEventAudience
      : validateAudience(eventParams.audience);

    const event = CalendarEvent.fromObject(eventParams);
    // A new event is always scheduled, whatever the request or a duplicated
    // cancelled event carries.
    event.status = 'scheduled';
    if ( calendar.urlName.length > 0 ) {
      event.eventSourceUrl = '/' + calendar.urlName + '/' + event.id;
    }
    else {
      event.eventSourceUrl = '';
    }

    const eventEntity = EventEntity.fromModel(event);

    // Handle locationId (reference to existing location)
    if (eventParams.locationId) {
      // Validate that location exists and belongs to this calendar
      const location = await this.locationService.getLocationById(calendar, eventParams.locationId);
      if (!location) {
        throw new Error('Location not found or does not belong to this calendar');
      }

      eventEntity.location_id = eventParams.locationId;
      event.locationId = eventParams.locationId;
      event.location = location;
    }
    // Fallback to embedded location object (for backward compatibility)
    else if( eventParams.location ) {
      // Validate location hierarchy before processing
      const location = EventLocation.fromObject(eventParams.location);
      const validationErrors = validateLocationHierarchy(location);
      if (validationErrors.length > 0) {
        throw new LocationValidationError(validationErrors);
      }

      let locationEntity = await this.locationService.findOrCreateLocation(calendar, eventParams.location);
      eventEntity.location_id = locationEntity.id;
      event.location = locationEntity;
    }

    // Cross-entity invariant: when spaceId is supplied, the Space must belong
    // to the event's Place. Resolve the effective parent locationId from
    // (1) the payload's explicit locationId, (2) the embedded location object's
    // id (after findOrCreateLocation has run above and set eventEntity.location_id),
    // or (3) reject — a Space cannot be validated without a parent Place.
    // Validation MUST run before space_id is written, otherwise an attacker
    // could submit a foreign spaceId without a locationId and bypass the check
    // (cross-calendar IDOR). No-op when spaceId is null/undefined.
    //
    // After the client wire fix, toObject() emits both spaceId and
    // space:{id}, so the spaceId branch fires on the create path. The
    // space:{id} fallback is defense-in-depth for federation inbound (where
    // the canonical wire shape is space:{id} only, no top-level spaceId).
    if (eventParams.spaceId) {
      const effectiveLocationId = eventParams.locationId ?? eventEntity.location_id ?? null;
      if (!effectiveLocationId) {
        throw new SpaceLocationMismatchError(
          eventParams.spaceId,
          'unknown',
          'unknown',
          `Space ${eventParams.spaceId} cannot be attached to an event without a parent Place`,
        );
      }
      await this.validateSpaceMatchesPlace(effectiveLocationId, eventParams.spaceId);
      // Only write space_id after the invariant has been validated.
      eventEntity.space_id = eventParams.spaceId;
    }
    else if (eventParams.space?.id) {
      // Federation inbound / legacy shape: space:{id} object but no top-level spaceId.
      // Defense-in-depth IDOR guard — validate before writing.
      const effectiveLocationId = eventParams.locationId ?? eventEntity.location_id ?? null;
      if (!effectiveLocationId) {
        throw new SpaceLocationMismatchError(
          eventParams.space.id,
          'unknown',
          'unknown',
          `Space ${eventParams.space.id} cannot be attached to an event without a parent Place`,
        );
      }
      await this.validateSpaceMatchesPlace(effectiveLocationId, eventParams.space.id);
      eventEntity.space_id = eventParams.space.id;
    }

    // Handle media attachment
    if (eventParams.mediaId) {
      // Verify the media belongs to the same calendar via MediaInterface
      const media = await this.mediaInterface?.getMediaById(eventParams.mediaId);

      if (!media || media.calendarId !== calendar.id) {
        throw new Error('Media not found or does not belong to this calendar');
      }
      eventEntity.media_id = media.id;
      event.media = media;
    }

    await eventEntity.save({ transaction: tx });

    // Notify media domain that media has been attached to an event.
    if (eventEntity.media_id) {
      const mediaId = eventEntity.media_id;
      emitAfterTx(this.eventBus, 'mediaAttachedToEvent', { mediaId, eventId: event.id }, tx);
    }

    if ( eventParams.content ) {
      for( let [language,content] of Object.entries(eventParams.content) ) {
        event.addContent(await this.createEventContent(event.id, language, content as Record<string,any>, tx, { untrusted }));
      }
    }

    if ( eventParams.schedules ) {
      event.schedules = []; // "fromObject" auto-creates schedules, but we need to create them in the db
      for( let schedule of eventParams.schedules ) {
        event.addSchedule(await this.createEventSchedule(event.id, schedule as Record<string,any>, tx));
      }
    }

    emitAfterTx(this.eventBus, 'eventCreated', { calendar, event }, tx);
    return event;
  }

  async createEventSchedule(eventId: string, scheduleParams: Record<string,any>, tx?: Transaction): Promise<CalendarEventSchedule> {
    const { schedule, entity } = buildNewSchedule(eventId, scheduleParams);
    await entity.save({ transaction: tx });
    return schedule;
  }

  /**
   * Writes several new schedules of an event in one statement, each converted as
   * {@link createEventSchedule} does. For the inbound paths, whose lists come
   * from a peer.
   *
   * @param eventId - Event the rows belong to
   * @param scheduleParams - Wire fields of each schedule
   * @param tx - Enclosing transaction, if any
   * @returns The schedules written, in the order given
   */
  async createEventSchedules(eventId: string, scheduleParams: Record<string,any>[], tx?: Transaction): Promise<CalendarEventSchedule[]> {
    const built = scheduleParams.map(params => buildNewSchedule(eventId, params));
    if (built.length > 0) {
      // bulkCreate skips the model's own checks, which a single save runs, unless asked.
      await EventScheduleEntity.bulkCreate(
        built.map(({ entity }) => entity.get({ plain: true })),
        { transaction: tx, validate: true },
      );
    }
    return built.map(({ schedule }) => schedule);
  }

  /**
   * Writes one language's content row for an event.
   *
   * This is the single funnel every content row passes through on creation,
   * which is where `imageAlt` is normalized. Two callers are on the inbound
   * federation path (addRemoteEvent, updateRemoteEvent), so the funnel has to
   * serve both trust levels:
   *
   * - Author-facing writes (default) reject an invalid alt text, so the error
   *   and the stored value never disagree.
   * - `untrusted` writes normalize it away instead. A peer's over-long or
   *   non-string alt text must not cost us the whole inbound event.
   *
   * What `untrusted` actually discriminates is **recourse, not provenance**:
   * is there anyone to return an error to? Remote-in-provenance is not the
   * test, and neither is who pressed the button. The ICS import pipeline
   * (`context.source === 'import'` on createEvent / updateEvent) passes
   * `true`: even a user-initiated sync run surfaces only a sanitized run
   * outcome, so a field-level rejection has no one to reach and would roll
   * back the whole run instead. Author-facing request bodies, which can be
   * answered with a 400 naming the field, take the strict default. Pass
   * `true` only when a rejection would have nowhere to go.
   *
   * Scope: the flag governs `imageAlt` and `description`. An untrusted
   * description is cut to `EVENT_DESCRIPTION_MAX_LENGTH`; an author's is
   * left to the request body size limit. `name` and `accessibilityInfo` on the
   * same call get nothing from it.
   *
   * @param {string} eventId - Event the content row belongs to
   * @param {string} language - Language code for this row
   * @param {Record<string,any>} contentParams - Content fields for this language
   * @param {Transaction} [tx] - Enclosing transaction, if any
   * @param {object} [options] - Write options
   * @param {boolean} [options.untrusted] - True when there is no caller to
   *   return a validation error to, so invalid `imageAlt` must be normalized
   *   away rather than rejected and an over-long `description` is cut
   * @returns {Promise<CalendarEventContent>} The content that was written
   */
  async createEventContent(eventId: string, language: string, contentParams: Record<string,any>, tx?: Transaction, options: { untrusted?: boolean } = {}): Promise<CalendarEventContent> {
    contentParams.language = language;
    contentParams.imageAlt = options.untrusted
      ? sanitizeImageAlt(contentParams.imageAlt)
      : validateImageAlt(contentParams.imageAlt);
    if (options.untrusted) {
      contentParams.description = truncateDescription(contentParams.description);
    }
    const content = CalendarEventContent.fromObject(contentParams);

    const contentEntity = EventContentEntity.fromModel(content);
    contentEntity.id = uuidv4();
    contentEntity.event_id = eventId;
    await contentEntity.save({ transaction: tx });

    return content;
  }

  /**
   * Updates the event with the provided id.
   *
   * Schedule semantics — two disjoint classes of EventScheduleEntity rows
   * coexist per event:
   *
   *   1. Positive schedules (is_exclusion=false): the RRULE-bearing rows
   *      that define when the event recurs. These are owned by the event
   *      editor and may be freely replaced from the request payload.
   *
   *   2. Exclusion schedules (is_exclusion=true): cancellation markers for
   *      individual occurrences (created via the cancel-instance flow on
   *      EventInstanceService). These are NOT owned by the generic edit
   *      surface and must survive unrelated event edits. A payload may echo
   *      one of this event's existing exclusions back by id (so a GET body
   *      can be PUT back); the echo is ignored and never written. Any other
   *      exclusion entry is rejected with a 400 ValidationError.
   *
   * Both rules are enforced by {@link reconcileSchedules}, the single guard
   * site, which loads all existing rows scoped strictly by event_id,
   * partitions the payload against them before any schedule write, applies the
   * payload's positive schedules, and moves or removes exclusions only as
   * the schedule edit requires.
   *
   * Atomicity: when the caller passes no transaction, the update opens its
   * own, so content, schedule, cancellation and event-row writes commit
   * together or not at all, and `eventUpdated` fires only after commit. A
   * caller-supplied transaction is used as given. Location, space and media
   * resolution run before the transaction opens because `findOrCreateLocation`
   * opens its own.
   *
   * @param eventId - the id of the event to update
   * @param eventParams - the parameters and values to update for the event
   * @param tx - optional transaction to join instead of opening one
   * @returns a promise that resolves to the Event
   */
  async updateEvent(
    account: Account,
    eventId: string,
    eventParams: Record<string, any>,
    context: EventOriginatorContext = DEFAULT_ORIGINATOR_CONTEXT,
    tx?: Transaction,
  ): Promise<CalendarEvent> {
    // Validate eventId parameter
    if (!eventId || (typeof eventId === 'string' && eventId.trim() === '')) {
      throw new ValidationError('Event ID is required');
    }

    if (!isValidUuidV4(eventId)) {
      throw new ValidationError('Invalid UUID format in event ID');
    }

    // Bounds-check media transform values before any persistence.
    validateMediaTransform(eventParams);

    const untrusted = context.source === 'import';

    // Validate every language's imageAlt before the first content row is
    // updated. Without this, an over-long alt text on the second language
    // would 400 the request with the first language's edit already saved.
    // Import writes normalize instead of throwing, so they skip the pre-pass.
    if (!untrusted) {
      validateContentLanguages(eventParams.content);
      validateContentImageAlts(eventParams.content);
      validateSchedulesByDay(eventParams.schedules);
      validateSchedulesEndTime(eventParams.schedules);
    }

    const eventEntity = await EventEntity.findByPk(eventId);

    // If event not found locally, check if this is a remote event the user can update
    if (!eventEntity) {
      // Check if the user has remote calendar membership for the specified calendarId
      if (eventParams.calendarId) {
        const calendarActor = await this.activityPubInterface!.findCalendarActorByCalendarId(eventParams.calendarId);
        if (calendarActor) {
          const remoteMembership = await CalendarMemberEntity.findOne({
            where: {
              account_id: account.id,
              calendar_actor_id: calendarActor.id,
              calendar_id: null, // Ensure this is remote calendar membership
            },
            include: [{ association: 'calendarActor' }],
          });

          if (remoteMembership && remoteMembership.calendarActor) {
            // This is a remote calendar event - delegate to remote update
            const remoteCalendarActor = remoteMembership.calendarActor.toModel();
            // No stored rows to merge with here, so the payload is normalized
            // as sent; the owning instance normalizes again after its merge.
            if (eventParams.schedules) {
              eventParams.schedules = normalizeScheduleZones(eventParams.schedules);
            }
            return this.updateRemoteEventViaActivityPub(account, remoteCalendarActor, eventId, withoutAudience(eventParams));
          }
        }
      }
      throw new EventNotFoundError('Event not found');
    }

    // Remote events stored locally (calendar_id is null) cannot be updated through this method
    if (!eventEntity.calendar_id) {
      throw new InsufficientCalendarPermissionsError('Cannot update remote events through this method');
    }

    const calendar = await this.calendarService.getCalendar(eventEntity.calendar_id);
    if ( ! calendar ) {
      throw new CalendarNotFoundError('Calendar for event does not exist');
    }

    const calendars = await this.calendarService.editableCalendarsForUser(account);
    if ( ! calendars.some(c => c.id == calendar.id) ) {
      throw new InsufficientCalendarPermissionsError('Insufficient permissions to modify events in this calendar');
    }

    let event = eventEntity.toModel();

    // Validate + normalize externalUrl / urlPrompt pair. Only consider a field
    // "being changed" when its key is explicitly present in the payload — an
    // absent key means "leave the stored value alone".
    const urlKeyPresent = Object.prototype.hasOwnProperty.call(eventParams, 'externalUrl');
    const promptKeyPresent = Object.prototype.hasOwnProperty.call(eventParams, 'urlPrompt');
    if (urlKeyPresent || promptKeyPresent) {
      const rawUrl = urlKeyPresent ? eventParams.externalUrl : event.externalUrl;
      const rawPrompt = promptKeyPresent ? eventParams.urlPrompt : event.urlPrompt;
      const normalizedExternalUrl = normalizeExternalUrl(rawUrl);
      const validatedUrlPrompt = validateUrlPrompt(rawPrompt);
      validateExternalUrlPair(normalizedExternalUrl, validatedUrlPrompt);
      event.externalUrl = normalizedExternalUrl;
      event.urlPrompt = validatedUrlPrompt;
      eventEntity.external_url = normalizedExternalUrl;
      eventEntity.url_prompt = validatedUrlPrompt;
    }

    if (Object.prototype.hasOwnProperty.call(eventParams, 'audience')) {
      event.audience = validateAudience(eventParams.audience);
      eventEntity.audience = event.audience;
    }

    // Handle locationId (reference to existing location) if present
    if (eventParams.hasOwnProperty('locationId')) {
      if (eventParams.locationId === null) {
        // Clear the location
        eventEntity.location_id = null;
        event.locationId = null;
        event.location = null;
      }
      else {
        // Validate that location exists and belongs to this calendar
        const location = await this.locationService.getLocationById(calendar, eventParams.locationId);
        if (!location) {
          throw new Error('Location not found or does not belong to this calendar');
        }

        eventEntity.location_id = eventParams.locationId;
        event.locationId = eventParams.locationId;
        event.location = location;
      }
    }
    // Fallback to embedded location object (for backward compatibility)
    else if ( eventEntity.location_id && ! eventParams.location ) {
      eventEntity.location_id = null;
      event.location = null;
    }
    else if( eventParams.location ) {
      // Validate location hierarchy before processing
      const location = EventLocation.fromObject(eventParams.location);
      const validationErrors = validateLocationHierarchy(location);
      if (validationErrors.length > 0) {
        throw new LocationValidationError(validationErrors);
      }

      let locationEntity = await this.locationService.findOrCreateLocation(calendar, eventParams.location);
      eventEntity.location_id = locationEntity.id;
      event.location = locationEntity;
    }

    // Cross-entity invariant: when spaceId is supplied, the Space must belong
    // to the event's Place. Resolve the effective parent locationId from
    // (1) the payload's explicit locationId, (2) the persisted location_id
    // on the event entity (which the location-handling block above just
    // refreshed if locationId or location was supplied), or (3) reject — a
    // Space cannot be validated without a parent Place. Validation MUST run
    // before space_id is written, otherwise an attacker could submit a foreign
    // spaceId without a locationId and bypass the check (cross-calendar IDOR).
    //
    // Persist space_id semantics:
    //   1. spaceId explicitly provided → validate, then write it
    //   2. space:{id} object provided (no top-level spaceId) → validate, then
    //      write it (federation/legacy client shape)
    //   3. spaceId explicitly null → clear space_id
    //   4. spaceId omitted but locationId is being changed → clear space_id
    //      (whole-venue fallback: the prior Space belonged to the prior Place
    //      and is no longer valid against the new Place)
    //   5. spaceId omitted and locationId unchanged → leave space_id alone
    // Resolve the incoming space identifier to a canonical spaceId string.
    // The client sends either a top-level `spaceId` (current wire contract)
    // or a nested `space:{id}` object (federation / legacy shape).
    // Whichever is present, validate before writing (IDOR guard) and eagerly
    // load the space model so the returned `event.space` is populated without
    // a second DB round-trip.
    const incomingSpaceId: string | null = eventParams.spaceId ?? eventParams.space?.id ?? null;
    if (incomingSpaceId) {
      const effectiveLocationId = eventParams.hasOwnProperty('locationId')
        ? eventParams.locationId
        : eventEntity.location_id;
      if (!effectiveLocationId) {
        throw new SpaceLocationMismatchError(
          incomingSpaceId,
          'unknown',
          'unknown',
          `Space ${incomingSpaceId} cannot be attached to an event without a parent Place`,
        );
      }
      await this.validateSpaceMatchesPlace(effectiveLocationId, incomingSpaceId);
      // Only write space_id after the invariant has been validated.
      eventEntity.space_id = incomingSpaceId;
      // Populate the returned model so callers see event.space without a
      // second getEventById round-trip. The space entity was validated above
      // so it exists; re-load with content so toModel() has full content.
      const spaceEntity = await LocationSpaceEntity.findByPk(incomingSpaceId, {
        include: [LocationSpaceContentEntity],
      });
      if (spaceEntity) {
        event.space = spaceEntity.toModel();
      }
    }
    else if (eventParams.hasOwnProperty('spaceId')) {
      // Explicit null clears space_id.
      eventEntity.space_id = null;
      event.space = null;
    }
    else if (eventParams.hasOwnProperty('locationId')) {
      eventEntity.space_id = null;
      event.space = null;
    }

    // Handle media updates
    let newMediaAttached = false;
    if (eventParams.hasOwnProperty('mediaId')) {
      if (eventParams.mediaId) {
        // Verify the media belongs to the same calendar via MediaInterface
        const media = await this.mediaInterface?.getMediaById(eventParams.mediaId);

        if (!media || media.calendarId !== calendar.id) {
          throw new Error('Media not found or does not belong to this calendar');
        }
        newMediaAttached = eventEntity.media_id !== media.id;
        eventEntity.media_id = media.id;
        event.media = media;
      }
      else {
        // Remove media if mediaId is null/empty
        eventEntity.media_id = '';
        event.media = null;
      }
    }

    if (eventParams.mediaFocalPointX !== undefined) {
      eventEntity.media_focal_point_x = eventParams.mediaFocalPointX;
    }
    if (eventParams.mediaFocalPointY !== undefined) {
      eventEntity.media_focal_point_y = eventParams.mediaFocalPointY;
    }
    if (eventParams.mediaZoom !== undefined) {
      eventEntity.media_zoom = eventParams.mediaZoom;
    }

    // Everything below writes. Run it in one transaction so a refused or failed
    // update leaves no partial content, schedule or cancellation state, and
    // domain events fire only after commit. Location, space and media
    // resolution happen above: findOrCreateLocation opens its own transaction,
    // which must not nest inside this one.
    const run = async (t: Transaction) => {
      if ( eventParams.content ) {
        for( let [language,content] of Object.entries(eventParams.content) ) {
          let contentEntity = await EventContentEntity.findOne({
            where: { event_id: eventId, language: language },
            transaction: t,
          });

          if ( contentEntity ) {

            if ( ! content ) {
              await contentEntity.destroy({ transaction: t });
              continue;
            }

            let c = content as Record<string,any>;
            delete c.language;

            if ( Object.keys(c).length === 0 ) {
              await contentEntity.destroy({ transaction: t });
              continue;
            }

            // Support both 'name' and 'title' field names for API compatibility
            const name = c.name || c.title;
            await contentEntity.update({
              name: name,
              description: untrusted ? truncateDescription(c.description) : c.description,
              accessibility_info: c.accessibilityInfo ?? '',
              // Both map nullish to '', matching the `?? ''` idiom above: an
              // omitted alt text clears the stored one.
              image_alt: untrusted ? sanitizeImageAlt(c.imageAlt) : validateImageAlt(c.imageAlt),
            }, { transaction: t });
            event.addContent(contentEntity.toModel());
          }
          else {
            if ( !content ) {
              continue;
            }

            let c = content as Record<string,any>;
            delete c.language;

            if ( Object.keys(c).length > 0 ) {
              event.addContent(await this.createEventContent(eventId, language, c, t, { untrusted }));
            }
          }
        }
      }

      if ( eventParams.schedules ) {
        await this.reconcileSchedules(eventId, eventParams.schedules, event, t, { untrusted });
      }

      // Originator-aware locally_edited flip: a user-driven update to an
      // imported event flips locally_edited=true on the sibling
      // EventImportOriginEntity row so subsequent sync runs know this event's
      // content has diverged from the upstream feed and should not be
      // overwritten. Import-driven updates leave locally_edited unchanged —
      // the sync orchestrator explicitly passes context.source='import' for
      // this case. Non-imported events have no origin row; the SELECT
      // returns null and the flip is a no-op.
      //
      // Note: entity hooks are deliberately NOT used for this rule — hooks
      // cannot distinguish caller intent. Service layer owns it. See
      // architecture-playbook.
      //
      // Cost: one extra SELECT + UPDATE per user-initiated edit of an imported
      // event. Accepted per epic DESIGN for structural purity — origin
      // provenance lives on the sibling table, not on EventEntity.
      if (context.source === 'user') {
        const origin = await EventImportOriginEntity.findOne({
          where: { event_id: eventEntity.id },
          transaction: t,
        });
        if (origin) {
          origin.locally_edited = true;
          await origin.save({ transaction: t });
        }
      }

      await eventEntity.save({ transaction: t });

      // Notify media domain that media has been attached to an event.
      if (newMediaAttached && eventEntity.media_id) {
        const mediaId = eventEntity.media_id;
        emitAfterTx(this.eventBus, 'mediaAttachedToEvent', { mediaId, eventId: event.id }, t);
      }

      emitAfterTx(this.eventBus, 'eventUpdated', { calendar, event }, t);
    };

    if (tx) {
      await run(tx);
    }
    else {
      await db.transaction(run);
    }

    return event;
  }

  /**
   * Cancels a whole event. The event keeps its dates, content and reposts;
   * it is not hidden. Cancelling a cancelled event changes nothing.
   *
   * A one-off event may already carry a shown cancellation of its only date.
   * That row is removed in the same write, so the event has one cancellation.
   *
   * @param account - The account cancelling; must be able to edit the event's calendar
   * @param eventId - The ID of the event to cancel
   * @returns the event as stored afterwards
   * @throws EventNotFoundError if no such event exists
   * @throws InsufficientCalendarPermissionsError if the event is remote, or
   *   the account cannot edit its calendar
   */
  async cancelEvent(account: Account, eventId: string): Promise<CalendarEvent> {
    return this.setEventStatus(account, eventId, 'cancelled');
  }

  /**
   * Restores a cancelled event to scheduled. Restoring a scheduled event
   * changes nothing. Cancellations of single dates are left as they are.
   *
   * @param account - The account restoring; must be able to edit the event's calendar
   * @param eventId - The ID of the event to restore
   * @returns the event as stored afterwards
   * @throws EventNotFoundError if no such event exists
   * @throws InsufficientCalendarPermissionsError if the event is remote, or
   *   the account cannot edit its calendar
   */
  async restoreEvent(account: Account, eventId: string): Promise<CalendarEvent> {
    return this.setEventStatus(account, eventId, 'scheduled');
  }

  /**
   * Writes an event's status and emits one `eventUpdated` if it changed.
   */
  private async setEventStatus(account: Account, eventId: string, status: EventStatus): Promise<CalendarEvent> {
    if (!eventId || (typeof eventId === 'string' && eventId.trim() === '')) {
      throw new ValidationError('Event ID is required');
    }

    if (!isValidUuidV4(eventId)) {
      throw new ValidationError('Invalid UUID format in event ID');
    }

    const eventEntity = await EventEntity.findByPk(eventId);
    if (!eventEntity) {
      throw new EventNotFoundError('Event not found');
    }

    // Only the owning instance may change a remote event's status.
    if (!eventEntity.calendar_id) {
      throw new InsufficientCalendarPermissionsError('Cannot change the status of a remote event');
    }

    const calendar = await this.calendarService.getCalendar(eventEntity.calendar_id);
    if (!calendar) {
      throw new EventNotFoundError('Event not found');
    }

    const calendars = await this.calendarService.editableCalendarsForUser(account);
    if (!calendars.some(c => c.id === calendar.id)) {
      throw new InsufficientCalendarPermissionsError('Insufficient permissions to modify events in this calendar');
    }

    const changed = await db.transaction(async (transaction) => {
      // Read under a row lock, so of two concurrent requests only one sees a
      // change to make and only one emits.
      const current = await EventEntity.findByPk(eventId, {
        transaction,
        lock: Transaction.LOCK.NO_KEY_UPDATE,
      });
      if (!current) {
        throw new EventNotFoundError('Event not found');
      }
      if (current.status === status) {
        return false;
      }

      await current.update({ status }, { transaction });
      if (status === 'cancelled') {
        await this.removeOneOffDateCancellation(eventId, transaction);
      }
      return true;
    });

    const event = await this.getEventById(eventId);
    if (changed) {
      // Instance rows hold no status, so they need no rebuild.
      this.eventBus.emit('eventUpdated', { calendar, event, skipRebuild: true });
    }
    return event;
  }

  /**
   * Removes the shown cancellation of a one-off event's only date. Does
   * nothing for any other event, and leaves a hidden date hidden.
   */
  private async removeOneOffDateCancellation(eventId: string, transaction: Transaction): Promise<void> {
    // Hiding a date writes its row without locking the event, so lock the rows:
    // a hide already being written is then seen as hidden, and kept. One that
    // read the row before this and saves after it is still lost.
    const rows = await EventScheduleEntity.findAll({
      where: { event_id: eventId },
      transaction,
      lock: Transaction.LOCK.UPDATE,
    });
    const positives = rows.filter(row => !row.is_exclusion);
    if (positives.length !== 1 || positives[0].frequency) {
      return;
    }

    // Exclusions are stored in UTC and the schedule in the event's zone, so
    // the stored digits differ; compare instants.
    const start = positives[0].toModel().startDate?.toMillis();
    if (start === undefined) {
      return;
    }
    for (const row of rows) {
      if (row.is_exclusion && !row.hide_from_public && row.toModel().startDate?.toMillis() === start) {
        await row.destroy({ transaction });
      }
    }
  }

  /**
   * Reconciles the positive (RRULE-bearing) schedules of an event with the
   * caller's incoming payload, while preserving any exclusion rows
   * (is_exclusion=true) that already exist on the event.
   *
   * Two disjoint classes of EventScheduleEntity rows coexist per event:
   *
   *   - Positive schedules (is_exclusion=false) — the RRULE-bearing rows that
   *     define when the event recurs. Owned by the generic event-edit surface
   *     and fully replaced from the payload on each update.
   *
   *   - Exclusion schedules (is_exclusion=true) — per-occurrence cancellation
   *     markers (EXDATE-style or RECURRENCE-ID overrides) produced by the
   *     cancel-instance flow. These are NOT part of the generic edit surface;
   *     editing unrelated event fields must never delete them.
   *
   * Once the positives are written, single-date cancellations follow the
   * edit (DEC-023 rule 7, {@link remapCancellations}): a row still on an
   * occurrence is kept, one whose occurrence moved is moved with it, and one
   * that no longer lines up with any occurrence is removed. The moves and
   * removals are written in the same transaction, and the returned model
   * carries the cancellations as they stand afterwards.
   *
   * This method is the update path's only guard on exclusion entries. Before
   * any write it partitions the payload against the event's stored rows: an
   * entry that echoes an existing exclusion by id with isException set (any
   * value but undefined, null or false) is skipped and never written; any
   * other entry with the flag set, a positive-flagged entry carrying an
   * exclusion's id, an id that names none of this event's rows or an id an
   * earlier entry named, or a payload that is not a list of objects, throws a
   * ValidationError. Every entry left on the positive path is written with
   * the flag false. Exclusion rows therefore change only through the remap,
   * never from payload contents. No payload id is used in a query. Scoping of
   * every query, update and destroy is strictly by event_id to prevent
   * cross-event leakage.
   *
   * @param eventId - the id of the event whose schedules are being reconciled
   * @param incomingSchedules - the schedule payloads from the client: the
   *        positives to keep, plus any echoed exclusions (an array with no
   *        positive clears all positives)
   * @param event - the CalendarEvent domain model being mutated; the written
   *        positives are added back to it, with the exclusions as they stand
   *        after the remap (moved rows at their new start, removed rows absent)
   * @param tx - the transaction every read and write runs in
   * @param options.untrusted - true for an import, whose schedules are stored
   *        as the feed gave them instead of being refused past a limit
   */
  async reconcileSchedules(
    eventId: string,
    incomingSchedules: any[],
    event: CalendarEvent,
    tx?: Transaction,
    options: { untrusted?: boolean } = {},
  ): Promise<void> {
    const rejectExclusion = () => new ValidationError(
      'Exclusion schedules cannot be created or modified through updateEvent',
    );
    // Anything but a list of objects cannot be partitioned: a string would
    // iterate into one bogus positive per character, a null entry would throw.
    if (!Array.isArray(incomingSchedules)
      || incomingSchedules.some(s => typeof s !== 'object' || s === null || Array.isArray(s))) {
      throw rejectExclusion();
    }

    // Load every schedule row for this event, scoped strictly by event_id
    // (never by calendar or owner) to guarantee we only touch rows belonging
    // to this event and can't leak into other events' cancellations.
    const existingSchedules = await EventScheduleEntity.findAll({
      where: { event_id: eventId },
      transaction: tx,
    });

    // Separate existing rows by class so exclusions are kept completely
    // outside the replace-from-payload codepath below.
    const existingExclusions = existingSchedules.filter(s => s.is_exclusion === true);
    const existingPositives = existingSchedules.filter(s => s.is_exclusion !== true);

    // Partition the whole payload before the first write, keyed on the
    // stored row's class. An exclusion echoed back by id with its flag set
    // (a client saving the GET body) is skipped: its contents are ignored and
    // never written. Any other exclusion entry, or a positive-flagged entry
    // carrying an exclusion's id, is rejected; one message for every case, so
    // the response reveals nothing about which ids exist.
    //
    // Any flag value other than undefined, null or false counts as exclusion
    // intent, because the storage layer coerces 'true' or 1 to true. Entries
    // that reach the positive path have the flag forced to false, so no row
    // written from the payload can become an exclusion whatever the check.
    //
    // A positive entry with an id must name one of this event's positive
    // rows. Checking that here, not in the write loop, keeps an unknown id
    // from failing after earlier entries were written and before the remap.
    // It may name each row once: a second entry would build on what the first
    // one wrote. Import entries carry no id, so this never refuses a feed.
    const exclusionIds = new Set(existingExclusions.map(s => s.id));
    const positiveIds = new Set(existingPositives.map(s => s.id));
    const namedIds = new Set<string>();
    const incomingPositiveSchedules: any[] = [];
    for (const schedule of incomingSchedules) {
      const flagged = schedule.isException !== undefined
        && schedule.isException !== null
        && schedule.isException !== false;
      const isEcho = Boolean(schedule.id) && exclusionIds.has(schedule.id);
      if (isEcho && flagged) {
        continue;
      }
      if (isEcho || flagged || (schedule.id && !positiveIds.has(schedule.id))) {
        throw rejectExclusion();
      }
      if (schedule.id) {
        if (namedIds.has(schedule.id)) {
          throw new ValidationError('schedules: a schedule can be listed only once');
        }
        namedIds.add(schedule.id);
      }
      incomingPositiveSchedules.push({ ...schedule, isException: false });
    }
    let unseenPositiveIds = existingPositives.map(s => s.id);
    // Snapshot before the loop: updating a row mutates its entity.
    const oldPositives = existingPositives.map(s => s.toModel());
    if (!options.untrusted) {
      validateSchedulesWithinLimits(incomingSchedules, oldPositives);
    }
    const newPositives: CalendarEventSchedule[] = [];

    // One zone per event (DEC-023 rule 6), chosen after the merge with the stored
    // rows so a partial entry cannot store a second zone. Instants do not
    // change, so the remap below sees the same occurrences either way.
    for (const { schedule, mergedZone } of normalizeUpdateSchedules(incomingPositiveSchedules, existingPositives)) {
      if (schedule.id) {
        // The partition above admits only ids of this event's positive rows.
        const scheduleEntity = existingPositives.find(s => s.id === schedule.id)!;

        unseenPositiveIds = unseenPositiveIds.filter(id => id !== schedule.id);

        // Parse incoming data through the model to get proper DateTime objects
        // and correct property name mapping (start → startDate, end → endDate)
        const parsed = CalendarEventSchedule.fromObject(schedule);

        // For non-recurring events, sync endDate to eventEndTime (same as createEventSchedule)
        if (!parsed.frequency && parsed.eventEndTime) {
          parsed.endDate = parsed.eventEndTime;
        }

        const byDayValue = parsed.byDay !== undefined && parsed.byDay.length > 0
          ? parsed.byDay.join(',')
          : scheduleEntity.by_day;

        // Use parsed model values for fields present in the request.
        // For clearable fields (end_date, count, frequency), check the raw
        // request keys to distinguish "explicitly cleared" from "not sent".
        // Raw key names: start/end/eventEndTime/frequency/interval/count.
        // is_exclusion is intentionally NOT written from the payload: this
        // helper is positive-only, and the partition above guarantees we
        // never see isException=true here.
        const zone = applyScheduleZone(schedule, parsed, scheduleEntity.timezone);
        const toStorage = EventScheduleEntity.toStorageDate;
        const newStartDate = toStorage(parsed.startDate) ?? scheduleEntity.start_date;
        const newFrequency = 'frequency' in schedule ? ((parsed.frequency as string) ?? null) : scheduleEntity.frequency;
        await scheduleEntity.update({
          timezone: zone,
          start_date: newStartDate,
          end_date: 'end' in schedule
            ? (toStorage(parsed.endDate) ?? null)
            : storedDateInZone(scheduleEntity.end_date, mergedZone, zone),
          event_end_time: 'eventEndTime' in schedule
            ? (toStorage(parsed.eventEndTime) ?? null)
            : storedDateInZone(scheduleEntity.event_end_time, mergedZone, zone),
          frequency: newFrequency,
          interval: 'interval' in schedule ? (parsed.interval ?? 0) : scheduleEntity.interval,
          count: 'count' in schedule ? (parsed.count ?? 0) : scheduleEntity.count,
          by_day: byDayValue,
        }, { transaction: tx });
        const updated = scheduleEntity.toModel();
        newPositives.push(updated);
        event.addSchedule(updated);
      }
      else {
        const created = await this.createEventSchedule(eventId, schedule, tx);
        newPositives.push(created);
        event.addSchedule(created);
      }
    }

    // Destroy only positive rows that were absent from the payload. The
    // destroy clause is double-scoped (id list AND event_id AND
    // is_exclusion not true, which takes a row stored with no flag) as
    // defense-in-depth so a bug elsewhere can never turn this into a
    // cross-event or cross-class delete.
    if (unseenPositiveIds.length > 0) {
      await EventScheduleEntity.destroy({
        where: {
          id: unseenPositiveIds,
          event_id: eventId,
          is_exclusion: { [Op.not]: true },
        },
        transaction: tx,
      });
    }

    // Cancellations follow the edit (DEC-023 rule 7). Every id the remap
    // returns is one of the event_id-scoped rows loaded above, and each write
    // is scoped by id, event_id and is_exclusion=true besides.
    const { move, remove } = remapCancellations(
      oldPositives, newPositives, existingExclusions.map(e => e.toModel()), eventId,
    );
    const moved = new Map<string, { start: DateTime; hidden: boolean }>();
    for (const { id, start, hidden } of move) {
      const exclusion = existingExclusions.find(e => e.id === id)!;
      // Written in the row's own storage convention (a UTC instant), so it
      // reads back as exactly the occurrence's instant and later cancel or
      // restore lookups by start_date still find it.
      const rowStart = start.setZone(exclusion.timezone || 'UTC');
      const values: Record<string, unknown> = { start_date: EventScheduleEntity.toStorageDate(rowStart) };
      if (hidden !== exclusion.hide_from_public) {
        values.hide_from_public = hidden;
      }
      await EventScheduleEntity.update(values, {
        where: { id, event_id: eventId, is_exclusion: true },
        transaction: tx,
      });
      moved.set(id, { start: rowStart, hidden });
    }
    if (remove.length > 0) {
      await EventScheduleEntity.destroy({
        where: { id: remove, event_id: eventId, is_exclusion: true },
        transaction: tx,
      });
    }

    // Re-attach the exclusion rows as they now stand, so downstream consumers
    // (and the emitted eventUpdated payload) see the full, accurate schedule
    // list: moved rows at their new start, removed rows absent.
    for (const exclusion of existingExclusions) {
      if (remove.includes(exclusion.id)) {
        continue;
      }
      const model = exclusion.toModel();
      const moveTo = moved.get(exclusion.id);
      if (moveTo) {
        model.startDate = moveTo.start;
        model.hideFromPublic = moveTo.hidden;
      }
      event.addSchedule(model);
    }
  }

  /**
   * Add a new event from a remote calendar.
   * Remote events have calendar_id = null since they don't belong to a local calendar.
   * The AP origin information is tracked separately in EventObjectEntity.
   *
   * @param calendar - the local calendar context (used for location storage)
   * @param eventParams - the parameters for the new event
   * @returns a promise that resolves to the created Event
   */
  async addRemoteEvent(calendar: Calendar, eventParams:Record<string,any>): Promise<CalendarEvent> {
    if ( ! eventParams.id ) {
      throw new Error('Event id is required');
    }
    // Validate event id format
    // Accept: UUID only, or full URL formats
    if ( eventParams.id.match(/^([0-9a-f-]+|https:\/\/[^\/]+(\/calendars\/[^\/]+)?\/events\/[0-9a-f-]+)$/) === null ) {
      throw new Error('Invalid event id');
    }

    // If calendarId is explicitly provided (e.g., from a cross-instance editor),
    // preserve it. Otherwise, set to null for traditional remote federated events.
    if (!eventParams.calendarId) {
      eventParams.calendarId = null;
    }

    // A peer's language keys are folded to bare ISO 639-1 codes (or dropped)
    // before anything reads them; a peer cannot be shown a validation error.
    if (eventParams.content) {
      eventParams.content = foldContentLanguages(eventParams.content);
    }

    // Entries that are not objects are left out. A value that is not a list, or
    // a list of only such entries, is read as none sent.
    eventParams.schedules = readableScheduleEntries(eventParams.schedules);

    // Filtered first, so a schedule that is not stored is never the base
    // schedule. One zone per event (DEC-023 rule 6): a peer may send several.
    // Every entry becomes a new row, so the ids it came with mean nothing here.
    if (eventParams.schedules) {
      eventParams.schedules = withoutScheduleIds(withBooleanExclusionFlags(eventParams.schedules));
      eventParams.schedules = storableInboundSchedules(eventParams.id, eventParams.schedules);
      eventParams.schedules = schedulesWithinLimits(eventParams.id, eventParams.schedules);
      eventParams.schedules = normalizeScheduleZones(eventParams.schedules);
    }

    const event = CalendarEvent.fromObject(eventParams);
    const eventEntity = EventEntity.fromModel(event);

    // Branch on origin_uri to dedup AP-originated Places/Spaces.
    // When the inbound Place carries a pavillion:place.id (origin_uri), two
    // events sharing that id resolve to the same LocationEntity row. Falls
    // back to the existing flat-create path for non-aware peers.
    const resolved = await this.resolveRemoteLocationAndSpace(calendar, eventParams);
    if (resolved.location) {
      eventEntity.location_id = resolved.location.id;
      event.location = resolved.location;
    }
    if (resolved.space) {
      eventEntity.space_id = resolved.space.id;
    }

    await eventEntity.save();

    if ( eventParams.content ) {
      for( let [language,content] of Object.entries(eventParams.content) ) {
        // untrusted: the content came off the wire from a peer, so an invalid
        // field is normalized away rather than rejecting the whole event.
        event.addContent(await this.createEventContent(event.id, language, content as Record<string,any>, undefined, { untrusted: true }));
      }
    }

    if ( eventParams.schedules ) {
      // Replaces the ones fromObject made, which would count twice when expanded.
      event.schedules = await this.createEventSchedules(event.id, eventParams.schedules);
    }

    // Emit eventCreated with calendar:null so the calendar-domain
    // buildEventInstances handler materializes the canonical event_instance
    // rows for this remote-origin event. The null calendar is intentional:
    // the AP eventCreated handler early-returns on it, preventing an
    // outbound Announce loop back to federation.
    this.eventBus.emit('eventCreated', { calendar: null, event });

    return event;
  }

  /**
   * Update a remote event with new data from a federated Update activity.
   * This is called when receiving an Update activity via ActivityPub.
   *
   * When schedules are sent, they replace a remote copy's outright; on an event
   * this instance owns, entries that name a stored row by id update it.
   *
   * Content, schedule and event-row writes commit together or not at all. A
   * place or space the update resolves is written before them, and stays.
   *
   * @param calendar - the local calendar receiving this update (for location context)
   * @param eventParams - the updated event parameters
   * @returns a promise that resolves to the updated Event
   */
  async updateRemoteEvent(calendar: Calendar, eventParams: Record<string,any>): Promise<CalendarEvent> {

    const eventEntity = await EventEntity.findByPk(eventParams.id);

    if (!eventEntity) {
      throw new EventNotFoundError(`Remote event ${eventParams.id} not found for update`);
    }

    // SECURITY: a locally-owned event may only be written through the
    // calendar that owns it. Remote copies (calendar_id null) are updated
    // through whichever local calendar received the federated Update, so
    // they are not held to this check.
    if (eventEntity.calendar_id !== null && eventEntity.calendar_id !== calendar.id) {
      throw new InsufficientCalendarPermissionsError(`Event ${eventParams.id} does not belong to calendar ${calendar.id}`);
    }

    // Resolve the place and space through the dedup helper: origin_uri-bearing
    // Places route to findOrCreatePlaceByOriginUri, the rest fall back to the
    // flat-create path. Same branching applies to space. The helper takes no
    // transaction parameter, so it runs before the transaction rather than
    // joining it implicitly.
    const resolved = eventParams.location
      ? await this.resolveRemoteLocationAndSpace(calendar, eventParams)
      : null;

    // Filtered first, so an entry that is not stored neither picks the base
    // schedule nor keeps the stored row it names. Trimmed before the transaction
    // too, so the row lock and its connection are held only for what is written.
    //
    // A remote copy's schedules are replaced by the ones sent: its row ids are
    // this instance's own, so an id from the peer names none of them, and an entry
    // is never completed from a stored row. Only an event this instance owns,
    // edited by a remote editor, is matched by id, and there neither a missing
    // start nor a limit leaves out an entry that names a stored row. Which rows
    // those are is read here, ahead of the lock; a row's kind never changes, and
    // the ids are checked again under it.
    //
    // Nothing on this instance may reference a remote copy's schedule rows by
    // id: every Update that carries schedules deletes them and writes new ones.
    //
    // Entries that are not objects are left out. A value that is not a list, or a
    // list of only such entries, is read as none sent, which leaves the rows alone.
    let incomingSchedules: any[] | null = readableScheduleEntries(eventParams.schedules) ?? null;
    if (incomingSchedules) {
      incomingSchedules = withBooleanExclusionFlags(incomingSchedules);
      const storedKinds = new Map<string, boolean>();
      if (eventEntity.calendar_id === null) {
        incomingSchedules = withoutScheduleIds(incomingSchedules);
      }
      else {
        const storedRows = await EventScheduleEntity.findAll({
          where: { event_id: eventEntity.id },
          attributes: ['id', 'is_exclusion'],
        });
        storedRows.forEach(row => storedKinds.set(row.id, row.is_exclusion === true));
        incomingSchedules = matchedToStoredRows(incomingSchedules, storedKinds);
      }
      const storedIds = new Set(storedKinds.keys());
      incomingSchedules = storableInboundSchedules(eventEntity.id, incomingSchedules, storedIds);
      // Before the trim, which could otherwise leave out the entry to refuse.
      assertSchedulesStored(incomingSchedules, storedIds);
      incomingSchedules = schedulesWithinLimits(eventEntity.id, incomingSchedules, storedIds);
    }

    return db.transaction(async (tx) => {
      // One update at a time per event, so each replaces the rows the last
      // one left: a peer delivers to every following calendar's inbox.
      // NO KEY UPDATE, not UPDATE: an instance rebuild inserting rows for this
      // event must not wait on it. SQLite has no row locks and ignores this.
      const lockedEntity = await EventEntity.findByPk(eventEntity.id, { transaction: tx, lock: Transaction.LOCK.NO_KEY_UPDATE });
      if (!lockedEntity) {
        throw new EventNotFoundError(`Remote event ${eventParams.id} not found for update`);
      }

      // Present only when the event's own origin sent it; absent leaves the
      // stored status alone. Set before toModel() so the returned event agrees.
      if (eventParams.status) {
        lockedEntity.status = eventParams.status;
      }

      // Likewise present only when the event's own calendar sent it. The
      // returned event's audience picks how a repost's Update is addressed.
      if (isEventAudience(eventParams.audience)) {
        lockedEntity.audience = eventParams.audience;
      }

      const event = lockedEntity.toModel();

      // Update content translations. Peer language keys are folded to bare
      // ISO 639-1 codes (null, meaning "delete", is preserved).
      if (eventParams.content) {
        for (let [language, content] of Object.entries(foldContentLanguages(eventParams.content))) {
          let contentEntity = await EventContentEntity.findOne({
            where: { event_id: eventParams.id, language: language },
            transaction: tx,
          });

          if (contentEntity) {
            if (!content) {
              await contentEntity.destroy({ transaction: tx });
              continue;
            }

            let c = content as Record<string,any>;
            delete c.language;

            if (Object.keys(c).length === 0) {
              await contentEntity.destroy({ transaction: tx });
              continue;
            }

            await contentEntity.update({
              name: c.name,
              // Written from the wire, so cut to the stored limit like imageAlt
              // is sanitized below.
              description: truncateDescription(c.description),
              accessibility_info: c.accessibilityInfo ?? '',
              // Without this the peer's correction to its own alt text would
              // never land. sanitizeImageAlt, not validateImageAlt: this row is
              // written from the wire, so a bad value is dropped, not thrown on.
              image_alt: sanitizeImageAlt(c.imageAlt),
            }, { transaction: tx });
            event.addContent(contentEntity.toModel());
          }
          else {
            if (!content) {
              continue;
            }

            let c = content as Record<string,any>;
            delete c.language;

            if (Object.keys(c).length > 0) {
              event.addContent(await this.createEventContent(eventParams.id, language, c, tx, { untrusted: true }));
            }
          }
        }
      }

      // Update location and space.
      // When the inbound payload omits the location entirely, clear both the
      // location and space references on the event. When location is present,
      // point the event at the place and space resolved above.
      if (lockedEntity.location_id && !eventParams.location) {
        lockedEntity.location_id = null;
        event.location = null;
        lockedEntity.space_id = null;
      }
      else if (resolved) {
        if (resolved.location) {
          lockedEntity.location_id = resolved.location.id;
          event.location = resolved.location;
        }
        // Update space: explicit resolution wins; if the inbound payload
        // dropped the space (no eventParams.space), clear space_id.
        //
        // Federation is source-of-truth on re-pin: an inbound Update that
        // re-references a Space whose local row was destroyed (FK SET NULL
        // cleared space_id) re-creates the row and re-pins the event. That null
        // is not sticky — unlike DEC-008 dismissals it carries no user intent.
        // Pinned by activitypub/test/place-spaces-atomic-save-federation.test.ts
        if (resolved.space) {
          lockedEntity.space_id = resolved.space.id;
        }
        else {
          lockedEntity.space_id = null;
        }
      }

      // Update schedules
      if (incomingSchedules) {
        let existingSchedules = await EventScheduleEntity.findAll({ where: { event_id: eventParams.id }, transaction: tx });
        let existingScheduleIds = existingSchedules.map(s => s.id);
        // A row can have gone since it was read above.
        assertSchedulesStored(incomingSchedules, existingScheduleIds);

        // One zone per event (DEC-023 rule 6), chosen after the merge with the stored
        // rows, as on the owner update path.
        const entries = normalizeUpdateSchedules(incomingSchedules, existingSchedules);
        const newSchedules = await this.createEventSchedules(
          eventParams.id,
          entries.filter(({ schedule }) => !schedule.id).map(({ schedule }) => schedule),
          tx,
        );
        for (const { schedule, mergedZone } of entries) {
          if (schedule.id) {
            // Checked above.
            const scheduleEntity = existingSchedules.find(s => s.id === schedule.id)!;

            existingScheduleIds = existingScheduleIds.filter(id => id !== schedule.id);

            // Wire schedule keys are the model's own (start/end/eventEndTime/
            // isException); read them only through fromObject, as the
            // new-schedule branch (createEventSchedules) does.
            const parsed = CalendarEventSchedule.fromObject(schedule);

            // For non-recurring events, sync endDate to eventEndTime (same as createEventSchedule)
            if (!parsed.frequency && parsed.eventEndTime) {
              parsed.endDate = parsed.eventEndTime;
            }

            const byDayValue = parsed.byDay !== undefined
              ? (Array.isArray(parsed.byDay) ? parsed.byDay.join(',') : (parsed.byDay || ''))
              : scheduleEntity.by_day;

            // end and eventEndTime are clearable: toObject() always emits them
            // (null when unset), so presence of the key, not its value, decides
            // whether to overwrite.
            const zone = applyScheduleZone(schedule, parsed, scheduleEntity.timezone);
            const toStorage = EventScheduleEntity.toStorageDate;
            await scheduleEntity.update({
              timezone: zone,
              start_date: toStorage(parsed.startDate) ?? scheduleEntity.start_date,
              end_date: 'end' in schedule
                ? (toStorage(parsed.endDate) ?? null)
                : storedDateInZone(scheduleEntity.end_date, mergedZone, zone),
              event_end_time: 'eventEndTime' in schedule
                ? (toStorage(parsed.eventEndTime) ?? null)
                : storedDateInZone(scheduleEntity.event_end_time, mergedZone, zone),
              frequency: (parsed.frequency as string) ?? scheduleEntity.frequency,
              interval: parsed.interval ?? scheduleEntity.interval,
              count: parsed.count ?? scheduleEntity.count,
              by_day: byDayValue,
              // is_exclusion is not written: a row keeps its kind.
            }, { transaction: tx });
            event.addSchedule(scheduleEntity.toModel());
          }
          else {
            // Written above, in the entries' order.
            event.addSchedule(newSchedules.shift());
          }
        }

        if (existingScheduleIds.length > 0) {
          await EventScheduleEntity.destroy({ where: { id: existingScheduleIds }, transaction: tx });
        }
      }

      await lockedEntity.save({ transaction: tx });

      return event;
    });
  }

  /**
   * Delete a remote event.
   * This is called when receiving a Delete activity via ActivityPub.
   *
   * @param calendar - the local calendar the Delete was delivered to
   * @param eventId - the ID of the event to delete
   * @returns a promise that resolves when the event is deleted
   */
  async deleteRemoteEvent(calendar: Calendar, eventId: string): Promise<void> {
    const eventEntity = await EventEntity.findByPk(eventId, {
      include: [EventContentEntity, LocationEntity, EventScheduleEntity, MediaEntity],
    });

    if (!eventEntity) {
      throw new EventNotFoundError(`Remote event ${eventId} not found for deletion`);
    }

    // SECURITY: a locally-owned event may only be deleted through the
    // calendar that owns it. Remote copies (calendar_id null) are deleted
    // through whichever local calendar received the federated Delete, so
    // they are not held to this check.
    if (eventEntity.calendar_id !== null && eventEntity.calendar_id !== calendar.id) {
      throw new InsufficientCalendarPermissionsError(`Event ${eventId} does not belong to calendar ${calendar.id}`);
    }

    await db.transaction(async (transaction) => {
      // The lock updateRemoteEvent takes first, so the two cannot deadlock
      // over the event and its schedules. SQLite ignores it.
      await EventEntity.findByPk(eventId, { transaction, lock: Transaction.LOCK.NO_KEY_UPDATE });

      // Delete related records in correct order to satisfy foreign key constraints
      await EventInstanceEntity.destroy({
        where: { event_id: eventId },
        transaction,
      });

      await EventCategoryAssignmentEntity.destroy({
        where: { event_id: eventId },
        transaction,
      });

      await EventScheduleEntity.destroy({
        where: { event_id: eventId },
        transaction,
      });

      await EventContentEntity.destroy({
        where: { event_id: eventId },
        transaction,
      });

      await eventEntity.destroy({ transaction });
    });
  }

  /**
   * Look up an event by id, eagerly loading content/location/schedules/media/series.
   *
   * @param eventId - The event id to fetch
   * @param displayCalendarId - Optional display calendar id. When provided,
   *   categories are filtered to assignments on that calendar so reposted
   *   events display the reposting calendar's category mappings rather than
   *   the originating calendar's. The public detail handler resolves this
   *   from the `?calendar=urlName` query param.
   */
  async getEventById(eventId: string, displayCalendarId?: string): Promise<CalendarEvent> {
    // Validate eventId parameter
    if (!eventId || (typeof eventId === 'string' && eventId.trim() === '')) {
      throw new ValidationError('eventId is required');
    }


    const event = await EventEntity.findOne({
      where: { id: eventId },
      include: [
        // Content and schedules are each read in their own query: joined, they
        // would return languages x schedules rows.
        { model: EventContentEntity, separate: true },
        // Eager-load the Place and its full Spaces tree (with eventCount) so
        // the event editor's location picker can render the layered list of
        // available Spaces inline — otherwise `place.spaces` is empty and the
        // picker collapses to a Place-only view (helper used here to keep
        // the editor's wire shape aligned with the public GETs).
        { model: LocationEntity, include: [LocationContentEntity, spacesIncludeWithEventCount()] },
        // Eager-load the event's currently-pinned Space and its translatable
        // content so the layered Place — Space header and per-Space
        // accessibility section render correctly.
        { model: LocationSpaceEntity, include: [LocationSpaceContentEntity] },
        { model: EventScheduleEntity, separate: true },
        MediaEntity,
        { model: EventSeriesEntity, include: [EventSeriesContentEntity] },
      ],
    });

    if ( ! event ) {
      throw new EventNotFoundError(eventId);
    }

    let e = event.toModel();
    if ( event.content ) {
      for ( let c of event.content ) {
        e.addContent( c.toModel() );
      }
    }
    if ( event.location ) {
      e.location = event.location.toModel();
    }
    if ( event.space ) {
      e.space = event.space.toModel();
    }
    if ( event.schedules ) {
      for ( let s of event.schedules ) {
        e.addSchedule( s.toModel() );
      }
    }
    if ( event.media ) {
      e.media = event.media.toModel();
    }

    e.categories = await this.categoryService.getEventCategories(event.id, displayCalendarId);

    return e;
  }

  /**
   * Resolves the effective calendar ID for a set of events, accounting for reposts.
   *
   * For owned events the calendar_id on the EventEntity is the correct calendar to use.
   * For reposted events the calendar_id is the original owner's calendar; this method
   * detects that case and returns the reposter's calendar (which the account controls)
   * instead.
   *
   * @param account - The account requesting the operation
   * @param calendarId - The calendar ID taken directly from the EventEntity rows
   * @param eventIds - The event IDs being operated on
   * @param transaction - Active Sequelize transaction
   * @param preferredCalendarId - Optional caller-supplied context (e.g. the calendar
   *   whose event list the user is viewing). When the account owns both the event's
   *   source calendar and a repost target, this disambiguates which calendar the
   *   operation is intended to modify. Used when the preferred calendar either matches
   *   the source calendar or has an EventRepostEntity row for every event in the set.
   * @returns effectiveCalendarId (string), wasRepost flag, and pre-fetched userCalendars
   * @throws InsufficientCalendarPermissionsError when no owned calendar can be resolved
   */
  private async resolveEffectiveCalendarId(
    account: Account,
    calendarId: string,
    eventIds: string[],
    transaction: Transaction,
    preferredCalendarId?: string,
  ): Promise<{ effectiveCalendarId: string; wasRepost: boolean; userCalendars: Calendar[] }> {
    const userCalendars = await this.calendarService.editableCalendarsForUser(account);
    let effectiveCalendarId = calendarId;
    let wasRepost = false;

    // Fast path: caller doesn't need disambiguation and already owns the source
    // calendar. No repost lookup required.
    if (!preferredCalendarId && userCalendars.some(cal => cal.id === effectiveCalendarId)) {
      return { effectiveCalendarId, wasRepost, userCalendars };
    }

    // Reposts are tracked in two tables: the legacy EventRepostEntity and the
    // authoritative SharedEventEntity (populated by the auto-repost pipeline).
    // Both must be consulted, otherwise repost targets created via auto-repost
    // are invisible to this resolver.
    const legacyReposts = await EventRepostEntity.findAll({
      where: { event_id: eventIds },
      transaction,
    });
    const sharedCalendarIdsByEvent = new Map<string, Set<string>>();
    if (this.activityPubInterface) {
      for (const eventId of eventIds) {
        const calendarIds = await this.activityPubInterface.getCalendarIdsForSharedEvent(eventId);
        sharedCalendarIdsByEvent.set(eventId, new Set(calendarIds));
      }
    }

    const isRepostTarget = (candidateCalendarId: string): boolean => {
      return eventIds.every((eventId) => {
        if (legacyReposts.some(r => r.event_id === eventId && r.calendar_id === candidateCalendarId)) {
          return true;
        }
        return sharedCalendarIdsByEvent.get(eventId)?.has(candidateCalendarId) ?? false;
      });
    };

    // When the caller provides the calendar context they're operating in, honor it
    // if the account owns it and it has a valid relationship with the events. This
    // disambiguates the case where the account owns both source and repost-target
    // calendars (otherwise the source calendar wins and repost-target categories
    // fail validation).
    if (preferredCalendarId && userCalendars.some(cal => cal.id === preferredCalendarId)) {
      if (preferredCalendarId === calendarId) {
        return { effectiveCalendarId: preferredCalendarId, wasRepost: false, userCalendars };
      }
      if (isRepostTarget(preferredCalendarId)) {
        return { effectiveCalendarId: preferredCalendarId, wasRepost: true, userCalendars };
      }
    }

    if (!userCalendars.some(cal => cal.id === effectiveCalendarId)) {
      // Gather all candidate repost targets across both legacy and shared tables.
      const candidateCalendarIds = new Set<string>();
      for (const r of legacyReposts) {
        candidateCalendarIds.add(r.calendar_id);
      }
      for (const set of sharedCalendarIdsByEvent.values()) {
        for (const id of set) {
          candidateCalendarIds.add(id);
        }
      }
      const ownedRepostTargets = [...candidateCalendarIds].filter(
        (id) => userCalendars.some(cal => cal.id === id) && isRepostTarget(id),
      );
      if (ownedRepostTargets.length === 1) {
        effectiveCalendarId = ownedRepostTargets[0];
        wasRepost = true;
      }
      // If still not resolved, the permission check in the caller will throw
    }

    return { effectiveCalendarId, wasRepost, userCalendars };
  }

  /**
   * Assign categories to multiple events at once
   * @param account - the account performing the operation
   * @param eventIds - array of event IDs to assign categories to
   * @param categoryIds - array of category IDs to assign
   * @param calendarId - optional acting calendar (the one being managed). When
   *   given, every event must be shown on it (owned or reposted) and categories
   *   are validated against it, rather than against each event's origin calendar.
   * @returns promise that resolves to updated events with their categories
   */
  async bulkAssignCategories(
    account: Account,
    eventIds: string[],
    categoryIds: string[],
    calendarId?: string,
  ): Promise<CalendarEvent[]> {
    // Validate required array fields
    if (!Array.isArray(eventIds) || eventIds.length === 0) {
      throw new ValidationError('eventIds must be a non-empty array');
    }

    if (!Array.isArray(categoryIds) || categoryIds.length === 0) {
      throw new ValidationError('categoryIds must be a non-empty array');
    }

    // Validate that all IDs are strings
    if (!eventIds.every(id => typeof id === 'string')) {
      throw new ValidationError('all eventIds must be strings');
    }

    if (!categoryIds.every(id => typeof id === 'string')) {
      throw new ValidationError('all categoryIds must be strings');
    }

    // Validate that all IDs are valid UUIDs
    const invalidEventIds = eventIds.filter(id => !isValidUuidV4(id));
    if (invalidEventIds.length > 0) {
      throw new ValidationError('invalid UUID format in eventIds', { invalidIds: invalidEventIds });
    }

    const invalidCategoryIds = categoryIds.filter(id => !isValidUuidV4(id));
    if (invalidCategoryIds.length > 0) {
      throw new ValidationError('invalid UUID format in categoryIds', { invalidIds: invalidCategoryIds });
    }

    if (calendarId !== undefined && !isValidUuidV4(calendarId)) {
      throw new ValidationError('invalid UUID format for calendarId');
    }

    // Checked before any event is loaded so nothing about event or repost
    // relationships is revealed for a calendar the account cannot edit.
    if (calendarId !== undefined) {
      const editable = await this.calendarService.editableCalendarsForUser(account);
      if (!editable.some(cal => cal.id === calendarId)) {
        throw new InsufficientCalendarPermissionsError('Insufficient permissions to modify events in this calendar');
      }
    }

    // The acting calendar id (the reposter for repost events; the source
    // calendar otherwise) is returned from the transaction so the post-commit
    // repostStatus lookup can target the same calendar that owned the
    // assignment write.
    const actingCalendarId = await db.transaction(async (transaction) => {
      // 1. Validate that all events exist
      const events = await EventEntity.findAll({
        where: { id: eventIds },
        transaction,
      });

      if (events.length !== eventIds.length) {
        throw new BulkEventsNotFoundError('Some events were not found or you do not have permission to modify them');
      }

      if (calendarId !== undefined) {
        // 2a. Every event must be shown on the acting calendar (owned or
        // reposted). event.calendar_id is deliberately not compared: for a
        // repost it is the origin calendar, and null for a remote repost.
        const shown = await Promise.all(eventIds.map(id => this.isEventVisibleOnCalendar(id, calendarId)));
        if (shown.some(visible => !visible)) {
          throw new MixedCalendarEventsError('All events must be shown on the calendar being managed');
        }

        // 2b. Validate categories belong to the acting calendar
        const actingCategories = await EventCategoryEntity.findAll({
          where: { id: categoryIds, calendar_id: calendarId },
          transaction,
        });
        if (actingCategories.length !== categoryIds.length) {
          throw new CategoriesNotFoundError('Some categories were not found in the calendar');
        }

        await this.createBulkCategoryAssignments(eventIds, categoryIds, transaction);
        return calendarId;
      }

      // 2. Verify all events belong to same local calendar (remote events not supported)
      const calendarIds = [...new Set(events.map(event => event.calendar_id))];

      // Check for remote events (calendar_id is null)
      if (calendarIds.includes(null)) {
        throw new MixedCalendarEventsError('Cannot bulk assign categories to remote events');
      }

      if (calendarIds.length > 1) {
        throw new MixedCalendarEventsError('All events must belong to the same calendar');
      }

      // 3. Resolve the effective calendar for permission and category validation.
      // For reposted events the event's calendar_id is the original owner's calendar;
      // we need the reposter's calendar (which the user controls) instead.
      const {
        effectiveCalendarId,
        userCalendars,
      } = await this.resolveEffectiveCalendarId(account, calendarIds[0] as string, eventIds, transaction);
      const legacyCalendarId = effectiveCalendarId;

      const calendar = await this.calendarService.getCalendar(legacyCalendarId);

      if (!calendar) {
        throw new CalendarNotFoundError('Calendar not found for events');
      }

      // 4. Validate categories exist and belong to the effective calendar
      const categories = await EventCategoryEntity.findAll({
        where: {
          id: categoryIds,
          calendar_id: legacyCalendarId,
        },
        transaction,
      });

      if (categories.length !== categoryIds.length) {
        throw new CategoriesNotFoundError('Some categories were not found in the calendar');
      }

      // 5. Check user has permission to modify events
      // All events are in the same effective calendar, so check permission once
      const hasPermission = userCalendars.some(cal => cal.id === legacyCalendarId);
      if (!hasPermission) {
        throw new InsufficientCalendarPermissionsError('Insufficient permissions to modify events in this calendar');
      }

      await this.createBulkCategoryAssignments(eventIds, categoryIds, transaction);

      return effectiveCalendarId;
    });

    // 8. Build authoritative repostStatus map for the acting calendar.
    // See resolveRepostStatusForCalendar for the SharedEventEntity-first,
    // EventRepostEntity-fallback precedence.
    const repostStatusByEventId = await this.resolveRepostStatusForCalendar(actingCalendarId);

    // 9. Return updated events with their categories (after successful commit).
    // repostStatus is populated authoritatively from the SharedEventEntity +
    // EventRepostEntity union above; events not in either collection (owned by
    // the acting calendar) default to 'none'.
    const updatedEvents = [];
    for (const eventId of eventIds) {
      const updatedEvent = await this.getEventById(eventId);
      updatedEvent.repostStatus = repostStatusByEventId.get(eventId) ?? 'none';
      updatedEvents.push(updatedEvent);
    }

    return updatedEvents;
  }

  /**
   * Create missing event/category assignment rows, skipping existing ones.
   */
  private async createBulkCategoryAssignments(
    eventIds: string[],
    categoryIds: string[],
    transaction: Transaction,
  ): Promise<void> {
    // 5. Get existing assignments to avoid duplicates
    const existingAssignments = await EventCategoryAssignmentEntity.findAll({
      where: {
        event_id: eventIds,
        category_id: categoryIds,
      },
      transaction,
    });

    // 6. Create assignments, avoiding duplicates
    const assignmentsToCreate = [];

    for (const eventId of eventIds) {
      for (const categoryId of categoryIds) {
        // Check if this assignment already exists
        const existingAssignment = existingAssignments.find(
          assignment => assignment.event_id === eventId && assignment.category_id === categoryId,
        );

        if (!existingAssignment) {
          assignmentsToCreate.push({
            id: uuidv4(),
            event_id: eventId,
            category_id: categoryId,
          });
        }
      }
    }

    // 7. Bulk create all new assignments
    if (assignmentsToCreate.length > 0) {
      await EventCategoryAssignmentEntity.bulkCreate(assignmentsToCreate, { transaction });
    }
  }

  /**
   * Replace all category assignments on a single event with a new set.
   * Empty categoryIds clears all assignments.
   *
   * @param account - The account performing the operation
   * @param eventId - The event ID to replace categories on
   * @param categoryIds - Array of category IDs to assign (empty clears all)
   * @returns Promise resolving to the updated CalendarEvent
   */
  async replaceEventCategories(
    account: Account,
    eventId: string,
    categoryIds: string[],
    calendarId?: string,
  ): Promise<CalendarEvent> {
    // Validate eventId is a valid UUID
    if (!isValidUuidV4(eventId)) {
      throw new ValidationError('eventId must be a valid UUID');
    }

    // Validate each categoryId is a valid UUID
    if (categoryIds.length > 0) {
      const invalidCategoryIds = categoryIds.filter(id => !isValidUuidV4(id));
      if (invalidCategoryIds.length > 0) {
        throw new ValidationError('invalid UUID format in categoryIds');
      }
    }

    // Deduplicate categoryIds to prevent false count mismatches
    const uniqueCategoryIds = [...new Set(categoryIds)];

    // The acting calendar id (the reposter for repost events; the source
    // calendar otherwise) is returned from the transaction so the post-commit
    // repostStatus lookup can target the same calendar that owned the
    // assignment write.
    const actingCalendarId = await db.transaction(async (transaction) => {
      // 1. Find the event
      const event = await EventEntity.findOne({
        where: { id: eventId },
        transaction,
      });

      if (!event) {
        throw new EventNotFoundError('Event not found');
      }

      // 2. Resolve effective calendar (handles repost lookup)
      const {
        effectiveCalendarId,
        userCalendars,
      } = await this.resolveEffectiveCalendarId(account, event.calendar_id, [eventId], transaction, calendarId);

      // 3. Check user has permission
      const hasPermission = userCalendars.some(cal => cal.id === effectiveCalendarId);
      if (!hasPermission) {
        throw new InsufficientCalendarPermissionsError('Insufficient permissions to modify events in this calendar');
      }

      // 4. Validate categories belong to effective calendar (only if non-empty)
      if (uniqueCategoryIds.length > 0) {
        const categories = await EventCategoryEntity.findAll({
          where: {
            id: uniqueCategoryIds,
            calendar_id: effectiveCalendarId,
          },
          transaction,
        });

        if (categories.length !== uniqueCategoryIds.length) {
          throw new CategoriesNotFoundError('Some categories were not found in the calendar');
        }
      }

      // 5. Destroy this event's assignments owned by the acting calendar only.
      //
      // A reposted event is shared across multiple calendars, each of which may
      // have attached its own categories. Destroying every assignment for the
      // event (the prior behavior) silently wiped other sharing calendars' rows.
      // EventCategoryAssignmentEntity carries no calendar_id and deliberately has
      // no association to join through (see event_category_assignment.ts), so we
      // scope the destroy through category ownership: each EventCategoryEntity is
      // owned by exactly one calendar (calendar_id, never reparented), so the set
      // of categories owned by effectiveCalendarId fully determines which
      // assignments belong to the acting calendar.
      const ownedCategories = await EventCategoryEntity.findAll({
        where: { calendar_id: effectiveCalendarId },
        attributes: ['id'],
        transaction,
      });
      const ownedCategoryIds = ownedCategories.map(c => c.id);

      // Explicit empty-set guard. Do NOT rely on IN([]) no-op behavior: its
      // codegen diverges by driver (PostgreSQL -> WHERE 1=0; SQLite has
      // historically dropped the clause entirely, yielding an UNSCOPED destroy
      // that reintroduces the cross-calendar wipe). When the acting calendar
      // owns no categories there is nothing of its own to remove.
      if (ownedCategoryIds.length > 0) {
        await EventCategoryAssignmentEntity.destroy({
          where: { event_id: eventId, category_id: { [Op.in]: ownedCategoryIds } },
          transaction,
        });
      }

      // 6. Bulk create new assignments (skip if empty)
      if (uniqueCategoryIds.length > 0) {
        const assignmentsToCreate = uniqueCategoryIds.map(categoryId => ({
          id: uuidv4(),
          event_id: eventId,
          category_id: categoryId,
        }));

        await EventCategoryAssignmentEntity.bulkCreate(assignmentsToCreate, { transaction });
      }

      return effectiveCalendarId;
    });

    // 7. Build authoritative repostStatus map for the acting calendar and
    // resolve this event's status from it. See resolveRepostStatusForCalendar
    // for the SharedEventEntity-first, EventRepostEntity-fallback precedence;
    // an event absent from the map is owned by the calendar and reports 'none'.
    const repostStatusByEventId = await this.resolveRepostStatusForCalendar(actingCalendarId);

    // Return updated event (after successful commit) with authoritative
    // repostStatus populated.
    const updatedEvent = await this.getEventById(eventId);
    updatedEvent.repostStatus = repostStatusByEventId.get(eventId) ?? 'none';

    return updatedEvent;
  }

  /**
   * Delete an event
   * @param account - The account attempting to delete the event
   * @param eventId - The ID of the event to delete
   * @param calendarId - Optional calendar ID, required for remote calendar events
   * @throws EventNotFoundError if the event doesn't exist
   * @throws InsufficientCalendarPermissionsError if the user can't modify the calendar
   */
  async deleteEvent(account: Account, eventId: string, calendarId?: string): Promise<void> {
    // Validate eventId parameter
    if (!eventId || (typeof eventId === 'string' && eventId.trim() === '')) {
      throw new ValidationError('Event ID is required');
    }

    if (!isValidUuidV4(eventId)) {
      throw new ValidationError('Invalid UUID format in event ID');
    }

    const eventEntity = await EventEntity.findByPk(eventId, {
      include: [EventContentEntity, LocationEntity, EventScheduleEntity, MediaEntity],
    });

    // If event not found locally, check if this is a remote event the user can delete
    if (!eventEntity) {
      // Check if the user has remote calendar membership for the specified calendarId
      if (calendarId) {
        const calendarActor = await this.activityPubInterface!.findCalendarActorByCalendarId(calendarId);
        if (calendarActor) {
          const remoteMembership = await CalendarMemberEntity.findOne({
            where: {
              account_id: account.id,
              calendar_actor_id: calendarActor.id,
              calendar_id: null, // Ensure this is remote calendar membership
            },
            include: [{ association: 'calendarActor' }],
          });

          if (remoteMembership && remoteMembership.calendarActor) {
            // This is a remote calendar event - delegate to remote delete
            const remoteCalendarActor = remoteMembership.calendarActor.toModel();
            await this.deleteRemoteEventViaActivityPub(account, remoteCalendarActor, eventId);
            return;
          }
        }
      }
      throw new EventNotFoundError(`Event with ID ${eventId} not found`);
    }

    // Remote events stored locally (calendar_id is null) cannot be deleted through this method
    if (!eventEntity.calendar_id) {
      throw new InsufficientCalendarPermissionsError('Cannot delete remote events through this method - use deleteRemoteEvent');
    }

    const calendar = await this.calendarService.getCalendar(eventEntity.calendar_id);
    if (!calendar) {
      throw new CalendarNotFoundError(`Calendar not found for event ${eventId}`);
    }

    const canModify = await this.calendarService.userCanModifyCalendar(account, calendar);
    if (!canModify) {
      throw new InsufficientCalendarPermissionsError(`User does not have permission to delete events in calendar ${calendar.urlName}`);
    }

    // Capture the CalendarEvent model before the deletion transaction destroys the entity
    const event = eventEntity.toModel();

    await db.transaction(async (transaction) => {
      // Delete related records in correct order to satisfy foreign key constraints
      // 1. Delete event instances first
      await EventInstanceEntity.destroy({
        where: { event_id: eventId },
        transaction,
      });

      // 2. Delete category assignments
      await EventCategoryAssignmentEntity.destroy({
        where: { event_id: eventId },
        transaction,
      });

      // 3. Delete event schedules
      await EventScheduleEntity.destroy({
        where: { event_id: eventId },
        transaction,
      });

      // 4. Delete event content translations
      await EventContentEntity.destroy({
        where: { event_id: eventId },
        transaction,
      });

      // 5. Finally, delete the main event entity
      await eventEntity.destroy({ transaction });
    });

    // Emit event for ActivityPub federation. Safe to emit directly here
    // because the internally-managed transaction is already committed above;
    // if deleteEvent ever takes a caller-supplied tx, route this through
    // emitAfterTx instead to defer past commit (see its CLS rationale).
    this.eventBus.emit('eventDeleted', {
      calendar,
      event,
    });
  }
  /**
   * Retrieves events from calendars that the given calendar is following.
   * This is the calendar domain's implementation of the feed query, exposing
   * the EventEntity records as CalendarEvent domain models.
   *
   * Used by ActivityPubService to populate the federation feed without
   * crossing the domain boundary by importing EventEntity directly.
   *
   * @param calendar - The calendar whose followed sources should be queried
   * @param page - Zero-based page number for pagination (default: 0)
   * @param pageSize - Number of events per page (default: 20)
   * @returns Array of CalendarEvent domain models from followed sources
   */
  async getEventsFromFollowedSources(calendar: Calendar, page?: number, pageSize?: number): Promise<CalendarEvent[]> {
    const defaultPageSize = pageSize || 20;

    // The calendar ID is bound as the `:calendarId` replacement parameter (see
    // the `replacements` option on findAll below) rather than interpolated into
    // the literal() subqueries — Sequelize passes it to the driver as a bind
    // value, so it can never be part of the SQL text.

    // Query events from calendars this calendar is following.
    // This includes BOTH:
    // - Remote events (calendar_id = null) tracked via EventObjectEntity.attributed_to
    // - Local events (calendar_id = UUID) from followed local calendars
    const events = await EventEntity.findAll({
      where: {
        [Op.or]: [
          // Remote events originally authored by followed remote calendars
          {
            calendar_id: null,
            id: {
              [Op.in]: EventEntity.sequelize!.literal(
                `(SELECT eo.event_id FROM ap_event_object eo
                  JOIN calendar_actor ca ON eo.attributed_to = ca.actor_uri AND ca.actor_type = 'remote'
                  JOIN ap_following f ON f.calendar_actor_id = ca.id
                  WHERE f.calendar_id = :calendarId)`,
              ),
            },
          },
          // Events announced/shared by followed remote calendars.
          // Includes BOTH remote-origin events (calendar_id = null) and
          // local-origin events (calendar_id = UUID) — the latter surfaces
          // when a followed remote peer shares one of our own events back
          // to us (e.g., cross-instance auto-repost self-origin loop). No
          // calendar_id outer filter: the ea.type='share' + remote actor +
          // ap_following joins are sufficient semantic filters.
          {
            id: {
              [Op.in]: EventEntity.sequelize!.literal(
                `(SELECT eo.event_id FROM ap_event_object eo
                  JOIN ap_event_activity ea ON eo.ap_id = ea.event_id AND ea.type = 'share'
                  JOIN calendar_actor ca ON ea.calendar_actor_id = ca.id AND ca.actor_type = 'remote'
                  JOIN ap_following f ON f.calendar_actor_id = ca.id
                  WHERE f.calendar_id = :calendarId)`,
              ),
            },
          },
          // Local events from followed local calendars
          {
            calendar_id: {
              [Op.in]: EventEntity.sequelize!.literal(
                `(SELECT ca.calendar_id FROM ap_following f
                  JOIN calendar_actor ca ON f.calendar_actor_id = ca.id
                  WHERE f.calendar_id = :calendarId
                    AND ca.actor_type = 'local'
                    AND ca.calendar_id IS NOT NULL)`,
              ),
            },
          },
          // Events reposted by followed local calendars
          // Note: No calendar_id outer filter — includes both local-origin and
          // remote-origin reposted events. EventRepostEntity stores event_id
          // directly, so filtering by calendar_id would incorrectly exclude
          // valid reposts where the original event belongs to a different calendar.
          {
            id: {
              [Op.in]: EventEntity.sequelize!.literal(
                `(SELECT er.event_id FROM event_repost er
                  JOIN calendar_actor ca ON er.calendar_id = ca.calendar_id AND ca.actor_type = 'local'
                  JOIN ap_following f ON f.calendar_actor_id = ca.id
                  WHERE f.calendar_id = :calendarId)`,
              ),
            },
          },
          // Events auto-reposted (shared via AP) by followed local calendars.
          // Auto-repost creates SharedEventEntity records, not EventRepostEntity,
          // so this condition is needed to surface multi-hop reposted events.
          {
            id: {
              [Op.in]: EventEntity.sequelize!.literal(
                `(SELECT se.event_id FROM ap_shared_event se
                  JOIN calendar_actor ca ON se.calendar_id = ca.calendar_id AND ca.actor_type = 'local'
                  JOIN ap_following f ON f.calendar_actor_id = ca.id
                  WHERE f.calendar_id = :calendarId)`,
              ),
            },
          },
        ],
      },
      include: [
        {
          association: 'content',
          required: false,
        },
        {
          association: 'schedules',
          required: false,
        },
        {
          association: 'categoryAssignments',
          required: false,
        },
        {
          association: 'location',
          required: false,
        },
      ],
      limit: defaultPageSize,
      offset: page ? page * defaultPageSize : 0,
      // id breaks ties between events created in the same instant (imports,
      // seeds), so offset pages never overlap or skip an event.
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      replacements: { calendarId: calendar.id },
    });

    return events.map(entity => {
      const event = entity.toModel();
      // Populate schedules not handled by EventEntity.toModel()
      if (entity.schedules && entity.schedules.length > 0) {
        event.schedules = entity.schedules.map((s: any) => s.toModel());
      }
      // Populate category IDs from category assignments
      const categoryAssignments = entity.getDataValue('categoryAssignments') as any[] | undefined;
      if (categoryAssignments && categoryAssignments.length > 0) {
        event.categories = categoryAssignments.map((ca: any) => {
          const cat = new EventCategory(ca.category_id, '');
          return cat;
        });
      }
      return event;
    });
  }

}

export default EventService;
