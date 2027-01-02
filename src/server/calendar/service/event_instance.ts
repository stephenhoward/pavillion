import { EventEmitter } from "events";
import config from 'config';
import { v4 as uuidv4 } from 'uuid';
import { Account } from "@/common/model/account";
import { CalendarEvent, CalendarEventSchedule, EventFrequency, compareSchedulesByStart } from "@/common/model/events";
import CalendarEventInstance from "@/common/model/event_instance";
import { EventContentEntity, EventEntity, EventScheduleEntity } from "@/server/calendar/entity/event";
import { EventCategoryAssignmentEntity } from "@/server/calendar/entity/event_category_assignment";
import { EventCategoryEntity, EventCategoryContentEntity } from "@/server/calendar/entity/event_category";
import { EventInstanceEntity } from "@/server/calendar/entity/event_instance";
import { CalendarEntity } from "@/server/calendar/entity/calendar";
import { MediaEntity } from "@/server/media/entity/media";
import { Calendar } from "@/common/model/calendar";
import { DateTime, type Zone } from 'luxon';
import rrule from 'rrule';
import { LocationEntity, LocationContentEntity } from "@/server/calendar/entity/location";
import { LocationSpaceEntity, LocationSpaceContentEntity } from "@/server/calendar/entity/location_space";
import { EventSeriesEntity, EventSeriesContentEntity } from '@/server/calendar/entity/event_series';
import CalendarService from "./calendar";
import CategoryService from "./categories";
import EventService from "./events";
import { Op, literal } from 'sequelize';
import { resolveSourceCalendars, type RepostContext } from '../helper/source_calendar';
// The AP interface module is the only door onto ActivityPub state from this
// domain (DEC-003); `EventSourceActor` is re-exported there for that reason.
import type { default as ActivityPubInterface, EventSourceActor } from '@/server/activitypub/interface';
// Type-only: the configuration module graph reaches isomorphic-dompurify,
// so the interface is injected (setConfigurationInterface) rather than built.
import type ConfigurationInterface from '@/server/configuration/interface';
import { LONGEST_DEFAULT_DATE_RANGE_MONTHS } from '@/common/utils/datePresets';
import {
  EventNotFoundError,
  InsufficientCalendarPermissionsError,
  InvalidOccurrenceDateError,
} from '@/common/exceptions/calendar';
import { createLogger } from '@/server/common/helper/logger';
import {
  dailyRuleNeverMatches,
  fifthWeekdayNeverMatches,
  hasUnreachableByDayOrdinal,
  mixedByDayNeverMatches,
  parseByDayEntry,
} from '@/common/utils/recurrence-by-day';
import {
  MAX_COUNTED_STEPS,
  MAX_UPCOMING_DATES_PER_REBUILD,
  MAX_WALK_DATES,
  UPCOMING_WINDOW_YEARS,
  capInboundSchedules,
  countedStepsNeeded,
  effectiveCount,
  effectiveInterval,
} from './schedule_limits';
import { filterInboundSchedules } from './inbound_schedules';

const logger = createLogger('calendar');

/** The minutes an event's single-date cancellations fall in, by visibility. */
type CancellationMinutes = { shown: Set<number>; hidden: Set<number> };

/** The UTC minute a start falls in, matching `isSameStoredStart`. */
const minuteOf = (start: DateTime): number => Math.floor(start.toMillis() / 60000);

/**
 * Returns a converter, for use within one listing call, that turns each
 * event's schedule rows into models once. All of an event's instances in that
 * listing get the same array, so it must not be mutated in place.
 */
function createScheduleConverter(): (eventId: string, rows: EventScheduleEntity[]) => CalendarEventSchedule[] {
  const converted = new Map<string, CalendarEventSchedule[]>();
  return (eventId, rows) => {
    let schedules = converted.get(eventId);
    if (!schedules) {
      schedules = rows.map(row => row.toModel());
      converted.set(eventId, schedules);
    }
    return schedules;
  };
}

/**
 * The parent event's has-many rows that every listing and detail query
 * attaches — content (one row per language) and schedules (including
 * exclusion rows). Loaded with `separate: true`, so each is read once per
 * event in its own query. Joined, they would return occurrences x schedules
 * x languages rows for a listing, and schedules x languages for one event.
 * Sequelize honours `separate` under the non-separate belongs-to `event`
 * include.
 */
const PER_EVENT_SEPARATE_INCLUDES = [
  { model: EventContentEntity, separate: true },
  { model: EventScheduleEntity, separate: true },
];

/**
 * Associations eager-loaded onto the parent `EventEntity` by every
 * instance detail-path query (getEventInstanceWithDetails and the three
 * queries in findOrMaterializeInstanceWithDetails). Shared so the paths
 * cannot drift: each must yield the same detail shape, including the
 * series the public instance page links to. Sequelize deep-clones query
 * options, so reusing this array across queries is safe.
 */
const EVENT_DETAIL_INCLUDES = [
  ...PER_EVENT_SEPARATE_INCLUDES,
  { model: LocationEntity, include: [LocationContentEntity] },
  { model: LocationSpaceEntity, include: [LocationSpaceContentEntity] },
  MediaEntity,
  CalendarEntity,
  { model: EventSeriesEntity, include: [EventSeriesContentEntity] },
];

const { RRule, Weekday } = rrule;

/**
 * Default and floor of the forward generation horizon for recurring event
 * expansion, in months from "now".
 *
 * The horizon itself is the `eventInstanceMonths` service setting; this
 * constant is what that setting is floored at, and what is used when the
 * setting cannot be read. It is the longest option in DEFAULT_DATE_RANGES,
 * so a calendar's default range never runs past its materialized rows.
 *
 * Recurring expansions are materialized for a rolling window of
 * [now, {@link generationWindowEnd}]. On each regeneration (event
 * create/update, or the weekly refresh) the window shifts forward and new
 * future occurrences are materialized.
 *
 * Non-recurring single occurrences (rdates) are NOT subject to this window:
 * they are always materialized 1:1 with their schedule, regardless of
 * whether the start is in the past. This preserves stable shareable public
 * URLs (per DEC-004) for one-off events, their per-event ICS downloads, and
 * their OpenGraph / Twitter card meta tags across regenerations.
 *
 * Bounded recurring schedules (those with `count` or `until`) still end
 * where they say; `between()` simply intersects the bounded series with
 * the window.
 */
export const GENERATION_HORIZON_MONTHS = LONGEST_DEFAULT_DATE_RANGE_MONTHS;

/**
 * End of the generation window: `horizonMonths` from `now`, plus one day,
 * counted in UTC so the result does not depend on the server's zone.
 * A default range ends at the end of its last local day, which can fall up
 * to a day past the same instant N months on in UTC; the extra day keeps
 * that last day materialized in every timezone.
 */
export function generationWindowEnd(now: Date, horizonMonths: number): Date {
  return DateTime.fromJSDate(now, { zone: 'utc' }).plus({ months: horizonMonths, days: 1 }).toJSDate();
}

/** Events read per query by {@link EventInstanceService.refreshAllEventInstances}. */
export const REFRESH_PAGE_SIZE = 100;

/**
 * State tag for an entry in {@link UpcomingOccurrencesResult}:
 *   - 'active': produced by the rrule, no matching exclusion row
 *   - 'cancelled-shown': produced by the rrule, matching RECURRENCE-ID-style
 *     shown cancellation (isExclusion=true, hideFromPublic=false)
 *   - 'hidden': matching EXDATE-style hidden cancellation (isExclusion=true,
 *     hideFromPublic=true) — surfaced to the owner so the cancellation can
 *     be restored even though the public calendar does not show it
 */
export type UpcomingOccurrenceState = 'active' | 'cancelled-shown' | 'hidden';

/**
 * DTO returned by {@link EventInstanceService.listUpcomingOccurrences}.
 * Plain data shape — not a domain model.
 */
export interface UpcomingOccurrence {
  start: DateTime;
  state: UpcomingOccurrenceState;
  /**
   * The EventSchedule row id for cancellation entries. Null for `active`
   * entries because active occurrences are produced by the recurring rrule
   * and have no row of their own.
   */
  scheduleId: string | null;
}

export interface UpcomingOccurrencesResult {
  occurrences: UpcomingOccurrence[];
  hasMore: boolean;
}

/**
 * Parses a stored `by_day` entry (e.g. "MO", "1MO", "-1FR") into an rrule
 * Weekday instance suitable for use in `byweekday`.
 *
 * The stored format is an optional signed ordinal (1..5 or -1..-5) followed by
 * a two-letter ISO weekday code. An ordinal, when present, encodes "the Nth
 * occurrence of that weekday in the period" (used with MONTHLY/YEARLY rules to
 * express e.g. "first Monday of the month").
 *
 * Returns null for unparseable input so callers can skip malformed entries
 * rather than silently coerce them into the wrong weekday. The shared
 * {@link parseByDayEntry} validates the day code against the canonical weekday
 * set; rrule's Weekday.fromStr would otherwise silently yield Weekday(-1) for
 * unknown codes rather than throwing.
 */
function parseByDay(entry: string): InstanceType<typeof Weekday> | null {
  const parsed = parseByDayEntry(entry);
  if (!parsed) {
    return null;
  }
  const weekday = Weekday.fromStr(parsed.dayCode as any);
  // nth(0) throws; a zero ordinal is left off like any other that does not apply.
  return parsed.ordinal ? weekday.nth(parsed.ordinal) : weekday;
}

/**
 * The wall-clock frame an event's recurrences are expanded in: the zone of
 * its {@link CalendarEvent.baseSchedule}, or UTC when it has none.
 *
 * rrule reads and steps the UTC fields of a JS Date. A "floating" date
 * carries a wall-clock time of this zone in those fields, so rrule steps
 * local time and a weekly 10:15 stays at 10:15 across a daylight-saving
 * change. rrule's own `tzid` option is not used: it takes offsets from the
 * process zone, so its results would differ between machines.
 *
 * In UTC the frame is the identity.
 */
class WallClockFrame {
  private constructor(private readonly zone: Zone | string) {}

  static of(base: CalendarEventSchedule | null): WallClockFrame {
    return new WallClockFrame(base?.startDate?.zone ?? 'UTC');
  }

  /** The wall-clock time of `dt` in this zone, as a floating date. */
  toFloating(dt: DateTime): Date {
    return dt.setZone(this.zone).setZone('utc', { keepLocalTime: true }).toJSDate();
  }

  /**
   * The instant at which a floating date's wall-clock time occurs in this
   * zone. A wall time skipped by a change (02:30 on a spring-forward night)
   * moves forward by the gap; one that occurs twice takes Luxon's default
   * offset, the earlier of the two.
   */
  fromFloating(date: Date): DateTime {
    return DateTime.fromJSDate(date, { zone: 'utc' }).setZone(this.zone, { keepLocalTime: true });
  }
}

/**
 * Widens a floating query window so it holds every occurrence whose instant
 * lies in the requested one. Larger than any UTC offset change. Floating
 * order is not instant order around a change (a gap-shifted 02:30 lands
 * after 03:00, and the repeated hour maps two instants to one wall time),
 * so floating bounds alone can drop an in-window occurrence; the slack
 * keeps it, and the exact-instant filter afterwards restores correctness.
 */
const FLOATING_WINDOW_SLACK_MS = 2 * 24 * 60 * 60 * 1000;

/** How far ahead `hasEnded` looks for an occurrence still to come: two years. */
const HAS_ENDED_LOOKAHEAD_MS = 2 * 366 * 24 * 60 * 60 * 1000;

/** How far back `hasEnded` looks for an occurrence still in progress: a year. */
const HAS_ENDED_LOOKBACK_MS = 366 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A step of more days than this is longer than a year. */
const DAYS_IN_LEAP_YEAR = 366;

/** The upper bound of an open-ended rule walk: rrule's own last year. */
const END_OF_RRULE_TIME = new Date(Date.UTC(9999, 11, 31));

