import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';
import sinon from 'sinon';
import rrule from 'rrule';
import { Op, Utils, type Transaction } from 'sequelize';
import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent, CalendarEventSchedule, EventFrequency, type EventStatus } from '@/common/model/events';
import CalendarEventInstance from '@/common/model/event_instance';
import EventInstanceService, {
  expandScheduleOccurrences,
  occurrenceEndTime,
  scheduleOccursAt,
} from '@/server/calendar/service/event_instance';
import type ConfigurationInterface from '@/server/configuration/interface';
import { getDefaultDateRange } from '@/common/utils/datePresets';
import EventService from '@/server/calendar/service/events';
import { EventEntity, EventContentEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import CalendarEventHandlers from '@/server/calendar/events/index';
import CalendarInterface from '@/server/calendar/interface';
import db from '@/server/common/entity/db';
import { InvalidOccurrenceDateError } from '@/common/exceptions/calendar';
import { dispatchAndAwait } from '@/server/common/test/helpers/emit-and-settle';
import { MAX_COUNTED_STEPS, MAX_WALK_DATES, UPCOMING_WINDOW_YEARS } from '@/server/calendar/service/schedule_limits';
import { spyOnRRuleVisits } from './rrule_visits';

// Private members these tests stub; a rename fails under `tsc` instead of at runtime.
type EventInstanceInternals = {
  assertDateMatchesOccurrence: EventInstanceService['assertDateMatchesOccurrence'];
  fetchRemoteSourceActorMap: EventInstanceService['fetchRemoteSourceActorMap'];
};
const eventInstanceInternals = (s: EventInstanceService) => s as unknown as EventInstanceInternals;

/**
 * A configuration interface whose `eventInstanceMonths` setting reads as
 * `value`; `'throw'` makes the lookup fail.
 */
function settingsWithInstanceMonths(value: string | undefined | 'throw'): ConfigurationInterface {
  return {
    getSetting: async (key: string) => {
      if (value === 'throw') {
        throw new Error('settings unavailable');
      }
      return key === 'eventInstanceMonths' ? value : undefined;
    },
  } as unknown as ConfigurationInterface;
}

/**
 * Tests for instance generation duration logic in EventInstanceService.
 *
 * generateInstances() is private, so we access it via bracket notation
 * to test the pure computation without requiring database access.
 */
describe('EventInstanceService.generateInstances', () => {
  // The horizon these expectations were written against; the service
  // resolves the real one from settings before calling generateInstances.
  const HORIZON_MONTHS = 6;
  let service: EventInstanceService;

  function createEvent(schedules: CalendarEventSchedule[]): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = schedules;
    return event;
  }

  function createSchedule(opts: {
    startDate: DateTime;
    endDate?: DateTime | null;
    eventEndTime?: DateTime | null;
    frequency?: EventFrequency | null;
    interval?: number;
    count?: number;
    isExclusion?: boolean;
    hideFromPublic?: boolean;
    byDay?: string[];
  }): CalendarEventSchedule {
    const schedule = new CalendarEventSchedule(uuidv4(), opts.startDate, opts.endDate ?? undefined);
    schedule.eventEndTime = opts.eventEndTime ?? null;
    schedule.frequency = opts.frequency ?? null;
    schedule.interval = opts.interval ?? 0;
    schedule.count = opts.count ?? 0;
    schedule.isExclusion = opts.isExclusion ?? false;
    // Preserve prior EXDATE-only semantics: when unspecified, treat exclusions
    // as hidden (true). Tests for shown cancellations pass hideFromPublic: false.
    schedule.hideFromPublic = opts.hideFromPublic ?? true;
    schedule.byDay = opts.byDay ?? [];
    return schedule;
  }

  beforeEach(() => {
    service = new EventInstanceService(new EventEmitter());
  });

  it.each([
    ['null', null],
    ['zero', 0],
  ])('expands a weekly schedule stored with a %s interval as interval 1', (_label, interval) => {
    const schedule = createSchedule({
      startDate: DateTime.fromISO('2026-04-10T09:00:00-07:00'),
      endDate: DateTime.fromISO('2026-04-30T09:00:00-07:00'),
      frequency: EventFrequency.WEEKLY,
    });
    schedule.interval = interval as unknown as number;

    const instances = (service as any).generateInstances(createEvent([schedule]), new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

    expect(instances).toHaveLength(3);
  }, 5000);

  it('gives every instance the event it was built from', () => {
    const event = createEvent([
      createSchedule({
        startDate: DateTime.fromISO('2026-04-10T09:00:00Z'),
        frequency: EventFrequency.DAILY,
        count: 3,
      }),
    ]);

    const instances = (service as any).generateInstances(event, new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

    expect(instances).toHaveLength(3);
    for (const instance of instances) {
      expect(instance.event).toBe(event);
    }
  });

  it('should compute correct end time for non-recurring event with eventEndTime', () => {
    const start = DateTime.fromISO('2026-04-10T10:00:00');
    const endTime = DateTime.fromISO('2026-04-10T12:00:00');

    const event = createEvent([
      createSchedule({ startDate: start, eventEndTime: endTime }),
    ]);

    const instances = (service as any).generateInstances(event, new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

    expect(instances).toHaveLength(1);
    expect(instances[0].start.toISO()).toBe(start.toISO());
    expect(instances[0].end).not.toBeNull();
    expect(instances[0].end!.toISO()).toBe(endTime.toISO());
  });

  it('should apply duration to each recurring instance from eventEndTime', () => {
    const start = DateTime.fromISO('2026-04-10T09:00:00');
    const endTime = DateTime.fromISO('2026-04-10T11:30:00');
    // Duration is 2.5 hours
    const recurrenceEnd = DateTime.fromISO('2026-05-10T09:00:00');

    const event = createEvent([
      createSchedule({
        startDate: start,
        endDate: recurrenceEnd,
        eventEndTime: endTime,
        frequency: EventFrequency.WEEKLY,
        interval: 1,
      }),
    ]);

    const instances = (service as any).generateInstances(event, new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

    expect(instances.length).toBeGreaterThanOrEqual(2);

    // Each instance should have a 2.5 hour duration from its start
    for (const instance of instances) {
      expect(instance.end).not.toBeNull();
      const duration = instance.end!.diff(instance.start, 'minutes').minutes;
      expect(duration).toBe(150); // 2.5 hours = 150 minutes
    }

    // Second instance should be one week later
    const secondStart = instances[1].start;
    expect(secondStart.diff(instances[0].start, 'weeks').weeks).toBe(1);
  });

  it('should produce null end times when no eventEndTime exists', () => {
    const start = DateTime.fromISO('2026-04-10T14:00:00');

    const event = createEvent([
      createSchedule({ startDate: start }),
    ]);

    const instances = (service as any).generateInstances(event, new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

    expect(instances).toHaveLength(1);
    expect(instances[0].start.toISO()).toBe(start.toISO());
    expect(instances[0].end).toBeNull();
  });

  it('should produce null end times for recurring events without eventEndTime', () => {
    const start = DateTime.fromISO('2026-04-10T14:00:00');
    const recurrenceEnd = DateTime.fromISO('2026-05-10T14:00:00');

    const event = createEvent([
      createSchedule({
        startDate: start,
        endDate: recurrenceEnd,
        frequency: EventFrequency.DAILY,
        interval: 1,
      }),
    ]);

    const instances = (service as any).generateInstances(event, new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

    expect(instances.length).toBeGreaterThanOrEqual(2);
    for (const instance of instances) {
      expect(instance.end).toBeNull();
    }
  });

  it('should ignore exclusion schedules when computing duration', () => {
    const start = DateTime.fromISO('2026-04-10T10:00:00');
    const endTime = DateTime.fromISO('2026-04-10T12:00:00');
    const exclusionStart = DateTime.fromISO('2026-04-17T10:00:00');

    const event = createEvent([
      createSchedule({
        startDate: start,
        endDate: DateTime.fromISO('2026-05-10T10:00:00'),
        eventEndTime: endTime,
        frequency: EventFrequency.WEEKLY,
        interval: 1,
      }),
      createSchedule({
        startDate: exclusionStart,
        isExclusion: true,
        // Exclusion has eventEndTime too, but should be ignored for duration
        eventEndTime: DateTime.fromISO('2026-04-17T15:00:00'),
      }),
    ]);

    const instances = (service as any).generateInstances(event, new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

    // All instances should use the 2-hour duration from the non-exclusion schedule
    for (const instance of instances) {
      expect(instance.end).not.toBeNull();
      const durationMinutes = instance.end!.diff(instance.start, 'minutes').minutes;
      expect(durationMinutes).toBe(120);
    }

    // The excluded date should not appear
    const excludedISO = exclusionStart.toISO();
    const instanceStarts = instances.map((i: any) => i.start.toISO());
    expect(instanceStarts).not.toContain(excludedISO);
  });

  describe('minute-truncation invariant', () => {
    // The public instance slug (yyyymmdd-hhmm) and the cache-hit lookup in
    // findOrMaterializeInstanceWithDetails both rely on every stored
    // event_instance.start_time being minute-precise. Generation is the
    // single point where instance start timestamps are first materialized,
    // so this is the guard site. Migration 0025 adds the unique index on
    // (event_id, start_time) that the invariant protects.

    it('truncates generated non-recurring instance start_time to minute precision', () => {
      const start = DateTime.fromISO('2026-04-10T10:00:42.123', { zone: 'utc' });
      const endTime = DateTime.fromISO('2026-04-10T12:00:00', { zone: 'utc' });

      const event = createEvent([
        createSchedule({ startDate: start, eventEndTime: endTime }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

      expect(instances).toHaveLength(1);
      expect(instances[0].start.second).toBe(0);
      expect(instances[0].start.millisecond).toBe(0);
    });

    it('truncates every generated recurring instance start_time to minute precision', () => {
      // Sub-minute precision on dtstart would normally be inherited by every
      // rrule expansion. Truncation at generation time ensures stored rows
      // always satisfy the (event_id, start_time) equality lookup.
      const start = DateTime.fromISO('2026-04-10T09:00:17.500', { zone: 'utc' });
      const endTime = DateTime.fromISO('2026-04-10T10:00:17.500', { zone: 'utc' });
      const recurrenceEnd = DateTime.fromISO('2026-05-10T09:00:00', { zone: 'utc' });

      const event = createEvent([
        createSchedule({
          startDate: start,
          endDate: recurrenceEnd,
          eventEndTime: endTime,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2026-04-01T00:00:00Z'), HORIZON_MONTHS);

      expect(instances.length).toBeGreaterThanOrEqual(2);
      for (const instance of instances) {
        expect(instance.start.second).toBe(0);
        expect(instance.start.millisecond).toBe(0);
      }
    });
  });

  describe('byDay parsing', () => {
    describe('unreachable ordinals', () => {
      const monthly = (byDay: string[], frequency = EventFrequency.MONTHLY) => createSchedule({
        startDate: DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' }),
        frequency,
        interval: 1,
        byDay,
      });

      it('generates nothing for monthly 6MO', () => {
        const event = createEvent([monthly(['6MO'])]);
        const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
        expect(instances).toEqual([]);
      });

      it('generates nothing and does not throw for a stored 0MO', () => {
        const event = createEvent([monthly(['0MO'])]);
        expect(() => (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS)).not.toThrow();
        expect((service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS)).toEqual([]);
      });

      it('still generates monthly 5MO occurrences', () => {
        const event = createEvent([monthly(['5MO'])]);
        const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
        expect(instances.length).toBeGreaterThan(0);
      });

      it('expandScheduleOccurrences returns [] for monthly 6MO', () => {
        const s = monthly(['6MO']);
        expect(expandScheduleOccurrences(s, s, null, 10)).toEqual([]);
      });

      it('expandScheduleOccurrences still returns a yearly 53MO date', () => {
        const s = monthly(['53MO'], EventFrequency.YEARLY);
        expect(expandScheduleOccurrences(s, s, null, 1)).toHaveLength(1);
      });
    });

    it.each([EventFrequency.DAILY, EventFrequency.WEEKLY])('expands a %s 0MO rule the same as MO', (frequency) => {
      const expand = (byDay: string[]) => {
        const s = createSchedule({
          startDate: DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' }),
          frequency,
          interval: 1,
          byDay,
        });
        return expandScheduleOccurrences(s, s, null, 5);
      };

      expect(expand(['0MO'])).toEqual(expand(['MO']));
      expect(expand(['0MO'])).toHaveLength(5);
    });

    // Monthly "first Monday of the month" — the canonical bug case.
    // Sept 2025 first Monday is the 1st; Oct is the 6th; Nov is the 3rd.
    it('should generate "first Monday of the month" for monthly 1MO', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.MONTHLY,
          interval: 1,
          byDay: ['1MO'],
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      // With a 6-month window from now=2025-08-15, we expect the first Monday
      // of each month from Sept 2025 through Feb 2026 (window ends 2026-02-15,
      // so Feb 2's first-Monday is included but a hypothetical March entry is not).
      expect(dates).toEqual([
        '2025-09-01',
        '2025-10-06',
        '2025-11-03',
        '2025-12-01',
        '2026-01-05',
        '2026-02-02',
      ]);
    });

    // Regression guard: when start_date happens to fall on Tuesday, the prior
    // parseInt("1MO") bug silently yielded every Tuesday. Verify the day is
    // honored from the by_day code, not inferred from start_date's weekday.
    it('should honor MO day code even when start_date is a Tuesday', () => {
      // 2025-09-02 is a Tuesday
      const start = DateTime.fromISO('2025-09-02T00:30:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.MONTHLY,
          interval: 1,
          byDay: ['1MO'],
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      // Every generated instance must be a Monday (Luxon weekday 1)
      expect(instances.length).toBeGreaterThan(0);
      for (const inst of instances) {
        expect(inst.start.toUTC().weekday).toBe(1);
      }
    });

    it('should support negative ordinals like -1FR (last Friday of the month)', () => {
      const start = DateTime.fromISO('2025-09-01T12:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.MONTHLY,
          interval: 1,
          byDay: ['-1FR'],
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      // Feb 2026's last Friday is the 27th, which is past the 2026-02-15
      // window end, so it is excluded.
      expect(dates).toEqual([
        '2025-09-26',
        '2025-10-31',
        '2025-11-28',
        '2025-12-26',
        '2026-01-30',
      ]);
    });

    it('should support plain weekday codes for weekly rules (MO, WE, FR)', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' }); // Monday
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
          byDay: ['MO', 'WE', 'FR'],
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      // Assert the first 6 expansions (the full 6-month window contains many
      // more; the shape of the expansion is what matters here, not the count).
      expect(dates.slice(0, 6)).toEqual([
        '2025-09-01', // Mon
        '2025-09-03', // Wed
        '2025-09-05', // Fri
        '2025-09-08', // Mon
        '2025-09-10', // Wed
        '2025-09-12', // Fri
      ]);
    });

    it('should skip unparseable byDay entries rather than coerce them', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.MONTHLY,
          interval: 1,
          byDay: ['garbage', '1MO'],
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      // Garbage entry is filtered out; "1MO" yields first-Monday-of-month
      // expansion across the full 6-month window.
      expect(dates).toEqual([
        '2025-09-01',
        '2025-10-06',
        '2025-11-03',
        '2025-12-01',
        '2026-01-05',
        '2026-02-02',
      ]);
    });

    // Regex-passing but semantically invalid weekday code: "1ZZ" matches the
    // (-?\d+)?([A-Z]{2}) shape but "ZZ" is not in ALL_WEEKDAYS. Verify the
    // validation path returns null and the entry is filtered out.
    it('should skip byDay entries whose day code is not a real weekday', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.MONTHLY,
          interval: 1,
          byDay: ['1ZZ', '1MO'],
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      expect(dates).toEqual([
        '2025-09-01',
        '2025-10-06',
        '2025-11-03',
        '2025-12-01',
        '2026-01-05',
        '2026-02-02',
      ]);
    });
  });

  describe('generation window', () => {
    // Canonical demo-server bug: indefinite monthly schedule with a dtstart
    // far in the past previously expanded the first 10 instances starting at
    // dtstart (so all historical), regardless of "now". The new behavior is a
    // rolling [now, now + 6 months] window anchored at now, so past
    // occurrences wash out and only upcoming ones are materialized.
    it('should generate only upcoming instances when dtstart is in the past', () => {
      const start = DateTime.fromISO('2024-01-01T09:00:00', { zone: 'utc' }); // ~18 months before now
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.MONTHLY,
          interval: 1,
        }),
      ]);

      const now = new Date('2025-08-15T00:00:00Z');
      const instances = (service as any).generateInstances(event, now, HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      // None of the historical occurrences (2024-01 through 2025-07) should
      // appear. First expected instance is 2025-09-01 (first monthly anchor
      // on or after now). Horizon covers through 2026-02-16 so we get six.
      expect(dates).toEqual([
        '2025-09-01',
        '2025-10-01',
        '2025-11-01',
        '2025-12-01',
        '2026-01-01',
        '2026-02-01',
      ]);
    });

    it('should cover approximately 6 months of a weekly schedule', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
        }),
      ]);

      // 6 months ≈ 26 weeks; allow a narrow tolerance for month-length drift.
      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      expect(instances.length).toBeGreaterThanOrEqual(24);
      expect(instances.length).toBeLessThanOrEqual(28);
    });

    it('should honor count-bounded schedules within the window', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
          count: 3,
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      // Exactly 3 from the bounded rule; between() intersects with the window
      // but all 3 are well inside [2025-08-15, 2026-02-15].
      expect(instances).toHaveLength(3);
    });

    it('should honor until-bounded schedules within the window', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const end = DateTime.fromISO('2025-09-22T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          endDate: end,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      expect(dates).toEqual(['2025-09-01', '2025-09-08', '2025-09-15', '2025-09-22']);
    });

    it('should include a non-recurring event whose start is in the future window', () => {
      const start = DateTime.fromISO('2025-10-10T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({ startDate: start }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      expect(instances).toHaveLength(1);
      expect(instances[0].start.toUTC().toISODate()).toBe('2025-10-10');
    });

    // Regression guard against silent read-model drift (PR #182 audit):
    // past non-recurring events MUST be preserved across regenerations so
    // that their event_instance row, shareable anonymous URL (DEC-004),
    // per-event ICS download, and OG meta tags remain stable once the
    // event date has passed. This would previously have been dropped by a
    // naive [now, now + 6mo] window.
    it('should preserve a non-recurring event whose start is in the past', () => {
      const start = DateTime.fromISO('2024-05-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({ startDate: start }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      expect(instances).toHaveLength(1);
      expect(instances[0].start.toUTC().toISODate()).toBe('2024-05-01');
    });

    // Past rdates should still be suppressible by an exdate — exclusions
    // apply uniformly regardless of whether the occurrence is past or future.
    it('should still honor exdate suppression for a past non-recurring event', () => {
      const start = DateTime.fromISO('2024-05-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({ startDate: start }),
        createSchedule({ startDate: start, isExclusion: true }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      expect(instances).toHaveLength(0);
    });
  });

  describe('hidden vs shown cancellations (rrules branching)', () => {
    // Hidden branch: is_exclusion=true AND hide_from_public=true should still
    // silently suppress the occurrence as before — this is the EXDATE-style
    // behavior that must be preserved.
    it('should exclude a hidden cancellation (is_exclusion=true, hide_from_public=true)', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const cancelDate = DateTime.fromISO('2025-09-08T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
          count: 4,
        }),
        createSchedule({
          startDate: cancelDate,
          isExclusion: true,
          hideFromPublic: true,
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      // The cancelled 2025-09-08 occurrence is suppressed; only 3 remain.
      expect(dates).toEqual(['2025-09-01', '2025-09-15', '2025-09-22']);
    });

    // Shown branch: is_exclusion=true AND hide_from_public=false should NOT
    // suppress the occurrence. The underlying rrule still produces it, and
    // markShownCancellations flips isCancelled=true on the matching instance.
    it('should materialize a shown cancellation and mark it isCancelled=true via markShownCancellations', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const cancelDate = DateTime.fromISO('2025-09-08T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
          count: 4,
        }),
        createSchedule({
          startDate: cancelDate,
          isExclusion: true,
          hideFromPublic: false,
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      // The cancelled occurrence is still materialized.
      expect(dates).toEqual(['2025-09-01', '2025-09-08', '2025-09-15', '2025-09-22']);

      // Before markShownCancellations runs, none are flagged.
      for (const inst of instances) {
        expect(inst.isCancelled).toBe(false);
      }

      // Simulate the listing flow: schedules are populated on the event from
      // eager-loaded DB associations before markShownCancellations runs,
      // mirroring what list* methods do by mapping
      // EventScheduleEntity.toModel() onto instance.event.
      for (const inst of instances) {
        inst.event.schedules = event.schedules;
      }

      // markShownCancellations flips the matching instance.
      (service as any).markShownCancellations(instances);

      const cancelled = instances.filter((i: any) => i.isCancelled);
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0].start.toUTC().toISODate()).toBe('2025-09-08');
    });

    // Regression guard: a shown cancellation must not emit an rdate that would
    // add a new occurrence on top of what the parent rrule already produces.
    // A matching rrule occurrence is always already present, so no duplicate.
    it('should not duplicate an occurrence when a shown cancellation matches an rrule date', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
          count: 2,
        }),
        createSchedule({
          startDate: DateTime.fromISO('2025-09-08T09:00:00', { zone: 'utc' }),
          isExclusion: true,
          hideFromPublic: false,
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      const dates = instances.map((i: any) => i.start.toUTC().toISODate());

      expect(dates).toEqual(['2025-09-01', '2025-09-08']);
      // No duplicate entry for 2025-09-08.
      expect(dates.filter((d: string) => d === '2025-09-08')).toHaveLength(1);
    });

    // DST boundary sanity: when a shown-cancellation schedule's startDate and
    // the materialized instance's start refer to the same UTC instant but are
    // expressed in different zones (one before and one after a DST jump), the
    // match must succeed. We compare by UTC millisecond on both sides, so the
    // zone labels should not matter. This guards against a naive string-equal
    // or wall-clock comparison that could desync across DST.
    it('should match a shown cancellation whose schedule and instance use different zones', () => {
      // US DST starts 2026-03-08. 2026-03-15T09:00:00 America/Denver
      // (MDT, UTC-6) == 2026-03-15T15:00:00Z. Put the cancellation schedule
      // in local Denver time and the instance start in UTC to simulate the
      // realistic flow where DB-loaded schedule times and RRule-expanded
      // instance starts land in different zones after DST.
      const denverCancel = DateTime.fromISO('2026-03-15T09:00:00', { zone: 'America/Denver' });
      const utcCancel = DateTime.fromISO('2026-03-15T15:00:00', { zone: 'utc' });
      expect(denverCancel.toUTC().toMillis()).toBe(utcCancel.toUTC().toMillis());

      const dummyEvent = createEvent([
        createSchedule({
          startDate: DateTime.fromISO('2026-03-01T09:00:00', { zone: 'America/Denver' }),
          frequency: EventFrequency.WEEKLY,
          interval: 1,
          count: 1,
        }),
        createSchedule({
          startDate: denverCancel,
          isExclusion: true,
          hideFromPublic: false,
        }),
      ]);

      // Synthesize instances directly so the test stays focused on the
      // matching logic (independent of any RRule + DST expansion quirks).
      const matchingInstance = new CalendarEventInstance(
        uuidv4(),
        dummyEvent,
        utcCancel,
        null,
      );
      const nonMatchingInstance = new CalendarEventInstance(
        uuidv4(),
        dummyEvent,
        DateTime.fromISO('2026-03-22T15:00:00', { zone: 'utc' }),
        null,
      );
      // Re-attach authoritative schedules (see note in preceding test).
      matchingInstance.event.schedules = dummyEvent.schedules;
      nonMatchingInstance.event.schedules = dummyEvent.schedules;

      (service as any).markShownCancellations([matchingInstance, nonMatchingInstance]);

      expect(matchingInstance.isCancelled).toBe(true);
      expect(nonMatchingInstance.isCancelled).toBe(false);
    });

    it('should match cancellations by minute when instances share a schedules array', () => {
      const at = (iso: string) => DateTime.fromISO(iso, { zone: 'utc' });
      const event = createEvent([
        createSchedule({ startDate: at('2026-03-08T09:00:42'), isExclusion: true, hideFromPublic: false }),
        createSchedule({ startDate: at('2026-03-15T09:00:42'), isExclusion: true, hideFromPublic: true }),
        createSchedule({ startDate: at('not a date'), isExclusion: true, hideFromPublic: false }),
        createSchedule({ startDate: at('not a date'), isExclusion: true, hideFromPublic: true }),
      ]);
      const instances = [
        at('2026-03-08T09:00:00'),
        at('2026-03-15T09:00:00'),
        at('2026-03-22T09:00:00'),
        at('not a date'),
      ].map(start => new CalendarEventInstance(uuidv4(), event, start, null));

      (service as any).markShownCancellations(instances);
      const kept: CalendarEventInstance[] = (service as any).dropHiddenCancellations(instances);

      expect(instances.map(i => i.isCancelled)).toEqual([true, false, false, false]);
      expect(kept).toEqual([instances[0], instances[2], instances[3]]);
    });

    // markShownCancellations must be a no-op when there are no shown-cancellation
    // schedules (the common case) so it doesn't produce false positives.
    it('should leave instances untouched when there are no shown cancellations', () => {
      const start = DateTime.fromISO('2025-09-01T09:00:00', { zone: 'utc' });
      const event = createEvent([
        createSchedule({
          startDate: start,
          frequency: EventFrequency.WEEKLY,
          interval: 1,
          count: 3,
        }),
      ]);

      const instances = (service as any).generateInstances(event, new Date('2025-08-15T00:00:00Z'), HORIZON_MONTHS);
      (service as any).markShownCancellations(instances);

      for (const inst of instances) {
        expect(inst.isCancelled).toBe(false);
      }
    });

    describe('whole-event cancellation', () => {
      const starts = ['2026-03-01', '2026-03-08', '2026-03-15']
        .map(day => DateTime.fromISO(`${day}T09:00:00`, { zone: 'utc' }));

      function markedStarts(status: EventStatus, schedules: CalendarEventSchedule[]): (string | null)[] {
        const event = createEvent(schedules);
        event.status = status;
        const instances = starts.map(start => new CalendarEventInstance(uuidv4(), event, start, null));
        (service as any).markShownCancellations(instances);
        return instances.filter(i => i.isCancelled).map(i => i.start.toISODate());
      }

      const weeklyWithOneDateCancelled = () => [
        createSchedule({ startDate: starts[0], frequency: EventFrequency.WEEKLY, interval: 1, count: 3 }),
        createSchedule({ startDate: starts[1], isExclusion: true, hideFromPublic: false }),
      ];

      it('marks every instance of a cancelled event', () => {
        expect(markedStarts('cancelled', weeklyWithOneDateCancelled())).toEqual(['2026-03-01', '2026-03-08', '2026-03-15']);
      });

      it('marks only the cancelled dates of a scheduled event', () => {
        expect(markedStarts('scheduled', weeklyWithOneDateCancelled())).toEqual(['2026-03-08']);
      });

      it('marks the instances of a cancelled event that has no schedules loaded', () => {
        expect(markedStarts('cancelled', [])).toHaveLength(3);
      });
    });

    // Public read paths drop instances matching a hidden cancellation: the
    // materialized row survives cancellation (no rebuild), so it must be
    // filtered in memory from the already-loaded schedules.
    describe('dropHiddenCancellations', () => {
      function buildInstances(exclusions: Array<{ start: DateTime; hideFromPublic: boolean }>, starts: DateTime[]) {
        const event = createEvent([
          createSchedule({
            startDate: DateTime.fromISO('2026-03-01T09:00:00', { zone: 'utc' }),
            frequency: EventFrequency.WEEKLY,
            interval: 1,
            count: 4,
          }),
          ...exclusions.map(e => createSchedule({
            startDate: e.start,
            isExclusion: true,
            hideFromPublic: e.hideFromPublic,
          })),
        ]);
        return starts.map((start) => {
          const instance = new CalendarEventInstance(uuidv4(), event, start, null);
          instance.event.schedules = event.schedules;
          return instance;
        });
      }

      it('removes an instance matching a hidden cancellation', () => {
        const hidden = DateTime.fromISO('2026-03-08T09:00:00', { zone: 'utc' });
        const kept = DateTime.fromISO('2026-03-15T09:00:00', { zone: 'utc' });
        const instances = buildInstances([{ start: hidden, hideFromPublic: true }], [hidden, kept]);

        const result = (service as any).dropHiddenCancellations(instances);

        expect(result.map((i: CalendarEventInstance) => i.start.toMillis())).toEqual([kept.toMillis()]);
      });

      it('keeps an instance matching a shown cancellation', () => {
        const shown = DateTime.fromISO('2026-03-08T09:00:00', { zone: 'utc' });
        const instances = buildInstances([{ start: shown, hideFromPublic: false }], [shown]);

        const result = (service as any).dropHiddenCancellations(instances);

        expect(result).toHaveLength(1);
      });

      it('matches a hidden cancellation expressed in a different zone', () => {
        const denverCancel = DateTime.fromISO('2026-03-15T09:00:00', { zone: 'America/Denver' });
        const utcStart = DateTime.fromISO('2026-03-15T15:00:00', { zone: 'utc' });
        const instances = buildInstances([{ start: denverCancel, hideFromPublic: true }], [utcStart]);

        const result = (service as any).dropHiddenCancellations(instances);

        expect(result).toHaveLength(0);
      });
    });
  });
});

/**
 * Tests for the endDate/eventEndTime sync rule inside EventService.createEventSchedule.
 *
 * These tests call through the real service method with EventScheduleEntity.prototype.save
 * stubbed so that no database is required. This verifies the sync logic is actually
 * exercised by the service, not merely re-implemented inline.
 */
describe('EventService.createEventSchedule — endDate/eventEndTime sync', () => {
  let service: EventService;
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventService(new EventEmitter());
    sandbox.stub(EventScheduleEntity.prototype, 'save').resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should set endDate to eventEndTime for non-recurring schedules', async () => {
    const eventId = uuidv4();
    const schedule = await service.createEventSchedule(eventId, {
      start: '2026-04-10T10:00:00',
      eventEndTime: '2026-04-10T12:00:00',
    });

    expect(schedule.endDate).not.toBeNull();
    expect(schedule.endDate!.toISO()).toBe(schedule.eventEndTime!.toISO());
  });

  it('should not override endDate for recurring schedules', async () => {
    const eventId = uuidv4();
    const schedule = await service.createEventSchedule(eventId, {
      start: '2026-04-10T10:00:00',
      end: '2026-06-10T10:00:00',
      eventEndTime: '2026-04-10T12:00:00',
      frequency: 'weekly',
      interval: 1,
    });

    // endDate should remain the recurrence end, not eventEndTime
    expect(schedule.endDate!.toISO()).not.toBe(schedule.eventEndTime!.toISO());
    expect(schedule.endDate!.toISO()).toBe(
      DateTime.fromISO('2026-06-10T10:00:00').toISO(),
    );
  });

  it('should not set endDate when eventEndTime is absent', async () => {
    const eventId = uuidv4();
    const schedule = await service.createEventSchedule(eventId, {
      start: '2026-04-10T10:00:00',
    });

    expect(schedule.endDate).toBeNull();
  });
});

describe('EventService.createEventSchedules', () => {
  let service: EventService;
  let sandbox: sinon.SinonSandbox;
  let bulkCreate: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventService(new EventEmitter());
    bulkCreate = sandbox.stub(EventScheduleEntity, 'bulkCreate').resolves([]);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('writes every schedule in one call, converted as a single one is, and returns them in order', async () => {
    const eventId = uuidv4();
    const sentId = uuidv4();
    const written = await service.createEventSchedules(eventId, [
      { id: sentId, start: '2026-04-11T10:00:00Z', eventEndTime: '2026-04-11T12:00:00Z', timezone: 'UTC' },
      { start: '2026-04-10T10:00:00Z', end: '2026-06-10T10:00:00Z', eventEndTime: '2026-04-10T12:00:00Z', timezone: 'UTC', frequency: 'weekly', interval: 1 },
    ]);

    expect(written.map(s => s.startDate!.day)).toEqual([11, 10]);
    expect(written.map(s => s.endDate!.toUTC().toISO())).toEqual(['2026-04-11T12:00:00.000Z', '2026-06-10T10:00:00.000Z']);
    expect(written[0].id).not.toBe(sentId);

    expect(bulkCreate.callCount).toBe(1);
    const rows = bulkCreate.firstCall.args[0];
    expect(rows.map((r: EventScheduleEntity) => [r.id, r.event_id])).toEqual(written.map(s => [s.id, eventId]));
    expect(rows[0].end_date).toEqual(new Date('2026-04-11T12:00:00Z'));
  });

  it('writes in the transaction it is given', async () => {
    const tx = { id: 'tx' } as unknown as Transaction;
    await service.createEventSchedules(uuidv4(), [{ start: '2026-04-11T10:00:00Z' }], tx);
    expect(bulkCreate.firstCall.args[1].transaction).toBe(tx);
  });

  it('runs the model\'s checks, as a single save does, before any statement', async () => {
    bulkCreate.restore();
    const query = sandbox.stub(db, 'query').rejects(new Error('a statement was sent'));
    sandbox.stub(EventScheduleEntity, 'fromModel').callsFake(() =>
      EventScheduleEntity.build({ id: uuidv4(), hide_from_public: null }));

    await expect(service.createEventSchedules(uuidv4(), [{ start: '2026-04-11T10:00:00Z' }]))
      .rejects.toMatchObject({ name: 'AggregateError' });
    expect(query.called).toBe(false);
  });

  it('writes nothing for an empty list', async () => {
    expect(await service.createEventSchedules(uuidv4(), [])).toEqual([]);
    expect(bulkCreate.called).toBe(false);
  });
});


/**
 * Tests for EventInstanceService.listUpcomingOccurrences.
 *
 * The method is pure in the sense that it only reads from the event's
 * in-memory schedules and expands the RRuleSet — no DB access is required.
 * Fixtures are built as CalendarEventSchedule instances attached to a
 * CalendarEvent so the tests stay strictly unit-tier.
 */
describe('EventInstanceService.listUpcomingOccurrences', () => {
  let service: EventInstanceService;

  function makeSchedule(opts: {
    id?: string;
    startDate: DateTime;
    endDate?: DateTime | null;
    frequency?: EventFrequency | null;
    interval?: number;
    count?: number;
    byDay?: string[];
    isExclusion?: boolean;
    hideFromPublic?: boolean;
  }): CalendarEventSchedule {
    const schedule = new CalendarEventSchedule(
      opts.id ?? uuidv4(),
      opts.startDate,
      opts.endDate ?? undefined,
    );
    schedule.frequency = opts.frequency ?? null;
    schedule.interval = opts.interval ?? 0;
    schedule.count = opts.count ?? 0;
    schedule.byDay = opts.byDay ?? [];
    schedule.isExclusion = opts.isExclusion ?? false;
    schedule.hideFromPublic = opts.hideFromPublic ?? true;
    return schedule;
  }

  function buildWeeklyEvent(opts: {
    startIso: string;
    byDay?: string[];
    count?: number;
  }): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = [
      makeSchedule({
        startDate: DateTime.fromISO(opts.startIso, { zone: 'utc' }),
        frequency: EventFrequency.WEEKLY,
        interval: 1,
        byDay: opts.byDay ?? [],
        count: opts.count ?? 0,
      }),
    ];
    return event;
  }

  function buildMonthlyEvent(opts: {
    startIso: string;
    count?: number;
  }): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = [
      makeSchedule({
        startDate: DateTime.fromISO(opts.startIso, { zone: 'utc' }),
        frequency: EventFrequency.MONTHLY,
        interval: 1,
        count: opts.count ?? 0,
      }),
    ];
    return event;
  }

  function buildYearlyEvent(opts: {
    startIso: string;
    count?: number;
  }): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = [
      makeSchedule({
        startDate: DateTime.fromISO(opts.startIso, { zone: 'utc' }),
        frequency: EventFrequency.YEARLY,
        interval: 1,
        count: opts.count ?? 0,
      }),
    ];
    return event;
  }

  beforeEach(() => {
    service = new EventInstanceService(new EventEmitter());
  });

  it('returns the next N occurrences for a weekly event starting at afterDate', async () => {
    const event = buildWeeklyEvent({
      startIso: '2026-05-04T10:00:00Z',
      byDay: ['MO'],
    });

    const after = DateTime.fromISO('2026-05-04T00:00:00Z', { zone: 'utc' });
    const result = await service.listUpcomingOccurrences(event, after, 5);

    expect(result.occurrences).toHaveLength(5);
    expect(result.occurrences[0].start.toISO()).toBe('2026-05-04T10:00:00.000Z');
    expect(result.occurrences[4].start.toISO()).toBe('2026-06-01T10:00:00.000Z');
    expect(result.occurrences.every(o => o.state === 'active')).toBe(true);
    expect(result.occurrences.every(o => o.scheduleId === null)).toBe(true);
    expect(result.hasMore).toBe(true);
  });

  it('returns the next N occurrences for a monthly event', async () => {
    const event = buildMonthlyEvent({ startIso: '2026-05-15T09:00:00Z' });

    const after = DateTime.fromISO('2026-05-01T00:00:00Z', { zone: 'utc' });
    const result = await service.listUpcomingOccurrences(event, after, 3);

    expect(result.occurrences).toHaveLength(3);
    expect(result.occurrences[0].start.toISO()).toBe('2026-05-15T09:00:00.000Z');
    expect(result.occurrences[1].start.toISO()).toBe('2026-06-15T09:00:00.000Z');
    expect(result.occurrences[2].start.toISO()).toBe('2026-07-15T09:00:00.000Z');
    expect(result.hasMore).toBe(true);
  });

  it('returns the next N occurrences for a yearly event', async () => {
    const event = buildYearlyEvent({ startIso: '2026-07-04T12:00:00Z' });

    const after = DateTime.fromISO('2026-01-01T00:00:00Z', { zone: 'utc' });
    const result = await service.listUpcomingOccurrences(event, after, 3);

    expect(result.occurrences).toHaveLength(3);
    expect(result.occurrences[0].start.toISO()).toBe('2026-07-04T12:00:00.000Z');
    expect(result.occurrences[1].start.toISO()).toBe('2027-07-04T12:00:00.000Z');
    expect(result.occurrences[2].start.toISO()).toBe('2028-07-04T12:00:00.000Z');
    expect(result.hasMore).toBe(true);
  });

  it('honors afterDate cursor by excluding occurrences at or before afterDate', async () => {
    const event = buildWeeklyEvent({
      startIso: '2026-05-04T10:00:00Z',
      byDay: ['MO'],
    });

    // afterDate = second occurrence's start. Result must start strictly after.
    const after = DateTime.fromISO('2026-05-11T10:00:00Z', { zone: 'utc' });
    const result = await service.listUpcomingOccurrences(event, after, 3);

    expect(result.occurrences[0].start.toISO()).toBe('2026-05-18T10:00:00.000Z');
  });

  it('returns hasMore=false for a bounded recurrence whose count < limit', async () => {
    const event = buildWeeklyEvent({
      startIso: '2026-05-04T10:00:00Z',
      byDay: ['MO'],
      count: 3,
    });

    const after = DateTime.fromISO('2026-05-03T00:00:00Z', { zone: 'utc' });
    const result = await service.listUpcomingOccurrences(event, after, 10);

    expect(result.occurrences).toHaveLength(3);
    expect(result.hasMore).toBe(false);
  });

  it('tags a shown-cancellation occurrence with state=cancelled-shown and its scheduleId', async () => {
    const event = buildWeeklyEvent({
      startIso: '2026-05-04T10:00:00Z',
      byDay: ['MO'],
    });
    // Add a shown exclusion for the second occurrence (2026-05-11T10:00Z).
    event.schedules.push(makeSchedule({
      id: 'shown-excl-id-0000',
      startDate: DateTime.fromISO('2026-05-11T10:00:00Z', { zone: 'utc' }),
      isExclusion: true,
      hideFromPublic: false,
    }));

    const after = DateTime.fromISO('2026-05-03T00:00:00Z', { zone: 'utc' });
    const result = await service.listUpcomingOccurrences(event, after, 3);

    const target = result.occurrences.find(o => o.start.toISO() === '2026-05-11T10:00:00.000Z');
    expect(target?.state).toBe('cancelled-shown');
    expect(target?.scheduleId).toBe('shown-excl-id-0000');
  });

  it('surfaces a hidden-cancellation date with state=hidden even though rrule suppresses it', async () => {
    const event = buildWeeklyEvent({
      startIso: '2026-05-04T10:00:00Z',
      byDay: ['MO'],
    });
    event.schedules.push(makeSchedule({
      id: 'hidden-excl-id-000',
      startDate: DateTime.fromISO('2026-05-11T10:00:00Z', { zone: 'utc' }),
      isExclusion: true,
      hideFromPublic: true,
    }));

    const after = DateTime.fromISO('2026-05-03T00:00:00Z', { zone: 'utc' });
    const result = await service.listUpcomingOccurrences(event, after, 3);

    const target = result.occurrences.find(o => o.start.toISO() === '2026-05-11T10:00:00.000Z');
    expect(target?.state).toBe('hidden');
    expect(target?.scheduleId).toBe('hidden-excl-id-000');
  });

  it('sets hasMore=true when hidden exclusions push returned count below limit but more occurrences exist', async () => {
    // Weekly bounded at count=4. Two of those get hidden exclusions.
    // With limit=2, we expect: 2 active + 2 hidden = 4 merged; hasMore=true
    // because merged.length > limit even though RRule itself exhausted.
    const event = buildWeeklyEvent({
      startIso: '2026-05-04T10:00:00Z',
      byDay: ['MO'],
      count: 4,
    });
    // Hide 3rd (2026-05-18) and 4th (2026-05-25) occurrences.
    event.schedules.push(makeSchedule({
      id: 'hidden-a',
      startDate: DateTime.fromISO('2026-05-18T10:00:00Z', { zone: 'utc' }),
      isExclusion: true,
      hideFromPublic: true,
    }));
    event.schedules.push(makeSchedule({
      id: 'hidden-b',
      startDate: DateTime.fromISO('2026-05-25T10:00:00Z', { zone: 'utc' }),
      isExclusion: true,
      hideFromPublic: true,
    }));

    const after = DateTime.fromISO('2026-05-03T00:00:00Z', { zone: 'utc' });
    const result = await service.listUpcomingOccurrences(event, after, 2);

    // Window of 2 returns the first 2 merged entries (both active).
    expect(result.occurrences).toHaveLength(2);
    expect(result.occurrences[0].state).toBe('active');
    expect(result.occurrences[1].state).toBe('active');
    // hasMore is true because 2 hidden exclusions fell outside the first `limit` slots.
    expect(result.hasMore).toBe(true);
  });
});

