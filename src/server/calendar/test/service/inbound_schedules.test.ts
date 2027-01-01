import { describe, it, expect } from 'vitest';

import { CalendarEventSchedule } from '@/common/model/events';
import {
  EARLIEST_SCHEDULE_YEAR,
  filterInboundSchedules,
  matchedToStoredRows,
  readableScheduleEntries,
  withBooleanExclusionFlags,
} from '@/server/calendar/service/inbound_schedules';
import { isExclusionEntry } from '@/server/calendar/service/schedule_zones';

const NONE_DROPPED = { recurringExclusions: 0, ancientStarts: 0, missingStarts: 0 };

const weekly = { start: '2030-04-01T09:00:00-04:00', timezone: 'America/New_York', frequency: 'weekly', interval: 1 };
const cancellation = { start: '2030-04-08T13:00:00Z', timezone: 'UTC', isException: true };

describe('filterInboundSchedules', () => {
  it('sets the floor at 1900', () => {
    expect(EARLIEST_SCHEDULE_YEAR).toBe(1900);
  });

  it.each([
    ['isException: true', { ...weekly, isException: true }],
    ['a truthy non-boolean flag', { ...weekly, isException: 'true' }],
    ['a frequency the model does not know', { ...weekly, frequency: 'fortnightly', isException: true }],
    ['an unreadable start', { frequency: 'weekly', start: 'someday', isException: true }],
    ['a start before the floor', { ...weekly, start: '1000-01-01T00:00:00Z', isException: true }],
  ])('drops a recurring exclusion with %s, counted once', (_label, entry) => {
    expect(filterInboundSchedules([entry])).toEqual({
      schedules: [],
      dropped: { ...NONE_DROPPED, recurringExclusions: 1 },
    });
  });

  it.each([
    ['in year 1000', '1000-01-01T00:00:00Z'],
    ['in 1899 UTC and 1900 local', '1900-01-01T00:30:00+02:00'],
    ['given as a bare year number', 1000],
    ['given as a one-element array', ['1000-01-01T00:00:00Z']],
  ])('drops a recurring schedule whose start is %s', (_label, start) => {
    expect(filterInboundSchedules([{ ...weekly, start }])).toEqual({
      schedules: [],
      dropped: { ...NONE_DROPPED, ancientStarts: 1 },
    });
  });

  const unreadableStarts: [string, Record<string, unknown>][] = [
    ['no start', { frequency: 'weekly' }],
    ['a null start', { frequency: 'weekly', start: null }],
    ['an object start', { frequency: 'weekly', start: {} }],
    ['a start that has no string form', { frequency: 'weekly', start: { toString: 1, valueOf: 1 } }],
    ['a boolean start', { frequency: 'weekly', start: true }],
    ['an unparseable start', { frequency: 'weekly', start: 'someday' }],
  ];

  it.each(unreadableStarts)('drops a recurring schedule with %s', (_label, entry) => {
    expect(filterInboundSchedules([entry, weekly])).toEqual({
      schedules: [weekly],
      dropped: { ...NONE_DROPPED, missingStarts: 1 },
    });
  });

  it.each(unreadableStarts)('keeps a recurring schedule with %s that names a stored row', (_label, fields) => {
    const entry = { ...fields, id: 'stored' };
    const other = { ...fields, id: 'other' };

    const { schedules, dropped } = filterInboundSchedules([entry, other], new Set(['stored']));

    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toBe(entry);
    expect(dropped).toEqual({ ...NONE_DROPPED, missingStarts: 1 });
  });

  it('drops a stored recurring schedule with no start', () => {
    const stored = CalendarEventSchedule.fromObject({ id: 'a', frequency: 'weekly' });
    const unreadable = CalendarEventSchedule.fromObject({ id: 'b', frequency: 'weekly', start: 'someday' });
    const started = CalendarEventSchedule.fromObject({ ...weekly, id: 'c' });

    const { schedules, dropped } = filterInboundSchedules([stored, unreadable, started]);

    expect(schedules.map(s => s.id)).toEqual(['c']);
    expect(dropped).toEqual({ ...NONE_DROPPED, missingStarts: 2 });
  });

  it.each([
    ['a recurring start at the floor', { ...weekly, start: '1900-01-01T00:00:00Z' }],
    ['a recurring start in 1900 UTC and 1899 local', { ...weekly, start: '1899-12-31T23:00:00-02:00' }],
    ['an ordinary weekly schedule', weekly],
    ['a weekly schedule with isException: false', { ...weekly, isException: false }],
    ['a single-date exclusion', cancellation],
    ['a single-date exclusion with a null frequency', { ...cancellation, frequency: null }],
    ['a one-off in year 1000', { start: '1000-01-01T00:00:00Z', timezone: 'UTC' }],
    ['a one-off with no start', { timezone: 'UTC' }],
    ['a one-off with an unparseable start', { start: 'someday' }],
    ['a null entry', null],
    ['a string entry', 'weekly'],
    ['an array entry', [weekly]],
  ])('keeps %s untouched', (_label, entry) => {
    const { schedules, dropped } = filterInboundSchedules([entry]);

    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toBe(entry);
    expect(dropped).toEqual(NONE_DROPPED);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'weekly'],
    ['an object', { ...weekly, isException: true }],
  ])('returns %s in place of the array as given', (_label, value) => {
    const { schedules, dropped } = filterInboundSchedules(value);

    expect(schedules).toBe(value);
    expect(dropped).toEqual(NONE_DROPPED);
  });

  it('counts each kind and keeps the remaining entries as the same objects in order', () => {
    const oneOff = { start: '2030-05-01T10:00:00Z', timezone: 'UTC' };
    const input = [
      { ...weekly, isException: true },
      cancellation,
      { ...weekly, start: '1000-01-01T00:00:00Z' },
      weekly,
      { ...weekly, frequency: 'monthly', isException: true },
      { ...weekly, start: undefined },
      oneOff,
    ];

    const { schedules, dropped } = filterInboundSchedules(input);

    expect(schedules).toHaveLength(3);
    expect(schedules[0]).toBe(cancellation);
    expect(schedules[1]).toBe(weekly);
    expect(schedules[2]).toBe(oneOff);
    expect(dropped).toEqual({ recurringExclusions: 2, ancientStarts: 1, missingStarts: 1 });
    expect(input).toHaveLength(7);
  });
});