/**
 * The first day of the period `steps` intervals after the one a rule starts
 * in, at the rule's time of day: a day, a week from Monday (rrule's default
 * week start), a month or a year, by its frequency. Invalid past the range of
 * a JS Date.
 */
function stepStart(rule: InstanceType<typeof RRule>, steps: number): Date {
  const { dtstart, freq, interval } = rule.options;
  const date = new Date(dtstart!);
  const periods = steps * interval;
  const [year, month, day] = [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()];
  if (freq === RRule.YEARLY) {
    date.setUTCFullYear(year + periods, 0, 1);
  }
  else if (freq === RRule.MONTHLY) {
    date.setUTCFullYear(year, month + periods, 1);
  }
  else if (freq === RRule.WEEKLY) {
    date.setUTCFullYear(year, month, day - (date.getUTCDay() + 6) % 7 + 7 * periods);
  }
  else {
    date.setUTCFullYear(year, month, day + periods);
  }
  return date;
}

/** How many whole intervals after a rule's first period `date` falls, rounded down. */
function stepsUntil(rule: InstanceType<typeof RRule>, date: Date): number {
  const { freq, interval } = rule.options;
  const first = stepStart(rule, 0);
  const years = date.getUTCFullYear() - first.getUTCFullYear();
  if (freq === RRule.YEARLY) {
    return Math.floor(years / interval);
  }
  if (freq === RRule.MONTHLY) {
    return Math.floor((years * 12 + date.getUTCMonth() - first.getUTCMonth()) / interval);
  }
  const days = (date.getTime() - first.getTime()) / DAY_MS;
  return Math.floor(days / (freq === RRule.WEEKLY ? 7 : 1) / interval);
}

/**
 * The same rule started a whole number of intervals later, at least one
 * interval before `lo`, so that walking it to `lo` takes a step or two however
 * long ago it began. A counted rule has to be counted from its start, so it
 * comes back as it is, as does one that starts near or after `lo`.
 *
 * The moved start is the first day of its period, so the parts rrule would
 * have read off the original start are set explicitly: otherwise a series on
 * the 31st or on 29 February would drift.
 */
function startNear(rule: InstanceType<typeof RRule>, lo: Date): InstanceType<typeof RRule> {
  const { count, dtstart, freq } = rule.options;
  const steps = stepsUntil(rule, lo) - 1;
  if (count || !(steps > 0)) {
    return rule;
  }
  const options = { ...rule.origOptions, dtstart: stepStart(rule, steps) };
  if (!options.byweekday) {
    if (freq === RRule.WEEKLY) {
      options.byweekday = [(dtstart!.getUTCDay() + 6) % 7];
    }
    if (freq === RRule.MONTHLY || freq === RRule.YEARLY) {
      options.bymonthday = [dtstart!.getUTCDate()];
    }
    if (freq === RRule.YEARLY) {
      options.bymonth = [dtstart!.getUTCMonth() + 1];
    }
  }
  return new RRule(options);
}

/**
 * Whether a rule is daily or weekly with a step longer than a year. Its dates
 * come from {@link longIntervalDates} instead of rrule.
 */
function hasLongInterval(rule: InstanceType<typeof RRule>): boolean {
  const { freq, interval } = rule.options;
  return (freq === RRule.DAILY && interval > DAYS_IN_LEAP_YEAR)
    || (freq === RRule.WEEKLY && interval * 7 > DAYS_IN_LEAP_YEAR);
}

/**
 * The floating dates of a daily or weekly rule, in order, worked out by day
 * arithmetic: the same ones rrule gives. Reads only the options
 * {@link buildScheduleRule} sets.
 *
 * With `lo`, a rule without a count begins at the step `lo` falls in, so a few
 * dates before `lo` can come first. A counted rule is counted from its start.
 */
function* longIntervalDates(rule: InstanceType<typeof RRule>, lo: Date | null): Generator<Date> {
  const { dtstart, freq, interval, count, until, byweekday } = rule.options;
  const weekly = freq === RRule.WEEKLY;
  // Days from Monday. rrule has given a weekly rule its start's weekday if it named none.
  const weekdays = [...new Set(byweekday)].sort((a, b) => a - b);
  const startMs = dtstart!.getTime();
  const untilMs = until?.getTime() ?? Infinity;
  // Like rrule, always take the first step, and no other that begins after the last year.
  const lastStepMs = Math.max(startMs, END_OF_RRULE_TIME.getTime() + DAY_MS - 1);
  const stepMs = interval * (weekly ? 7 : 1) * DAY_MS;
  const firstStep = lo && !count ? Math.max(0, stepsUntil(rule, lo)) : 0;

  let yielded = 0;
  for (let step = stepStart(rule, firstStep).getTime(); step <= lastStepMs; step += stepMs) {
    if (!weekly && weekdays.length > 0 && !weekdays.includes((new Date(step).getUTCDay() + 6) % 7)) {
      continue;
    }
    for (const offset of weekly ? weekdays : [0]) {
      const ms = step + offset * DAY_MS;
      if (ms < startMs) continue;
      if (ms > untilMs) return;
      yield new Date(ms);
      yielded++;
      if (yielded === count) return;
    }
  }
}

/**
 * A rule's floating dates in order, for as long as `accept` takes them, as
 * `rule.all(accept)` gives them, whether rrule or {@link longIntervalDates}
 * works them out. With `lo`, an uncounted rule's dates from well before it may
 * be left out.
 */
function walkRule(
  rule: InstanceType<typeof RRule>,
  lo: Date | null,
  accept: (date: Date, length: number) => boolean,
): Date[] {
  if (!hasLongInterval(rule)) {
    return (lo ? startNear(rule, lo) : rule).all(accept);
  }
  const dates: Date[] = [];
  for (const date of longIntervalDates(rule, lo)) {
    if (!accept(date, dates.length)) break;
    dates.push(date);
  }
  return dates;
}

/** Dates a rule yields, and how many were visited to find them. */
interface RuleWalk {
  dates: Date[];
  visited: number;
}

/**
 * A rule's floating occurrences in [lo, hi], as `rule.between(lo, hi, true)`
 * gives them, at a cost set by the window rather than by the rule's age.
 *
 * At most MAX_WALK_DATES dates are visited, counting those before `lo`. A
 * result whose `visited` is MAX_WALK_DATES was cut short and holds the dates
 * found so far.
 */
export function ruleOccurrencesBetween(rule: InstanceType<typeof RRule>, lo: Date, hi: Date): RuleWalk {
  const { dtstart, until } = rule.options;
  if (dtstart! > hi || (until && until < lo)) {
    return { dates: [], visited: 0 };
  }
  const dates: Date[] = [];
  let visited = 0;
  walkRule(rule, lo, date => {
    visited++;
    if (date > hi) return false;
    if (date >= lo) dates.push(date);
    return visited < MAX_WALK_DATES;
  });
  return { dates, visited };
}

/**
 * An event's occurrences, taking and returning true instants in instant
 * order. Rules and exrules are expanded in a {@link WallClockFrame}, by
 * {@link ruleOccurrencesBetween}. Single dates stay outside it and keep their
 * exact instants: one-off dates are merged in by instant (so two at the
 * same wall time in a repeated hour both survive), and exdates are matched
 * by instant, since a cancellation row stores the instant the occurrence
 * was listed at.
 */
class ZonedOccurrenceSet {
  private readonly rules: InstanceType<typeof RRule>[] = [];
  private readonly exrules: InstanceType<typeof RRule>[] = [];
  private readonly rdateInstants: Date[] = [];
  private readonly exdateMillis = new Set<number>();

  private cutShortLogged = false;

  constructor(private readonly frame: WallClockFrame, private readonly eventId: string) {}

  addRule(rule: InstanceType<typeof RRule>, exclude: boolean): void {
    (exclude ? this.exrules : this.rules).push(rule);
  }

  addDate(date: DateTime, exclude: boolean): void {
    if (exclude) {
      this.exdateMillis.add(date.toMillis());
    }
    else {
      this.rdateInstants.push(date.toJSDate());
    }
  }

  /** Occurrences whose instant lies in [from, to]. */
  between(from: Date, to: Date): Date[] {
    return this.expand(from, to).dates;
  }

  /**
   * The first `limit` occurrences strictly after `date`. Looks ahead through
   * the widening windows of UPCOMING_WINDOW_YEARS, since the first one answers
   * almost every series, and gives up after the last or once a window has
   * visited MAX_WALK_DATES dates. A series with every date hidden comes back
   * empty.
   */
  next(date: Date, limit: number): Date[] {
    const from = new Date(date.getTime() + 1);
    let found: Date[] = [];
    for (const years of UPCOMING_WINDOW_YEARS) {
      const to = DateTime.fromJSDate(date, { zone: 'utc' }).plus({ years }).toJSDate();
      const { dates, visited } = this.expand(from, to);
      found = dates;
      if (found.length >= limit || visited >= MAX_WALK_DATES) break;
    }
    return found.slice(0, limit);
  }

  /** One-off dates before `date` that no exdate or exrule covers. */
  oneOffsBefore(date: Date): Date[] {
    return this.inInstantOrder(this.rdateInstants
      .filter(d => d < date && !this.inExrule(this.floating(d))));
  }

  private expand(from: Date, to: Date): RuleWalk {
    const lo = new Date(this.floating(from).getTime() - FLOATING_WINDOW_SLACK_MS);
    const hi = new Date(this.floating(to).getTime() + FLOATING_WINDOW_SLACK_MS);
    let visited = 0;
    const walk = (rule: InstanceType<typeof RRule>): Date[] => {
      const result = this.walk(rule, lo, hi);
      visited += result.visited;
      return result.dates;
    };
    const exruled = new Set(this.exrules.flatMap(walk).map(d => d.getTime()));
    const fromRules = this.rules
      .flatMap(walk)
      .filter(d => !exruled.has(d.getTime()))
      .map(d => this.frame.fromFloating(d).toJSDate());
    const fromDates = this.rdateInstants
      .filter(d => !exruled.has(this.floating(d).getTime()));
    const dates = this.inInstantOrder([...fromRules, ...fromDates])
      .filter(d => d >= from && d <= to);
    return { dates, visited };
  }

  /** {@link ruleOccurrencesBetween}, logging once per set when a walk is cut short. */
  private walk(rule: InstanceType<typeof RRule>, lo: Date, hi: Date): RuleWalk {
    const result = ruleOccurrencesBetween(rule, lo, hi);
    if (result.visited >= MAX_WALK_DATES && !this.cutShortLogged) {
      this.cutShortLogged = true;
      logger.warn({ eventId: this.eventId, visited: result.visited }, 'recurrence walk cut short');
    }
    return result;
  }

  private floating(date: Date): Date {
    return this.frame.toFloating(DateTime.fromJSDate(date));
  }

  private inExrule(floating: Date): boolean {
    const ms = floating.getTime();
    return this.exrules.some(r => this.walk(r, new Date(ms - 1), new Date(ms + 1)).dates.length > 0);
  }

  /** Drops exdates and duplicate instants, and sorts by instant. */
  private inInstantOrder(dates: Date[]): Date[] {
    const byMillis = new Map<number, Date>();
    for (const d of dates) {
      if (!this.exdateMillis.has(d.getTime())) byMillis.set(d.getTime(), d);
    }
    return Array.from(byMillis.values()).sort((a, b) => a.getTime() - b.getTime());
  }
}

/** Our EventFrequency enum mapped to rrule's Frequency enum. */
const FREQUENCY_MAP: Record<EventFrequency, number> = {
  [EventFrequency.DAILY]: RRule.DAILY,
  [EventFrequency.WEEKLY]: RRule.WEEKLY,
  [EventFrequency.MONTHLY]: RRule.MONTHLY,
  [EventFrequency.YEARLY]: RRule.YEARLY,
};