/**
 * Tests for EventInstanceService.findSameDayOccurrence: the occurrence an
 * outdated dated link is sent to after the owner moves an event's time.
 * Pure over the event's in-memory schedules, like listUpcomingOccurrences.
 */
describe('EventInstanceService.findSameDayOccurrence', () => {
  const CHICAGO = 'America/Chicago';
  let service: EventInstanceService;

  function schedule(startIso: string, opts: {
    frequency?: EventFrequency;
    isExclusion?: boolean;
    hideFromPublic?: boolean;
  } = {}): CalendarEventSchedule {
    const s = new CalendarEventSchedule(uuidv4(), DateTime.fromISO(startIso, { zone: CHICAGO }));
    s.frequency = opts.frequency ?? null;
    s.interval = opts.frequency ? 1 : 0;
    s.count = 0;
    s.byDay = [];
    s.isExclusion = opts.isExclusion ?? false;
    s.hideFromPublic = opts.hideFromPublic ?? true;
    return s;
  }

  function eventWith(...schedules: CalendarEventSchedule[]): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = schedules;
    return event;
  }

  async function sameDay(event: CalendarEvent, probeIso: string): Promise<string | null> {
    const found = await service.findSameDayOccurrence(event, DateTime.fromISO(probeIso, { zone: 'utc' }));
    return found?.toISO() ?? null;
  }

  beforeEach(() => {
    service = new EventInstanceService(new EventEmitter());
  });

  it('finds a weekly series\' new time on the day an old link named', async () => {
    // The series moved from Saturdays 18:00 to 10:30; the old link named 18:00.
    const event = eventWith(schedule('2026-11-07T10:30:00', { frequency: EventFrequency.WEEKLY }));

    expect(await sameDay(event, '2026-11-15T00:00:00Z')).toBe('2026-11-14T16:30:00.000Z');
  });

  it('finds a single date moved within its day', async () => {
    const event = eventWith(schedule('2026-11-14T10:30:00'));

    expect(await sameDay(event, '2026-11-15T00:00:00Z')).toBe('2026-11-14T16:30:00.000Z');
  });

  it('takes the day in the event\'s zone, not UTC', async () => {
    // 19:00 Chicago is 01:00 UTC the next day; the old 17:00 link is still
    // Saturday 14 November in UTC, so a UTC day would find nothing.
    const event = eventWith(schedule('2026-11-07T19:00:00', { frequency: EventFrequency.WEEKLY }));

    expect(await sameDay(event, '2026-11-14T23:00:00Z')).toBe('2026-11-15T01:00:00.000Z');
  });

  it('is null when the day holds two occurrences', async () => {
    const event = eventWith(
      schedule('2026-11-14T10:30:00'),
      schedule('2026-11-14T15:00:00'),
    );

    expect(await sameDay(event, '2026-11-15T00:00:00Z')).toBeNull();
  });

  it('is null when the day holds no occurrence', async () => {
    const event = eventWith(schedule('2026-11-07T10:30:00', { frequency: EventFrequency.WEEKLY }));

    expect(await sameDay(event, '2026-11-12T00:00:00Z')).toBeNull();
  });

  it('does not count a hidden cancellation as an occurrence', async () => {
    const event = eventWith(
      schedule('2026-11-07T10:30:00', { frequency: EventFrequency.WEEKLY }),
      schedule('2026-11-14T10:30:00', { isExclusion: true, hideFromPublic: true }),
    );

    expect(await sameDay(event, '2026-11-15T00:00:00Z')).toBeNull();
  });

  it('still finds an occurrence whose cancellation is shown', async () => {
    const event = eventWith(
      schedule('2026-11-07T10:30:00', { frequency: EventFrequency.WEEKLY }),
      schedule('2026-11-14T10:30:00', { isExclusion: true, hideFromPublic: false }),
    );

    expect(await sameDay(event, '2026-11-15T00:00:00Z')).toBe('2026-11-14T16:30:00.000Z');
  });

  it('is null for a probe past the horizon on an unbounded series', async () => {
    const event = eventWith(schedule('2026-11-07T10:30:00', { frequency: EventFrequency.DAILY }));
    const farFuture = DateTime.utc().plus({ years: 5 }).toISO()!;

    expect(await sameDay(event, farFuture)).toBeNull();
  });
});

