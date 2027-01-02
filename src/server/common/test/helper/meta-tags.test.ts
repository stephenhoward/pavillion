import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { DateTime } from 'luxon';
import path from 'path';
import { createRequire } from 'module';

import { parseEventPageParams, buildEventMetaTags, PublicInterfaceHolder } from '@/server/common/helper/meta-tags';
import { isResolvableCalendarUrlName } from '@/common/validation/calendarUrlName';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { CalendarEvent, CalendarEventContent, CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import CalendarEventInstance from '@/common/model/event_instance';
import { Media } from '@/common/model/media';

/**
 * Creates a mock Calendar with content and optional defaultEventImage.
 */
function createMockCalendar(opts: { name?: string; defaultImageId?: string } = {}): Calendar {
  const calendar = new Calendar('cal-uuid-1', 'my-calendar');
  const content = new CalendarContent('en', opts.name ?? 'My Calendar', 'A test calendar');
  calendar.addContent(content);

  if (opts.defaultImageId) {
    const media = new Media(opts.defaultImageId, 'cal-uuid-1', '', 'image.jpg', 'image/jpeg', 0);
    calendar.defaultEventImage = media;
  }

  return calendar;
}

/**
 * Creates a mock CalendarEvent with content and optional media.
 */
function createMockEvent(opts: {
  id?: string;
  name?: string;
  description?: string;
  mediaId?: string;
  locale?: string;
} = {}): CalendarEvent {
  const event = new CalendarEvent(opts.id ?? 'event-uuid-1', 'cal-uuid-1');
  const locale = opts.locale ?? 'en';
  const content = new CalendarEventContent(
    locale,
    opts.name ?? 'Test Event',
    opts.description ?? 'A great event',
  );
  event.addContent(content);

  if (opts.mediaId) {
    event.media = new Media(opts.mediaId, 'cal-uuid-1', '', 'image.jpg', 'image/jpeg', 0);
  }

  return event;
}

/**
 * Regex source for an English date prefix. ICU joins the date and time with
 * ", " or " at " depending on its CLDR version, and may put a narrow no-break
 * space before AM/PM, so neither is matched literally.
 */
function datePattern(day: string, time: string, zone: string): string {
  return `${day}(?:,|\\sat)\\s${time.replace(/ /g, '\\s')}\\s${zone}`;
}

/**
 * Adds a schedule to an event, starting at the UTC instant `utcIso` and held
 * in `zone` the way a stored schedule carries its own zone.
 */
function addSchedule(
  event: CalendarEvent,
  utcIso: string,
  zone: string,
  opts: { frequency?: EventFrequency; isExclusion?: boolean; hideFromPublic?: boolean } = {},
): CalendarEventSchedule {
  const start = DateTime.fromISO(utcIso, { zone: 'utc' }).setZone(zone);
  const schedule = new CalendarEventSchedule(`schedule-${event.schedules.length + 1}`, start);
  schedule.frequency = opts.frequency ?? null;
  schedule.isExclusion = opts.isExclusion ?? false;
  schedule.hideFromPublic = opts.hideFromPublic ?? true;
  event.schedules.push(schedule);
  return schedule;
}

describe('MetaTags Helper', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  function createMockInterface() {
    return {
      current: {
        getCalendarByName: sandbox.stub(),
        getEventById: sandbox.stub(),
        getEventInstanceById: sandbox.stub(),
        findOrMaterializeInstanceWithDetails: sandbox.stub(),
        findNextStoredOccurrence: sandbox.stub(),
      },
    } as unknown as PublicInterfaceHolder;
  }

  afterEach(() => {
    sandbox.restore();
    vi.restoreAllMocks();
  });

  describe('parseEventPageParams', () => {
    // Event ids address a uuid column, so the parser requires the 8-4-4-4-12
    // shape. EVENT_ID is v4 (what this instance mints); PEER_EVENT_ID carries a
    // version-1 nibble, standing in for an id minted by a federated peer.
    const EVENT_ID = '3f1c0a2e-6b4d-4e8a-9c17-2d5f8b0a1e33';
    const PEER_EVENT_ID = '3f1c0a2e-6b4d-1e8a-8c17-2d5f8b0a1e33';

    it('should extract params from /calendar/events/eventId', () => {
      const result = parseEventPageParams(`/my-calendar/events/${EVENT_ID}`);
      expect(result).toEqual({
        calendarUrlName: 'my-calendar',
        eventId: EVENT_ID,
      });
    });

    it('parses a path with a timestamp slug as instanceStartTime', () => {
      const result = parseEventPageParams(`/my-calendar/events/${EVENT_ID}/20260508-1800`);
      expect(result).toEqual({
        calendarUrlName: 'my-calendar',
        eventId: EVENT_ID,
        instanceStartTime: '20260508-1800',
      });
    });

    it('should extract params from /en/calendar/events/eventId (locale-prefixed)', () => {
      const result = parseEventPageParams(`/en/my-calendar/events/${EVENT_ID}`);
      expect(result).toEqual({
        calendarUrlName: 'my-calendar',
        eventId: EVENT_ID,
      });
    });

    it('parses a locale-prefixed path with a timestamp slug', () => {
      const result = parseEventPageParams(`/fr/my-calendar/events/${EVENT_ID}/20260508-1800`);
      expect(result).toEqual({
        calendarUrlName: 'my-calendar',
        eventId: EVENT_ID,
        instanceStartTime: '20260508-1800',
      });
    });

    it('treats a two-letter non-locale first segment as a calendar name', () => {
      // 'nz' is not a supported language code, so it must be read as a calendar
      // name rather than stripped as a locale prefix -- which is why the locale
      // strip validates the code instead of matching a bare two-letter shape.
      const result = parseEventPageParams(`/nz/events/${EVENT_ID}`);
      expect(result).toEqual({
        calendarUrlName: 'nz',
        eventId: EVENT_ID,
      });
    });

    it('accepts a single trailing slash', () => {
      // The router matches `/cal/events/:id/` and the site SPA renders the event
      // page for it, so the parser must resolve meta tags for it too.
      expect(parseEventPageParams(`/my-calendar/events/${EVENT_ID}/`)).toEqual({
        calendarUrlName: 'my-calendar',
        eventId: EVENT_ID,
      });
      expect(parseEventPageParams(`/my-calendar/events/${EVENT_ID}/20260508-1800/`)).toEqual({
        calendarUrlName: 'my-calendar',
        eventId: EVENT_ID,
        instanceStartTime: '20260508-1800',
      });
    });

    it('accepts a uuid that is not version 4', () => {
      // looksLikeUuid, not isValidUuidV4: the check guards a uuid column, and an
      // event id minted by a federated peer need not carry v4 bits.
      expect(parseEventPageParams(`/my-calendar/events/${PEER_EVENT_ID}`)).toEqual({
        calendarUrlName: 'my-calendar',
        eventId: PEER_EVENT_ID,
      });
    });

    it('returns null when the event id is not uuid-shaped', () => {
      // Without this the id reaches Postgres as `where: { id: ... }` against a
      // uuid column, raising once per request on an unrate-limited route.
      expect(parseEventPageParams('/my-calendar/events/zzzz')).toBeNull();
      expect(parseEventPageParams('/my-calendar/events/event-123')).toBeNull();
      expect(parseEventPageParams(`/my-calendar/events/${EVENT_ID}x`)).toBeNull();
      expect(parseEventPageParams('/my-calendar/events/3f1c0a2e6b4d4e8a9c172d5f8b0a1e33')).toBeNull();
    });

    it('returns null for paths whose instance segment is not a valid slug', () => {
      expect(parseEventPageParams(`/my-calendar/events/${EVENT_ID}/not-a-slug`)).toBeNull();
      // Per DEC-006, UUID instance slugs are no longer valid.
      expect(parseEventPageParams(`/my-calendar/events/${EVENT_ID}/00000000-0000-0000-0000-000000000000`)).toBeNull();
    });

    it('rejects over-long calendarUrlName segments', () => {
      const huge = 'a'.repeat(200);
      expect(parseEventPageParams(`/${huge}/events/${EVENT_ID}`)).toBeNull();
    });

    it('rejects over-long eventId segments', () => {
      const huge = 'a'.repeat(100);
      expect(parseEventPageParams(`/my-calendar/events/${huge}`)).toBeNull();
    });

    it('should return null for /calendar (calendar page)', () => {
      expect(parseEventPageParams('/my-calendar')).toBeNull();
    });

    it('should return null for /calendar/series/seriesName (series page)', () => {
      expect(parseEventPageParams('/my-calendar/series/weekly-meetup')).toBeNull();
    });

    it('should return null for / (root)', () => {
      expect(parseEventPageParams('/')).toBeNull();
    });

    it('should return null for /api/public/v1/events/id (API path)', () => {
      expect(parseEventPageParams(`/api/public/v1/events/${EVENT_ID}`)).toBeNull();
    });

    it('returns null when the first segment is a reserved route segment', () => {
      // These are structurally identical to a root event page; only the
      // reservation check keeps them from resolving as one.
      expect(parseEventPageParams(`/api/events/${EVENT_ID}`)).toBeNull();
      expect(parseEventPageParams(`/admin/events/${EVENT_ID}`)).toBeNull();
      expect(parseEventPageParams(`/discover/events/${EVENT_ID}`)).toBeNull();
      expect(parseEventPageParams(`/view/events/${EVENT_ID}`)).toBeNull();
      expect(parseEventPageParams(`/auth/events/${EVENT_ID}/20260508-1800`)).toBeNull();
    });

    it('folds case when testing the first segment for reservation', () => {
      // Asserts the parser delegates case handling to isReservedRouteSegment
      // rather than relying on the regex's own /i flag.
      expect(parseEventPageParams(`/API/events/${EVENT_ID}`)).toBeNull();
      expect(parseEventPageParams(`/Admin/events/${EVENT_ID}`)).toBeNull();
    });

    it('rejects a reserved first segment behind a locale prefix', () => {
      // The locale is stripped before the reservation check, so the segment
      // tested is the calendar slot -- not the locale, which is itself reserved.
      expect(parseEventPageParams(`/fr/admin/events/${EVENT_ID}`)).toBeNull();
    });

    it('strips at most one locale prefix', () => {
      // Only one prefix is removed, so a doubled prefix leaves `es` in the
      // calendar slot and the path stops matching. This is what makes the
      // caller's obligation to pass a raw req.path (never a pre-stripped path)
      // load-bearing: a second strip elsewhere would resolve this as
      // my-calendar's event page.
      expect(parseEventPageParams(`/fr/es/my-calendar/events/${EVENT_ID}`)).toBeNull();
    });

    it('does not decode percent-encoding before the reservation check', () => {
      // Express matches routes on the raw pathname, so the check sees the
      // encoded spelling and does not fire. The parse succeeds with the literal
      // segment; what makes that safe lives one layer up, in the
      // getCalendarByName test below.
      expect(parseEventPageParams(`/%61dmin/events/${EVENT_ID}`)).toEqual({
        calendarUrlName: '%61dmin',
        eventId: EVENT_ID,
      });
    });

    it('returns null for the retired /view/ shape', () => {
      // DEC-018 retires /view/ as an address; the server 301s it, so meta-tag
      // resolution must never treat it as a live event page.
      expect(parseEventPageParams(`/view/my-calendar/events/${EVENT_ID}`)).toBeNull();
      expect(parseEventPageParams(`/view/my-calendar/events/${EVENT_ID}/20260508-1800`)).toBeNull();
      expect(parseEventPageParams(`/fr/view/my-calendar/events/${EVENT_ID}`)).toBeNull();
    });
  });

  describe('buildEventMetaTags', () => {
    const baseUrl = 'https://example.com';

    it('should return correct MetaTagData with title, description, image, url for an event', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent({ mediaId: 'media-uuid-1' });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.title).toBe('Test Event');
      expect(result!.description).toBe('A great event');
      expect(result!.image).toBe('https://example.com/api/v1/media/media-uuid-1');
      expect(result!.url).toBe('https://example.com/my-calendar/events/event-uuid-1');
      expect(result!.type).toBe('article');
      expect(result!.siteName).toBe('My Calendar');
    });

    it('constructs the instance canonical URL from the timestamp slug', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent({ mediaId: 'media-uuid-2' });
      const instance = new CalendarEventInstance(
        'instance-uuid-1',
        event,
        DateTime.fromISO('2026-05-08T18:00:00', { zone: 'utc' }),
        DateTime.fromISO('2026-05-08T20:00:00', { zone: 'utc' }),
      );

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.findOrMaterializeInstanceWithDetails as sinon.SinonStub).resolves(instance);

      const params = {
        calendarUrlName: 'my-calendar',
        eventId: 'event-uuid-1',
        instanceStartTime: '20260508-1800',
      };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.title).toBe('Test Event');
      expect(result!.url).toBe('https://example.com/my-calendar/events/event-uuid-1/20260508-1800');

      // Verify the interface lookup was performed via findOrMaterializeInstanceWithDetails
      // with a DateTime derived from the slug.
      const call = (iface.current!.findOrMaterializeInstanceWithDetails as sinon.SinonStub).getCall(0);
      expect(call.args[0]).toBe('event-uuid-1');
      const passedDt = call.args[1] as DateTime;
      expect(passedDt.toUTC().toISO()).toBe('2026-05-08T18:00:00.000Z');
    });

    it('constructs the non-instance canonical URL when no slug is present', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent();

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.url).toBe('https://example.com/my-calendar/events/event-uuid-1');
    });

    it('returns null when instanceStartTime slug fails to parse', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);

      // Slug that structurally matches the regex but is semantically invalid
      // (e.g. month 99). parseInstanceSlug returns null in this case.
      const params = {
        calendarUrlName: 'my-calendar',
        eventId: 'event-uuid-1',
        instanceStartTime: '20269913-9999',
      };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).toBeNull();
    });

    it('returns null when the materialized instance is not found', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.findOrMaterializeInstanceWithDetails as sinon.SinonStub).resolves(null);

      const params = {
        calendarUrlName: 'my-calendar',
        eventId: 'event-uuid-1',
        instanceStartTime: '20260508-1800',
      };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).toBeNull();
    });

    it('keeps author-escaped angle brackets as text', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent({ description: 'a &lt; b &gt; c' });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result!.description).toBe('a < b > c');
    });

    it('strips real tags, decodes entities, and keeps an unclosed <', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent({
        description: '<p>Bold <b>text</b> &amp; more</p> 1 < 2',
      });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result!.description).toBe('Bold text & more 1 < 2');
    });

    it('decodes an encoded entity once, so &amp;lt; previews as the literal &lt;', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent({ description: 'Use &amp;lt; for less-than' });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result!.description).toBe('Use &lt; for less-than');
    });

    it('leaves no timeout timer pending after the build resolves', async () => {
      vi.useFakeTimers();
      try {
        const iface = createMockInterface();
        const calendar = createMockCalendar();
        const event = createMockEvent();

        (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
        (iface.current!.getEventById as sinon.SinonStub).resolves(event);

        const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
        const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

        expect(result).not.toBeNull();
        expect(vi.getTimerCount()).toBe(0);
      }
      finally {
        vi.useRealTimers();
      }
    });

    it('should strip HTML tags from description', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent({
        description: '<p>Hello <strong>world</strong></p><br/><em>italic</em>',
      });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.description).toBe('Hello worlditalic');
    });

    it('keeps a long run of unclosed "<" fast and leaves it as text', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent({ description: `<p>Intro</p> ${'< '.repeat(50000)}` });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const start = performance.now();
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);
      const elapsed = performance.now() - start;

      expect(result).not.toBeNull();
      expect(result!.description.startsWith('Intro < < <')).toBe(true);
      expect(result!.description.length).toBeLessThanOrEqual(200);
      // The quadratic regex took ~15 s at this size.
      expect(elapsed).toBeLessThan(1000);
    });

    it('cuts the description at a word boundary and ends with an ellipsis', async () => {
      const iface = createMockInterface();
      const event = createMockEvent({ description: 'Open hours at the studio. '.repeat(12) });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(createMockCalendar());
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      const description = result!.description;
      expect(description.length).toBeLessThanOrEqual(200);
      expect(description.endsWith('…')).toBe(true);
      // Everything before the ellipsis is whole words of the source text.
      const kept = description.slice(0, -1);
      expect(kept).toMatch(/\S$/);
      expect(('Open hours at the studio. '.repeat(12) + ' ').startsWith(kept + ' ')).toBe(true);
    });

    it('drops a single over-long token rather than splitting it', async () => {
      const iface = createMockInterface();
      const url = 'https://example.org/' + 'a'.repeat(240);
      const event = createMockEvent({ description: `Details: ${url}` });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(createMockCalendar());
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.description).toBe('Details:…');
    });

    it('collapses runs of whitespace in the description', async () => {
      const iface = createMockInterface();
      const event = createMockEvent({ description: '<p>Open\n\n  hours</p>\t<p>today</p>' });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(createMockCalendar());
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result!.description).toBe('Open hours today');
    });

    describe('description date prefix', () => {
      const NEW_YORK = 'America/New_York';
      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };

      async function buildUndated(event: CalendarEvent, iface = createMockInterface(), locale = 'en') {
        (iface.current!.getCalendarByName as sinon.SinonStub).resolves(createMockCalendar());
        (iface.current!.getEventById as sinon.SinonStub).resolves(event);
        return buildEventMetaTags(iface, params, locale, baseUrl);
      }

      it('prefixes the description with the occurrence date on an instance page', async () => {
        const iface = createMockInterface();
        const event = createMockEvent();
        addSchedule(event, '2026-01-02T23:00:00Z', NEW_YORK, { frequency: EventFrequency.WEEKLY });
        const instance = new CalendarEventInstance(
          'instance-uuid-1',
          event,
          DateTime.fromISO('2026-05-08T22:00:00', { zone: 'utc' }),
          null,
        );

        (iface.current!.getCalendarByName as sinon.SinonStub).resolves(createMockCalendar());
        (iface.current!.findOrMaterializeInstanceWithDetails as sinon.SinonStub).resolves(instance);

        const result = await buildEventMetaTags(
          iface,
          { ...params, instanceStartTime: '20260508-2200' },
          'en',
          baseUrl,
        );

        expect(result!.description).toMatch(new RegExp(`^${datePattern('Friday, May 8', '6:00 PM', 'EDT')} · A great event$`));
        expect((iface.current!.findNextStoredOccurrence as sinon.SinonStub).called).toBe(false);
      });

      it('prefixes the description with the next occurrence on an undated recurring event', async () => {
        const iface = createMockInterface();
        const event = createMockEvent();
        addSchedule(event, '2025-01-02T23:00:00Z', NEW_YORK, { frequency: EventFrequency.WEEKLY });
        (iface.current!.findNextStoredOccurrence as sinon.SinonStub).resolves(
          DateTime.fromISO('2026-11-26T23:00:00Z', { zone: 'utc' }),
        );

        const result = await buildUndated(event, iface);

        expect(result!.description).toMatch(new RegExp(`^${datePattern('Thursday, November 26', '6:00 PM', 'EST')} · A great event$`));
        const call = (iface.current!.findNextStoredOccurrence as sinon.SinonStub).getCall(0);
        expect(call.args).toHaveLength(2);
        expect(call.args[0]).toBe(event);
        expect(DateTime.isDateTime(call.args[1])).toBe(true);
      });

      it('prefixes the description with the start of a non-recurring event', async () => {
        const iface = createMockInterface();
        const event = createMockEvent();
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);

        const result = await buildUndated(event, iface);

        expect(result!.description).toMatch(new RegExp(`^${datePattern('Wednesday, November 26', '6:00 PM', 'EST')} · A great event$`));
        expect((iface.current!.findNextStoredOccurrence as sinon.SinonStub).called).toBe(false);
      });

      it('states the next stored occurrence of an event with several dated schedules', async () => {
        const iface = createMockInterface();
        const event = createMockEvent();
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);
        addSchedule(event, '2026-12-03T23:00:00Z', NEW_YORK);
        (iface.current!.findNextStoredOccurrence as sinon.SinonStub).resolves(
          DateTime.fromISO('2026-12-03T23:00:00Z', { zone: 'utc' }),
        );

        const result = await buildUndated(event, iface);

        expect(result!.description).toMatch(new RegExp(`^${datePattern('Thursday, December 3', '6:00 PM', 'EST')} · A great event$`));
      });

      it('keeps the date prefix whole within the 200-character budget', async () => {
        const event = createMockEvent({ description: 'Bring a friend and a snack. '.repeat(20) });
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);

        const result = await buildUndated(event);

        const description = result!.description;
        expect(description.length).toBeLessThanOrEqual(200);
        expect(description).toMatch(new RegExp(`^${datePattern('Wednesday, November 26', '6:00 PM', 'EST')} · Bring a friend`));
        expect(description.endsWith('…')).toBe(true);
        expect(description.slice(0, -1)).toMatch(/\S$/);
      });

      it('uses the local date in the base schedule zone when the UTC date differs', async () => {
        const event = createMockEvent();
        // 23:30 on Wednesday in Los Angeles is already Thursday in UTC.
        addSchedule(event, '2026-11-26T07:30:00Z', 'America/Los_Angeles');

        const result = await buildUndated(event);

        expect(result!.description).toMatch(new RegExp(`^${datePattern('Wednesday, November 25', '11:30 PM', 'PST')} · A great event$`));
      });

      it('formats the date in the resolved language', async () => {
        const event = createMockEvent({ locale: 'fr', name: 'Atelier', description: 'Portes ouvertes' });
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);

        const result = await buildUndated(event, createMockInterface(), 'fr');

        expect(result!.description).toMatch(/^mercredi 26 novembre.* · Portes ouvertes$/);
      });

      it('gives no prefix for an invalid zone and never shows "Invalid DateTime"', async () => {
        const iface = createMockInterface();
        const event = createMockEvent();
        addSchedule(event, '2026-01-02T23:00:00Z', 'Mars/Olympus_Mons', { frequency: EventFrequency.WEEKLY });
        const instance = new CalendarEventInstance(
          'instance-uuid-1',
          event,
          DateTime.fromISO('2026-05-08T22:00:00', { zone: 'utc' }),
          null,
        );

        (iface.current!.getCalendarByName as sinon.SinonStub).resolves(createMockCalendar());
        (iface.current!.findOrMaterializeInstanceWithDetails as sinon.SinonStub).resolves(instance);

        const result = await buildEventMetaTags(
          iface,
          { ...params, instanceStartTime: '20260508-2200' },
          'en',
          baseUrl,
        );

        expect(result!.description).toBe('A great event');
        expect(result!.description).not.toContain('Invalid');
      });

      it.each([
        ['has no schedules', (_event: CalendarEvent) => {}],
        ['has a schedule with no start', (event: CalendarEvent) => {
          event.schedules.push(new CalendarEventSchedule('schedule-1'));
        }],
      ])('gives no prefix when the event %s', async (_label, setUp) => {
        const iface = createMockInterface();
        const event = createMockEvent();
        setUp(event);

        const result = await buildUndated(event, iface);

        expect(result!.description).toBe('A great event');
        expect((iface.current!.findNextStoredOccurrence as sinon.SinonStub).called).toBe(false);
      });

      it('formats the date in the default language when the resolved language is not enabled', async () => {
        // 'de' is not an enabled language, but resolveContentLocale falls back
        // to it as the only row with content.
        const event = createMockEvent({ locale: 'de', name: 'Werkstatt', description: 'Offene Türen' });
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);

        const result = await buildUndated(event, createMockInterface(), 'de');

        expect(result!.description).toMatch(
          new RegExp(`^${datePattern('Wednesday, November 26', '6:00 PM', 'EST')} · Offene Türen$`),
        );
      });

      it('formats the date in the default language when no content locale resolves', async () => {
        const event = new CalendarEvent('event-uuid-1', 'cal-uuid-1');
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);

        const result = await buildUndated(event, createMockInterface(), 'fr');

        expect(result!.title).toBe('');
        expect(result!.description).toMatch(
          new RegExp(`^${datePattern('Wednesday, November 26', '6:00 PM', 'EST')}$`),
        );
      });

      it('keeps the meta tags without a prefix when the occurrence lookup fails', async () => {
        const iface = createMockInterface();
        const event = createMockEvent();
        addSchedule(event, '2025-01-02T23:00:00Z', NEW_YORK, { frequency: EventFrequency.WEEKLY });
        (iface.current!.findNextStoredOccurrence as sinon.SinonStub).rejects(new Error('Database error'));

        const result = await buildUndated(event, iface);

        expect((iface.current!.findNextStoredOccurrence as sinon.SinonStub).called).toBe(true);
        expect(result).not.toBeNull();
        expect(result!.title).toBe('Test Event');
        expect(result!.description).toBe('A great event');
      });

      it('returns null when the occurrence lookup outlasts the timeout', async () => {
        const iface = createMockInterface();
        const event = createMockEvent();
        addSchedule(event, '2025-01-02T23:00:00Z', NEW_YORK, { frequency: EventFrequency.WEEKLY });
        (iface.current!.findNextStoredOccurrence as sinon.SinonStub).returns(
          new Promise((resolve) => {
            setTimeout(() => resolve(null), 5000);
          }),
        );

        const result = await buildUndated(event, iface);

        expect(result).toBeNull();
      }, 10000);

      it('keeps the meta tags without a prefix when no next occurrence is found', async () => {
        const iface = createMockInterface();
        const event = createMockEvent();
        addSchedule(event, '2025-01-02T23:00:00Z', NEW_YORK, { frequency: EventFrequency.WEEKLY });
        (iface.current!.findNextStoredOccurrence as sinon.SinonStub).resolves(null);

        const result = await buildUndated(event, iface);

        expect(result!.title).toBe('Test Event');
        expect(result!.description).toBe('A great event');
      });

      it.each([
        ['hidden', true],
        ['shown', false],
      ])('gives no prefix to a one-off whose start carries a %s cancellation', async (_label, hideFromPublic) => {
        const event = createMockEvent();
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);
        addSchedule(event, '2025-11-26T23:00:00Z', 'UTC', { isExclusion: true, hideFromPublic });

        const result = await buildUndated(event);

        expect(result!.description).toBe('A great event');
      });

      it.each([
        ['hidden', true],
        ['shown', false],
      ])('gives no prefix to a one-off with a repeating %s cancellation', async (_label, hideFromPublic) => {
        const event = createMockEvent();
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);
        addSchedule(event, '2025-11-19T23:00:00Z', NEW_YORK, {
          frequency: EventFrequency.WEEKLY,
          isExclusion: true,
          hideFromPublic,
        });

        const result = await buildUndated(event);

        expect(result!.description).toBe('A great event');
      });

      it('keeps the prefix of a one-off whose single-date cancellation is on another day', async () => {
        const event = createMockEvent();
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);
        addSchedule(event, '2025-11-19T23:00:00Z', NEW_YORK, { isExclusion: true });

        const result = await buildUndated(event);

        expect(result!.description).toMatch(new RegExp(`^${datePattern('Wednesday, November 26', '6:00 PM', 'EST')} · A great event$`));
      });

      it('gives a date-only description when the text is empty after sanitizing', async () => {
        const event = createMockEvent({ description: '<p> </p>' });
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);

        const result = await buildUndated(event);

        expect(result!.description).toMatch(new RegExp(`^${datePattern('Wednesday, November 26', '6:00 PM', 'EST')}$`));
      });

      it('strips tags from hostile input and keeps entities whole after truncation', async () => {
        const event = createMockEvent({
          description: '"Quote" <b>&amp; <script>x</script> ' + 'trailing words go here '.repeat(12),
        });
        addSchedule(event, '2025-11-26T23:00:00Z', NEW_YORK);

        const result = await buildUndated(event);

        const description = result!.description;
        expect(description.length).toBeLessThanOrEqual(200);
        expect(description).not.toMatch(/[<>]/);
        expect(description).toMatch(/ · "Quote" & x trailing words/);
        expect(description).not.toContain('&amp;');
        expect(description.endsWith('…')).toBe(true);
      });
    });

    it('should use calendar defaultEventImage as fallback when event has no media', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar({ defaultImageId: 'default-img-uuid' });
      const event = createMockEvent(); // no media

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.image).toBe('https://example.com/api/v1/media/default-img-uuid');
    });

    describe('image alt text', () => {
      async function build(event: CalendarEvent, calendar: Calendar, locale = 'en') {
        const iface = createMockInterface();
        (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
        (iface.current!.getEventById as sinon.SinonStub).resolves(event);
        const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
        return buildEventMetaTags(iface, params, locale, baseUrl);
      }

      it('carries the event image alt text for a described image', async () => {
        const event = createMockEvent({ mediaId: 'media-uuid-1' });
        event.content('en').imageAlt = 'A packed hall facing the stage';

        const result = await build(event, createMockCalendar());

        expect(result!.imageAlt).toBe('A packed hall facing the stage');
      });

      // og:image:alt="" would claim the image has an empty description;
      // omitting the field is the decorative signal (mirrors the AS2 emitter,
      // DEC-014). Whitespace-only counts as empty, as in localizedField.
      it('omits the alt field for a decorative image', async () => {
        const event = createMockEvent({ mediaId: 'media-uuid-1' });
        event.content('en').imageAlt = '   ';

        const result = await build(event, createMockCalendar());

        expect(result!.image).toBe('https://example.com/api/v1/media/media-uuid-1');
        expect(result).not.toHaveProperty('imageAlt');
      });

      // Resolved per field, not off the row resolveContentLocale picked: the
      // French row has a title, so it is selected for the title, but its blank
      // alt falls through to English -- matching what the page announces.
      it('falls back to the English alt when the locale row has a blank alt', async () => {
        const event = createMockEvent({ mediaId: 'media-uuid-1' });
        event.content('en').imageAlt = 'A packed hall facing the stage';
        event.addContent(new CalendarEventContent('fr', 'Concert', 'Un concert', '', ''));

        const result = await build(event, createMockCalendar(), 'fr');

        expect(result!.title).toBe('Concert');
        expect(result!.imageAlt).toBe('A packed hall facing the stage');
      });

      it('falls back to the first language with an alt when neither locale nor English has one', async () => {
        const event = createMockEvent({ mediaId: 'media-uuid-1' });
        event.addContent(new CalendarEventContent('es', 'Concierto', '', '', 'Una sala llena'));

        const result = await build(event, createMockCalendar(), 'fr');

        expect(result!.imageAlt).toBe('Una sala llena');
      });

      // The card shows the calendar's default image, so the calendar's alt is
      // the one that describes it -- never alt left on the event's own content.
      it('uses the calendar alt when the image is the calendar default', async () => {
        const calendar = createMockCalendar({ defaultImageId: 'default-img-uuid' });
        calendar.content('en').imageAlt = 'Lanterns strung over the plaza';
        const event = createMockEvent();
        event.content('en').imageAlt = 'Stale alt for a removed image';

        const result = await build(event, calendar);

        expect(result!.image).toBe('https://example.com/api/v1/media/default-img-uuid');
        expect(result!.imageAlt).toBe('Lanterns strung over the plaza');
      });

      it('omits the alt field when there is no image at all', async () => {
        const event = createMockEvent();
        event.content('en').imageAlt = 'Stale alt for a removed image';

        const result = await build(event, createMockCalendar());

        expect(result!.image).toBeNull();
        expect(result).not.toHaveProperty('imageAlt');
      });
    });

    it('should fall back to first available language when requested locale has no content', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      // Event only has Spanish content
      const event = createMockEvent({ locale: 'es', name: 'Evento de Prueba', description: 'Un gran evento' });

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      // Request English, but event only has Spanish
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.title).toBe('Evento de Prueba');
      expect(result!.description).toBe('Un gran evento');
    });

    // The render-boundary twin of content-languages.test.ts's "does not count a
    // language carrying only alt text". resolveContentLocale picks a row and
    // the caller reads the title and description off it, so a row carrying
    // only alt text must not be selected -- a peer that federates
    // `pavillion:content.fr = { imageAlt: ... }` would otherwise blank the
    // page title and description for French crawlers and link previews.
    it('does not resolve to a language whose row carries only alt text', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent();
      event.addContent(new CalendarEventContent('fr', '', '', '', 'Une salle comble'));

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'fr', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.title).toBe('Test Event');
      expect(result!.description).toBe('A great event');
    });

    // The twin of the test above on the OTHER resolution path. The requested
    // locale check is not the only way a row gets selected: when no row exists
    // for the requested (or default) locale, the final fallback picks from
    // `getLanguages()`, which lists every stored row including alt-only ones.
    // An unchecked `available[0]` there blanks og:title and og:description for
    // crawlers and link unfurlers exactly as a requested-locale hit would.
    it('does not fall back to a language whose row carries only alt text', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = new CalendarEvent('event-uuid-1', 'cal-uuid-1');
      // Alt-only row added first, so it is `getLanguages()[0]`.
      event.addContent(new CalendarEventContent('fr', '', '', '', 'Une salle comble'));
      event.addContent(new CalendarEventContent('es', 'Evento de Prueba', 'Un gran evento'));

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      // English is requested and no English row exists, so resolution reaches
      // the final fallback rather than the requested-locale branch.
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.title).toBe('Evento de Prueba');
      expect(result!.description).toBe('Un gran evento');
    });

    it('does not resolve a calendar site name from an alt-only row', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      calendar.addContent(new CalendarContent('fr', '', '', 'Une banniere de lanternes'));
      const event = createMockEvent();

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'fr', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.siteName).toBe('My Calendar');
    });

    it('should fall back to default locale for invalid locale strings', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();
      const event = createMockEvent(); // has 'en' content

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      // Use invalid locale string; should fall back to 'en' (DEFAULT_LANGUAGE_CODE)
      const result = await buildEventMetaTags(iface, params, 'zzzzzzzz', baseUrl);

      expect(result).not.toBeNull();
      expect(result!.title).toBe('Test Event');
    });

    it('should return null when event fetch throws', async () => {
      const iface = createMockInterface();
      const calendar = createMockCalendar();

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(calendar);
      (iface.current!.getEventById as sinon.SinonStub).rejects(new Error('Database error'));

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).toBeNull();
    });

    it('should return null on timeout (mock slow promise)', async () => {
      const iface = createMockInterface();

      // Simulate a very slow response that exceeds the 2s timeout
      (iface.current!.getCalendarByName as sinon.SinonStub).returns(
        new Promise((resolve) => {
          setTimeout(() => resolve(createMockCalendar()), 5000);
        }),
      );

      const params = { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).toBeNull();
    }, 10000);

    it('should return null when calendar not found', async () => {
      const iface = createMockInterface();

      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(null);

      const params = { calendarUrlName: 'nonexistent', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).toBeNull();
    });

    it('yields no meta tags for a percent-encoded calendar name', async () => {
      // The other half of the pin on parseEventPageParams' undecoded segment:
      // the parser hands '%61dmin' through verbatim, and this is where it stops.
      // The stub reproduces the real resolver's gate -- getCalendarByName checks
      // isResolvableCalendarUrlName and returns null before querying -- so
      // loosening that shared gate fails here rather than silently reaching a row.
      const iface = createMockInterface();

      (iface.current!.getCalendarByName as sinon.SinonStub).callsFake(
        async (name: string) => (isResolvableCalendarUrlName(name) ? createMockCalendar() : null),
      );
      (iface.current!.getEventById as sinon.SinonStub).resolves(createMockEvent());

      const params = { calendarUrlName: '%61dmin', eventId: 'event-uuid-1' };
      const result = await buildEventMetaTags(iface, params, 'en', baseUrl);

      expect(result).toBeNull();
      expect(isResolvableCalendarUrlName('%61dmin')).toBe(false);
      expect((iface.current!.getEventById as sinon.SinonStub).called).toBe(false);
    });
  });

  describe('site.index.html.ejs image alt tags', () => {
    const templatePath = path.resolve(__dirname, '../../../templates/site.index.html.ejs');
    // ejs ships no type declarations; narrow the one call this suite makes.
    const ejs = createRequire(import.meta.url)('ejs') as {
      renderFile(file: string, data: Record<string, unknown>): Promise<string>;
    };

    function render(meta: Record<string, unknown>) {
      return ejs.renderFile(templatePath, {
        locale: 'en',
        environment: 'development',
        cssFiles: [],
        manifest: {},
        hreflangLinks: [],
        meta: {
          title: 'Test Event',
          description: 'A great event',
          url: 'https://example.com/my-calendar/events/event-uuid-1',
          type: 'article',
          siteName: 'My Calendar',
          image: 'https://example.com/api/v1/media/media-uuid-1',
          ...meta,
        },
      });
    }

    it('renders a description holding a decoded script tag only in escaped form', async () => {
      const html = await render({ description: '<script>alert(1)</script>' });

      expect(html).not.toContain('<script>alert(1)');
      expect(html).toContain('content="&lt;script&gt;alert(1)&lt;/script&gt;"');
    });

    it('emits an absolute canonical link equal to og:url', async () => {
      const url = 'https://example.com/my-calendar/events/event-uuid-1/20261111-1800';
      const html = await render({ url });

      expect(html).toContain(`<link rel="canonical" href="${url}" />`);
      expect(html).toContain(`<meta property="og:url" content="${url}" />`);
    });

    it('HTML-escapes the canonical href', async () => {
      const html = await render({ url: 'https://example.com/cal/events/x?a=1&b="2"' });

      expect(html).toContain('<link rel="canonical" href="https://example.com/cal/events/x?a=1&amp;b=&#34;2&#34;" />');
    });

    it('emits og:image:alt and twitter:image:alt for a described image', async () => {
      const html = await render({ imageAlt: 'A "packed" hall' });

      expect(html).toContain('<meta property="og:image:alt" content="A &#34;packed&#34; hall" />');
      expect(html).toContain('<meta name="twitter:image:alt" content="A &#34;packed&#34; hall" />');
    });

    it('emits no alt tags for a decorative image', async () => {
      const html = await render({});

      expect(html).toContain('og:image"');
      expect(html).not.toContain('image:alt');
    });

    it('emits no alt tags when there is no image', async () => {
      const html = await render({ image: null, imageAlt: 'Orphaned alt' });

      expect(html).not.toContain('image:alt');
    });

    async function buildDatedMeta(description: string) {
      const iface = createMockInterface();
      const event = createMockEvent({ description });
      addSchedule(event, '2025-11-26T23:00:00Z', 'America/New_York');
      (iface.current!.getCalendarByName as sinon.SinonStub).resolves(createMockCalendar());
      (iface.current!.getEventById as sinon.SinonStub).resolves(event);
      const meta = await buildEventMetaTags(
        iface,
        { calendarUrlName: 'my-calendar', eventId: 'event-uuid-1' },
        'en',
        'https://example.com',
      );
      return meta!;
    }

    it('emits every description tag holding the date for an event with an empty description', async () => {
      const meta = await buildDatedMeta('');
      const html = await render({ ...meta });

      const date = datePattern('Wednesday, November 26', '6:00 PM', 'EST');
      expect(html).toMatch(new RegExp(`<meta name="description" content="${date}" />`));
      expect(html).toMatch(new RegExp(`<meta property="og:description" content="${date}" />`));
      expect(html).toMatch(new RegExp(`<meta name="twitter:description" content="${date}" />`));
    });

    it('renders a hostile description with tags stripped and quotes and ampersands escaped', async () => {
      const meta = await buildDatedMeta('"Quote" <b>& <script>x</script> ' + 'trailing words go here '.repeat(12));
      const html = await render({ ...meta });

      expect(html).toMatch(/<meta property="og:description" content="[^"]* · &#34;Quote&#34; &amp; x trailing/);
      expect(html).not.toContain('<script>x');
    });
  });
});
