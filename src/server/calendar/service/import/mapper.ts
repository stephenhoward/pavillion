/**
 * Pure ICS → Pavillion mapper.
 *
 * Translates a parsed `node-ical` VEVENT into Pavillion's native
 * {@link CalendarEventContent} + {@link CalendarEventSchedule} shape.
 *
 * This module is strictly pure:
 * - NO database I/O
 * - NO network I/O
 * - NO logging above warn level (one structured warn is emitted when
 *   timezone fallback degrades all the way to UTC, and one when an event
 *   has more EXDATEs than are kept)
 *
 * The sync orchestrator (pv-1qcp.2.4) wraps this function with entity
 * persistence, import-run bookkeeping, and source-level rate limiting.
 * Keeping the mapper pure means every field-mapping and recurrence
 * edge case is covered by unit tests that require no fixtures, no
 * sandbox, and no mocks beyond a logger spy.
 *
 * @see epic pv-1qcp DESIGN — field mapping, timezone fallback, recurrence handling
 * @see global-translated-model — single-language content record mirrors user-created events
 * @see complexity-playbook — no HTML sanitizer dep; minimal tag strip for v1
 */

import { DateTime } from 'luxon';
import type { VEvent, DateWithTimeZone } from 'node-ical';

import {
  CalendarEventContent,
  CalendarEventSchedule,
  EventFrequency,
} from '@/common/model/events';
import { InvalidExternalUrlError } from '@/common/exceptions/calendar';
import { createLogger } from '@/server/common/helper/logger';
import { EVENT_DESCRIPTION_MAX_LENGTH } from '@/server/calendar/service/description_limit';
import { normalizeExternalUrl } from '@/server/calendar/service/external_url';

const logger = createLogger('calendar.import.mapper');

// ---------------------------------------------------------------------------
// Limits (truncate before storage to match backend column widths)
// ---------------------------------------------------------------------------

/** Max stored length of SUMMARY → content.name; event_content.name is VARCHAR(255). */
export const MAX_TITLE_LENGTH = 255;
/** Max stored length of external_uid (UID + optional RECURRENCE-ID disambiguator). */
export const MAX_EXTERNAL_UID_LENGTH = 512;
/** Max length of a LOCATION value *before* it is appended to description. */
export const MAX_LOCATION_LENGTH = 1024;
/**
 * Max skipped dates (EXDATEs, stored as exclusion schedules) kept per event.
 * This is the shared limit for the author, peer and import paths: a path that
 * applies it imports it from here rather than declaring another.
 */
export const MAX_EXDATES_PER_EVENT = 1000;

/** iCalendar CLASS values whose VEVENT is not imported. */
const NOT_PUBLIC_CLASSES = new Set(['PRIVATE', 'CONFIDENTIAL']);

/** Longest unrecognised time zone name copied into the warn log. */
const MAX_LOGGED_TZID_LENGTH = 64;

// ---------------------------------------------------------------------------
// Output types
// ---------------------------------------------------------------------------

/**
 * Pure mapper output for a single VEVENT.
 *
 * RECURRENCE-ID VEVENTs are mapped as ordinary events keyed by
 * `(external_uid, external_recurrence_id)`. v1 does not interpret the
 * cancel-parent-and-create-standalone semantics that RFC 5545 ascribes to
 * overrides; that's deferred to a follow-up bead.
 */
export type MapperOutput = {
  /** Single-language content record, language === calendarPrimaryLanguage. */
  content: CalendarEventContent;
  /** Primary schedule (start/end plus optional RRULE frequency/interval/byDay). */
  schedule: CalendarEventSchedule;
  /** Exclusion schedules derived from EXDATE lines (empty when none). */
  exclusions: CalendarEventSchedule[];
  /** External UID (truncated to {@link MAX_EXTERNAL_UID_LENGTH}). */
  external_uid: string;
  /**
   * ISO-8601 serialization of the VEVENT's RECURRENCE-ID, when present.
   * Used by the sync orchestrator to disambiguate per-occurrence overrides.
   */
  external_recurrence_id?: string;
  /** LAST-MODIFIED value, when present. Used by sync for idempotency. */
  source_last_modified?: DateTime;
  /**
   * Narrow allowlist of structured properties preserved for forward-looking
   * readers that aren't wired yet. Each entry is tied to a concrete future
   * feature (category import, location enrichment, virtual/hybrid location)
   * and is shaped to match what that reader will eventually consume.
   *
   * The allowlist is intentionally small: blanket X-* passthrough was dropped
   * because (a) almost nothing real-world emits useful X-* extensions, and
   * (b) some standard fields (ORGANIZER/ATTENDEE/ATTACH/X-ALT-DESC) carry PII
   * or HTML that we don't want to warehouse without a reader and a sanitizer.
   * See DEC-004 (privacy-first) and the mapper's `collectXProps` for the
   * canonical list.
   */
  x_props: Record<string, unknown>;
  /**
   * External URL attached to the event (from the ICS `URL` property), in the
   * form the event service stores. Null when absent, or when the event service
   * would refuse it.
   */
  external_url: string | null;
  /**
   * Candidate cover-image URL from the first RFC 7986 `IMAGE` property. Null
   * when absent or when the first line is not a `VALUE=URI` `https:` URL.
   * This is a candidate only: nothing is fetched, and nothing is validated
   * beyond the scheme.
   */
  image_url: string | null;
};

