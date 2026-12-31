import { DateTime } from 'luxon';
import { CalendarEventSchedule } from '@/common/model/events';
import { isExclusionEntry } from '@/server/calendar/service/schedule_zones';

/**
 * Which schedules of an inbound federated event are stored.
 *
 * Works on wire records, as schedule_zones.ts does, and never throws on what
 * an unvalidated peer sends: anything it cannot read is passed through for
 * the write path's own checks to see. {@link filterInboundSchedules} also reads
 * stored schedules, for copies written before it existed.
 */

/** The earliest UTC year a recurring schedule may start in, or an occurrence may be named in. */
export const EARLIEST_SCHEDULE_YEAR = 1900;

/** How many entries {@link filterInboundSchedules} left out, by reason. */
export interface DroppedSchedules {
  recurringExclusions: number;
  ancientStarts: number;
}

/**
 * The UTC year of a wire start, or null when it has no readable one.
 *
 * Not limited to strings: Luxon also reads a number or a one-element array
 * through its string form, and the schedule model parses the raw value.
 */
function startYear(start: any): number | null {
  if (!start) {
    return null;
  }
  try {
    const parsed = DateTime.fromISO(start, { setZone: true });
    return parsed.isValid ? parsed.toUTC().year : null;
  }
  catch {
    // A JSON object can carry its own toString key and have no string form.
    return null;
  }
}

/**
 * Leaves out the schedules an inbound event may not store: an exclusion that
 * carries a frequency (a cancellation is a single instant, DEC-023 rule 3),
 * and a recurring schedule that starts before {@link EARLIEST_SCHEDULE_YEAR}.
 *
 * An entry that is both counts once, as a recurring exclusion. Single-date
 * exclusions, one-offs of any age and entries that cannot be read are kept.
 * Kept entries are the same objects in the same order. Non-array input is
 * returned unchanged.
 *
 * @param schedules - the wire `schedules` value from a payload, or an event's stored schedules
 * @returns the schedules to store, and how many were left out
 */
export function filterInboundSchedules<T>(schedules: T): { schedules: T; dropped: DroppedSchedules } {
  const dropped: DroppedSchedules = { recurringExclusions: 0, ancientStarts: 0 };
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
    const year = entry instanceof CalendarEventSchedule
      ? entry.startDate?.toUTC().year ?? null
      : startYear(entry.start);
    if (year !== null && year < EARLIEST_SCHEDULE_YEAR) {
      dropped.ancientStarts++;
      return false;
    }
    return true;
  });

  return { schedules: kept as T, dropped };
}

/**
 * Wire schedule entries without their ids, so each is written as a new row.
 * Entries that are not objects, and non-array input, are returned unchanged
 * for the write path's own checks to see.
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
