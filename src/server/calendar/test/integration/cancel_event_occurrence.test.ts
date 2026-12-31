import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import request from 'supertest';
import { DateTime } from 'luxon';
import { Op } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';

import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { EventScheduleEntity } from '@/server/calendar/entity/event';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';

/**
 * Integration tests for the occurrence-based cancel / restore API endpoints
 * introduced in pv-cn0r Phase 1.
 *
 * Covers:
 *   - GET /api/v1/events/:eventId/upcoming-occurrences
 *   - POST /api/v1/events/:eventId/occurrences/cancel
 *   - DELETE /api/v1/events/:eventId/occurrences/cancel
 *
 * Happy paths are exercised across weekly, monthly, and yearly RRule flavors
 * so the decoupling from the 6-month materialization horizon is proven for
 * low-frequency events. Validation, IDOR, and error-body privacy invariants
 * (errorName-only 422 body, 404-over-403 for existing-but-unowned events)
 * are asserted directly per the .1.5 route-handler contract.
 */
describe('Cancel / Restore Event Occurrence API (date-based)', () => {
  let env: TestEnvironment;
  let accountService: AccountService;

  let ownerCalendarId: string;
  let ownerCalendarUrlName: string;
  let attackerCalendarId: string;

  let ownerToken: string;
  let attackerToken: string;

  // Weekly recurring event used as the default fixture for most tests. A
  // fresh copy is created in beforeEach so cancel/restore writes do not bleed
  // across tests.
  let recurringEventId: string;

  // Separate recurring events exclusively for read-only GET assertions
  // (monthly / yearly happy paths, limit clamp). No test writes an exclusion
  // against them, so a single beforeAll copy is test-equivalent to per-test
  // copies — and avoids re-firing their instance-materialization listener
  // chains 31 times (see the settle notes in the hooks below).
  let monthlyEventId: string;
  let yearlyEventId: string;

  // Fixtures are anchored relative to the current date. The
  // upcoming-occurrences endpoint returns only occurrences *after now*, so a
  // hardcoded absolute window silently ages out: once wall-clock time passes
  // most of the span, the assertions starve for future occurrences and CI
  // fails on a date, not a code change. Deriving the windows from `now`
  // keeps a healthy count of past *and* future occurrences on every run.
  //
  // The recurrence anchor day is pinned to ≤28 so monthly/yearly strides
  // never skip a short month regardless of which calendar day the suite runs
  // on.
  function fixtureAnchor(): DateTime {
    const anchorDay = Math.min(DateTime.now().day, 28);
    return DateTime.now().set({
      day: anchorDay, hour: 10, minute: 0, second: 0, millisecond: 0,
    });
  }

  const fmt = (d: DateTime) => d.toFormat("yyyy-MM-dd'T'HH:mm:ss");

  /**
   * Wait until the instance-materialization listener chain for `eventId` has
   * finished writing.
   *
   * POST /events returns before the async `eventCreated` listener
   * (buildEventInstances) has persisted the event's instance rows; those
   * writes otherwise keep queuing on the shared sqlite connection while the
   * test body runs, and on a starved runner whichever test happens to be next
   * absorbs the drain and blows the 5000ms budget (the failing case migrates
   * between runs — the signature that got this settle added).
   *
   * buildEventInstances sorts instances chronologically before saving them
   * one by one, so the presence of a row at/after `finalRowFloor` — a bound
   * strictly between the second-to-last and last expected occurrence — is a
   * deterministic "chain complete" signal, robust to the exact first-row
   * boundary (whether today's occurrence counts as upcoming depends on the
   * time of day the suite runs).
   */
  async function settleInstanceMaterialization(eventId: string, finalRowFloor: DateTime): Promise<void> {
    await waitFor(
      () => EventInstanceEntity.findOne({
        where: {
          event_id: eventId,
          start_time: { [Op.gte]: finalRowFloor.toJSDate() },
        },
      }),
      { timeoutMs: 8000 },
    );
  }

  async function createCalendarViaApi(token: string, urlName: string): Promise<{ id: string; urlName: string }> {
    const response = await request(env.app)
      .post('/api/v1/calendars')
      .set('Authorization', `Bearer ${token}`)
      .send({ urlName, languages: 'en' });
    if (response.status !== 201 && response.status !== 200) {
      throw new Error(`Failed to create calendar ${urlName}: ${response.status} ${JSON.stringify(response.body)}`);
    }
    return { id: response.body.id, urlName: response.body.urlName };
  }

  async function createRecurringEventViaApi(
    token: string,
    calendarId: string,
    startIso: string,
    endIso: string,
    eventEndIso: string,
    name: string,
    frequency: 'weekly' | 'monthly' | 'yearly' = 'weekly',
  ): Promise<string> {
    const response = await request(env.app)
      .post('/api/v1/events')
      .set('Authorization', `Bearer ${token}`)
      .send({
        calendarId,
        content: {
          en: {
            name,
            description: 'Recurring event for occurrence cancel tests',
          },
        },
        schedules: [{
          start: startIso,
          end: endIso,
          eventEndTime: eventEndIso,
          frequency,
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
    accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    await accountService._setupAccount('owner-occurrence@pavillion.dev', 'testpassword');
    ownerToken = await env.login('owner-occurrence@pavillion.dev', 'testpassword');

    await accountService._setupAccount('attacker-occurrence@pavillion.dev', 'testpassword');
    attackerToken = await env.login('attacker-occurrence@pavillion.dev', 'testpassword');

    const ownerCal = await createCalendarViaApi(ownerToken, 'ownerocc');
    ownerCalendarId = ownerCal.id;
    ownerCalendarUrlName = ownerCal.urlName;
    const attackerCal = await createCalendarViaApi(attackerToken, 'attackerocc');
    attackerCalendarId = attackerCal.id;
    // touch the non-null assertions so unused-var lint is quiet; attacker
    // calendar id is kept around for future cross-calendar probes.
    void ownerCalendarUrlName;
    void attackerCalendarId;

    const anchor = fixtureAnchor();

    // Monthly: 1 month in the past through ~24 months ahead → ~23 future
    // occurrences. Spans beyond the ~6-month materialization window so a
    // correct listUpcomingOccurrences must compute from the RRuleSet directly.
    const monthlyStart = anchor.minus({ months: 1 });
    monthlyEventId = await createRecurringEventViaApi(
      ownerToken,
      ownerCalendarId,
      fmt(monthlyStart),
      fmt(anchor.plus({ months: 24 })),
      fmt(monthlyStart.plus({ hours: 1 })),
      'Monthly Review',
      'monthly',
    );

    // Yearly: 1 month in the past through ~9 years ahead. The first *upcoming*
    // occurrence is ~11 months out — beyond the materialization horizon, which
    // is the motivating case for this endpoint. That also means its listener
    // chain materializes no instance rows, so there is nothing to settle on.
    const yearlyStart = anchor.minus({ months: 1 });
    yearlyEventId = await createRecurringEventViaApi(
      ownerToken,
      ownerCalendarId,
      fmt(yearlyStart),
      fmt(yearlyStart.plus({ years: 9 })),
      fmt(yearlyStart.plus({ hours: 1 })),
      'Yearly Retrospective',
      'yearly',
    );

    // Monthly materialization is truncated by the ~6-month horizon: the
    // anchor+5-months occurrence is always strictly inside it, while whether
    // the anchor+6-months row lands depends on the hour the suite runs. Wait
    // for the +5-months row (floor at +4.5 months); at most one straggler
    // write can remain, which drains ahead of the first beforeEach's queries
    // on the FIFO connection.
    await settleInstanceMaterialization(monthlyEventId, anchor.plus({ months: 4, days: 15 }));
  });

  afterAll(async () => {
    if (env) {
      // The eventCreated materialization chains are already settled
      // deterministically inside beforeAll/beforeEach (see
      // settleInstanceMaterialization), so unlike the previous shape of this
      // hook there is no listener backlog to poll for here. Keep one query
      // before teardown anyway: it queues behind any write still pending on
      // the FIFO sqlite connection (e.g. the possible monthly straggler row),
      // so the fork never tears down under a pending native-module write.
      await EventInstanceEntity.count();
      await env.cleanup();
    }
  });

  beforeEach(async () => {
    const anchor = fixtureAnchor();

    // Weekly: 4 weeks in the past through 20 weeks ahead → ~20 future weekly
    // occurrences, well clear of the endpoint's default limit of 10. The
    // 20-week bound sits inside the ~6-month materialization horizon, so the
    // final materialized row is always the anchor+20-weeks occurrence.
    const weeklyStart = anchor.minus({ weeks: 4 });
    recurringEventId = await createRecurringEventViaApi(
      ownerToken,
      ownerCalendarId,
      fmt(weeklyStart),
      fmt(anchor.plus({ weeks: 20 })),
      fmt(weeklyStart.plus({ hours: 1 })),
      'Weekly Standup',
      'weekly',
    );

    // Settle the materialization chain inside the hook budget so its writes
    // cannot race the test body. Floor between the anchor+19-weeks and
    // anchor+20-weeks occurrences (margin ≫ any DST skew).
    await settleInstanceMaterialization(recurringEventId, anchor.plus({ weeks: 19, days: 3 }));
  });

  describe('GET /events/:eventId/upcoming-occurrences', () => {
    it('returns occurrences with default limit 10 after now (weekly)', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(200);
      expect(Array.isArray(response.body.occurrences)).toBe(true);
      expect(response.body.occurrences.length).toBeGreaterThan(0);
      expect(response.body.occurrences.length).toBeLessThanOrEqual(10);
      expect(typeof response.body.hasMore).toBe('boolean');

      // Every occurrence should carry { start, state, scheduleId }.
      for (const occ of response.body.occurrences) {
        expect(typeof occ.start).toBe('string');
        expect(['active', 'cancelled-shown', 'hidden']).toContain(occ.state);
        // Freshly-created event has no exclusions → everything is active →
        // scheduleId must be null per the privacy binding.
        expect(occ.state).toBe('active');
        expect(occ.scheduleId).toBeNull();
      }
    });

    it('returns occurrences for a monthly event (beyond materialization horizon)', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/${monthlyEventId}/upcoming-occurrences?limit=12`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(200);
      expect(response.body.occurrences.length).toBeGreaterThan(6);
      expect(response.body.occurrences.length).toBeLessThanOrEqual(12);

      // Monthly stride: consecutive occurrences differ by ~28-31 days.
      const ms = response.body.occurrences.map((o: any) => DateTime.fromISO(o.start).toMillis());
      for (let i = 1; i < ms.length; i++) {
        const deltaDays = (ms[i] - ms[i - 1]) / (1000 * 60 * 60 * 24);
        expect(deltaDays).toBeGreaterThan(27);
        expect(deltaDays).toBeLessThan(32);
      }
    });

    it('returns occurrences for a yearly event (proves decoupling from horizon)', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/${yearlyEventId}/upcoming-occurrences?limit=5`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(200);
      // A yearly event whose first occurrence is beyond the usual 6-month
      // materialization horizon MUST still return results from the rrule.
      expect(response.body.occurrences.length).toBeGreaterThan(0);
      expect(response.body.occurrences.length).toBeLessThanOrEqual(5);

      const ms = response.body.occurrences.map((o: any) => DateTime.fromISO(o.start).toMillis());
      for (let i = 1; i < ms.length; i++) {
        const deltaDays = (ms[i] - ms[i - 1]) / (1000 * 60 * 60 * 24);
        // Yearly stride: 365 or 366 days.
        expect(deltaDays).toBeGreaterThan(364);
        expect(deltaDays).toBeLessThan(367);
      }
    });

    it('honors the limit query parameter', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=3`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(200);
      expect(response.body.occurrences.length).toBeLessThanOrEqual(3);
    });

    it('clamps limit=0 to 1', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=0`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(200);
      expect(response.body.occurrences.length).toBe(1);
    });

    it('clamps limit>50 to 50', async () => {
      // Monthly event has 24 occurrences over its 2-year span; use it so the
      // clamp is visible: requesting 500 should never return more than 50.
      const response = await request(env.app)
        .get(`/api/v1/events/${monthlyEventId}/upcoming-occurrences?limit=500`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(200);
      expect(response.body.occurrences.length).toBeLessThanOrEqual(50);
    });

    it('defaults to 10 when limit is non-integer', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=notanumber`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(200);
      expect(response.body.occurrences.length).toBeLessThanOrEqual(10);
    });

    it('returns first occurrence strictly after the `after` cursor', async () => {
      // Grab the first occurrence without a cursor.
      const baseline = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=2`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(baseline.status).toBe(200);
      expect(baseline.body.occurrences.length).toBeGreaterThanOrEqual(2);

      // Use the first occurrence's start as the `after` cursor. The endpoint
      // uses strict-greater-than semantics so result[0] must be > cursor.
      const cursor = baseline.body.occurrences[0].start;
      const response = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=2&after=${encodeURIComponent(cursor)}`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(200);
      expect(response.body.occurrences.length).toBeGreaterThan(0);
      const firstMs = DateTime.fromISO(response.body.occurrences[0].start).toMillis();
      const cursorMs = DateTime.fromISO(cursor).toMillis();
      expect(firstMs).toBeGreaterThan(cursorMs);
    });

    it('rejects non-UUID event ids with 400 ValidationError', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/not-a-uuid/upcoming-occurrences`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects invalid `after` (non-ISO) with 400 ValidationError', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?after=not-a-date`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects pre-1900 `after` with 400 ValidationError', async () => {
      const response = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?after=1899-12-31T00:00:00Z`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('returns 404 for unknown event ids', async () => {
      const unknownId = '00000000-0000-4000-8000-000000000000';
      const response = await request(env.app)
        .get(`/api/v1/events/${unknownId}/upcoming-occurrences`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(response.status).toBe(404);
    });

    it('returns 404 (IDOR — never 403) when caller is not an editor', async () => {
      // The attacker is a real account but has no editor role on the owner's
      // calendar. Per the IDOR binding, this must return 404 (not 403) so
      // the existence of the event does not leak.
      const response = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(response.status).toBe(404);
    });
  });

  describe('POST /events/:eventId/occurrences/cancel', () => {
    it('cancels a matching occurrence in shown mode and returns 204', async () => {
      const list = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=1`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(list.status).toBe(200);
      const first = list.body.occurrences[0];
      expect(first).toBeDefined();

      const response = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: first.start, hideFromPublic: false });

      expect(response.status).toBe(204);

      // Post-cancel the GET endpoint should report the occurrence as
      // cancelled-shown with a non-null scheduleId.
      const after = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=5`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(after.status).toBe(200);
      const cancelledRow = after.body.occurrences.find(
        (o: any) => DateTime.fromISO(o.start).toMillis() === DateTime.fromISO(first.start).toMillis(),
      );
      expect(cancelledRow).toBeDefined();
      expect(cancelledRow.state).toBe('cancelled-shown');
      expect(cancelledRow.scheduleId).not.toBeNull();
      expect(typeof cancelledRow.scheduleId).toBe('string');
    });

    it('cancels a matching occurrence in hidden mode and drops it from listings (but GET still shows it)', async () => {
      const list = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=1`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const first = list.body.occurrences[0];

      const response = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: first.start, hideFromPublic: true });
      expect(response.status).toBe(204);

      // For the editor-facing list, hidden cancellations MUST still appear
      // (so the editor can restore them). The state is 'hidden' with a
      // non-null scheduleId.
      const after = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=5`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(after.status).toBe(200);
      const hiddenRow = after.body.occurrences.find(
        (o: any) => DateTime.fromISO(o.start).toMillis() === DateTime.fromISO(first.start).toMillis(),
      );
      expect(hiddenRow).toBeDefined();
      expect(hiddenRow.state).toBe('hidden');
      expect(hiddenRow.scheduleId).not.toBeNull();
    });

    it('cancels the 1,001st date of an event', async () => {
      // Past the instance-generation horizon, so no listener writes to settle.
      const first = DateTime.fromISO('2040-01-01T10:00:00', { zone: 'utc' });
      const created = await request(env.app)
        .post('/api/v1/events')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          calendarId: ownerCalendarId,
          content: { en: { name: 'Daily Standup', description: 'Many dates cancelled' } },
          schedules: [{ start: first.toISO(), timezone: 'UTC', frequency: 'daily', interval: 1 }],
        });
      expect(created.status).toBe(201);
      const eventId = created.body.id;
      await waitFor(async () => (await EventObjectEntity.count({ where: { event_id: eventId } })) > 0);
      await EventScheduleEntity.bulkCreate(Array.from({ length: 1000 }, (_, i) => ({
        id: uuidv4(),
        event_id: eventId,
        timezone: 'UTC',
        start_date: first.plus({ days: i }).toJSDate(),
        is_exclusion: true,
        hide_from_public: true,
      })));

      const next = first.plus({ days: 1000 });
      const response = await request(env.app)
        .post(`/api/v1/events/${eventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: next.toISO(), hideFromPublic: true });

      expect(response.status).toBe(204);
      const cancelled = await EventScheduleEntity.findAll({
        where: { event_id: eventId, is_exclusion: true },
        order: [['start_date', 'ASC']],
      });
      expect(cancelled).toHaveLength(1001);
      expect(cancelled[1000].start_date.toISOString()).toBe(next.toJSDate().toISOString());
    });

    it('returns 422 with errorName-only body when start does not match the rrule', async () => {
      const list = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=1`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const first = DateTime.fromISO(list.body.occurrences[0].start);
      // Weekly event: shifting by 1 hour lands squarely between occurrences.
      const mismatch = first.plus({ hours: 1 }).toISO();

      const response = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: mismatch, hideFromPublic: false });

      expect(response.status).toBe(422);
      // Privacy binding: body contains ONLY { errorName } — no error / message fields.
      expect(response.body).toEqual({ errorName: 'InvalidOccurrenceDateError' });
      expect(response.body.error).toBeUndefined();
      expect(response.body.message).toBeUndefined();
    });

    it('rejects missing start (400 ValidationError)', async () => {
      const response = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ hideFromPublic: false });
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects non-ISO start (400 ValidationError)', async () => {
      const response = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: 'not-a-date', hideFromPublic: false });
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects pre-1900 start (400 ValidationError)', async () => {
      const response = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: '1899-12-31T00:00:00Z', hideFromPublic: false });
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects non-boolean hideFromPublic (400 ValidationError)', async () => {
      const list = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=1`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const first = list.body.occurrences[0];

      const response = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: first.start, hideFromPublic: 'yes' });
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects non-UUID event id (400 ValidationError)', async () => {
      const response = await request(env.app)
        .post(`/api/v1/events/not-a-uuid/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: '2026-05-04T10:00:00Z', hideFromPublic: false });
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('returns 404 for unknown event id', async () => {
      const unknownId = '00000000-0000-4000-8000-000000000000';
      const response = await request(env.app)
        .post(`/api/v1/events/${unknownId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: '2026-05-04T10:00:00Z', hideFromPublic: false });
      expect(response.status).toBe(404);
    });

    it('returns 404 (IDOR — never 403) when caller is not an editor', async () => {
      const list = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=1`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const first = list.body.occurrences[0];

      const response = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ start: first.start, hideFromPublic: false });

      expect(response.status).toBe(404);
    });
  });

  describe('DELETE /events/:eventId/occurrences/cancel', () => {
    it('restores a previously cancelled occurrence and GET reports active + null scheduleId', async () => {
      const list = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=1`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const first = list.body.occurrences[0];

      // Cancel first.
      const cancelResp = await request(env.app)
        .post(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: first.start, hideFromPublic: false });
      expect(cancelResp.status).toBe(204);

      // Restore it.
      const restoreResp = await request(env.app)
        .delete(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: first.start });
      expect(restoreResp.status).toBe(204);

      // GET must now report the occurrence as active with scheduleId: null.
      const after = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=5`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(after.status).toBe(200);
      const restoredRow = after.body.occurrences.find(
        (o: any) => DateTime.fromISO(o.start).toMillis() === DateTime.fromISO(first.start).toMillis(),
      );
      expect(restoredRow).toBeDefined();
      expect(restoredRow.state).toBe('active');
      expect(restoredRow.scheduleId).toBeNull();
    });

    it('is a silent 204 no-op when no matching exclusion row exists', async () => {
      const list = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=1`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const first = list.body.occurrences[0];

      // No prior cancel — restore should silently succeed with 204.
      const response = await request(env.app)
        .delete(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: first.start });
      expect(response.status).toBe(204);
    });

    it('rejects missing start (400 ValidationError)', async () => {
      const response = await request(env.app)
        .delete(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({});
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects non-ISO start (400 ValidationError)', async () => {
      const response = await request(env.app)
        .delete(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: 'not-a-date' });
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects pre-1900 start (400 ValidationError)', async () => {
      const response = await request(env.app)
        .delete(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: '1899-12-31T00:00:00Z' });
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('rejects non-UUID event id (400 ValidationError)', async () => {
      const response = await request(env.app)
        .delete(`/api/v1/events/not-a-uuid/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: '2026-05-04T10:00:00Z' });
      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });

    it('returns 404 for unknown event id', async () => {
      const unknownId = '00000000-0000-4000-8000-000000000000';
      const response = await request(env.app)
        .delete(`/api/v1/events/${unknownId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start: '2026-05-04T10:00:00Z' });
      expect(response.status).toBe(404);
    });

    it('returns 404 (IDOR — never 403) when caller is not an editor', async () => {
      const list = await request(env.app)
        .get(`/api/v1/events/${recurringEventId}/upcoming-occurrences?limit=1`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const first = list.body.occurrences[0];

      const response = await request(env.app)
        .delete(`/api/v1/events/${recurringEventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ start: first.start });
      expect(response.status).toBe(404);
    });
  });

  describe('PUT /events/:eventId with cancelled occurrences', () => {
    /*
     * Literal dates in autumn 2040, across the US daylight-saving change of
     * 2040-11-04, so every instant is exact and nothing depends on the day the
     * suite runs. The series lie past the instance-generation horizon, so the
     * listener chains the POST and PUT start write no instance rows and there
     * is nothing to settle; occurrences are read with an explicit `after`.
     */
    const AFTER = '2040-09-30T00:00:00Z';
    const LA = 'America/Los_Angeles';

    async function createWeekly(start: DateTime): Promise<string> {
      const response = await request(env.app)
        .post('/api/v1/events')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          calendarId: ownerCalendarId,
          content: { en: { name: 'Autumn Standup', description: 'Weekly through the DST change' } },
          schedules: [{
            start: start.toISO(),
            end: start.plus({ weeks: 12 }).toISO(),
            eventEndTime: start.plus({ hours: 1 }).toISO(),
            timezone: start.zoneName,
            frequency: 'weekly',
            interval: 1,
          }],
        });
      expect(response.status).toBe(201);
      // The ActivityPub eventCreated listener writes in its own transaction
      // after this request returns. In-memory SQLite shares one connection, so
      // a later request's transaction would collide with it; wait for its row.
      await waitFor(async () => (await EventObjectEntity.count({ where: { event_id: response.body.id } })) > 0);
      return response.body.id;
    }

    async function cancelOccurrence(eventId: string, start: string, hideFromPublic: boolean): Promise<void> {
      const response = await request(env.app)
        .post(`/api/v1/events/${eventId}/occurrences/cancel`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ start, hideFromPublic });
      expect(response.status).toBe(204);
    }

    /** Every occurrence, as UTC instants with their state. */
    async function occurrences(eventId: string): Promise<Array<{ start: string; state: string }>> {
      const response = await request(env.app)
        .get(`/api/v1/events/${eventId}/upcoming-occurrences`)
        .query({ after: AFTER, limit: 50 })
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(response.status).toBe(200);
      return response.body.occurrences
        .map((o: { start: string; state: string }) => ({ start: DateTime.fromISO(o.start, { zone: 'utc' }).toISO(), state: o.state }));
    }

    /** Every occurrence that is not active, as UTC instants with their state. */
    async function notActive(eventId: string): Promise<Array<{ start: string; state: string }>> {
      return (await occurrences(eventId)).filter(o => o.state !== 'active');
    }

    /** The starts of every active occurrence, as UTC instants. */
    async function active(eventId: string): Promise<string[]> {
      return (await occurrences(eventId)).filter(o => o.state === 'active').map(o => o.start);
    }

    async function putSchedule(eventId: string, start: DateTime, durationHours = 1): Promise<void> {
      const current = await request(env.app)
        .get(`/api/v1/events/${eventId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(current.status).toBe(200);
      const positive = current.body.schedules.find((s: { isException?: boolean }) => s.isException !== true);
      const response = await request(env.app)
        .put(`/api/v1/events/${eventId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          schedules: [{
            id: positive.id,
            start: start.toISO(),
            end: start.plus({ weeks: 12 }).toISO(),
            eventEndTime: start.plus({ hours: durationHours }).toISO(),
            timezone: start.zoneName,
            frequency: 'weekly',
            interval: 1,
          }],
        });
      expect(response.status).toBe(200);
    }

    it('moves cancellations to the new time on their own dates when the start time moves an hour later', async () => {
      // Mondays at 10:00 Los Angeles from 2040-10-01.
      const eventId = await createWeekly(DateTime.fromISO('2040-10-01T10:00:00', { zone: LA }));
      await cancelOccurrence(eventId, '2040-10-15T17:00:00.000Z', false); // 10:00 PDT
      await cancelOccurrence(eventId, '2040-11-12T18:00:00.000Z', true); // 10:00 PST

      await putSchedule(eventId, DateTime.fromISO('2040-10-01T11:00:00', { zone: LA }));

      expect(await notActive(eventId)).toEqual([
        { start: '2040-10-15T18:00:00.000Z', state: 'cancelled-shown' }, // 11:00 PDT
        { start: '2040-11-12T19:00:00.000Z', state: 'hidden' }, // 11:00 PST
      ]);
    });

    it('keeps each cancellation on its occurrence when a stored-UTC series is re-saved in a zone at the same instant', async () => {
      // Tuesdays at 02:00 UTC from 2040-10-02, which is Monday 19:00 in Los
      // Angeles: the wall date changes, so the unchanged instant is what lets
      // the cancellations follow by position.
      const eventId = await createWeekly(DateTime.fromISO('2040-10-02T02:00:00', { zone: 'UTC' }));
      await cancelOccurrence(eventId, '2040-10-16T02:00:00.000Z', false);
      await cancelOccurrence(eventId, '2040-11-13T02:00:00.000Z', false);

      await putSchedule(eventId, DateTime.fromISO('2040-10-01T19:00:00', { zone: LA }));

      expect(await notActive(eventId)).toEqual([
        // 19:00 PDT is still 02:00Z, so this row stays where it is.
        { start: '2040-10-16T02:00:00.000Z', state: 'cancelled-shown' },
        // 19:00 PST is 03:00Z: the row moves with its occurrence.
        { start: '2040-11-13T03:00:00.000Z', state: 'cancelled-shown' },
      ]);
    });

    it('keeps every cancellation on its occurrence when a stored-UTC series changes only its end time', async () => {
      // Tuesdays at 02:00 UTC from 2040-10-02 through 2040-12-25.
      const eventId = await createWeekly(DateTime.fromISO('2040-10-02T02:00:00', { zone: 'UTC' }));
      await cancelOccurrence(eventId, '2040-10-16T02:00:00.000Z', false);
      await cancelOccurrence(eventId, '2040-10-30T02:00:00.000Z', true);
      await cancelOccurrence(eventId, '2040-11-13T02:00:00.000Z', true);
      await cancelOccurrence(eventId, '2040-11-27T02:00:00.000Z', false);
      // A hidden recurring cancellation: every other Tuesday from 2040-10-09,
      // four times, two on each side of the clock change. The owner API only
      // writes single-date rows, so it is inserted directly, stored as UTC.
      const recurringExclusionId = uuidv4();
      await EventScheduleEntity.create({
        id: recurringExclusionId,
        event_id: eventId,
        timezone: 'UTC',
        start_date: new Date('2040-10-09T02:00:00.000Z'),
        end_date: null,
        event_end_time: null,
        frequency: 'weekly',
        interval: 2,
        count: 4,
        by_day: '',
        is_exclusion: true,
        hide_from_public: true,
      });
      const cancelled = [
        // The recurring row lists at its own start; its other three dates
        // (10-23, 11-06, 11-20) are simply absent.
        { start: '2040-10-09T02:00:00.000Z', state: 'hidden' },
        { start: '2040-10-16T02:00:00.000Z', state: 'cancelled-shown' },
        { start: '2040-10-30T02:00:00.000Z', state: 'hidden' },
        { start: '2040-11-13T02:00:00.000Z', state: 'hidden' },
        { start: '2040-11-27T02:00:00.000Z', state: 'cancelled-shown' },
      ];
      const stillActive = [
        '2040-10-02T02:00:00.000Z',
        '2040-12-04T02:00:00.000Z',
        '2040-12-11T02:00:00.000Z',
        '2040-12-18T02:00:00.000Z',
        '2040-12-25T02:00:00.000Z',
      ];
      expect(await notActive(eventId)).toEqual(cancelled);
      expect(await active(eventId)).toEqual(stillActive);

      await putSchedule(eventId, DateTime.fromISO('2040-10-02T02:00:00', { zone: 'UTC' }), 2);

      const saved = await request(env.app)
        .get(`/api/v1/events/${eventId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const positive = saved.body.schedules.find((s: { isException?: boolean }) => s.isException !== true);
      expect(positive.timezone).toBe('UTC');
      expect(DateTime.fromISO(positive.eventEndTime, { zone: 'utc' }).toISO()).toBe('2040-10-02T04:00:00.000Z');

      expect(await notActive(eventId)).toEqual(cancelled);
      expect(await active(eventId)).toEqual(stillActive);
      const recurringExclusion = await EventScheduleEntity.findByPk(recurringExclusionId);
      expect(recurringExclusion?.start_date.toISOString()).toBe('2040-10-09T02:00:00.000Z');
      expect(recurringExclusion?.interval).toBe(2);
      expect(recurringExclusion?.count).toBe(4);
    });

    it('moves every single-date cancellation to its occurrence\'s new instant when the zone changes from Los Angeles to New York', async () => {
      // Mondays at 10:00 Los Angeles from 2040-10-01 through 2040-12-24.
      const eventId = await createWeekly(DateTime.fromISO('2040-10-01T10:00:00', { zone: LA }));
      await cancelOccurrence(eventId, '2040-10-08T17:00:00.000Z', false); // 10:00 PDT
      await cancelOccurrence(eventId, '2040-10-22T17:00:00.000Z', true); // 10:00 PDT
      await cancelOccurrence(eventId, '2040-11-12T18:00:00.000Z', true); // 10:00 PST
      await cancelOccurrence(eventId, '2040-11-26T18:00:00.000Z', false); // 10:00 PST

      // Same wall-clock digits in New York: every instant moves three hours earlier.
      await putSchedule(eventId, DateTime.fromISO('2040-10-01T10:00:00', { zone: 'America/New_York' }));

      const saved = await request(env.app)
        .get(`/api/v1/events/${eventId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const positive = saved.body.schedules.find((s: { isException?: boolean }) => s.isException !== true);
      expect(positive.timezone).toBe('America/New_York');

      expect(await notActive(eventId)).toEqual([
        { start: '2040-10-08T14:00:00.000Z', state: 'cancelled-shown' }, // 10:00 EDT
        { start: '2040-10-22T14:00:00.000Z', state: 'hidden' }, // 10:00 EDT
        { start: '2040-11-12T15:00:00.000Z', state: 'hidden' }, // 10:00 EST
        { start: '2040-11-26T15:00:00.000Z', state: 'cancelled-shown' }, // 10:00 EST
      ]);
      // No cancelled Monday comes back as active at its new instant.
      expect(await active(eventId)).toEqual([
        '2040-10-01T14:00:00.000Z',
        '2040-10-15T14:00:00.000Z',
        '2040-10-29T14:00:00.000Z',
        '2040-11-05T15:00:00.000Z',
        '2040-11-19T15:00:00.000Z',
        '2040-12-03T15:00:00.000Z',
        '2040-12-10T15:00:00.000Z',
        '2040-12-17T15:00:00.000Z',
        '2040-12-24T15:00:00.000Z',
      ]);
    });

    it('accepts the GET body PUT back with its cancellation, and keeps the cancellation when it is omitted', async () => {
      const eventId = await createWeekly(DateTime.fromISO('2040-10-01T10:00:00', { zone: LA }));
      await cancelOccurrence(eventId, '2040-10-15T17:00:00.000Z', false);
      const cancelled = [{ start: '2040-10-15T17:00:00.000Z', state: 'cancelled-shown' }];

      const current = await request(env.app)
        .get(`/api/v1/events/${eventId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(current.status).toBe(200);
      const body = current.body;
      expect(body.schedules.some((s: { isException?: boolean }) => s.isException === true)).toBe(true);
      body.content.en.description = 'Edited with the cancellation echoed';

      const echoed = await request(env.app)
        .put(`/api/v1/events/${eventId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send(body);
      expect(echoed.status).toBe(200);
      expect(await notActive(eventId)).toEqual(cancelled);

      const reread = await request(env.app)
        .get(`/api/v1/events/${eventId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(reread.body.content.en.description).toBe('Edited with the cancellation echoed');

      const omitted = await request(env.app)
        .put(`/api/v1/events/${eventId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ ...body, schedules: body.schedules.filter((s: { isException?: boolean }) => s.isException !== true) });
      expect(omitted.status).toBe(200);
      expect(await notActive(eventId)).toEqual(cancelled);
    });

    it('refuses another event\'s cancellation echoed into a PUT, and leaves both events\' cancellations as they were', async () => {
      const targetId = await createWeekly(DateTime.fromISO('2040-10-01T10:00:00', { zone: LA }));
      const otherId = await createWeekly(DateTime.fromISO('2040-10-02T10:00:00', { zone: LA }));
      await cancelOccurrence(targetId, '2040-10-15T17:00:00.000Z', false);
      await cancelOccurrence(otherId, '2040-10-16T17:00:00.000Z', true);
      const targetCancelled = [{ start: '2040-10-15T17:00:00.000Z', state: 'cancelled-shown' }];
      const otherCancelled = [{ start: '2040-10-16T17:00:00.000Z', state: 'hidden' }];

      const target = await request(env.app)
        .get(`/api/v1/events/${targetId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const other = await request(env.app)
        .get(`/api/v1/events/${otherId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const foreignExclusion = other.body.schedules.find((s: { isException?: boolean }) => s.isException === true);
      expect(foreignExclusion?.id).toBeDefined();

      const response = await request(env.app)
        .put(`/api/v1/events/${targetId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ ...target.body, schedules: [...target.body.schedules, foreignExclusion] });

      expect(response.status).toBe(400);
      expect(await notActive(targetId)).toEqual(targetCancelled);
      expect(await notActive(otherId)).toEqual(otherCancelled);
    });
  });
});