/**
 * Inputs for the mapper.
 */
export type MapperInput = {
  vevent: VEvent;
  calendarPrimaryLanguage: string;
  /** Optional calendar-level X-WR-TIMEZONE fallback from the enclosing VCALENDAR. */
  calendarFallbackTimezone?: string;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * node-ical returns property values as either a plain string or a
 * `{ params, val }` wrapper when the source included ICS parameters.
 * This helper normalizes both forms to the underlying value.
 */
function unwrapParam<T>(value: T | { val: T; params: Record<string, string> } | undefined): T | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'object' && value !== null && 'val' in (value as object)) {
    return (value as { val: T }).val;
  }
  return value as T;
}

/**
 * Reads the first RFC 7986 `IMAGE` property as a candidate URL.
 *
 * node-ical stores it under the lowercase key `image` (ical.js:324) as a bare
 * string, as `{ params, val }` when parameters are present, or as an array in
 * source order when repeated (lib/ical-parser-utils.js:577-600). Only the
 * first line is considered; if it does not qualify the result is null, with
 * no fallback to later lines. A line qualifies when `VALUE` is absent or
 * `URI` (case-insensitive) and the value parses as an `https:` URL. Pure: no
 * network access, never throws.
 */
function extractImageUrl(vevent: VEvent): string | null {
  const raw = (vevent as unknown as Record<string, unknown>).image;
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined || first === null) {
    return null;
  }

  let value: unknown = first;
  if (typeof first === 'object') {
    const wrapper = first as { val?: unknown; params?: Record<string, unknown> };
    const valueParam = wrapper.params?.VALUE;
    if (valueParam !== undefined
      && (typeof valueParam !== 'string' || valueParam.toUpperCase() !== 'URI')) {
      return null;
    }
    value = wrapper.val;
  }
  if (typeof value !== 'string') {
    return null;
  }

  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  }
  catch {
    return null;
  }
}

/**
 * Truncates a string to the given byte-approximate character limit.
 * Returns the original string when already within bounds.
 */
function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Removes HTML tags and decodes common entities to produce plaintext.
 *
 * Intentionally minimal per complexity-playbook YAGNI: v1 does not add an
 * external sanitizer dependency. Federation ingest and other inbound
 * pipelines already operate on trusted-after-XSS-sanitization text, and
 * the ICS description here is only ever surfaced after the standard
 * downstream rendering pipeline.
 */
function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');
}

/**
 * Extracts the TZID that node-ical stamped onto a parsed date.
 *
 * `node-ical` attaches `tz` on the Date instance for DATE-TIME values with
 * a `TZID` parameter. Date-only values (`datetype === 'date'`) have no
 * timezone by construction.
 */
function extractTzid(value: DateWithTimeZone | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.tz;
}

/**
 * Resolves the effective timezone per the epic's fallback chain:
 *   1. Recognized TZID (IANA) → its canonical name
 *   2. Unrecognized TZID + X-WR-TIMEZONE (recognized) → its canonical name
 *   3. Otherwise → UTC + structured warn log
 *
 * Recognition and canonicalization are CalendarEventSchedule.parseZone's,
 * so case variants and link aliases reach Luxon only in canonical form (its
 * zone caches grow per distinct string) and fixed offsets such as "+05:00"
 * count as unrecognized: an offset cannot keep a recurrence's local time.
 *
 * @param tzid The TZID stamped by node-ical on DTSTART, if any.
 * @param fallbackTz The VCALENDAR-level X-WR-TIMEZONE (or undefined).
 * @param externalUidLength Logged in place of the UID, which is feed text.
 */
