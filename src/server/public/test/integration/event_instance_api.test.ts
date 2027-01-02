import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import { EventEmitter } from 'events';
import { DateTime, Settings } from 'luxon';
import { v4 as uuidv4 } from 'uuid';

import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { formatInstanceSlug } from '@/common/utils/instance-slug';
import { EventContentEntity, EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventCategoryAssignmentEntity } from '@/server/calendar/entity/event_category_assignment';
import { EventCategoryEntity } from '@/server/calendar/entity/event_category';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';

/**
 * Integration tests for GET /api/public/v1/events/:eventId/instances/:startTime
 *
 * Covers the timestamp-slug public instance route:
 *   - Happy path (one-shot event, cached row)
 *   - Miss-then-materialize for a recurring event (row created on first hit)
 *   - Concurrent-miss race (two parallel requests → exactly one DB row)
 *   - Rejection paths: invalid UUID, invalid slug, non-existent event id,
 *     non-matching slug
 *
 * The rate-limit enforcement test (429) is not included here because the
 * default test config disables rate limiting globally. Route-level wiring
 * is verified structurally in the unit tests; 429 behavior is covered by
 * the dedicated rate-limit test suite that enables the feature.
 */
describe('GET /api/public/v1/events/:eventId/instances/:startTime', () => {
  let env: TestEnvironment;
  let ownerToken: string;
  let calendarId: string;
  let locationId: string;
  let spaceId: string;

  /**
   * Create a one-shot (non-recurring) event. Its single materialized
   * EventInstance row is persisted at event-creation time.
   */
  async function createOneShotEvent(startIso: string, endIso: string, name: string, opts: { locationId?: string; spaceId?: string } = {}): Promise<string> {
    const response = await request(env.app)
      .post('/api/v1/events')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        calendarId,
        content: { en: { name, description: 'one-shot' } },
        schedules: [{
          start: startIso,
          end: startIso,
          eventEndTime: endIso,
        }],
        ...(opts.locationId ? { locationId: opts.locationId } : {}),
        ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
      });
    if (response.status !== 201) {
      throw new Error(`Failed to create event ${name}: ${response.status} ${JSON.stringify(response.body)}`);
    }
    return response.body.id;
  }

  /**
   * Create a weekly recurring event that spans far enough into the future
   * that not every occurrence is pre-materialized. Later occurrences need
   * lazy materialization on first public hit.
   */
  async function createRecurringEvent(firstStartIso: string, firstEndIso: string, seriesEndIso: string, name: string): Promise<string> {
    const response = await request(env.app)
      .post('/api/v1/events')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        calendarId,
        content: { en: { name, description: 'recurring' } },
        schedules: [{
          // Recurrences step in the schedule's zone; pinning UTC keeps the
          // weekly 18:00Z slugs independent of the process zone.
          timezone: 'UTC',
          start: firstStartIso,
          end: seriesEndIso,
          eventEndTime: firstEndIso,
          frequency: 'weekly',
          interval: 1,
        }],
      });
    if (response.status !== 201) {
      throw new Error(`Failed to create event ${name}: ${response.status} ${JSON.stringify(response.body)}`);
    }
    return response.body.id;
  }

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    await accountService._setupAccount('owner-instance@pavillion.dev', 'testpassword');
    ownerToken = await env.login('owner-instance@pavillion.dev', 'testpassword');

    // Create a calendar owned by this account.
    const calResponse = await request(env.app)
      .post('/api/v1/calendars')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ urlName: 'instancecal', languages: 'en' });
    if (calResponse.status !== 201 && calResponse.status !== 200) {
      throw new Error(`Failed to create calendar: ${calResponse.status} ${JSON.stringify(calResponse.body)}`);
    }
    calendarId = calResponse.body.id;

    // Created here, before any event exists: handleEventCreated's findOrCreate
    // opens a transaction after the POST responds, and a calendar create racing
    // it on SQLite's single connection fails with a 500.
    const otherCal = await request(env.app)
      .post('/api/v1/calendars')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ urlName: 'otherinstancecal', languages: 'en' });
    if (otherCal.status !== 201 && otherCal.status !== 200) {
      throw new Error(`Failed to create second calendar: ${otherCal.status} ${JSON.stringify(otherCal.body)}`);
    }

    // Create a Place (Location) for space-scoped event tests.
    const locResponse = await request(env.app)
      .post(`/api/v1/calendars/${calendarId}/locations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Test Venue', address: '1 Main St', city: 'Testville' });
    if (locResponse.status !== 201) {
      throw new Error(`Failed to create location: ${locResponse.status} ${JSON.stringify(locResponse.body)}`);
    }
    locationId = locResponse.body.id;

    // Add a Space under that Place via the nested-snapshot PUT endpoint.
    // Per-Space CRUD routes are not used; the Place's `spaces[]` is the
    // single write surface.
    const placeUpdate = await request(env.app)
      .put(`/api/v1/calendars/${calendarId}/locations/${locationId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'Test Venue',
        address: '1 Main St',
        city: 'Testville',
        spaces: [
          { content: { en: { name: 'Main Hall', accessibilityInfo: 'Step-free entry; hearing loop installed.' } } },
        ],
      });
    if (placeUpdate.status !== 200) {
      throw new Error(`Failed to add space via Place PUT: ${placeUpdate.status} ${JSON.stringify(placeUpdate.body)}`);
    }
    if (!Array.isArray(placeUpdate.body.spaces) || placeUpdate.body.spaces.length === 0) {
      throw new Error(`Place PUT did not return spaces[]: ${JSON.stringify(placeUpdate.body)}`);
    }
    spaceId = placeUpdate.body.spaces[0].id;
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  it('returns 200 with allow-listed fields for a one-shot event (cache hit)', async () => {
    // One-shot event at 2030-06-15T18:00Z. A row is persisted when the
    // event is created, so the handler hits the cached path.
    const eventId = await createOneShotEvent(
      '2030-06-15T18:00:00Z',
      '2030-06-15T19:00:00Z',
      'One-Shot Cached',
    );

    const response = await request(env.app)
      .get(`/api/public/v1/events/${eventId}/instances/20300615-1800`);

    expect(response.status).toBe(200);
    // Allow-list invariant: top-level keys are a subset of the allow-list.
    const allowed = new Set(['id', 'start', 'end', 'isCancelled', 'event']);
    for (const key of Object.keys(response.body)) {
      expect(allowed.has(key)).toBe(true);
    }
    expect(response.body.isCancelled).toBe(false);
    expect(response.body.event.id).toBe(eventId);
    // Internal schedules[] must never leak.
    expect(response.body.event.schedules).toBeUndefined();
    // Start time must match the slug.
    expect(DateTime.fromISO(response.body.start).toUTC().toISO())
      .toBe('2030-06-15T18:00:00.000Z');
    // No space on this event — toPublicEventObject collapses absent space to null.
    expect(response.body.event.space).toBeNull();
  });

  it('materializes a row on first hit for an uncached occurrence', async () => {
    // Weekly event starting 2030-07-04 running for a year. The far-future
    // occurrences are not pre-materialized — the first public hit should
    // create the row via findOrMaterializeInstanceWithDetails.
    const eventId = await createRecurringEvent(
      '2030-07-04T18:00:00Z',
      '2030-07-04T19:00:00Z',
      '2031-07-04T18:00:00Z',
      'Weekly Far-Future',
    );

    // Pick an occurrence ~6 months in: 2030-10-31 is a Thursday... stride is
    // weekly from 2030-07-04 (a Thursday). 2030-10-31 is 17 weeks later.
    const slug = '20301031-1800';

    // Confirm no row exists yet for this specific start_time.
    const before = await EventInstanceEntity.findOne({
      where: {
        event_id: eventId,
        start_time: new Date('2030-10-31T18:00:00Z'),
      },
    });
    expect(before).toBeNull();

    const response = await request(env.app)
      .get(`/api/public/v1/events/${eventId}/instances/${slug}`);

    expect(response.status).toBe(200);
    expect(response.body.event.id).toBe(eventId);

    // Row must now exist.
    const after = await EventInstanceEntity.findOne({
      where: {
        event_id: eventId,
        start_time: new Date('2030-10-31T18:00:00Z'),
      },
    });
    expect(after).not.toBeNull();
  });

  describe('a daily series on another server\'s copy that began in 1900 and ends in 9999', () => {
    // The latest year parseInstanceSlug admits.
    const probe = DateTime.utc(DateTime.utc().year + 10, 6, 15, 10);
    const slug = formatInstanceSlug(probe);
    const eventId = uuidv4();

    beforeAll(async () => {
      await EventEntity.create({ id: eventId, calendar_id: null, event_source_url: `https://peer.example/events/${eventId}` });
      await EventContentEntity.create({ id: uuidv4(), event_id: eventId, language: 'en', name: 'Far Until', description: '' });
      await EventScheduleEntity.create({
        id: uuidv4(),
        event_id: eventId,
        timezone: 'UTC',
        start_date: new Date('1900-01-01T10:00:00Z'),
        end_date: new Date('9999-12-30T00:00:00Z'),
        frequency: 'daily',
        interval: 1,
        count: 0,
        is_exclusion: false,
      });
    });

    it('answers ?sameDayAs= with the occurrence', async () => {
      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}`)
        .query({ sameDayAs: slug });

      expect(response.status).toBe(200);
      expect(DateTime.fromISO(response.body.sameDayOccurrenceStart).toMillis()).toBe(probe.toMillis());
    });

    it('answers the dated instance route with the occurrence', async () => {
      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/${slug}`);

      expect(response.status).toBe(200);
      expect(DateTime.fromISO(response.body.start).toMillis()).toBe(probe.toMillis());
    });
  });

  it('concurrent misses for the same slug produce exactly one DB row', async () => {
    // Fresh recurring event so we can target an unmaterialized occurrence.
    const eventId = await createRecurringEvent(
      '2030-08-01T18:00:00Z',
      '2030-08-01T19:00:00Z',
      '2031-08-01T18:00:00Z',
      'Weekly Race',
    );

    // 2030-11-07 is 14 weeks after 2030-08-01 (Thursday → Thursday).
    const slug = '20301107-1800';
    const url = `/api/public/v1/events/${eventId}/instances/${slug}`;

    // Fire both requests in parallel. The unique-constraint catch in the
    // service must ensure exactly one row; both responses 200 with the
    // same instance id.
    const [resA, resB] = await Promise.all([
      request(env.app).get(url),
      request(env.app).get(url),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resA.body.id).toBe(resB.body.id);

    const rows = await EventInstanceEntity.findAll({
      where: {
        event_id: eventId,
        start_time: new Date('2030-11-07T18:00:00Z'),
      },
    });
    expect(rows).toHaveLength(1);
  });

  it('returns 404 for a non-UUID eventId (path traversal attempt)', async () => {
    const response = await request(env.app)
      .get('/api/public/v1/events/not-a-uuid/instances/20300615-1800');

    expect(response.status).toBe(404);
    expect(response.body.errorName).toBe('NotFoundError');
  });

  it('returns 404 for an unparseable slug', async () => {
    const eventId = await createOneShotEvent(
      '2030-09-01T18:00:00Z',
      '2030-09-01T19:00:00Z',
      'Slug Shape Test',
    );

    const response = await request(env.app)
      .get(`/api/public/v1/events/${eventId}/instances/not-a-slug`);

    expect(response.status).toBe(404);
    expect(response.body.errorName).toBe('NotFoundError');
  });

  it('returns 404 for a legacy UUID-shaped slug (DEC-006 migration guard)', async () => {
    const eventId = await createOneShotEvent(
      '2030-09-15T18:00:00Z',
      '2030-09-15T19:00:00Z',
      'Legacy UUID Guard',
    );

    const response = await request(env.app)
      .get(`/api/public/v1/events/${eventId}/instances/00000000-0000-0000-0000-000000000000`);

    expect(response.status).toBe(404);
    expect(response.body.errorName).toBe('NotFoundError');
  });

  it('returns 404 when the slug is structurally valid but no such occurrence exists', async () => {
    const eventId = await createOneShotEvent(
      '2030-10-05T18:00:00Z',
      '2030-10-05T19:00:00Z',
      'No Such Occurrence',
    );

    // A one-shot event has exactly one occurrence. Probe a different day.
    const response = await request(env.app)
      .get(`/api/public/v1/events/${eventId}/instances/20301006-1800`);

    expect(response.status).toBe(404);
    expect(response.body.errorName).toBe('NotFoundError');
  });

  it('returns 404 for a valid-UUID eventId that does not exist', async () => {
    const response = await request(env.app)
      .get('/api/public/v1/events/00000000-0000-4000-8000-000000000000/instances/20300615-1800');

    expect(response.status).toBe(404);
    expect(response.body.errorName).toBe('NotFoundError');
  });

  it('returns space with content for a Space-scoped event (cache-hit path)', async () => {
    // One-shot event attached to a Place+Space. The instance row is
    // pre-materialized on creation, so the handler takes the cache-hit branch.
    const eventId = await createOneShotEvent(
      '2031-03-10T18:00:00Z',
      '2031-03-10T19:00:00Z',
      'Space Scoped Cache Hit',
      { locationId, spaceId },
    );

    const response = await request(env.app)
      .get(`/api/public/v1/events/${eventId}/instances/20310310-1800`);

    expect(response.status).toBe(200);
    expect(response.body.event.space).not.toBeNull();
    expect(response.body.event.space).not.toBeUndefined();
    expect(response.body.event.space.content.en.name).toBe('Main Hall');
    expect(response.body.event.space.content.en.accessibilityInfo).toBe('Step-free entry; hearing loop installed.');
    // Internal identifiers must not leak through toPublicEventObject projection.
    expect(response.body.event.space.id).toBeUndefined();
    expect(response.body.event.space.placeId).toBeUndefined();
    expect(response.body.event.space.originUri).toBeUndefined();
  });

  /**
   * Single-event cancellation (epic pv-ibke): cancelling a non-recurring
   * event's lone occurrence (show-as-cancelled, hideFromPublic=false) must
   * surface isCancelled:true on every public surface that carries instance
   * state. Cancellation is instance-scoped — markShownCancellations() flips
   * the materialized instance row; the event entity itself has no cancelled
   * state (epic decision: "do NOT add an event-level cancelled state").
   *
   * Uses the existing recurring-occurrence cancel path verbatim — a single
   * event already materializes exactly one rdate occurrence, so the path is
   * recurrence-agnostic and needs no code change.
   */
  describe('cancelled single event reports isCancelled across public surfaces', () => {
    /**
     * Cancel a single event's lone occurrence via the authenticated owner
     * endpoint with hideFromPublic=false (show-as-cancelled). Returns once the
     * exclusion schedule row is written (204).
     */
    async function cancelSingleOccurrence(eventId: string, startIso: string): Promise<void> {
      const res = await request(env.app)
        .post(`/api/v1/events/${eventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: startIso, hideFromPublic: false });
      if (res.status !== 204) {
        throw new Error(`Failed to cancel occurrence: ${res.status} ${JSON.stringify(res.body)}`);
      }
    }

    it('lists the cancelled single event with isCancelled:true', async () => {
      // Past-dated single event: its lone rdate is materialized 1:1 at creation
      // (generateInstances always persists past rdates, regardless of the
      // [now, now+horizon] window), so it appears in the calendar list without
      // a prior detail hit. Cancelling a past-dated single event is an
      // explicitly supported epic-pv-ibke scenario. A fixed past date keeps the
      // test independent of wall-clock drift.
      const startIso = '2020-03-15T18:00:00Z';
      const eventId = await createOneShotEvent(startIso, '2020-03-15T19:00:00Z', 'Cancelled Single (List)');
      await cancelSingleOccurrence(eventId, startIso);

      const response = await request(env.app)
        .get('/api/public/v1/calendar/instancecal/events');

      expect(response.status).toBe(200);
      // The list spans the whole calendar; find this event's lone instance and
      // assert it is flagged cancelled (shown, not hidden).
      const row = response.body.find((i: any) => i.event?.id === eventId);
      expect(row).toBeDefined();
      expect(row.isCancelled).toBe(true);
    });

    it('reports isCancelled:true on the instance detail endpoint', async () => {
      const startIso = '2032-06-20T18:00:00Z';
      const eventId = await createOneShotEvent(startIso, '2032-06-20T19:00:00Z', 'Cancelled Single (Instance)');
      await cancelSingleOccurrence(eventId, startIso);

      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/20320620-1800`);

      expect(response.status).toBe(200);
      expect(response.body.isCancelled).toBe(true);
      expect(response.body.event.id).toBe(eventId);
    });

    it('does not surface an event-level isCancelled on the /events/:id detail endpoint', async () => {
      // Cancellation is instance-scoped: the badge on the public detail page is
      // driven by the instance endpoint above, not by /events/:id. The event
      // entity has no cancelled state (epic pv-ibke: "do NOT add an event-level
      // cancelled state"; serialization needs no change). This test pins that
      // contract so a future change can't silently start leaking a cancelled
      // flag onto the event projection.
      const startIso = '2032-07-20T18:00:00Z';
      const eventId = await createOneShotEvent(startIso, '2032-07-20T19:00:00Z', 'Cancelled Single (Event)');
      await cancelSingleOccurrence(eventId, startIso);

      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}`);

      expect(response.status).toBe(200);
      expect(response.body.id).toBe(eventId);
      expect(response.body.isCancelled).toBeUndefined();
    });
  });

  /**
   * The public listing is ordered by start time, then id, on both the
   * filtered and unfiltered branches. Events are inserted out of start order
   * so the database's natural (insertion) order would fail the assertion.
   * Past-dated single events materialize their lone instance at creation.
   */
  describe('calendar listing orders instances by start time', () => {
    const expectedStarts = [
      '2021-06-01T16:00:00.000Z',
      '2021-06-01T18:00:00.000Z',
      '2021-06-01T20:00:00.000Z',
    ];
    let eventIds: string[];

    beforeAll(async () => {
      const late = await createOneShotEvent('2021-06-01T20:00:00Z', '2021-06-01T21:00:00Z', 'Ordering Late');
      const early = await createOneShotEvent('2021-06-01T16:00:00Z', '2021-06-01T17:00:00Z', 'Ordering Early');
      const middle = await createOneShotEvent('2021-06-01T18:00:00Z', '2021-06-01T19:00:00Z', 'Ordering Middle');
      eventIds = [late, early, middle];
    });

    it('returns ascending start times on the date-filtered listing', async () => {
      const response = await request(env.app)
        .get('/api/public/v1/calendar/instancecal/events?startDate=2021-06-01&endDate=2021-06-01');

      expect(response.status).toBe(200);
      expect(response.body.map((i: any) => i.start)).toEqual(expectedStarts);
    });

    it('returns ascending start times on the unfiltered listing', async () => {
      const response = await request(env.app)
        .get('/api/public/v1/calendar/instancecal/events');

      expect(response.status).toBe(200);
      const starts = response.body
        .filter((i: any) => eventIds.includes(i.event?.id))
        .map((i: any) => i.start);
      expect(starts).toEqual(expectedStarts);
    });
  });

  /**
   * The audience is a label, never access control (DEC-004): a not_open event
   * reaches anonymous callers on every route an open one does. Each test reads
   * the event as open, marks the same row not_open, and expects the second
   * response to differ in the audience alone.
   */
  describe('a not_open event is served anonymously exactly as an open one', () => {
    // Past-dated, so the lone instance is materialized at creation and listed.
    const startIso = '2022-05-10T18:00:00Z';
    const listUrl = '/api/public/v1/calendar/instancecal/events?startDate=2022-05-10&endDate=2022-05-10';
    let eventId: string;

    async function setAudience(audience: string): Promise<void> {
      const [updated] = await EventEntity.update({ audience }, { where: { id: eventId } });
      expect(updated).toBe(1);
    }

    beforeAll(async () => {
      eventId = await createOneShotEvent(startIso, '2022-05-10T19:00:00Z', 'Audience Event');
    });

    beforeEach(async () => {
      await setAudience('open');
    });

    it('on the calendar listing', async () => {
      const open = await request(env.app).get(listUrl);
      expect(open.status).toBe(200);
      expect(open.body).toHaveLength(1);
      expect(open.body[0].event).toMatchObject({ id: eventId, audience: 'open' });

      await setAudience('not_open');

      const notOpen = await request(env.app).get(listUrl);
      expect(notOpen.status).toBe(200);
      expect(notOpen.body).toEqual([
        { ...open.body[0], event: { ...open.body[0].event, audience: 'not_open' } },
      ]);
    });

    it('on the event detail endpoint', async () => {
      const url = `/api/public/v1/events/${eventId}`;
      const open = await request(env.app).get(url);
      expect(open.status).toBe(200);
      expect(open.body).toMatchObject({ id: eventId, audience: 'open' });

      await setAudience('not_open');

      const notOpen = await request(env.app).get(url);
      expect(notOpen.status).toBe(200);
      expect(notOpen.body).toEqual({ ...open.body, audience: 'not_open' });
    });

    it('on the instance detail endpoint', async () => {
      const url = `/api/public/v1/events/${eventId}/instances/20220510-1800`;
      const open = await request(env.app).get(url);
      expect(open.status).toBe(200);
      expect(open.body.event).toMatchObject({ id: eventId, audience: 'open' });

      await setAudience('not_open');

      const notOpen = await request(env.app).get(url);
      expect(notOpen.status).toBe(200);
      expect(notOpen.body).toEqual({
        ...open.body,
        event: { ...open.body.event, audience: 'not_open' },
      });
    });
  });

  /**
   * Hidden cancellation (hideFromPublic=true): the cancel handler does not
   * rebuild instances, so the materialized row survives. Every public read
   * path must drop it — listing omits it and the detail endpoint 404s — and
   * restoring the occurrence (deleting the exclusion row) brings it back.
   */
  describe('hidden cancellation removes the occurrence from public surfaces', () => {
    async function cancelHidden(eventId: string, startIso: string): Promise<void> {
      const res = await request(env.app)
        .post(`/api/v1/events/${eventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: startIso, hideFromPublic: true });
      if (res.status !== 204) {
        throw new Error(`Failed to cancel occurrence: ${res.status} ${JSON.stringify(res.body)}`);
      }
    }

    async function restore(eventId: string, startIso: string): Promise<void> {
      const res = await request(env.app)
        .delete(`/api/v1/events/${eventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: startIso });
      if (res.status !== 204) {
        throw new Error(`Failed to restore occurrence: ${res.status} ${JSON.stringify(res.body)}`);
      }
    }

    function findRow(body: any[], eventId: string): any {
      return body.find((i: any) => i.event?.id === eventId);
    }

    it('omits a hidden-cancelled occurrence from the calendar listing', async () => {
      // Past-dated single event: its lone rdate is materialized at creation.
      const startIso = '2020-04-15T18:00:00Z';
      const eventId = await createOneShotEvent(startIso, '2020-04-15T19:00:00Z', 'Hidden Single (List)');

      const before = await request(env.app).get('/api/public/v1/calendar/instancecal/events');
      expect(findRow(before.body, eventId)).toBeDefined();

      await cancelHidden(eventId, startIso);

      const response = await request(env.app).get('/api/public/v1/calendar/instancecal/events');
      expect(response.status).toBe(200);
      expect(findRow(response.body, eventId)).toBeUndefined();
    });

    it('returns 404 on the detail endpoint for a hidden-cancelled materialized occurrence', async () => {
      const startIso = '2032-08-20T18:00:00Z';
      const slug = '20320820-1800';
      const eventId = await createOneShotEvent(startIso, '2032-08-20T19:00:00Z', 'Hidden Single (Instance)');

      // Hit the detail endpoint first so the row is materialized; the next
      // request then goes through the cache-hit branch.
      const before = await request(env.app).get(`/api/public/v1/events/${eventId}/instances/${slug}`);
      expect(before.status).toBe(200);

      await cancelHidden(eventId, startIso);

      const response = await request(env.app).get(`/api/public/v1/events/${eventId}/instances/${slug}`);
      expect(response.status).toBe(404);
    });

    it('restoring a hidden cancellation brings the occurrence back on both public paths', async () => {
      const startIso = '2032-09-20T18:00:00Z';
      const slug = '20320920-1800';
      const eventId = await createOneShotEvent(startIso, '2032-09-20T19:00:00Z', 'Hidden Single (Restore)');

      // Materialize the row first so both paths read it back after restore.
      const before = await request(env.app).get(`/api/public/v1/events/${eventId}/instances/${slug}`);
      expect(before.status).toBe(200);

      await cancelHidden(eventId, startIso);
      const hiddenList = await request(env.app).get('/api/public/v1/calendar/instancecal/events');
      expect(findRow(hiddenList.body, eventId)).toBeUndefined();
      const hiddenDetail = await request(env.app).get(`/api/public/v1/events/${eventId}/instances/${slug}`);
      expect(hiddenDetail.status).toBe(404);

      await restore(eventId, startIso);

      const list = await request(env.app).get('/api/public/v1/calendar/instancecal/events');
      expect(list.status).toBe(200);
      const row = findRow(list.body, eventId);
      expect(row).toBeDefined();
      expect(row.isCancelled).toBe(false);

      const detail = await request(env.app).get(`/api/public/v1/events/${eventId}/instances/${slug}`);
      expect(detail.status).toBe(200);
      expect(detail.body.isCancelled).toBe(false);
      expect(detail.body.event.id).toBe(eventId);
    });
  });

  it('returns space with content for a Space-scoped event (cache-miss / materialize path)', async () => {
    // Weekly recurring event; probe a far-future occurrence that has no
    // pre-materialized row — exercises the findByPk (cache-miss) branch.
    const response = await request(env.app)
      .post('/api/v1/events')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        calendarId,
        content: { en: { name: 'Space Scoped Cache Miss', description: 'recurring' } },
        schedules: [{
          timezone: 'UTC',
          start: '2031-04-04T18:00:00Z',
          end: '2032-04-04T18:00:00Z',
          eventEndTime: '2031-04-04T19:00:00Z',
          frequency: 'weekly',
          interval: 1,
        }],
        locationId,
        spaceId,
      });
    if (response.status !== 201) {
      throw new Error(`Failed to create recurring event: ${response.status} ${JSON.stringify(response.body)}`);
    }
    const eventId = response.body.id;

    // Probe an occurrence ~8 months out (33 weeks from 2031-04-04 Thursday →
    // 2031-11-28 Thursday). Should not be pre-materialized.
    const slug = '20311128-1800';

    const instanceResponse = await request(env.app)
      .get(`/api/public/v1/events/${eventId}/instances/${slug}`);

    expect(instanceResponse.status).toBe(200);
    expect(instanceResponse.body.event.space).not.toBeNull();
    expect(instanceResponse.body.event.space).not.toBeUndefined();
    expect(instanceResponse.body.event.space.content.en.name).toBe('Main Hall');
    expect(instanceResponse.body.event.space.content.en.accessibilityInfo).toBe('Step-free entry; hearing loop installed.');
    // Internal identifiers must not leak through toPublicEventObject projection.
    expect(instanceResponse.body.event.space.id).toBeUndefined();
    expect(instanceResponse.body.event.space.placeId).toBeUndefined();
    expect(instanceResponse.body.event.space.originUri).toBeUndefined();
  });

  /**
   * The instance detail page links to the event's series. Every detail-path
   * query must eager-load the parent event's series so the public response
   * carries it, projected through the series allow-list.
   */
  describe('parent event series on the instance detail endpoint', () => {
    let seriesId: string;

    async function attachSeries(eventId: string): Promise<void> {
      const res = await request(env.app)
        .post(`/api/v1/events/${eventId}/series/${seriesId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      if (res.status !== 204) {
        throw new Error(`Failed to attach series: ${res.status} ${JSON.stringify(res.body)}`);
      }
    }

    function expectPublicSeries(series: any): void {
      expect(series).toBeTruthy();
      expect(series.id).toBe(seriesId);
      expect(series.urlName).toBe('instance-series');
      expect(series.content.en.name).toBe('Instance Series');
      // Internal foreign keys must not leak through toPublicSeriesObject.
      expect(series).not.toHaveProperty('calendarId');
      expect(series).not.toHaveProperty('mediaId');
    }

    beforeAll(async () => {
      const res = await request(env.app)
        .post(`/api/v1/calendars/${calendarId}/series`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ urlName: 'instance-series', content: { en: { name: 'Instance Series' } } });
      if (res.status !== 201) {
        throw new Error(`Failed to create series: ${res.status} ${JSON.stringify(res.body)}`);
      }
      seriesId = res.body.id;
    });

    it('returns the series for a one-shot event (cache-hit path)', async () => {
      const eventId = await createOneShotEvent(
        '2033-02-10T18:00:00Z',
        '2033-02-10T19:00:00Z',
        'Series Cache Hit',
      );
      await attachSeries(eventId);

      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/20330210-1800`);

      expect(response.status).toBe(200);
      expectPublicSeries(response.body.event.series);
    });

    it('returns the series for an uncached occurrence (materialize path)', async () => {
      const eventId = await createRecurringEvent(
        '2033-03-03T18:00:00Z',
        '2033-03-03T19:00:00Z',
        '2034-03-03T18:00:00Z',
        'Series Materialize',
      );
      await attachSeries(eventId);

      // 2033-09-29 is 30 weeks after 2033-03-03 (Thursday → Thursday).
      const startTime = new Date('2033-09-29T18:00:00Z');
      const before = await EventInstanceEntity.findOne({
        where: { event_id: eventId, start_time: startTime },
      });
      expect(before).toBeNull();

      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/20330929-1800`);

      expect(response.status).toBe(200);
      expectPublicSeries(response.body.event.series);
    });

    it('returns a null series for a standalone event', async () => {
      const eventId = await createOneShotEvent(
        '2033-04-10T18:00:00Z',
        '2033-04-10T19:00:00Z',
        'Standalone No Series',
      );

      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/20330410-1800`);

      expect(response.status).toBe(200);
      expect(response.body.event.series).toBeNull();
    });
  });

  /**
   * DEC-020 deep links: when `?calendar=` is supplied, the event must be
   * visible on that calendar (owned or reposted), or the response is 404.
   */
  describe('?calendar= binds the response to the named calendar', () => {
    it('returns the instance when ?calendar= names the owning calendar', async () => {
      const eventId = await createOneShotEvent(
        '2034-02-10T18:00:00Z',
        '2034-02-10T19:00:00Z',
        'Calendar Bound Owner',
      );

      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/20340210-1800?calendar=instancecal`);

      expect(response.status).toBe(200);
      expect(response.body.event.id).toBe(eventId);
    });

    it('returns 404 when ?calendar= names a calendar that neither owns nor reposts the event', async () => {
      const eventId = await createOneShotEvent(
        '2034-02-11T18:00:00Z',
        '2034-02-11T19:00:00Z',
        'Calendar Bound Other',
      );

      const instanceRes = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/20340211-1800?calendar=otherinstancecal`);
      expect(instanceRes.status).toBe(404);
      expect(instanceRes.body).toEqual({ error: 'instance not found', errorName: 'NotFoundError' });

      const eventRes = await request(env.app)
        .get(`/api/public/v1/events/${eventId}?calendar=otherinstancecal`);
      expect(eventRes.status).toBe(404);
      expect(eventRes.body).toEqual({ error: 'event not found', errorName: 'EventNotFoundError' });
    });

    it('returns 404 when ?calendar= names an unknown calendar', async () => {
      const eventId = await createOneShotEvent(
        '2034-02-12T18:00:00Z',
        '2034-02-12T19:00:00Z',
        'Calendar Bound Unknown',
      );

      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/20340212-1800?calendar=nosuchcalendar`);

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('NotFoundError');
    });

    it('does not materialize an occurrence for a non-member ?calendar= request', async () => {
      const eventId = await createRecurringEvent(
        '2034-03-02T18:00:00Z',
        '2034-03-02T19:00:00Z',
        '2035-03-02T18:00:00Z',
        'Calendar Bound No Materialize',
      );
      // 2034-05-11 is 10 weeks after 2034-03-02 — far enough not to be pre-materialized.
      const where = { event_id: eventId, start_time: new Date('2034-05-11T18:00:00Z') };
      expect(await EventInstanceEntity.findOne({ where })).toBeNull();

      const response = await request(env.app)
        .get(`/api/public/v1/events/${eventId}/instances/20340511-1800?calendar=otherinstancecal`);

      expect(response.status).toBe(404);
      expect(await EventInstanceEntity.findOne({ where })).toBeNull();
    });
  });

  describe('date range bounds on the events and categories listings', () => {
    const EVENTS = '/api/public/v1/calendar/instancecal/events';
    const CATEGORIES = '/api/public/v1/calendar/instancecal/categories';
    let categoryId: string;

    async function createEventAt(startIso: string, name: string): Promise<void> {
      const endIso = DateTime.fromISO(startIso).plus({ hours: 1 }).toUTC().toISO()!;
      const eventId = await createOneShotEvent(startIso, endIso, name);
      await EventCategoryAssignmentEntity.create({ id: uuidv4(), event_id: eventId, category_id: categoryId });
    }

    /** Names, starting with `prefix`, of the events listed for the range. */
    async function listedNames(prefix: string, range: Record<string, string>): Promise<string[]> {
      const response = await request(env.app).get(EVENTS).query(range);
      expect(response.status).toBe(200);
      return response.body
        .map((i: any) => i.event.content.en.name)
        .filter((name: string) => name.startsWith(prefix));
    }

    async function categoryCount(range: Record<string, string>): Promise<number> {
      const response = await request(env.app).get(CATEGORIES).query(range);
      expect(response.status).toBe(200);
      return response.body.find((c: any) => c.id === categoryId).eventCount;
    }

    beforeAll(async () => {
      // Written directly: the category routes open a transaction, which on
      // SQLite's single connection races the one handleEventCreated opens.
      categoryId = uuidv4();
      await EventCategoryEntity.create({ id: categoryId, calendar_id: calendarId });

      // Around January 8 in Los Angeles (UTC-8).
      await createEventAt('2023-01-08T07:30:00Z', 'LA day before, 11:30 PM');
      await createEventAt('2023-01-08T08:00:00Z', 'LA first instant');
      await createEventAt('2023-01-09T07:30:00Z', 'LA 11:30 PM');
      await createEventAt('2023-01-09T08:00:00Z', 'LA next day, first instant');

      // Around February 10 in UTC.
      await createEventAt('2023-02-09T23:59:00Z', 'UTC day before, last minute');
      await createEventAt('2023-02-10T00:00:00Z', 'UTC first instant');
      await createEventAt('2023-02-10T23:59:00Z', 'UTC last minute');
      await createEventAt('2023-02-11T00:00:00Z', 'UTC next day, first instant');
    });

    it('covers exactly the day whose instants are sent, with matching category counts', async () => {
      const range = { startDate: '2023-01-08T00:00:00.000-08:00', endDate: '2023-01-08T23:59:59.999-08:00' };

      expect(await listedNames('', range)).toEqual(['LA first instant', 'LA 11:30 PM']);
      expect(await categoryCount(range)).toBe(2);
    });

    it('filters from a start instant sent alone', async () => {
      expect(await listedNames('LA', { startDate: '2023-01-09T00:00:00.000-08:00' }))
        .toEqual(['LA next day, first instant']);
    });

    it('filters up to an end instant sent alone', async () => {
      expect(await listedNames('LA', { endDate: '2023-01-08T23:59:59.999-08:00' }))
        .toEqual(['LA day before, 11:30 PM', 'LA first instant', 'LA 11:30 PM']);
    });

    it('accepts an instant together with a plain date', async () => {
      expect(await listedNames('', { startDate: '2023-01-08T00:00:00.000-08:00', endDate: '2023-01-08' }))
        .toEqual(['LA first instant']);
    });

    it.each([EVENTS, CATEGORIES])('answers 400 on %s for a time with no offset', async (url) => {
      const response = await request(env.app).get(url).query({ startDate: '2023-01-08T00:00:00.000' });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    describe('when the process is not in UTC', () => {
      let savedDefaultZone: typeof Settings.defaultZone;

      beforeEach(() => {
        savedDefaultZone = Settings.defaultZone;
        Settings.defaultZone = 'America/Los_Angeles';
      });

      afterEach(() => {
        Settings.defaultZone = savedDefaultZone;
      });

      it('reads plain dates as UTC days', async () => {
        const range = { startDate: '2023-02-10', endDate: '2023-02-10' };

        expect(await listedNames('', range)).toEqual(['UTC first instant', 'UTC last minute']);
        expect(await categoryCount(range)).toBe(2);
      });
    });
  });
});
