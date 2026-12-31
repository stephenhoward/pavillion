import { describe, expect, it } from 'vitest';

import { ValidationError } from '@/common/exceptions/base';
import { CalendarEventSchedule } from '@/common/model/events';
import { MAX_EXDATES_PER_EVENT } from '@/server/calendar/service/import/mapper';
import {
  MAX_COUNT,
  MAX_COUNTED_STEPS,
  MAX_INTERVAL,
  MAX_SCHEDULES_PER_EVENT,
  validateSchedulesWithinLimits,
} from '@/server/calendar/service/schedule_limits';

type Wire = Record<string, unknown>;

const ONE_OFF: Wire = { start: '2040-03-05T10:00:00Z', timezone: 'UTC' };
const DAILY: Wire = { ...ONE_OFF, frequency: 'daily', interval: 1 };
const EXCLUSION: Wire = { ...ONE_OFF, isException: true };

const copies = (n: number, entry: Wire): Wire[] => Array.from({ length: n }, () => ({ ...entry }));

function errorsOf(schedules: unknown, stored?: Wire[]): string[] {
  try {
    validateSchedulesWithinLimits(schedules, stored?.map(s => CalendarEventSchedule.fromObject(s)));
  }
  catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return (error as ValidationError).errors;
  }
  return [];
}

const TOO_MANY_SCHEDULES = 'schedules: an event can have at most 100 schedules';
const TOO_MANY_EXCLUSIONS = 'schedules: an event can have at most 1000 skipped dates';
const RECURRING_EXCLUSION = 'schedules[0].frequency: a skipped date cannot repeat';
const BAD_INTERVAL = 'schedules[0].interval: must be a whole number from 1 to 1000';
const BAD_COUNT = 'schedules[0].count: must be a whole number from 1 to 10000';
const TOO_MANY_STEPS = 'schedules: repeats that end after a number of occurrences can add up to at most 10000 occurrences per event, and a pattern that often skips a turn counts for more';
const NOT_A_LIST = 'schedules: must be a list of schedules';
const BAD_FLAG = 'schedules[0].isException: must be true or false';

