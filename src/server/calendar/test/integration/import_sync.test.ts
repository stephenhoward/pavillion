import { createHash } from 'crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import axios from 'axios';
import config from 'config';
import { EventEmitter } from 'events';
import { Op } from 'sequelize';
import type { VEvent, DateWithTimeZone } from 'node-ical';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { EVENT_AUDIENCE_VALUES } from '@/common/model/events';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { ImportRunEntity } from '@/server/calendar/entity/import_run';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import { MediaEntity } from '@/server/media/entity/media';
import CalendarInterface from '@/server/calendar/interface';
import { Fetcher } from '@/server/calendar/service/import/fetcher';
import SyncService, {
  IMPORT_RUN_RETENTION,
  SYNC_PER_SOURCE_HOURLY_LIMIT,
  SyncRateLimiter,
} from '@/server/calendar/service/import/sync';
import {
  ImportSourceFileInternalError,
  ImportSourceNotFoundError,
  ImportSourceVerifyRateLimitError,
} from '@/common/exceptions/import';
import AccountService from '@/server/accounts/service/account';
import AccountsInterface from '@/server/accounts/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import EmailInterface from '@/server/email/interface';
import SetupInterface from '@/server/setup/interface';
// Test-only cross-domain imports: the dispatch cases below install the real
// ActivityPub handlers so the count covers the listeners production runs.
import ActivityPubInterface from '@/server/activitypub/interface';
import ActivityPubEventHandlers from '@/server/activitypub/events';
import CalendarActorService from '@/server/activitypub/service/calendar_actor';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import type { ActivityPubActivity } from '@/server/activitypub/model/base';
// Test-only cross-domain import: the image cases wire the real Media domain.
import MediaDomain from '@/server/media';
import { DispatchTally } from '@/server/common/helper/emit-after-tx';
import logger from '@/server/common/helper/logger';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * Integration tests for the ICS sync orchestrator (pv-1qcp.2.4).
 *
 * Exercises the sync pipeline against a real SQLite in-memory database so
 * that transactions, dedup queries, ImportRun writes, and source bookkeeping
 * are verified end-to-end. Fetcher + parseICS are injected so the tests stay
 * hermetic (no real HTTP / ICS parsing).
 */
