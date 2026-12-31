import { describe, it, expect } from 'vitest';
import { RRule, type Weekday } from 'rrule';
import {
  dailyRuleNeverMatches,
  fifthWeekdayNeverMatches,
  findInvalidByDayEntry,
  hasOnlyLastPossibleOrdinals,
  hasUnreachableByDayOrdinal,
  mixedByDayNeverMatches,
  parseByDayEntry,
} from '@/common/utils/recurrence-by-day';
import { EventFrequency } from '@/common/model/events';

describe('parseByDayEntry', () => {
  describe('plain weekday codes (no ordinal)', () => {
    it('parses a plain code with a null ordinal', () => {
      expect(parseByDayEntry('MO')).toEqual({ ordinal: null, dayCode: 'MO' });
    });

    it('accepts every valid ISO weekday code', () => {
      for (const code of ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']) {
        expect(parseByDayEntry(code)).toEqual({ ordinal: null, dayCode: code });
      }
    });
  });

  describe('ordinal-prefixed codes', () => {
    it('parses a positive ordinal', () => {
      expect(parseByDayEntry('1MO')).toEqual({ ordinal: 1, dayCode: 'MO' });
    });

    it('parses a multi-digit positive ordinal', () => {
      expect(parseByDayEntry('10TU')).toEqual({ ordinal: 10, dayCode: 'TU' });
    });

    it('parses a negative ordinal', () => {
      expect(parseByDayEntry('-1FR')).toEqual({ ordinal: -1, dayCode: 'FR' });
    });

    it('parses a zero ordinal as 0 rather than null', () => {
      expect(parseByDayEntry('0SA')).toEqual({ ordinal: 0, dayCode: 'SA' });
    });
  });

  describe('invalid input', () => {
    it('rejects an unknown two-letter day code', () => {
      expect(parseByDayEntry('XX')).toBeNull();
      expect(parseByDayEntry('1XX')).toBeNull();
    });

    it('rejects lowercase codes', () => {
      expect(parseByDayEntry('mo')).toBeNull();
      expect(parseByDayEntry('1mo')).toBeNull();
    });

    it('rejects an empty string', () => {
      expect(parseByDayEntry('')).toBeNull();
    });

    it('rejects malformed tokens', () => {
      expect(parseByDayEntry('MON')).toBeNull();
      expect(parseByDayEntry('M')).toBeNull();
      expect(parseByDayEntry('1')).toBeNull();
      expect(parseByDayEntry('MO1')).toBeNull();
      expect(parseByDayEntry('1 MO')).toBeNull();
      expect(parseByDayEntry('1.5MO')).toBeNull();
    });
  });
});

describe('findInvalidByDayEntry', () => {
  const { DAILY, WEEKLY, MONTHLY, YEARLY } = EventFrequency;

  it('accepts plain codes for every frequency', () => {
    for (const f of [DAILY, WEEKLY, MONTHLY, YEARLY]) {
      expect(findInvalidByDayEntry(f, ['MO', 'FR'])).toBeNull();
    }
  });

  it('accepts monthly ordinals from -5 to 5 except 0', () => {
    expect(findInvalidByDayEntry(MONTHLY, ['1MO', '5TU', '-1FR', '-5SU'])).toBeNull();
  });

  it('accepts yearly ordinals from -53 to 53 except 0', () => {
    expect(findInvalidByDayEntry(YEARLY, ['53MO', '-53MO', '20TU'])).toBeNull();
  });

  it('accepts anything for a one-off and absent byDay', () => {
    expect(findInvalidByDayEntry(null, ['6MO'])).toBeNull();
    expect(findInvalidByDayEntry(MONTHLY, undefined)).toBeNull();
    expect(findInvalidByDayEntry(MONTHLY, null)).toBeNull();
  });

  it('rejects a zero ordinal', () => {
    expect(findInvalidByDayEntry(MONTHLY, ['0MO'])).toEqual(expect.any(String));
    expect(findInvalidByDayEntry(YEARLY, ['0MO'])).toEqual(expect.any(String));
  });

  it('rejects monthly ordinals beyond 5', () => {
    expect(findInvalidByDayEntry(MONTHLY, ['6MO'])).toEqual(expect.any(String));
    expect(findInvalidByDayEntry(MONTHLY, ['-6MO'])).toEqual(expect.any(String));
  });

  it('rejects yearly ordinals beyond 53', () => {
    expect(findInvalidByDayEntry(YEARLY, ['54MO'])).toEqual(expect.any(String));
  });

  it('rejects any ordinal on daily and weekly rules', () => {
    expect(findInvalidByDayEntry(DAILY, ['1MO'])).toEqual(expect.any(String));
    expect(findInvalidByDayEntry(WEEKLY, ['-1MO'])).toEqual(expect.any(String));
  });

  it('rejects unparsable tokens and malformed input', () => {
    expect(findInvalidByDayEntry(WEEKLY, ['garbage'])).toEqual(expect.any(String));
    expect(findInvalidByDayEntry(WEEKLY, ['XX'])).toEqual(expect.any(String));
    expect(findInvalidByDayEntry(WEEKLY, [5])).toEqual(expect.any(String));
    expect(findInvalidByDayEntry(WEEKLY, 'MO')).toEqual(expect.any(String));
  });
});

