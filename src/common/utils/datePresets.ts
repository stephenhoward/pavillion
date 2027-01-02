import { DateTime, Duration, type DurationLike } from 'luxon';
import { DEFAULT_DATE_RANGES, type DefaultDateRange } from '@/common/model/calendar';

/**
 * Interface for date range with ISO date strings
 */
export interface DateRange {
  startDate: string;
  endDate: string;
}

/**
 * Map of range type to the duration it spans. Month ranges are calendar months
 * rather than a fixed day count, so "6 months" ends on the same day of the
 * month it started on (clamped when the target month is shorter).
 */
const rangeDurationMap: Record<DefaultDateRange, DurationLike> = {
  '1week': { weeks: 1 },
  '2weeks': { weeks: 2 },
  '1month': { months: 1 },
  '3months': { months: 3 },
  '6months': { months: 6 },
  '9months': { months: 9 },
  '12months': { months: 12 },
};

/**
 * Months spanned by the longest option in {@link DEFAULT_DATE_RANGES},
 * rounded up. The server never materialises fewer months of event instances
 * than this, so no calendar's default range runs past its stored rows.
 */
export const LONGEST_DEFAULT_DATE_RANGE_MONTHS = Math.max(
  ...DEFAULT_DATE_RANGES.map(range => Math.ceil(Duration.fromDurationLike(rangeDurationMap[range]).as('months'))),
);

/**
 * Get the start of the week (Sunday) for a given date
 *
 * Exported because the calendar week view windows its fetch on the same
 * Sunday-based week as the "This Week" / "Next Week" presets.
 *
 * @param date - DateTime to find week start for (defaults to today)
 * @returns DateTime for the Sunday of that week
 */
export function getWeekStart(date?: DateTime): DateTime {
  const now = date || DateTime.now();

  // Luxon weekday: Monday=1, Sunday=7
  // We want Sunday as the start of the week
  const currentWeekday = now.weekday;

  if (currentWeekday === 7) {
    // Already Sunday
    return now.startOf('day');
  }
  else {
    // Go back to previous Sunday
    const daysToSubtract = currentWeekday; // Monday=1 day back, Saturday=6 days back
    return now.minus({ days: daysToSubtract }).startOf('day');
  }
}

/**
 * Get the end of the week (Saturday) for a given date
 *
 * @param date - DateTime to find week end for (defaults to today)
 * @returns DateTime for the Saturday of that week
 */
function getWeekEnd(date?: DateTime): DateTime {
  const weekStart = getWeekStart(date);
  return weekStart.plus({ days: 6 }).endOf('day');
}

/**
 * Get the date range for "This Week" (Sunday-Saturday of current week)
 * Uses browser timezone for calculating "today"
 *
 * @param referenceDate - Optional reference date (defaults to now)
 * @returns DateRange with startDate and endDate as ISO date strings (YYYY-MM-DD)
 */
export function getThisWeek(referenceDate?: DateTime): DateRange {
  const weekStart = getWeekStart(referenceDate);
  const weekEnd = getWeekEnd(referenceDate);

  return {
    startDate: weekStart.toISODate() as string,
    endDate: weekEnd.toISODate() as string,
  };
}

/**
 * Get the date range for "Next Week" (Sunday-Saturday of following week)
 * Uses browser timezone for calculating "today"
 *
 * @param referenceDate - Optional reference date (defaults to now)
 * @returns DateRange with startDate and endDate as ISO date strings (YYYY-MM-DD)
 */
export function getNextWeek(referenceDate?: DateTime): DateRange {
  const thisWeekStart = getWeekStart(referenceDate);
  const nextWeekStart = thisWeekStart.plus({ days: 7 });
  const nextWeekEnd = nextWeekStart.plus({ days: 6 }).endOf('day');

  return {
    startDate: nextWeekStart.toISODate() as string,
    endDate: nextWeekEnd.toISODate() as string,
  };
}

/**
 * Get the default date range for public calendar view
 * This is used when no explicit date filter is specified.
 *
 * @param rangeType - One of DEFAULT_DATE_RANGES, defaults to '2weeks'
 * @param referenceDate - Optional reference date (defaults to now)
 * @returns DateRange with startDate (today) and endDate based on range type
 */
export function getDefaultDateRange(rangeType: DefaultDateRange = '2weeks', referenceDate?: DateTime): DateRange {
  const today = (referenceDate || DateTime.now()).startOf('day');
  const duration = rangeDurationMap[rangeType] || rangeDurationMap['2weeks'];
  const endDate = today.plus(duration).endOf('day');

  return {
    startDate: today.toISODate() as string,
    endDate: endDate.toISODate() as string,
  };
}

/** The first instant of the day, which is the earlier midnight where clocks going back repeat it. */
function firstInstant(day: DateTime): DateTime {
  return DateTime.min(...day.startOf('day').getPossibleOffsets()) as DateTime;
}

/**
 * Get the first instant of a day in the browser's zone.
 *
 * For browser code only: on the server the default zone is the process zone,
 * which no date may depend on (DEC-023 rule 4).
 *
 * @param date - ISO date string (YYYY-MM-DD)
 * @returns ISO date-time string with offset, or the input unchanged if it cannot be read
 */
export function dayStartInstant(date: string): string {
  const day = DateTime.fromISO(date);
  return day.isValid ? firstInstant(day).toISO() as string : date;
}

/**
 * Get the last instant of a day in the browser's zone: one millisecond before
 * the next day's first instant.
 *
 * For browser code only: on the server the default zone is the process zone,
 * which no date may depend on (DEC-023 rule 4).
 *
 * @param date - ISO date string (YYYY-MM-DD)
 * @returns ISO date-time string with offset, or the input unchanged if it cannot be read
 */
export function dayEndInstant(date: string): string {
  const day = DateTime.fromISO(date);
  return day.isValid
    ? firstInstant(day.plus({ days: 1 })).minus({ milliseconds: 1 }).toISO() as string
    : date;
}
