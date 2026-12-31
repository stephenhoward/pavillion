import type { DateTime } from 'luxon';
import { type CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import { hasOnlyLastPossibleOrdinals, parseByDayEntry } from '@/common/utils/recurrence-by-day';

/**
 * Limits on the work an event's schedules can ask for.
 *
 * A step is one interval of a rule's frequency: one day of a daily rule, two
 * weeks of a rule that repeats every two weeks.
 */

/**
 * The most steps the counted rules of one event are followed for, together. A
 * counted rule has to be walked from its start, so the walk itself needs a
 * bound: 27 years of a daily rule, 192 of a weekly one.
 */
export const MAX_COUNTED_STEPS = 10000;

/**
 * The most dates one rrule call may visit when a window is expanded. It cuts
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
