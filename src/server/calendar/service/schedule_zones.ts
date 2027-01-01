import { DateTime } from 'luxon';
import { CalendarEvent, CalendarEventSchedule } from '@/common/model/events';

/**
 * One time zone per event: the base schedule's (DEC-023 rule 6).
 *
 * Expansion already steps every schedule in the base schedule's zone, so a
 * positive schedule stored in another zone is re-expressed in it rather than
 * rejected: the same instants, new digits. No occurrence moves and no
 * cancellation stops matching, and inbound ActivityPub events and API clients
 * that send mixed zones keep working.
 *
 * Both helpers work on wire records (start / end / eventEndTime as ISO
 * strings, timezone, isException, id), the shape every write path receives,
 * and never throw on what an unvalidated peer sends: anything they cannot
 * read is passed through for the write path's own checks to see.
 */

type WireSchedule = Record<string, any>;

const DATE_KEYS = ['start', 'end', 'eventEndTime'] as const;

function isRecord(value: unknown): value is WireSchedule {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The same exclusion test as reconcileSchedules' partition: any isException
 * other than undefined, null or false marks an exclusion row. A stored
 * schedule is read by its own flag.
 */
export function isExclusionEntry(entry: WireSchedule): boolean {
  if (entry instanceof CalendarEventSchedule) {
    return Boolean(entry.isExclusion);
  }
  return entry.isException !== undefined && entry.isException !== null && entry.isException !== false;
}

/**
 * A wire start as a date, or null when it has none that can be read.
 *
 * Not limited to strings: Luxon also reads a number or a one-element array
 * through its string form, and the schedule model parses the raw value.
 */
export function readWireStart(start: any): DateTime | null {
  if (!start) {
    return null;
  }
  try {
    const parsed = DateTime.fromISO(start, { setZone: true });
    return parsed.isValid ? parsed : null;
  }
  catch {
    // A JSON object can carry its own toString key and have no string form.
    return null;
  }
}

/** The positive schedule a wire record describes, or null if it has no start given as text that can be read. */
function parsePositive(entry: unknown): CalendarEventSchedule | null {
  if (!isRecord(entry) || isExclusionEntry(entry) || typeof entry.start !== 'string') {
    return null;
  }
  const parsed = CalendarEventSchedule.fromObject(entry);
  return parsed.startDate?.isValid ? parsed : null;
}

/**
 * Re-expresses every positive schedule in the base schedule's zone at the
 * same instants.
 *
 * The base is chosen by {@link CalendarEvent.baseScheduleOf}. Every other
 * positive record whose own zone differs from it, or that names no valid
 * zone, is returned as a copy with `timezone` set to the base zone and each
 * readable date re-expressed there; keys the record did not carry stay
 * absent, null dates stay null. The base record, records already in its
 * zone, exclusion rows (UTC instants, DEC-023 rule 3) and malformed entries
 * are returned as given. Non-array input is returned unchanged.
 *
 * @param schedules - the wire `schedules` value from a payload
 * @returns the schedules, one zone across every positive record
 */
export function normalizeScheduleZones<T>(schedules: T): T {
  if (!Array.isArray(schedules)) {
    return schedules;
  }
  const positives = new Map<WireSchedule, CalendarEventSchedule>();
  for (const entry of schedules) {
    const parsed = parsePositive(entry);
    if (parsed) {
      positives.set(entry, parsed);
    }
  }
  const base = CalendarEvent.baseScheduleOf([...positives.values()]);
  const baseZone = base?.startDate?.zoneName;
  if (!baseZone) {
    return schedules;
  }

  return schedules.map((entry) => {
    const parsed = positives.get(entry);
    if (!parsed || parsed === base || CalendarEventSchedule.parseZone(entry.timezone) === baseZone) {
      return entry;
    }
    const normalized: WireSchedule = { ...entry, timezone: baseZone };
    for (const key of DATE_KEYS) {
      if (typeof entry[key] !== 'string') {
        continue;
      }
      // Parsed as fromObject would, so the instant is the one the row stores.
      const dt = DateTime.fromISO(entry[key], { setZone: true });
      if (dt.isValid) {
        normalized[key] = dt.setZone(baseZone).toISO();
      }
    }
    return normalized;
  }) as T;
}

/**
 * An update entry with its omitted start, zone and exclusion flag filled in
 * from the stored row it names, so the base schedule is chosen from the
 * schedules as they will be stored rather than from a partial payload.
 *
 * Each value filled is the one the write would keep anyway: a start that is
 * missing or cannot be read keeps the stored start, if there is one, a missing
 * or invalid zone keeps the stored zone (the update path's applyScheduleZone),
 * and a null or undefined flag keeps the stored flag. Every other key, and its
 * presence or absence, is left as given. Returns a copy; the entry is not
 * mutated.
 *
 * @param entry - a wire schedule carrying the id of `stored`
 * @param stored - the stored row it updates, as a model
 * @returns the entry as it will be written
 */
export function withStoredStartAndZone(entry: WireSchedule, stored: CalendarEventSchedule): WireSchedule {
  const merged: WireSchedule = { ...entry };
  if (!CalendarEventSchedule.parseZone(entry.timezone) && stored.startDate) {
    merged.timezone = stored.startDate.zoneName;
  }
  if (!readWireStart(entry.start)) {
    merged.start = stored.startDate?.toISO() ?? null;
  }
  if (entry.isException === undefined || entry.isException === null) {
    merged.isException = stored.isExclusion;
  }
  return merged;
}