describe('withBooleanExclusionFlags', () => {
  it.each([[0, true], ['', true], ['false', true], [1, true], ['true', true], [true, true], [false, false]])(
    'reads a flag of %j as isExclusionEntry does', (isException, expected) => {
      const entry = { ...weekly, isException };
      expect(isExclusionEntry(entry)).toBe(expected);
      expect(withBooleanExclusionFlags([entry])).toEqual([{ ...weekly, isException: expected }]);
    });

  it('leaves missing and null flags, and entries it cannot read, as they are', () => {
    const entries = [weekly, { ...weekly, isException: null }, null, 'weekly', 7];
    expect(withBooleanExclusionFlags(entries)).toEqual(entries);
    expect('isException' in (withBooleanExclusionFlags(entries)[0] as object)).toBe(false);
    expect(withBooleanExclusionFlags('weekly')).toBe('weekly');
  });
});

describe('readableScheduleEntries', () => {
  it('keeps the entries that are objects, the same ones in the same order', () => {
    const kept = readableScheduleEntries([null, weekly, 'daily', 7, true, undefined, [cancellation], cancellation]);

    expect(kept).toHaveLength(2);
    expect(kept![0]).toBe(weekly);
    expect(kept![1]).toBe(cancellation);
  });

  it('keeps an empty list', () => {
    expect(readableScheduleEntries([])).toEqual([]);
  });

  it.each([
    ['a list with no object in it', [null, 'daily', 7, []]],
    ['a string', 'daily'],
    ['an object with a length', { length: 1, 0: {} }],
    ['nothing', undefined],
  ])('reads %s as none sent', (_label, value) => {
    expect(readableScheduleEntries(value)).toBeUndefined();
  });
});

describe('matchedToStoredRows', () => {
  const kinds = new Map([['rule', false], ['skip', true]]);

  it('gives an entry the kind of the row it names, whatever its flag', () => {
    const entries = [{ id: 'skip' }, { id: 'rule', isException: true }, { id: 'other', isException: true }, { isException: true }];
    expect(matchedToStoredRows(entries, kinds)).toEqual([
      { id: 'skip', isException: true }, { id: 'rule', isException: false },
      { id: 'other', isException: true }, { isException: true },
    ]);
  });

  it('keeps the last of the entries with one id, and every entry without one', () => {
    const entries = [{ id: 'rule', count: 1 }, { count: 2 }, null, { id: 'rule', count: 3 }, { count: 4 }];
    expect(matchedToStoredRows(entries, kinds)).toEqual([
      { count: 2 }, null, { id: 'rule', count: 3, isException: false }, { count: 4 },
    ]);
    expect(matchedToStoredRows('rule', kinds)).toBe('rule');
  });
});
