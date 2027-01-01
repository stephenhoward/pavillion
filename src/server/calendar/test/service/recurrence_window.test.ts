import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import rrule from 'rrule';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';

const { warnMock, debugMock } = vi.hoisted(() => ({ warnMock: vi.fn(), debugMock: vi.fn() }));
vi.mock('@/server/common/helper/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: warnMock, debug: debugMock },
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: warnMock, debug: debugMock }),
}));

import { CalendarEvent, CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import EventInstanceService, { expandScheduleOccurrences, ruleOccurrencesBetween } from '@/server/calendar/service/event_instance';
import { MAX_COUNTED_STEPS, MAX_WALK_DATES, countedStepsNeeded } from '@/server/calendar/service/schedule_limits';
import { spyOnRRuleOptions, spyOnRRuleVisits, yieldWithoutEnd } from './rrule_visits';

const { RRule } = rrule;
type RuleOptions = NonNullable<ConstructorParameters<typeof RRule>[0]>;

const DAY_MS = 24 * 60 * 60 * 1000;
const utc = (iso: string) => new Date(`${iso}Z`);

/** Compares with plain rrule; a failure prints the rule and the window. */
function expectSameAsPlain(options: RuleOptions, lo: Date, hi: Date): number {
  const plain = new RRule(options).between(lo, hi, true).map(d => d.toISOString());
  const actual = ruleOccurrencesBetween(new RRule(options), lo, hi).dates.map(d => d.toISOString());
  expect(actual, JSON.stringify({ options, lo, hi })).toEqual(plain);
  return plain.length;
}

/** A small seeded generator, so a failure repeats. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return below => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * below);
  };
}

describe('ruleOccurrencesBetween', () => {
  const windows: [string, string, string][] = [
    ['before the start', '2019-01-01T00:00:00', '2019-06-01T00:00:00'],
    ['across the start', '2019-12-01T00:00:00', '2020-06-01T00:00:00'],
    ['a year later', '2021-03-10T10:00:00', '2022-03-10T10:00:00'],
    ['long after the start', '2096-01-01T00:00:00', '2110-01-01T00:00:00'],
  ];
  const rules: [string, RuleOptions][] = [
    ['daily', { freq: RRule.DAILY, dtstart: utc('2020-01-15T10:00:00') }],
    ['every 3 days on weekdays', { freq: RRule.DAILY, interval: 3, byweekday: [RRule.MO, RRule.FR], dtstart: utc('2020-01-15T10:00:00') }],
    ['weekly', { freq: RRule.WEEKLY, dtstart: utc('2020-01-15T10:00:00') }],
    ['every 2 weeks on several weekdays', {
      freq: RRule.WEEKLY, interval: 2, byweekday: [RRule.MO, RRule.WE, RRule.SU], dtstart: utc('2020-01-15T10:00:00'),
    }],
    ['monthly on the 31st', { freq: RRule.MONTHLY, dtstart: utc('2020-01-31T10:00:00') }],
    ['every 5 months on the 31st', { freq: RRule.MONTHLY, interval: 5, dtstart: utc('2020-01-31T10:00:00') }],
    ['monthly on the last Friday', { freq: RRule.MONTHLY, byweekday: [RRule.FR.nth(-1)], dtstart: utc('2020-01-15T10:00:00') }],
    ['monthly on a fifth Monday', { freq: RRule.MONTHLY, byweekday: [RRule.MO.nth(5)], dtstart: utc('2020-01-15T10:00:00') }],
    ['yearly', { freq: RRule.YEARLY, dtstart: utc('2020-07-04T10:00:00') }],
    ['yearly on 29 February', { freq: RRule.YEARLY, dtstart: utc('2020-02-29T10:00:00') }],
    ['yearly on every Monday', { freq: RRule.YEARLY, interval: 2, byweekday: [RRule.MO], dtstart: utc('2020-07-04T10:00:00') }],
  ];

  describe.each(rules)('%s', (_name, options) => {
    it.each(windows)('matches plain rrule %s', (_window, lo, hi) => {
      expectSameAsPlain(options, utc(lo), utc(hi));
      expectSameAsPlain({ ...options, until: utc('2021-09-20T10:00:00') }, utc(lo), utc(hi));
      expectSameAsPlain({ ...options, until: utc('2100-03-01T10:00:00') }, utc(lo), utc(hi));
    });
  });

  // 200 rules in blocks of 20, each from its own seed.
  it.each(Array.from({ length: 10 }, (_, block) => 20261230 + block))('matches plain rrule for 20 rules generated from seed %i', (seed) => {
    const pick = seeded(seed);
    const weekdays = [RRule.MO, RRule.TU, RRule.WE, RRule.TH, RRule.FR, RRule.SA, RRule.SU];
    let found = 0;
    for (let i = 0; i < 20; i++) {
      const freq = [RRule.DAILY, RRule.WEEKLY, RRule.MONTHLY, RRule.YEARLY][i % 4];
      const day = pick(2) ? 29 + pick(3) : 1 + pick(28);
      const dtstart = new Date(Date.UTC(1990 + pick(40), pick(12), day, pick(24), pick(60)));
      // One interval in seven would never match on another weekday; that case is
      // recognised before rrule is called, and is tested with the service.
      const options: RuleOptions = { freq, interval: 1 + pick(5), dtstart };
      if (pick(2)) {
        const ordinals = freq === RRule.MONTHLY || freq === RRule.YEARLY ? pick(2) === 1 : false;
        options.byweekday = Array.from({ length: 1 + pick(3) }, () => {
          const weekday = weekdays[pick(7)];
          return ordinals ? weekday.nth((1 + pick(5)) * (pick(2) ? 1 : -1)) : weekday;
        });
      }
      if (pick(3) === 0) {
        options.until = new Date(dtstart.getTime() + pick(60 * 365) * DAY_MS);
      }
      const lo = new Date(dtstart.getTime() + (pick(60 * 365) - 365) * DAY_MS);
      found += expectSameAsPlain(options, lo, new Date(lo.getTime() + (1 + pick(1500)) * DAY_MS));
    }
    expect(found).toBeGreaterThan(100);
  });

  describe('the dates visited for one day of a series from the year 100', () => {
    let sandbox: sinon.SinonSandbox;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it.each<[string, RuleOptions, string]>([
      ['monthly', { freq: RRule.MONTHLY, dtstart: utc('0100-01-31T10:00:00') }, '2026-12-31'],
      ['yearly', { freq: RRule.YEARLY, dtstart: utc('0100-07-04T10:00:00') }, '2026-07-04'],
    ])('are fewer than 10: %s', (_name, options, day) => {
      const visits = spyOnRRuleVisits(sandbox);
      const { dates } = ruleOccurrencesBetween(new RRule(options), utc(`${day}T00:00:00`), utc(`${day}T23:59:59`));

      expect(dates).toEqual([utc(`${day}T10:00:00`)]);
      expect(visits).toHaveLength(1);
      expect(visits[0]).toBeLessThan(10);
    });
  });

  it.each<[string, RuleOptions]>([
    ['daily', { freq: RRule.DAILY }],
    ['daily on weekdays', { freq: RRule.DAILY, byweekday: [RRule.MO, RRule.TH] }],
    ['weekly on several weekdays', { freq: RRule.WEEKLY, byweekday: [RRule.MO, RRule.WE] }],
    ['monthly on the 31st', { freq: RRule.MONTHLY }],
  ])('matches plain rrule for a counted rule: %s', (_name, options) => {
    const counted = { ...options, count: 40, dtstart: utc('2020-01-31T10:00:00') };
    const found = expectSameAsPlain(counted, utc('2020-02-20T00:00:00'), utc('2040-01-01T00:00:00'));
    expect(found).toBeGreaterThan(0);
    expect(found).toBeLessThan(40);
  });

  describe('with a step longer than a year', () => {
    // A Wednesday.
    const dtstart = utc('2020-01-15T10:00:00.250');
    const several = [RRule.SU, RRule.MO, RRule.WE, RRule.WE];
    const longRules: [string, RuleOptions][] = [
      ['every 367 days', { freq: RRule.DAILY, interval: 367, dtstart }],
      ['every 367 days on its own weekday', { freq: RRule.DAILY, interval: 367, byweekday: [RRule.WE], dtstart }],
      ['every 1,000 days', { freq: RRule.DAILY, interval: 1000, dtstart }],
      ['every 1,002 days on other weekdays', { freq: RRule.DAILY, interval: 1002, byweekday: [RRule.MO, RRule.FR], dtstart }],
      ['every 5,000 days', { freq: RRule.DAILY, interval: 5000, dtstart }],
      ['every 53 weeks', { freq: RRule.WEEKLY, interval: 53, dtstart }],
      ['every 53 weeks on several weekdays', { freq: RRule.WEEKLY, interval: 53, byweekday: several, dtstart }],
      ['every 1,000 weeks', { freq: RRule.WEEKLY, interval: 1000, dtstart }],
      ['every 1,001 weeks on several weekdays', { freq: RRule.WEEKLY, interval: 1001, byweekday: several, dtstart }],
      ['every 3,000 weeks on a weekday before the start\'s', { freq: RRule.WEEKLY, interval: 3000, byweekday: [RRule.MO], dtstart }],
    ];
    const longWindows: [string, string][] = [
      ['2019-01-01T00:00:00', '2019-06-01T00:00:00'],
      ['2019-12-01T00:00:00', '2020-06-01T00:00:00'],
      // Exactly the start, then months with no date of any of the rules.
      ['2020-01-15T10:00:00.250', '2020-01-15T10:00:00.250'],
      ['2020-02-01T00:00:00', '2020-12-31T00:00:00'],
      ['2096-01-01T00:00:00', '2260-01-01T00:00:00'],
      ['9700-01-01T00:00:00', '9999-12-31T23:59:59'],
    ];

    it.each(longRules)('matches plain rrule: %s', (_name, options) => {
      const ends: Partial<RuleOptions>[] = [
        {},
        { count: 1 },
        { count: 6 },
        { until: utc('2020-01-19T10:00:00.250') },
        { until: utc('2200-03-01T10:00:00') },
        { count: 4, until: utc('2200-03-01T10:00:00') },
      ];
      let total = 0;
      for (const end of ends) {
        const found = longWindows.map(([lo, hi]) => expectSameAsPlain({ ...options, ...end }, utc(lo), utc(hi)));
        expect(found[0]).toBe(0);
        expect(found[3]).toBe(0);
        total += found.reduce((sum, n) => sum + n);
      }
      expect(total).toBeGreaterThan(10);
      expect(expectSameAsPlain(options, utc('2096-01-01T00:00:00'), utc('2260-01-01T00:00:00'))).toBeGreaterThan(0);
    });

    it.each<[string, RuleOptions]>([
      ['every 367 days', { freq: RRule.DAILY, interval: 367 }],
      ['every 53 weeks', { freq: RRule.WEEKLY, interval: 53 }],
    ])('includes a step that falls exactly on the until: %s', (_name, options) => {
      const stepMs = options.interval! * (options.freq === RRule.WEEKLY ? 7 : 1) * DAY_MS;
      const until = new Date(dtstart.getTime() + 2 * stepMs);
      const window = [dtstart, utc('2100-01-01T00:00:00')] as const;

      expect(expectSameAsPlain({ ...options, dtstart, until }, ...window)).toBe(3);
      expect(expectSameAsPlain({ ...options, dtstart, until: new Date(until.getTime() - 1) }, ...window)).toBe(2);
    });

    // 9999-12-31 is a Friday, and the week of 27 December runs into the next year.
    it.each<[string, RuleOptions, string, string[]]>([
      ['daily, on its last day', { freq: RRule.DAILY, interval: 400 }, '9999-12-31T23:59:59.999Z', ['9999-12-31T23:59:59.999Z']],
      ['daily, on the day after', { freq: RRule.DAILY, interval: 400 }, '+010000-01-01T00:00:00.000Z', []],
      ['weekly, on its last day', { freq: RRule.WEEKLY, interval: 60 }, '9999-12-31T23:59:59.999Z', ['9999-12-31T23:59:59.999Z']],
      ['weekly, in its last week', { freq: RRule.WEEKLY, interval: 60, byweekday: [RRule.MO, RRule.SU] }, '9999-12-27T10:00:00.000Z',
        ['9999-12-27T10:00:00.000Z', '+010000-01-02T10:00:00.000Z']],
      ['weekly, in the week after', { freq: RRule.WEEKLY, interval: 60 }, '+010000-01-03T00:00:00.000Z', []],
    ])('matches plain rrule for a later step at the end of the last year: %s', (_name, options, stepIso, expected) => {
      const stepMs = options.interval! * (options.freq === RRule.WEEKLY ? 7 : 1) * DAY_MS;
      const start = new Date(new Date(stepIso).getTime() - 3 * stepMs);
      const lo = new Date('9999-12-01T00:00:00Z');
      const hi = new Date('+010020-01-01T00:00:00Z');

      expectSameAsPlain({ ...options, dtstart: start }, lo, hi);
      expect(ruleOccurrencesBetween(new RRule({ ...options, dtstart: start }), lo, hi).dates.map(d => d.toISOString()))
        .toEqual(expected);
    });

    it.each([RRule.DAILY, RRule.WEEKLY])('yields the first step alone when the next is past the last year (frequency %i)', (freq) => {
      const end = utc('9999-12-31T23:59:59');
      for (const interval of [3_000_000, 2_147_483_647]) {
        expect(expectSameAsPlain({ freq, interval, dtstart }, utc('2000-01-01T00:00:00'), end)).toBe(1);
        expect(expectSameAsPlain({ freq, interval, dtstart }, utc('2021-01-01T00:00:00'), end)).toBe(0);
        // No later step is even visited.
        expect(ruleOccurrencesBetween(new RRule({ freq, interval, dtstart }), utc('2000-01-01T00:00:00'), end).visited).toBe(1);
      }
      // Past the range of a JS Date, and of a number once in milliseconds.
      for (const interval of [1e15, Number.MAX_VALUE]) {
        expect(ruleOccurrencesBetween(new RRule({ freq, interval, dtstart }), utc('2000-01-01T00:00:00'), end))
          .toEqual({ dates: [dtstart], visited: 1 });
      }
    });

    it.each([20270101, 20270102, 20270103])('matches plain rrule for 30 rules generated from seed %i', (seed) => {
      const pick = seeded(seed);
      const weekdays = [RRule.MO, RRule.TU, RRule.WE, RRule.TH, RRule.FR, RRule.SA, RRule.SU];
      let found = 0;
      for (let i = 0; i < 30; i++) {
        const freq = [RRule.DAILY, RRule.WEEKLY][i % 2];
        const start = new Date(Date.UTC(1900 + pick(150), pick(12), 1 + pick(31), pick(24), pick(60)));
        const shortest = freq === RRule.DAILY ? 367 : 53;
        const interval = [shortest + pick(50), 1000 + pick(50), shortest + pick(9000)][pick(3)];
        const options: RuleOptions = { freq, interval, dtstart: start };
        if (pick(2)) {
          options.byweekday = Array.from({ length: 1 + pick(4) }, () => weekdays[pick(7)]);
        }
        const end = pick(4);
        if (end === 0) {
          options.count = 1 + pick(20);
        }
        if (end === 1) {
          options.until = new Date(start.getTime() + pick(500 * 365) * DAY_MS);
        }
        const lo = new Date(start.getTime() + (pick(300 * 365) - 365) * DAY_MS);
        found += expectSameAsPlain(options, lo, new Date(lo.getTime() + (1 + pick(300 * 365)) * DAY_MS));
      }
      expect(found).toBeGreaterThan(50);
    });

    it('visits no dates from before the window\'s own step, unless the rule is counted', () => {
      const options = { freq: RRule.DAILY, interval: 1001, dtstart: utc('1900-01-01T10:00:00') };
      const window = [utc('2096-01-01T00:00:00'), utc('2099-01-01T00:00:00')] as const;

      expect(ruleOccurrencesBetween(new RRule(options), ...window).visited).toBeLessThan(5);
      expect(ruleOccurrencesBetween(new RRule({ ...options, count: 1000 }), ...window).visited).toBeGreaterThan(70);
    });
  });
});

describe('the counted-step multipliers', () => {
  const { DAILY, WEEKLY, MONTHLY, YEARLY } = EventFrequency;
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  function schedule(frequency: EventFrequency, startIso: string, byDay: string[], interval: number, count: number) {
    const s = new CalendarEventSchedule(uuidv4(), DateTime.fromISO(startIso, { zone: 'utc' }));
    return Object.assign(s, { frequency, byDay, interval, count });
  }

  /** The step `date` falls in, 0 being the one the rule starts in. */
  function stepOf(s: CalendarEventSchedule, date: Date): number {
    const start = s.startDate!;
    const at = DateTime.fromJSDate(date, { zone: 'utc' });
    const periods = {
      [DAILY]: () => at.startOf('day').diff(start.startOf('day'), 'days').days,
      [WEEKLY]: () => at.startOf('week').diff(start.startOf('week'), 'weeks').weeks,
      [MONTHLY]: () => (at.year - start.year) * 12 + at.month - start.month,
      [YEARLY]: () => at.year - start.year,
    }[s.frequency!]();
    return periods / s.interval;
  }

  const FREQUENCIES = { [DAILY]: RRule.DAILY, [WEEKLY]: RRule.WEEKLY, [MONTHLY]: RRule.MONTHLY, [YEARLY]: RRule.YEARLY };
  const WEEKDAY = { MO: RRule.MO, FR: RRule.FR };

  /** Every date of the rule, by plain rrule. */
  function allDates(s: CalendarEventSchedule): Date[] {
    const byweekday = s.byDay.map(entry => {
      const weekday = WEEKDAY[entry.slice(-2) as keyof typeof WEEKDAY];
      return entry.length > 2 ? weekday.nth(parseInt(entry, 10)) : weekday;
    });
    return new RRule({
      freq: FREQUENCIES[s.frequency!],
      interval: s.interval,
      count: s.count,
      dtstart: s.startDate!.toJSDate(),
      ...(byweekday.length ? { byweekday } : {}),
    }).all();
  }

  const shapes: [string, EventFrequency, string, string[]][] = [
    ['daily', DAILY, '1896-01-31T10:00', []],
    ['daily on Mondays, from a Monday', DAILY, '1896-02-03T10:00', ['MO']],
    ['weekly', WEEKLY, '1896-01-31T10:00', []],
    ['weekly on two weekdays', WEEKLY, '1896-02-03T10:00', ['MO', 'FR']],
    ['monthly on the 15th', MONTHLY, '1896-01-15T10:00', []],
    ['monthly on the 31st', MONTHLY, '1896-01-31T10:00', []],
    ['monthly on the 30th, from August', MONTHLY, '1896-08-30T10:00', []],
    ['monthly on 29 February', MONTHLY, '1896-02-29T10:00', []],
    ['monthly on a first Monday', MONTHLY, '1896-02-03T10:00', ['1MO']],
    ['monthly on a fifth Monday', MONTHLY, '1896-03-30T10:00', ['5MO']],
    ['monthly on a fifth-last Friday', MONTHLY, '1897-01-01T10:00', ['-5FR']],
    ['monthly on a fifth Monday that is also listed plain', MONTHLY, '1896-03-30T10:00', ['MO', '5MO', '1FR']],
    ['yearly', YEARLY, '1896-01-31T10:00', []],
    ['yearly on 29 February', YEARLY, '1896-02-29T10:00', []],
    ['yearly on a 53rd Monday', YEARLY, '1900-01-01T10:00', ['53MO']],
    ['yearly on Mondays', YEARLY, '1900-01-01T10:00', ['MO']],
  ];

  it.each(shapes)('bound the steps every rule takes: %s', (_name, frequency, start, byDay) => {
    const intervals = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 24, 25, 28, 48, 50, 75, 84, 100, 169, 293, 300, 372, 999, 1000];
    for (const interval of intervals) {
      for (const count of [1, 2, 3, 10, 100, 1000]) {
        const s = schedule(frequency, start, byDay, interval, count);
        const dates = allDates(s);
        if (dates.length === 0) continue;
        const steps = stepOf(s, dates[dates.length - 1]) + 1;
        expect(steps, JSON.stringify({ interval, count })).toBeLessThanOrEqual(countedStepsNeeded(s, s.startDate!));
      }
    }
  });

  it.each(shapes)('keep every walk of a rule under the bounds: %s', (_name, frequency, start, byDay) => {
    const service = new EventInstanceService(new EventEmitter());
    const visits = spyOnRRuleVisits(sandbox);
    for (const interval of [1, 7, 12, 24, 1000, 1_000_000_000]) {
      for (const count of [0, 1, 1000, 10000, 1_000_000_000]) {
        const s = schedule(frequency, start, byDay, interval, count);
        const event = new CalendarEvent(uuidv4(), uuidv4());
        event.schedules = [s];
        visits.length = 0;
        service.hasEnded(event, DateTime.fromISO('1910-06-01T00:00', { zone: 'utc' }));
        // rrule is not asked for the dates of a daily or weekly rule with a step longer than a year.
        const walked = frequency === MONTHLY || frequency === YEARLY || interval * (frequency === WEEKLY ? 7 : 1) <= 366;
        // A rule cut short before 2120 is not walked at all there.
        const bound = count > 0 ? Math.min(countedStepsNeeded(s, s.startDate!), MAX_COUNTED_STEPS) : MAX_WALK_DATES - 1;
        expect(visits.length > 0, JSON.stringify({ interval, count })).toBe(walked);
        service.hasEnded(event, DateTime.fromISO('2120-06-01T00:00', { zone: 'utc' }));
        if (!walked) {
          expect(visits, JSON.stringify({ interval, count })).toEqual([]);
        }
        expect(Math.max(0, ...visits), JSON.stringify({ interval, count })).toBeLessThanOrEqual(bound);
      }
    }
  });
});