/**
 * Tests for EventInstanceService.hasEnded: whether every occurrence of an
 * event is over, which keeps auto-repost from reposting history. Pure over
 * the event's in-memory schedules.
 */
describe('EventInstanceService.hasEnded', () => {
  const CHICAGO = 'America/Chicago';
  const NOW = DateTime.fromISO('2026-11-10T12:00:00', { zone: CHICAGO });
  let service: EventInstanceService;

  function schedule(startIso: string, opts: {
    durationHours?: number;
    frequency?: EventFrequency;
    seriesEndIso?: string;
    isExclusion?: boolean;
    hideFromPublic?: boolean;
  } = {}): CalendarEventSchedule {
    const start = DateTime.fromISO(startIso, { zone: CHICAGO });
    const s = new CalendarEventSchedule(uuidv4(), start);
    s.eventEndTime = opts.durationHours ? start.plus({ hours: opts.durationHours }) : null;
    s.endDate = opts.seriesEndIso ? DateTime.fromISO(opts.seriesEndIso, { zone: CHICAGO }) : null;
    s.frequency = opts.frequency ?? null;
    s.interval = opts.frequency ? 1 : 0;
    s.count = 0;
    s.byDay = [];
    s.isExclusion = opts.isExclusion ?? false;
    s.hideFromPublic = opts.hideFromPublic ?? true;
    return s;
  }

  function eventWith(...schedules: CalendarEventSchedule[]): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = schedules;
    return event;
  }

  beforeEach(() => {
    service = new EventInstanceService(new EventEmitter());
  });

  it('has ended when its only date is past', () => {
    expect(service.hasEnded(eventWith(schedule('2026-09-10T18:00:00', { durationHours: 2 })), NOW)).toBe(true);
  });

  it('has not ended when its only date is ahead', () => {
    expect(service.hasEnded(eventWith(schedule('2027-01-10T18:00:00', { durationHours: 2 })), NOW)).toBe(false);
  });

  it('has not ended while its occurrence is in progress', () => {
    expect(service.hasEnded(eventWith(schedule('2026-11-10T11:00:00', { durationHours: 2 })), NOW)).toBe(false);
  });

  it('has ended once an occurrence with no end time has started', () => {
    expect(service.hasEnded(eventWith(schedule('2026-11-10T11:59:00')), NOW)).toBe(true);
  });

  it('has not ended when a series that began in the past has dates ahead', () => {
    const event = eventWith(schedule('2026-10-01T18:00:00', { durationHours: 2, frequency: EventFrequency.WEEKLY }));

    expect(service.hasEnded(event, NOW)).toBe(false);
  });

  it('has ended when a series\' last date is past', () => {
    const event = eventWith(schedule('2026-09-01T18:00:00', {
      durationHours: 2,
      frequency: EventFrequency.WEEKLY,
      seriesEndIso: '2026-10-01T23:59:00',
    }));

    expect(service.hasEnded(event, NOW)).toBe(true);
  });

  it('has ended when its only future date is a hidden cancellation', () => {
    const event = eventWith(
      // Mondays 2, 9 and 16 November; NOW is Tuesday 10 November.
      schedule('2026-11-02T18:00:00', { durationHours: 2, frequency: EventFrequency.WEEKLY, seriesEndIso: '2026-11-16T23:59:00' }),
      schedule('2026-11-16T18:00:00', { isExclusion: true, hideFromPublic: true }),
    );

    expect(service.hasEnded(event, NOW)).toBe(true);
  });

  it('has not ended when it has no dated schedule to place it in time', () => {
    expect(service.hasEnded(eventWith(), NOW)).toBe(false);
  });

  it('answers within a bound when a hidden rule cancels every date of an open-ended series', () => {
    // A peer can send a daily rule with no end and a hidden cancellation with
    // the same rule; an unbounded walk for the next date would reach 9999.
    const event = eventWith(
      schedule('2020-01-01T18:00:00', { durationHours: 2, frequency: EventFrequency.DAILY }),
      schedule('2020-01-01T18:00:00', { frequency: EventFrequency.DAILY, isExclusion: true, hideFromPublic: true }),
    );

    const started = Date.now();
    expect(service.hasEnded(event, NOW)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('has ended when its next date is beyond the two-year lookahead', () => {
    // Every five years: the next date after 2025 is in 2030.
    const event = eventWith(schedule('2025-06-01T18:00:00', { durationHours: 2, frequency: EventFrequency.YEARLY }));
    event.schedules[0].interval = 5;

    expect(service.hasEnded(event, NOW)).toBe(true);
  });
});

/**
 * Tests for EventInstanceService.cancelOccurrenceByDate and
 * .restoreOccurrenceByDate.
 *
 * These tests stub the database-facing surface (EventEntity.findByPk,
 * EventScheduleEntity.findOne, prototype save/destroy) so the service's
 * authorization, idempotency, rrule-match validation, and bus-emit logic
 * can be exercised without a live database connection.
 *
 * Write-side DB-backed integration coverage for these methods is exercised
 * via the existing cancel-instance API integration tests (which ultimately
 * call through to the same writeExclusionRow / deleteExclusionRow helpers).
 */
describe('EventInstanceService.cancelOccurrenceByDate / restoreOccurrenceByDate', () => {
  let service: EventInstanceService;
  let eventBus: EventEmitter;
  let sandbox: sinon.SinonSandbox;
  let getEventByIdStub: sinon.SinonStub;
  let storedEvent: CalendarEvent;

  const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555';
  const EVENT_ID = '66666666-6666-4666-8666-666666666666';
  const CALENDAR_ID = '77777777-7777-4777-8777-777777777777';

  // A weekly (Monday) recurring schedule starting 2026-05-04T10:00:00Z.
  const SCHEDULE_START = DateTime.fromISO('2026-05-04T10:00:00Z', { zone: 'utc' });
  // Second Monday — falls on the rrule.
  const MATCHING_START = DateTime.fromISO('2026-05-11T10:00:00Z', { zone: 'utc' });
  // Thursday — does NOT fall on the Mondays-only rrule.
  const NON_MATCHING_START = DateTime.fromISO('2026-05-14T10:00:00Z', { zone: 'utc' });

  function makeAccount(): Account {
    return new Account(ACCOUNT_ID, 'editor', 'editor@example.com');
  }

  function makeCalendar(): Calendar {
    return new Calendar(CALENDAR_ID, 'test-calendar');
  }

  /**
   * Builds an EventEntity with a weekly Monday schedule eager-loaded.
   * The schedule entity is attached via setDataValue so the service's
   * `eventEntity.getDataValue('schedules')` call returns it as if it
   * were loaded by Sequelize's `include: [EventScheduleEntity]`.
   */
  function stubEventWithWeeklyMondaySchedule(): EventEntity {
    const eventEntity = EventEntity.build({
      id: EVENT_ID,
      calendar_id: CALENDAR_ID,
    });
    const scheduleEntity = EventScheduleEntity.build({
      id: uuidv4(),
      event_id: EVENT_ID,
      timezone: 'UTC',
      start_date: SCHEDULE_START.toJSDate(),
      end_date: null,
      event_end_time: null,
      frequency: EventFrequency.WEEKLY,
      interval: 1,
      count: 0,
      by_day: 'MO',
      is_exclusion: false,
      hide_from_public: false,
    });
    eventEntity.setDataValue('schedules', [scheduleEntity] as any);
    return eventEntity;
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    service = new EventInstanceService(eventBus);

    // Default stubs — individual tests override as needed.
    sandbox.stub(service['calendarService'], 'getCalendar').resolves(makeCalendar());
    sandbox.stub(service['calendarService'], 'editableCalendarsForUser').resolves([makeCalendar()]);

    // The event as it stands after the write, which is the one to emit.
    storedEvent = new CalendarEvent(EVENT_ID);
    getEventByIdStub = sandbox.stub(service['eventService'], 'getEventById').resolves(storedEvent);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('cancelOccurrenceByDate', () => {
    it('creates a new exclusion row when the date matches an rrule occurrence and emits eventInstanceCancelled', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      sandbox.stub(EventScheduleEntity, 'findOne').resolves(null);
      const saveStub = sandbox.stub(EventScheduleEntity.prototype, 'save').resolves();

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await service.cancelOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START, false);

      expect(saveStub.calledOnce).toBe(true);
      expect(emitSpy.calledWith('eventInstanceCancelled')).toBe(true);
      const payload = emitSpy.getCalls().find(c => c.args[0] === 'eventInstanceCancelled')!.args[1];
      expect(payload.calendar.id).toBe(CALENDAR_ID);
      expect(payload.event.id).toBe(EVENT_ID);
      expect(payload.event).toBe(storedEvent);
      sinon.assert.calledOnceWithExactly(getEventByIdStub, EVENT_ID, CALENDAR_ID);
      sinon.assert.callOrder(saveStub, getEventByIdStub);
      expect(payload).not.toHaveProperty('instanceId');
      expect(payload.hideFromPublic).toBe(false);
    });

    it('throws InvalidOccurrenceDateError when the date does not match the rrule', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      const findOneStub = sandbox.stub(EventScheduleEntity, 'findOne').resolves(null);
      const saveStub = sandbox.stub(EventScheduleEntity.prototype, 'save').resolves();

      await expect(
        service.cancelOccurrenceByDate(makeAccount(), EVENT_ID, NON_MATCHING_START, false),
      ).rejects.toMatchObject({ name: 'InvalidOccurrenceDateError' });

      // Nothing should have been written when validation fails.
      expect(findOneStub.called).toBe(false);
      expect(saveStub.called).toBe(false);
    });

    it('throws EventNotFoundError when the event does not exist', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(null);

      await expect(
        service.cancelOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START, false),
      ).rejects.toMatchObject({ name: 'EventNotFoundError' });
    });

    it('throws InsufficientCalendarPermissionsError for non-editor accounts', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      (service['calendarService'].editableCalendarsForUser as sinon.SinonStub).resolves([]);

      await expect(
        service.cancelOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START, false),
      ).rejects.toMatchObject({ name: 'InsufficientCalendarPermissionsError' });
    });

    it('is idempotent when cancelling the same date with the same mode', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      const existing = EventScheduleEntity.build({
        id: uuidv4(),
        event_id: EVENT_ID,
        start_date: MATCHING_START.toJSDate(),
        is_exclusion: true,
        hide_from_public: false,
      });
      sandbox.stub(EventScheduleEntity, 'findOne').resolves(existing);
      const saveStub = sandbox.stub(EventScheduleEntity.prototype, 'save').resolves();

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await service.cancelOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START, false);

      // Same row, same mode → no save, no second read, no emit.
      expect(saveStub.called).toBe(false);
      expect(getEventByIdStub.called).toBe(false);
      expect(emitSpy.calledWith('eventInstanceCancelled')).toBe(false);
    });

    it('flips hide_from_public in place when re-cancelled in a different mode', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      const existing = EventScheduleEntity.build({
        id: uuidv4(),
        event_id: EVENT_ID,
        start_date: MATCHING_START.toJSDate(),
        is_exclusion: true,
        hide_from_public: false,
      });
      sandbox.stub(EventScheduleEntity, 'findOne').resolves(existing);
      const saveStub = sandbox.stub(EventScheduleEntity.prototype, 'save').resolves();

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await service.cancelOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START, true);

      expect(existing.hide_from_public).toBe(true);
      expect(saveStub.calledOnce).toBe(true);
      const payload = emitSpy.getCalls().find(c => c.args[0] === 'eventInstanceCancelled')!.args[1];
      expect(payload.hideFromPublic).toBe(true);
    });
  });

  describe('restoreOccurrenceByDate', () => {
    it('deletes the exclusion row for the date when one exists and emits eventInstanceRestored', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      const existing = EventScheduleEntity.build({
        id: uuidv4(),
        event_id: EVENT_ID,
        start_date: MATCHING_START.toJSDate(),
        is_exclusion: true,
        hide_from_public: true,
      });
      sandbox.stub(EventScheduleEntity, 'findOne').resolves(existing);
      const destroyStub = sandbox.stub(EventScheduleEntity.prototype, 'destroy').resolves();

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await service.restoreOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START);

      expect(destroyStub.calledOnce).toBe(true);
      expect(emitSpy.calledWith('eventInstanceRestored')).toBe(true);
      const payload = emitSpy.getCalls().find(c => c.args[0] === 'eventInstanceRestored')!.args[1];
      expect(payload.calendar.id).toBe(CALENDAR_ID);
      expect(payload.event.id).toBe(EVENT_ID);
      expect(payload.event).toBe(storedEvent);
      sinon.assert.calledOnceWithExactly(getEventByIdStub, EVENT_ID, CALENDAR_ID);
      sinon.assert.callOrder(destroyStub, getEventByIdStub);
      expect(payload).not.toHaveProperty('instanceId');
    });

    it('is a silent no-op when no exclusion row exists for the date', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      sandbox.stub(EventScheduleEntity, 'findOne').resolves(null);
      const destroyStub = sandbox.stub(EventScheduleEntity.prototype, 'destroy').resolves();

      const emitSpy = sandbox.spy(eventBus, 'emit');

      await expect(
        service.restoreOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START),
      ).resolves.not.toThrow();

      // No row → no destroy, no second read, and no bus emit (documented restore-only-on-change).
      expect(destroyStub.called).toBe(false);
      expect(getEventByIdStub.called).toBe(false);
      expect(emitSpy.calledWith('eventInstanceRestored')).toBe(false);
    });

    it('does not validate rrule match for restore (accepts any date — documented asymmetry)', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      sandbox.stub(EventScheduleEntity, 'findOne').resolves(null);
      sandbox.stub(EventScheduleEntity.prototype, 'destroy').resolves();

      // A Thursday start — not produced by the Mondays-only rrule. Cancel
      // would throw InvalidOccurrenceDateError here; restore must not.
      await expect(
        service.restoreOccurrenceByDate(makeAccount(), EVENT_ID, NON_MATCHING_START),
      ).resolves.not.toThrow();
    });

    it('throws InsufficientCalendarPermissionsError for non-editor accounts', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(stubEventWithWeeklyMondaySchedule());
      (service['calendarService'].editableCalendarsForUser as sinon.SinonStub).resolves([]);

      await expect(
        service.restoreOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START),
      ).rejects.toMatchObject({ name: 'InsufficientCalendarPermissionsError' });
    });

    it('throws EventNotFoundError when the event does not exist', async () => {
      sandbox.stub(EventEntity, 'findByPk').resolves(null);

      await expect(
        service.restoreOccurrenceByDate(makeAccount(), EVENT_ID, MATCHING_START),
      ).rejects.toMatchObject({ name: 'EventNotFoundError' });
    });
  });
});

/**
 * Tests for EventInstanceService.findOrMaterializeInstanceWithDetails.
 *
 * The method composes: a cache-hit fast path on EventInstanceEntity, a slow
 * path that loads the event, validates against the RRuleSet, enforces a
 * pre-flight horizon guard and a per-event materialization cap, handles
 * shown/hidden exclusions, and protects against concurrent-miss races via a
 * unique-constraint catch.
 *
 * These tests stub the Sequelize static calls and the private hydration
 * helper so the branching logic is exercised without a live database. The
 * end-to-end race-loser path is covered by the public-API integration suite
 * (Task 5 in the plan) — a unit stub can only test the mock.
 */