/**
 * The rrule a recurring schedule expands by, stepping in `frame`; null when
 * the schedule has no mapped frequency (a one-off date).
 *
 * The client's `buildRule()`
 * (`src/client/components/logged_in/calendar/recurrence-occurrences.ts`)
 * mirrors these options, for the recurrence sheet's occurrence-count warning
 * and for how a saved schedule's series ends. The
 * calendar export mirrors them too: `recurrenceRule()` writes the same
 * options as an RFC 5545 RRULE and `assertSerializable()` refuses what they
 * cannot express (`src/server/calendar/service/export/ics_serializer.ts`).
 * {@link longIntervalDates} reads the same options to work out some rules'
 * dates itself, and ignores any other; a test in recurrence_window.test.ts
 * fails when one is added. Change all four together.
 *
 * The rule is the schedule's as stored. {@link withinCountedSteps} may end it
 * sooner here; neither mirror applies that limit, and the export writes the
 * full COUNT.
 */
function buildScheduleRule(schedule: CalendarEventSchedule, frame: WallClockFrame): InstanceType<typeof RRule> | null {
  const frequency = schedule.frequency !== null
    ? FREQUENCY_MAP[schedule.frequency]
    : undefined;
  // NB: RRule.YEARLY === 0 so a truthy check would skip yearly schedules.
  // Compare against undefined explicitly so all mapped frequencies (0..3)
  // flow into the rrule branch.
  if ( frequency === undefined ) {
    return null;
  }
  let options: Record<string,any> = {
    freq: frequency,
    // RFC 5545 INTERVAL defaults to 1; rrule hangs on an explicit null/undefined.
    interval: effectiveInterval(schedule),
    dtstart: schedule.startDate ? frame.toFloating(schedule.startDate) : undefined,
  };
  const count = effectiveCount(schedule);
  if ( count !== null ) {
    options.count = count;
  }
  // An exclusion with an unusable count hides without end rather than up to an
  // end date a count would have overridden: that could reveal hidden dates.
  else if ( schedule.endDate && !(schedule.isExclusion && schedule.count) ) {
    options.until = frame.toFloating(schedule.endDate);
  }
  if ( schedule.byDay?.length ) {
    const weekdays = schedule.byDay
      .map(parseByDay)
      .filter((w): w is InstanceType<typeof Weekday> => w !== null);
    if (weekdays.length) {
      options.byweekday = weekdays;
    }
  }
  return new RRule(options);
}

/**
 * True when no date can match a schedule's rule, stepping in `frame`. Check it
 * before walking the rule: rrule tests the window, the until and the count
 * only at a matching date, so it would walk such a rule to year 9999 (or throw,
 * on a zero ordinal).
 */
function neverMatches(schedule: CalendarEventSchedule, frame: WallClockFrame): boolean {
  const { frequency, byDay } = schedule;
  if (hasUnreachableByDayOrdinal(frequency, byDay) || mixedByDayNeverMatches(frequency, byDay)) {
    return true;
  }
  if (frequency === null) {
    return false;
  }
  // A schedule that repeats needs a start date: without one it has no dates.
  if (!schedule.startDate?.isValid) {
    return true;
  }
  const start = DateTime.fromJSDate(frame.toFloating(schedule.startDate), { zone: 'utc' });
  const interval = effectiveInterval(schedule);
  return dailyRuleNeverMatches(frequency, interval, byDay, start.weekday)
    || fifthWeekdayNeverMatches(frequency, interval, byDay, start);
}

/**
 * Bounds a schedule's rule to the counted steps its event has left, and says
 * how many it uses. A rule with no count uses none, and one that fits is left
 * whole.
 *
 * One that needs more ends at the last step left, or after as many dates if
 * that comes first. It keeps a count, never above its own, because some rules
 * need fewer steps than their worst case and would otherwise run on past their
 * real end. An exclusion that needs more loses its end instead: it may hide a
 * date too many, but never publishes one that was taken back.
 */
function withinCountedSteps(
  schedule: CalendarEventSchedule,
  rule: InstanceType<typeof RRule>,
  stepsLeft: number,
): { rule: InstanceType<typeof RRule> | null; steps: number } {
  const steps = countedStepsNeeded(schedule, DateTime.fromJSDate(rule.options.dtstart!, { zone: 'utc' }));
  if (steps <= stepsLeft) {
    return { rule, steps };
  }
  if (schedule.isExclusion) {
    return { rule: new RRule({ ...rule.origOptions, count: null, until: null }), steps: 0 };
  }
  if (stepsLeft <= 0) {
    return { rule: null, steps: 0 };
  }
  const until = new Date(stepStart(rule, stepsLeft).getTime() - 1);
  return {
    rule: new RRule({
      ...rule.origOptions,
      count: Math.min(rule.options.count!, stepsLeft),
      until: until < END_OF_RRULE_TIME ? until : END_OF_RRULE_TIME,
    }),
    steps: stepsLeft,
  };
}

/**
 * A schedule's own occurrences up to `until` (open-ended when null), as true
 * instants in instant order, with no exclusions applied. A recurring
 * schedule steps in the {@link WallClockFrame} of `frameSchedule`, the
 * event's base schedule, exactly as listing and materialization expand it.
 * A one-off schedule yields its start. At most `limit` occurrences are
 * returned, so a result of length `limit` may have been cut short.
 *
 * Returns [] for a schedule with no start. A recurring schedule whose interval
 * is not a positive integer expands as interval 1.
 */
export function expandScheduleOccurrences(
  schedule: CalendarEventSchedule,
  frameSchedule: CalendarEventSchedule | null,
  until: Date | null,
  limit: number,
): Date[] {
  if (!schedule.startDate || limit <= 0) {
    return [];
  }
  const frame = WallClockFrame.of(frameSchedule);
  if (neverMatches(schedule, frame)) {
    return [];
  }
  const untilMs = until?.getTime() ?? Infinity;
  if (schedule.frequency === null || FREQUENCY_MAP[schedule.frequency] === undefined) {
    const start = schedule.startDate.toJSDate();
    return start.getTime() <= untilMs ? [start] : [];
  }
  const rule = buildScheduleRule(schedule, frame)!;
  const hiMs = until
    ? frame.toFloating(DateTime.fromJSDate(until)).getTime() + FLOATING_WINDOW_SLACK_MS
    : END_OF_RRULE_TIME.getTime();
  return walkRule(rule, null, (floating, length) => length < limit && floating.getTime() <= hiMs)
    .map(floating => frame.fromFloating(floating).toJSDate())
    .filter(d => d.getTime() <= untilMs)
    .sort((a, b) => a.getTime() - b.getTime());
}

/**
 * Whether a schedule's own occurrences, with no exclusions applied, include
 * `instant`. A recurring schedule steps in the {@link WallClockFrame} of
 * `frameSchedule`, the event's base schedule, as
 * {@link expandScheduleOccurrences} does; a one-off schedule occurs at its
 * start instant only.
 *
 * The rule is searched across a slack-widened floating window and each
 * candidate compared as a true instant, because a wall time skipped by a
 * daylight-saving change occurs at an instant whose own wall time differs.
 *
 * A counted schedule gets all of MAX_COUNTED_STEPS to itself, where an event's
 * occurrence set shares them between its schedules. The export, which asks
 * this, writes each series with its full COUNT, so a date the shared budget
 * dropped is still one of the exported series' dates.
 */
export function scheduleOccursAt(
  schedule: CalendarEventSchedule,
  frameSchedule: CalendarEventSchedule | null,
  instant: Date,
): boolean {
  const frame = WallClockFrame.of(frameSchedule);
  if (!schedule.startDate || neverMatches(schedule, frame)) {
    return false;
  }
  const uncapped = buildScheduleRule(schedule, frame);
  if (!uncapped) {
    return schedule.startDate.toMillis() === instant.getTime();
  }
  const { rule } = withinCountedSteps(schedule, uncapped, MAX_COUNTED_STEPS);
  const floatingMs = frame.toFloating(DateTime.fromJSDate(instant)).getTime();
  const lo = new Date(floatingMs - FLOATING_WINDOW_SLACK_MS);
  const hi = new Date(floatingMs + FLOATING_WINDOW_SLACK_MS);
  return ruleOccurrencesBetween(rule!, lo, hi).dates
    .some(floating => frame.fromFloating(floating).toMillis() === instant.getTime());
}

/**
 * An occurrence's end time: the duration of the event's
 * {@link CalendarEvent.baseSchedule} applied to `startTime`, in the zone
 * `startTime` carries. Null when that schedule has no eventEndTime or its
 * duration is not positive. Every occurrence of an event, extra dates
 * included, takes its length from the base schedule.
 *
 * The duration is wall-clock length in the event's {@link WallClockFrame}:
 * a 22:00–03:00 event still ends at 03:00 on the night the clocks change.
 */
export function occurrenceEndTime(event: CalendarEvent, startTime: DateTime): DateTime | null {
  const base = event.baseSchedule();
  if (!base?.startDate || !base.eventEndTime) {
    return null;
  }
  const frame = WallClockFrame.of(base);
  const durationMs = frame.toFloating(base.eventEndTime).getTime()
    - frame.toFloating(base.startDate).getTime();
  if (durationMs <= 0) return null;
  const floatingEnd = new Date(frame.toFloating(startTime).getTime() + durationMs);
  return frame.fromFloating(floatingEnd).setZone(startTime.zone);
}

export default class EventInstanceService {
  private eventBus: EventEmitter;
  private categoryService: CategoryService;
  private calendarService: CalendarService;
  private eventService: EventService;
  private activityPubInterface?: ActivityPubInterface;
  private configurationInterface?: ConfigurationInterface;

  constructor(eventBus: EventEmitter, eventService?: EventService) {
    this.eventBus = eventBus;
    this.calendarService = new CalendarService();
    this.categoryService = new CategoryService(this.calendarService);
    // Intra-domain dependency: EventService.listEventIdsForCalendar drives the
    // listing union under the single-producer model. Constructed locally when
    // not supplied so existing callers (and tests) keep working without wiring
    // changes; CalendarInterface injects the shared instance.
    this.eventService = eventService ?? new EventService(eventBus);
  }

  /**
   * Bind the configuration interface the generation horizon is read from.
   * Until bound, the horizon is {@link GENERATION_HORIZON_MONTHS}.
   */
  setConfigurationInterface(configurationInterface: ConfigurationInterface): void {
    this.configurationInterface = configurationInterface;
  }

  /**
   * Resolve the generation horizon in months: the `eventInstanceMonths`
   * setting, floored at {@link GENERATION_HORIZON_MONTHS}. Falls back to the
   * floor when no configuration interface is bound, or the setting is unset,
   * not a positive integer, or unreadable.
   */
  private async resolveGenerationHorizonMonths(): Promise<number> {
    if (!this.configurationInterface) {
      return GENERATION_HORIZON_MONTHS;
    }
    try {
      const months = Number(await this.configurationInterface.getSetting('eventInstanceMonths'));
      if (Number.isInteger(months) && months > 0) {
        return Math.max(months, GENERATION_HORIZON_MONTHS);
      }
    }
    catch (err) {
      logger.warn({ err }, 'Could not read eventInstanceMonths; using the default horizon');
    }
    return GENERATION_HORIZON_MONTHS;
  }

  setActivityPubInterface(apInterface: ActivityPubInterface): void {
    this.activityPubInterface = apInterface;
    // EventService.listEventIdsForCalendar requires the AP interface to be set
    // (it queries getSharedEventStatusMap). When the EventInstanceService
    // constructed its own EventService internally, propagate the AP interface
    // here so the helper can run; when CalendarInterface injected an
    // already-wired EventService, this re-setter is a harmless no-op.
    this.eventService.setActivityPubInterface(apInterface);
  }

  /**
   * Fetches the source actor — the attributed_to actor URI plus the peer's
   * cached public page URL — for a set of event IDs via the AP interface.
   * Returns an empty map if no IDs are provided or if the AP interface is not set.
   *
   * One batched interface call per request, and the AP side reads cache only:
   * every caller of this is a request-synchronous public page read.
   *
   * @param remoteEventIds - Event IDs to resolve source actors for
   * @returns Map of eventId to its source actor
   */
  private async fetchRemoteSourceActorMap(remoteEventIds: string[]): Promise<Map<string, EventSourceActor>> {
    if (remoteEventIds.length === 0 || !this.activityPubInterface) {
      return new Map<string, EventSourceActor>();
    }
    return this.activityPubInterface.getEventSourceActors(remoteEventIds);
  }