describe('hasUnreachableByDayOrdinal', () => {
  const { WEEKLY, MONTHLY, YEARLY } = EventFrequency;

  it('flags ordinals that can never match', () => {
    expect(hasUnreachableByDayOrdinal(MONTHLY, ['6MO'])).toBe(true);
    expect(hasUnreachableByDayOrdinal(MONTHLY, ['-6MO'])).toBe(true);
    expect(hasUnreachableByDayOrdinal(MONTHLY, ['0MO'])).toBe(true);
    expect(hasUnreachableByDayOrdinal(YEARLY, ['54MO'])).toBe(true);
    expect(hasUnreachableByDayOrdinal(MONTHLY, ['1MO', '6TU'])).toBe(true);
  });

  it('does not flag reachable or ignored entries', () => {
    expect(hasUnreachableByDayOrdinal(MONTHLY, ['5MO'])).toBe(false);
    expect(hasUnreachableByDayOrdinal(YEARLY, ['53MO'])).toBe(false);
    expect(hasUnreachableByDayOrdinal(WEEKLY, ['2MO'])).toBe(false);
    expect(hasUnreachableByDayOrdinal(MONTHLY, ['garbage'])).toBe(false);
    expect(hasUnreachableByDayOrdinal(MONTHLY, [])).toBe(false);
    expect(hasUnreachableByDayOrdinal(null, ['6MO'])).toBe(false);
    expect(hasUnreachableByDayOrdinal(MONTHLY, undefined)).toBe(false);
  });
});

describe('dailyRuleNeverMatches', () => {
  const { DAILY, WEEKLY } = EventFrequency;
  const WEDNESDAY = 3;

  it.each([
    ['every 7 days, another weekday', DAILY, 7, ['MO'], true],
    ['every 14 days, other weekdays', DAILY, 14, ['MO', 'FR'], true],
    ['every 7 days, the start\'s weekday among others', DAILY, 7, ['MO', 'WE'], false],
    ['every 7 days, no weekdays', DAILY, 7, [], false],
    ['every 7 days, absent weekdays', DAILY, 7, null, false],
    ['every 7 days, only unparsable weekdays', DAILY, 7, ['garbage'], false],
    ['every 7 days, an unparsable entry beside another weekday', DAILY, 7, ['garbage', 'MO'], true],
    ['every day, another weekday', DAILY, 1, ['MO'], false],
    ['every 8 days, another weekday', DAILY, 8, ['MO'], false],
    ['an interval of 0', DAILY, 0, ['MO'], false],
    ['a negative interval', DAILY, -7, ['MO'], false],
    ['a weekly rule', WEEKLY, 7, ['MO'], false],
    ['a one-off', null, 7, ['MO'], false],
  ])('%s', (_name, frequency, interval, byDay, expected) => {
    expect(dailyRuleNeverMatches(frequency, interval, byDay, WEDNESDAY)).toBe(expected);
  });

  it('ignores ordinals, as rrule does on a daily rule', () => {
    // From Wednesday 2026-03-04, 2MO gives every Monday, not every second one.
    const expand = (byweekday: Weekday) => new RRule({
      freq: RRule.DAILY,
      byweekday: [byweekday],
      dtstart: new Date(Date.UTC(2026, 2, 4)),
      until: new Date(Date.UTC(2026, 3, 30)),
    }).all();
    expect(expand(RRule.MO.nth(2))).toHaveLength(8);
    expect(expand(RRule.MO.nth(2))).toEqual(expand(RRule.MO));

    expect(dailyRuleNeverMatches(DAILY, 7, ['2MO'], WEDNESDAY)).toBe(true);
    expect(dailyRuleNeverMatches(DAILY, 7, ['2WE'], WEDNESDAY)).toBe(false);
  });
});

