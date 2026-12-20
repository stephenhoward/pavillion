import { describe, it, expect, afterEach } from 'vitest';
import { DateTime, Settings } from 'luxon';
import { CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import {
  eventHasNoDates,
  hasFewerThanTwoOccurrences,
  scheduleEnd,
  type RecurrenceOccurrenceInput,
} from '@/client/components/logged_in/calendar/recurrence-occurrences';

const ZONE = 'America/Los_Angeles';

/** A wall-clock start in the schedule's zone, independent of the runner's TZ. */
const start = (iso: string) => DateTime.fromISO(iso, { zone: ZONE });

/** An "ends on" rule with the given end date. */
const endsOn = (overrides: Partial<RecurrenceOccurrenceInput>, endDate: string): RecurrenceOccurrenceInput => ({
  frequency: 'weekly',
  interval: 1,
  byDay: [],
  startDate: start('2026-03-03T10:00'),
  count: 0,
  ...overrides,
  endType: 'on',
  endDate,
});

describe('hasFewerThanTwoOccurrences', () => {
  describe('no end', () => {
    it('is false for endType none', () => {
      expect(hasFewerThanTwoOccurrences({
        frequency: 'weekly', interval: 1, byDay: [], startDate: start('2026-03-03T10:00'),
        endType: 'none', count: 0, endDate: '',
      })).toBe(false);
    });

    it('is false when there is no frequency, whatever the end type', () => {
      expect(hasFewerThanTwoOccurrences({
        frequency: '', interval: 1, byDay: [], startDate: start('2026-03-03T10:00'),
        endType: 'after', count: 1, endDate: '',
      })).toBe(false);
    });
  });

  describe('ends after a count', () => {
    const after = (count: number): RecurrenceOccurrenceInput => ({
      frequency: 'daily', interval: 1, byDay: [], startDate: start('2026-03-03T10:00'),
      endType: 'after', count, endDate: '',
    });

    it('warns after 1', () => {
      expect(hasFewerThanTwoOccurrences(after(1))).toBe(true);
    });

    it('does not warn after 2', () => {
      expect(hasFewerThanTwoOccurrences(after(2))).toBe(false);
    });
  });

  describe('ends on a date', () => {
    // Weekly from Tuesday 2026-03-03 10:00: the second occurrence is 2026-03-10 10:00.
    it('warns when the end date is the second occurrence\'s date, because until is 00:00 that day', () => {
      expect(hasFewerThanTwoOccurrences(endsOn({}, '2026-03-10'))).toBe(true);
    });

    it('warns when the end date is one day before the second occurrence', () => {
      expect(hasFewerThanTwoOccurrences(endsOn({}, '2026-03-09'))).toBe(true);
    });

    it('does not warn when the end date is the day after the second occurrence', () => {
      expect(hasFewerThanTwoOccurrences(endsOn({}, '2026-03-11'))).toBe(false);
    });

    it('is false with no end date chosen yet', () => {
      expect(hasFewerThanTwoOccurrences(endsOn({}, ''))).toBe(false);
    });

    it('does not count a Wednesday start for a Monday-only weekly rule', () => {
      // Occurrences are Mon 03-09 and Mon 03-16; the Wednesday start is not one.
      const wednesday = { byDay: ['MO'], startDate: start('2026-03-04T10:00') };
      expect(hasFewerThanTwoOccurrences(endsOn(wednesday, '2026-03-12'))).toBe(true);
      expect(hasFewerThanTwoOccurrences(endsOn(wednesday, '2026-03-17'))).toBe(false);
    });

    it('counts both weekdays of a two-weekday weekly rule', () => {
      const monWed = { byDay: ['MO', 'WE'], startDate: start('2026-03-02T10:00') };
      expect(hasFewerThanTwoOccurrences(endsOn(monWed, '2026-03-05'))).toBe(false);
      expect(hasFewerThanTwoOccurrences(endsOn(monWed, '2026-03-03'))).toBe(true);
    });

    it('expands a monthly nth-weekday rule', () => {
      // First Mondays: 2026-03-02, then 2026-04-06.
      const firstMonday = { frequency: 'monthly', byDay: ['1MO'], startDate: start('2026-03-02T10:00') };
      expect(hasFewerThanTwoOccurrences(endsOn(firstMonday, '2026-04-05'))).toBe(true);
      expect(hasFewerThanTwoOccurrences(endsOn(firstMonday, '2026-04-07'))).toBe(false);
    });

    it('steps by the interval', () => {
      // Every second week from 03-03: the second occurrence is 03-17.
      expect(hasFewerThanTwoOccurrences(endsOn({ interval: 2 }, '2026-03-16'))).toBe(true);
      expect(hasFewerThanTwoOccurrences(endsOn({ interval: 2 }, '2026-03-18'))).toBe(false);
    });

    it('treats an interval that is not a positive integer as 1', () => {
      expect(hasFewerThanTwoOccurrences(endsOn({ interval: 0 }, '2026-03-11'))).toBe(false);
    });

    it('expands a yearly rule', () => {
      const yearly = { frequency: 'yearly', startDate: start('2026-03-03T10:00') };
      expect(hasFewerThanTwoOccurrences(endsOn(yearly, '2027-03-02'))).toBe(true);
      expect(hasFewerThanTwoOccurrences(endsOn(yearly, '2027-03-04'))).toBe(false);
    });

    it('expands a late-evening Los Angeles start in its own wall clock, not UTC', () => {
      // 23:30 in Los Angeles is the next day in UTC. Daily from 03-10 23:30,
      // the second occurrence is 03-11 23:30, before 03-12 00:00 in Los Angeles.
      const lateDaily = { frequency: 'daily', startDate: start('2026-03-10T23:30') };
      expect(hasFewerThanTwoOccurrences(endsOn(lateDaily, '2026-03-12'))).toBe(false);
      expect(hasFewerThanTwoOccurrences(endsOn(lateDaily, '2026-03-11'))).toBe(true);
    });

    it('steps wall-clock time across a daylight-saving change', () => {
      // Clocks spring forward on 2026-03-08. Wall-clock stepping gives 03-07
      // 23:30 and 03-08 23:30, both before 03-09 00:00. Stepping 24 absolute
      // hours would give 03-09 00:30 PDT, after the until, and warn.
      const dstDaily = { frequency: 'daily', startDate: start('2026-03-07T23:30') };
      expect(hasFewerThanTwoOccurrences(endsOn(dstDaily, '2026-03-09'))).toBe(false);
    });

    it('is false with no start date, since there is nothing to expand from', () => {
      expect(hasFewerThanTwoOccurrences(endsOn({ startDate: null }, '2026-03-11'))).toBe(false);
    });

    it('is false for an unparseable end date, treating it as no end chosen', () => {
      expect(hasFewerThanTwoOccurrences(endsOn({}, 'not-a-date'))).toBe(false);
    });
  });

  it('warns for endType after with count 0, a state the sheet never shows (it keeps a minimum of 1)', () => {
    expect(hasFewerThanTwoOccurrences({
      frequency: 'daily', interval: 1, byDay: [], startDate: start('2026-03-03T10:00'),
      endType: 'after', count: 0, endDate: '',
    })).toBe(true);
  });
});

describe('scheduleEnd', () => {
  const originalZone = Settings.defaultZone;

  afterEach(() => {
    Settings.defaultZone = originalZone;
  });

  /** A saved schedule; weekly from Tuesday 2026-03-03 10:00 Los Angeles unless overridden. */
  const schedule = (overrides: Partial<CalendarEventSchedule>): CalendarEventSchedule => {
    const s = new CalendarEventSchedule('s1', start('2026-03-03T10:00'));
    s.frequency = EventFrequency.WEEKLY;
    s.interval = 1;
    return Object.assign(s, overrides);
  };

  it('returns the count when both a count and an end date are set', () => {
    const s = schedule({ count: 5, endDate: start('2026-03-17T00:00') });
    expect(scheduleEnd(s, ZONE)).toEqual({ kind: 'count', count: 5 });
  });

  it('excludes the end date\'s own occurrence for a 00:00 until, as the sheet stores it', () => {
    const result = scheduleEnd(schedule({ endDate: DateTime.fromISO('2026-03-17', { zone: ZONE }) }), ZONE);
    expect(result?.kind).toBe('until');
    const last = result?.kind === 'until' ? result.last : null;
    expect(last?.toMillis()).toBe(start('2026-03-10T10:00').toMillis());
  });

  it('includes the end date\'s own occurrence for a 23:59 until, as an ICS import may store it', () => {
    const result = scheduleEnd(schedule({ endDate: start('2026-03-17T23:59') }), ZONE);
    const last = result?.kind === 'until' ? result.last : null;
    expect(last?.toMillis()).toBe(start('2026-03-17T10:00').toMillis());
  });

  it('gives no last occurrence for an unreachable BYDAY ordinal', () => {
    const s = schedule({
      frequency: EventFrequency.MONTHLY,
      byDay: ['6MO'],
      endDate: start('2027-03-01T00:00'),
    });
    expect(scheduleEnd(s, ZONE)).toEqual({ kind: 'until', last: null });
  });

  it('gives no last occurrence when the until falls before the first occurrence', () => {
    const s = schedule({ endDate: start('2026-03-02T00:00') });
    expect(scheduleEnd(s, ZONE)).toEqual({ kind: 'until', last: null });
  });

  it('is null for a schedule with no frequency, even though a one-off carries an end date', () => {
    const s = schedule({ frequency: null, endDate: start('2026-03-03T12:00') });
    expect(scheduleEnd(s, ZONE)).toBeNull();
  });

  it('is null for an open-ended rule', () => {
    expect(scheduleEnd(schedule({}), ZONE)).toBeNull();
  });

  it('finds a late-evening Los Angeles occurrence on its Los Angeles date when the process zone is UTC', () => {
    Settings.defaultZone = 'UTC';
    // 22:00 in Los Angeles is 06:00 the next day in UTC. The series crosses
    // the 2026-03-08 daylight-saving change, so stepping in any zone but Los
    // Angeles would land the last occurrence an hour off.
    const s = schedule({
      startDate: start('2026-03-03T22:00'),
      endDate: start('2026-03-17T23:59'),
    });
    const result = scheduleEnd(s, ZONE);
    const last = result?.kind === 'until' ? result.last : null;
    expect(last?.setZone(ZONE).toISODate()).toBe('2026-03-17');
    expect(last?.toMillis()).toBe(start('2026-03-17T22:00').toMillis());
  });

  it('steps in the zone it is given, not the zone the schedule\'s dates carry', () => {
    // The same instants as above, held in UTC. Stepping in UTC would keep
    // 06:00 UTC across the 2026-03-08 change and end at 23:00 Los Angeles.
    const utc = (iso: string) => start(iso).setZone('UTC');
    const s = schedule({
      startDate: utc('2026-03-03T22:00'),
      endDate: utc('2026-03-17T23:59'),
    });
    const result = scheduleEnd(s, ZONE);
    const last = result?.kind === 'until' ? result.last : null;
    expect(last?.toMillis()).toBe(start('2026-03-17T22:00').toMillis());
  });
});

describe('eventHasNoDates', () => {
  const originalZone = Settings.defaultZone;

  afterEach(() => {
    Settings.defaultZone = originalZone;
  });

  /** A positive schedule; weekly from Tuesday 2026-03-03 10:00 Los Angeles unless overridden. */
  const positive = (overrides: Partial<CalendarEventSchedule>): CalendarEventSchedule => {
    const s = new CalendarEventSchedule('s1', start('2026-03-03T10:00'));
    s.frequency = EventFrequency.WEEKLY;
    s.interval = 1;
    return Object.assign(s, overrides);
  };

  /** A single-date cancellation row at `instant`, hidden unless overridden. */
  const cancellation = (instant: DateTime, overrides: Partial<CalendarEventSchedule> = {}): CalendarEventSchedule => {
    const s = new CalendarEventSchedule('x', instant);
    s.isExclusion = true;
    s.hideFromPublic = true;
    return Object.assign(s, overrides);
  };

  /** A one-off positive at 2026-03-03 10:00 Los Angeles. */
  const oneOff = () => positive({ frequency: null });

  it('is true when the until falls before the first occurrence', () => {
    expect(eventHasNoDates([positive({ endDate: start('2026-03-02T00:00') })], ZONE)).toBe(true);
  });

  it('is true for a one-off whose date carries a hidden cancellation', () => {
    const cancelled = cancellation(start('2026-03-03T10:00').toUTC());
    expect(eventHasNoDates([oneOff(), cancelled], ZONE)).toBe(true);
  });

  it('is false for a one-off whose date carries only a shown cancellation', () => {
    const cancelled = cancellation(start('2026-03-03T10:00').toUTC(), { hideFromPublic: false });
    expect(eventHasNoDates([oneOff(), cancelled], ZONE)).toBe(false);
  });

  it('is false when a hidden cancellation falls on a different instant from the one-off', () => {
    const cancelled = cancellation(start('2026-03-03T11:00').toUTC());
    expect(eventHasNoDates([oneOff(), cancelled], ZONE)).toBe(false);
  });

  describe('a weekly Europe/Paris event across the 29 March daylight-saving change', () => {
    const PARIS = 'Europe/Paris';
    const paris = (iso: string) => DateTime.fromISO(iso, { zone: PARIS });
    const weekly = () => positive({ startDate: paris('2026-03-24T19:00'), count: 2 });
    // Exclusion rows are stored as UTC instants (DEC-023): 18:00 UTC before the
    // change, 17:00 UTC after it.
    const firstRow = () => cancellation(DateTime.fromISO('2026-03-24T18:00', { zone: 'utc' }));
    const secondRow = () => cancellation(DateTime.fromISO('2026-03-31T17:00', { zone: 'utc' }));

    it('is true when both of its dates are hidden-cancelled', () => {
      Settings.defaultZone = 'UTC';
      expect(eventHasNoDates([weekly(), firstRow(), secondRow()], PARIS)).toBe(true);
    });

    it('is false when one of its dates is not cancelled', () => {
      Settings.defaultZone = 'UTC';
      expect(eventHasNoDates([weekly(), firstRow()], PARIS)).toBe(false);
    });
  });

  it('is false for an open-ended weekly rule', () => {
    expect(eventHasNoDates([positive({})], ZONE)).toBe(false);
  });

  it('is false when no positive schedule has a start yet', () => {
    expect(eventHasNoDates([positive({ startDate: null })], ZONE)).toBe(false);
  });

  it('is false for no schedules at all', () => {
    expect(eventHasNoDates([], ZONE)).toBe(false);
  });

  it('is false when one of two schedules has dates', () => {
    const empty = positive({ id: 's1', endDate: start('2026-03-02T00:00') });
    const dated = positive({ id: 's2', startDate: start('2026-04-07T10:00'), count: 3 });
    expect(eventHasNoDates([empty, dated], ZONE)).toBe(false);
  });

  it('is true when an unreachable BYDAY ordinal is the only schedule', () => {
    const s = positive({ frequency: EventFrequency.MONTHLY, byDay: ['6MO'] });
    expect(eventHasNoDates([s], ZONE)).toBe(true);
  });

  it('answers has dates once the walk passes NO_DATES_WALK_LIMIT hidden dates', () => {
    // Every one of the 1001 dates is hidden, so only the limit makes this false.
    const daily = positive({ frequency: EventFrequency.DAILY, count: 1001, startDate: start('2026-03-03T10:00') });
    const rows = Array.from({ length: 1001 }, (_, i) =>
      cancellation(start('2026-03-03T10:00').plus({ days: i }).toUTC()));
    expect(eventHasNoDates([daily, ...rows], ZONE)).toBe(false);
  });

  it('finds the 1000th date of a daily rule whose first 999 are hidden-cancelled', () => {
    const daily = positive({ frequency: EventFrequency.DAILY, count: 1000, startDate: start('2026-03-03T10:00') });
    const rows = Array.from({ length: 999 }, (_, i) =>
      cancellation(start('2026-03-03T10:00').plus({ days: i }).toUTC()));
    expect(eventHasNoDates([daily, ...rows], ZONE)).toBe(false);
  });
});