describe('EventInstanceService.findOrMaterializeInstanceWithDetails', () => {
  let service: EventInstanceService;
  let sandbox: sinon.SinonSandbox;

  const EVENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const CALENDAR_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const INSTANCE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  // Weekly Monday schedule anchored at a Monday.
  const SCHEDULE_START = DateTime.fromISO('2026-05-04T10:00:00Z', { zone: 'utc' });
  // Second Monday — matches the rrule.
  const MATCHING_START = DateTime.fromISO('2026-05-11T10:00:00Z', { zone: 'utc' });
  // Thursday same week — NOT on a Monday, will not match.
  const NON_MATCHING_START = DateTime.fromISO('2026-05-14T10:00:00Z', { zone: 'utc' });

  /**
   * Build an EventEntity with a weekly-Monday schedule eager-loaded.
   * Mirrors stubEventWithWeeklyMondaySchedule above but lives in this describe
   * block so the find-or-materialize suite is self-contained.
   */
  function buildEventWithWeeklyMondaySchedule(): EventEntity {
    const eventEntity = EventEntity.build({
      id: EVENT_ID,
      calendar_id: CALENDAR_ID,
    });
    const scheduleEntity = EventScheduleEntity.build({
      id: uuidv4(),
      event_id: EVENT_ID,
      timezone: 'UTC',
      start_date: SCHEDULE_START.toJSDate(),
      end_date: null,
      event_end_time: null,
      frequency: EventFrequency.WEEKLY,
      interval: 1,
      count: 0,
      by_day: 'MO',
      is_exclusion: false,
      hide_from_public: false,
    });
    eventEntity.setDataValue('schedules', [scheduleEntity] as any);
    return eventEntity;
  }

  /**
   * Build an EventEntity with a weekly-Monday recurring schedule PLUS a
   * matching shown/hidden exclusion schedule for MATCHING_START.
   */
  function buildEventWithExclusion(hideFromPublic: boolean): EventEntity {
    const eventEntity = EventEntity.build({
      id: EVENT_ID,
      calendar_id: CALENDAR_ID,
    });
    const baseSchedule = EventScheduleEntity.build({
      id: uuidv4(),
      event_id: EVENT_ID,
      timezone: 'UTC',
      start_date: SCHEDULE_START.toJSDate(),
      end_date: null,
      event_end_time: null,
      frequency: EventFrequency.WEEKLY,
      interval: 1,
      count: 0,
      by_day: 'MO',
      is_exclusion: false,
      hide_from_public: false,
    });
    const exclusion = EventScheduleEntity.build({
      id: uuidv4(),
      event_id: EVENT_ID,
      timezone: 'UTC',
      start_date: MATCHING_START.toJSDate(),
      end_date: null,
      event_end_time: null,
      frequency: null,
      interval: 0,
      count: 0,
      by_day: null,
      is_exclusion: true,
      hide_from_public: hideFromPublic,
    });
    eventEntity.setDataValue('schedules', [baseSchedule, exclusion] as any);
    return eventEntity;
  }

  /**
   * Build an EventEntity with an unbounded DAILY recurring schedule anchored
   * well in the past. Used by the pre-flight-horizon test to model a schedule
   * that would otherwise produce occurrences decades out.
   */
  function buildUnboundedDailyEvent(dtstart: DateTime): EventEntity {
    const eventEntity = EventEntity.build({
      id: EVENT_ID,
      calendar_id: CALENDAR_ID,
    });
    const schedule = EventScheduleEntity.build({
      id: uuidv4(),
      event_id: EVENT_ID,
      timezone: 'UTC',
      start_date: dtstart.toJSDate(),
      end_date: null,
      event_end_time: null,
      frequency: EventFrequency.DAILY,
      interval: 1,
      count: 0,
      by_day: null,
      is_exclusion: false,
      hide_from_public: false,
    });
    eventEntity.setDataValue('schedules', [schedule] as any);
    return eventEntity;
  }

  /**
   * Build a pre-existing instance entity eager-loaded with the event for use
   * on the cache-hit path.
   */
  function buildCachedInstanceEntity(eventEntity: EventEntity, start: DateTime): EventInstanceEntity {
    const instance = EventInstanceEntity.build({
      id: INSTANCE_ID,
      event_id: EVENT_ID,
      calendar_id: CALENDAR_ID,
      start_time: start.toJSDate(),
      end_time: null,
    });
    (instance as any).event = eventEntity;
    return instance;
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventInstanceService(new EventEmitter());
    service.setConfigurationInterface(settingsWithInstanceMonths('6'));

    // Neutralize cross-domain side-effects. These paths are covered by the
    // getEventInstanceWithDetails tests elsewhere; here we want to exercise
    // only the find-or-materialize branching logic.
    sandbox.stub(service['categoryService'], 'getEventCategories').resolves([]);
    sandbox.stub(eventInstanceInternals(service), 'fetchRemoteSourceActorMap').resolves(new Map());
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('returns the hydrated existing row when one already matches (event_id, start_time)', async () => {
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    const cached = buildCachedInstanceEntity(eventEntity, MATCHING_START);
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(cached);

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(result).not.toBeNull();
    expect(result!.id).toBe(INSTANCE_ID);
    expect(result!.start.toMillis()).toBe(MATCHING_START.toMillis());
  });

  it('forwards an explicit displayCalendarId to getEventCategories so reposted events resolve display-calendar mappings', async () => {
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    const cached = buildCachedInstanceEntity(eventEntity, MATCHING_START);
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(cached);

    // Replace the no-arg stub with one we can inspect — the row's calendar_id
    // is the originating calendar but the caller passes a different display
    // calendar id (the repost target). The override must win.
    (service['categoryService'].getEventCategories as sinon.SinonStub).restore();
    const categoryStub = sandbox.stub(service['categoryService'], 'getEventCategories').resolves([]);

    await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START, 'display-cal-id');

    expect(categoryStub.calledOnce).toBe(true);
    const [, calendarIdArg] = categoryStub.firstCall.args;
    expect(calendarIdArg).toBe('display-cal-id');
  });

  it('falls back to the row calendar_id when no displayCalendarId override is provided', async () => {
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    const cached = buildCachedInstanceEntity(eventEntity, MATCHING_START);
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(cached);

    (service['categoryService'].getEventCategories as sinon.SinonStub).restore();
    const categoryStub = sandbox.stub(service['categoryService'], 'getEventCategories').resolves([]);

    await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(categoryStub.calledOnce).toBe(true);
    const [, calendarIdArg] = categoryStub.firstCall.args;
    expect(calendarIdArg).toBe(CALENDAR_ID);
  });

  it('short-circuits RRule validation on cache hit', async () => {
    // Even if the current schedule would reject the date, a pre-existing row
    // is authoritative: the RRule-check must not be invoked on the cache-hit
    // path.
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    const cached = buildCachedInstanceEntity(eventEntity, MATCHING_START);
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(cached);
    const assertStub = sandbox.stub(eventInstanceInternals(service), 'assertDateMatchesOccurrence')
      .throws(new Error('RRule should not be called on cache hit'));

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(result).not.toBeNull();
    expect(result!.id).toBe(INSTANCE_ID);
    expect(assertStub.called).toBe(false);
  });

  it('materializes and persists a new row on cache miss when the date matches the RRuleSet', async () => {
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    const findOneStub = sandbox.stub(EventInstanceEntity, 'findOne');
    // First call: cache miss. Second call: post-save re-fetch.
    findOneStub.onFirstCall().resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    sandbox.stub(EventInstanceEntity, 'count').resolves(0);
    const saveStub = sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();
    const postSaveRow = buildCachedInstanceEntity(eventEntity, MATCHING_START);
    findOneStub.onSecondCall().resolves(postSaveRow);

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(saveStub.calledOnce).toBe(true);
    expect(result).not.toBeNull();
    expect(result!.start.toMillis()).toBe(MATCHING_START.toMillis());
  });

  it('returns null when the start time does not match any occurrence', async () => {
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    const countStub = sandbox.stub(EventInstanceEntity, 'count').resolves(0);
    const saveStub = sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();

    const result = await service.findOrMaterializeInstanceWithDetails(
      EVENT_ID,
      NON_MATCHING_START,
    );

    expect(result).toBeNull();
    // Nothing should have been persisted for a non-matching date.
    expect(countStub.called).toBe(false);
    expect(saveStub.called).toBe(false);
  });

  it('returns null when the event does not exist', async () => {
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(null);

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);
    expect(result).toBeNull();
  });

  it('returns null for a hidden-cancelled occurrence (exclusion with hide_from_public=true)', async () => {
    const eventEntity = buildEventWithExclusion(true);
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    const countStub = sandbox.stub(EventInstanceEntity, 'count').resolves(0);
    const saveStub = sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(result).toBeNull();
    // Hidden exclusion must NOT materialize — count/save must not be called.
    expect(countStub.called).toBe(false);
    expect(saveStub.called).toBe(false);
  });

  it('returns a cancelled in-memory instance for a shown-cancelled occurrence without persisting', async () => {
    const eventEntity = buildEventWithExclusion(false);
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    const countStub = sandbox.stub(EventInstanceEntity, 'count').resolves(0);
    const saveStub = sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(result).not.toBeNull();
    expect(result!.isCancelled).toBe(true);
    expect(result!.start.toMillis()).toBe(MATCHING_START.toMillis());
    // Shown cancellation must NOT materialize — count/save must not be called.
    expect(countStub.called).toBe(false);
    expect(saveStub.called).toBe(false);
  });

  it('rejects an unbounded-recurring schedule probed far beyond the horizon (pre-flight guard)', async () => {
    // DAILY schedule with no UNTIL/COUNT starting far in the past. Probing
    // many years in the future is within DateTime representable bounds but
    // beyond the unbounded-preflight horizon, so the guard must fire BEFORE
    // assertDateMatchesOccurrence runs.
    const eventEntity = buildUnboundedDailyEvent(
      DateTime.fromISO('2020-01-01T00:00:00Z', { zone: 'utc' }),
    );
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    const assertStub = sandbox.stub(eventInstanceInternals(service), 'assertDateMatchesOccurrence')
      .throws(new Error('RRule should not be called when pre-flight guard triggers'));
    const saveStub = sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();

    const farFuture = DateTime.utc().plus({ years: 20 });
    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, farFuture);

    expect(result).toBeNull();
    expect(assertStub.called).toBe(false);
    expect(saveStub.called).toBe(false);
  });

  it('lets a probe just outside the unbounded horizon hit the guard, not RRule', async () => {
    // Boundary case: the pre-flight bound is the generation horizon + 12
    // months. With the setting at 6 the horizon is floored at 12, so the
    // bound is 24 months and a probe at 30 must short-circuit at the guard.
    const eventEntity = buildUnboundedDailyEvent(
      DateTime.fromISO('2020-01-01T00:00:00Z', { zone: 'utc' }),
    );
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    const assertStub = sandbox.stub(eventInstanceInternals(service), 'assertDateMatchesOccurrence')
      .throws(new Error('RRule should not be called past horizon'));

    const justOutside = DateTime.utc().plus({ months: 30 }); // > 24 months
    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, justOutside);

    expect(result).toBeNull();
    expect(assertStub.called).toBe(false);
  });

  it.each([
    { setting: '6', inside: 23, outside: 25 },
    { setting: '24', inside: 35, outside: 37 },
  ])('bounds the unbounded pre-flight at horizon + 12 months (setting $setting)', async ({ setting, inside, outside }) => {
    service = new EventInstanceService(new EventEmitter());
    service.setConfigurationInterface(settingsWithInstanceMonths(setting));
    sandbox.stub(service['categoryService'], 'getEventCategories').resolves([]);
    const eventEntity = buildUnboundedDailyEvent(
      DateTime.fromISO('2020-01-01T00:00:00Z', { zone: 'utc' }),
    );
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    // Rejecting the date keeps the probe from materialising; reaching the
    // check at all is what proves the guard let the probe through.
    const assertStub = sandbox.stub(eventInstanceInternals(service), 'assertDateMatchesOccurrence')
      .throws(new InvalidOccurrenceDateError());

    await service.findOrMaterializeInstanceWithDetails(EVENT_ID, DateTime.utc().plus({ months: outside }));
    expect(assertStub.called).toBe(false);

    await service.findOrMaterializeInstanceWithDetails(EVENT_ID, DateTime.utc().plus({ months: inside }));
    expect(assertStub.called).toBe(true);
  });

  it('lets a probe just inside the unbounded horizon reach RRule validation', async () => {
    // Boundary case: a probe inside the 24-month window must NOT be filtered
    // by the pre-flight guard. The RRule-membership step then decides.
    const eventEntity = buildUnboundedDailyEvent(
      DateTime.fromISO('2020-01-01T00:00:00Z', { zone: 'utc' }),
    );
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    // Stub assertDateMatchesOccurrence so we can prove it WAS reached.
    const assertStub = sandbox.stub(eventInstanceInternals(service), 'assertDateMatchesOccurrence')
      .resolves(undefined);
    sandbox.stub(EventInstanceEntity, 'count').resolves(0);
    const saveStub = sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();
    sandbox.stub(EventInstanceEntity, 'findOne')
      .onFirstCall().resolves(null)
      .onSecondCall().resolves(buildCachedInstanceEntity(eventEntity, MATCHING_START));

    const justInside = DateTime.utc().plus({ months: 6 });
    await service.findOrMaterializeInstanceWithDetails(EVENT_ID, justInside);

    // Guard did NOT fire — the RRule check was reached.
    expect(assertStub.called).toBe(true);
    expect(saveStub.called).toBe(true);
  });

  it('refuses to materialize when the event already has MATERIALIZATION_CAP rows', async () => {
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    // Stub count to exactly the documented default cap (1000). Hardcoded
    // rather than read from getMaterializationCap() so a regression in the
    // default value would surface here.
    sandbox.stub(EventInstanceEntity, 'count').resolves(1000);
    const saveStub = sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(result).toBeNull();
    expect(saveStub.called).toBe(false);
  });

  it('returns an instance with end=null when the schedule has no configured event_end_time', async () => {
    // buildEventWithWeeklyMondaySchedule has event_end_time=null — the happy
    // path produces an instance whose end is null.
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    const findOneStub = sandbox.stub(EventInstanceEntity, 'findOne');
    findOneStub.onFirstCall().resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    sandbox.stub(EventInstanceEntity, 'count').resolves(0);
    sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();
    const postSave = buildCachedInstanceEntity(eventEntity, MATCHING_START);
    findOneStub.onSecondCall().resolves(postSave);

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(result).not.toBeNull();
    expect(result!.end).toBeNull();
  });

  it('recovers from SequelizeUniqueConstraintError on concurrent-miss race by re-fetching the winner', async () => {
    // Simulate the racer-loser path: cache miss, event loads, RRule matches,
    // we attempt to save, but the database raises a unique-violation because
    // the concurrent winner inserted the same (event_id, start_time) row
    // first. The catch must swallow the error and re-fetch the row.
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    const findOneStub = sandbox.stub(EventInstanceEntity, 'findOne');
    findOneStub.onFirstCall().resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    sandbox.stub(EventInstanceEntity, 'count').resolves(0);

    const uniqueErr = new Error('duplicate key value violates unique constraint');
    (uniqueErr as any).name = 'SequelizeUniqueConstraintError';
    sandbox.stub(EventInstanceEntity.prototype, 'save').rejects(uniqueErr);

    const winnerRow = buildCachedInstanceEntity(eventEntity, MATCHING_START);
    findOneStub.onSecondCall().resolves(winnerRow);

    const result = await service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START);

    expect(result).not.toBeNull();
    expect(result!.id).toBe(INSTANCE_ID);
  });

  it('re-throws non-unique-violation save errors rather than swallowing them', async () => {
    // Any error from .save() that is NOT a SequelizeUniqueConstraintError
    // must propagate to the caller — we only want to absorb the known race.
    const eventEntity = buildEventWithWeeklyMondaySchedule();
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    sandbox.stub(EventInstanceEntity, 'count').resolves(0);

    const dbErr = new Error('connection refused');
    (dbErr as any).name = 'SequelizeConnectionError';
    sandbox.stub(EventInstanceEntity.prototype, 'save').rejects(dbErr);

    await expect(
      service.findOrMaterializeInstanceWithDetails(EVENT_ID, MATCHING_START),
    ).rejects.toMatchObject({ name: 'SequelizeConnectionError' });
  });
});

/**
 * Tests for the search predicate built by listEventInstancesWithFilters.
 *
 * Guards against regressing the SQL-injection fix from pv-qynz: the search
 * subquery must be a static literal with the user's term bound through
 * `replacements`, never interpolated into SQL. Also asserts the 200-char
 * service-boundary cap that bounds query cost on hostile public input —
 * see security-playbook/database-injection.md and
 * security-playbook/public-api.md.
 */
