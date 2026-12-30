/**
 * Single source of truth for parsing a stored BYDAY entry (RFC 5545 BYDAY,
 * e.g. `MO`, `1MO`, `-1FR`).
 *
 * The stored format is an OPTIONAL signed ordinal followed by a two-letter ISO
 * weekday code. An ordinal, when present, encodes "the Nth occurrence of that
 * weekday in the period" (used with MONTHLY/YEARLY rules to express e.g.
 * "first Monday of the month").
 *
 * This parser is intentionally permissive about the ordinal: it returns a
 * structured `{ ordinal, dayCode }` and leaves the present-vs-absent policy to
 * each call site. The presentation helper (recurrence-text) only renders the
 * nth-weekday case and so rejects entries with no ordinal; the rrule builder
 * (event_instance) accepts both plain and ordinal forms. Encoding the domain
 * format once here keeps those two consumers from drifting apart.
 */

import { EventFrequency } from '@/common/model/events';

/**
 * The seven valid ISO weekday codes (RFC 5545 BYDAY values). Matches rrule's
 * `ALL_WEEKDAYS` exactly.
 */
export type ByDayCode = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';

/** The codes in ISO order, Monday first. */
const DAY_CODES: readonly ByDayCode[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

const VALID_DAY_CODES = new Set<string>(DAY_CODES);

/**
 * Pattern for a stored BYDAY entry: an optional signed integer ordinal
 * followed by a two-letter weekday code. The ordinal group is optional so a
 * plain `MO` and an ordinal `1MO` / `-1FR` both match.
 */
const BY_DAY_PATTERN = /^(-?\d+)?([A-Z]{2})$/;

/**
 * Structured result of parsing a BYDAY entry.
 */
export interface ParsedByDay {
  /** The signed ordinal when present (e.g. 1, -1), or `null` for a plain code. */
  ordinal: number | null;
  /** The validated two-letter ISO weekday code. */
  dayCode: ByDayCode;
}

/**
 * Parses a single stored BYDAY entry into structured form.
 *
 * @param entry - A BYDAY token such as `MO`, `1MO`, or `-1FR`
 * @returns `{ ordinal, dayCode }` on success, or `null` when the token does
 *   not match the BYDAY format or carries an unknown weekday code. Callers
 *   apply their own handling of the ordinal-present vs. ordinal-absent case.
 */
export function parseByDayEntry(entry: string): ParsedByDay | null {
  const match = entry.match(BY_DAY_PATTERN);
  if (!match) {
    return null;
  }
  const [, ordinalStr, dayCode] = match;
  if (!VALID_DAY_CODES.has(dayCode)) {
    return null;
  }
  let ordinal: number | null = null;
  if (ordinalStr !== undefined) {
    ordinal = parseInt(ordinalStr, 10);
    if (Number.isNaN(ordinal)) {
      return null;
    }
  }
  return { ordinal, dayCode: dayCode as ByDayCode };
}

/**
 * Largest ordinal magnitude a BYDAY entry can use per frequency. A MONTHLY
 * period holds at most five of any weekday, a YEARLY period at most 53.
 * DAILY and WEEKLY take no ordinal.
 */
export const BY_DAY_ORDINAL_LIMIT: Partial<Record<EventFrequency, number>> = {
  [EventFrequency.MONTHLY]: 5,
  [EventFrequency.YEARLY]: 53,
};

/**
 * Strict, author-facing check of a schedule's BYDAY list.
 *
 * An ordinal beyond the limit never matches any date. rrule then iterates to
 * year 9999 looking for one (ignoring count and until), and a zero ordinal
 * throws inside rrule, so such rules are rejected on the way in.
 *
 * @param frequency - The schedule's frequency, or null for a one-off
 * @param byDay - The BYDAY list as received
 * @returns A human-readable reason for the first problem, else null
 */
export function findInvalidByDayEntry(frequency: EventFrequency | null, byDay: unknown): string | null {
  if (byDay === undefined || byDay === null) {
    return null;
  }
  if (!Array.isArray(byDay)) {
    return 'must be a list of weekday codes';
  }
  if (frequency === null) {
    return null;
  }
  for (const entry of byDay) {
    if (typeof entry !== 'string') {
      return 'entries must be strings';
    }
    const parsed = parseByDayEntry(entry);
    if (!parsed) {
      return `"${entry}" is not a valid weekday code`;
    }
    if (parsed.ordinal === null) {
      continue;
    }
    const limit = BY_DAY_ORDINAL_LIMIT[frequency];
    if (limit === undefined) {
      return `"${entry}": a ${frequency} rule cannot use an ordinal`;
    }
    if (parsed.ordinal === 0 || Math.abs(parsed.ordinal) > limit) {
      return `"${entry}": ordinal must be between 1 and ${limit} (or -1 and -${limit}) for a ${frequency} rule`;
    }
  }
  return null;
}

/**
 * Narrow, read-path check: does a stored MONTHLY or YEARLY BYDAY list hold an
 * ordinal that can never match (or crashes rrule)? Unparsable tokens and
 * DAILY/WEEKLY ordinals are not flagged; the expansion code already ignores them.
 */
export function hasUnreachableByDayOrdinal(
  frequency: EventFrequency | null,
  byDay: readonly string[] | null | undefined,
): boolean {
  if (frequency === null || !byDay) {
    return false;
  }
  const limit = BY_DAY_ORDINAL_LIMIT[frequency];
  if (limit === undefined) {
    return false;
  }
  return byDay.some((entry) => {
    const parsed = parseByDayEntry(entry);
    return parsed !== null && parsed.ordinal !== null
      && (parsed.ordinal === 0 || Math.abs(parsed.ordinal) > limit);
  });
}

/**
 * Read-path check: is this a DAILY rule that can never land on one of its
 * weekdays? An interval that is a multiple of 7 always lands on the start's own
 * weekday, so a list without it matches nothing, and rrule then iterates to
 * year 9999 looking for a date. Ordinals are ignored, as rrule ignores them on
 * a DAILY rule, and so are unparsable tokens.
 *
 * @param frequency - The schedule's frequency, or null for a one-off
 * @param interval - The interval the rule expands by
 * @param byDay - The stored BYDAY list
 * @param startWeekday - The start's ISO weekday (1 = Monday to 7 = Sunday), in
 *   the zone the rule is expanded in
 */
export function dailyRuleNeverMatches(
  frequency: EventFrequency | null,
  interval: number,
  byDay: readonly string[] | null | undefined,
  startWeekday: number,
): boolean {
  if (frequency !== EventFrequency.DAILY || !byDay || !(interval > 0 && interval % 7 === 0)) {
    return false;
  }
  const dayCodes = byDay.flatMap((entry) => parseByDayEntry(entry)?.dayCode ?? []);
  return dayCodes.length > 0 && !dayCodes.includes(DAY_CODES[startWeekday - 1]);
}

/**
 * Read-path check: is this a MONTHLY or YEARLY rule whose plain and ordinal
 * weekdays have no day in common? rrule keeps only days that satisfy both kinds
 * of entry, so `MO,1TU` matches nothing, and rrule then iterates to year 9999
 * looking for a date. Unparsable tokens are ignored.
 *
 * @param frequency - The schedule's frequency, or null for a one-off
 * @param byDay - The stored BYDAY list
 */
export function mixedByDayNeverMatches(
  frequency: EventFrequency | null,
  byDay: readonly string[] | null | undefined,
): boolean {
  if ((frequency !== EventFrequency.MONTHLY && frequency !== EventFrequency.YEARLY) || !byDay) {
    return false;
  }
  const parsed = byDay.flatMap((entry) => parseByDayEntry(entry) ?? []);
  const plain = new Set(parsed.filter((p) => p.ordinal === null).map((p) => p.dayCode));
  const ordinal = parsed.filter((p) => p.ordinal !== null);
  return plain.size > 0 && ordinal.length > 0 && !ordinal.some((p) => plain.has(p.dayCode));
}

/**
 * Whether every weekday a MONTHLY or YEARLY list can match is the last one its
 * period can hold (the fifth of a month, the 53rd of a year), so that some
 * periods have no date. Where plain weekdays are listed too, only ordinals of
 * those weekdays can match, as in {@link mixedByDayNeverMatches}.
 *
 * @param frequency - The schedule's frequency, or null for a one-off
 * @param byDay - The stored BYDAY list
 */
export function hasOnlyLastPossibleOrdinals(
  frequency: EventFrequency | null,
  byDay: readonly string[] | null | undefined,
): boolean {
  const limit = frequency === null ? undefined : BY_DAY_ORDINAL_LIMIT[frequency];
  if (limit === undefined || !byDay) {
    return false;
  }
  const matchable = matchableOrdinals(byDay);
  return matchable.length > 0 && matchable.every((p) => Math.abs(p.ordinal!) === limit);
}

/** The ordinal entries that can match: all of them, or those whose weekday is also listed plain. */
function matchableOrdinals(byDay: readonly string[]): ParsedByDay[] {
  const parsed = byDay.flatMap((entry) => parseByDayEntry(entry) ?? []);
  const plain = new Set(parsed.filter((p) => p.ordinal === null).map((p) => p.dayCode));
  return parsed.filter((p) => p.ordinal !== null && (plain.size === 0 || plain.has(p.dayCode)));
}

/**
 * Read-path check: is this a MONTHLY rule on a fifth weekday that only ever
 * lands on Februaries without one? February has a fifth weekday only on the
 * 29th, so an interval of whole years from a February can skip every leap year
 * (every 24 months from February 2027), or every one whose 29th is the right
 * weekday. rrule then iterates to year 9999 looking for a date.
 *
 * @param frequency - The schedule's frequency, or null for a one-off
 * @param interval - The interval the rule expands by
 * @param byDay - The stored BYDAY list
 * @param start - The start's year and month (1 to 12), in the zone the rule is
 *   expanded in
 */
export function fifthWeekdayNeverMatches(
  frequency: EventFrequency | null,
  interval: number,
  byDay: readonly string[] | null | undefined,
  start: { year: number; month: number },
): boolean {
  if (frequency !== EventFrequency.MONTHLY || start.month !== 2 || !(interval > 0 && interval % 12 === 0)
    || !hasOnlyLastPossibleOrdinals(frequency, byDay)) {
    return false;
  }
  const dayCodes = new Set(matchableOrdinals(byDay!).map((p) => p.dayCode));
  // Leap years and weekdays repeat every 400 years, so 400 steps see every case.
  for (let step = 0; step < 400; step++) {
    const year = start.year + step * (interval / 12);
    if (year > 9999) {
      break;
    }
    const leapDay = new Date(0);
    leapDay.setUTCFullYear(year, 1, 29);
    if (leapDay.getUTCMonth() === 1 && dayCodes.has(DAY_CODES[(leapDay.getUTCDay() + 6) % 7])) {
      return false;
    }
  }
  return true;
}
