/**
 * Client-side expansion of recurrence rules, for two kinds of caller:
 *
 * - The recurrence sheet asks `hasFewerThanTwoOccurrences()` whether the rule
 *   being edited would expand to fewer than two occurrences — a "recurring"
 *   event that never recurs — and warns on it.
 * - Saved-schedule summaries ask `scheduleEnd()` how a stored schedule's
 *   series ends, and `eventHasNoDates()` whether an event's schedules yield
 *   any date at all.
 *
 * All build their rule through one private `buildRule()`. The answers must
 * match what the server stores and expands, so its rrule options mirror
 * `buildScheduleRule()` in `src/server/calendar/service/event_instance.ts`
 * field for field. Change the two together. A shared builder was rejected:
 * the server's is bound to its wall-clock frame and the client may not import
 * server code.
 *
 * Every function works in an explicit zone (the input's own, or the caller's)
 * and never reads the process zone.
 * Only `eventHasNoDates()` consults exclusions; the others ask about one rule.
 */
import { RRule, Weekday } from 'rrule';
import { DateTime } from 'luxon';
import type { CalendarEventSchedule } from '@/common/model/events';
import { hasUnreachableByDayOrdinal, parseByDayEntry } from '@/common/utils/recurrence-by-day';

/** The sheet's live recurrence state. */
export interface RecurrenceOccurrenceInput {
  /** `daily`, `weekly`, `monthly`, `yearly`, or empty/null for no recurrence. */
  frequency: string | null;
  interval: number;
  /** Stored BYDAY entries, e.g. `MO`, `1MO`, `-1FR`. */
  byDay: string[];
  /** The schedule's start, in the schedule's zone. */
  startDate: DateTime | null;
  endType: 'none' | 'after' | 'on' | string;
  count: number;
  /** The "ends on" date as an ISO date (`YYYY-MM-DD`), read in the start's zone. */
  endDate: string;
}

/**
 * How a saved schedule's series ends: after a number of occurrences, or on a
 * date, where `last` is the rule's last actual occurrence on or before the
 * stored end (null when the rule produces none).
 */
export type ScheduleEnd =
  | { kind: 'count'; count: number }
  | { kind: 'until'; last: DateTime | null };

/** The fields a rule is built from, whichever caller supplies them. */
interface RuleFields {
  frequency: string | null;
  interval: number;
  byDay: readonly string[] | null | undefined;
  start: DateTime;
  until?: DateTime | null;
  count?: number | null;
}

/** Mirrors the server's FREQUENCY_MAP. */
const FREQUENCY_MAP: Record<string, number> = {
  daily: RRule.DAILY,
  weekly: RRule.WEEKLY,
  monthly: RRule.MONTHLY,
  yearly: RRule.YEARLY,
};

/** The rrule frequency for a stored frequency, or undefined when it has none. */
function ruleFrequency(frequency: string | null): number | undefined {
  return frequency ? FREQUENCY_MAP[frequency] : undefined;
}

/**
 * A wall-clock time in `zone` carried in a Date's UTC fields, which rrule
 * steps. Same conversion as the server's `WallClockFrame.toFloating()`.
 */
function toFloating(dt: DateTime, zone: string): Date {
  return dt.setZone(zone).setZone('utc', { keepLocalTime: true }).toJSDate();
}

/**
 * The instant at which a floating date's wall-clock time occurs in `zone`.
 * Same conversion as the server's `WallClockFrame.fromFloating()`.
 */
function fromFloating(date: Date, zone: string): DateTime {
  return DateTime.fromJSDate(date, { zone: 'utc' }).setZone(zone, { keepLocalTime: true });
}

/** BYDAY entries as rrule weekdays, skipping unparseable ones, as the server does. */
function toWeekdays(byDay: readonly string[]): Weekday[] {
  return byDay.flatMap((entry) => {
    const parsed = parseByDayEntry(entry);
    if (!parsed) {
      return [];
    }
    const weekday = Weekday.fromStr(parsed.dayCode);
    return [parsed.ordinal !== null ? weekday.nth(parsed.ordinal) : weekday];
  });
}

/**
 * The rule `fields` expand by, stepping wall-clock time in `zone`; null when
 * there is no mapped frequency. A count wins over an until, and an interval
 * that is not a positive integer expands as 1, as on the server.
 */
function buildRule(fields: RuleFields, zone: string): RRule | null {
  const freq = ruleFrequency(fields.frequency);
  // RRule.YEARLY === 0, so compare against undefined rather than truthiness.
  if (freq === undefined) {
    return null;
  }

  const options: Partial<ConstructorParameters<typeof RRule>[0]> = {
    freq,
    interval: Number.isInteger(fields.interval) && fields.interval > 0 ? fields.interval : 1,
    dtstart: toFloating(fields.start, zone),
  };
  if (fields.count) {
    options.count = fields.count;
  }
  else if (fields.until) {
    options.until = toFloating(fields.until, zone);
  }
  const weekdays = toWeekdays(fields.byDay ?? []);
  if (weekdays.length) {
    options.byweekday = weekdays;
  }
  return new RRule(options);
}

/**
 * True when the rule yields fewer than two occurrences.
 *
 * - No frequency, or no end: false.
 * - Ends after a count: true below 2.
 * - Ends on a date: expands with rrule up to that date at 00:00 in the
 *   schedule's zone (the until the server stores), counting rrule's own
 *   output — a start that BYDAY excludes is not an occurrence.
 */