describe('EventInstanceService.listEventInstancesWithFilters — search predicate safety', () => {
  let service: EventInstanceService;
  let sandbox: sinon.SinonSandbox;
  let testCalendar: Calendar;

  /** The raw SQL of every literal in the instance where's Op.and list. */
  function instanceFilterLiterals(queryOptions: any): any[] {
    const filters = queryOptions.where?.[Op.and];
    return Array.isArray(filters) ? filters : [];
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventInstanceService(new EventEmitter());
    testCalendar = new Calendar('cal-id', 'testcal');

    // Stub the visibility helper to return a non-empty list so the search
    // branch in listEventInstancesWithFilters is exercised.
    sandbox.stub((service as any).eventService, 'listEventIdsForCalendar')
      .resolves(['event-1']);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('orders by start_time then id', async () => {
    const findAllStub = sandbox.stub(EventInstanceEntity, 'findAll').resolves([]);

    await service.listEventInstancesWithFilters(testCalendar, {});

    expect(findAllStub.lastCall.args[0].order).toEqual([['start_time', 'ASC'], ['id', 'ASC']]);
  });

  it('filters by a static EXISTS literal with the search term bound as a replacement', async () => {
    const findAllStub = sandbox.stub(EventInstanceEntity, 'findAll').resolves([]);

    // Hostile input: every metacharacter that previously had to be escaped
    // by hand inside a literal() — single quote, semicolon, comment marker,
    // backslash, and a PostgreSQL escape sequence (E'\\' style).
    const hostile = "'; DROP TABLE event_content; --\\E'\\x27";
    await service.listEventInstancesWithFilters(testCalendar, { search: hostile });

    const queryOptions: any = findAllStub.lastCall.args[0];
    const filters = instanceFilterLiterals(queryOptions);
    expect(filters).toHaveLength(1);
    expect(filters[0]).toBeInstanceOf(Utils.Literal);

    // The literal's SQL is static: it names the :search placeholder and
    // carries none of the user's text.
    const sql: string = filters[0].val;
    expect(sql).toContain('EXISTS');
    expect(sql).toContain(':search');
    expect(sql).not.toContain('DROP TABLE');
    expect(sql).not.toContain(hostile.toLowerCase());

    // The term reaches the database only as a bound replacement, lowercased
    // and sandwiched between % wildcards; its metacharacters survive verbatim
    // because they are bound, not interpolated.
    expect(queryOptions.replacements.search).toBe(`%${hostile.toLowerCase()}%`);

    // The content include is unfiltered: a matching event gets all its text.
    const contentInclude = queryOptions.include[0].include.find(
      (inc: any) => inc.model === EventContentEntity,
    );
    expect(contentInclude).toBeDefined();
    expect(contentInclude.where).toBeUndefined();
    expect(contentInclude.required).toBeUndefined();
  });

  it('caps the search term at 200 characters at the service boundary', async () => {
    const findAllStub = sandbox.stub(EventInstanceEntity, 'findAll').resolves([]);

    // 250-char payload: simulate a public attacker forcing an unbounded LIKE
    // pattern. The cap protects against pathological input regardless of
    // whether a handler-side cap is in place.
    const longSearch = 'a'.repeat(250);
    await service.listEventInstancesWithFilters(testCalendar, { search: longSearch });

    const pattern: string = (findAllStub.lastCall.args[0] as any).replacements.search;
    // Pattern is `%${searchTerm}%` — 200 capped chars + 2 wildcard chars.
    expect(pattern).toHaveLength(202);
    expect(pattern.startsWith('%')).toBe(true);
    expect(pattern.endsWith('%')).toBe(true);
    expect(pattern.slice(1, -1)).toBe('a'.repeat(200));
  });
});

/**
 * DB-backed coverage for EventInstanceService.buildEventInstances.
 *
 * A rebuild upserts the generated rows, then prunes this event's rows at
 * or after `now` that it did not generate (a one-off event's stale past
 * rows too): a recurring event's materialised past occurrences are its
 * history in listings and must survive an edit, and a
 * failed upsert leaves the previous rows in place.
 */
describe('EventInstanceService.buildEventInstances', () => {
  let service: EventInstanceService;
  let calendarId: string;

  // Weekly on Mondays from 2026-01-05 at 10:00 UTC.
  const SERIES_START = DateTime.fromISO('2026-01-05T10:00:00.000Z', { zone: 'utc' });
  const FIRST_BUILD_AT = new Date('2026-01-01T00:00:00.000Z');
  const REBUILD_AT = new Date('2026-02-01T00:00:00.000Z');

  function weeklyEvent(eventId: string, startDate: DateTime): CalendarEvent {
    const event = new CalendarEvent(eventId, calendarId);
    const schedule = new CalendarEventSchedule(uuidv4(), startDate);
    schedule.frequency = EventFrequency.WEEKLY;
    schedule.interval = 1;
    schedule.count = 0;
    schedule.isExclusion = false;
    schedule.byDay = [];
    event.schedules = [schedule];
    return event;
  }

  function oneOffEvent(eventId: string, startDate: DateTime): CalendarEvent {
    const event = new CalendarEvent(eventId, calendarId);
    const schedule = new CalendarEventSchedule(uuidv4(), startDate);
    schedule.frequency = null;
    schedule.interval = 0;
    schedule.count = 0;
    schedule.isExclusion = false;
    schedule.byDay = [];
    event.schedules = [schedule];
    return event;
  }

  async function createEventRow(): Promise<string> {
    const eventId = uuidv4();
    await EventEntity.create({ id: eventId, calendar_id: calendarId });
    return eventId;
  }

  async function rowsFor(eventId: string): Promise<EventInstanceEntity[]> {
    return EventInstanceEntity.findAll({
      where: { event_id: eventId },
      order: [['start_time', 'ASC']],
    });
  }

  beforeAll(async () => {
    await db.sync({ force: true });
    calendarId = uuidv4();
    await CalendarEntity.create({ id: calendarId, url_name: 'instance-rebuild-cal' });
  });

  beforeEach(() => {
    service = new EventInstanceService(new EventEmitter());
  });

  afterEach(() => {
    sinon.restore();
  });

  it('keeps materialised rows before now and replaces rows from now on', async () => {
    const eventId = await createEventRow();
    await service.buildEventInstances(weeklyEvent(eventId, SERIES_START), FIRST_BUILD_AT);

    const before = await rowsFor(eventId);
    const pastBefore = before.filter(r => r.start_time < REBUILD_AT);
    // Jan 5, 12, 19, 26.
    expect(pastBefore).toHaveLength(4);

    // Edit: the series moves to 11:00.
    const edited = weeklyEvent(eventId, SERIES_START.set({ hour: 11 }));
    await service.buildEventInstances(edited, REBUILD_AT);

    const after = await rowsFor(eventId);
    const pastAfter = after.filter(r => r.start_time < REBUILD_AT);
    const futureAfter = after.filter(r => r.start_time >= REBUILD_AT);

    // Past rows are the same rows, untouched by the edit.
    expect(pastAfter.map(r => r.id)).toEqual(pastBefore.map(r => r.id));
    expect(pastAfter.every(r => r.start_time.getUTCHours() === 10)).toBe(true);

    // Every row from now on reflects the edited schedule; none of the old
    // 10:00 rows remain in that range.
    expect(futureAfter.length).toBeGreaterThan(0);
    expect(futureAfter.every(r => r.start_time.getUTCHours() === 11)).toBe(true);
    const beforeIds = new Set(before.map(r => r.id));
    expect(futureAfter.some(r => beforeIds.has(r.id))).toBe(false);
  });

  it('does not duplicate a past row that the rebuild generates again', async () => {
    // A one-off event whose date has passed: generateInstances emits it
    // again as a past rdate. The upsert must update it in place rather than violate the (event_id, start_time)
    // index.
    const eventId = await createEventRow();
    const event = oneOffEvent(eventId, SERIES_START);
    await service.buildEventInstances(event, FIRST_BUILD_AT);
    const [original] = await rowsFor(eventId);

    await service.buildEventInstances(event, REBUILD_AT);

    const after = await rowsFor(eventId);
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(original.id);
  });

  it('builds rows from the event without copying it or its schedules', async () => {
    const eventId = await createEventRow();
    const first = DateTime.fromISO('2026-01-05T09:00:00.000Z', { zone: 'utc' });
    const event = new CalendarEvent(eventId, calendarId);
    event.schedules = [0, 15, 30].map((minute) => {
      const start = first.set({ minute });
      const schedule = new CalendarEventSchedule(uuidv4(), start);
      schedule.frequency = EventFrequency.DAILY;
      schedule.interval = 1;
      schedule.count = 5;
      // The first schedule is the base: every date takes its 90 minutes.
      schedule.eventEndTime = start.plus({ minutes: minute === 0 ? 90 : 20 });
      return schedule;
    });
    hideDate(event, first.plus({ days: 1 }));
    hideDate(event, first.plus({ days: 3 }).set({ minute: 30 }));
    const copyEvent = sinon.spy(CalendarEvent, 'fromObject');
    const copySchedule = sinon.spy(CalendarEventSchedule, 'fromObject');

    await service.buildEventInstances(event, FIRST_BUILD_AT);

    expect(copyEvent.called).toBe(false);
    expect(copySchedule.called).toBe(false);
    const rows = await rowsFor(eventId);
    expect(rows).toHaveLength(13);
    for (const row of rows) {
      expect(row.calendar_id).toBe(calendarId);
      expect(row.end_time!.getTime() - row.start_time.getTime()).toBe(90 * 60 * 1000);
    }
  });

  it('removes the old past row when a past one-off event moves to a new date', async () => {
    const eventId = await createEventRow();
    await service.buildEventInstances(oneOffEvent(eventId, SERIES_START), FIRST_BUILD_AT);
    expect(await rowsFor(eventId)).toHaveLength(1);

    // Moved to another date that is also already past at REBUILD_AT.
    const movedStart = DateTime.fromISO('2026-01-20T10:00:00.000Z', { zone: 'utc' });
    await service.buildEventInstances(oneOffEvent(eventId, movedStart), REBUILD_AT);

    const after = await rowsFor(eventId);
    expect(after.map(r => r.start_time.toISOString())).toEqual([movedStart.toISO()]);
  });

  it('removes every row of an event with no schedules left, and no other event\'s', async () => {
    const eventId = await createEventRow();
    const otherId = await createEventRow();
    await service.buildEventInstances(oneOffEvent(eventId, SERIES_START), FIRST_BUILD_AT);
    await service.buildEventInstances(oneOffEvent(otherId, SERIES_START), FIRST_BUILD_AT);
    expect(await rowsFor(eventId)).toHaveLength(1);

    await service.buildEventInstances(new CalendarEvent(eventId, calendarId), FIRST_BUILD_AT);

    expect(await rowsFor(eventId)).toEqual([]);
    expect(await rowsFor(otherId)).toHaveLength(1);
  });

  it('keeps the row of a one-off event whose only date carries a hidden cancellation', async () => {
    const eventId = await createEventRow();
    await service.buildEventInstances(oneOffEvent(eventId, SERIES_START), FIRST_BUILD_AT);
    const before = await rowsFor(eventId);
    expect(before).toHaveLength(1);

    const cancelled = oneOffEvent(eventId, SERIES_START);
    const cancellation = new CalendarEventSchedule(uuidv4(), SERIES_START);
    cancellation.isExclusion = true;
    cancellation.hideFromPublic = true;
    cancelled.schedules.push(cancellation);
    await service.buildEventInstances(cancelled, FIRST_BUILD_AT);

    expect((await rowsFor(eventId)).map(r => r.id)).toEqual(before.map(r => r.id));
  });

  /** Adds a cancellation of the date at `start`, kept off public pages. */
  function hideDate(event: CalendarEvent, start: DateTime): void {
    const cancellation = new CalendarEventSchedule(uuidv4(), start);
    cancellation.isExclusion = true;
    cancellation.hideFromPublic = true;
    event.schedules.push(cancellation);
  }

  it('leaves no row for a one-off event that moved to a hidden date', async () => {
    const eventId = await createEventRow();
    await service.buildEventInstances(oneOffEvent(eventId, SERIES_START), FIRST_BUILD_AT);
    expect(await rowsFor(eventId)).toHaveLength(1);

    const movedStart = SERIES_START.plus({ days: 3 });
    const moved = oneOffEvent(eventId, movedStart);
    hideDate(moved, movedStart);
    await service.buildEventInstances(moved, FIRST_BUILD_AT);

    expect(await rowsFor(eventId)).toEqual([]);
  });

  it('removes only the moved date\'s old row when every one-off date is hidden', async () => {
    const eventId = await createEventRow();
    const secondStart = SERIES_START.plus({ days: 1 });
    const event = oneOffEvent(eventId, SERIES_START);
    event.schedules.push(...oneOffEvent(eventId, secondStart).schedules);
    await service.buildEventInstances(event, FIRST_BUILD_AT);
    const before = await rowsFor(eventId);
    expect(before).toHaveLength(2);

    const movedStart = SERIES_START.plus({ days: 3 });
    const moved = oneOffEvent(eventId, SERIES_START);
    moved.schedules.push(...oneOffEvent(eventId, movedStart).schedules);
    hideDate(moved, SERIES_START);
    hideDate(moved, movedStart);
    await service.buildEventInstances(moved, FIRST_BUILD_AT);

    expect((await rowsFor(eventId)).map(r => r.id)).toEqual([before[0].id]);
  });

  it('keeps the row of a hidden one-off date whose start carries seconds', async () => {
    const eventId = await createEventRow();
    const start = SERIES_START.set({ second: 30 });
    await service.buildEventInstances(oneOffEvent(eventId, start), FIRST_BUILD_AT);
    const before = await rowsFor(eventId);
    expect(before.map(r => r.start_time)).toEqual([SERIES_START.toJSDate()]);

    const hidden = oneOffEvent(eventId, start);
    hideDate(hidden, start);
    const bulkCreate = sinon.spy(EventInstanceEntity, 'bulkCreate');
    await service.buildEventInstances(hidden, FIRST_BUILD_AT);

    expect(bulkCreate.called).toBe(false);
    expect((await rowsFor(eventId)).map(r => r.id)).toEqual(before.map(r => r.id));
  });

  it('removes the row of a one-off event whose schedule has no start', async () => {
    const eventId = await createEventRow();
    const event = oneOffEvent(eventId, SERIES_START);
    await service.buildEventInstances(event, FIRST_BUILD_AT);
    expect(await rowsFor(eventId)).toHaveLength(1);

    event.schedules[0].startDate = null;
    await service.buildEventInstances(event, FIRST_BUILD_AT);

    expect(await rowsFor(eventId)).toEqual([]);
  });

  it('keeps the past rows of a series that has ended and generates nothing', async () => {
    const eventId = await createEventRow();
    const event = weeklyEvent(eventId, SERIES_START);
    event.schedules[0].count = 2;
    await service.buildEventInstances(event, FIRST_BUILD_AT);
    const before = await rowsFor(eventId);
    expect(before).toHaveLength(2);

    await service.buildEventInstances(event, REBUILD_AT);

    expect((await rowsFor(eventId)).map(r => r.id)).toEqual(before.map(r => r.id));
  });

  it('updates a surviving row in place when an edit keeps its start time but changes its end time', async () => {
    const eventId = await createEventRow();
    const event = weeklyEvent(eventId, SERIES_START);
    event.schedules[0].eventEndTime = SERIES_START.plus({ hours: 1 });
    await service.buildEventInstances(event, FIRST_BUILD_AT);
    const before = await rowsFor(eventId);
    const futureBefore = before.filter(r => r.start_time >= REBUILD_AT);
    expect(futureBefore.length).toBeGreaterThan(0);

    // Edit: same start times, the event now runs two hours.
    const edited = weeklyEvent(eventId, SERIES_START);
    edited.schedules[0].eventEndTime = SERIES_START.plus({ hours: 2 });
    await service.buildEventInstances(edited, REBUILD_AT);

    // The generation window advances with `now`, so the rebuild may add rows
    // past the old horizon; every start time that survived keeps its row.
    const afterByStart = new Map((await rowsFor(eventId)).map(r => [r.start_time.getTime(), r]));
    for (const row of futureBefore) {
      const survivor = afterByStart.get(row.start_time.getTime());
      expect(survivor?.id).toBe(row.id);
      expect(survivor!.end_time!.getTime() - survivor!.start_time.getTime()).toBe(2 * 60 * 60 * 1000);
    }
  });

  it('a failing upsert leaves prior rows intact', async () => {
    const eventId = await createEventRow();
    await service.buildEventInstances(weeklyEvent(eventId, SERIES_START), FIRST_BUILD_AT);
    const before = await rowsFor(eventId);

    sinon.stub(EventInstanceEntity, 'bulkCreate').rejects(new Error('insert failed'));
    const edited = weeklyEvent(eventId, SERIES_START.set({ hour: 11 }));

    await expect(service.buildEventInstances(edited, REBUILD_AT)).rejects.toThrow('insert failed');

    const after = await rowsFor(eventId);
    expect(after.map(r => r.id)).toEqual(before.map(r => r.id));
  });

  it('a failed rebuild in the eventUpdated handler resolves and leaves prior rows intact', async () => {
    const eventId = await createEventRow();
    await service.buildEventInstances(weeklyEvent(eventId, SERIES_START), FIRST_BUILD_AT);
    const before = await rowsFor(eventId);

    const insert = sinon.stub(EventInstanceEntity, 'bulkCreate').rejects(new Error('insert failed'));
    const eventBus = new EventEmitter();
    const calendarInterface = {
      getStoredEventState: async () => ({ status: 'scheduled', audience: 'open' }),
      buildEventInstances: (event: CalendarEvent) => service.buildEventInstances(event),
    } as unknown as CalendarInterface;
    new CalendarEventHandlers(calendarInterface).install(eventBus);

    const edited = weeklyEvent(eventId, SERIES_START.set({ hour: 11 }));
    // Settles once the handler has run; a failure is logged, not rethrown.
    await dispatchAndAwait(eventBus, 'eventUpdated', { calendar: null, event: edited });

    expect(insert.calledOnce).toBe(true);
    const after = await rowsFor(eventId);
    expect(after.map(r => r.id)).toEqual(before.map(r => r.id));
  });

  describe('generation horizon', () => {
    function dailyEvent(eventId: string, eventCalendarId: string, startDate: DateTime): CalendarEvent {
      const event = weeklyEvent(eventId, startDate);
      event.calendarId = eventCalendarId;
      event.schedules[0].frequency = EventFrequency.DAILY;
      return event;
    }

    // `now` sits on a daily 10:00 occurrence, so the window end does too and
    // the last row is the occurrence exactly at the boundary.
    const NOW = new Date('2026-03-01T10:00:00.000Z');

    it.each([
      { setting: '18', lastStart: '2027-09-02T10:00:00.000Z', why: 'above the floor' },
      { setting: '12', lastStart: '2027-03-02T10:00:00.000Z', why: 'at the floor' },
      { setting: '6', lastStart: '2027-03-02T10:00:00.000Z', why: 'below the floor' },
      { setting: '0', lastStart: '2027-03-02T10:00:00.000Z', why: 'not a positive integer' },
      { setting: '7.5', lastStart: '2027-03-02T10:00:00.000Z', why: 'not an integer' },
      { setting: undefined, lastStart: '2027-03-02T10:00:00.000Z', why: 'unset' },
      { setting: 'throw', lastStart: '2027-03-02T10:00:00.000Z', why: 'unreadable' },
    ] as const)('materialises through $lastStart when the setting is $setting ($why)', async ({ setting, lastStart }) => {
      service = new EventInstanceService(new EventEmitter());
      service.setConfigurationInterface(settingsWithInstanceMonths(setting));
      const eventId = await createEventRow();
      await service.buildEventInstances(dailyEvent(eventId, calendarId, DateTime.fromJSDate(NOW, { zone: 'utc' })), NOW);

      const rows = await rowsFor(eventId);
      // Horizon months plus one day: the inclusive boundary row is present
      // and the next day's occurrence is not.
      expect(rows[rows.length - 1].start_time.toISOString()).toBe(lastStart);
    });

    it('materialises through the floor when no configuration interface is bound', async () => {
      const eventId = await createEventRow();
      await service.buildEventInstances(dailyEvent(eventId, calendarId, DateTime.fromJSDate(NOW, { zone: 'utc' })), NOW);

      const rows = await rowsFor(eventId);
      expect(rows[rows.length - 1].start_time.toISOString()).toBe('2027-03-02T10:00:00.000Z');
    });

    it('covers every day of a calendar\'s 12-month default range after a rebuild', async () => {
      // The setting's default is below the longest range, so the floor is what
      // keeps the range covered.
      service = new EventInstanceService(new EventEmitter());
      service.setConfigurationInterface(settingsWithInstanceMonths('6'));
      const rangeCalendarId = uuidv4();
      await CalendarEntity.create({
        id: rangeCalendarId,
        url_name: 'twelve-month-range-cal',
        default_date_range: '12months',
      });
      const eventId = uuidv4();
      await EventEntity.create({ id: eventId, calendar_id: rangeCalendarId });

      // Daily at 20:00, rebuilt at noon: the range's last day has an
      // occurrence later in the day than `now` does.
      const event = dailyEvent(eventId, rangeCalendarId, DateTime.fromISO('2026-01-01T20:00:00.000Z', { zone: 'utc' }));
      await service.buildEventInstances(event, new Date('2026-01-01T12:00:00.000Z'));
      const rebuildAt = new Date('2026-03-01T12:00:00.000Z');
      await service.buildEventInstances(event, rebuildAt);

      const calendar = (await CalendarEntity.findByPk(rangeCalendarId))!.toModel();
      const range = getDefaultDateRange(calendar.defaultDateRange!, DateTime.fromJSDate(rebuildAt, { zone: 'utc' }));
      const rowDays = new Set((await rowsFor(eventId)).map(r => DateTime.fromJSDate(r.start_time, { zone: 'utc' }).toISODate()));

      const missing: string[] = [];
      const lastDay = DateTime.fromISO(range.endDate, { zone: 'utc' });
      for (let day = DateTime.fromISO(range.startDate, { zone: 'utc' }); day <= lastDay; day = day.plus({ days: 1 })) {
        if (!rowDays.has(day.toISODate())) {
          missing.push(day.toISODate()!);
        }
      }
      expect(range.endDate).toBe('2027-03-01');
      expect(missing).toEqual([]);
    });
  });
});

/**
 * Recurrences step in the wall-clock time of the schedule's own zone, so a
 * weekly 10:15 event in Los Angeles stays at 10:15 across a daylight-saving
 * change. Every expectation is a literal instant, and the describe must pass
 * under any process zone (run it with TZ=UTC and TZ=America/New_York).
 */
describe('EventInstanceService zone-aware expansion', () => {
  const LA = 'America/Los_Angeles';
  const HORIZON_MONTHS = 6;
  const EVENT_ID = '88888888-8888-4888-8888-888888888888';
  const CALENDAR_ID = '99999999-9999-4999-8999-999999999999';
  let service: EventInstanceService;
  let sandbox: sinon.SinonSandbox;

  function recurringSchedule(opts: {
    startIso: string;
    zone: string;
    frequency: EventFrequency;
    eventEndIso?: string;
  }): CalendarEventSchedule {
    const schedule = new CalendarEventSchedule(
      uuidv4(),
      DateTime.fromISO(opts.startIso, { zone: opts.zone }),
    );
    schedule.eventEndTime = opts.eventEndIso
      ? DateTime.fromISO(opts.eventEndIso, { zone: opts.zone })
      : null;
    schedule.frequency = opts.frequency;
    schedule.interval = 1;
    schedule.count = 0;
    schedule.byDay = [];
    schedule.isExclusion = false;
    schedule.hideFromPublic = false;
    return schedule;
  }

  function eventWith(schedules: CalendarEventSchedule[], calendarId: string = CALENDAR_ID, eventId: string = EVENT_ID): CalendarEvent {
    const event = new CalendarEvent(eventId, calendarId);
    event.schedules = schedules;
    return event;
  }

  /** The weekly 10:15 Los Angeles series of Judge 1, starting Tue 2026-10-27. */
  function weeklyLosAngeles(): CalendarEventSchedule {
    return recurringSchedule({
      startIso: '2026-10-27T10:15:00',
      zone: LA,
      frequency: EventFrequency.WEEKLY,
    });
  }

  async function upcomingStarts(event: CalendarEvent, afterIso: string, limit: number): Promise<string[]> {
    const result = await service.listUpcomingOccurrences(
      event,
      DateTime.fromISO(afterIso, { zone: 'utc' }),
      limit,
    );
    return result.occurrences.map(o => o.start.toUTC().toISO()!);
  }

  function generatedStarts(event: CalendarEvent, nowIso: string): string[] {
    const instances: CalendarEventInstance[] = (service as any).generateInstances(event, new Date(nowIso), HORIZON_MONTHS);
    return instances.map(i => i.start.toUTC().toISO()!);
  }

  /** A one-off positive schedule at a true instant, carrying the LA zone. */
  function oneOffAt(iso: string): CalendarEventSchedule {
    const schedule = new CalendarEventSchedule(uuidv4(), DateTime.fromISO(iso).setZone(LA));
    schedule.frequency = null;
    schedule.isExclusion = false;
    return schedule;
  }

  /**
   * A weekly hidden cancellation stored the way exclusion rows are: a true
   * instant in UTC.
   */
  function weeklyHiddenCancellation(startIso: string, count: number): CalendarEventSchedule {
    const exclusion = new CalendarEventSchedule(
      uuidv4(),
      DateTime.fromISO(startIso, { zone: 'utc' }),
    );
    exclusion.frequency = EventFrequency.WEEKLY;
    exclusion.interval = 1;
    exclusion.count = count;
    exclusion.isExclusion = true;
    exclusion.hideFromPublic = true;
    return exclusion;
  }

  /** Stubs the editor load path so cancelOccurrenceByDate sees these rows. */
  function stubStoredEvent(...scheduleEntities: EventScheduleEntity[]): void {
    for (const entity of scheduleEntities) entity.event_id = EVENT_ID;
    const eventEntity = EventEntity.build({ id: EVENT_ID, calendar_id: CALENDAR_ID });
    eventEntity.setDataValue('schedules', scheduleEntities as any);
    const calendar = new Calendar(CALENDAR_ID, 'zone-calendar');
    sandbox.stub(service['calendarService'], 'getCalendar').resolves(calendar);
    sandbox.stub(service['calendarService'], 'editableCalendarsForUser').resolves([calendar]);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    sandbox.stub(EventScheduleEntity, 'findOne').resolves(null);
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventInstanceService(new EventEmitter());
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('keeps a weekly Los Angeles event at 10:15 local across the November change', async () => {
    const event = eventWith([weeklyLosAngeles()]);

    expect(await upcomingStarts(event, '2026-10-26T00:00:00Z', 3)).toEqual([
      '2026-10-27T17:15:00.000Z',
      '2026-11-03T18:15:00.000Z',
      '2026-11-10T18:15:00.000Z',
    ]);
    expect(generatedStarts(event, '2026-10-26T00:00:00Z').slice(0, 3)).toEqual([
      '2026-10-27T17:15:00.000Z',
      '2026-11-03T18:15:00.000Z',
      '2026-11-10T18:15:00.000Z',
    ]);
  });

  it('keeps a daily Los Angeles event at 17:00 local across the March change', async () => {
    const event = eventWith([recurringSchedule({
      startIso: '2027-03-10T17:00:00',
      zone: LA,
      frequency: EventFrequency.DAILY,
    })]);

    // 13 March 17:00 PST, then 14 March 17:00 PDT.
    expect(await upcomingStarts(event, '2027-03-13T12:00:00Z', 2)).toEqual([
      '2027-03-14T01:00:00.000Z',
      '2027-03-15T00:00:00.000Z',
    ]);
  });

  it('moves an occurrence whose wall time does not exist forward by the gap', async () => {
    const event = eventWith([recurringSchedule({
      startIso: '2027-03-12T02:30:00',
      zone: LA,
      frequency: EventFrequency.DAILY,
    })]);

    // 02:30 does not exist on 14 March; Luxon shifts it to 03:30 PDT.
    expect(await upcomingStarts(event, '2027-03-13T00:00:00Z', 3)).toEqual([
      '2027-03-13T10:30:00.000Z',
      '2027-03-14T10:30:00.000Z',
      '2027-03-15T09:30:00.000Z',
    ]);
    // The shifted occurrence is still one the owner can cancel.
    expect(() => (service as any).assertDateMatchesOccurrence(
      event, DateTime.fromISO('2027-03-14T10:30:00Z', { zone: 'utc' }),
    )).not.toThrow();
  });

  it('keeps the wall-clock length of an occurrence that spans the change', () => {
    const event = eventWith([recurringSchedule({
      startIso: '2026-10-24T22:00:00',
      eventEndIso: '2026-10-25T03:00:00',
      zone: LA,
      frequency: EventFrequency.WEEKLY,
    })]);

    const instances: CalendarEventInstance[] = (service as any).generateInstances(
      event, new Date('2026-10-20T00:00:00Z'), HORIZON_MONTHS,
    );
    const spanning = instances.find(i => i.start.toUTC().toISO() === '2026-11-01T05:00:00.000Z');

    // 22:00 PDT on 31 October to 03:00 PST on 1 November.
    expect(spanning).toBeDefined();
    expect(spanning!.end!.toUTC().toISO()).toBe('2026-11-01T11:00:00.000Z');
  });

  describe('cancelling an occurrence after the change', () => {
    it('hides exactly that occurrence, through the stored schedule and exclusion rows', async () => {
      // Round-trip the series through storage so the stored-digit
      // convention (local digits plus a timezone column) is exercised.
      const seriesEntity = EventScheduleEntity.fromModel(weeklyLosAngeles());
      stubStoredEvent(seriesEntity);
      const saveStub = sandbox.stub(EventScheduleEntity.prototype, 'save').resolves();
      sandbox.stub(service['eventService'], 'getEventById').resolves(new CalendarEvent(EVENT_ID));

      await service.cancelOccurrenceByDate(
        new Account(uuidv4(), 'editor', 'editor@example.com'),
        EVENT_ID,
        DateTime.fromISO('2026-11-10T18:15:00Z', { zone: 'utc' }),
        true,
      );

      expect(saveStub.calledOnce).toBe(true);
      const exclusionEntity = saveStub.firstCall.thisValue as EventScheduleEntity;
      const event = eventWith([seriesEntity.toModel(), exclusionEntity.toModel()]);

      const result = await service.listUpcomingOccurrences(
        event, DateTime.fromISO('2026-10-26T00:00:00Z', { zone: 'utc' }), 4,
      );
      expect(result.occurrences.map(o => [o.start.toUTC().toISO(), o.state])).toEqual([
        ['2026-10-27T17:15:00.000Z', 'active'],
        ['2026-11-03T18:15:00.000Z', 'active'],
        ['2026-11-10T18:15:00.000Z', 'hidden'],
        ['2026-11-17T18:15:00.000Z', 'active'],
      ]);
      expect(generatedStarts(event, '2026-10-26T00:00:00Z').slice(0, 3)).toEqual([
        '2026-10-27T17:15:00.000Z',
        '2026-11-03T18:15:00.000Z',
        '2026-11-17T18:15:00.000Z',
      ]);
    });

    it.each([
      ['the UTC-stepped instant', '2026-11-10T17:15:00Z'],
      ['an instant one hour late', '2026-11-10T19:15:00Z'],
      ['a date one day late, inside the slack window', '2026-11-11T18:15:00Z'],
    ])('rejects %s, which is not an occurrence', async (_label, iso) => {
      stubStoredEvent(EventScheduleEntity.fromModel(weeklyLosAngeles()));
      const saveStub = sandbox.stub(EventScheduleEntity.prototype, 'save').resolves();

      await expect(service.cancelOccurrenceByDate(
        new Account(uuidv4(), 'editor', 'editor@example.com'),
        EVENT_ID,
        DateTime.fromISO(iso, { zone: 'utc' }),
        true,
      )).rejects.toBeInstanceOf(InvalidOccurrenceDateError);
      expect(saveStub.called).toBe(false);
    });
  });

  it('does not materialise an instance at an instant off a zoned series', async () => {
    service.setConfigurationInterface(settingsWithInstanceMonths('6'));
    const seriesEntity = EventScheduleEntity.fromModel(weeklyLosAngeles());
    seriesEntity.event_id = EVENT_ID;
    const eventEntity = EventEntity.build({ id: EVENT_ID, calendar_id: CALENDAR_ID });
    eventEntity.setDataValue('schedules', [seriesEntity] as any);
    sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
    sandbox.stub(EventEntity, 'findByPk').resolves(eventEntity);
    sandbox.stub(EventInstanceEntity, 'count').resolves(0);
    const saveStub = sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();

    const result = await service.findOrMaterializeInstanceWithDetails(
      EVENT_ID,
      DateTime.fromISO('2026-11-10T17:15:00Z', { zone: 'utc' }),
    );

    expect(result).toBeNull();
    expect(saveStub.called).toBe(false);

    // Positive control: the zoned occurrence itself does materialise.
    await service.findOrMaterializeInstanceWithDetails(
      EVENT_ID,
      DateTime.fromISO('2026-11-10T18:15:00Z', { zone: 'utc' }),
    );
    expect(saveStub.calledOnce).toBe(true);
    const saved = saveStub.firstCall.thisValue as EventInstanceEntity;
    expect(saved.start_time.toISOString()).toBe('2026-11-10T18:15:00.000Z');
  });

  it('keeps a Monday 22:00 Los Angeles byDay series on local Mondays across the change', async () => {
    const schedule = recurringSchedule({
      startIso: '2026-10-19T22:00:00',
      zone: LA,
      frequency: EventFrequency.WEEKLY,
    });
    schedule.byDay = ['MO'];

    // 22:00 PDT is 05:00Z on the Tuesday; 22:00 PST is 06:00Z.
    expect(await upcomingStarts(eventWith([schedule]), '2026-10-19T00:00:00Z', 4)).toEqual([
      '2026-10-20T05:00:00.000Z',
      '2026-10-27T05:00:00.000Z',
      '2026-11-03T06:00:00.000Z',
      '2026-11-10T06:00:00.000Z',
    ]);
  });

  it('ends a daily series on the local day of its end date after the change', () => {
    const schedule = recurringSchedule({
      startIso: '2026-10-29T00:30:00',
      zone: LA,
      frequency: EventFrequency.DAILY,
    });
    schedule.endDate = DateTime.fromISO('2026-11-03T23:59:59', { zone: LA });

    // The last occurrence is 00:30 PST on 3 November, not 4 November.
    expect(generatedStarts(eventWith([schedule]), '2026-10-28T00:00:00Z')).toEqual([
      '2026-10-29T07:30:00.000Z',
      '2026-10-30T07:30:00.000Z',
      '2026-10-31T07:30:00.000Z',
      '2026-11-01T07:30:00.000Z',
      '2026-11-02T08:30:00.000Z',
      '2026-11-03T08:30:00.000Z',
    ]);
  });

  it('hides the series members a recurring hidden cancellation covers', async () => {
    const event = eventWith([
      weeklyLosAngeles(),
      weeklyHiddenCancellation('2026-11-10T18:15:00Z', 2),
    ]);

    expect(generatedStarts(event, '2026-10-26T00:00:00Z').slice(0, 4)).toEqual([
      '2026-10-27T17:15:00.000Z',
      '2026-11-03T18:15:00.000Z',
      '2026-11-24T18:15:00.000Z',
      '2026-12-01T18:15:00.000Z',
    ]);
    const result = await service.listUpcomingOccurrences(
      event, DateTime.fromISO('2026-10-26T00:00:00Z', { zone: 'utc' }), 4,
    );
    expect(result.occurrences.map(o => [o.start.toUTC().toISO(), o.state])).toEqual([
      ['2026-10-27T17:15:00.000Z', 'active'],
      ['2026-11-03T18:15:00.000Z', 'active'],
      ['2026-11-10T18:15:00.000Z', 'hidden'],
      ['2026-11-24T18:15:00.000Z', 'active'],
    ]);
  });

  it('hides series members on both sides of the change with a recurring hidden cancellation', async () => {
    // Starts at 10:15 PDT and steps 10:15 local, so it covers 18:15Z after.
    const event = eventWith([
      weeklyLosAngeles(),
      weeklyHiddenCancellation('2026-10-27T17:15:00Z', 3),
    ]);

    expect(generatedStarts(event, '2026-10-26T00:00:00Z').slice(0, 2)).toEqual([
      '2026-11-17T18:15:00.000Z',
      '2026-11-24T18:15:00.000Z',
    ]);
    const result = await service.listUpcomingOccurrences(
      event, DateTime.fromISO('2026-10-26T00:00:00Z', { zone: 'utc' }), 3,
    );
    // The listing surfaces the cancellation at its own start only.
    expect(result.occurrences.map(o => [o.start.toUTC().toISO(), o.state])).toEqual([
      ['2026-10-27T17:15:00.000Z', 'hidden'],
      ['2026-11-17T18:15:00.000Z', 'active'],
      ['2026-11-24T18:15:00.000Z', 'active'],
    ]);
  });

  describe('a recurring hidden cancellation over one-off dates', () => {
    // The cancellation covers Tuesdays 10:15 local from 13 Oct to 3 Nov.
    // The covered one-off (20 Oct) is no series date; the uncovered one
    // (10 Nov) coincides with a series occurrence.
    const COVERED = '2026-10-20T17:15:00Z';
    const UNCOVERED = '2026-11-10T18:15:00Z';

    function scheduleRows(): CalendarEventSchedule[] {
      return [
        weeklyLosAngeles(),
        weeklyHiddenCancellation('2026-10-13T17:15:00Z', 4),
        oneOffAt(COVERED),
        oneOffAt(UNCOVERED),
      ];
    }

    it('does not materialise the covered one-off once it is past', () => {
      expect(generatedStarts(eventWith(scheduleRows()), '2026-12-01T00:00:00Z').slice(0, 2)).toEqual([
        '2026-11-10T18:15:00.000Z',
        '2026-12-01T18:15:00.000Z',
      ]);
    });

    it('does not materialise the covered one-off while it is upcoming, and yields the other once', () => {
      expect(generatedStarts(eventWith(scheduleRows()), '2026-10-01T00:00:00Z').slice(0, 3)).toEqual([
        '2026-11-10T18:15:00.000Z',
        '2026-11-17T18:15:00.000Z',
        '2026-11-24T18:15:00.000Z',
      ]);
    });

    it('does not list the covered one-off', async () => {
      expect(await upcomingStarts(eventWith(scheduleRows()), '2026-10-14T00:00:00Z', 3)).toEqual([
        '2026-11-10T18:15:00.000Z',
        '2026-11-17T18:15:00.000Z',
        '2026-11-24T18:15:00.000Z',
      ]);
    });

    it('rejects cancelling the covered one-off', async () => {
      stubStoredEvent(...scheduleRows().map(s => EventScheduleEntity.fromModel(s)));
      const saveStub = sandbox.stub(EventScheduleEntity.prototype, 'save').resolves();

      await expect(service.cancelOccurrenceByDate(
        new Account(uuidv4(), 'editor', 'editor@example.com'),
        EVENT_ID,
        DateTime.fromISO(COVERED, { zone: 'utc' }),
        true,
      )).rejects.toBeInstanceOf(InvalidOccurrenceDateError);
      expect(saveStub.called).toBe(false);
    });
  });

  describe('the base schedule', () => {
    it('gives no end time when the earliest-starting schedule has none', () => {
      const losAngeles = weeklyLosAngeles();
      const berlin = recurringSchedule({
        startIso: '2026-11-05T19:00:00',
        eventEndIso: '2026-11-05T21:00:00',
        zone: 'Europe/Berlin',
        frequency: EventFrequency.WEEKLY,
      });
      const instances: CalendarEventInstance[] = (service as any).generateInstances(
        eventWith([berlin, losAngeles]), new Date('2026-10-26T00:00:00Z'), HORIZON_MONTHS,
      );

      expect(instances.slice(0, 3).map(i => [i.start.toUTC().toISO(), i.end])).toEqual([
        ['2026-10-27T17:15:00.000Z', null],
        ['2026-11-03T18:15:00.000Z', null],
        ['2026-11-05T18:00:00.000Z', null],
      ]);
    });

    it('is the lower id of two schedules starting at the same instant, in either load order', async () => {
      // Same instant: 10:15 PDT is 18:15 CET. Los Angeles has the lower id,
      // so both rules step 10:15 Los Angeles time and last one hour.
      const losAngeles = recurringSchedule({
        startIso: '2026-10-27T10:15:00',
        eventEndIso: '2026-10-27T11:15:00',
        zone: LA,
        frequency: EventFrequency.WEEKLY,
      });
      losAngeles.id = '00000000-0000-4000-8000-000000000001';
      const berlin = recurringSchedule({
        startIso: '2026-10-27T18:15:00',
        eventEndIso: '2026-10-27T20:15:00',
        zone: 'Europe/Berlin',
        frequency: EventFrequency.WEEKLY,
      });
      berlin.id = '00000000-0000-4000-8000-000000000002';
      const expected = [
        ['2026-10-27T17:15:00.000Z', '2026-10-27T18:15:00.000Z'],
        ['2026-11-03T18:15:00.000Z', '2026-11-03T19:15:00.000Z'],
      ];

      for (const schedules of [[losAngeles, berlin], [berlin, losAngeles]]) {
        const instances: CalendarEventInstance[] = (service as any).generateInstances(
          eventWith(schedules), new Date('2026-10-26T00:00:00Z'), HORIZON_MONTHS,
        );
        expect(instances.slice(0, 2).map(i => [i.start.toUTC().toISO(), i.end!.toUTC().toISO()])).toEqual(expected);
      }
    });
  });

  it('expands a mixed-zone event identically whichever schedule loads first', async () => {
    // The earlier-starting Los Angeles series sets the frame and the duration.
    const losAngeles = recurringSchedule({
      startIso: '2026-10-27T10:15:00',
      eventEndIso: '2026-10-27T11:15:00',
      zone: LA,
      frequency: EventFrequency.WEEKLY,
    });
    const berlin = recurringSchedule({
      startIso: '2026-11-05T19:00:00',
      eventEndIso: '2026-11-05T21:00:00',
      zone: 'Europe/Berlin',
      frequency: EventFrequency.WEEKLY,
    });
    const expected = [
      ['2026-10-27T17:15:00.000Z', '2026-10-27T18:15:00.000Z'],
      ['2026-11-03T18:15:00.000Z', '2026-11-03T19:15:00.000Z'],
      ['2026-11-05T18:00:00.000Z', '2026-11-05T19:00:00.000Z'],
      ['2026-11-10T18:15:00.000Z', '2026-11-10T19:15:00.000Z'],
      ['2026-11-12T18:00:00.000Z', '2026-11-12T19:00:00.000Z'],
    ];

    for (const schedules of [[losAngeles, berlin], [berlin, losAngeles]]) {
      const event = eventWith(schedules);
      expect(await upcomingStarts(event, '2026-10-26T00:00:00Z', 5)).toEqual(expected.map(([start]) => start));
      const instances: CalendarEventInstance[] = (service as any).generateInstances(
        event, new Date('2026-10-26T00:00:00Z'), HORIZON_MONTHS,
      );
      expect(instances.slice(0, 5).map(i => [i.start.toUTC().toISO(), i.end!.toUTC().toISO()])).toEqual(expected);
    }
  });

  it('lists a gap-shifted occurrence after an earlier-instant one from another rule', async () => {
    const twoThirty = recurringSchedule({ startIso: '2027-03-12T02:30:00', zone: LA, frequency: EventFrequency.DAILY });
    const three = recurringSchedule({ startIso: '2027-03-12T03:00:00', zone: LA, frequency: EventFrequency.DAILY });

    // On 14 March 02:30 does not exist and moves to 03:30 PDT (10:30Z),
    // after the 03:00 PDT (10:00Z) occurrence of the other rule.
    expect(await upcomingStarts(eventWith([twoThirty, three]), '2027-03-13T10:45:00Z', 4)).toEqual([
      '2027-03-13T11:00:00.000Z',
      '2027-03-14T10:00:00.000Z',
      '2027-03-14T10:30:00.000Z',
      '2027-03-15T09:30:00.000Z',
    ]);
  });

  it('keeps both one-off dates at 01:30 in the repeated hour', async () => {
    // 01:30 PDT and 01:30 PST on 1 November.
    const event = eventWith([oneOffAt('2026-11-01T08:30:00Z'), oneOffAt('2026-11-01T09:30:00Z')]);

    expect(generatedStarts(event, '2026-10-01T00:00:00Z')).toEqual([
      '2026-11-01T08:30:00.000Z',
      '2026-11-01T09:30:00.000Z',
    ]);
    expect(await upcomingStarts(event, '2026-10-01T00:00:00Z', 3)).toEqual([
      '2026-11-01T08:30:00.000Z',
      '2026-11-01T09:30:00.000Z',
    ]);
  });

  it('expands a stored UTC schedule to the same instants as before', async () => {
    const stored = EventScheduleEntity.build({
      id: uuidv4(),
      event_id: EVENT_ID,
      timezone: 'UTC',
      start_date: new Date('2026-10-27T17:15:00.000Z'),
      end_date: null,
      event_end_time: new Date('2026-10-27T18:45:00.000Z'),
      frequency: EventFrequency.WEEKLY,
      interval: 1,
      count: 0,
      by_day: '',
      is_exclusion: false,
      hide_from_public: false,
    });
    const event = eventWith([stored.toModel()]);

    expect(await upcomingStarts(event, '2026-10-26T00:00:00Z', 3)).toEqual([
      '2026-10-27T17:15:00.000Z',
      '2026-11-03T17:15:00.000Z',
      '2026-11-10T17:15:00.000Z',
    ]);
    const instances: CalendarEventInstance[] = (service as any).generateInstances(
      event, new Date('2026-10-26T00:00:00Z'), HORIZON_MONTHS,
    );
    expect(instances.slice(0, 3).map(i => [i.start.toUTC().toISO(), i.end!.toUTC().toISO()])).toEqual([
      ['2026-10-27T17:15:00.000Z', '2026-10-27T18:45:00.000Z'],
      ['2026-11-03T17:15:00.000Z', '2026-11-03T18:45:00.000Z'],
      ['2026-11-10T17:15:00.000Z', '2026-11-10T18:45:00.000Z'],
    ]);
  });

  describe('materialising rows', () => {
    let calendarId: string;

    beforeAll(async () => {
      await db.sync({ force: true });
      calendarId = uuidv4();
      await CalendarEntity.create({ id: calendarId, url_name: 'zone-aware-cal' });
    });

    it('stores the weekly Los Angeles occurrences at 10:15 local across the change', async () => {
      const eventId = uuidv4();
      await EventEntity.create({ id: eventId, calendar_id: calendarId });

      await service.buildEventInstances(
        eventWith([weeklyLosAngeles()], calendarId, eventId),
        new Date('2026-10-26T00:00:00Z'),
      );

      const rows = await EventInstanceEntity.findAll({
        where: { event_id: eventId },
        order: [['start_time', 'ASC']],
      });
      expect(rows.slice(0, 3).map(r => r.start_time.toISOString())).toEqual([
        '2026-10-27T17:15:00.000Z',
        '2026-11-03T18:15:00.000Z',
        '2026-11-10T18:15:00.000Z',
      ]);
    });
  });
});

describe('scheduleOccursAt', () => {
  const NEW_YORK = 'America/New_York';

  function weekly(start: DateTime, extra: Partial<CalendarEventSchedule> = {}): CalendarEventSchedule {
    const schedule = new CalendarEventSchedule(uuidv4(), start);
    schedule.frequency = EventFrequency.WEEKLY;
    schedule.interval = 1;
    Object.assign(schedule, extra);
    return schedule;
  }

  it('is true only at the start instant of a one-off schedule', () => {
    const start = DateTime.fromObject({ year: 2026, month: 5, day: 4, hour: 18 }, { zone: NEW_YORK });
    const schedule = new CalendarEventSchedule(uuidv4(), start);

    expect(scheduleOccursAt(schedule, schedule, start.toJSDate())).toBe(true);
    expect(scheduleOccursAt(schedule, schedule, start.plus({ weeks: 1 }).toJSDate())).toBe(false);
  });

  it('is true at an occurrence of a recurring schedule and false between occurrences', () => {
    const start = DateTime.fromObject({ year: 2026, month: 5, day: 4, hour: 18 }, { zone: NEW_YORK });
    const schedule = weekly(start);

    expect(scheduleOccursAt(schedule, schedule, start.plus({ weeks: 3 }).toJSDate())).toBe(true);
    expect(scheduleOccursAt(schedule, schedule, start.plus({ weeks: 3, days: 1 }).toJSDate())).toBe(false);
    expect(scheduleOccursAt(schedule, schedule, start.plus({ weeks: 3, minutes: 1 }).toJSDate())).toBe(false);
  });

  it('keeps the wall-clock time across a daylight-saving change', () => {
    // 18:00 in New York is 22:00Z in October and 23:00Z after 1 November 2026
    const start = DateTime.fromObject({ year: 2026, month: 10, day: 19, hour: 18 }, { zone: NEW_YORK });
    const schedule = weekly(start);

    expect(scheduleOccursAt(schedule, schedule, new Date('2026-11-02T23:00:00Z'))).toBe(true);
    expect(scheduleOccursAt(schedule, schedule, new Date('2026-11-02T22:00:00Z'))).toBe(false);
  });

  it('steps in the frame schedule\'s zone, not the schedule\'s own', () => {
    const base = new CalendarEventSchedule(
      uuidv4(),
      DateTime.fromObject({ year: 2026, month: 10, day: 1, hour: 9 }, { zone: NEW_YORK }),
    );
    // 19:00 in Berlin is 13:00 in New York; Berlin leaves summer time on 25 October
    const schedule = weekly(DateTime.fromObject({ year: 2026, month: 10, day: 19, hour: 19 }, { zone: 'Europe/Berlin' }));

    expect(scheduleOccursAt(schedule, base, new Date('2026-10-26T17:00:00Z'))).toBe(true);
    expect(scheduleOccursAt(schedule, schedule, new Date('2026-10-26T17:00:00Z'))).toBe(false);
  });

  it('is false past the count or the end date', () => {
    const start = DateTime.fromObject({ year: 2026, month: 5, day: 4, hour: 18 }, { zone: NEW_YORK });
    const counted = weekly(start, { count: 2 });
    const ended = weekly(start, { endDate: start.plus({ weeks: 1 }) });

    for (const schedule of [counted, ended]) {
      expect(scheduleOccursAt(schedule, schedule, start.plus({ weeks: 1 }).toJSDate())).toBe(true);
      expect(scheduleOccursAt(schedule, schedule, start.plus({ weeks: 2 }).toJSDate())).toBe(false);
    }
  });

  it('is false for a start the rule itself does not produce', () => {
    // Monday start, Wednesdays only
    const start = DateTime.fromObject({ year: 2026, month: 5, day: 4, hour: 18 }, { zone: NEW_YORK });
    const schedule = weekly(start, { byDay: ['WE'] });

    expect(scheduleOccursAt(schedule, schedule, start.toJSDate())).toBe(false);
    expect(scheduleOccursAt(schedule, schedule, start.plus({ days: 2 }).toJSDate())).toBe(true);
  });

  it('is false for a schedule with no start or an unreachable ordinal', () => {
    const start = DateTime.fromObject({ year: 2026, month: 5, day: 4, hour: 18 }, { zone: NEW_YORK });
    const unreachable = new CalendarEventSchedule(uuidv4(), start);
    unreachable.frequency = EventFrequency.MONTHLY;
    unreachable.byDay = ['6MO'];

    expect(scheduleOccursAt(new CalendarEventSchedule(uuidv4()), null, start.toJSDate())).toBe(false);
    expect(scheduleOccursAt(unreachable, unreachable, start.toJSDate())).toBe(false);
  });
});

/**
 * What an event's dates cost to work out, measured by the dates rrule's
 * iterator visits and never by a clock.
 */
describe('a repeating schedule with no start', () => {
  const NOW = DateTime.fromISO('2026-12-15T00:00', { zone: 'utc' });
  const OTHER_WEEKDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][DateTime.utc().plus({ days: 3 }).weekday % 7];
  let service: EventInstanceService;
  let sandbox: sinon.SinonSandbox;
  /** One entry for each call that reaches rrule. */
  let calls: number[];

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventInstanceService(new EventEmitter());
    calls = spyOnRRuleVisits(sandbox);
  });

  afterEach(() => {
    sandbox.restore();
  });

  function schedule(startIso: string, fields: Partial<CalendarEventSchedule> = {}): CalendarEventSchedule {
    return Object.assign(new CalendarEventSchedule(uuidv4(), DateTime.fromISO(startIso, { zone: 'utc' })), { interval: 1 }, fields);
  }

  /** A schedule as its stored row gives it, with no start date. */
  function startless(fields: { frequency: EventFrequency; interval?: number; by_day?: string; is_exclusion?: boolean }): CalendarEventSchedule {
    return EventScheduleEntity.build({
      id: uuidv4(), timezone: 'UTC', interval: 1, count: 0, is_exclusion: false, ...fields,
    } as Parameters<typeof EventScheduleEntity.build>[0]).toModel();
  }

  /** The same schedule holding a start that could not be read, as one just parsed can. */
  function unreadable(s: CalendarEventSchedule): CalendarEventSchedule {
    s.startDate = DateTime.fromISO('someday');
    return s;
  }

  function eventWith(...schedules: CalendarEventSchedule[]): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = schedules;
    return event;
  }

  function generate(event: CalendarEvent): string[] {
    return service['generateInstances'](event, NOW.toJSDate(), 6).map(i => i.start.toUTC().toISO()!);
  }

  const rows: [string, () => CalendarEventSchedule][] = [
    ['weekly', () => startless({ frequency: EventFrequency.WEEKLY, by_day: 'MO' })],
    ['daily', () => startless({ frequency: EventFrequency.DAILY, interval: 7, by_day: OTHER_WEEKDAY })],
    ['yearly', () => startless({ frequency: EventFrequency.YEARLY })],
    ['a start that cannot be read', () => unreadable(startless({ frequency: EventFrequency.DAILY }))],
  ];

  it.each(rows)('gives its event no dates: %s', async (_name, build) => {
    const s = build();

    expect(generate(eventWith(s))).toEqual([]);
    expect(await service.listUpcomingOccurrences(eventWith(s), NOW, 5)).toEqual({ occurrences: [], hasMore: false });
    expect(calls).toEqual([]);
  });

  it.each(rows)('has no dates of its own: %s', (_name, build) => {
    const s = build();
    const base = schedule('2026-12-14T10:00');

    expect(expandScheduleOccurrences(s, base, null, 5)).toEqual([]);
    expect(scheduleOccursAt(s, base, new Date('2026-12-21T10:00:00Z'))).toBe(false);
    expect(calls).toEqual([]);
  });

  it('leaves the dates of the event\'s other schedules as they are', () => {
    const starts = generate(eventWith(
      startless({ frequency: EventFrequency.DAILY }),
      schedule('2026-12-16T10:00', { frequency: EventFrequency.WEEKLY, count: 2 }),
      schedule('2026-12-21T10:00'),
    ));

    expect(starts).toEqual(['2026-12-16T10:00:00.000Z', '2026-12-21T10:00:00.000Z', '2026-12-23T10:00:00.000Z']);
    // The weekly rule alone.
    expect(calls).toHaveLength(1);
  });

  it('hides none of the event\'s dates when it is a cancellation', () => {
    const series = schedule('2026-12-16T10:00', { frequency: EventFrequency.DAILY, count: 3 });
    const cancellation = startless({ frequency: EventFrequency.DAILY, is_exclusion: true });
    expect(cancellation.hideFromPublic).toBe(true);

    expect(generate(eventWith(series, schedule('2026-12-21T10:00'), cancellation))).toEqual([
      '2026-12-16T10:00:00.000Z', '2026-12-17T10:00:00.000Z', '2026-12-18T10:00:00.000Z', '2026-12-21T10:00:00.000Z',
    ]);
    expect(calls).toHaveLength(1);
  });
});