function resolveTimezone(
  tzid: string | undefined,
  fallbackTz: string | undefined,
  externalUidLength: number,
): string {
  const zone = CalendarEventSchedule.parseZone(tzid)
    ?? CalendarEventSchedule.parseZone(fallbackTz);
  if (zone) {
    return zone;
  }
  logger.warn(
    {
      externalUidLength,
      // Feed text too, but needed to diagnose the fallback, so only bounded.
      requestedTzid: tzid === undefined ? null : truncate(tzid, MAX_LOGGED_TZID_LENGTH),
      fallbackTz: fallbackTz === undefined ? null : truncate(fallbackTz, MAX_LOGGED_TZID_LENGTH),
    },
    'ICS event timezone unrecognized; falling back to UTC',
  );
  return 'UTC';
}

/**
 * Converts a JS Date (from node-ical) into a Luxon DateTime in the given zone.
 *
 * node-ical emits wall-clock instants as UTC-normalized JS Date values even
 * when the ICS source used a TZID. To preserve the original wall-clock for
 * downstream RRULE materialization, we take the UTC instant and reinterpret
 * it in the resolved zone.
 */
function toDateTime(d: Date, zone: string): DateTime {
  return DateTime.fromJSDate(d, { zone: 'utc' }).setZone(zone, { keepLocalTime: false });
}

/**
 * Translates an ICS FREQ string to our {@link EventFrequency} enum.
 * Returns null for frequencies we do not yet model (SECONDLY/MINUTELY/HOURLY).
 */
function parseFreq(freq: string | undefined): EventFrequency | null {
  switch ((freq ?? '').toUpperCase()) {
    case 'DAILY': return EventFrequency.DAILY;
    case 'WEEKLY': return EventFrequency.WEEKLY;
    case 'MONTHLY': return EventFrequency.MONTHLY;
    case 'YEARLY': return EventFrequency.YEARLY;
    default: return null;
  }
}

/**
 * Collects an explicit allowlist of forward-looking structured properties.
 *
 * The allowlist replaced an earlier "passthrough unless mapped" contract
 * that warehoused arbitrary X-* properties plus several standard fields with
 * no readers. The narrow set kept here is each tied to a concrete future
 * feature:
 *
 *   - `categories`              → future category-import reader
 *   - `geo`                     → future location enrichment (lat/lon)
 *   - `X-APPLE-STRUCTURED-LOCATION` → future location enrichment (richer)
 *   - `conference` (RFC 7986)   → future virtual/hybrid location feature
 *
 * Everything else is dropped on purpose. ORGANIZER/ATTENDEE carry attendee
 * email PII (DEC-004); ATTACH carries arbitrary URLs/binaries with no target
 * field (ATTACH stays dropped; RFC 7986 IMAGE is not an x_props entry, it is
 * read into `image_url`); X-ALT-DESC is HTML and would need a sanitizer
 * Pavillion doesn't yet have. Keeping these out of `x_props` keeps the stored shape safe to expose
 * to a future reader without a privacy/safety audit.
 *
 * Node-ical strips the `X-` prefix from X-* property names but does NOT
 * lowercase the remainder (see node_modules/node-ical/ical.js:1064-1067 —
 * `name = name.slice(2)` with no `.toLowerCase()` call). So the runtime
 * key for `X-APPLE-STRUCTURED-LOCATION` in the parsed VEVENT is the
 * uppercase `APPLE-STRUCTURED-LOCATION`. We re-prefix on output to keep
 * the stored key matching the source ICS property name exactly.
 */
function collectXProps(vevent: VEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const source = vevent as unknown as Record<string, unknown>;

  if ('categories' in source && source.categories !== undefined) {
    out.categories = source.categories;
  }
  if ('geo' in source && source.geo !== undefined) {
    out.geo = source.geo;
  }
  if ('conference' in source && source.conference !== undefined) {
    out.conference = source.conference;
  }
  // node-ical exposes X-APPLE-STRUCTURED-LOCATION with the X- prefix stripped
  // but the remainder preserved in its original (uppercase) case. Re-prefix
  // on output so the stored key matches the source ICS property name exactly.
  if ('APPLE-STRUCTURED-LOCATION' in source && source['APPLE-STRUCTURED-LOCATION'] !== undefined) {
    out['X-APPLE-STRUCTURED-LOCATION'] = source['APPLE-STRUCTURED-LOCATION'];
  }

  return out;
}

/**
 * Returns the ICS `URL` value as the event service would store it, or null when
 * the service would refuse it, so that a bad link costs the event its link and
 * not the whole import.
 *
 * The scheme must be explicit: {@link normalizeExternalUrl} prepends `https://`
 * to a value without `://`, which would turn `mailto:someone@example.com` into
 * a web link. An ICS `URL` is always a full URI, so nothing valid is lost.
 */
