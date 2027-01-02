import { describe, it, expect } from 'vitest';
import { parsePublished } from '@/server/activitypub/helper/parse-published';

describe('parsePublished', () => {

  it('returns the date of a valid published time', () => {
    expect(parsePublished('2026-08-01T12:00:00Z')).toEqual(new Date('2026-08-01T12:00:00Z'));
  });

  it('accepts the first instant of year 1 and a time past year 9999', () => {
    expect(parsePublished('0001-01-01T00:00:00Z')?.toISOString()).toBe('0001-01-01T00:00:00.000Z');
    expect(parsePublished('9999-12-31T23:00:00-02:00')?.getUTCFullYear()).toBe(10000);
  });

  it.each([
    ['a missing value', undefined],
    ['null', null],
    ['an empty string', ''],
    ['text that is not a date', 'not-a-date'],
    ['an impossible date', '2026-13-01T00:00:00Z'],
    ['a year-0000 date', '0000-01-01T00:00:00Z'],
    ['a date whose offset puts it before year 1', '0001-01-01T00:00:00+01:00'],
  ])('returns null for %s', (_label, value) => {
    expect(parsePublished(value)).toBeNull();
  });
});
