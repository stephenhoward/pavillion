import { CalendarEventSchedule } from '@/common/model/events';
import { isExclusionEntry, readWireStart } from '@/server/calendar/service/schedule_zones';

/**
 * Which schedules of an inbound federated event are stored.
 *
 * Works on wire records, as schedule_zones.ts does, and never throws on what
 * an unvalidated peer sends. Both inbound paths read the wire value through
 * {@link readableScheduleEntries} first; the others here still tolerate an entry
 * that is not an object. {@link filterInboundSchedules} also reads stored
 * schedules, for copies written before it existed.
 */

/** The earliest UTC year a recurring schedule may start in, or an occurrence may be named in. */
export const EARLIEST_SCHEDULE_YEAR = 1900;

/** How many entries {@link filterInboundSchedules} left out, by reason. */
export interface DroppedSchedules {
  recurringExclusions: number;
  ancientStarts: number;
  missingStarts: number;
}

/**
 * The entries of an inbound schedules value that are objects, so one that
 * cannot be read (null, a string, a number, a boolean or a list) costs the
 * event none of the others.
 *
 * A value that is not a list, or a list with entries but no object among them,
 * is read as none sent: an update then leaves the stored rows alone. An empty
 * list is kept, and says the event has no schedules.
 *
 * @param schedules - the wire `schedules` value from a payload
 * @returns the object entries in order, or undefined when none were sent
 */
export function readableScheduleEntries<T>(schedules: T): T | undefined {
  if (!Array.isArray(schedules)) {
    return undefined;
  }
  const entries = schedules.filter(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry));
  return entries.length === 0 && schedules.length > 0 ? undefined : entries as T;
}

/**
 * Leaves out the schedules an inbound event may not store: an exclusion that
 * carries a frequency (a cancellation is a single instant, DEC-023 rule 3),
 * a recurring schedule that starts before {@link EARLIEST_SCHEDULE_YEAR}, and
 * a recurring schedule with no start, or none that can be read.
 *
 * An update may leave out the start of a stored row it names, so an entry whose
 * id is in `storedIds` is kept without one: the row keeps what it has.
 *
 * Each entry left out counts once, a recurring exclusion as that whatever its
 * start. Single-date exclusions, one-offs and entries that are not schedules
 * are kept.
 * Kept entries are the same objects in the same order. Non-array input is
 * returned unchanged.
 *
 * @param schedules - the wire `schedules` value from a payload, or an event's stored schedules
 * @param storedIds - ids of the event's stored rows, where entries are matched to them
 * @returns the schedules to store, and how many were left out
 */
export function filterInboundSchedules<T>(
  schedules: T,
  storedIds: ReadonlySet<string> = new Set(),
): { schedules: T; dropped: DroppedSchedules } {
  const dropped: DroppedSchedules = { recurringExclusions: 0, ancientStarts: 0, missingStarts: 0 };
  if (!Array.isArray(schedules)) {
    return { schedules, dropped };
  }

  const kept = schedules.filter((entry) => {
    // null has no keys to read; a string or array entry has no frequency.
    if (!entry?.frequency) {
      return true;
    }
    if (isExclusionEntry(entry)) {
      dropped.recurringExclusions++;
      return false;
    }
    const start = entry instanceof CalendarEventSchedule ? entry.startDate : readWireStart(entry.start);
    if (!start?.isValid) {
      if (storedIds.has(entry.id)) {
        return true;
      }
      dropped.missingStarts++;
      return false;
    }
    if (start.toUTC().year < EARLIEST_SCHEDULE_YEAR) {
      dropped.ancientStarts++;
      return false;
    }
    return true;
  });

  return { schedules: kept as T, dropped };
}

/**
 * Wire schedule entries without their ids, so each is written as a new row.
 * Entries that are not objects, and non-array input, are returned unchanged.
 *
 * @param schedules - the wire `schedules` value from a payload
 * @returns the same entries in the same order, naming no stored row
 */
export function withoutScheduleIds<T>(schedules: T): T {
  if (!Array.isArray(schedules)) {
    return schedules;
  }
  return schedules.map(s => (s && typeof s === 'object' ? { ...s, id: undefined } : s)) as T;
}

/**
 * Wire schedule entries whose exclusion flag, if they carry one, is the boolean
 * {@link isExclusionEntry} reads it as. A value such as 0 or "false" would
 * otherwise be counted as a cancellation and stored as a schedule. A missing or
 * null flag is left as it is, and non-array input is returned unchanged.
 *
 * @param schedules - the wire `schedules` value from a payload
 * @returns the same entries in the same order
 */
export function withBooleanExclusionFlags<T>(schedules: T): T {
  if (!Array.isArray(schedules)) {
    return schedules;
  }
  return schedules.map((entry) => {
    const flag = entry?.isException;
    return flag === undefined || flag === null || typeof flag === 'boolean'
      ? entry
      : { ...entry, isException: isExclusionEntry(entry) };
  }) as T;
}

/**
 * The entries of an update to an event this instance owns, matched to its stored
 * rows by id. An entry that names a row takes that row's kind, whatever its own
 * flag says: an update cannot turn a cancellation into a schedule, or back. Of
 * several entries with one id only the last is kept. Non-array input is returned
 * unchanged.
 *
 * @param schedules - the wire `schedules` value from a payload
 * @param storedKinds - for each stored row's id, whether it is an exclusion
 * @returns the entries left, in the same order
 */
export function matchedToStoredRows<T>(schedules: T, storedKinds: ReadonlyMap<string, boolean>): T {
  if (!Array.isArray(schedules)) {
    return schedules;
  }
  const lastIndex = new Map(schedules.map((entry, i) => [entry?.id, i]));
  return schedules
    .filter((entry, i) => !entry?.id || lastIndex.get(entry.id) === i)
    .map((entry) => {
      const isException = storedKinds.get(entry?.id);
      return isException === undefined ? entry : { ...entry, isException };
    }) as T;
}