describe('the options a schedule\'s rule is built with', () => {
  const { DAILY, WEEKLY, MONTHLY, YEARLY } = EventFrequency;
  const date = (iso: string) => DateTime.fromISO(iso, { zone: 'utc' });
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  /** A value for every field of a schedule, so that no option is left out for want of one. */
  const everyField = {
    id: 'a-schedule',
    startDate: date('2026-01-05T10:00'),
    endDate: date('2036-01-05T10:00'),
    eventEndTime: date('2026-01-05T11:00'),
    count: 5,
    interval: 2,
    byDay: ['MO', '1MO'],
    isExclusion: false,
    hideFromPublic: true,
  };

  // longIntervalDates() in event_instance.ts works out some rules' dates without
  // rrule and ignores an option it does not know. If this fails, teach it the new
  // option (or leave rules that have it to rrule), compare the two in the tests
  // above, and only then add the option here. The client and the calendar export
  // build the same rule: see buildScheduleRule().
  it('are only those day arithmetic reads', () => {
    expect([...Object.keys(everyField), 'frequency'].sort(), 'give a new field a value in everyField')
      .toEqual(Object.keys(new CalendarEventSchedule()).sort());

    const options = spyOnRRuleOptions(sandbox);
    for (const frequency of [DAILY, WEEKLY, MONTHLY, YEARLY]) {
      // An end date is used only without a count.
      for (const count of [everyField.count, 0]) {
        const s = Object.assign(new CalendarEventSchedule(), everyField, { frequency, count });
        expect(expandScheduleOccurrences(s, s, null, 1)).toHaveLength(1);
      }
    }

    expect([...options].sort()).toEqual(['byweekday', 'count', 'dtstart', 'freq', 'interval', 'until']);
  });
});