describe('SyncService integration', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let testAccount: Account;
  let testCalendar: Calendar;
  let eventBus: EventEmitter;
  let syncService: SyncService;
  let fetcherStub: sinon.SinonStubbedInstance<Fetcher>;
  let rateLimiter: SyncRateLimiter;
  let parseICSFake: (body: string) => Record<string, VEvent>;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);

    calendarInterface.setActivityPubInterface({
      getSharedEventStatusMap: async () => new Map(),
    } as never);

    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    const accountInfo = await accountService._setupAccount('synctest@pavillion.dev', 'testpassword');
    testAccount = accountInfo.account;
    testCalendar = await calendarInterface.createCalendar(testAccount, 'synctestcal');
  });

  afterAll(async () => {
    if (eventBus) {
      eventBus.removeAllListeners();
    }
    await env.cleanup();
  });

  beforeEach(() => {
    // Fresh fetcher stub + rate limiter per test so state does not leak.
    fetcherStub = sinon.createStubInstance(Fetcher);
    rateLimiter = new SyncRateLimiter();
    parseICSFake = () => ({});

    // Use the interface's public createSyncService factory so the sync
    // pipeline is wired with the same EventService and CalendarService
    // instances the HTTP path uses — no piercing into private fields.
    syncService = calendarInterface.createSyncService({
      fetcher: fetcherStub as unknown as Fetcher,
      rateLimiter,
      parseICS: (body: string) => parseICSFake(body) as never,
    });
  });

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  function makeDtz(iso: string, tz?: string): DateWithTimeZone {
    const d = new Date(iso) as DateWithTimeZone;
    if (tz !== undefined) d.tz = tz;
    return d;
  }

  function makeVEvent(overrides: Partial<VEvent> = {}): VEvent {
    return {
      type: 'VEVENT',
      uid: 'event-1@example.test',
      dtstamp: makeDtz('2026-04-22T10:00:00Z'),
      start: makeDtz('2026-04-22T10:00:00Z', 'Etc/UTC'),
      end: makeDtz('2026-04-22T11:00:00Z', 'Etc/UTC'),
      datetype: 'date-time',
      summary: 'Sample',
      ...overrides,
    } as VEvent;
  }

  async function createVerifiedSource(opts: {
    url?: string;
    contentHash?: string | null;
    etag?: string | null;
    verificationExpiresAt?: Date;
    calendarId?: string;
  } = {}): Promise<ImportSourceEntity> {
    const now = new Date();
    const source = ImportSourceEntity.build({
      calendar_id: opts.calendarId ?? testCalendar.id,
      url: opts.url ?? 'https://feeds.example.test/events.ics',
      enabled: true,
      // A verified source always has a verification method on it in
      // production — issueVerificationChallenge requires the discriminator
      // to be set before issuing a challenge (pv-44qj).
      verification_type: 'dns-txt',
      verification_state: 'verified',
      verified_at: now,
      verification_expires_at: opts.verificationExpiresAt
        ?? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      content_hash: opts.contentHash ?? null,
      etag: opts.etag ?? null,
    });
    await source.save();
    return source;
  }

  async function countEventsForSource(sourceId: string): Promise<number> {
    // After pv-picz, origin-provenance lives on the EventImportOriginEntity
    // sibling table rather than as columns on EventEntity. Count rows there
    // to measure events attributable to the given source.
    return EventImportOriginEntity.count({ where: { import_source_id: sourceId } });
  }

  // --------------------------------------------------------------------------
  // Happy path: N new events created, ImportRun written
  // --------------------------------------------------------------------------

  describe('happy path', () => {
    it('creates 3 new events and writes an ImportRun with the correct counts', async () => {
      const source = await createVerifiedSource();
      fetcherStub.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: 'HASH-HAPPY-1',
        etag: 'W/"new"',
        bytesReceived: 1,
      });
      parseICSFake = () => ({
        a: makeVEvent({ uid: 'happy-a@example.test', summary: 'Event A' }),
        b: makeVEvent({ uid: 'happy-b@example.test', summary: 'Event B' }),
        c: makeVEvent({ uid: 'happy-c@example.test', summary: 'Event C' }),
      });

      const result = await syncService.syncSource({ account: testAccount, importSourceId: source.id });

      expect(result.outcome).toBe('success');
      expect(result.eventsCreated).toBe(3);
      expect(result.eventsUpdated).toBe(0);

      const eventCount = await countEventsForSource(source.id);
      expect(eventCount).toBe(3);

      // ImportRun persisted with correct counts.
      const runs = await ImportRunEntity.findAll({ where: { import_source_id: source.id } });
      expect(runs).toHaveLength(1);
      expect(runs[0].events_created).toBe(3);
      expect(runs[0].outcome).toBe('success');

      // Source bookkeeping updated.
      const refreshed = await ImportSourceEntity.findByPk(source.id);
      expect(refreshed?.content_hash).toBe('HASH-HAPPY-1');
      expect(refreshed?.etag).toBe('W/"new"');
      expect(refreshed?.last_status).toBe('ok');
      expect(refreshed?.last_fetched_at).not.toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // 304 / content-hash no-change paths
  // --------------------------------------------------------------------------

  describe('no-change outcomes', () => {
    it('304 response records no_changes without writing events', async () => {
      const source = await createVerifiedSource({ etag: 'W/"abc"' });
      fetcherStub.fetch.resolves({ outcome: 'not_modified', httpStatus: 304, etag: 'W/"abc"' });

      const result = await syncService.syncSource({ account: testAccount, importSourceId: source.id });

      expect(result.outcome).toBe('no_changes');
      expect(result.eventsCreated).toBe(0);
      const runs = await ImportRunEntity.findAll({ where: { import_source_id: source.id } });
      expect(runs[0].outcome).toBe('no_changes');
      expect(await countEventsForSource(source.id)).toBe(0);
    });

    it('unchanged content_hash is treated as no_changes', async () => {
      const source = await createVerifiedSource({ contentHash: 'HASH-SAME' });
      fetcherStub.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: 'HASH-SAME',
        etag: undefined,
        bytesReceived: 1,
      });

      const result = await syncService.syncSource({ account: testAccount, importSourceId: source.id });
      expect(result.outcome).toBe('no_changes');
    });
  });

  // --------------------------------------------------------------------------
  // Idempotency: running the same body twice
  // --------------------------------------------------------------------------

  describe('idempotency', () => {
    it('second run with same body → no_changes; total events unchanged', async () => {
      const source = await createVerifiedSource();
      fetcherStub.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: 'HASH-IDEM',
        etag: undefined,
        bytesReceived: 1,
      });
      parseICSFake = () => ({
        a: makeVEvent({ uid: 'idem-a@example.test' }),
        b: makeVEvent({ uid: 'idem-b@example.test' }),
      });

      const first = await syncService.syncSource({ account: testAccount, importSourceId: source.id });
      expect(first.eventsCreated).toBe(2);

      // Second run — same hash → no_changes short-circuit, no event writes.
      const second = await syncService.syncSource({ account: testAccount, importSourceId: source.id });
      expect(second.outcome).toBe('no_changes');
      expect(second.eventsCreated).toBe(0);

      expect(await countEventsForSource(source.id)).toBe(2);
    });
  });

  // --------------------------------------------------------------------------
  // Whole-event status: a feed never sets it
  // --------------------------------------------------------------------------

  describe('whole-event status', () => {
    it('a re-sync whose VEVENT turned STATUS:CANCELLED updates the event and leaves it scheduled', async () => {
      const source = await createVerifiedSource();
      const syncFeed = async (contentHash: string, event: VEvent) => {
        fetcherStub.fetch.resolves({
          outcome: 'ok',
          httpStatus: 200,
          body: Buffer.from('BEGIN:VCALENDAR'),
          contentHash,
          etag: undefined,
          bytesReceived: 1,
        });
        parseICSFake = () => ({ a: event });
        return syncService.syncSource({ account: testAccount, importSourceId: source.id });
      };
      const uid = 'status-a@example.test';

      const first = await syncFeed('HASH-STATUS-1', makeVEvent({ uid, status: 'CONFIRMED' }));
      expect(first.eventsCreated).toBe(1);

      const second = await syncFeed('HASH-STATUS-2', makeVEvent({
        uid,
        summary: 'Sample, called off',
        status: 'CANCELLED',
        sequence: '1',
        lastmodified: makeDtz('2026-04-23T10:00:00Z'),
      } as Partial<VEvent>));
      expect(second.eventsUpdated).toBe(1);

      const origin = await EventImportOriginEntity.findOne({ where: { import_source_id: source.id } });
      const stored = await EventEntity.findByPk(origin!.event_id);
      expect(stored?.status).toBe('scheduled');
    });
  });

  // --------------------------------------------------------------------------
  // Audience: imported events start with the calendar's default
  // --------------------------------------------------------------------------

  describe('audience', () => {
    afterEach(async () => {
      await CalendarEntity.update({ default_event_audience: 'open' }, { where: { id: testCalendar.id } });
    });

    it.each(EVENT_AUDIENCE_VALUES)('creates events with the calendar default %s, and a re-sync leaves it alone', async (audience) => {
      const source = await createVerifiedSource();
      const syncFeed = async (contentHash: string, event: VEvent) => {
        fetcherStub.fetch.resolves({
          outcome: 'ok',
          httpStatus: 200,
          body: Buffer.from('BEGIN:VCALENDAR'),
          contentHash,
          etag: undefined,
          bytesReceived: 1,
        });
        parseICSFake = () => ({ a: event });
        return syncService.syncSource({ account: testAccount, importSourceId: source.id });
      };
      const storedAudience = async () => {
        const origin = await EventImportOriginEntity.findOne({ where: { import_source_id: source.id } });
        return (await EventEntity.findByPk(origin!.event_id))!.audience;
      };
      const uid = `audience-${audience}@example.test`;

      await CalendarEntity.update({ default_event_audience: audience }, { where: { id: testCalendar.id } });
      const first = await syncFeed(`HASH-AUDIENCE-1-${audience}`, makeVEvent({ uid }));
      expect(first.eventsCreated).toBe(1);
      expect(await storedAudience()).toBe(audience);

      // The default moves on; the event already imported keeps its answer.
      const other = audience === 'open' ? 'not_open' : 'open';
      await CalendarEntity.update({ default_event_audience: other }, { where: { id: testCalendar.id } });
      const second = await syncFeed(`HASH-AUDIENCE-2-${audience}`, makeVEvent({
        uid,
        summary: 'Sample, renamed',
        sequence: '1',
        lastmodified: makeDtz('2026-04-23T10:00:00Z'),
      } as Partial<VEvent>));
      expect(second.eventsUpdated).toBe(1);
      expect(await storedAudience()).toBe(audience);
    });
  });

  // --------------------------------------------------------------------------
  // Rate limiting
  // --------------------------------------------------------------------------

  describe('rate limiting', () => {
    it('blocks the 5th Sync-Now within an hour for the same source', async () => {
      const source = await createVerifiedSource();
      fetcherStub.fetch.resolves({ outcome: 'not_modified', httpStatus: 304 });

      for (let i = 0; i < SYNC_PER_SOURCE_HOURLY_LIMIT; i++) {
        await syncService.syncSource({ account: testAccount, importSourceId: source.id });
      }

      await expect(syncService.syncSource({ account: testAccount, importSourceId: source.id }))
        .rejects.toBeInstanceOf(ImportSourceVerifyRateLimitError);
    });
  });

  // --------------------------------------------------------------------------
  // Transaction rollback: sibling-table origin rows participate in the sync
  // transaction (pv-picz — provenance now lives on EventImportOriginEntity)
  // --------------------------------------------------------------------------

  describe('atomicity: transaction rollback covers sibling origin rows (pv-picz)', () => {
    it('leaves no EventImportOriginEntity rows for the source when a mid-run createEvent fails', async () => {
      // Source is fresh — no pre-existing events or origin rows on it, so
      // every findAll for { import_source_id: source.id } must return empty
      // when the test ends if-and-only-if the sibling-row writes
      // (stampImportOrigin) properly roll back with the transaction.
      const source = await createVerifiedSource();

      fetcherStub.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: 'HASH-ROLLBACK-1',
        etag: undefined,
        bytesReceived: 1,
      });

      parseICSFake = () => ({
        a: makeVEvent({ uid: 'rollback-a@example.test', summary: 'A' }),
        b: makeVEvent({ uid: 'rollback-b@example.test', summary: 'B' }),
        c: makeVEvent({ uid: 'rollback-c@example.test', summary: 'C' }),
        d: makeVEvent({ uid: 'rollback-d@example.test', summary: 'D' }),
        e: makeVEvent({ uid: 'rollback-e@example.test', summary: 'E' }),
      });

      // Stub EventService.createEvent to reject on the third call. The first
      // two calls must invoke the real implementation so their stampImportOrigin
      // writes are actually issued (and expected to roll back).
      const eventService = (calendarInterface as unknown as {
        eventService: import('@/server/calendar/service/events').default;
      }).eventService;

      const realCreateEvent = eventService.createEvent.bind(eventService);
      const stub = sinon.stub(eventService, 'createEvent');
      stub.onCall(0).callsFake((...args: unknown[]) => realCreateEvent(...(args as Parameters<typeof realCreateEvent>)));
      stub.onCall(1).callsFake((...args: unknown[]) => realCreateEvent(...(args as Parameters<typeof realCreateEvent>)));
      stub.onCall(2).rejects(new Error('simulated mid-run write failure'));
      // Calls 3 and 4 never fire because the transaction callback throws on
      // call 2's rejection, but guard them anyway.
      stub.onCall(3).rejects(new Error('should not reach 4th'));
      stub.onCall(4).rejects(new Error('should not reach 5th'));

      try {
        const result = await syncService.syncSource({
          account: testAccount,
          importSourceId: source.id,
        });

        // The run was recorded as a parse_error (generic write-failure bucket)
        // in a separate transaction, and no events are reported as created.
        expect(result.outcome).toBe('parse_error');
        expect(result.eventsCreated).toBe(0);

        // Key assertion: no origin rows exist for this source after rollback.
        // Without the tx threading fix, stampImportOrigin would have committed
        // the sibling rows for events a and b before the transaction rolled
        // back, and those rows would still show import_source_id = source.id.
        const leakedOriginRows = await EventImportOriginEntity.findAll({
          where: { import_source_id: source.id },
        });
        expect(leakedOriginRows).toHaveLength(0);
      }
      finally {
        stub.restore();
      }
    });

    it('leaves no orphaned EventEntity rows on the calendar when a mid-run createEvent fails', async () => {
      const source = await createVerifiedSource({ url: 'https://feeds.example.test/rollback-orphan.ics' });

      fetcherStub.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: 'HASH-ROLLBACK-ORPHAN',
        etag: undefined,
        bytesReceived: 1,
      });

      parseICSFake = () => ({
        a: makeVEvent({ uid: 'orphan-a@example.test', summary: 'A' }),
        b: makeVEvent({ uid: 'orphan-b@example.test', summary: 'B' }),
        c: makeVEvent({ uid: 'orphan-c@example.test', summary: 'C' }),
      });

      const eventService = (calendarInterface as unknown as {
        eventService: import('@/server/calendar/service/events').default;
      }).eventService;

      // Snapshot the event count before the sync run so the assertion is
      // resilient to whatever events earlier tests in this describe block
      // left on testCalendar. The key invariant is: a failed sync run must
      // not add any rows.
      const rowsBefore = await EventEntity.count({ where: { calendar_id: testCalendar.id } });

      const realCreateEvent = eventService.createEvent.bind(eventService);
      const stub = sinon.stub(eventService, 'createEvent');
      stub.onCall(0).callsFake((...args: unknown[]) => realCreateEvent(...(args as Parameters<typeof realCreateEvent>)));
      stub.onCall(1).callsFake((...args: unknown[]) => realCreateEvent(...(args as Parameters<typeof realCreateEvent>)));
      stub.onCall(2).rejects(new Error('simulated mid-run write failure'));

      try {
        await syncService.syncSource({
          account: testAccount,
          importSourceId: source.id,
        });

        // With EventService tx plumbing (pv-1qcp.14), all entity writes
        // performed by the 2 successful createEvent calls participate in the
        // sync orchestrator's db.transaction and roll back when the 3rd call
        // rejects. No new EventEntity rows should survive on the test calendar.
        const rowsAfter = await EventEntity.count({ where: { calendar_id: testCalendar.id } });
        expect(rowsAfter).toBe(rowsBefore);

        // Snapshot-delta equality alone could be masked by a coincidental
        // deletion (rollback fails, leaking 2 rows, while an unrelated 2 rows
        // vanish). Add a UID-scoped leak assertion targeting the exact events
        // the failed run would have created. Post-pv-picz, the import UID lives
        // on the EventImportOriginEntity sibling table, so we detect leaks
        // there and confirm no EventEntity survives for any leaked origin row.
        const orphanUids = ['orphan-a@example.test', 'orphan-b@example.test'];
        const leakedOrigins = await EventImportOriginEntity.findAll({
          where: {
            import_source_id: source.id,
            external_uid: { [Op.in]: orphanUids },
          },
        });
        expect(leakedOrigins).toHaveLength(0);

        const leakedEventIds = leakedOrigins.map(o => o.event_id);
        const leakedEvents = leakedEventIds.length
          ? await EventEntity.findAll({ where: { id: { [Op.in]: leakedEventIds } } })
          : [];
        expect(leakedEvents).toHaveLength(0);
      }
      finally {
        stub.restore();
      }
    });
  });

  // --------------------------------------------------------------------------
  // FK cascade: EventImportOriginEntity row lifecycle tied to both parents
  // (pv-picz — origin sibling table has ON DELETE CASCADE on event_id and
  // import_source_id). The cascade on import_source_id is a user-observable
  // semantic change from the previous 0028 schema, which used ON DELETE
  // SET NULL on the inline event.import_source_id column.
  // --------------------------------------------------------------------------

  describe('FK cascade on event_import_origin', () => {
    it('cascades delete of EventEntity → its EventImportOriginEntity row is removed', async () => {
      const source = await createVerifiedSource({ url: 'https://feeds.example.test/cascade-event.ics' });

      fetcherStub.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: 'HASH-CASCADE-EVENT',
        etag: undefined,
        bytesReceived: 1,
      });
      parseICSFake = () => ({
        a: makeVEvent({ uid: 'cascade-event-a@example.test', summary: 'Cascade A' }),
      });

      await syncService.syncSource({ account: testAccount, importSourceId: source.id });

      const originBefore = await EventImportOriginEntity.findOne({
        where: { import_source_id: source.id },
      });
      expect(originBefore).not.toBeNull();
      const eventId = originBefore!.event_id;

      const event = await EventEntity.findByPk(eventId);
      expect(event).not.toBeNull();
      await event!.destroy();

      const originAfter = await EventImportOriginEntity.findOne({
        where: { event_id: eventId },
      });
      expect(originAfter).toBeNull();
    });

    it('cascades delete of ImportSourceEntity → origin rows are removed but events are preserved', async () => {
      // User-observable semantic change vs. the previous 0028 SET NULL design:
      // the sibling-table approach drops provenance when the source is deleted
      // rather than preserving events with nulled-out origin columns. The
      // event rows remain, now represented as locally-owned events with no
      // origin row.
      const source = await createVerifiedSource({ url: 'https://feeds.example.test/cascade-source.ics' });

      fetcherStub.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: 'HASH-CASCADE-SOURCE',
        etag: undefined,
        bytesReceived: 1,
      });
      parseICSFake = () => ({
        a: makeVEvent({ uid: 'cascade-source-a@example.test', summary: 'Source Cascade A' }),
        b: makeVEvent({ uid: 'cascade-source-b@example.test', summary: 'Source Cascade B' }),
      });

      await syncService.syncSource({ account: testAccount, importSourceId: source.id });

      const originRowsBefore = await EventImportOriginEntity.findAll({
        where: { import_source_id: source.id },
      });
      expect(originRowsBefore).toHaveLength(2);
      const eventIds = originRowsBefore.map((r) => r.event_id);

      await source.destroy();

      // Origin rows are gone (CASCADE on import_source_id).
      const originRowsAfter = await EventImportOriginEntity.findAll({
        where: { import_source_id: source.id },
      });
      expect(originRowsAfter).toHaveLength(0);

      // But the EventEntity rows are preserved — no cascade from source to
      // event via the sibling table, so events become locally-owned.
      for (const eventId of eventIds) {
        const event = await EventEntity.findByPk(eventId);
        expect(event).not.toBeNull();
      }
    });
  });

  // --------------------------------------------------------------------------
  // Interface-level wiring (verify/sync exposed via CalendarInterface)
  // --------------------------------------------------------------------------

  describe('CalendarInterface wiring (pv-uffj)', () => {
    it('issueImportSourceChallenge returns a deterministic HMAC token', async () => {
      const source = await createVerifiedSource({ url: 'https://wire-issue.example.test/a.ics' });

      const token1 = await calendarInterface.issueImportSourceChallenge(
        testAccount,
        testCalendar.id,
        source.id,
      );
      const token2 = await calendarInterface.issueImportSourceChallenge(
        testAccount,
        testCalendar.id,
        source.id,
      );

      expect(typeof token1).toBe('string');
      expect(token1.length).toBeGreaterThan(0);
      expect(token1).toBe(token2);

      // Token is persisted on the entity.
      const refreshed = await ImportSourceEntity.findByPk(source.id);
      expect(refreshed?.verification_token).toBe(token1);
    });

    it('syncImportSource throws ImportSourceNotFoundError when the source is missing', async () => {
      const missingId = '00000000-0000-4000-8000-000000000000';
      await expect(
        calendarInterface.syncImportSource(testAccount, testCalendar.id, missingId),
      ).rejects.toBeInstanceOf(ImportSourceNotFoundError);
    });
  });

  // --------------------------------------------------------------------------
  // ImportRun retention cap
  // --------------------------------------------------------------------------

  describe('ImportRun retention', () => {
    async function recordRunAt(sourceId: string, startedAt: Date): Promise<ImportRunEntity> {
      return ImportRunEntity.create({
        import_source_id: sourceId,
        started_at: startedAt,
        finished_at: startedAt,
        outcome: 'success',
        events_created: 0,
        events_updated: 0,
        events_skipped_locally_edited: 0,
        events_disappeared: 0,
        error_message: null,
      });
    }

    /** Records 55 runs, a second apart, all in the past. */
    async function seedRuns(sourceId: string): Promise<void> {
      for (let i = 0; i < 55; i++) {
        await recordRunAt(sourceId, new Date(Date.now() - (60 - i) * 1000));
      }
    }

    it('keeps the 50 newest rows per source after a run that changed nothing', async () => {
      const source = await createVerifiedSource();
      const otherSource = await createVerifiedSource({ url: 'https://other-runs.example.test/feed.ics' });
      await seedRuns(source.id);
      await seedRuns(otherSource.id);

      fetcherStub.fetch.resolves({ outcome: 'not_modified', httpStatus: 304 });

      const run = await syncService.syncSource({ account: testAccount, importSourceId: source.id });

      const rows = await ImportRunEntity.findAll({
        where: { import_source_id: source.id },
        order: [['started_at', 'DESC']],
      });
      expect(rows).toHaveLength(IMPORT_RUN_RETENTION);
      expect(rows[0].id).toBe(run.runId);
      expect(await ImportRunEntity.count({ where: { import_source_id: otherSource.id } })).toBe(55);
    });

    it('keeps a run that an overlapping sync records while the history is being trimmed', async () => {
      const source = await createVerifiedSource();
      await seedRuns(source.id);
      fetcherStub.fetch.resolves({ outcome: 'not_modified', httpStatus: 304 });

      const findAll = ImportRunEntity.findAll.bind(ImportRunEntity);
      let overlapping: ImportRunEntity | undefined;
      const findAllStub = sinon.stub(ImportRunEntity, 'findAll').callsFake(async (options) => {
        const rows = await findAll(options);
        overlapping = await recordRunAt(source.id, new Date(Date.now() + 1000));
        return rows;
      });
      try {
        await syncService.syncSource({ account: testAccount, importSourceId: source.id });
      }
      finally {
        findAllStub.restore();
      }

      expect(overlapping).toBeDefined();
      expect(await ImportRunEntity.findByPk(overlapping!.id)).not.toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // eventsDispatchIncomplete with the real ActivityPub handlers installed
  // --------------------------------------------------------------------------

  describe('eventsDispatchIncomplete with the real ActivityPub handlers', () => {
    /** Settle bound for the case that needs the wait to expire. */
    const SHORT_BOUND_MS = 200;

    // A bus, interfaces and calendar of their own, so the real handlers never
    // see the stubbed-ActivityPub wiring the cases above use.
    let apBus: EventEmitter;
    let apCalendarInterface: CalendarInterface;
    let apInterface: ActivityPubInterface;
    let apCalendar: Calendar;
    let sandbox: sinon.SinonSandbox;
    let beginSpy: sinon.SinonSpy;
    let settledSpy: sinon.SinonSpy;
    let warnSpy: sinon.SinonSpy;

    beforeAll(async () => {
      apBus = new EventEmitter();
      const configurationInterface = new ConfigurationInterface();
      const accountsInterface = new AccountsInterface(
        apBus, configurationInterface, new SetupInterface(), new EmailInterface(),
      );
      apCalendarInterface = new CalendarInterface(apBus, accountsInterface, configurationInterface);
      apInterface = new ActivityPubInterface(apBus, apCalendarInterface, accountsInterface);
      apCalendarInterface.setActivityPubInterface(apInterface);

      apCalendar = await apCalendarInterface.createCalendar(testAccount, 'dispatchsynccal');

      new ActivityPubEventHandlers(
        apInterface, apCalendarInterface, { publishJob: async () => {} } as never,
      ).install(apBus);
    });

    afterAll(() => {
      apBus.removeAllListeners();
    });

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      // No followers, so nothing is delivered; stub signing and the network
      // so a stray delivery can never reach out.
      sandbox.stub(CalendarActorService.prototype, 'signActivity').resolves({
        keyId: 'mock#main-key',
        signature: 'mock-signature',
        algorithm: 'rsa-sha256',
        headers: '(request-target) host date digest',
        date: new Date().toUTCString(),
      } as never);
      sandbox.stub(axios, 'post').resolves({ status: 202, data: {} } as never);
      sandbox.stub(axios, 'get').rejects(new Error('Stubbed: no network in test'));

      beginSpy = sandbox.spy(DispatchTally.prototype, 'begin');
      settledSpy = sandbox.spy(DispatchTally.prototype, 'settled');
      warnSpy = sandbox.spy(logger, 'warn');
    });

    afterEach(() => {
      sandbox.restore();
    });

    /** A VCALENDAR file carrying one VEVENT per uid, each with any extra property lines given. */
    function icsFile(uids: string[], extraLines: string[] = []): Buffer {
      const vevents = uids.map((uid) =>
        'BEGIN:VEVENT\r\n'
        + `UID:${uid}\r\n`
        + 'DTSTAMP:20260422T100000Z\r\n'
        + 'DTSTART:20260422T100000Z\r\n'
        + 'DTEND:20260422T110000Z\r\n'
        + `SUMMARY:Dispatch ${uid}\r\n`
        + extraLines.map((line) => `${line}\r\n`).join('')
        + 'END:VEVENT\r\n',
      ).join('');
      return Buffer.from(
        'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pavillion//test//EN\r\n'
        + vevents
        + 'END:VCALENDAR\r\n',
      );
    }

    /** A URL source on the handler-wired calendar and a sync service whose feed carries one VEVENT per uid. */
    async function urlSyncFor(uids: string[], url: string): Promise<{ source: ImportSourceEntity; sync: SyncService }> {
      const source = await createVerifiedSource({ url, calendarId: apCalendar.id });
      const fetcher = sinon.createStubInstance(Fetcher);
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: `HASH-${url}`,
        etag: undefined,
        bytesReceived: 1,
      });
      const feed = Object.fromEntries(uids.map((uid) => [uid, makeVEvent({ uid, summary: `Dispatch ${uid}` })]));
      const sync = apCalendarInterface.createSyncService({
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter: new SyncRateLimiter(),
        parseICS: () => feed as never,
      });
      return { source, sync };
    }

    /**
     * Fails the first Create(Event) the handlers write to the outbox, so one
     * event's handler fails and every other write goes through.
     */
    function failFirstEventCreate(): void {
      const realAddToOutbox = apInterface.addToOutbox.bind(apInterface);
      let failed = false;
      sandbox.stub(apInterface, 'addToOutbox').callsFake(async (calendar: Calendar, message: ActivityPubActivity) => {
        const objectType = (message.object as { type?: string } | undefined)?.type;
        if (!failed && message.type === 'Create' && objectType === 'Event') {
          failed = true;
          throw new Error('simulated outbox write failure');
        }
        return realAddToOutbox(calendar, message);
      });
    }

    /** The context of every `ics.sync.dispatch_incomplete` warning logged. */
    function dispatchIncompleteWarnings(): unknown[] {
      return warnSpy.getCalls()
        .filter((call) => call.args[1] === 'ics.sync.dispatch_incomplete')
        .map((call) => call.args[0]);
    }

    it('file import counts the event whose outbox write failed', async () => {
      failFirstEventCreate();

      const { source, run } = await apCalendarInterface.createImportSourceFromFile(
        testAccount, apCalendar.id, icsFile(['file-fail-a@example.test', 'file-fail-b@example.test']), 'fail.ics',
      );

      expect(run.eventsCreated).toBe(2);
      expect(run.eventsDispatchIncomplete).toBe(1);
      expect(dispatchIncompleteWarnings()).toStrictEqual([
        { importSourceId: source.id, calendarId: apCalendar.id, eventsDispatchIncomplete: 1 },
      ]);
    });

    it('URL sync counts the event whose outbox write failed', async () => {
      failFirstEventCreate();
      const { source, sync } = await urlSyncFor(
        ['url-fail-a@example.test', 'url-fail-b@example.test'],
        'https://feeds.example.test/dispatch-fail.ics',
      );

      const result = await sync.syncSource({ account: testAccount, importSourceId: source.id });

      expect(result.outcome).toBe('success');
      expect(result.eventsCreated).toBe(2);
      expect(result.eventsDispatchIncomplete).toBe(1);
      expect(dispatchIncompleteWarnings()).toStrictEqual([
        { importSourceId: source.id, calendarId: apCalendar.id, eventsDispatchIncomplete: 1 },
      ]);
    });

    it('a clean two-event import returns 0 after both handlers finished, one emission per event', async () => {
      const { source, run } = await apCalendarInterface.createImportSourceFromFile(
        testAccount, apCalendar.id, icsFile(['clean-a@example.test', 'clean-b@example.test']), 'clean.ics',
      );

      expect(run.eventsCreated).toBe(2);
      expect(run.eventsDispatchIncomplete).toBe(0);
      expect(beginSpy.callCount).toBe(2);
      expect(dispatchIncompleteWarnings()).toHaveLength(0);

      // The import returned only after its listeners settled, so both events'
      // ActivityPub objects already exist — no polling.
      const origins = await EventImportOriginEntity.findAll({ where: { import_source_id: source.id } });
      expect(origins).toHaveLength(2);
      expect(await EventObjectEntity.count({ where: { event_id: origins.map((o) => o.event_id) } })).toBe(2);
    });

    it('a file whose VEVENT carries STATUS:CANCELLED imports a scheduled event', async () => {
      const { source, run } = await apCalendarInterface.createImportSourceFromFile(
        testAccount, apCalendar.id, icsFile(['cancelled@example.test'], ['STATUS:CANCELLED']), 'cancelled.ics',
      );

      expect(run.eventsCreated).toBe(1);
      const origin = await EventImportOriginEntity.findOne({ where: { import_source_id: source.id } });
      const stored = await EventEntity.findByPk(origin!.event_id);
      expect(stored?.status).toBe('scheduled');
    });

    it('returns at the bound with the unsettled emission counted while its handler still runs', async () => {
      // dispatchSettleMs reads the pool acquire timeout and adds 15 seconds;
      // stubbing that read is the seam for a short bound.
      const realGet = config.get.bind(config);
      sandbox.stub(config, 'get').callsFake((key: string) => (
        key === 'database.pool.acquire' ? SHORT_BOUND_MS - 15_000 : realGet(key)
      ));
      const { source, sync } = await urlSyncFor(
        ['url-hang@example.test'],
        'https://feeds.example.test/dispatch-hang.ics',
      );

      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let handlerFinished = false;
      const neverResolving = async (): Promise<void> => {
        await gate;
        handlerFinished = true;
      };
      apBus.on('eventCreated', neverResolving);

      try {
        const startedAt = Date.now();
        const result = await sync.syncSource({ account: testAccount, importSourceId: source.id });
        const elapsed = Date.now() - startedAt;

        expect(result.eventsCreated).toBe(1);
        expect(result.eventsDispatchIncomplete).toBe(1);
        expect(settledSpy.calledOnceWithExactly(
          SHORT_BOUND_MS,
          { importSourceId: source.id, calendarId: source.calendar_id },
        )).toBe(true);
        // settledSpy pins the bound passed to the wait; elapsed only shows the
        // wait really lasted that long, with no upper wall-clock check to flake.
        expect(elapsed).toBeGreaterThanOrEqual(SHORT_BOUND_MS);
        expect(handlerFinished).toBe(false);
      }
      finally {
        apBus.off('eventCreated', neverResolving);
        release();
      }
    });

    it('a rolled-back run does not wait and no handler runs', async () => {
      const { source, sync } = await urlSyncFor(
        ['url-rollback-a@example.test', 'url-rollback-b@example.test'],
        'https://feeds.example.test/dispatch-rollback.ics',
      );
      const eventService = (apCalendarInterface as unknown as {
        eventService: import('@/server/calendar/service/events').default;
      }).eventService;
      const createStub = sandbox.stub(eventService, 'createEvent').callThrough();
      createStub.onCall(1).rejects(new Error('simulated mid-run write failure'));

      let handlerCalls = 0;
      const countCalls = (): void => { handlerCalls++; };
      apBus.on('eventCreated', countCalls);

      try {
        const result = await sync.syncSource({ account: testAccount, importSourceId: source.id });
        // afterCommit never fires on rollback; let any stray setImmediate run.
        await new Promise((resolve) => setImmediate(resolve));

        expect(result.outcome).toBe('parse_error');
        expect(result.eventsCreated).toBe(0);
        // The first event's emission was tallied before the rollback ...
        expect(beginSpy.callCount).toBe(1);
        // ... but the run never waited on it, and nothing was dispatched.
        expect(settledSpy.called).toBe(false);
        expect(handlerCalls).toBe(0);
        expect(result.eventsDispatchIncomplete).toBe(0);
      }
      finally {
        apBus.off('eventCreated', countCalls);
      }
    });

    it('file import returns at the bound with the unsettled emission counted while its handler still runs', async () => {
      const realGet = config.get.bind(config);
      sandbox.stub(config, 'get').callsFake((key: string) => (
        key === 'database.pool.acquire' ? SHORT_BOUND_MS - 15_000 : realGet(key)
      ));

      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let handlerFinished = false;
      const neverResolving = async (): Promise<void> => {
        await gate;
        handlerFinished = true;
      };
      apBus.on('eventCreated', neverResolving);

      try {
        const startedAt = Date.now();
        const { source, run } = await apCalendarInterface.createImportSourceFromFile(
          testAccount, apCalendar.id, icsFile(['file-hang@example.test']), 'hang.ics',
        );
        const elapsed = Date.now() - startedAt;

        expect(run.eventsCreated).toBe(1);
        expect(run.eventsDispatchIncomplete).toBe(1);
        expect(settledSpy.calledOnceWithExactly(
          SHORT_BOUND_MS,
          { importSourceId: source.id, calendarId: apCalendar.id },
        )).toBe(true);
        expect(elapsed).toBeGreaterThanOrEqual(SHORT_BOUND_MS);
        expect(handlerFinished).toBe(false);
      }
      finally {
        apBus.off('eventCreated', neverResolving);
        release();
      }
    });

    it('a rolled-back file import does not wait and no handler runs', async () => {
      const eventService = (apCalendarInterface as unknown as {
        eventService: import('@/server/calendar/service/events').default;
      }).eventService;
      const createStub = sandbox.stub(eventService, 'createEvent').callThrough();
      createStub.onCall(1).rejects(new Error('simulated mid-run write failure'));

      let handlerCalls = 0;
      const countCalls = (): void => { handlerCalls++; };
      apBus.on('eventCreated', countCalls);

      try {
        await expect(apCalendarInterface.createImportSourceFromFile(
          testAccount,
          apCalendar.id,
          icsFile(['file-rollback-a@example.test', 'file-rollback-b@example.test']),
          'rollback.ics',
        )).rejects.toBeInstanceOf(ImportSourceFileInternalError);
        // afterCommit never fires on rollback; let any stray setImmediate run.
        await new Promise((resolve) => setImmediate(resolve));

        // The first event's emission was tallied before the rollback ...
        expect(beginSpy.callCount).toBe(1);
        // ... but the upload never waited on it, and nothing was dispatched.
        expect(settledSpy.called).toBe(false);
        expect(handlerCalls).toBe(0);
        expect(await ImportSourceEntity.count({
          where: { calendar_id: apCalendar.id, original_filename: 'rollback.ics' },
        })).toBe(0);
      }
      finally {
        apBus.off('eventCreated', countCalls);
      }
    });
  });

  // --------------------------------------------------------------------------
  // Imported images enter the media pipeline
  // --------------------------------------------------------------------------

  describe('image import', () => {
    const IMAGE_URL = 'https://images.example.test/poster.png';
    const FEED_URL = 'https://feeds.example.test/image-feed.ics';

    // A real 1x1 PNG: uploadFile sniffs magic bytes, so a stub buffer is rejected.
    const png = Buffer.from([
      0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
      0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00,
      0x90, 0x77, 0x53, 0xDE,
      0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54,
      0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00,
      0x01, 0x01, 0x01, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44,
      0xAE, 0x42, 0x60, 0x82,
    ]);
    const pngSha256 = createHash('sha256').update(png).digest('hex');

    let mediaDomain: MediaDomain;
    let imageCalendar: Calendar;

    beforeAll(async () => {
      // Mirror the web process: uploadFile stores media as pending and only the
      // mediaAttachedToEvent listener approves it, so the handlers are required.
      mediaDomain = new MediaDomain(eventBus, calendarInterface);
      mediaDomain.installEventHandlers();
      calendarInterface.setMediaInterface(mediaDomain.interface);
      imageCalendar = await calendarInterface.createCalendar(testAccount, 'imagesynccal');
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('stores the image, attaches it to the event, and a re-sync reuses the same media row', async () => {
      const source = await createVerifiedSource({ url: FEED_URL, calendarId: imageCalendar.id });
      const feedResult = (contentHash: string) => ({
        outcome: 'ok' as const,
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash,
        etag: undefined,
        bytesReceived: 1,
        contentType: 'text/calendar',
      });
      const imageResult = {
        outcome: 'ok' as const,
        httpStatus: 200,
        body: png,
        contentHash: pngSha256,
        bytesReceived: png.length,
        contentType: 'image/png',
      };
      let feedHash = 'HASH-IMG-1';
      fetcherStub.fetch.callsFake((async (input: { url: string }) =>
        input.url === IMAGE_URL ? imageResult : feedResult(feedHash)) as never);

      let lastModified = makeDtz('2026-04-01T10:00:00Z');
      parseICSFake = () => ({
        a: makeVEvent({ uid: 'image-a@example.test', image: IMAGE_URL, lastmodified: lastModified } as Partial<VEvent>),
      });

      const attached: Array<{ mediaId: string; eventId: string }> = [];
      const onAttached = (e: { mediaId: string; eventId: string }): void => { attached.push(e); };
      eventBus.on('mediaAttachedToEvent', onAttached);
      const uploadSpy = vi.spyOn(mediaDomain.interface, 'uploadFile');
      const syncWithMedia = () => calendarInterface.createSyncService({
        fetcher: fetcherStub as unknown as Fetcher,
        rateLimiter,
        parseICS: (body: string) => parseICSFake(body) as never,
      });

      try {
        // First run: create.
        const first = await syncWithMedia().syncSource({ account: testAccount, importSourceId: source.id });
        expect(first.eventsCreated).toBe(1);
        expect(first.images).toStrictEqual({ imported: 1, failed: 0, skippedBudget: 0 });

        const mediaRows = await MediaEntity.findAll({ where: { calendar_id: imageCalendar.id } });
        expect(mediaRows).toHaveLength(1);
        expect(mediaRows[0].sha256).toBe(pngSha256);

        const origin = await EventImportOriginEntity.findOne({ where: { import_source_id: source.id } });
        const event = await EventEntity.findByPk(origin!.event_id);
        expect(event!.media_id).toBe(mediaRows[0].id);
        expect(attached).toStrictEqual([{ mediaId: mediaRows[0].id, eventId: event!.id }]);

        // Second run: newer LAST-MODIFIED, same image URL -> update, re-fetch, dedupe.
        feedHash = 'HASH-IMG-2';
        lastModified = makeDtz('2026-04-02T10:00:00Z');
        const second = await syncWithMedia().syncSource({ account: testAccount, importSourceId: source.id });
        expect(second.eventsUpdated).toBe(1);
        expect(second.images).toStrictEqual({ imported: 1, failed: 0, skippedBudget: 0 });

        const imageFetches = fetcherStub.fetch.getCalls()
          .filter((call) => (call.args[0] as { url: string }).url === IMAGE_URL);
        expect(imageFetches).toHaveLength(2);
        expect(uploadSpy).toHaveBeenCalledTimes(2);

        expect(await MediaEntity.count({ where: { calendar_id: imageCalendar.id } })).toBe(1);
        const refreshed = await EventEntity.findByPk(event!.id);
        expect(refreshed!.media_id).toBe(mediaRows[0].id);
      }
      finally {
        eventBus.off('mediaAttachedToEvent', onAttached);
      }
    });
  });
});