function extractExternalUrl(vevent: VEvent): string | null {
  const raw: unknown = unwrapParam(vevent.url);
  if (typeof raw !== 'string' || !/^\s*https?:\/\//i.test(raw)) {
    return null;
  }
  try {
    // Encoding can push a link past the length limit, and the service
    // normalizes the mapped value again, so the result has to pass as well.
    return normalizeExternalUrl(normalizeExternalUrl(raw));
  }
  catch (error) {
    if (error instanceof InvalidExternalUrlError) {
      return null;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Whether the VEVENT's CLASS says it is not for the public. The value is
 * compared without regard to case, and a repeated CLASS counts if any line
 * does.
 */
export function isMarkedNotPublic(vevent: VEvent): boolean {
  const raw: unknown = (vevent as unknown as { class?: unknown }).class;
  return (Array.isArray(raw) ? raw : [raw]).some((line) => {
    const value: unknown = unwrapParam(line);
    return typeof value === 'string' && NOT_PUBLIC_CLASSES.has(value.trim().toUpperCase());
  });
}

/**
 * The single-occurrence overrides (RECURRENCE-ID) of a series. node-ical nests
 * them under the series' `recurrences`, once per date key and once per instant.
 */
export function overridesOf(vevent: VEvent): VEvent[] {
  const recurrences = (vevent as unknown as { recurrences?: Record<string, VEvent> }).recurrences;
  return [...new Set(Object.values(recurrences ?? {}))];
}

/** The pair that identifies a VEVENT across imports of the same source. */
export function externalIdentity(
  vevent: VEvent,
): Pick<MapperOutput, 'external_uid' | 'external_recurrence_id'> {
  const recurrenceId = vevent.recurrenceid;
  return {
    external_uid: truncate(vevent.uid ?? '', MAX_EXTERNAL_UID_LENGTH),
    external_recurrence_id: recurrenceId instanceof Date ? recurrenceId.toISOString() : undefined,
  };
}

/**
 * Maps a parsed VEVENT into Pavillion's native event shape.
 *
 * The function is pure and idempotent: calling it twice with the same input
 * produces structurally identical output.
 *
 * @throws Never; unrecognized timezones fall back per the documented chain
 *         and log a single warn. Callers that wish to surface a hard error
 *         should consult `source_last_modified`/`external_uid` against their
 *         own persistence layer, not this mapper.
 */
export function mapVEvent(input: MapperInput): MapperOutput {
  const { vevent, calendarPrimaryLanguage, calendarFallbackTimezone } = input;

  // --- UID + RECURRENCE-ID -------------------------------------------------

  const { external_uid: externalUid, external_recurrence_id: externalRecurrenceId } = externalIdentity(vevent);

  // --- Timezone resolution -------------------------------------------------

  const tzid = extractTzid(vevent.start);
  const zone = resolveTimezone(tzid, calendarFallbackTimezone, externalUid.length);

  // --- Title (SUMMARY) -----------------------------------------------------

  const summaryRaw = unwrapParam(vevent.summary) ?? '';
  const title = truncate(summaryRaw, MAX_TITLE_LENGTH);

  // --- Description + Location ---------------------------------------------

  const descriptionRaw = unwrapParam(vevent.description) ?? '';
  let description = stripHtml(descriptionRaw);

  const locationRaw = unwrapParam(vevent.location) ?? '';
  const locationTrimmed = locationRaw.trim();
  if (locationTrimmed.length > 0) {
    const locationBounded = truncate(locationTrimmed, MAX_LOCATION_LENGTH);
    description = description.length > 0
      ? `${description}\nLocation: ${locationBounded}`
      : `Location: ${locationBounded}`;
  }
  // Cap the final value, Location line included, so the stored description is
  // always bounded (EVENT_DESCRIPTION_MAX_LENGTH, shared with federation).
  description = truncate(description, EVENT_DESCRIPTION_MAX_LENGTH);

  // --- Content (single-language record) ------------------------------------

  const content = new CalendarEventContent(
    calendarPrimaryLanguage,
    title,
    description,
  );

  // --- Schedule: DTSTART/DTEND ---------------------------------------------

  if (!vevent.start) {
    // Per DESIGN: a VEVENT without DTSTART is not meaningfully importable.
    // This is a contract violation on the upstream side; we surface it via a
    // thrown Error that the sync orchestrator maps to ImportSourceParseError.
    throw new Error('VEVENT is missing DTSTART; cannot map.');
  }
  // No schedule id: it is a database row id, not the feed UID (which travels
  // as `external_uid`). The event service assigns the id on write.
  const schedule = new CalendarEventSchedule(
    undefined,
    toDateTime(vevent.start, zone),
    // endDate is reserved for the recurrence end boundary (RRULE UNTIL); do
    // NOT populate it from DTEND — that's a per-instance end time which maps
    // to {@link CalendarEventSchedule.eventEndTime} below.
    undefined,
  );
  if (vevent.end) {
    schedule.eventEndTime = toDateTime(vevent.end, zone);
  }

  // --- RRULE ---------------------------------------------------------------

  const rruleOpts = vevent.rrule?.options as
    | {
      freq?: string;
      interval?: number;
      count?: number;
      until?: Date;
      byDay?: string[];
      byweekday?: Array<string | number>;
    }
    | undefined;
  if (rruleOpts && rruleOpts.freq) {
    schedule.frequency = parseFreq(rruleOpts.freq);
    // RFC 5545 default interval is 1; preserve when rrule emits 1 explicitly.
    schedule.interval = typeof rruleOpts.interval === 'number' ? rruleOpts.interval : 1;
    if (typeof rruleOpts.count === 'number') {
      schedule.count = rruleOpts.count;
    }
    if (rruleOpts.until instanceof Date) {
      // UNTIL is stored as the recurrence end boundary on the primary schedule.
      // It is distinct from eventEndTime, which is the per-instance end time.
      schedule.endDate = toDateTime(rruleOpts.until, zone);
    }
    // Prefer the upstream-normalized byDay (string[]); fall back to byweekday
    // when rrule only populated the latter.
    const byDay = rruleOpts.byDay
      ?? (Array.isArray(rruleOpts.byweekday)
        ? rruleOpts.byweekday.filter((v): v is string => typeof v === 'string')
        : undefined);
    if (byDay && byDay.length > 0) {
      schedule.byDay = [...byDay];
    }
  }

  // --- EXDATE --------------------------------------------------------------

  const exclusions: CalendarEventSchedule[] = [];
  // An occurrence overridden by a private or confidential VEVENT is skipped
  // like an EXDATE, so the series does not publish that date. These come first
  // so that the cap below drops EXDATEs before them.
  const privateDates: unknown[] = vevent.rrule
    ? overridesOf(vevent).filter(isMarkedNotPublic).map(override => override.recurrenceid)
    : [];
  const exdateMap = vevent.exdate;
  const skippedDates = [
    ...privateDates,
    ...(exdateMap && typeof exdateMap === 'object' ? Object.values(exdateMap) : []),
  ];
  if (skippedDates.length > 0) {
    // node-ical uses a dual-key layout (date-only + ISO). Deduplicate by the
    // underlying Date value, which is identical across both keys.
    const seen = new Set<number>();
    let dropped = 0;
    for (const d of skippedDates) {
      // An unreadable entry is left out on its own; the others still map.
      if (!(d instanceof Date)) continue;
      const startDate = toDateTime(d, zone);
      if (!startDate.isValid) continue;

      const ts = d.getTime();
      if (seen.has(ts)) continue;
      seen.add(ts);

      if (exclusions.length >= MAX_EXDATES_PER_EVENT) {
        dropped++;
        continue;
      }

      const exclusion = new CalendarEventSchedule(undefined, startDate);
      exclusion.isExclusion = true;
      exclusion.hideFromPublic = true; // EXDATE semantics: silent skip
      exclusions.push(exclusion);
    }
    if (dropped > 0) {
      // The UID is feed text, so only its length is logged.
      logger.warn(
        { externalUidLength: externalUid.length, dropped },
        'ICS event has too many EXDATEs; dropping the rest',
      );
    }
  }

  // --- LAST-MODIFIED -------------------------------------------------------

  const lastModified = vevent.lastmodified instanceof Date
    ? DateTime.fromJSDate(vevent.lastmodified, { zone: 'utc' })
    : undefined;

  // --- URL -----------------------------------------------------------------

  const externalUrl = extractExternalUrl(vevent);

  // --- IMAGE ---------------------------------------------------------------

  const imageUrl = extractImageUrl(vevent);

  // --- x_props -------------------------------------------------------------

  const xProps = collectXProps(vevent);

  // --- Output --------------------------------------------------------------
  //
  // RECURRENCE-ID VEVENTs are returned as ordinary mapped events; the sync
  // orchestrator dedupes them via `(external_uid, external_recurrence_id)`.
  // RFC 5545 cancel-parent + create-standalone semantics are not interpreted
  // here in v1.

  return {
    content,
    schedule,
    exclusions,
    external_uid: externalUid,
    external_recurrence_id: externalRecurrenceId,
    source_last_modified: lastModified,
    x_props: xProps,
    external_url: externalUrl,
    image_url: imageUrl,
  };
}