  async listEventInstances(event: CalendarEvent): Promise<CalendarEventInstance[]> {
    const eventInstances = await EventInstanceEntity.findAll({
      where: { event_id: event.id },
      include: [{
        model: EventEntity,
        include: [...PER_EVENT_SEPARATE_INCLUDES, LocationEntity, MediaEntity],
      }],
    });
    const schedulesFor = createScheduleConverter();
    const instances = eventInstances.map((instanceEntity) => {
      const instance = instanceEntity.toModel();
      // Populate schedules from the eager-loaded association so the cancellation
      // check below can match without any additional DB query.
      const scheduleEntities = (instanceEntity.event?.getDataValue('schedules') ?? []) as EventScheduleEntity[];
      instance.event.schedules = schedulesFor(instance.event.id, scheduleEntities);
      return instance;
    });
    this.markShownCancellations(instances);
    return this.dropHiddenCancellations(instances);
  }

  async listEventInstancesForCalendar(calendar: Calendar): Promise<CalendarEventInstance[]> {

    // Single-producer model: instances are owned by the originating
    // calendar (Option A). Listing for a calendar is the union of every
    // visible event id (own + repost links + AP shared links), then the
    // single canonical instance row per (event_id, start_time).
    const visibleEventIds = await this.eventService.listEventIdsForCalendar(calendar);
    if (visibleEventIds.length === 0) {
      return [];
    }

    const eventInstances = await EventInstanceEntity.findAll({
      where: { event_id: { [Op.in]: visibleEventIds } },
      include: [{
        model: EventEntity,
        include: [
          ...PER_EVENT_SEPARATE_INCLUDES,
          LocationEntity,
          { model: LocationSpaceEntity, include: [LocationSpaceContentEntity] },
          MediaEntity,
          CalendarEntity,
        ],
      }],
      order: [['start_time', 'ASC'], ['id', 'ASC']],
    });

    const schedulesFor = createScheduleConverter();
    const instances = eventInstances.map((instanceEntity) => {
      const instance = instanceEntity.toModel();
      // Populate schedules from the eager-loaded association so shown-cancellation
      // matching can run without a second DB roundtrip.
      const scheduleEntities = (instanceEntity.event?.getDataValue('schedules') ?? []) as EventScheduleEntity[];
      instance.event.schedules = schedulesFor(instance.event.id, scheduleEntities);
      return instance;
    });
    this.markShownCancellations(instances);
    // displayCalendarId is the CALLER calendar — under Option A the row's
    // calendar_id always refers to the originating calendar, not the display
    // context, so we derive display context from the calendar parameter.
    const repostContexts: RepostContext[] = eventInstances.map((entity, i) => ({
      event: instances[i].event,
      displayCalendarId: calendar.id,
      eventCalendarId: entity.event?.calendar_id ?? null,
      sourceCalendarUrlName: entity.event?.calendar?.url_name,
    }));

    // Collect remote event IDs and fetch actor URIs via AP interface
    const remoteEventIds = repostContexts
      .filter(ctx => ctx.eventCalendarId === null)
      .map(ctx => ctx.event.id);
    const remoteSourceActorMap = await this.fetchRemoteSourceActorMap(remoteEventIds);

    await resolveSourceCalendars(repostContexts, remoteSourceActorMap);
    // Filter only after source-calendar resolution: repostContexts is built
    // by index against the entity array.
    return this.dropHiddenCancellations(instances);
  };

  async getEventInstanceById(instanceId: string): Promise<CalendarEventInstance> {
    const eventInstance = await EventInstanceEntity.findOne({
      where: { id: instanceId },
      include: [{
        model: EventEntity,
        include: [
          ...PER_EVENT_SEPARATE_INCLUDES,
          LocationEntity,
          { model: LocationSpaceEntity, include: [LocationSpaceContentEntity] },
          MediaEntity,
          { model: EventSeriesEntity, include: [EventSeriesContentEntity] },
        ],
      }],
    });

    if (!eventInstance) {
      throw new Error('Event instance not found');
    }

    const instance = eventInstance.toModel();
    instance.event.categories = await this.categoryService.getEventCategories(instance.event.id, eventInstance.calendar_id);
    return instance;
  }

  /**
   * List event instances for a calendar with combined filters.
   * Each result includes an `isRecurring` boolean derived from whether the event
   * has any schedules (via a lightweight EXISTS subquery).
   *
   * @param calendar - The calendar to filter events for
   * @param options - Filter options (search, categories, startDate, endDate)
   * @returns Filtered event instances, each augmented with isRecurring on the event
   */
  async listEventInstancesWithFilters(calendar: Calendar, options: {
    search?: string;
    categories?: string[];
    startDate?: string;
    endDate?: string;
  } = {}): Promise<CalendarEventInstance[]> {
    // Single-producer model: instances are owned by the originating
    // calendar. Visibility for a calendar is the union of own + repost-link +
    // AP-share-link event ids, computed once via the EventService helper. We
    // scope the instance query by event_id IN (visible) so a single canonical
    // row per (event_id, start_time) participates regardless of display calendar.
    const visibleEventIds = await this.eventService.listEventIdsForCalendar(calendar);
    if (visibleEventIds.length === 0) {
      return [];
    }

    // Each event's content, schedules and category assignments are loaded
    // with `separate: true` (one query per association, once per event), so
    // the instance query never joins them onto every occurrence row. Filters
    // on those rows therefore go in the instance where as EXISTS subqueries.
    const categoryAssignmentInclude: any = {
      model: EventCategoryAssignmentEntity,
      as: 'categoryAssignments',
      separate: true,
      include: [{
        model: EventCategoryEntity,
        as: 'category',
        include: [EventCategoryContentEntity],
      }],
    };
    const instanceFilters: any[] = [];
    const replacements: Record<string, unknown> = {};

    // Build the query for event instances
    const queryOptions: any = {
      where: { event_id: { [Op.in]: visibleEventIds }, [Op.and]: instanceFilters },
      order: [['start_time', 'ASC'], ['id', 'ASC']],
      include: [
        {
          model: EventEntity,
          as: 'event',
          // Lightweight isRecurring check via EXISTS subquery — avoids a full JOIN
          // on event_schedule for every row in the list view.
          attributes: {
            include: [
              [
                literal(`(SELECT EXISTS(SELECT 1 FROM event_schedule WHERE event_schedule.event_id = "event"."id"))`),
                'isRecurring',
              ],
            ],
          },
          include: [
            ...PER_EVENT_SEPARATE_INCLUDES,
            LocationEntity,
            { model: LocationSpaceEntity, include: [LocationSpaceContentEntity] },
            MediaEntity,
            CalendarEntity,
            categoryAssignmentInclude,
          ],
        },
      ],
    };

    // Handle search parameter - search in event title/description.
    // Cap at 200 chars at the service boundary to bound query cost on
    // pathological public input. The subquery is a static literal and the
    // term is bound through `replacements`, never interpolated into SQL —
    // see security-playbook/database-injection.md. LOWER(col) LIKE
    // lower_pattern is dialect-neutral (ILIKE is PostgreSQL-only; the test
    // suite uses SQLite). A matching event gets all of its content rows.
    if (options.search && options.search.trim()) {
      const searchTerm = options.search.trim().substring(0, 200).toLowerCase();
      instanceFilters.push(literal(
        'EXISTS (SELECT 1 FROM event_content WHERE event_content.event_id = "EventInstanceEntity"."event_id" '
        + 'AND (LOWER(event_content.name) LIKE :search OR LOWER(event_content.description) LIKE :search))',
      ));
      replacements.search = `%${searchTerm}%`;
    }

    // Handle category filter — categories are UUIDs per DEC-005. The EXISTS
    // keeps only events with a matching category; the where on the
    // assignments include attaches only the matching categories to them.
    if (options.categories && options.categories.length > 0) {
      const categoryIds = options.categories;
      instanceFilters.push(literal(
        'EXISTS (SELECT 1 FROM event_category_assignments WHERE event_category_assignments.event_id = "EventInstanceEntity"."event_id" '
        + 'AND event_category_assignments.category_id IN (:categoryIds))',
      ));
      replacements.categoryIds = categoryIds;
      categoryAssignmentInclude.where = {
        category_id: {
          [Op.in]: categoryIds,
        },
      };
    }

    // Handle date range filter
    const instanceWhere: any = {};

    if (options.startDate || options.endDate) {
      if (options.startDate && options.endDate) {
        // Both start and end date provided - filter by range
        const startDateTime = DateTime.fromISO(options.startDate).startOf('day');
        const endDateTime = DateTime.fromISO(options.endDate).endOf('day');

        instanceWhere.start_time = {
          [Op.gte]: startDateTime.toJSDate(),
          [Op.lte]: endDateTime.toJSDate(),
        };
      }
      else if (options.startDate) {
        // Only start date provided - events on or after this date
        const startDateTime = DateTime.fromISO(options.startDate).startOf('day');
        instanceWhere.start_time = {
          [Op.gte]: startDateTime.toJSDate(),
        };
      }
      else if (options.endDate) {
        // Only end date provided - events on or before this date
        const endDateTime = DateTime.fromISO(options.endDate).endOf('day');
        instanceWhere.start_time = {
          [Op.lte]: endDateTime.toJSDate(),
        };
      }
    }

    if (Object.keys(instanceWhere).length > 0) {
      Object.assign(queryOptions.where, instanceWhere);
    }

    // Only pass replacements when a filter uses them, so an unfiltered
    // query's SQL is never scanned for placeholders.
    if (Object.keys(replacements).length > 0) {
      queryOptions.replacements = replacements;
    }

    // Execute the query
    const instanceEntities = await EventInstanceEntity.findAll(queryOptions);

    // Convert entities to models and augment with isRecurring
    const schedulesFor = createScheduleConverter();
    const mappedInstances = instanceEntities
      // Defensive: an instance row always has its event (foreign key), but a
      // missing event would otherwise crash the mapping below.
      .filter(instanceEntity => instanceEntity.event != null)
      .map(instanceEntity => {
        const instance = instanceEntity.toModel();
        const event = instanceEntity.event;

        // Add event content
        if (event.content) {
          for (const c of event.content) {
            instance.event.addContent(c.toModel());
          }
        }

        // Add location
        if (event.location) {
          instance.event.location = event.location.toModel();
        }

        // Add media
        if (event.media) {
          instance.event.media = event.media.toModel();
        }

        // Add categories, filtered to the display calendar so reposted events
        // only show the display calendar's categories
        const categoryAssignments = event.getDataValue('categoryAssignments') as EventCategoryAssignmentEntity[] | undefined;
        if (categoryAssignments) {
          instance.event.categories = categoryAssignments
            .filter(assignment => assignment.category != null && assignment.category.calendar_id === calendar.id)
            .map(assignment => assignment.category.toModel());
        }

        // Populate schedules from the eager-loaded association so
        // markShownCancellations() below can work without a second DB roundtrip.
        const scheduleEntities = (event.getDataValue('schedules') ?? []) as EventScheduleEntity[];
        instance.event.schedules = schedulesFor(instance.event.id, scheduleEntities);

        // Attach isRecurring — read from the virtual attribute added by the EXISTS subquery.
        // Sequelize returns it as a number (0/1) in SQLite or boolean in PostgreSQL.
        const isRecurringRaw = event.getDataValue('isRecurring');
        (instance.event as any).isRecurring = Boolean(isRecurringRaw);

        return instance;
      });

    // Mark cancelled occurrences in-memory from the already-loaded event and schedules.
    this.markShownCancellations(mappedInstances);

    // Resolve source calendar information for reposted events.
    // displayCalendarId is the CALLER calendar — under Option A the instance
    // row's calendar_id refers to the originating calendar, so the display
    // context is derived from the calendar parameter.
    const validEntities = instanceEntities.filter(e => e.event != null);
    const repostContexts: RepostContext[] = validEntities.map((entity, i) => ({
      event: mappedInstances[i].event,
      displayCalendarId: calendar.id,
      eventCalendarId: entity.event?.calendar_id ?? null,
      sourceCalendarUrlName: entity.event?.calendar?.url_name,
    }));

    // Collect remote event IDs and fetch actor URIs via AP interface
    const remoteEventIds = repostContexts
      .filter(ctx => ctx.eventCalendarId === null)
      .map(ctx => ctx.event.id);
    const remoteSourceActorMap = await this.fetchRemoteSourceActorMap(remoteEventIds);

    await resolveSourceCalendars(repostContexts, remoteSourceActorMap);

    // Filter only after source-calendar resolution: repostContexts is built
    // by index against the entity array.
    return this.dropHiddenCancellations(mappedInstances);
  }