describe('EventInstanceService expansion cost', () => {
  const { DAILY, WEEKLY, MONTHLY, YEARLY } = EventFrequency;
  const NOW = DateTime.fromISO('2026-12-15T00:00', { zone: 'utc' });
  const CHICAGO = 'America/Chicago';
  let service: EventInstanceService;
  let sandbox: sinon.SinonSandbox;
  let visits: number[];

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventInstanceService(new EventEmitter());
    service.setConfigurationInterface(settingsWithInstanceMonths('6'));
    visits = spyOnRRuleVisits(sandbox);
  });

  afterEach(() => {
    sandbox.restore();
  });

  type ScheduleFields = Partial<Pick<CalendarEventSchedule,
    'id' | 'frequency' | 'interval' | 'count' | 'byDay' | 'isExclusion' | 'hideFromPublic' | 'endDate'>>;

  function schedule(startIso: string, fields: ScheduleFields = {}, zone = 'utc'): CalendarEventSchedule {
    const s = new CalendarEventSchedule(uuidv4(), DateTime.fromISO(startIso, { zone }));
    return Object.assign(s, { interval: fields.frequency ? 1 : 0 }, fields);
  }

  function eventWith(...schedules: CalendarEventSchedule[]): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = schedules;
    return event;
  }

  function generate(event: CalendarEvent, now = NOW): string[] {
    return service['generateInstances'](event, now.toJSDate(), 6).map(i => i.start.toUTC().toISO()!);
  }

  async function upcoming(event: CalendarEvent, limit: number, after = NOW) {
    const { occurrences, hasMore } = await service.listUpcomingOccurrences(event, after, limit);
    return { starts: occurrences.map(o => o.start.toISO()), hasMore };
  }

  const total = () => visits.reduce((sum, n) => sum + n, 0);

  it('is measured by a spy that counts every date visited', () => {
    new rrule.RRule({ freq: rrule.RRule.DAILY, dtstart: NOW.toJSDate(), count: 365 }).all();
    expect(visits).toEqual([365]);
  });

  it('expands a daily event from the year 100 without walking from it', () => {
    const starts = generate(eventWith(schedule('0100-03-01T10:00', { frequency: DAILY })));

    expect(starts[0]).toBe('2026-12-15T10:00:00.000Z');
    expect(starts[1]).toBe('2026-12-16T10:00:00.000Z');
    expect(starts.length).toBeGreaterThan(180);
    expect(starts.length).toBeLessThan(190);
    expect(total()).toBeLessThan(200);
  });

  it('keeps an old series\' wall time across a daylight-saving change', () => {
    const starts = generate(eventWith(schedule('1950-01-02T19:00', { frequency: WEEKLY }, CHICAGO)),
      DateTime.fromISO('2027-03-07T00:00', { zone: CHICAGO }));

    // Mondays; US daylight saving starts on 14 March 2027.
    expect(starts.slice(0, 2)).toEqual(['2027-03-09T01:00:00.000Z', '2027-03-16T00:00:00.000Z']);
  });

  it('keeps an old monthly or yearly series\' day and wall time in a daylight-saving zone', () => {
    const newYear = DateTime.fromISO('2027-01-01T00:00', { zone: CHICAGO });

    // 19:00 on 31 January (standard time), then 31 March and 31 May (daylight time).
    expect(generate(eventWith(schedule('1950-01-31T19:00', { frequency: MONTHLY }, CHICAGO)), newYear))
      .toEqual(['2027-02-01T01:00:00.000Z', '2027-04-01T00:00:00.000Z', '2027-06-01T00:00:00.000Z']);
    // 20 March was in standard time in 1950 and is in daylight time in 2027.
    expect(generate(eventWith(schedule('1950-03-20T19:00', { frequency: YEARLY }, CHICAGO)), newYear))
      .toEqual(['2027-03-21T00:00:00.000Z']);
    expect(Math.max(...visits)).toBeLessThan(15);
  });

  describe('a rule that can never match a date', () => {
    // 2026-12-10 is a Thursday.
    const never: [string, string, ScheduleFields][] = [
      ['every 7 days on another weekday', '2026-12-10T10:00', { frequency: DAILY, interval: 7, byDay: ['MO'] }],
      ['the same, counted', '2026-12-10T10:00', { frequency: DAILY, interval: 7, byDay: ['MO'], count: 5 }],
      ['monthly, mixing plain and ordinal weekdays', '2026-12-10T10:00', { frequency: MONTHLY, byDay: ['MO', '1TU'] }],
      ['yearly, mixing plain and ordinal weekdays', '2026-12-10T10:00', { frequency: YEARLY, byDay: ['MO', '1TU'] }],
      ['a fifth Monday every second, odd February', '2025-02-10T10:00', { frequency: MONTHLY, interval: 24, byDay: ['5MO'] }],
    ];

    it.each(never)('contributes nothing without calling rrule: %s', async (_name, start, fields) => {
      const s = schedule(start, fields);
      const oneOff = schedule('2026-12-21T10:00');
      const exclusion = schedule(start, { ...fields, isExclusion: true, hideFromPublic: true });

      expect(generate(eventWith(s))).toEqual([]);
      expect((await upcoming(eventWith(s), 5)).starts).toEqual([]);
      expect(expandScheduleOccurrences(s, s, null, 5)).toEqual([]);
      expect(scheduleOccursAt(s, s, new Date('2026-12-21T10:00:00Z'))).toBe(false);
      expect(generate(eventWith(oneOff, exclusion))).toEqual(['2026-12-21T10:00:00.000Z']);
      expect(generate(eventWith(...Array.from({ length: 100 }, () => schedule(start, fields))))).toEqual([]);
      expect(visits).toEqual([]);
    });

    it('takes the start\'s weekday in the event\'s zone', () => {
      // Sunday evening in Chicago, Monday in UTC.
      const sundays = schedule('2026-12-13T20:00', { frequency: DAILY, interval: 7, byDay: ['SU'] }, CHICAGO);
      expect(expandScheduleOccurrences(sundays, sundays, null, 1)).toHaveLength(1);
    });
  });

  it('visits a bounded number of dates for 100 daily schedules with 1,000 cancellations', () => {
    const first = DateTime.fromISO('2026-12-15T10:00', { zone: 'utc' });
    const event = eventWith(
      ...Array.from({ length: 100 }, () => schedule('1900-01-01T10:00', { frequency: DAILY })),
      ...Array.from({ length: 1000 }, (_, i) =>
        schedule(first.plus({ days: i - 900 }).toISO()!, { isExclusion: true, hideFromPublic: true })),
    );

    // Days -900 to 99 from the 15th are cancelled.
    expect(generate(event)[0]).toBe(first.plus({ days: 100 }).toISO());
    expect(total()).toBeLessThan(100 * 200);
  });

  it('gives every date of 100 daily schedules at different minutes the base schedule\'s length', () => {
    const first = DateTime.fromISO('2026-12-15T10:00', { zone: 'utc' });
    const slot = (i: number) => first.plus({ days: Math.floor(i / 100), minutes: i % 100 });
    const event = eventWith(
      ...Array.from({ length: 100 }, (_, minute) => {
        const start = first.plus({ minutes: minute });
        return Object.assign(schedule(start.toISO()!, { frequency: DAILY, count: 20 }), {
          eventEndTime: start.plus({ minutes: minute === 0 ? 45 : 10 }),
        });
      }),
      // Every date of the first ten days.
      ...Array.from({ length: 1000 }, (_, i) =>
        schedule(slot(i).toISO()!, { isExclusion: true, hideFromPublic: true })),
    );

    const instances = service['generateInstances'](event, NOW.toJSDate(), 6);

    expect(instances).toHaveLength(100 * 20 - 1000);
    expect(new Set(instances.map(i => i.start.toMillis())).size).toBe(instances.length);
    expect(instances.filter(i => i.end!.diff(i.start, 'minutes').minutes !== 45)).toEqual([]);
  });

  describe('a daily or weekly rule with a step longer than a year', () => {
    // 2026-12-21 is a Monday, one interval after each of these starts; 367 days before it is a Friday.
    const DATE = '2026-12-21T10:00:00.000Z';
    const day = DateTime.fromISO(DATE, { zone: 'utc' });
    const daysBefore = day.minus({ days: 367 }).toISO()!;
    const weeksBefore = day.minus({ weeks: 53 }).toISO()!;
    const long: [string, string, ScheduleFields][] = [
      ['daily', daysBefore, { frequency: DAILY, interval: 367 }],
      ['weekly', weeksBefore, { frequency: WEEKLY, interval: 53 }],
    ];
    const withOptions: typeof long = [
      ['daily on some weekdays', daysBefore, { frequency: DAILY, interval: 367, byDay: ['MO', 'FR'] }],
      ['daily, counted', daysBefore, { frequency: DAILY, interval: 367, count: 2 }],
      ['daily, counted past the steps an event may take', daysBefore, { frequency: DAILY, interval: 367, count: 1_000_000 }],
      ['daily, with an end date', daysBefore, { frequency: DAILY, interval: 367, endDate: day.plus({ days: 1 }) }],
      ['weekly on a weekday', weeksBefore, { frequency: WEEKLY, interval: 53, byDay: ['MO'] }],
    ];

    it.each([...long, ...withOptions])('gives its dates without calling rrule: %s', async (_name, start, fields) => {
      const s = schedule(start, fields);
      const event = eventWith(s);

      expect(generate(event)).toEqual([DATE]);
      expect((await upcoming(event, 1)).starts).toEqual([DATE]);
      expect(service.hasEnded(event, NOW)).toBe(false);
      expect(expandScheduleOccurrences(s, s, null, 2).map(d => d.toISOString())).toEqual([start, DATE]);
      expect(expandScheduleOccurrences(s, s, day.toJSDate(), 10)).toHaveLength(2);
      expect(scheduleOccursAt(s, s, day.toJSDate())).toBe(true);
      expect(scheduleOccursAt(s, s, day.plus({ days: 1 }).toJSDate())).toBe(false);
      expect(visits).toEqual([]);
    });

    it.each(long)('hides its dates without calling rrule: %s', async (_name, start, fields) => {
      const event = eventWith(
        schedule(DATE),
        schedule('2026-12-22T10:00'),
        schedule(start, { ...fields, isExclusion: true, hideFromPublic: true }),
      );

      expect(generate(event)).toEqual(['2026-12-22T10:00:00.000Z']);
      expect((await upcoming(event, 5)).starts).toEqual(['2026-12-22T10:00:00.000Z']);
      expect(visits).toEqual([]);
    });

    it.each(long)('leaves the dates of the event\'s other schedules as they are: %s', async (_name, start, fields) => {
      const event = eventWith(
        schedule(start, fields),
        schedule('2026-12-16T12:00', { frequency: WEEKLY, endDate: day.plus({ days: 3 }) }),
      );

      expect(generate(event)).toEqual(['2026-12-16T12:00:00.000Z', DATE, '2026-12-23T12:00:00.000Z']);
      // The ordinary rule alone.
      expect(visits).toEqual([2]);
    });

    it('does not stop the search for a later date of another schedule', async () => {
      const event = eventWith(
        ...Array.from({ length: 100 }, () => schedule('0100-01-01T10:00', { frequency: WEEKLY, interval: 1000, byDay: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] })),
        schedule('2070-01-01T10:00'),
      );

      expect((await upcoming(event, 50)).starts).toContain('2070-01-01T10:00:00.000Z');
      expect(visits).toEqual([]);
    });

    it.each<[string, ScheduleFields]>([
      ['366 days', { frequency: DAILY, interval: 366 }],
      ['52 weeks', { frequency: WEEKLY, interval: 52 }],
      ['1,000 months', { frequency: MONTHLY, interval: 1000 }],
      ['1,000 years', { frequency: YEARLY, interval: 1000 }],
    ])('leaves every other rule to rrule: every %s', (_name, fields) => {
      expect(generate(eventWith(schedule('2026-12-20T10:00', fields)))).toEqual(['2026-12-20T10:00:00.000Z']);
      expect(visits).toHaveLength(1);
    });
  });

  describe('intervals and counts of a billion', () => {
    it('expands an interval of a billion to its first date only', () => {
      const event = eventWith(schedule('2026-12-20T10:00', { frequency: DAILY, interval: 1_000_000_000 }));
      expect(generate(event)).toEqual(['2026-12-20T10:00:00.000Z']);
      expect(total()).toBeLessThan(5);
    });

    it('bounds a count of a billion by the steps an event may take', () => {
      // 10,000 days from 2000-01-01 end in May 2027, so the walk reaches the window.
      const starts = generate(eventWith(schedule('2000-01-01T10:00', { frequency: DAILY, count: 1_000_000_000 })));
      expect(starts.at(-1)).toBe('2027-05-18T10:00:00.000Z');
      expect(total()).toBeLessThanOrEqual(MAX_COUNTED_STEPS);
      expect(total()).toBeGreaterThan(0);
    });
  });

  describe('the counted steps of one event', () => {
    const dayOf = (n: number) => DateTime.fromISO('2000-01-01T10:00', { zone: 'utc' }).plus({ days: n - 1 });

    /** Whether the nth date of a daily series from 2000-01-01 10:00 is one of the event's. */
    function hasNth(event: CalendarEvent, n: number): boolean {
      try {
        eventInstanceInternals(service).assertDateMatchesOccurrence.call(service, event, dayOf(n));
        return true;
      }
      catch (err) {
        if (err instanceof InvalidOccurrenceDateError) return false;
        throw err;
      }
    }

    it('are enough for a series at the limit, and end one past it there', () => {
      const atLimit = eventWith(schedule('2000-01-01T10:00', { frequency: DAILY, count: MAX_COUNTED_STEPS }));
      expect(hasNth(atLimit, MAX_COUNTED_STEPS)).toBe(true);
      expect(hasNth(atLimit, MAX_COUNTED_STEPS + 1)).toBe(false);

      const past = eventWith(schedule('2000-01-01T10:00', { frequency: DAILY, count: MAX_COUNTED_STEPS + 1 }));
      expect(hasNth(past, MAX_COUNTED_STEPS)).toBe(true);
      expect(hasNth(past, MAX_COUNTED_STEPS + 1)).toBe(false);
    });

    it('never carry a series past its own count', () => {
      // Seven steps a date at worst puts 2,000 Mondays to Fridays over the
      // limit, though they take only 2,800.
      const weekdays = schedule('2000-01-03T10:00', {
        frequency: DAILY, byDay: ['MO', 'TU', 'WE', 'TH', 'FR'], count: 2000,
      });
      const last = expandScheduleOccurrences(weekdays, weekdays, null, 2000)[1999];
      const next = DateTime.fromJSDate(last, { zone: 'utc' }).plus({ days: 3 });

      expect(scheduleOccursAt(weekdays, weekdays, last)).toBe(true);
      expect(next.weekday).toBe(1);
      expect(scheduleOccursAt(weekdays, weekdays, next.toJSDate())).toBe(false);
    });

    it('can end a series before its count does', () => {
      // Every seventh step is a Monday, so 10,000 steps hold 1,429 of the 5,000.
      const start = DateTime.fromISO('2000-01-03T10:00', { zone: 'utc' });
      const mondays = schedule('2000-01-03T10:00', { frequency: DAILY, byDay: ['MO'], count: 5000 });
      const dates = service['rrules'](eventWith(mondays)).between(start.toJSDate(), new Date('2060-01-01T00:00:00Z'));

      expect(dates).toHaveLength(1429);
      expect(dates.at(-1)).toEqual(start.plus({ weeks: 1428 }).toJSDate());
    });

    it('are shared in start order, whatever order the schedules load in', () => {
      const build = (): CalendarEventSchedule[] => [
        schedule('2000-01-01T10:00', { id: 'a', frequency: DAILY, count: 6000 }),
        schedule('2000-01-01T12:00', { id: 'b', frequency: DAILY, count: 6000 }),
        schedule('2000-01-01T14:00', { id: 'c', frequency: DAILY, count: 6000 }),
      ];
      const window = [new Date('2000-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z')] as const;
      const expand = (order: number[]) => {
        const all = build();
        visits.length = 0;
        return service['rrules'](eventWith(...order.map(i => all[i]))).between(...window);
      };

      const dates = expand([0, 1, 2]);
      const atHour = (hour: number) => dates.filter(d => d.getUTCHours() === hour).length;
      expect([atHour(10), atHour(12), atHour(14)]).toEqual([6000, 4000, 0]);
      expect(total()).toBeLessThanOrEqual(MAX_COUNTED_STEPS);
      expect(expand([2, 0, 1])).toEqual(dates);
      expect(expand([1, 2, 0])).toEqual(dates);
    });

    it('never cut a counted exclusion short: it hides its dates and may hide more', () => {
      const event = eventWith(
        schedule('2000-01-01T10:00', { frequency: DAILY }),
        // The until is ignored beside a count, so it must not end the hiding.
        schedule('2000-01-01T10:00', {
          frequency: DAILY, count: 12000, isExclusion: true, hideFromPublic: true,
          endDate: DateTime.fromISO('2001-01-01T00:00', { zone: 'utc' }),
        }),
      );

      expect(hasNth(event, 1)).toBe(false);
      expect(hasNth(event, 11999)).toBe(false);
      // Past its own count too: it has lost its end.
      expect(hasNth(event, 12005)).toBe(false);
      expect(Math.max(...visits)).toBeLessThan(MAX_COUNTED_STEPS);
    });

    it('leave a counted exclusion within them its end', () => {
      const event = eventWith(
        schedule('2000-01-01T10:00', { frequency: DAILY }),
        schedule('2000-01-01T10:00', { frequency: DAILY, count: 10, isExclusion: true, hideFromPublic: true }),
      );

      expect(hasNth(event, 10)).toBe(false);
      expect(hasNth(event, 11)).toBe(true);
    });
  });

  describe('a stored copy of another server\'s event', () => {
    /** One-offs at 10:00 on successive days from 2090-01-01, after any run of these tests. */
    const farDays = (n: number) => Array.from({ length: n }, (_, i) =>
      schedule(DateTime.fromISO('2090-01-01T10:00').plus({ days: i }).toISO({ includeOffset: false })!));
    const window = [new Date('1800-01-01T00:00:00Z'), new Date('2200-01-01T00:00:00Z')] as const;

    function remoteWith(...schedules: CalendarEventSchedule[]): CalendarEvent {
      const event = new CalendarEvent(uuidv4(), null);
      event.schedules = schedules;
      return event;
    }

    it('expands from 100 of 5,000 schedules and keeps all 5,000', () => {
      const event = remoteWith(...farDays(5000).reverse());
      const before = [...event.schedules];

      const dates = service['rrules'](event).between(...window);

      expect(dates).toHaveLength(100);
      expect(dates[0]).toEqual(new Date('2090-01-01T10:00:00Z'));
      expect(dates[99]).toEqual(new Date('2090-04-10T10:00:00Z'));
      expect(event.schedules).toEqual(before);
    });

    it('expands from all 150 when the event is this server\'s own', () => {
      expect(service['rrules'](eventWith(...farDays(150))).between(...window)).toHaveLength(150);
    });

    it('leaves out the schedules an inbound event may not store, and only there', () => {
      const schedules = [
        ...farDays(2),
        schedule('1899-12-31T10:00', { frequency: YEARLY }),
        schedule('2090-01-01T10:00', { frequency: DAILY, isExclusion: true, hideFromPublic: true }),
      ];

      expect(service['rrules'](remoteWith(...schedules)).between(...window)).toHaveLength(2);
      const own = service['rrules'](eventWith(...schedules)).between(...window);
      expect(own[0]).toEqual(new Date('1899-12-31T10:00:00Z'));
      expect(own).not.toContainEqual(new Date('2090-01-01T10:00:00Z'));
    });

    it('keeps wall time in the zone of the earliest schedule left after filtering', () => {
      const weekly = schedule('2090-01-02T10:00', { frequency: WEEKLY }, CHICAGO);
      const ancient = schedule('1899-01-01T10:00', { frequency: YEARLY }, 'Asia/Tokyo');
      const july = [new Date('2090-07-03T00:00:00Z'), new Date('2090-07-04T00:00:00Z')] as const;

      // 10:00 in Chicago in daylight time; stepping in Tokyo's zone would give 16:00Z.
      expect(service['rrules'](remoteWith(ancient, weekly)).between(...july)).toEqual([new Date('2090-07-03T15:00:00Z')]);
    });

    describe('with 1,001 cancellations, on the date of the one trimmed from the expansion', () => {
      const last = DateTime.fromISO('2090-01-01T10:00', { zone: 'utc' }).plus({ days: 1000 });

      function cancelledEvent(hideFromPublic: boolean): CalendarEvent {
        const days = farDays(1001);
        const event = remoteWith(days[1000], ...days.map(({ startDate }) =>
          Object.assign(new CalendarEventSchedule(uuidv4(), startDate!), { isExclusion: true, hideFromPublic })));
        // The expansion no longer knows the date is cancelled; the readers below must.
        expect(service['rrules'](event).between(...window)).toEqual([last.toJSDate()]);
        return event;
      }

      it('still hides or marks a stored instance', () => {
        const hidden = new CalendarEventInstance(uuidv4(), cancelledEvent(true), last, null);
        expect(service['dropHiddenCancellations']([hidden])).toEqual([]);

        const shown = new CalendarEventInstance(uuidv4(), cancelledEvent(false), last, null);
        service['markShownCancellations']([shown]);
        expect(shown.isCancelled).toBe(true);
      });

      it.each([[true, 'hidden'], [false, 'cancelled-shown']])('still lists it as cancelled when hidden is %s', async (hide, state) => {
        const { occurrences } = await service.listUpcomingOccurrences(cancelledEvent(hide), last.minus({ hours: 1 }), 5);
        expect(occurrences.map(o => [o.start.toISO(), o.state])).toEqual([[last.toISO(), state]]);
      });

      it.each([true, false])('is not stored as taking place by its dated page when hidden is %s', async (hide) => {
        const source = cancelledEvent(hide);
        const entity = EventEntity.build({ id: source.id, calendar_id: null });
        entity.setDataValue('schedules', source.schedules.map(s => EventScheduleEntity.fromModel(s)) as never);
        sandbox.stub(EventInstanceEntity, 'findOne').resolves(null);
        sandbox.stub(EventEntity, 'findByPk').resolves(entity);
        sandbox.stub(service['categoryService'], 'getEventCategories').resolves([]);
        sandbox.stub(eventInstanceInternals(service), 'fetchRemoteSourceActorMap').resolves(new Map());
        const count = sandbox.stub(EventInstanceEntity, 'count').rejects(new Error('about to store the date'));

        const instance = await service.findOrMaterializeInstanceWithDetails(source.id, last);

        expect(instance?.isCancelled ?? null).toBe(hide ? null : true);
        expect(count.called).toBe(false);
      });
    });
  });

  describe('a stored row whose numbers make no sense', () => {
    function stored(fields: { interval: unknown; count: unknown; end_date?: Date }): CalendarEvent {
      const row = EventScheduleEntity.build({
        id: uuidv4(),
        timezone: 'UTC',
        start_date: new Date('2026-12-15T10:00:00Z'),
        frequency: DAILY,
        is_exclusion: false,
        ...fields,
      } as Parameters<typeof EventScheduleEntity.build>[0]);
      return eventWith(row.toModel());
    }

    it.each([0, -1, 1.5, 'often'])('repeats every day for an interval of %s', async (interval) => {
      const { starts } = await upcoming(stored({ interval, count: 0 }), 2);
      expect(starts).toEqual(['2026-12-15T10:00:00.000Z', '2026-12-16T10:00:00.000Z']);
    });

    it.each([-1, 1.5])('keeps an exclusion with a count of %s hiding past its end date', async (count) => {
      const event = stored({ interval: 1, count, end_date: new Date('2026-12-17T10:00:00Z') });
      event.schedules[0].isExclusion = true;
      event.schedules.push(schedule('2026-12-15T10:00', { frequency: DAILY }));

      expect(generate(event)).toEqual([]);
    });

    it('ends an exclusion with no count on its end date', () => {
      const event = stored({ interval: 1, count: 0, end_date: new Date('2026-12-17T10:00:00Z') });
      event.schedules[0].isExclusion = true;
      event.schedules.push(schedule('2026-12-15T10:00', { frequency: DAILY }));

      expect(generate(event)[0]).toBe('2026-12-18T10:00:00.000Z');
    });

    it.each([-1, 1.5])('ignores a count of %s and ends on its end date', async (count) => {
      const event = stored({ interval: 1, count, end_date: new Date('2026-12-17T10:00:00Z') });
      expect(await upcoming(event, 10)).toEqual({
        starts: ['2026-12-15T10:00:00.000Z', '2026-12-16T10:00:00.000Z', '2026-12-17T10:00:00.000Z'],
        hasMore: false,
      });
    });
  });

  describe('the next occurrences', () => {
    it('are empty for a series wholly hidden by a recurring exclusion', async () => {
      const event = eventWith(
        schedule('2020-01-01T10:00', { frequency: DAILY }),
        // Starts before NOW, so its own start is not listed as a hidden date.
        schedule('2020-01-01T10:00', { frequency: DAILY, isExclusion: true, hideFromPublic: true }),
      );

      expect(await upcoming(event, 10)).toEqual({ starts: [], hasMore: false });
      // Both rules once per window: never once per hidden date.
      expect(visits).toHaveLength(2 * UPCOMING_WINDOW_YEARS.length);
      expect(Math.max(...visits)).toBeLessThan(MAX_WALK_DATES);
    });

    it('stop widening the search once a window has visited MAX_WALK_DATES dates', async () => {
      const event = eventWith(
        ...Array.from({ length: 3 }, () => schedule('2020-01-01T10:00', { frequency: DAILY })),
        schedule('2020-01-01T10:00', { frequency: DAILY, isExclusion: true, hideFromPublic: true }),
      );

      expect((await upcoming(event, 10)).starts).toEqual([]);
      // Four rules a window: the 25-year one visits about 36,000 dates.
      expect(visits).toHaveLength(4 * 3);
      expect(UPCOMING_WINDOW_YEARS.length).toBeGreaterThan(3);
    });

    it('say whether there are more at the edge of the limit', async () => {
      const event = eventWith(schedule('2026-12-15T10:00', { frequency: WEEKLY, count: 5 }));
      const { starts, hasMore } = await upcoming(event, 5);
      expect(starts).toHaveLength(5);
      expect(hasMore).toBe(false);
      expect((await upcoming(event, 4)).hasMore).toBe(true);
    });

    it('start strictly after the date asked from', async () => {
      const event = eventWith(schedule('2026-12-15T10:00', { frequency: DAILY }));
      const { starts } = await upcoming(event, 1, DateTime.fromISO('2026-12-15T10:00', { zone: 'utc' }));
      expect(starts).toEqual(['2026-12-16T10:00:00.000Z']);
    });

    it('are looked for 50 years ahead and no further', async () => {
      expect((await upcoming(eventWith(schedule('2056-12-15T10:00')), 1)).starts).toEqual(['2056-12-15T10:00:00.000Z']);
      expect((await upcoming(eventWith(schedule('2056-12-15T10:00', { frequency: DAILY })), 1)).starts)
        .toEqual(['2056-12-15T10:00:00.000Z']);
      expect((await upcoming(eventWith(schedule('2086-12-15T10:00')), 1)).starts).toEqual([]);
      expect((await upcoming(eventWith(schedule('2086-12-15T10:00', { frequency: DAILY })), 1)).starts).toEqual([]);
    });
  });

  describe('a daily series from 1900 checked at a date in 9999', () => {
    const PROBE = DateTime.fromISO('9999-12-29T10:00', { zone: 'utc' });
    const untilFar = () => schedule('1900-01-01T10:00', {
      frequency: DAILY, endDate: DateTime.fromISO('9999-12-30T00:00', { zone: 'utc' }),
    });
    const counted = () => schedule('1900-01-01T10:00', { frequency: DAILY, count: 1_000_000_000 });

    /** The dated page's lookup; true when it answers with an instance at the probe. */
    async function datedLookup(s: CalendarEventSchedule): Promise<boolean> {
      const eventId = uuidv4();
      const event = EventEntity.build({ id: eventId, calendar_id: uuidv4() });
      event.setDataValue('schedules', [EventScheduleEntity.build({
        id: s.id,
        event_id: eventId,
        timezone: 'UTC',
        start_date: s.startDate!.toJSDate(),
        end_date: s.endDate?.toJSDate() ?? null,
        frequency: s.frequency,
        interval: s.interval,
        count: s.count,
        is_exclusion: false,
      } as Parameters<typeof EventScheduleEntity.build>[0])]);
      const row = EventInstanceEntity.build({
        id: uuidv4(), event_id: eventId, calendar_id: event.calendar_id, start_time: PROBE.toJSDate(), end_time: null,
      });
      row.event = event;

      sandbox.stub(service['categoryService'], 'getEventCategories').resolves([]);
      sandbox.stub(eventInstanceInternals(service), 'fetchRemoteSourceActorMap').resolves(new Map());
      sandbox.stub(EventInstanceEntity, 'findOne').onFirstCall().resolves(null).onSecondCall().resolves(row);
      sandbox.stub(EventEntity, 'findByPk').resolves(event);
      sandbox.stub(EventInstanceEntity, 'count').resolves(0);
      sandbox.stub(EventInstanceEntity.prototype, 'save').resolves();

      const instance = await service.findOrMaterializeInstanceWithDetails(eventId, PROBE);
      return instance?.start.toMillis() === PROBE.toMillis();
    }

    it('finds the occurrence of one with an until in 9999, visiting a handful of dates', async () => {
      expect(await datedLookup(untilFar())).toBe(true);
      expect((await service.findSameDayOccurrence(eventWith(untilFar()), PROBE))?.toMillis()).toBe(PROBE.toMillis());
      expect(visits).toHaveLength(2);
      expect(Math.max(...visits)).toBeLessThan(10);
    });

    it('finds none for one with a count of a billion, visiting no more than the counted steps', async () => {
      expect(await datedLookup(counted())).toBe(false);
      expect(await service.findSameDayOccurrence(eventWith(counted()), PROBE)).toBeNull();
      // The steps run out in 1927, so neither lookup has anything to walk.
      expect(visits).toEqual([]);
    });
  });
});