describe('the walk backstop', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    warnMock.mockReset();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('stops a rule that yields without end and warns once, with the event id and the count only', () => {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = [1, 2].map(() => Object.assign(
      new CalendarEventSchedule(uuidv4(), DateTime.fromISO('2026-01-05T10:00', { zone: 'utc' })),
      { frequency: EventFrequency.DAILY, interval: 1 },
    ));
    yieldWithoutEnd(sandbox, utc('2026-12-16T10:00:00'));

    const now = DateTime.fromISO('2026-12-15T10:00', { zone: 'utc' });
    expect(new EventInstanceService(new EventEmitter()).hasEnded(event, now)).toBe(false);

    expect(warnMock.mock.calls).toEqual([
      [{ eventId: event.id, visited: MAX_WALK_DATES }, 'recurrence walk cut short'],
    ]);
  });
});

describe('the log of counted schedules cut short', () => {
  const now = DateTime.fromISO('2026-12-15T10:00', { zone: 'utc' });

  beforeEach(() => {
    debugMock.mockReset();
    warnMock.mockReset();
  });

  /** An event of daily schedules on Mondays to Fridays, one for each count. */
  function eventWithCounts(...counts: number[]): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = counts.map((count, i) => Object.assign(
      new CalendarEventSchedule(uuidv4(), DateTime.fromISO(`2026-01-05T${10 + i}:00`, { zone: 'utc' })),
      { frequency: EventFrequency.DAILY, interval: 1, count, byDay: ['MO', 'TU', 'WE', 'TH', 'FR'] },
    ));
    return event;
  }

  it('is one debug line per event, with its id and how many were cut or dropped', () => {
    // 3,500 steps each at worst: two fit, the third is cut and the fourth dropped.
    const event = eventWithCounts(500, 500, 500, 500);
    new EventInstanceService(new EventEmitter()).hasEnded(event, now);

    expect(debugMock.mock.calls).toEqual([[{ eventId: event.id, schedulesCut: 2 }, 'counted schedules cut short']]);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('is silent when every schedule fits, or only an exclusion does not', () => {
    const event = eventWithCounts(500, 500, 2000);
    event.schedules[2].isExclusion = true;
    new EventInstanceService(new EventEmitter()).hasEnded(event, now);

    expect(debugMock).not.toHaveBeenCalled();
  });
});