  /**
   * Get a single event instance with full schedule and location content data.
   * Used by the public detail page. Eager-loads EventScheduleEntity and
   * LocationContentEntity (nested inside LocationEntity).
   *
   * @param instanceId - The UUID of the event instance
   * @returns The event instance augmented with schedule detail and recurrence text,
   *          or null if not found
   */
  async getEventInstanceWithDetails(instanceId: string): Promise<CalendarEventInstance | null> {
    const eventInstance = await EventInstanceEntity.findOne({
      where: { id: instanceId },
      include: [{
        model: EventEntity,
        as: 'event',
        include: EVENT_DETAIL_INCLUDES,
      }],
    });

    if (!eventInstance) {
      return null;
    }

    const instance = await this.hydrateInstanceEntity(eventInstance);
    return this.isHiddenCancellation(instance) ? null : instance;
  }

  /**
   * Shared hydration: given a fully-eager-loaded EventInstanceEntity, produce
   * a CalendarEventInstance with schedules populated, shown-cancellations
   * marked, location model hydrated, categories populated, and source
   * calendar resolved. Both getEventInstanceWithDetails and
   * findOrMaterializeInstanceWithDetails delegate to this helper so the
   * detail shape is identical on both paths.
   *
   * Schedules are stripped at the public API boundary (see toPublicEventObject)
   * so they never reach the wire — populating them here is safe for both
   * internal consumers and the public detail page.
   *
   * @param displayCalendarId - Optional. When the caller knows the display
   *   calendar (e.g. the public detail handler resolved it from a `?calendar=`
   *   query param), pass its id so reposted events show that calendar's
   *   category mappings. Under the single-producer model the row's
   *   `calendar_id` is always the originating calendar, so without an explicit
   *   override repost categories on the display calendar are filtered out.
   */
  private async hydrateInstanceEntity(
    eventInstance: EventInstanceEntity,
    displayCalendarId?: string,
  ): Promise<CalendarEventInstance> {
    const instance = eventInstance.toModel();
    const event = eventInstance.event;

    const scheduleEntities = (event.getDataValue('schedules') ?? []) as EventScheduleEntity[];
    instance.event.schedules = scheduleEntities.map((s: EventScheduleEntity) => s.toModel());

    // Mark as cancelled in-memory if the event is cancelled, or a shown-cancellation
    // schedule targets this instance.
    this.markShownCancellations([instance]);

    // Populate location with content (accessibility info)
    if (event.location) {
      instance.event.location = event.location.toModel();
    }
    if (event.space) {
      instance.event.space = event.space.toModel();
    }

    // Populate categories via the category service, filtered to the display
    // calendar so reposted events only show the display calendar's categories.
    // Caller-supplied displayCalendarId wins; otherwise fall back to the row's
    // calendar_id (the originating calendar under the single-producer model).
    instance.event.categories = await this.categoryService.getEventCategories(
      instance.event.id,
      displayCalendarId ?? eventInstance.calendar_id,
    );

    // Resolve source calendar information for reposted events
    const repostContext: RepostContext = {
      event: instance.event,
      displayCalendarId: displayCalendarId ?? eventInstance.calendar_id,
      eventCalendarId: eventInstance.event?.calendar_id ?? null,
      sourceCalendarUrlName: eventInstance.event?.calendar?.url_name,
    };
    const remoteEventIds = repostContext.eventCalendarId === null ? [instance.event.id] : [];
    const remoteSourceActorMap = await this.fetchRemoteSourceActorMap(remoteEventIds);
    await resolveSourceCalendars([repostContext], remoteSourceActorMap);

    return instance;
  }

  /**
   * Derive an occurrence's end time by applying the duration of the event's
   * {@link CalendarEvent.baseSchedule}. Returns null if that schedule has no
   * eventEndTime. Shared by generateInstances and
   * findOrMaterializeInstanceWithDetails so the two paths agree on the
   * computed end time. Delegates to the module-level
   * {@link occurrenceEndTime}, which the calendar export shares.
   */
  private computeOccurrenceEndTime(
    event: CalendarEvent,
    startTime: DateTime,
  ): DateTime | null {
    return occurrenceEndTime(event, startTime);
  }

  /**
   * Whether every occurrence of the event has ended by `now`. An occurrence
   * ends at {@link computeOccurrenceEndTime}, or at its start when the event
   * has no end time, so an occurrence in progress has not ended. Hidden
   * cancellations are not occurrences; shown ones still are.
   *
   * An event with no dated schedule cannot be placed in time and is treated
   * as not ended, as is one whose schedule starts after `now`.
   *
   * Federated schedules reach this through auto-repost, so every walk is
   * bounded: occurrences are looked for only in a window from
   * {@link HAS_ENDED_LOOKBACK_MS} (or the occurrence length, if shorter)
   * before `now` to {@link HAS_ENDED_LOOKAHEAD_MS} after it, the same kind of
   * bounded expansion that materializing instances does. So an event whose next occurrence is more than
   * the lookahead away, or whose current one began more than the lookback
   * ago, counts as ended.
   *
   * @param event - The event; its schedules must be loaded
   * @param now - The instant to compare against
   */
  hasEnded(event: CalendarEvent, now: DateTime = DateTime.now()): boolean {
    const dated = (event.schedules ?? []).filter(s => !s.isExclusion && s.startDate);
    if (dated.length === 0) {
      return false;
    }
    const nowMs = now.toMillis();
    if (dated.some(s => s.startDate!.toMillis() > nowMs)) {
      return false;
    }

    // An occurrence that began more than its duration ago can still be in
    // progress when the clocks went back during it; the slack covers that,
    // and the end check below drops the occurrences that did finish.
    const base = event.baseSchedule();
    const durationMs = base?.startDate && base.eventEndTime
      ? Math.max(0, base.eventEndTime.toMillis() - base.startDate.toMillis())
      : 0;
    const from = new Date(nowMs - Math.min(durationMs, HAS_ENDED_LOOKBACK_MS) - FLOATING_WINDOW_SLACK_MS);
    const to = new Date(nowMs + HAS_ENDED_LOOKAHEAD_MS);
    const zone = base?.startDate?.zone ?? 'utc';
    return !this.rrules(event).between(from, to).some(start => {
      if (start.getTime() > nowMs) {
        return true;
      }
      const startTime = DateTime.fromJSDate(start).setZone(zone);
      const end = this.computeOccurrenceEndTime(event, startTime) ?? startTime;
      return end.toMillis() > nowMs;
    });
  }

  /**
   * Default bound on total persisted instances per event. Used when
   * `calendar.materializationCap` is not present in application config.
   * Protects the lazy-materialization path from anonymous-write amplification
   * through the materialize-on-miss path.
   */
  private static readonly DEFAULT_MATERIALIZATION_CAP = 1000;

  /**
   * Additional pre-flight margin: an unbounded recurring schedule (no
   * UNTIL / COUNT) is not probed beyond the generation horizon plus this
   * many months from "now", so its distant dates are never materialized. See
   * {@link exceedsUnboundedHorizon}.
   */
  private static readonly UNBOUNDED_PREFLIGHT_MARGIN_MONTHS = 12;

