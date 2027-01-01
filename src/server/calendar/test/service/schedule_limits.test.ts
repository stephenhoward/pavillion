import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import sinon from 'sinon';

import { ValidationError } from '@/common/exceptions/base';
import { CalendarEventSchedule } from '@/common/model/events';
import { MAX_EXDATES_PER_EVENT } from '@/server/calendar/service/import/mapper';
import {
  MAX_COUNT,
  MAX_COUNTED_STEPS,
  MAX_INTERVAL,
  MAX_SCHEDULES_PER_EVENT,
  capInboundSchedules,
  validateSchedulesWithinLimits,
} from '@/server/calendar/service/schedule_limits';
import { spyOnRRuleVisits } from './rrule_visits';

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
const NO_START = 'schedules[0].start: a schedule that repeats needs a start date';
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
      ['a one-off with no start', [{ timezone: 'UTC' }]],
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
      ['a repeat with no start', [{ frequency: 'daily', interval: 1 }], [NO_START]],
      ['a repeat with a start that cannot be read', [{ ...DAILY, start: 'someday' }], [NO_START]],
      ['two repeats with no start, naming the first', [ONE_OFF, { ...DAILY, start: null }, { ...DAILY, start: null }], [NO_START.replace('[0]', '[1]')]],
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
      ['a repeat with no start, stored without one', stored(1, { ...DAILY, start: null }), stored(1, { ...DAILY, start: null })],
      ['a repeat stored with a start that cannot be read', stored(1, { ...DAILY, start: 'someday' }), stored(1, { ...DAILY, start: 'someday' })],
      ['a repeat sent without its stored start', stored(1, { ...DAILY, start: undefined }), stored(1, DAILY)],
      ['a stored step total over the limit, lowered', stored(2, { ...DAILY, count: 5500 }), stored(2, { ...DAILY, count: 6000 })],
      ['echoed skipped dates, however many', [...stored(1, DAILY), ...copies(1001, EXCLUSION)], stored(1, DAILY)],
    ])('accepts %s', (_name, incoming, rows) => {
      expect(errorsOf(incoming, rows)).toEqual([]);
    });

    it.each<[string, Wire[], Wire[], string[]]>([
      ['the 101st schedule', [...stored(100, ONE_OFF), ONE_OFF], stored(100, ONE_OFF), [TOO_MANY_SCHEDULES]],
      ['one more schedule than is stored, over the limit', [...stored(150, ONE_OFF), ONE_OFF], stored(150, ONE_OFF), [TOO_MANY_SCHEDULES]],
      ['an out-of-range interval that differs from the stored one', stored(1, { ...DAILY, interval: 4000 }), stored(1, { ...DAILY, interval: 5000 }), [BAD_INTERVAL]],
      ['a new repeat with no start', [...stored(1, DAILY), { ...DAILY, start: null }], stored(1, DAILY), [NO_START.replace('[0]', '[1]')]],
      ['a new repeat with no start beside one stored without', [{ ...DAILY, start: null }], stored(1, { ...DAILY, start: null }), [NO_START]],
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

describe('capInboundSchedules', () => {
  const NOW = DateTime.fromISO('2030-06-15T12:00:00Z', { zone: 'utc' });
  const NONE = { droppedSchedules: 0, droppedExclusions: 0 };
  let sandbox: sinon.SinonSandbox;
  let visits: number[];

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    visits = spyOnRRuleVisits(sandbox);
  });

  afterEach(() => {
    sandbox.restore();
  });

  const at = (offset: Record<string, number>): string => NOW.plus(offset).toISO()!;
  const oneOff = (days: number, fields: Wire = {}): Wire => ({ start: at({ days }), timezone: 'UTC', ...fields });
  const exclusion = (days: number, fields: Wire = {}): Wire => oneOff(days, { isException: true, ...fields });
  /** One-offs on the days after now, the first of them tomorrow. */
  const nextDays = (n: number): Wire[] => Array.from({ length: n }, (_, i) => oneOff(i + 1));

  /** A fixed order that is not the ranked one. */
  function shuffled<T>(list: T[]): T[] {
    return list.map((item, i) => ({ item, key: (i * 7919) % 10007 })).sort((a, b) => a.key - b.key).map(({ item }) => item);
  }

  it('returns the same array when both limits are met exactly', () => {
    const schedules = [...nextDays(MAX_SCHEDULES_PER_EVENT), ...copies(MAX_EXDATES_PER_EVENT, EXCLUSION)];
    const result = capInboundSchedules(schedules, NOW);

    expect(result.schedules).toBe(schedules);
    expect(result.dropped).toEqual(NONE);
  });

  it.each([[undefined], [null], ['daily'], [{ start: 'x' }]])('returns %j unchanged', (value) => {
    expect(capInboundSchedules(value, NOW)).toEqual({ schedules: value, dropped: NONE });
  });

  it('keeps the base schedule, what is running, then the soonest dates, in the order given', () => {
    const base = oneOff(-3000);
    const running = oneOff(-400, { frequency: 'weekly', interval: 1 });
    const upcoming = nextDays(98);
    const later = [oneOff(500), oneOff(600)];
    const ended = oneOff(-1);
    const schedules = shuffled([ended, ...later, ...upcoming, running, base]);

    const { schedules: kept, dropped } = capInboundSchedules(schedules, NOW);

    const wanted = new Set([base, running, ...upcoming]);
    expect(kept).toEqual(schedules.filter(s => wanted.has(s)));
    expect(dropped).toEqual({ droppedSchedules: 3, droppedExclusions: 0 });
    expect(visits).toEqual([]);
  });

  it.each<[string, Wire, boolean]>([
    ['a rule without an end', oneOff(-900, { frequency: 'daily' }), true],
    ['a rule whose until is to come', oneOff(-900, { frequency: 'daily', end: at({ days: 1 }) }), true],
    ['a rule whose until is past', oneOff(-900, { frequency: 'daily', end: at({ days: -1 }) }), false],
    ['a rule counted past now', oneOff(-900, { frequency: 'daily', count: 1000 }), true],
    ['a rule counted past now by its interval', oneOff(-900, { frequency: 'weekly', interval: 10, count: 20 }), true],
    ['a rule whose count, sent as text, ended before now', oneOff(-900, { frequency: 'daily', count: '100' }), false],
    ['a count that ended before a later until', oneOff(-900, { frequency: 'daily', count: 100, end: at({ days: 9 }) }), false],
    ['a one-off still taking place', oneOff(-2, { eventEndTime: at({ days: 1 }) }), true],
    ['a one-off that is over', oneOff(-2, { eventEndTime: at({ days: -1 }) }), false],
  ])('ranks %s by whether it has ended', (_label, entry, kept) => {
    const schedules = [oneOff(-3000), ...nextDays(99), entry];
    expect(capInboundSchedules(schedules, NOW).schedules.includes(entry)).toBe(kept);
    expect(visits).toEqual([]);
  });

  it('keeps the latest started of the running rules and the most recently ended of the rest', () => {
    const rule = (days: number, fields: Wire = {}) => oneOff(days, { frequency: 'daily', ...fields });
    const running = Array.from({ length: 101 }, (_, i) => rule(-100 - i));
    // The earliest is the base schedule, so the one before it goes.
    expect(capInboundSchedules(running, NOW).schedules).toEqual(running.filter((_, i) => i !== 99));

    const ended = Array.from({ length: 101 }, (_, i) => rule(-300 - i, { end: at({ days: -100 + i }) }));
    expect(capInboundSchedules(ended, NOW).schedules).toEqual(ended.slice(1));
  });

  it('keeps the nearest cancellations to come, then the most recent past ones', () => {
    const past = Array.from({ length: 600 }, (_, i) => exclusion(-1 - i));
    const upcoming = Array.from({ length: 600 }, (_, i) => exclusion(1 + i));
    const schedules = shuffled([...past, ...upcoming]);

    const { schedules: kept, dropped } = capInboundSchedules(schedules, NOW);

    const wanted = new Set([...upcoming, ...past.slice(0, 400)]);
    expect(kept).toEqual(schedules.filter(s => wanted.has(s)));
    expect(dropped).toEqual({ droppedSchedules: 0, droppedExclusions: 200 });
  });

  it('counts entries it cannot read, and leaves them out first', () => {
    const unreadable: unknown[] = [
      null, 'daily', 7, {}, { start: 'soon' }, { start: { toString: 1 } }, { ...oneOff(1), byDay: [{ toString: 1 }] },
    ];
    const readable = nextDays(98);
    const { schedules: kept, dropped } = capInboundSchedules([...unreadable, ...readable], NOW);

    expect(kept).toEqual([null, 'daily', ...readable]);
    expect(dropped).toEqual({ droppedSchedules: 5, droppedExclusions: 0 });

    const badExclusion = { start: 'soon', isException: true };
    const exclusions = Array.from({ length: 1000 }, (_, i) => exclusion(-i));
    expect(capInboundSchedules([badExclusion, ...exclusions], NOW).schedules).toEqual(exclusions);
  });

  it('does not throw on ids that are not strings', () => {
    const odd = (n: number, isException: boolean) => copies(n, { ...oneOff(1), isException, id: { toString: 1 } });
    const { schedules: kept, dropped } = capInboundSchedules([...odd(101, false), ...odd(1001, true)], NOW);

    expect(kept).toHaveLength(1100);
    expect(dropped).toEqual({ droppedSchedules: 1, droppedExclusions: 1 });
  });

  it('keeps every entry it is asked to, and new ones only up to the limit', () => {
    const named = Array.from({ length: 99 }, (_, i) => oneOff(-500 - i, { id: `s${i}` }));
    const added = [oneOff(2), oneOff(1)];
    const keepIds = new Set(named.map(s => String(s.id)));

    expect(capInboundSchedules([...added, ...named], NOW, keepIds)).toEqual({
      schedules: [added[1], ...named], dropped: { droppedSchedules: 1, droppedExclusions: 0 },
    });

    const cancelled = Array.from({ length: 1001 }, (_, i) => exclusion(i, { id: `x${i}` }));
    const ids = new Set(cancelled.map(s => String(s.id)));
    expect(capInboundSchedules(cancelled, NOW, ids).schedules).toBe(cancelled);
    expect(capInboundSchedules([exclusion(1), ...cancelled], NOW, ids).schedules).toEqual(cancelled);
  });

  it('ranks stored schedules as it does wire ones, whatever order they load in', () => {
    const wire = [
      oneOff(-3000, { id: 'base' }),
      ...Array.from({ length: 101 }, (_, i) => oneOff(5, { id: `same-${i}` })),
      ...Array.from({ length: 1001 }, (_, i) => exclusion(i + 1, { id: `x${i}` })),
    ];
    const keptIds = (list: Wire[]) => {
      const stored = list.map(s => CalendarEventSchedule.fromObject(s));
      return capInboundSchedules(stored, NOW).schedules.map(s => s.id).sort();
    };

    expect(keptIds(wire)).toHaveLength(1100);
    expect(keptIds(wire)).toContain('base');
    expect(keptIds(wire)).not.toContain('x1000');
    expect(keptIds(shuffled(wire))).toEqual(keptIds(wire));
  });
});