describe('occurrenceEndTime', () => {
  const NEW_YORK = 'America/New_York';

  function eventWith(base: CalendarEventSchedule, ...others: CalendarEventSchedule[]): CalendarEvent {
    const event = new CalendarEvent(uuidv4(), uuidv4());
    event.schedules = [...others, base];
    return event;
  }

  it('applies the base schedule\'s duration to any occurrence of the event', () => {
    const start = DateTime.fromObject({ year: 2026, month: 5, day: 4, hour: 18 }, { zone: NEW_YORK });
    const base = new CalendarEventSchedule(uuidv4(), start);
    base.eventEndTime = start.plus({ hours: 1, minutes: 30, seconds: 15 });
    const extra = new CalendarEventSchedule(uuidv4(), start.plus({ days: 40 }));

    const end = occurrenceEndTime(eventWith(base, extra), extra.startDate!);

    expect(end?.toISO()).toBe(extra.startDate!.plus({ hours: 1, minutes: 30, seconds: 15 }).toISO());
  });

  it('keeps the wall-clock end on the night the clocks change', () => {
    // 22:00 to 03:00; on 1 November 2026 New York repeats an hour, so the
    // occurrence that starts on 31 October lasts six real hours
    const start = DateTime.fromObject({ year: 2026, month: 10, day: 24, hour: 22 }, { zone: NEW_YORK });
    const base = new CalendarEventSchedule(uuidv4(), start);
    base.eventEndTime = start.plus({ hours: 5 });

    const end = occurrenceEndTime(eventWith(base), start.plus({ weeks: 1 }));

    expect(end?.toFormat('yyyy-MM-dd HH:mm')).toBe('2026-11-01 03:00');
    expect(end!.diff(start.plus({ weeks: 1 })).as('hours')).toBe(6);
  });

  it('returns the end in the zone of the start it was given', () => {
    const start = DateTime.fromObject({ year: 2026, month: 5, day: 4, hour: 18 }, { zone: NEW_YORK });
    const base = new CalendarEventSchedule(uuidv4(), start);
    base.eventEndTime = start.plus({ hours: 2 });

    const end = occurrenceEndTime(eventWith(base), start.toUTC());

    expect(end?.zoneName).toBe('UTC');
    expect(end?.toMillis()).toBe(start.plus({ hours: 2 }).toMillis());
  });

  it('is null without an end time, with a non-positive duration, or without a base schedule', () => {
    const start = DateTime.fromObject({ year: 2026, month: 5, day: 4, hour: 18 }, { zone: NEW_YORK });
    const open = new CalendarEventSchedule(uuidv4(), start);
    const backwards = new CalendarEventSchedule(uuidv4(), start);
    backwards.eventEndTime = start.minus({ hours: 1 });

    expect(occurrenceEndTime(eventWith(open), start)).toBeNull();
    expect(occurrenceEndTime(eventWith(backwards), start)).toBeNull();
    expect(occurrenceEndTime(new CalendarEvent(uuidv4(), uuidv4()), start)).toBeNull();
  });
});