  /**
   * Resolve the per-event materialization cap. Reads from application config
   * at `calendar.materializationCap`, falling back to
   * {@link DEFAULT_MATERIALIZATION_CAP} when unset.
   */
  private getMaterializationCap(): number {
    try {
      if (config.has('calendar.materializationCap')) {
        const value = config.get<number>('calendar.materializationCap');
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
          return value;
        }
      }
    }
    catch {
      // Fall through to default on any config lookup error.
    }
    return EventInstanceService.DEFAULT_MATERIALIZATION_CAP;
  }

  /**
   * Look up an event instance by `(eventId, startTime)` with the same eager
   * loading as {@link getEventInstanceWithDetails}. On cache miss, validate
   * that `startTime` coincides with an occurrence produced by the event's
   * RRuleSet; if valid and not cancelled-hidden, materialize and persist a
   * new `EventInstanceEntity` row. Cancelled-shown occurrences return an
   * in-memory `CalendarEventInstance` with `isCancelled=true` and are not
   * persisted.
   *
   * Defensive bounds:
   *  - Pre-flight horizon check for unbounded recurring schedules (returns
   *    null before invoking rrule)
   *  - Per-event materialization cap (returns null at the cap)
   *
   * Concurrency: protected by the unique index on `(event_id, start_time)`.
   * On unique-violation during the race, the loser re-fetches the row the
   * winner inserted via the same hydration helper used for cache hits.
   *
   * @param eventId - The owning event ID
   * @param startTime - Occurrence start datetime (minute precision)
   * @param displayCalendarId - Optional display calendar id (e.g. resolved from
   *   a `?calendar=urlName` query param). Forwarded to hydration so reposted
   *   events show category mappings on the display calendar rather than the
   *   originating calendar.
   * @returns Hydrated CalendarEventInstance or null if not found / invalid
   */
  async findOrMaterializeInstanceWithDetails(
    eventId: string,
    startTime: DateTime,
    displayCalendarId?: string,
  ): Promise<CalendarEventInstance | null> {
    const startMs = startTime.toUTC().toMillis();
    const startDate = new Date(startMs);

    // 1. Cache hit via a single eager-load of the existing row.
    const cached = await EventInstanceEntity.findOne({
      where: { event_id: eventId, start_time: startDate },
      include: [{
        model: EventEntity,
        as: 'event',
        include: EVENT_DETAIL_INCLUDES,
      }],
    });
    if (cached) {
      // Short-circuit: do not re-validate against the RRuleSet. Materialized
      // rows are authoritative; a subsequent schedule edit that would now
      // reject this date does not invalidate a pre-existing bookmark. A hidden
      // cancellation is the exception: the row survives cancellation (the
      // cancel handler skips the rebuild), so it must not resolve publicly.
      const instance = await this.hydrateInstanceEntity(cached, displayCalendarId);
      return this.isHiddenCancellation(instance) ? null : instance;
    }

    // 2. Load the event with BOTH schedules and the detail-page associations
    //    in one call (schedules and content are read by their own queries).
    //    The cancelled-shown path then needs no second fetch — every branch
    //    from here on works from the same entity.
    const eventEntity = await EventEntity.findByPk(eventId, {
      include: EVENT_DETAIL_INCLUDES,
    });
    if (!eventEntity) {
      return null;
    }
    const event = eventEntity.toModel();
    const scheduleEntities = (eventEntity.getDataValue('schedules') ?? []) as EventScheduleEntity[];
    event.schedules = scheduleEntities.map(s => s.toModel());

    // 3. Pre-flight guard: reject far-future probes on unbounded schedules.
    const preflightMonths = await this.resolveGenerationHorizonMonths()
      + EventInstanceService.UNBOUNDED_PREFLIGHT_MARGIN_MONTHS;
    if (this.exceedsUnboundedHorizon(event, startTime, preflightMonths)) {
      return null;
    }

    // 4. Validate occurrence membership via the RRuleSet.
    try {
      this.assertDateMatchesOccurrence(event, startTime);
    }
    catch (err) {
      if (err instanceof InvalidOccurrenceDateError) {
        return null;
      }
      throw err;
    }

    // 5. Exclusion rows.
    const exclusion = (event.schedules ?? []).find(s =>
      s.isExclusion
      && s.startDate
      && s.startDate.toUTC().toMillis() === startMs,
    );
    if (exclusion) {
      if (exclusion.hideFromPublic) {
        return null;
      }
      // Shown cancellation: build a transient in-memory instance directly
      // from the already-loaded eventEntity. No second fetch, no persistence.
      return this.buildTransientCancelledInstance(eventEntity, startTime, displayCalendarId);
    }

    // 6. Materialization cap.
    const cap = this.getMaterializationCap();
    const persistedCount = await EventInstanceEntity.count({
      where: { event_id: eventId },
    });
    if (persistedCount >= cap) {
      logger.warn(
        { eventId, persistedCount, cap },
        'materialization cap reached; refusing to persist new instance',
      );
      return null;
    }

    // 7. Materialize + persist with unique-constraint catch.
    const endTime = this.computeOccurrenceEndTime(event, startTime);
    const row = EventInstanceEntity.build({
      id: uuidv4(),
      event_id: eventId,
      calendar_id: eventEntity.calendar_id,
      start_time: startDate,
      end_time: endTime ? endTime.toJSDate() : null,
    });
    try {
      await row.save();
    }
    catch (err: any) {
      if (err?.name !== 'SequelizeUniqueConstraintError') {
        throw err;
      }
      // Fall through: winner already inserted. Re-fetch the row via the
      // same eager-load below so both racers see the identical hydrated
      // detail shape. The unique index on (event_id, start_time) is what
      // makes this branch reachable and reliable.
    }

    const persisted = await EventInstanceEntity.findOne({
      where: { event_id: eventId, start_time: startDate },
      include: [{
        model: EventEntity,
        as: 'event',
        include: EVENT_DETAIL_INCLUDES,
      }],
    });
    if (!persisted) return null;
    return this.hydrateInstanceEntity(persisted, displayCalendarId);
  }

  /**
   * Pre-flight check that bounds how far into the future an unbounded
   * recurring schedule (no UNTIL, no COUNT) can be probed, so that distant
   * dates of an endless series are never materialized. It is not what bounds
   * the cost of a probe: schedules with an UNTIL or a COUNT pass it, and
   * {@link ruleOccurrencesBetween} and the counted-step budget bound them all.
   */
  private exceedsUnboundedHorizon(event: CalendarEvent, startTime: DateTime, preflightMonths: number): boolean {
    const now = DateTime.utc();
    const horizon = now.plus({ months: preflightMonths });
    if (startTime <= horizon) return false;

    // Only guard when at least one schedule is recurring-unbounded
    // (no COUNT, no endDate=UNTIL).
    const hasUnbounded = (event.schedules ?? []).some(s =>
      !s.isExclusion
      && s.frequency
      && !s.count
      && !s.endDate,
    );
    return hasUnbounded;
  }

  /**
   * Synthesize a cancelled in-memory instance from an already-loaded event
   * entity — no extra DB round-trip. Used for the cancelled-shown branch of
   * {@link findOrMaterializeInstanceWithDetails}.
   */
  private async buildTransientCancelledInstance(
    eventEntity: EventEntity,
    startTime: DateTime,
    displayCalendarId?: string,
  ): Promise<CalendarEventInstance> {
    const eventModel = eventEntity.toModel();
    const scheduleEntities = (eventEntity.getDataValue('schedules') ?? []) as EventScheduleEntity[];
    eventModel.schedules = scheduleEntities.map(s => s.toModel());
    if (eventEntity.location) {
      eventModel.location = eventEntity.location.toModel();
    }
    if (eventEntity.space) {
      eventModel.space = eventEntity.space.toModel();
    }
    eventModel.categories = await this.categoryService.getEventCategories(
      eventModel.id,
      displayCalendarId ?? eventEntity.calendar_id,
    );

    const endTime = this.computeOccurrenceEndTime(eventModel, startTime);
    const instance = new CalendarEventInstance(
      `transient-${startTime.toUTC().toMillis()}`,
      eventModel,
      startTime.toUTC(),
      endTime,
    );
    instance.isCancelled = true;

    const repostContext: RepostContext = {
      event: instance.event,
      displayCalendarId: displayCalendarId ?? eventEntity.calendar_id,
      eventCalendarId: eventEntity.calendar_id ?? null,
      sourceCalendarUrlName: eventEntity.calendar?.url_name,
    };
    const remoteEventIds = repostContext.eventCalendarId === null ? [instance.event.id] : [];
    const remoteSourceActorMap = await this.fetchRemoteSourceActorMap(remoteEventIds);
    await resolveSourceCalendars([repostContext], remoteSourceActorMap);

    return instance;
  }

  /**
   * Regenerates the event's materialised instance rows from its schedules.
   *
   * Two statements, deliberately not in a transaction: on in-memory SQLite
   * the one shared connection cannot hold this rebuild's transaction while
   * the ActivityPub handlers fired by the same emit hold theirs. They are
   * ordered so either failure is safe instead:
   *
   * 1. Upsert the generated rows on the unique (event_id, start_time) index.
   *    A surviving start time keeps its row id and takes the new end time.
   *    If this fails nothing has changed.
   * 2. Prune this event's rows at or after `now` that were not generated.
   *    For a recurring event, rows before `now` are its history in listings
   *    and are never deleted; a one-off event has no history to keep, so its
   *    stale past rows are pruned too. If this fails, occurrences the edit
   *    removed linger until the next rebuild; the event is never left without
   *    its future rows.
   *
   * Two cases generate no rows and are handled on their own:
   *
   * - No positive (non-exclusion) schedule left: every row is deleted, past
   *   ones included. A series that loses its last positive schedule loses its
   *   past rows for good, because a rebuild only expands from `now`.
   * - A one-off event that generates nothing, for example because its only
   *   date carries a hidden cancellation: the rows at its current dates are
   *   kept. Read paths filter a hidden date out, and restoring it does not
   *   rebuild, so a deleted row would leave the restored event unlisted. Any
   *   other row is removed, because nothing marks a row at a former date as
   *   hidden.
   */
  async buildEventInstances(event: CalendarEvent, now: Date = new Date()): Promise<void> {

    if ( ! event.schedules || ! event.schedules.length ) {
      const schedules = await EventScheduleEntity.findAll({
        where: { event_id: event.id },
        order: [['start_date', 'ASC']],
      });
      event.schedules = schedules.map(schedule => schedule.toModel());
    }

    const horizonMonths = await this.resolveGenerationHorizonMonths();
    const rows = this.generateInstances(event, now, horizonMonths).map(instance => ({
      id: instance.id,
      event_id: event.id,
      calendar_id: event.calendarId,
      start_time: instance.start.toJSDate(),
      end_time: instance.end ? instance.end.toJSDate() : null,
    }));

    if ( rows.length ) {
      await EventInstanceEntity.bulkCreate(rows, {
        conflictAttributes: ['event_id', 'start_time'],
        updateOnDuplicate: ['calendar_id', 'end_time', 'updatedAt'],
      });
    }

    const positiveSchedules = event.schedules.filter(schedule => !schedule.isExclusion);
    if ( ! positiveSchedules.length ) {
      await EventInstanceEntity.destroy({ where: { event_id: event.id } });
      return;
    }

    // A one-off event has no recurrence to keep history for: when it moves,
    // its old past row is stale, so the prune covers past rows too. A
    // recurring event keeps its past occurrences as history.
    const isRecurring = positiveSchedules.some(schedule =>
      schedule.frequency !== null
      && FREQUENCY_MAP[schedule.frequency] !== undefined,
    );

    // A one-off event that generated nothing keeps the rows at its current
    // dates, so a hidden date can be restored. Any other row is removed:
    // nothing marks a row at a former date as hidden. Rows are stored at
    // minute precision; a schedule's start may carry seconds.
    const keptStarts = ! isRecurring && ! rows.length
      ? positiveSchedules.flatMap(({ startDate }) =>
        startDate ? [startDate.startOf('minute').toJSDate()] : [],
      )
      : rows.map(row => row.start_time);

    const startTimeFilter = {
      ...(isRecurring ? { [Op.gte]: now } : {}),
      ...(keptStarts.length ? { [Op.notIn]: keptStarts } : {}),
    };
    const hasStartTimeFilter = isRecurring || keptStarts.length > 0;
    await EventInstanceEntity.destroy({
      where: {
        event_id: event.id,
        ...(hasStartTimeFilter ? { start_time: startTimeFilter } : {}),
      },
    });
  }
  async removeEventInstances(event: CalendarEvent): Promise<void> {
    const eventInstances = await EventInstanceEntity.findAll({
      where: { event_id: event.id },
    });
    for ( let instance of eventInstances ) {
      await instance.destroy();
    }
  }

  /**
   * Loads the event and confirms the caller has editor permission on the
   * owning calendar. Returns the resolved { event, calendar } pair; throws
   * EventNotFoundError / InsufficientCalendarPermissionsError otherwise.
   *
   * Security binding: performs existence + editor-permission check BEFORE
   * populating schedules on the model, preserving auth-before-use ordering.
   * Both EventNotFoundError and InsufficientCalendarPermissionsError are
   * remapped to HTTP 404 at the handler layer (IDOR prevention).
   *
   * The returned event carries schedules only (no content, location,
   * categories, series or media) and must not be emitted on the event bus.
   */
  private async loadEventForEditor(account: Account, eventId: string): Promise<{ event: CalendarEvent; calendar: Calendar }> {
    const eventEntity = await EventEntity.findByPk(eventId, {
      include: [EventScheduleEntity],
    });
    if (!eventEntity || !eventEntity.calendar_id) {
      throw new EventNotFoundError('Event not found');
    }

    const calendar = await this.calendarService.getCalendar(eventEntity.calendar_id);
    if (!calendar) {
      throw new EventNotFoundError('Event not found');
    }

    const calendars = await this.calendarService.editableCalendarsForUser(account);
    if (!calendars.some(c => c.id === calendar.id)) {
      throw new InsufficientCalendarPermissionsError(
        'Insufficient permissions to modify events in this calendar',
      );
    }

    const event = eventEntity.toModel();
    const scheduleEntities = (eventEntity.getDataValue('schedules') ?? []) as EventScheduleEntity[];
    event.schedules = scheduleEntities.map(s => s.toModel());
    return { event, calendar };
  }

  /**
   * Core idempotent write: find-or-create / flip-in-place an exclusion
   * schedule row anchored on startDate. Returns true if a change was made,
   * false if the row already matched and nothing was written.
   */
  private async writeExclusionRow(
    eventId: string,
    startDate: Date,
    hideFromPublic: boolean,
  ): Promise<boolean> {
    const existing = await EventScheduleEntity.findOne({
      where: { event_id: eventId, start_date: startDate, is_exclusion: true },
    });
    if (existing) {
      if (existing.hide_from_public === hideFromPublic) {
        return false;
      }
      existing.hide_from_public = hideFromPublic;
      await existing.save();
      return true;
    }
    const row = EventScheduleEntity.build({
      id: uuidv4(),
      event_id: eventId,
      timezone: 'UTC',
      start_date: startDate,
      end_date: null,
      event_end_time: null,
      frequency: null,
      interval: 0,
      count: 0,
      by_day: '',
      is_exclusion: true,
      hide_from_public: hideFromPublic,
    });
    await row.save();
    return true;
  }

  /**
   * Core delete: remove an exclusion schedule row anchored on startDate.
   * Returns true if a row was removed, false if nothing matched.
   */
  private async deleteExclusionRow(eventId: string, startDate: Date): Promise<boolean> {
    const existing = await EventScheduleEntity.findOne({
      where: { event_id: eventId, start_date: startDate, is_exclusion: true },
    });
    if (!existing) return false;
    await existing.destroy();
    return true;
  }

  /**
   * Validates that startDate coincides with an actual occurrence produced by
   * the event's RRuleSet. Throws InvalidOccurrenceDateError otherwise.
   *
   * Uses a ±1ms window to accommodate tiny floating-point rounding between
   * Luxon DateTime and JS Date. Caller is expected to have already
   * truncated startDate to millisecond precision.
   */
  private assertDateMatchesOccurrence(event: CalendarEvent, startDate: DateTime): void {
    const rruleSet = this.rrules(event);
    const ms = startDate.toUTC().toMillis();
    const hits = rruleSet.between(new Date(ms - 1), new Date(ms + 1));
    if (hits.length === 0) {
      throw new InvalidOccurrenceDateError();
    }
  }

  /**
   * Date-based cancellation. Keyed by an ISO occurrence start rather than a
   * materialized instance ID — decouples the UI from the materialization
   * horizon.
   *
   * Security binding: truncates startDate to millisecond precision before
   * validating occurrence membership to avoid sub-ms drift bypassing the
   * strict-date check.
   *
   * @param account - Authenticated account (must be calendar editor)
   * @param eventId - The owning event ID
   * @param startDate - Occurrence start datetime; must match the rrule
   * @param hideFromPublic - true for EXDATE-style hidden, false for
   *                         RECURRENCE-ID-style shown cancellation
   */
  async cancelOccurrenceByDate(
    account: Account,
    eventId: string,
    startDate: DateTime,
    hideFromPublic: boolean,
  ): Promise<void> {
    const { event, calendar } = await this.loadEventForEditor(account, eventId);
    // Truncate sub-millisecond precision before strict-date validation —
    // anything finer than ms is not representable by a JS Date and cannot
    // be matched against an RRuleSet expansion.
    const truncatedStart = startDate.startOf('millisecond');
    this.assertDateMatchesOccurrence(event, truncatedStart);

    const changed = await this.writeExclusionRow(
      eventId,
      truncatedStart.toUTC().toJSDate(),
      hideFromPublic,
    );
    if (!changed) {
      logger.info(
        { calendarId: calendar.id, eventId, startDate: truncatedStart.toISO() },
        'cancelOccurrenceByDate no-op: existing cancellation matches requested mode',
      );
      return;
    }

    logger.info(
      { calendarId: calendar.id, eventId, startDate: truncatedStart.toISO() },
      'Cancelled event occurrence by date',
    );

    // Read after the write, so followers get the whole event with this
    // cancellation. Scoped to the owning calendar: a reposting calendar's
    // categories must not go out under the owner's name.
    const updatedEvent = await this.eventService.getEventById(eventId, calendar.id);
    this.eventBus.emit('eventInstanceCancelled', {
      calendar,
      event: updatedEvent,
      hideFromPublic,
    });
  }

  /**
   * Date-based restore. Deletes the exclusion row for the given start date
   * if one exists; silent no-op otherwise.
   *
   * Asymmetry with cancelOccurrenceByDate: restore intentionally SKIPS
   * strict-date validation. Rationale: the success criterion of "restore"
   * is "exclusion row absent for this date," which any non-matching input
   * trivially satisfies. Validating the date would only raise pointless
   * errors for input that is already in the desired state.
   *
   * @param account - Authenticated account (must be calendar editor)
   * @param eventId - The owning event ID
   * @param startDate - Occurrence start datetime for the exclusion row
   */
  async restoreOccurrenceByDate(
    account: Account,
    eventId: string,
    startDate: DateTime,
  ): Promise<void> {
    const { calendar } = await this.loadEventForEditor(account, eventId);

    const removed = await this.deleteExclusionRow(eventId, startDate.toUTC().toJSDate());

    logger.info(
      { calendarId: calendar.id, eventId, startDate: startDate.toISO() },
      'Restored event occurrence by date',
    );

    if (removed) {
      // Read after the write and scoped to the owning calendar, as in
      // cancelOccurrenceByDate.
      const updatedEvent = await this.eventService.getEventById(eventId, calendar.id);
      this.eventBus.emit('eventInstanceRestored', {
        calendar,
        event: updatedEvent,
      });
    }
  }

  /**
   * Rebuilds the instance rows of every event against `now`, advancing each
   * event's materialised window to the generation horizon. Body of the
   * weekly `instances:refresh` worker job, and of the dev/e2e startup
   * refresh.
   *
   * Covers remote-origin events (`calendar_id` null) as well as local ones:
   * their rows are otherwise built only when the event is received.
   *
   * Calls buildEventInstances directly rather than emitting `eventUpdated`,
   * which would also reach the ActivityPub handler and announce an Update to
   * followers for what is only a local regeneration.
   *
   * Events are read in pages keyed on id. One event's failure is logged with
   * its id and counted; it does not stop the run.
   *
   * @param now - the instant the generation window is anchored at
   * @param pageSize - number of events read per query
   * @returns how many events were rebuilt and how many failed
   */
  async refreshAllEventInstances(
    now: Date = new Date(),
    pageSize: number = REFRESH_PAGE_SIZE,
  ): Promise<{ refreshed: number; failed: number }> {
    let refreshed = 0;
    let failed = 0;
    let lastId: string | null = null;

    for (;;) {
      const page: EventEntity[] = await EventEntity.findAll({
        where: lastId ? { id: { [Op.gt]: lastId } } : {},
        order: [['id', 'ASC']],
        limit: pageSize,
      });

      for (const eventEntity of page) {
        try {
          await this.buildEventInstances(eventEntity.toModel(), now);
          refreshed++;
        }
        catch (error) {
          failed++;
          logger.error({ err: error, eventId: eventEntity.id }, 'Event instance refresh failed');
        }
      }

      if (page.length < pageSize) {
        break;
      }
      lastId = page[page.length - 1].id;
    }

    return { refreshed, failed };
  }

  /**
   * The schedules an event's dates are expanded from: all of a local event's,
   * and those of a copy of another server's event that would be stored if it
   * arrived now. A copy stored before the inbound limits can hold more; its rows
   * are left as they are, and readers that match a date against cancellations
   * still read them all.
   *
   * Logged at debug level: this runs on every anonymous request.
   */
  private expandableSchedules(event: CalendarEvent): CalendarEventSchedule[] {
    if (!event.isRemote()) {
      return event.schedules;
    }
    const filtered = filterInboundSchedules(event.schedules);
    const capped = capInboundSchedules(filtered.schedules, DateTime.now());
    if (capped.schedules.length < event.schedules.length) {
      logger.debug({ eventId: event.id, ...filtered.dropped, ...capped.dropped }, 'stored copy expanded from fewer schedules');
    }
    return capped.schedules;
  }

  /**
   * Builds the occurrence set from an event's schedules, distinguishing between
   * hidden (EXDATE-style) and shown (RECURRENCE-ID-style) cancellations.
   *
   * Exclusion schedules only contribute exdate/exrule suppression to the set
   * when they are BOTH `isExclusion = true` AND `hideFromPublic = true`.
   * Shown cancellations (isExclusion = true, hideFromPublic = false) do not
   * emit exdate or rdate — their underlying occurrence is still produced by
   * the parent recurring rule, and the listing layer marks the materialized
   * instance as `isCancelled = true` instead. See
   * {@link markShownCancellations}.
   *
   * Zone convention: an event steps in its base schedule's zone. Every
   * recurrence steps wall-clock time in the {@link WallClockFrame} of the
   * event's {@link CalendarEvent.baseSchedule} — the non-exclusion schedule
   * with the earliest start, ties broken by id — whatever order the
   * schedules load in. dtstart, until and exrule starts enter that frame;
   * so does every query bound, and every result leaves it as a true
   * instant in instant order, so callers deal in instants only. A wall
   * time skipped by a change moves forward by the gap; one that occurs
   * twice takes the earlier offset. Single dates (rdates and hidden
   * one-off cancellations) keep their exact instants.
   *
   * Counted rules share MAX_COUNTED_STEPS, spent in start order so that the
   * result does not depend on load order either. A later one can lose some or
   * all of its dates to that; how many schedules did is logged at debug level,
   * since this runs on every anonymous request.
   *
   * A copy of another server's event expands from {@link expandableSchedules}.
   */
  private rrules(event: CalendarEvent): ZonedOccurrenceSet {
    const schedules = this.expandableSchedules(event);
    const frame = WallClockFrame.of(CalendarEvent.baseScheduleOf(schedules));
    const occurrences = new ZonedOccurrenceSet(frame, event.id);
    let stepsLeft = MAX_COUNTED_STEPS;
    let schedulesCut = 0;

    for (const schedule of [...schedules].sort(compareSchedulesByStart)) {
      // Only hidden cancellations (is_exclusion=true AND hide_from_public=true)
      // contribute suppression to the rrule set. Shown cancellations are no-ops
      // here — the underlying occurrence is still produced by the parent rule
      // and is flagged as cancelled at listing time.
      const isHiddenCancellation = schedule.isExclusion && schedule.hideFromPublic;
      const isShownCancellation = schedule.isExclusion && !schedule.hideFromPublic;
      if (isShownCancellation) {
        continue;
      }

      if (neverMatches(schedule, frame)) {
        continue;
      }

      const rule = buildScheduleRule(schedule, frame);
      if ( rule ) {
        const bounded = withinCountedSteps(schedule, rule, stepsLeft);
        stepsLeft -= bounded.steps;
        if (!schedule.isExclusion && bounded.rule !== rule) {
          schedulesCut++;
        }
        if (bounded.rule) {
          occurrences.addRule(bounded.rule, isHiddenCancellation);
        }
      }
      else if (schedule.startDate) {
        occurrences.addDate(schedule.startDate, isHiddenCancellation);
      }
    }
    if (schedulesCut > 0) {
      logger.debug({ eventId: event.id, schedulesCut }, 'counted schedules cut short');
    }
    return occurrences;
  }

  /**
   * Mutates the given instances in-place to set `isCancelled = true` for every
   * instance of a cancelled event, and for any instance whose start matches a
   * shown-cancellation schedule (is_exclusion = true, hide_from_public = false)
   * on the parent event.
   *
   * `event.status` is the owner's fact about the whole event;
   * `instance.isCancelled` is derived from it and from the single-date
   * cancellations, and says that this occurrence does not go ahead. Hidden
   * cancellations are not considered here: a hidden date of a cancelled event
   * is still dropped by {@link isHiddenCancellation}.
   *
   * Reads only from the event's already-loaded schedules — no additional DB
   * query. Starts are matched to the minute, as by {@link isSameStoredStart}.
   */
  private markShownCancellations(instances: CalendarEventInstance[]): void {
    const index = new Map<CalendarEventSchedule[], CancellationMinutes>();
    for (const instance of instances) {
      if (instance.event?.status === 'cancelled') {
        instance.isCancelled = true;
      }
      const schedules = instance.event?.schedules;
      if (!schedules || schedules.length === 0) {
        continue;
      }
      if (this.cancellationMinutes(schedules, index).shown.has(minuteOf(instance.start))) {
        instance.isCancelled = true;
      }
    }
  }

  /**
   * The cancellation minutes of a schedules array, built on first use and kept
   * in `index`, which lives for one call. A start that is not a valid time is
   * left out, so it matches nothing.
   */
  private cancellationMinutes(
    schedules: CalendarEventSchedule[],
    index: Map<CalendarEventSchedule[], CancellationMinutes>,
  ): CancellationMinutes {
    let minutes = index.get(schedules);
    if (!minutes) {
      minutes = { shown: new Set<number>(), hidden: new Set<number>() };
      for (const schedule of schedules) {
        if (!schedule.isExclusion || !schedule.startDate) {
          continue;
        }
        const minute = minuteOf(schedule.startDate);
        if (Number.isFinite(minute)) {
          (schedule.hideFromPublic ? minutes.hidden : minutes.shown).add(minute);
        }
      }
      index.set(schedules, minutes);
    }
    return minutes;
  }

  /**
   * True when the instance's start matches a hidden-cancellation schedule
   * (is_exclusion = true, hide_from_public = true) on the parent event.
   *
   * The materialized row survives a hidden cancellation because the cancel
   * handler skips the instance rebuild, so public read paths must filter it
   * in memory. Reads only the already-loaded schedules and matches starts by
   * {@link isSameStoredStart}, like {@link markShownCancellations}.
   */
  private isHiddenCancellation(instance: CalendarEventInstance): boolean {
    const schedules = instance.event?.schedules;
    if (!schedules || schedules.length === 0) {
      return false;
    }
    return schedules.some(schedule =>
      schedule.isExclusion
      && schedule.hideFromPublic
      && schedule.startDate
      && this.isSameStoredStart(schedule.startDate, instance.start),
    );
  }

  /**
   * True when a cancellation's start and an instance's start fall in the same
   * UTC minute, the precision rows are stored at; a schedule's start may carry
   * seconds. An event's rows are unique on their start, so no two of its
   * occurrences share a minute.
   */
  private isSameStoredStart(cancelledStart: DateTime, instanceStart: DateTime): boolean {
    return cancelledStart.toUTC().startOf('minute').toMillis()
      === instanceStart.toUTC().startOf('minute').toMillis();
  }

  /**
   * Returns the instances minus any hidden cancellation
   * (see {@link isHiddenCancellation}).
   */
  private dropHiddenCancellations(instances: CalendarEventInstance[]): CalendarEventInstance[] {
    const index = new Map<CalendarEventSchedule[], CancellationMinutes>();
    return instances.filter((instance) => {
      const schedules = instance.event?.schedules;
      return !schedules
        || !this.cancellationMinutes(schedules, index).hidden.has(minuteOf(instance.start));
    });
  }

  /**
   * Expands the event's RRuleSet beyond the materialization horizon to return
   * a window of upcoming occurrences. Differs from {@link generateInstances} in
   * two ways:
   *   1. Does not persist — results are transient DTOs for UI consumption.
   *   2. Not bound by the generation horizon — the caller supplies the
   *      window via (afterDate, limit).
   *
   * The search ends 50 years after afterDate, or sooner once one window of it
   * has visited MAX_WALK_DATES dates (see UPCOMING_WINDOW_YEARS). Occurrences
   * past that are neither returned nor counted in hasMore.
   *
   * Each occurrence is tagged with a state:
   *   - 'active': produced by the rrule, no matching exclusion row
   *   - 'cancelled-shown': produced by the rrule, matching exclusion row with
   *                        hide_from_public=false
   *   - 'hidden': matching exclusion row with hide_from_public=true (absent
   *               from the RRuleSet output but surfaced in results so the
   *               owner can see and restore it)
   *
   * Signature note: this method takes an event-first signature rather than the
   * typical `(account, ...)` pattern. The editor authorization check is
   * performed handler-side before calling this service method. See the
   * cancel-recurring-occurrence-ux plan (Task 2) for rationale.
   *
   * @param event - The recurring event; its schedules must be loaded
   * @param afterDate - Occurrences with start strictly greater than afterDate are included
   * @param limit - Maximum occurrences to return (caller-clamped to [1, 50])
   * @returns Occurrences with state flags and a hasMore indicator
   */
  async listUpcomingOccurrences(
    event: CalendarEvent,
    afterDate: DateTime,
    limit: number,
  ): Promise<UpcomingOccurrencesResult> {
    const rruleSet = this.rrules(event);

    // One more than asked for, to compute hasMore.
    const produced = rruleSet.next(afterDate.toJSDate(), limit + 1);
    const hasMoreFromRrule = produced.length > limit;
    const rruleDates = produced.slice(0, limit);

    // Collect hidden-cancellation dates after afterDate; they are not in the
    // RRuleSet output (exrule/exdate suppressed them) but we want the user to
    // see and restore them.
    const afterMs = afterDate.toMillis();
    const hiddenSchedules = (event.schedules ?? []).filter(s =>
      s.isExclusion && s.hideFromPublic && s.startDate
      && s.startDate.toMillis() > afterMs,
    );

    // Build unified set, dedupe by ms timestamp (hidden dates should never
    // appear in rruleDates, but guard defensively).
    const byMs = new Map<number, UpcomingOccurrence>();
    for (const d of rruleDates) {
      const start = DateTime.fromJSDate(d).toUTC();
      byMs.set(start.toMillis(), { start, state: 'active', scheduleId: null });
    }
    // Tag shown cancellations: the underlying rrule-produced date whose start
    // matches a shown-exclusion schedule.
    for (const schedule of event.schedules ?? []) {
      if (!schedule.isExclusion || schedule.hideFromPublic || !schedule.startDate) continue;
      const ms = schedule.startDate.toUTC().toMillis();
      if (byMs.has(ms)) {
        byMs.set(ms, {
          start: schedule.startDate.toUTC(),
          state: 'cancelled-shown',
          scheduleId: schedule.id ?? null,
        });
      }
    }
    for (const schedule of hiddenSchedules) {
      const start = schedule.startDate!.toUTC();
      byMs.set(start.toMillis(), {
        start,
        state: 'hidden',
        scheduleId: schedule.id ?? null,
      });
    }

    // Sort and truncate to `limit`. hasMore is true if the RRule produced more
    // than limit OR any hidden schedule fell outside the first `limit` slots.
    const merged = Array.from(byMs.values()).sort(
      (a, b) => a.start.toMillis() - b.start.toMillis(),
    );
    const occurrences = merged.slice(0, limit);
    const hasMore = hasMoreFromRrule || merged.length > limit;

    return { occurrences, hasMore };
  }

  /**
   * The start of the event's next stored occurrence after `afterDate` that no
   * cancellation covers, or null. Reads event_instance only; never expands a
   * recurrence.
   *
   * A cancelled occurrence can still have a row, so the query leaves out the
   * starts of the event's exclusion schedules, hidden and shown alike. Null is
   * also returned, without a query, when those schedules cannot settle which
   * rows are cancelled: no positive schedule is loaded, or an exclusion recurs.
   *
   * @param event - The event; its schedules must be loaded
   * @param afterDate - Only occurrences strictly after this instant count
   * @returns The occurrence's start in UTC, or null when no stored row
   *   qualifies
   */
  async findNextStoredOccurrence(event: CalendarEvent, afterDate: DateTime): Promise<DateTime | null> {
    const schedules = event.schedules ?? [];
    const exclusions = schedules.filter(schedule => schedule.isExclusion);
    if (exclusions.length === schedules.length || exclusions.some(schedule => schedule.frequency)) {
      return null;
    }

    // Rows are stored at minute precision; an exclusion's start may carry seconds.
    const cancelledStarts = exclusions.flatMap(({ startDate }) =>
      startDate ? [startDate.startOf('minute').toJSDate()] : [],
    );
    const next = await EventInstanceEntity.findOne({
      attributes: ['start_time'],
      where: {
        event_id: event.id,
        start_time: { [Op.gt]: afterDate.toJSDate(), [Op.notIn]: cancelledStarts },
      },
      order: [['start_time', 'ASC']],
    });
    return next ? DateTime.fromJSDate(next.start_time, { zone: 'utc' }) : null;
  }

  /**
   * The event's only occurrence on the local calendar day of `startTime`, or
   * null when that day holds none or several.
   *
   * The day is taken in the event's own zone, its base schedule's (DEC-023),
   * so a link to an evening occurrence finds the same evening after the
   * owner moves the time, wherever the visitor is. Occurrences come from the
   * same set listing and materialization expand: a hidden cancellation is
   * not one, a shown cancellation still is. Nothing is persisted.
   *
   * Bounded like {@link findOrMaterializeInstanceWithDetails}: a probe past
   * the generation horizon on an unbounded recurring schedule returns null
   * before rrule runs.
   *
   * @param event - The event; its schedules must be loaded
   * @param startTime - Any instant on the day to search
   * @returns The occurrence's start in UTC, or null
   */
  async findSameDayOccurrence(event: CalendarEvent, startTime: DateTime): Promise<DateTime | null> {
    const base = event.baseSchedule();
    if (!base?.startDate) {
      return null;
    }
    const preflightMonths = await this.resolveGenerationHorizonMonths()
      + EventInstanceService.UNBOUNDED_PREFLIGHT_MARGIN_MONTHS;
    if (this.exceedsUnboundedHorizon(event, startTime, preflightMonths)) {
      return null;
    }

    const local = startTime.setZone(base.startDate.zone);
    const hits = this.rrules(event).between(
      local.startOf('day').toJSDate(),
      local.endOf('day').toJSDate(),
    );
    return hits.length === 1 ? DateTime.fromJSDate(hits[0]).toUTC() : null;
  }

  /**
   * Generates event instances from the event's schedules.
   *
   * Instance materialization differentiates between two schedule kinds:
   *
   * 1. **Recurring expansions** are materialized for a forward
   *    rolling window of [now, {@link generationWindowEnd}]. Bounded
   *    schedules (with `count` or `until`) still end where they say —
   *    `between()` intersects the bounded series with the window. Only the
   *    soonest {@link MAX_UPCOMING_DATES_PER_REBUILD} of the window are kept.
   *
   * 2. **Non-recurring single occurrences (rdate)** are materialized 1:1
   *    with their schedule regardless of whether the start is in the past.
   *    This preserves stable shareable public URLs (DEC-004) for one-off
   *    events, per-event ICS downloads, and OG/Twitter card meta tags
   *    across regenerations. Hidden cancellations (exdate and exrule) still
   *    suppress past rdates the same way they suppress future ones.
   *
   * Computes instance end times by applying the duration derived from the
   * event's base schedule (see {@link computeOccurrenceEndTime}). If it has no
   * eventEndTime, instances receive null end times.
   *
   * @param event - The event containing schedules to generate instances from
   * @param now - The reference "now" for window computation
   * @param horizonMonths - The resolved generation horizon, from
   *              {@link resolveGenerationHorizonMonths}
   * @returns Array of CalendarEventInstance with computed start and end times
   */
  private generateInstances(event: CalendarEvent, now: Date, horizonMonths: number): CalendarEventInstance[] {
    const rruleSet = this.rrules(event);

    const windowEnd = generationWindowEnd(now, horizonMonths);

    // Recurring expansions + any rdates that happen to fall inside the window.
    // They come in instant order, so the cut keeps the soonest.
    const upcomingDates = rruleSet.between(now, windowEnd);
    const windowedDates = upcomingDates.slice(0, MAX_UPCOMING_DATES_PER_REBUILD);

    // Past rdates below the window's lower bound must still be materialized,
    // so that a one-off event's row (and its shareable anonymous URL) does
    // not vanish on regeneration once the event date has passed. Hidden
    // cancellations, one-off or recurring, still suppress past dates.
    const pastRdates = rruleSet.oneOffsBefore(now);

    // Union, dedupe by timestamp, and sort chronologically.
    const seen = new Set<number>();
    const allDates: Date[] = [...pastRdates, ...windowedDates]
      .filter(d => {
        const t = d.getTime();
        if (seen.has(t)) return false;
        seen.add(t);
        return true;
      })
      .sort((a, b) => a.getTime() - b.getTime());

    const leftOut = upcomingDates.length - windowedDates.length;
    if (leftOut > 0) {
      logger.warn(
        { eventId: event.id, generated: allDates.length + leftOut, kept: allDates.length },
        'upcoming dates cut to the limit',
      );
    }

    return allDates.map((date: Date) => {
      // Minute-truncation invariant: event_instance.start_time is stored at
      // minute precision because the public instance slug (yyyymmdd-hhmm) and
      // the findOrMaterializeInstanceWithDetails cache-hit lookup both do
      // exact equality against a minute-precise DateTime. A rule's dates inherit
      // sub-minute precision from its start if present, so truncate here —
      // this is the single materialization point for every stored row.
      // Enforced by migration 0025's unique index on (event_id, start_time).
      const startDate = DateTime.fromJSDate(date).startOf('minute');
      // Duration is applied per-occurrence via the shared helper so that
      // findOrMaterializeInstanceWithDetails computes end times identically.
      const endDate = this.computeOccurrenceEndTime(event, startDate);

      return new CalendarEventInstance(uuidv4(), event, startDate, endDate);
    });
  }
}
