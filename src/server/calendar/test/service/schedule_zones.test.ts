import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';

import { CalendarEventSchedule } from '@/common/model/events';
import { normalizeScheduleZones, withStoredStartAndZone } from '@/server/calendar/service/schedule_zones';

/**
 * Literal instants throughout. 2026-01-05 is a Monday, in standard time in
 * both US zones (LA is UTC-8, New York UTC-5); Asia/Tokyo is UTC+9.
 */
const LA = 'America/Los_Angeles';
const NY = 'America/New_York';
const TOKYO = 'Asia/Tokyo';

/** The instant an ISO string names, in epoch milliseconds. */
function millis(iso: string): number {
  return DateTime.fromISO(iso, { setZone: true }).toMillis();
}

describe('normalizeScheduleZones', () => {
  it('re-expresses every non-base positive schedule in the base zone at the same instants', () => {
    const base = {
      id: 'a', timezone: LA, frequency: 'weekly', interval: 1,
      start: '2026-01-05T10:00:00.000-08:00', end: null, eventEndTime: '2026-01-05T11:00:00.000-08:00',
    };
    const other = {
      id: 'b', timezone: NY, frequency: 'weekly', interval: 1,
      start: '2026-01-07T13:00:00.000-05:00',
      end: '2026-03-25T13:00:00.000-04:00',
      eventEndTime: '2026-01-07T14:30:00.000-05:00',
    };

    const [outBase, outOther] = normalizeScheduleZones([base, other]);

    expect(outBase).toBe(base);
    expect(outOther).toEqual({
      id: 'b', timezone: LA, frequency: 'weekly', interval: 1,
      start: '2026-01-07T10:00:00.000-08:00',
      end: '2026-03-25T10:00:00.000-07:00',
      eventEndTime: '2026-01-07T11:30:00.000-08:00',
    });
    expect(millis(outOther.start)).toBe(millis(other.start));
    expect(millis(outOther.end!)).toBe(millis(other.end));
    expect(millis(outOther.eventEndTime!)).toBe(millis(other.eventEndTime));
    // The record parses back in the base zone.
    expect(CalendarEventSchedule.fromObject(outOther).startDate!.zoneName).toBe(LA);
  });

  it('leaves exclusion rows untouched, whatever their zone', () => {
    const base = { id: 'a', timezone: LA, start: '2026-01-05T10:00:00.000-08:00' };
    const cancellation = { id: 'x', timezone: 'UTC', start: '2026-01-12T18:00:00.000Z', isException: true };
    const truthyFlag = { id: 'y', timezone: TOKYO, start: '2026-01-19T03:00:00.000+09:00', isException: 'true' };

    const out = normalizeScheduleZones([cancellation, truthyFlag, base]);

    expect(out[0]).toBe(cancellation);
    expect(out[1]).toBe(truthyFlag);
    expect(out[2]).toBe(base);
  });

  it('never picks an exclusion row as the base, even when it starts first', () => {
    const cancellation = { id: 'x', timezone: 'UTC', start: '2026-01-01T00:00:00.000Z', isException: true };
    const base = { id: 'b', timezone: NY, start: '2026-01-05T09:00:00.000-05:00' };
    const later = { id: 'c', timezone: TOKYO, start: '2026-01-08T09:00:00.000+09:00' };

    const out = normalizeScheduleZones([cancellation, later, base]);

    expect(out[1]).toEqual({ ...later, timezone: NY, start: '2026-01-07T19:00:00.000-05:00' });
  });

  it('takes the base zone from the earliest start, not payload order', () => {
    const later = { id: 'a', timezone: LA, start: '2026-01-06T10:00:00.000-08:00' };
    const earlier = { id: 'b', timezone: TOKYO, start: '2026-01-05T10:00:00.000+09:00' };

    const [outLater, outEarlier] = normalizeScheduleZones([later, earlier]);

    expect(outEarlier).toBe(earlier);
    expect(outLater).toEqual({ id: 'a', timezone: TOKYO, start: '2026-01-07T03:00:00.000+09:00' });
  });

  it('breaks a tie on start by id', () => {
    const z = { id: 'z', timezone: LA, start: '2026-01-05T10:00:00.000-08:00' };
    const m = { id: 'm', timezone: NY, start: '2026-01-05T13:00:00.000-05:00' };

    const [outZ, outM] = normalizeScheduleZones([z, m]);

    expect(outM).toBe(m);
    expect(outZ).toEqual({ id: 'z', timezone: NY, start: '2026-01-05T13:00:00.000-05:00' });
  });

  it('gives a schedule with no timezone the base zone explicitly', () => {
    const base = { id: 'a', timezone: LA, start: '2026-01-05T10:00:00.000-08:00' };
    const bare = { id: 'b', start: '2026-01-06T18:00:00.000Z' };

    const [, outBare] = normalizeScheduleZones([base, bare]);

    expect(outBare).toEqual({ id: 'b', timezone: LA, start: '2026-01-06T10:00:00.000-08:00' });
  });

  it('preserves which keys are present and leaves null dates null', () => {
    const base = { id: 'a', timezone: LA, start: '2026-01-05T10:00:00.000-08:00' };
    const noEnd = { id: 'b', timezone: NY, start: '2026-01-06T13:00:00.000-05:00' };
    const clearedEnd = { id: 'c', timezone: NY, start: '2026-01-07T13:00:00.000-05:00', end: null, eventEndTime: null };

    const [, outNoEnd, outCleared] = normalizeScheduleZones([base, noEnd, clearedEnd]);

    expect(Object.keys(outNoEnd).sort()).toEqual(['id', 'start', 'timezone']);
    expect(outCleared).toEqual({
      id: 'c', timezone: LA, start: '2026-01-07T10:00:00.000-08:00', end: null, eventEndTime: null,
    });
  });

  it('returns a single schedule unchanged', () => {
    const only = { id: 'a', timezone: NY, start: '2026-01-05T09:00:00.000-05:00' };
    expect(normalizeScheduleZones([only])[0]).toBe(only);
  });

  it('returns schedules already in one zone unchanged', () => {
    const a = { id: 'a', timezone: NY, start: '2026-01-05T09:00:00.000-05:00' };
    const b = { id: 'b', timezone: NY, start: '2026-01-06T09:00:00.000-05:00', end: '2026-02-06T09:00:00.000-05:00' };

    const out = normalizeScheduleZones([a, b]);

    expect(out[0]).toBe(a);
    expect(out[1]).toBe(b);
  });

  it('passes malformed input through without throwing', () => {
    expect(normalizeScheduleZones(undefined)).toBeUndefined();
    expect(normalizeScheduleZones('not a list')).toBe('not a list');

    const base = { id: 'a', timezone: LA, start: '2026-01-05T10:00:00.000-08:00' };
    const noStart = { id: 'b', timezone: NY };
    const badStart = { id: 'c', timezone: NY, start: 'not a date' };
    const numericStart = { id: 'd', timezone: NY, start: 12345 };
    const badZone = { id: 'e', timezone: 'Mars/Olympus', start: '2026-01-06T13:00:00.000-05:00', end: 'garbage' };
    const garbage = [null, 7, 'x', ['nested']];

    const input = [...garbage, noStart, badStart, numericStart, base, badZone];
    const out = normalizeScheduleZones(input);

    out.slice(0, 7).forEach((entry: unknown, i: number) => expect(entry).toBe(input[i]));
    expect(out[7]).toBe(base);
    // An invalid zone is replaced; an unparseable date is left as given.
    expect(out[8]).toEqual({ id: 'e', timezone: LA, start: '2026-01-06T10:00:00.000-08:00', end: 'garbage' });
  });
});