describe('mixedByDayNeverMatches', () => {
  const { DAILY, WEEKLY, MONTHLY, YEARLY } = EventFrequency;
  const RRULE_FREQUENCY = {
    [DAILY]: RRule.DAILY,
    [WEEKLY]: RRule.WEEKLY,
    [MONTHLY]: RRule.MONTHLY,
    [YEARLY]: RRule.YEARLY,
  };

  it.each([
    ['monthly, no weekday in common', MONTHLY, ['MO', '1TU'], true],
    ['yearly, no weekday in common', YEARLY, ['MO', '1TU'], true],
    ['monthly, several entries with none in common', MONTHLY, ['MO', 'WE', '1TU', '-1FR'], true],
    ['monthly, the same weekday in both', MONTHLY, ['MO', '1MO'], false],
    ['yearly, the same weekday in both', YEARLY, ['MO', '1MO'], false],
    ['monthly, one ordinal entry of two in common', MONTHLY, ['MO', '1TU', '1MO'], false],
    ['monthly, plain only', MONTHLY, ['MO', 'TU'], false],
    ['monthly, ordinal only', MONTHLY, ['1MO', '1TU'], false],
    ['monthly, no weekdays', MONTHLY, [], false],
    ['weekly, no weekday in common', WEEKLY, ['MO', '1TU'], false],
    ['daily, no weekday in common', DAILY, ['MO', '1TU'], false],
  ])('%s, as rrule expands it', (_name, frequency, byDay, expected) => {
    const dates = new RRule({
      freq: RRULE_FREQUENCY[frequency],
      byweekday: byDay.map((entry) => {
        const { ordinal, dayCode } = parseByDayEntry(entry)!;
        return ordinal ? RRule[dayCode].nth(ordinal) : RRule[dayCode];
      }),
      dtstart: new Date(Date.UTC(2026, 2, 3)),
      until: new Date(Date.UTC(2028, 2, 3)),
    }).all();
    expect(dates.length === 0).toBe(expected);
    expect(mixedByDayNeverMatches(frequency, byDay)).toBe(expected);
  });

  it('ignores unparsable tokens, absent weekdays and a one-off', () => {
    expect(mixedByDayNeverMatches(MONTHLY, ['garbage', '1TU'])).toBe(false);
    expect(mixedByDayNeverMatches(MONTHLY, ['garbage', 'MO', '1TU'])).toBe(true);
    expect(mixedByDayNeverMatches(MONTHLY, null)).toBe(false);
    expect(mixedByDayNeverMatches(MONTHLY, undefined)).toBe(false);
    expect(mixedByDayNeverMatches(null, ['MO', '1TU'])).toBe(false);
  });
});

describe('hasOnlyLastPossibleOrdinals', () => {
  const { DAILY, MONTHLY, YEARLY } = EventFrequency;

  it.each([
    ['monthly, fifth weekdays from either end', MONTHLY, ['5MO', '-5TU'], true],
    ['monthly, a first weekday beside a fifth', MONTHLY, ['5MO', '1TU'], false],
    ['monthly, a fifth weekday also listed plain', MONTHLY, ['MO', '5MO', '1TU'], true],
    ['monthly, plain only', MONTHLY, ['MO'], false],
    ['yearly, a 53rd weekday', YEARLY, ['53MO'], true],
    ['yearly, a fifth weekday', YEARLY, ['5MO'], false],
    ['daily', DAILY, ['5MO'], false],
    ['a one-off', null, ['5MO'], false],
    ['absent weekdays', MONTHLY, null, false],
  ])('%s', (_name, frequency, byDay, expected) => {
    expect(hasOnlyLastPossibleOrdinals(frequency, byDay)).toBe(expected);
  });
});

describe('fifthWeekdayNeverMatches', () => {
  const { MONTHLY, YEARLY } = EventFrequency;
  const february = (year: number) => ({ year, month: 2 });

  it.each([
    ['every 24 months from an odd February', 24, ['5MO'], february(2027), true],
    ['every 48 months from an odd February, counted from the end', 48, ['-5MO'], february(2027), true],
    ['every 24 months from an even February', 24, ['5MO'], february(2026), false],
    ['every 12 months from a February', 12, ['5MO'], february(2027), false],
    ['every 400 years on another weekday than 29 February 2028 (a Tuesday)', 4800, ['5MO'], february(2028), true],
    ['every 400 years on the weekday of 29 February 2028', 4800, ['5TU'], february(2028), false],
    ['a fifth weekday also listed plain', 24, ['MO', '5MO'], february(2027), true],
    ['a first weekday beside it', 24, ['5MO', '1TU'], february(2027), false],
    ['every 24 months from a March', 24, ['5MO'], { year: 2027, month: 3 }, false],
    ['every 23 months', 23, ['5MO'], february(2027), false],
  ])('%s, as rrule expands it', (_name, interval, byDay, start, expected) => {
    const dates = new RRule({
      freq: RRule.MONTHLY,
      interval,
      byweekday: byDay.map((entry) => {
        const { ordinal, dayCode } = parseByDayEntry(entry)!;
        return ordinal ? RRule[dayCode].nth(ordinal) : RRule[dayCode];
      }),
      dtstart: new Date(Date.UTC(start.year, start.month - 1, 1)),
    }).all((_date, i) => i < 1);
    expect(dates.length === 0).toBe(expected);
    expect(fifthWeekdayNeverMatches(MONTHLY, interval, byDay, start)).toBe(expected);
  });

  it('leaves other frequencies alone', () => {
    expect(fifthWeekdayNeverMatches(YEARLY, 24, ['5MO'], february(2027))).toBe(false);
    expect(fifthWeekdayNeverMatches(null, 24, ['5MO'], february(2027))).toBe(false);
  });
});
