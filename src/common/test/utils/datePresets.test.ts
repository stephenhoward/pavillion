import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DateTime, Settings } from 'luxon';
import {
  dayEndInstant,
  dayStartInstant,
  getThisWeek,
  getNextWeek,
  getDefaultDateRange,
  LONGEST_DEFAULT_DATE_RANGE_MONTHS,
} from '@/common/utils/datePresets';

describe('Date Preset Utilities', () => {
  describe('getThisWeek', () => {
    it('should return Sunday-Saturday of current week', () => {
      const { startDate, endDate } = getThisWeek();

      // Parse the dates
      const start = DateTime.fromISO(startDate);
      const end = DateTime.fromISO(endDate);

      // Start should be a Sunday
      expect(start.weekday).toBe(7); // Luxon: Sunday is 7
      // End should be a Saturday
      expect(end.weekday).toBe(6); // Luxon: Saturday is 6

      // Should be 6 days apart
      expect(end.diff(start, 'days').days).toBe(6);
    });

    it('should return dates in ISO format (YYYY-MM-DD)', () => {
      const { startDate, endDate } = getThisWeek();

      // Should match ISO date format
      expect(startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should handle year boundary correctly', () => {
      // Test a date in late December
      const testDate = DateTime.fromISO('2024-12-30'); // Monday
      const { startDate, endDate } = getThisWeek(testDate);

      const start = DateTime.fromISO(startDate);
      const end = DateTime.fromISO(endDate);

      // Should span year boundary
      expect(start.year).toBe(2024);
      expect(start.month).toBe(12);
      expect(start.day).toBe(29); // Sunday before Monday 12/30

      expect(end.year).toBe(2025);
      expect(end.month).toBe(1);
      expect(end.day).toBe(4); // Saturday after Sunday 12/29
    });
  });

  describe('getNextWeek', () => {
    it('should return Sunday-Saturday of next week', () => {
      const { startDate, endDate } = getNextWeek();

      const start = DateTime.fromISO(startDate);
      const end = DateTime.fromISO(endDate);

      // Start should be a Sunday
      expect(start.weekday).toBe(7);
      // End should be a Saturday
      expect(end.weekday).toBe(6);

      // Should be 6 days apart
      expect(end.diff(start, 'days').days).toBe(6);
    });

    it('should be exactly one week after this week', () => {
      const thisWeek = getThisWeek();
      const nextWeek = getNextWeek();

      const thisStart = DateTime.fromISO(thisWeek.startDate);
      const nextStart = DateTime.fromISO(nextWeek.startDate);

      // Next week should start 7 days after this week
      expect(nextStart.diff(thisStart, 'days').days).toBe(7);
    });

    it('should return dates in ISO format (YYYY-MM-DD)', () => {
      const { startDate, endDate } = getNextWeek();

      expect(startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should handle year boundary correctly', () => {
      // Test a date in late December where next week spans into new year
      const testDate = DateTime.fromISO('2024-12-30'); // Monday
      const { startDate, endDate } = getNextWeek(testDate);

      const start = DateTime.fromISO(startDate);
      const end = DateTime.fromISO(endDate);

      // Next week starts on Sunday Jan 5, 2025 (one week after Dec 29)
      expect(start.year).toBe(2025);
      expect(start.month).toBe(1);
      expect(start.day).toBe(5); // Sunday of next week

      expect(end.year).toBe(2025);
      expect(end.month).toBe(1);
      expect(end.day).toBe(11); // Saturday of next week
    });
  });

  describe('Browser timezone handling', () => {
    it('should use system timezone when no date provided', () => {
      const { startDate } = getThisWeek();
      const start = DateTime.fromISO(startDate);

      // Should have a valid timezone (system default)
      expect(start.zoneName).toBeTruthy();
      expect(start.isValid).toBe(true);
    });

    it('should respect provided date timezone', () => {
      const testDate = DateTime.fromISO('2024-11-15T12:00:00', { zone: 'America/New_York' });
      const { startDate } = getThisWeek(testDate);
      const start = DateTime.fromISO(startDate);

      expect(start.isValid).toBe(true);
    });
  });

  describe('getDefaultDateRange', () => {
    it('should return today as start date', () => {
      const testDate = DateTime.fromISO('2025-01-15');
      const { startDate } = getDefaultDateRange('2weeks', testDate);

      expect(startDate).toBe('2025-01-15');
    });

    it('should return 14 days from today as end date by default', () => {
      const testDate = DateTime.fromISO('2025-01-15');
      const { endDate } = getDefaultDateRange('2weeks', testDate);

      expect(endDate).toBe('2025-01-29');
    });

    it('should return dates in ISO format (YYYY-MM-DD)', () => {
      const { startDate, endDate } = getDefaultDateRange();

      expect(startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should handle year boundary correctly', () => {
      const testDate = DateTime.fromISO('2024-12-25');
      const { startDate, endDate } = getDefaultDateRange('2weeks', testDate);

      expect(startDate).toBe('2024-12-25');
      expect(endDate).toBe('2025-01-08');
    });

    it('should span exactly 14 days for 2weeks range', () => {
      const { startDate, endDate } = getDefaultDateRange('2weeks');

      const start = DateTime.fromISO(startDate);
      const end = DateTime.fromISO(endDate);

      expect(end.diff(start, 'days').days).toBe(14);
    });

    it('should span exactly 7 days for 1week range', () => {
      const testDate = DateTime.fromISO('2025-01-15');
      const { startDate, endDate } = getDefaultDateRange('1week', testDate);

      expect(startDate).toBe('2025-01-15');
      expect(endDate).toBe('2025-01-22');

      const start = DateTime.fromISO(startDate);
      const end = DateTime.fromISO(endDate);
      expect(end.diff(start, 'days').days).toBe(7);
    });

    it('should span one calendar month for 1month range', () => {
      const testDate = DateTime.fromISO('2025-01-15');
      const { startDate, endDate } = getDefaultDateRange('1month', testDate);

      expect(startDate).toBe('2025-01-15');
      expect(endDate).toBe('2025-02-15');
    });

    it('should span whole calendar months for the multi-month ranges', () => {
      const testDate = DateTime.fromISO('2025-01-15');

      expect(getDefaultDateRange('3months', testDate).endDate).toBe('2025-04-15');
      expect(getDefaultDateRange('6months', testDate).endDate).toBe('2025-07-15');
      expect(getDefaultDateRange('9months', testDate).endDate).toBe('2025-10-15');
      expect(getDefaultDateRange('12months', testDate).endDate).toBe('2026-01-15');
    });

    it('should keep today as the start date for the multi-month ranges', () => {
      const testDate = DateTime.fromISO('2025-01-15');

      for (const range of ['3months', '6months', '9months', '12months'] as const) {
        expect(getDefaultDateRange(range, testDate).startDate).toBe('2025-01-15');
      }
    });

    it('should clamp to the last day of a shorter target month', () => {
      // 31 January has no 31st three months later (30 April), and February
      // 2024 is a leap month, so both clamps are exercised here.
      const testDate = DateTime.fromISO('2024-01-31');

      expect(getDefaultDateRange('1month', testDate).endDate).toBe('2024-02-29');
      expect(getDefaultDateRange('3months', testDate).endDate).toBe('2024-04-30');
    });

    it('should cross the year boundary for 12months', () => {
      const testDate = DateTime.fromISO('2025-11-20');
      const { startDate, endDate } = getDefaultDateRange('12months', testDate);

      expect(startDate).toBe('2025-11-20');
      expect(endDate).toBe('2026-11-20');
    });

    it('should default to 2weeks if no range type specified', () => {
      const testDate = DateTime.fromISO('2025-01-15');
      const defaultResult = getDefaultDateRange(undefined, testDate);
      const explicitResult = getDefaultDateRange('2weeks', testDate);

      expect(defaultResult.startDate).toBe(explicitResult.startDate);
      expect(defaultResult.endDate).toBe(explicitResult.endDate);
    });
  });

  describe('LONGEST_DEFAULT_DATE_RANGE_MONTHS', () => {
    it('is the month span of the longest default range option', () => {
      expect(LONGEST_DEFAULT_DATE_RANGE_MONTHS).toBe(12);
    });
  });

  describe('dayStartInstant and dayEndInstant', () => {
    let savedDefaultZone: typeof Settings.defaultZone;

    beforeEach(() => {
      savedDefaultZone = Settings.defaultZone;
    });

    afterEach(() => {
      Settings.defaultZone = savedDefaultZone;
    });

    it.each([
      {
        name: 'clocks go forward',
        zone: 'America/Los_Angeles',
        date: '2026-03-08',
        nextDate: '2026-03-09',
        start: '2026-03-08T00:00:00.000-08:00',
        end: '2026-03-08T23:59:59.999-07:00',
      },
      {
        name: 'clocks go back',
        zone: 'Europe/Berlin',
        date: '2026-10-25',
        nextDate: '2026-10-26',
        start: '2026-10-25T00:00:00.000+02:00',
        end: '2026-10-25T23:59:59.999+01:00',
      },
      {
        name: 'midnight is skipped',
        zone: 'America/Santiago',
        date: '2026-09-06',
        nextDate: '2026-09-07',
        start: '2026-09-06T01:00:00.000-03:00',
        end: '2026-09-06T23:59:59.999-03:00',
      },
      {
        name: 'midnight comes twice',
        zone: 'Atlantic/Azores',
        date: '2026-10-25',
        nextDate: '2026-10-26',
        start: '2026-10-25T00:00:00.000+00:00',
        end: '2026-10-25T23:59:59.999-01:00',
      },
    ])('covers the whole day when $name ($zone)', ({ zone, date, nextDate, start, end }) => {
      Settings.defaultZone = zone;

      expect(dayStartInstant(date)).toBe(start);
      expect(dayEndInstant(date)).toBe(end);
      expect(DateTime.fromISO(end).plus({ milliseconds: 1 }).toMillis())
        .toBe(DateTime.fromISO(dayStartInstant(nextDate)).toMillis());
    });

    it('returns an unreadable date unchanged', () => {
      expect(dayStartInstant('not-a-date')).toBe('not-a-date');
      expect(dayEndInstant('2026-02-30')).toBe('2026-02-30');
    });
  });
});