describe('withStoredStartAndZone', () => {
  const stored = new CalendarEventSchedule('a', DateTime.fromISO('2026-01-05T10:00:00', { zone: TOKYO }));

  it('fills an omitted start and zone from the stored row', () => {
    const entry = { id: 'a', interval: 2 };

    expect(withStoredStartAndZone(entry, stored)).toEqual({
      id: 'a', interval: 2, timezone: TOKYO, start: '2026-01-05T10:00:00.000+09:00', isException: false,
    });
    expect(entry).toEqual({ id: 'a', interval: 2 });
  });

  it('keeps the zone and start the payload sent', () => {
    const entry = { id: 'a', timezone: LA, start: '2026-01-06T10:00:00.000-08:00', isException: false };
    expect(withStoredStartAndZone(entry, stored)).toEqual(entry);
  });

  it.each([['text', 'someday'], ['an object', {}], ['an object with no string form', { toString: 1 }]])(
    'fills a start that cannot be read from the stored row: %s', (_label, start) => {
      const entry = { id: 'a', timezone: LA, start, isException: false };
      expect(withStoredStartAndZone(entry, stored)).toEqual({ ...entry, start: '2026-01-05T10:00:00.000+09:00' });
    });

  it('reads a start that cannot be read as none when the stored row has none', () => {
    const entry = { id: 'a', timezone: LA, start: 'someday', isException: false };
    expect(withStoredStartAndZone(entry, new CalendarEventSchedule('a'))).toEqual({ ...entry, start: null });
  });

  it('replaces an invalid zone with the stored one, keeping the sent start', () => {
    const entry = { id: 'a', timezone: '+05:00', start: '2026-01-06T10:00:00.000Z', isException: false };
    expect(withStoredStartAndZone(entry, stored)).toEqual({ ...entry, timezone: TOKYO });
  });

  it('fills an omitted exclusion flag from the stored row', () => {
    const exclusion = new CalendarEventSchedule('x', DateTime.fromISO('2026-01-12T18:00:00Z', { zone: 'UTC' }));
    exclusion.isExclusion = true;

    expect(withStoredStartAndZone({ id: 'x' }, exclusion).isException).toBe(true);
    expect(withStoredStartAndZone({ id: 'x', isException: false }, exclusion).isException).toBe(false);
  });
});