export function hasFewerThanTwoOccurrences(input: RecurrenceOccurrenceInput): boolean {
  if (ruleFrequency(input.frequency) === undefined) {
    return false;
  }

  if (input.endType === 'after') {
    return input.count < 2;
  }
  if (input.endType !== 'on' || !input.endDate || !input.startDate) {
    return false;
  }

  const zone = input.startDate.zoneName ?? 'UTC';
  const until = DateTime.fromISO(input.endDate, { zone });
  if (!until.isValid) {
    return false;
  }

  const rule = buildRule({
    frequency: input.frequency,
    interval: input.interval,
    byDay: input.byDay,
    start: input.startDate,
    until,
  }, zone)!;

  // Stop after two hits instead of expanding the whole rule.
  return rule.all((_date, i) => i < 2).length < 2;
}

/**
 * How a saved schedule's series ends, expanded in `zone` — the event's base
 * schedule zone (DEC-023), which the caller supplies; the schedule's own zone
 * is never read.
 *
 * - No mapped frequency: null. A one-off's endDate mirrors its end time, so
 *   an endDate alone does not mean "until".
 * - A positive count: `{ kind: 'count', count }`; count wins over an end date.
 * - An end date: `{ kind: 'until', last }`, where `last` is the last
 *   occurrence on or before the stored end instant, as a true instant in
 *   `zone`. The stored end itself is not reported: the sheet stores 00:00,
 *   which excludes that day's occurrence, while ICS imports store any time.
 *   `last` is null when the rule produces no occurrence, including a start-less
 *   schedule and an unreachable BYDAY ordinal.
 * - Neither: null (open-ended).
 */
export function scheduleEnd(schedule: CalendarEventSchedule, zone: string): ScheduleEnd | null {
  if (ruleFrequency(schedule.frequency) === undefined) {
    return null;
  }
  const count = Number(schedule.count);
  if (count > 0) {
    return { kind: 'count', count };
  }
  if (!schedule.endDate) {
    return null;
  }
  // Checked before building: an unreachable ordinal walks rrule to year 9999,
  // and a zero ordinal throws.
  if (!schedule.startDate || hasUnreachableByDayOrdinal(schedule.frequency, schedule.byDay)) {
    return { kind: 'until', last: null };
  }

  const rule = buildRule({
    frequency: schedule.frequency,
    interval: schedule.interval,
    byDay: schedule.byDay,
    start: schedule.startDate,
    until: schedule.endDate,
  }, zone)!;
  const last = rule.before(toFloating(schedule.endDate, zone), true);
  return { kind: 'until', last: last ? fromFloating(last, zone) : null };
}

/**
 * How many occurrences `eventHasNoDates()` walks past hidden cancellations
 * before it stops and answers "has dates". That is the safe answer: a wrong
 * "no dates" warning costs the owner more than a missing one, and no real
 * event hides a thousand dates in a row.
 */
export const NO_DATES_WALK_LIMIT = 1000;

/**
 * True when an event's saved schedules produce no date once hidden
 * cancellations are applied, expanded in `zone` — the event's base schedule
 * zone (DEC-023), which the caller supplies; no schedule's own zone is read.
 *
 * - No positive schedule with a start: false (nothing entered yet).
 * - Only hidden cancellations (isExclusion && hideFromPublic) remove a date,
 *   matched by UTC instant as the server's exdates are; shown cancellations
 *   are not consulted.
 * - A one-off yields its start; a recurring schedule yields its occurrences,
 *   walked up to the first one not hidden-cancelled or NO_DATES_WALK_LIMIT
 *   steps; an unreachable BYDAY ordinal yields none.
 *
 * Known gap: the server turns a hidden cancellation that carries a frequency
 * into an exrule. Only single-date cancellations are matched here, so a
 * recurring one is ignored and the answer leans to "has dates", the safe
 * direction. The editor and imports write single-date cancellations only.
 */
export function eventHasNoDates(schedules: CalendarEventSchedule[], zone: string): boolean {
  const positives = schedules.filter((s) => !s.isExclusion && s.startDate);
  if (!positives.length) {
    return false;
  }

  // Exclusion rows are stored as UTC instants (DEC-023 rule 3).
  const hidden = new Set(
    schedules
      .filter((s) => s.isExclusion && s.hideFromPublic && s.startDate && ruleFrequency(s.frequency) === undefined)
      .map((s) => s.startDate!.toMillis()),
  );

  return !positives.some((schedule) => scheduleHasDate(schedule, hidden, zone));
}

/** Whether one positive schedule yields a date that `hidden` does not cancel. */
function scheduleHasDate(schedule: CalendarEventSchedule, hidden: Set<number>, zone: string): boolean {
  // Checked before building: an unreachable ordinal walks rrule to year 9999,
  // and a zero ordinal throws.
  if (hasUnreachableByDayOrdinal(schedule.frequency, schedule.byDay)) {
    return false;
  }

  const start = schedule.startDate!;
  const rule = buildRule({
    frequency: schedule.frequency,
    interval: schedule.interval,
    byDay: schedule.byDay,
    start,
    until: schedule.endDate,
    count: schedule.count,
  }, zone);
  if (!rule) {
    return !hidden.has(start.toMillis());
  }

  let found = false;
  rule.all((floating, i) => {
    if (i >= NO_DATES_WALK_LIMIT || !hidden.has(fromFloating(floating, zone).toMillis())) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}