describe('validateSchedulesWithinLimits', () => {
  it('pins the value of each limit', () => {
    expect([MAX_SCHEDULES_PER_EVENT, MAX_EXDATES_PER_EVENT, MAX_INTERVAL, MAX_COUNT, MAX_COUNTED_STEPS])
      .toEqual([100, 1000, 1000, 10000, 10000]);
  });

  describe('for a new event', () => {
    it.each<[string, unknown]>([
      ['100 schedules', copies(100, ONE_OFF)],
      ['1,000 skipped dates beside 100 schedules', [...copies(100, ONE_OFF), ...copies(1000, EXCLUSION)]],
      ['an interval of 1', [DAILY]],
      ['an interval of 1,000', [{ ...DAILY, interval: 1000 }]],
      ['no interval', [{ ...ONE_OFF, frequency: 'daily' }]],
      ['the zeros a one-off is sent with', [{ ...ONE_OFF, frequency: null, interval: 0, count: 0 }]],
      ['the zero count of a rule without an end', [{ ...DAILY, count: 0 }]],
      ['a count of 1', [{ ...DAILY, count: 1 }]],
      ['a count of 10,000', [{ ...DAILY, count: 10000 }]],
      ['counts of 10,000 steps together', copies(2, { ...DAILY, count: 5000 })],
      ['a monthly fifth weekday counted 2,500 times', [{ ...DAILY, frequency: 'monthly', byDay: ['5FR'], count: 2500 }]],
      ['a count sent as digits', [{ ...DAILY, count: '10000' }]],
      ['an exception flag of false or null', [{ ...ONE_OFF, isException: false }, { ...ONE_OFF, isException: null }]],
      ['no schedules', undefined],
      ['null for no schedules', null],
    ])('accepts %s', (_name, schedules) => {
      expect(errorsOf(schedules)).toEqual([]);
    });

    it.each<[string, unknown, string[]]>([
      ['schedules that are not a list', 'daily', [NOT_A_LIST]],
      ['a number in the list', [ONE_OFF, 1], [NOT_A_LIST]],
      ['null in the list', [null], [NOT_A_LIST]],
      ['a list in the list', [[ONE_OFF]], [NOT_A_LIST]],
      ['an exception flag of 0', [{ ...ONE_OFF, isException: 0 }], [BAD_FLAG]],
      ['an exception flag of "false"', [{ ...ONE_OFF, isException: 'false' }], [BAD_FLAG]],
      ['an empty exception flag', [{ ...ONE_OFF, isException: '' }], [BAD_FLAG]],
      ['101 schedules', copies(101, ONE_OFF), [TOO_MANY_SCHEDULES]],
      ['1,001 skipped dates', copies(1001, EXCLUSION), [TOO_MANY_EXCLUSIONS]],
      ['a skipped date that repeats', [{ ...EXCLUSION, frequency: 'weekly' }], [RECURRING_EXCLUSION]],
      ['an interval of 0', [{ ...DAILY, interval: 0 }], [BAD_INTERVAL]],
      ['a negative interval', [{ ...DAILY, interval: -1 }], [BAD_INTERVAL]],
      ['a fractional interval', [{ ...DAILY, interval: 1.5 }], [BAD_INTERVAL]],
      ['an interval of 1,001', [{ ...DAILY, interval: 1001 }], [BAD_INTERVAL]],
      ['an interval of 1,001 sent as text', [{ ...DAILY, interval: '1001' }], [BAD_INTERVAL]],
      ['an interval in exponent form', [{ ...DAILY, interval: '1e2' }], [BAD_INTERVAL]],
      ['an empty interval', [{ ...DAILY, interval: '' }], [BAD_INTERVAL]],
      ['an interval that is not a number', [{ ...DAILY, interval: true }], [BAD_INTERVAL]],
      ['a count in exponent form', [{ ...DAILY, count: '1e3' }], [BAD_COUNT]],
      ['a count in hexadecimal', [{ ...DAILY, count: '0x10' }], [BAD_COUNT]],
      ['a negative count', [{ ...DAILY, count: -1 }], [BAD_COUNT]],
      ['a fractional count', [{ ...DAILY, count: 1.5 }], [BAD_COUNT]],
      ['a count of 10,001', [{ ...DAILY, count: 10001 }], [BAD_COUNT, TOO_MANY_STEPS]],
      ['counts of 10,001 steps together', [{ ...DAILY, count: 5000 }, { ...DAILY, count: 5001 }], [TOO_MANY_STEPS]],
      [
        'a count that is over only in the zone of the first schedule',
        [
          { start: '2040-01-01T00:00:00Z', timezone: 'Asia/Tokyo' },
          // The 28th in UTC, but the 29th in Tokyo, which some months lack.
          { start: '2040-01-28T20:00:00Z', timezone: 'UTC', frequency: 'monthly', interval: 1, count: 5001 },
        ],
        [TOO_MANY_STEPS],
      ],
      ['a monthly fifth weekday counted 2,501 times', [{ ...DAILY, frequency: 'monthly', byDay: ['5FR'], count: 2501 }], [TOO_MANY_STEPS]],
      ['a count whose dates are sparse', [{ ...DAILY, byDay: ['MO'], count: 1429 }], [TOO_MANY_STEPS]],
    ])('refuses %s', (_name, schedules, errors) => {
      expect(errorsOf(schedules)).toEqual(errors);
    });

    it('names every limit broken in one error', () => {
      const schedules = [
        { ...DAILY, isException: true },
        ...copies(1000, EXCLUSION),
        { ...DAILY, interval: 5000 },
        { ...DAILY, count: 20000 },
        ...copies(99, ONE_OFF),
      ];
      expect(errorsOf(schedules)).toEqual([
        TOO_MANY_SCHEDULES,
        TOO_MANY_EXCLUSIONS,
        RECURRING_EXCLUSION,
        BAD_INTERVAL.replace('[0]', '[1001]'),
        BAD_COUNT.replace('[0]', '[1002]'),
        TOO_MANY_STEPS,
      ]);
    });
  });

  describe('for an edit', () => {
    const stored = (n: number, entry: Wire): Wire[] => copies(n, entry).map((s, i) => ({ ...s, id: `row-${i}` }));

    it.each<[string, Wire[], Wire[]]>([
      ['as many schedules as are stored, over the limit', stored(150, ONE_OFF), stored(150, ONE_OFF)],
      ['fewer schedules than are stored, still over the limit', stored(120, ONE_OFF), stored(150, ONE_OFF)],
      ['a stored interval and count out of range, sent back', stored(1, { ...DAILY, interval: 5000, count: 20000 }), stored(1, { ...DAILY, interval: 5000, count: 20000 })],
      ['a stored interval and count out of range, left out', [{ id: 'row-0', start: '2040-03-06T10:00:00Z' }], stored(1, { ...DAILY, interval: 5000, count: 20000 })],
      ['a stored step total over the limit, lowered', stored(2, { ...DAILY, count: 5500 }), stored(2, { ...DAILY, count: 6000 })],
      ['echoed skipped dates, however many', [...stored(1, DAILY), ...copies(1001, EXCLUSION)], stored(1, DAILY)],
    ])('accepts %s', (_name, incoming, rows) => {
      expect(errorsOf(incoming, rows)).toEqual([]);
    });

    it.each<[string, Wire[], Wire[], string[]]>([
      ['the 101st schedule', [...stored(100, ONE_OFF), ONE_OFF], stored(100, ONE_OFF), [TOO_MANY_SCHEDULES]],
      ['one more schedule than is stored, over the limit', [...stored(150, ONE_OFF), ONE_OFF], stored(150, ONE_OFF), [TOO_MANY_SCHEDULES]],
      ['an out-of-range interval that differs from the stored one', stored(1, { ...DAILY, interval: 4000 }), stored(1, { ...DAILY, interval: 5000 }), [BAD_INTERVAL]],
      ['an out-of-range interval on a new schedule', [{ ...DAILY, interval: 5000 }], stored(1, { ...DAILY, interval: 5000 }), [BAD_INTERVAL]],
      ['a higher step total, over the limit', stored(2, { ...DAILY, count: 6001 }), stored(2, { ...DAILY, count: 6000 }), [TOO_MANY_STEPS]],
      ['a higher count on the stored weekdays', [{ id: 'row-0', count: 5000 }], stored(1, { ...DAILY, byDay: ['MO'], count: 1000 }), [TOO_MANY_STEPS]],
      [
        'a higher count at the stored interval',
        [{ id: 'row-0', count: 2000 }],
        stored(1, { ...DAILY, frequency: 'monthly', byDay: ['5MO'], interval: 2, count: 500 }),
        [TOO_MANY_STEPS],
      ],
      [
        'a higher count from the stored start',
        // 29 February: most years are skipped, so 700 occurrences count for 5,600.
        [{ id: 'row-0', count: 700 }, { ...DAILY, count: 5000 }],
        stored(1, { ...DAILY, frequency: 'yearly', start: '2040-02-29T10:00:00Z', count: 500 }),
        [TOO_MANY_STEPS],
      ],
      [
        'a new start that is the 29th in the stored zone',
        [{ id: 'row-0', start: '2040-01-28T20:00:00Z', count: 5001 }],
        stored(1, { ...DAILY, frequency: 'monthly', timezone: 'Asia/Tokyo', count: 1000 }),
        [TOO_MANY_STEPS],
      ],
      [
        'weekdays joined in one entry, sent without a frequency',
        [{ id: 'row-0', byDay: ['MO,TU'] }],
        stored(1, { ...DAILY, count: 1000 }),
        ['schedules[0].byDay: "MO,TU" is not a valid weekday code'],
      ],
      [
        'weekdays that are not text, sent without a frequency',
        [{ id: 'row-0', byDay: [['MO']] }],
        stored(1, { ...DAILY, count: 1000 }),
        ['schedules[0].byDay: entries must be strings'],
      ],
      ['stored counts pushed over the limit by a rarer weekday', [{ id: 'row-0', byDay: ['MO'] }], stored(1, { ...DAILY, count: 5000 }), [TOO_MANY_STEPS]],
    ])('refuses %s', (_name, incoming, rows, errors) => {
      expect(errorsOf(incoming, rows)).toEqual(errors);
    });
  });
});
