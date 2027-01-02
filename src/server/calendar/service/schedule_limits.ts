import { DateTime } from 'luxon';
import { ValidationError } from '@/common/exceptions/base';
import { CalendarEvent, CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import { findInvalidByDayEntry, hasOnlyLastPossibleOrdinals, parseByDayEntry } from '@/common/utils/recurrence-by-day';
// Neither of these two modules may import this one back.
import { MAX_EXDATES_PER_EVENT } from '@/server/calendar/service/import/mapper';
import { isExclusionEntry, withStoredStartAndZone } from '@/server/calendar/service/schedule_zones';

/**
 * Limits on the work an event's schedules can ask for.
 *
 * A step is one interval of a rule's frequency: one day of a daily rule, two
 * weeks of a rule that repeats every two weeks.
 */

/** The most schedules that add dates one event can have. */
export const MAX_SCHEDULES_PER_EVENT = 100;

/**
 * The most upcoming dates of one event that a rebuild of its stored dates
 * keeps, soonest first across all its schedules. Past one-off dates are stored
 * in addition. An event with more upcoming dates inside the generation horizon
 * is listed less far ahead, and later rebuilds fill in dates as time passes.
 * Its owner is not told; the cut is logged.
 */
export const MAX_UPCOMING_DATES_PER_REBUILD = 5000;

/** The longest interval an author can set. A stored schedule can hold a longer one. */
export const MAX_INTERVAL = 1000;

/** The most occurrences one rule can end after. */
export const MAX_COUNT = 10000;

/**
 * The most steps the counted rules of one event are followed for, together. A
 * counted rule has to be walked from its start, so the walk itself needs a
 * bound: 27 years of a daily rule, 192 of a weekly one.
 */
export const MAX_COUNTED_STEPS = 10000;

/**
 * The most dates one walk of a rule may visit when a window is expanded. It cuts
 * short a rule the other bounds missed, and relies on windows staying under
 * about 54 years: a daily rule reaches it in a longer one.
 *
 * The search for the next occurrences also stops widening once all the rules of
 * one window have together visited this many. `expandScheduleOccurrences` does
 * not use it; its caller's limit bounds that walk.
 */
export const MAX_WALK_DATES = 20000;

/** How far ahead, in years, each successive search for the next occurrences looks. */
export const UPCOMING_WINDOW_YEARS = [1, 5, 25, 50] as const;

/** rrule's own last year: a walk ends there whatever the rule says. */
const LAST_RRULE_YEAR = 9999;

/**
 * Upper bounds on the steps from one date of a rule to the next, by the
 * rule's shape. A longer interval can keep landing on periods without a match,
 * so rules that repeat every period have their own, lower figure.
 */
const STEP_MULTIPLIERS = {
  /** Every step yields a date. */
  everyStep: { single: 1, longer: 1 },
  dailyOnWeekdays: { single: 7, longer: 7 },
  monthlyOnDay29To31: { single: 2, longer: 6 },
  /** 29 February: a century year is a leap year only every 400 years. */
  leapDay: { single: 8, longer: 16 },
  monthlyFifthWeekday: { single: 4, longer: 17 },
  /** As above with an interval of a year or more. */
  monthlyFifthWeekdayOverYears: { single: 460, longer: 460 },
  yearly53rdWeekday: { single: 7, longer: 280 },
} as const;

/** The interval a schedule expands by: 1 unless the stored one is a whole number of at least 1. */
export function effectiveInterval(schedule: CalendarEventSchedule): number {
  return Number.isInteger(schedule.interval) && schedule.interval > 0 ? schedule.interval : 1;
}

/** The count a schedule ends after, or null when it has none that is a whole number of at least 1. */
export function effectiveCount(schedule: CalendarEventSchedule): number | null {
  return Number.isInteger(schedule.count) && schedule.count > 0 ? schedule.count : null;
}

function stepShape(schedule: CalendarEventSchedule, interval: number, start: DateTime): keyof typeof STEP_MULTIPLIERS {
  const { frequency, byDay } = schedule;
  const hasWeekdays = (byDay ?? []).some(entry => parseByDayEntry(entry) !== null);
  if (frequency === EventFrequency.DAILY) {
    return hasWeekdays ? 'dailyOnWeekdays' : 'everyStep';
  }
  if (frequency !== EventFrequency.MONTHLY && frequency !== EventFrequency.YEARLY) {
    return 'everyStep';
  }
  const monthly = frequency === EventFrequency.MONTHLY;
  if (hasWeekdays) {
    if (!hasOnlyLastPossibleOrdinals(frequency, byDay)) {
      return 'everyStep';
    }
    if (!monthly) {
      return 'yearly53rdWeekday';
    }
    return interval < 12 ? 'monthlyFifthWeekday' : 'monthlyFifthWeekdayOverYears';
  }
  const sameMonthEachStep = !monthly || interval % 12 === 0;
  if (sameMonthEachStep) {
    return start.month === 2 && start.day === 29 ? 'leapDay' : 'everyStep';
  }
  return start.day > 28 ? 'monthlyOnDay29To31' : 'everyStep';
}

/**
 * The steps a counted schedule may need to reach its last date; 0 when it has
 * no count. Worked out by arithmetic alone, and from the rule alone, so it is
 * the same whichever window is asked for. An upper bound, give or take the
 * partial period the rule starts in.
 *
 * @param schedule - A recurring schedule
 * @param start - Its start, in the zone the event's rules expand in
 */
export function countedStepsNeeded(schedule: CalendarEventSchedule, start: DateTime): number {
  const count = effectiveCount(schedule);
  if (count === null) {
    return 0;
  }
  const interval = effectiveInterval(schedule);
  const row = STEP_MULTIPLIERS[stepShape(schedule, interval, start)];
  const need = count * (interval === 1 ? row.single : row.longer);

  // A sparse rule can run out of calendar long before it runs out of count.
  // Never less than the count, so that the dates of a rule with several to a
  // step are bounded too.
  const yearsLeft = Math.max(0, LAST_RRULE_YEAR + 1 - start.year);
  const stepsPerYear = { daily: 366, weekly: 53, monthly: 12, yearly: 1 }[schedule.frequency ?? 'daily'];
  return Math.max(count, Math.min(need, Math.ceil(yearsLeft * stepsPerYear / interval)));
}

/** An interval or count as a number: 0 when there is none, NaN for anything but a number or a string of digits. */
function toNumber(value: unknown): number {
  if (value === undefined || value === null) {
    return 0;
  }
  const parsed = CalendarEventSchedule.parseDigits(value);
  return typeof parsed === 'number' ? parsed : NaN;
}

/** Whether an interval or count is a whole number from 1 to `max`. */
function isWithin(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max;
}

/** A wire entry as the schedule it will be stored as, with whatever it leaves out taken from its stored row. */
function parseEntry(entry: Record<string, any>, row: CalendarEventSchedule | undefined): CalendarEventSchedule {
  const schedule = CalendarEventSchedule.fromObject(row ? withStoredStartAndZone(entry, row) : entry);
  if (row && !('frequency' in entry)) {
    schedule.frequency = row.frequency;
  }
  schedule.interval = toNumber(row && !('interval' in entry) ? row.interval : entry.interval);
  schedule.count = toNumber(row && !('count' in entry) ? row.count : entry.count);
  if (Array.isArray(entry.byDay) && entry.byDay.length > 0) {
    // As the column holds it: written joined, read back split.
    schedule.byDay = entry.byDay.join(',').split(',');
  }
  else {
    // An update cannot clear the weekdays, so an empty list keeps the stored ones.
    schedule.byDay = row?.byDay ?? [];
  }
  return schedule;
}

/** The steps an event's counted rules need together, in the zone they expand in: the base schedule's. */
function totalCountedSteps(schedules: CalendarEventSchedule[]): number {
  const zone = CalendarEvent.baseScheduleOf(schedules)?.startDate?.zoneName ?? 'utc';
  return schedules
    .filter(schedule => schedule.frequency !== null)
    .reduce((total, schedule) => {
      const start = schedule.startDate?.setZone(zone);
      return total + countedStepsNeeded(schedule, start?.isValid ? start : DateTime.utc());
    }, 0);
}

/**
 * Rejects an author's schedules that break a limit, naming every limit broken
 * and, for a limit on a single schedule, the first schedule that breaks it.
 * Author-facing paths only: an import is stored as its feed gave it and bounded
 * when it is expanded.
 *
 * An edit passes the event's stored schedules and is refused only for making
 * things worse, because the editor sends every schedule on every save: an event
 * already over a limit can still have its title corrected. Skipped dates are
 * not checked on an edit, which cannot write them.
 *
 * A schedule that repeats needs a start that can be read. An edit may leave out
 * the start of a stored schedule, which keeps its own, and may send back one
 * that is stored without.
 *
 * An interval or count of 0 is what an unset one is sent as. It is refused only
 * as the interval of a schedule that repeats.
 *
 * Anything but a list of objects is refused, because each entry of it would be
 * stored as a schedule. So is, on a new event, an `isException` that is not a
 * boolean: storage and {@link isExclusionEntry} read other values differently.
 * An edit skips or refuses those entries itself, in reconcileSchedules. Weekdays
 * sent without a frequency are checked here against the stored one.
 *
 * @param schedules - The raw `schedules` request value; undefined or null for none
 * @param stored - On an edit, the event's stored schedules that add dates
 * @throws {ValidationError} Listing every limit broken
 */
export function validateSchedulesWithinLimits(schedules: unknown, stored?: CalendarEventSchedule[]): void {
  if (schedules === undefined || schedules === null) {
    return;
  }
  if (!Array.isArray(schedules)
    || schedules.some(entry => typeof entry !== 'object' || entry === null || Array.isArray(entry))) {
    const reason = 'schedules: must be a list of schedules';
    throw new ValidationError(reason, { schedules: [reason] });
  }
  const storedById = new Map((stored ?? []).map(row => [row.id, row]));
  const positives: CalendarEventSchedule[] = [];
  let exclusionCount = 0;
  let recurringExclusion: string | null = null;
  let badFlag: string | null = null;
  let badByDay: string | null = null;
  let badInterval: string | null = null;
  let badCount: string | null = null;
  let missingStart: string | null = null;

  schedules.forEach((entry, i) => {
    if (!stored && typeof (entry.isException ?? false) !== 'boolean') {
      badFlag ??= `schedules[${i}].isException: must be true or false`;
      return;
    }
    if (isExclusionEntry(entry)) {
      exclusionCount++;
      if (CalendarEventSchedule.parseFrequency(entry.frequency)) {
        recurringExclusion ??= `schedules[${i}].frequency: a skipped date cannot repeat`;
      }
      return;
    }

    const row = storedById.get(entry.id);
    const schedule = parseEntry(entry, row);
    positives.push(schedule);

    const byDayReason = findInvalidByDayEntry(schedule.frequency, entry.byDay);
    if (byDayReason) {
      badByDay ??= `schedules[${i}].byDay: ${byDayReason}`;
    }
    if (schedule.frequency !== null && !schedule.startDate?.isValid && !(row && !row.startDate?.isValid)) {
      missingStart ??= `schedules[${i}].start: a schedule that repeats needs a start date`;
    }
    const { interval, count } = schedule;
    const noInterval = interval === 0 && (schedule.frequency === null || (entry.interval ?? null) === null);
    if (!noInterval && !isWithin(interval, MAX_INTERVAL) && !(row && interval === toNumber(row.interval))) {
      badInterval ??= `schedules[${i}].interval: must be a whole number from 1 to ${MAX_INTERVAL}`;
    }
    if (count !== 0 && !isWithin(count, MAX_COUNT) && !(row && count === toNumber(row.count))) {
      badCount ??= `schedules[${i}].count: must be a whole number from 1 to ${MAX_COUNT}`;
    }
  });

  const errors: string[] = [];
  if (badFlag) {
    errors.push(badFlag);
  }
  if (positives.length > Math.max(MAX_SCHEDULES_PER_EVENT, stored?.length ?? 0)) {
    errors.push(`schedules: an event can have at most ${MAX_SCHEDULES_PER_EVENT} schedules`);
  }
  if (!stored && exclusionCount > MAX_EXDATES_PER_EVENT) {
    errors.push(`schedules: an event can have at most ${MAX_EXDATES_PER_EVENT} skipped dates`);
  }
  if (!stored && recurringExclusion) {
    errors.push(recurringExclusion);
  }
  if (badByDay) {
    errors.push(badByDay);
  }
  if (missingStart) {
    errors.push(missingStart);
  }
  if (badInterval) {
    errors.push(badInterval);
  }
  if (badCount) {
    errors.push(badCount);
  }
  if (totalCountedSteps(positives) > Math.max(MAX_COUNTED_STEPS, totalCountedSteps(stored ?? []))) {
    errors.push(`schedules: repeats that end after a number of occurrences can add up to at most ${MAX_COUNTED_STEPS} occurrences per event, and a pattern that often skips a turn counts for more`);
  }

  if (errors.length > 0) {
    throw new ValidationError(errors, { schedules: errors });
  }
}

/** How many entries {@link capInboundSchedules} left out. */
export interface DroppedPastLimit {
  droppedSchedules: number;
  droppedExclusions: number;
}

/** Where an entry comes in the order entries are kept: by group, then by key, lowest first. */
interface Rank {
  index: number;
  id: string;
  group: number;
  key: number;
}

/** The groups entries are kept in, first to last. */
const RANK_GROUP = { base: 0, running: 1, upcoming: 2, past: 3, unreadable: 4 } as const;

/** The most days one interval of each frequency spans. */
const MAX_DAYS_PER_INTERVAL: Record<EventFrequency, number> = {
  [EventFrequency.DAILY]: 1,
  [EventFrequency.WEEKLY]: 7,
  [EventFrequency.MONTHLY]: 31,
  [EventFrequency.YEARLY]: 366,
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** An entry as a schedule with a valid start, or null when it has none that can be read. Never throws. */
function readEntry(entry: any): CalendarEventSchedule | null {
  try {
    const stored = entry instanceof CalendarEventSchedule;
    const schedule = stored ? entry : parseEntry(entry, undefined);
    if (!stored && typeof schedule.id !== 'string') {
      // Ids break ties, and an object a peer sent may not compare.
      schedule.id = '';
    }
    return schedule.startDate?.isValid ? schedule : null;
  }
  catch {
    // A peer's value of the wrong type; the write path's own checks see it.
    return null;
  }
}

/**
 * When a schedule's last date is over, in epoch milliseconds: Infinity for a
 * rule without an end, never too early for a counted one. Worked out by
 * arithmetic, without following the rule.
 *
 * @param start - Its start, in the zone the event's rules expand in
 */
function lastEnd(schedule: CalendarEventSchedule, start: DateTime): number {
  const { frequency, endDate, eventEndTime } = schedule;
  if (frequency === null) {
    const end = [eventEndTime, endDate].find(date => date?.isValid) ?? start;
    return end.toMillis();
  }
  // A count is followed rather than an end date, as when the rule is expanded.
  if (effectiveCount(schedule) !== null) {
    const days = countedStepsNeeded(schedule, start) * effectiveInterval(schedule) * MAX_DAYS_PER_INTERVAL[frequency];
    return start.toMillis() + days * DAY_MS;
  }
  return endDate?.isValid ? endDate.toMillis() : Infinity;
}

/**
 * Ranks the schedules that add dates: the base schedule, then those already
 * running, the latest started first, then those still to start, the soonest
 * first, then those that are over, the most recent first.
 */
function rankPositives(schedules: Array<CalendarEventSchedule | null>, nowMs: number): Array<Omit<Rank, 'index'>> {
  const base = CalendarEvent.baseScheduleOf(schedules.filter(schedule => schedule !== null));
  const zone = base?.startDate?.zone ?? 'utc';
  return schedules.map((schedule) => {
    if (!schedule?.startDate) {
      return { id: '', group: RANK_GROUP.unreadable, key: 0 };
    }
    const { id } = schedule;
    const startMs = schedule.startDate.toMillis();
    if (schedule === base) {
      return { id, group: RANK_GROUP.base, key: 0 };
    }
    if (startMs > nowMs) {
      return { id, group: RANK_GROUP.upcoming, key: startMs };
    }
    const endMs = lastEnd(schedule, schedule.startDate.setZone(zone));
    return endMs > nowMs
      ? { id, group: RANK_GROUP.running, key: -startMs }
      : { id, group: RANK_GROUP.past, key: -endMs };
  });
}

/** Ranks cancelled dates: those to come, the soonest first, then past ones, the most recent first. */
function rankExclusions(schedules: Array<CalendarEventSchedule | null>, nowMs: number): Array<Omit<Rank, 'index'>> {
  return schedules.map((schedule) => {
    if (!schedule?.startDate) {
      return { id: '', group: RANK_GROUP.unreadable, key: 0 };
    }
    const { id } = schedule;
    const startMs = schedule.startDate.toMillis();
    return startMs > nowMs
      ? { id, group: RANK_GROUP.upcoming, key: startMs }
      : { id, group: RANK_GROUP.past, key: -startMs };
  });
}

/**
 * Trims the schedules of a copy of another server's event to
 * {@link MAX_SCHEDULES_PER_EVENT} that add dates and
 * {@link MAX_EXDATES_PER_EVENT} cancelled dates. Trimmed rather than refused,
 * because nobody can be shown an error.
 *
 * Kept first are the entries `keepIds` names, then the base schedule (DEC-023
 * rule 2), then the dates nearest to `now`: {@link rankPositives} and
 * {@link rankExclusions}. The order comes from the entries' own fields and
 * arithmetic, never from expanding a rule. An entry with no readable start
 * counts toward its limit and is the first to go.
 *
 * Takes wire entries or stored schedules and never throws. Kept entries are the
 * same objects in the same order, and a list within both limits comes back as
 * the same array after one counting pass, as does anything but an array.
 *
 * @param schedules - The wire `schedules` value from a payload, or an event's stored schedules
 * @param now - The instant distances are measured from
 * @param keepIds - Ids of entries to keep whatever the limits; they count toward them
 * @returns The entries to use, and how many were left out
 */
export function capInboundSchedules<T>(
  schedules: T,
  now: DateTime,
  keepIds: ReadonlySet<string> = new Set(),
): { schedules: T; dropped: DroppedPastLimit } {
  const dropped: DroppedPastLimit = { droppedSchedules: 0, droppedExclusions: 0 };
  if (!Array.isArray(schedules)) {
    return { schedules, dropped };
  }
  const isExclusion = (entry: any): boolean => Boolean(entry) && isExclusionEntry(entry);
  const exclusionCount = schedules.reduce((count, entry) => count + (isExclusion(entry) ? 1 : 0), 0);
  const positiveCount = schedules.length - exclusionCount;
  if (positiveCount <= MAX_SCHEDULES_PER_EVENT && exclusionCount <= MAX_EXDATES_PER_EVENT) {
    return { schedules, dropped };
  }

  const leftOut = new Set<number>();
  const trim = (exclusions: boolean, limit: number, rank: typeof rankPositives): number => {
    const indexes = [...schedules.keys()].filter(i => isExclusion(schedules[i]) === exclusions);
    if (indexes.length <= limit) {
      return 0;
    }
    const isNamed = (i: number): boolean => keepIds.has(schedules[i]?.id);
    const room = Math.max(0, limit - indexes.filter(isNamed).length);
    const excess = rank(indexes.map(i => readEntry(schedules[i])), now.toMillis())
      .map((ranked, i): Rank => ({ ...ranked, index: indexes[i] }))
      .filter(({ index }) => !isNamed(index))
      .sort((a, b) => a.group - b.group || a.key - b.key || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(room);
    excess.forEach(({ index }) => leftOut.add(index));
    return excess.length;
  };
  dropped.droppedSchedules = trim(false, MAX_SCHEDULES_PER_EVENT, rankPositives);
  dropped.droppedExclusions = trim(true, MAX_EXDATES_PER_EVENT, rankExclusions);
  // Entries a caller asked to keep can fill a limit on their own.
  if (leftOut.size === 0) {
    return { schedules, dropped };
  }
  return { schedules: schedules.filter((_, i) => !leftOut.has(i)) as T, dropped };
}
