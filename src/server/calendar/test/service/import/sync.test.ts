import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';

const { warnMock } = vi.hoisted(() => ({ warnMock: vi.fn() }));
vi.mock('@/server/common/helper/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: warnMock, debug: vi.fn() },
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: warnMock, debug: vi.fn() }),
}));
import sinon from 'sinon';
import { DateTime } from 'luxon';
import config from 'config';
import { Op, type Transaction } from 'sequelize';
import type { VEvent, DateWithTimeZone } from 'node-ical';

import { Account } from '@/common/model/account';
import {
  ImportSourceFetchError,
  ImportSourceFileTooManyEventsError,
  ImportSourceNotFoundError,
  ImportSourceNotVerifiedError,
  ImportSourceSsrfBlockedError,
  ImportSourceVerifyRateLimitError,
} from '@/common/exceptions/import';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { ImportRunEntity } from '@/server/calendar/entity/import_run';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import CalendarService from '@/server/calendar/service/calendar';
import EventService from '@/server/calendar/service/events';
import { mapVEvent } from '@/server/calendar/service/import/mapper';
import { Fetcher, type FetchPolicy } from '@/server/calendar/service/import/fetcher';
import type MediaInterface from '@/server/media/interface';
import { MediaFileTooLargeError, MediaInvalidTypeError, MediaStorageError } from '@/common/exceptions/media';
import SyncService, {
  IMPORT_RUN_RETENTION,
  MAX_IMAGES_PER_RUN,
  MAX_IMAGE_BYTES_PER_RUN,
  SYNC_PER_SOURCE_HOURLY_LIMIT,
  SyncRateLimiter,
  buildEventParamsForCreate,
  buildEventParamsForUpdate,
  decideDispatch,
  dedupKey,
  dispatchSettleMs,
  importFingerprint,
} from '@/server/calendar/service/import/sync';
import db from '@/server/common/entity/db';
import { DispatchTally, emitAfterTx } from '@/server/common/helper/emit-after-tx';

/**
 * Unit tests for the ICS sync orchestrator (pv-1qcp.2.4).
 *
 * These tests stub every persistence and I/O boundary so the pipeline logic
 * is exercised deterministically without touching a real database. The core
 * integration-tier behavior (real-DB transaction rollback, retention cap)
 * has a dedicated integration spec at ../../../test/integration/.
 *
 * Post-pv-picz: origin provenance lives on the sibling EventImportOriginEntity
 * table — the orchestrator's dedup bulk-load is now
 * `EventImportOriginEntity.findAll({ include: [{ model: EventEntity }] })`
 * and stampImportOrigin / touchSourceLastSeen write to the sibling row.
 */

function makeDtz(iso: string, tz?: string): DateWithTimeZone {
  const d = new Date(iso) as DateWithTimeZone;
  if (tz !== undefined) {
    d.tz = tz;
  }
  return d;
}

function makeVEvent(overrides: Partial<VEvent> = {}): VEvent {
  return {
    type: 'VEVENT',
    uid: 'event-uid-1@example.test',
    dtstamp: makeDtz('2026-04-22T10:00:00Z'),
    start: makeDtz('2026-04-22T10:00:00Z', 'Etc/UTC'),
    end: makeDtz('2026-04-22T11:00:00Z', 'Etc/UTC'),
    datetype: 'date-time',
    summary: 'Sample Event',
    ...overrides,
  } as VEvent;
}

/**
 * Builds a minimal fake ImportSourceEntity. We bypass Sequelize's build()
 * and declare it as a stub with the fields the orchestrator reads.
 */
function makeSourceEntity(overrides: Partial<ImportSourceEntity> = {}): ImportSourceEntity {
  const save = sinon.stub().resolves();
  return {
    id: 'ssssssss-ssss-ssss-ssss-ssssssssssss',
    calendar_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    source_type: 'url',
    url: 'https://events.example.test/feed.ics',
    original_filename: null,
    enabled: true,
    verification_state: 'verified',
    verification_token: null,
    verified_at: new Date('2026-03-01T00:00:00Z'),
    // No expiry by default: assertVerifiedForSync treats a verified source with
    // a null expiry as valid regardless of wall-clock time, so the orchestration
    // tests below don't trip ImportSourceNotVerifiedError as real time advances.
    // Verification-expiry/grace-window behavior has dedicated tests that set
    // verification_expires_at explicitly.
    verification_expires_at: null,
    etag: null,
    content_hash: null,
    last_fetched_at: null,
    last_status: null,
    save,
    ...overrides,
  } as unknown as ImportSourceEntity;
}

/**
 * Builds a minimal fake EventImportOriginEntity mirroring the sibling table
 * shape. The orchestrator's dedup bulk-load returns rows of this shape (with
 * `event` eager-joined). Event-side fields live on EventEntity; this factory
 * models the origin row only, since the orchestrator reads external_uid and
 * external_recurrence_id straight off the origin row — not from the joined
 * event — on the dedup path.
 */
function makeOriginEntity(overrides: Partial<EventImportOriginEntity> = {}): EventImportOriginEntity {
  const save = sinon.stub().resolves();
  const defaultEventId = (overrides as Record<string, unknown>).event_id as string | undefined
    ?? 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  return {
    id: 'oooooooo-oooo-oooo-oooo-oooooooooooo',
    event_id: defaultEventId,
    import_source_id: 'ssssssss-ssss-ssss-ssss-ssssssssssss',
    external_uid: 'event-uid-1@example.test',
    external_recurrence_id: null,
    source_last_modified: null,
    source_last_seen_at: null,
    source_fingerprint: null,
    locally_edited: false,
    x_props: null,
    save,
    ...overrides,
  } as unknown as EventImportOriginEntity;
}

describe('SyncService', () => {
  let sandbox: sinon.SinonSandbox;
  let fetcher: sinon.SinonStubbedInstance<Fetcher>;
  let eventService: sinon.SinonStubbedInstance<EventService>;
  let calendarService: sinon.SinonStubbedInstance<CalendarService>;
  let service: SyncService;
  let rateLimiter: SyncRateLimiter;
  let account: Account;
  let originUpsertStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();

    fetcher = sandbox.createStubInstance(Fetcher);
    eventService = sandbox.createStubInstance(EventService);

    // The orchestrator resolves the calendar's primary language through
    // the injected CalendarService. A stubbed instance is passed via
    // SyncDependencies.calendarService — no reach-through into private
    // fields required.
    calendarService = sandbox.createStubInstance(CalendarService);
    calendarService.getCalendar.resolves({ languages: ['en'] } as never);

    rateLimiter = new SyncRateLimiter();

    service = new SyncService({
      eventService: eventService as unknown as EventService,
      calendarService: calendarService as unknown as CalendarService,
      fetcher: fetcher as unknown as Fetcher,
      rateLimiter,
      parseICS: () => ({}) as never,
    });

    account = new Account('account-uuid');
    account.email = 'owner@example.test';

    // Auto-succeed save() for sources / runs / entities.
    sandbox.stub(ImportRunEntity, 'create').callsFake(async (values: Record<string, unknown>) => {
      return { id: 'run-' + Math.random().toString(36).slice(2, 8), ...values } as unknown as ImportRunEntity;
    });
    sandbox.stub(ImportRunEntity, 'findAll').resolves([] as unknown as ImportRunEntity[]);
    sandbox.stub(ImportRunEntity, 'destroy').resolves(0);

    // Origin-row upsert default: resolve. Individual tests may over-assert
    // the args via firstCall.
    originUpsertStub = sandbox.stub(EventImportOriginEntity, 'upsert').resolves(
      [null as unknown as EventImportOriginEntity, true] as [EventImportOriginEntity, boolean | null],
    );

    // Default transaction passthrough — runs the callback directly with a
    // sentinel and propagates thrown errors.
    sandbox.stub(db, 'transaction').callsFake(async (arg: unknown) => {
      if (typeof arg === 'function') {
        return (arg as (tx: unknown) => unknown)({ LEVEL: 'test' });
      }
      throw new Error('unsupported transaction usage in test');
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  // --------------------------------------------------------------------------
  // Pure helper coverage
  // --------------------------------------------------------------------------

  describe('dedupKey', () => {
    it('composes uid::recurrence_id with empty recurrence when absent', () => {
      expect(dedupKey('uid-1', null)).toBe('uid-1::');
      expect(dedupKey('uid-1', undefined)).toBe('uid-1::');
      expect(dedupKey('uid-1', '2026-04-22T10:00:00Z')).toBe('uid-1::2026-04-22T10:00:00Z');
    });
  });

  describe('importFingerprint', () => {
    const baseVEvent = () => makeVEvent({
      uid: 'fp@example.test',
      summary: 'Fingerprint event',
    });
    const map = (v: VEvent) => mapVEvent({ vevent: v, calendarPrimaryLanguage: 'en' });

    it('keeps the stored fingerprint of an event with no image', () => {
      // Literal computed from the pre-image-field implementation; stored
      // fingerprints must keep matching so a deploy does not rewrite events.
      expect(importFingerprint(map(baseVEvent()))).toBe('bd8aa3fd469436d9be0cf9c47a7d283f40fd39d1e94f8a7eef946fa33c0f9640');
    });

    it('changes when only the image URL changes', () => {
      const withImage = (url: string) => map(makeVEvent({
        uid: 'fp@example.test', summary: 'Fingerprint event', image: url,
      } as Partial<VEvent>));
      expect(importFingerprint(withImage('https://img.example.test/a.png')))
        .not.toBe(importFingerprint(withImage('https://img.example.test/b.png')));
      expect(importFingerprint(withImage('https://img.example.test/a.png')))
        .not.toBe(importFingerprint(map(baseVEvent())));
    });

    it('is stable for equal input and is a sha256 hex string', () => {
      const a = importFingerprint(map(baseVEvent()));
      const b = importFingerprint(map(baseVEvent()));
      expect(a).toBe(b);
      expect(a).toMatch(/^[0-9a-f]{64}$/);
    });

    it('differs when the name changes', () => {
      const a = importFingerprint(map(baseVEvent()));
      const b = importFingerprint(map(makeVEvent({ uid: 'fp@example.test', summary: 'Changed' })));
      expect(a).not.toBe(b);
    });

    it('differs when the start changes', () => {
      const base = baseVEvent();
      const moved = { ...base, start: makeDtz('2026-04-22T11:00:00Z', 'Etc/UTC') } as unknown as VEvent;
      expect(importFingerprint(map(moved))).not.toBe(importFingerprint(map(base)));
    });

    it('differs when an exclusion is added', () => {
      const base = baseVEvent();
      const withExdate = {
        ...base,
        exdate: { '2026-04-23': makeDtz('2026-04-23T10:00:00Z', 'Etc/UTC') },
      } as unknown as VEvent;
      expect(importFingerprint(map(withExdate))).not.toBe(importFingerprint(map(base)));
    });

    it('ignores LAST-MODIFIED', () => {
      const base = baseVEvent();
      const touched = { ...base, lastmodified: new Date('2030-01-01T00:00:00Z') } as unknown as VEvent;
      expect(importFingerprint(map(touched))).toBe(importFingerprint(map(base)));
    });
  });

  describe('decideDispatch', () => {
    const mapped = mapVEvent({
      vevent: makeVEvent({ uid: 'dd@example.test' }),
      calendarPrimaryLanguage: 'en',
    });
    const origin = (overrides: Record<string, unknown> = {}) => ({
      locally_edited: false,
      source_fingerprint: null,
      source_last_modified: null,
      importSource: { source_type: 'url' },
      ...overrides,
    }) as never;

    describe('per-source scope', () => {
      it('creates when there is no existing origin', () => {
        expect(decideDispatch(mapped, undefined, 'source')).toBe('create');
      });

      it('skips a locally edited event', () => {
        expect(decideDispatch(mapped, origin({ locally_edited: true }), 'source')).toBe('skip_locally_edited');
      });

      it('updates when the feed is newer than the stored time', () => {
        const newer = { ...mapped, source_last_modified: DateTime.fromISO('2026-05-01T00:00:00Z') };
        const stored = new Date('2026-04-01T00:00:00Z');
        expect(decideDispatch(newer as never, origin({ source_last_modified: stored }), 'source')).toBe('update');
      });

      it('updates when a modified time is present and none was stored', () => {
        const newer = { ...mapped, source_last_modified: DateTime.fromISO('2026-05-01T00:00:00Z') };
        expect(decideDispatch(newer as never, origin(), 'source')).toBe('update');
      });

      it('touches when the feed is not newer', () => {
        const older = { ...mapped, source_last_modified: DateTime.fromISO('2026-03-01T00:00:00Z') };
        const stored = new Date('2026-04-01T00:00:00Z');
        expect(decideDispatch(older as never, origin({ source_last_modified: stored }), 'source')).toBe('touch');
      });

      it('touches when the feed carries no modified time', () => {
        const none = { ...mapped, source_last_modified: undefined };
        expect(decideDispatch(none as never, origin(), 'source')).toBe('touch');
      });
    });

    describe('calendar scope', () => {
      it('creates when there is no existing origin', () => {
        expect(decideDispatch(mapped, undefined, 'calendar')).toBe('create');
      });

      it('preserves a locally edited event, whoever owns it', () => {
        expect(decideDispatch(mapped, origin({ locally_edited: true, importSource: { source_type: 'file' } }), 'calendar'))
          .toBe('preserved_local_edit');
      });

      it('reports unchanged for a file-owned origin with an equal fingerprint', () => {
        const owned = origin({
          importSource: { source_type: 'file' },
          source_fingerprint: importFingerprint(mapped),
        });
        expect(decideDispatch(mapped, owned, 'calendar')).toBe('unchanged');
      });

      it('updates a file-owned origin whose fingerprint differs', () => {
        const owned = origin({ importSource: { source_type: 'file' }, source_fingerprint: 'stale' });
        expect(decideDispatch(mapped, owned, 'calendar')).toBe('update');
      });

      it('updates a file-owned origin that has no stored fingerprint', () => {
        expect(decideDispatch(mapped, origin({ importSource: { source_type: 'file' } }), 'calendar')).toBe('update');
      });

      it('skips a url-owned origin as sync-managed, even with a matching fingerprint', () => {
        const owned = origin({ source_fingerprint: importFingerprint(mapped) });
        expect(decideDispatch(mapped, owned, 'calendar')).toBe('skipped_sync_managed');
      });
    });
  });

  describe('buildEventParamsForCreate / buildEventParamsForUpdate', () => {
    // Post-pv-picz: origin provenance (importSourceId, externalUid, etc.)
    // MUST NOT leak into the params passed to EventService. It lives on the
    // sibling EventImportOriginEntity row and is written separately by the
    // orchestrator's stampImportOrigin helper.
    function buildFakeMapperOutput(): Parameters<typeof buildEventParamsForCreate>[1] {
      return {
        external_uid: 'uid-x@example.test',
        external_recurrence_id: '20260501T100000Z',
        source_last_modified: undefined,
        external_url: 'https://example.test/page',
        x_props: { 'X-FOO': 'bar' },
        content: {
          language: 'en',
          toObject: () => ({ language: 'en', name: 'n', description: 'd' }),
        },
        schedule: {
          toObject: () => ({ start: '2026-05-01T10:00:00Z', end: '2026-05-01T11:00:00Z' }),
        },
        exclusions: [],
      } as unknown as Parameters<typeof buildEventParamsForCreate>[1];
    }

    it('buildEventParamsForCreate omits origin-provenance fields', () => {
      const src = makeSourceEntity();
      const params = buildEventParamsForCreate(src, buildFakeMapperOutput()) as Record<string, unknown>;

      expect(params).not.toHaveProperty('importSourceId');
      expect(params).not.toHaveProperty('externalUid');
      expect(params).not.toHaveProperty('externalRecurrenceId');
      expect(params).not.toHaveProperty('sourceLastModified');
      expect(params).not.toHaveProperty('xProps');
    });

    it('buildEventParamsForUpdate omits origin-provenance fields', () => {
      const src = makeSourceEntity();
      const params = buildEventParamsForUpdate(src, buildFakeMapperOutput()) as Record<string, unknown>;

      expect(params).not.toHaveProperty('importSourceId');
      expect(params).not.toHaveProperty('externalUid');
      expect(params).not.toHaveProperty('externalRecurrenceId');
      expect(params).not.toHaveProperty('sourceLastModified');
      expect(params).not.toHaveProperty('xProps');
    });

    it.each([
      ['buildEventParamsForCreate', buildEventParamsForCreate],
      ['buildEventParamsForUpdate', buildEventParamsForUpdate],
    ])('%s sends the link and its prompt together, or both as null', (_name, build) => {
      const src = makeSourceEntity();
      const withLink = build(src, buildFakeMapperOutput());
      const withoutLink = build(src, { ...buildFakeMapperOutput(), external_url: null });

      expect(withLink).toMatchObject({ externalUrl: 'https://example.test/page', urlPrompt: 'more_info' });
      // toMatchObject fails on an absent key, which updateEvent reads as "leave alone".
      expect(withoutLink).toMatchObject({ externalUrl: null, urlPrompt: null });
    });

    it('buildEventParamsForCreate includes mediaId only when supplied', () => {
      const src = makeSourceEntity();
      const withMedia = buildEventParamsForCreate(src, buildFakeMapperOutput(), 'media-1') as Record<string, unknown>;
      const without = buildEventParamsForCreate(src, buildFakeMapperOutput()) as Record<string, unknown>;

      expect(withMedia.mediaId).toBe('media-1');
      expect(without).not.toHaveProperty('mediaId');
    });

    it('buildEventParamsForUpdate sets the mediaId key only when supplied', () => {
      const src = makeSourceEntity();
      const withMedia = buildEventParamsForUpdate(src, buildFakeMapperOutput(), 'media-1') as Record<string, unknown>;
      const without = buildEventParamsForUpdate(src, buildFakeMapperOutput()) as Record<string, unknown>;

      expect(withMedia.mediaId).toBe('media-1');
      expect(Object.prototype.hasOwnProperty.call(without, 'mediaId')).toBe(false);
    });

    it('builders leave imageAlt empty when a media id is supplied', () => {
      const src = makeSourceEntity();
      const mapped = mapVEvent({
        vevent: makeVEvent({ uid: 'feed-uid-3@example.test' }),
        calendarPrimaryLanguage: 'en',
      });
      for (const params of [
        buildEventParamsForCreate(src, mapped, 'media-1'),
        buildEventParamsForUpdate(src, mapped, 'media-1'),
      ]) {
        const content = (params as { content: Record<string, { imageAlt?: string }> }).content.en;
        expect(content.imageAlt ?? '').toBe('');
      }
    });

    it('buildEventParamsForUpdate sends the mapped positive schedule with no id', () => {
      const src = makeSourceEntity();
      const mapped = mapVEvent({
        vevent: makeVEvent({ uid: 'feed-uid-2@example.test' }),
        calendarPrimaryLanguage: 'en',
      });
      const params = buildEventParamsForUpdate(src, mapped) as { schedules: Array<{ id?: string }> };

      expect(params.schedules[0].id).toBeFalsy();
    });
  });

  // --------------------------------------------------------------------------
  // Verification state gating
  // --------------------------------------------------------------------------

  describe('verification state', () => {
    it('throws ImportSourceNotFoundError when the source does not exist', async () => {
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(null);
      await expect(service.syncSource({ account, importSourceId: 'missing' }))
        .rejects.toBeInstanceOf(ImportSourceNotFoundError);
    });

    it('throws for a file source (no syncable url) before any fetch', async () => {
      // Migration 0039 relaxed import_source.url to nullable for the 'file'
      // variant. syncSource is a URL-sync path: it must fail loud on a file
      // source (or a url source with a null url) rather than pass null into
      // the network fetch.
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(
        makeSourceEntity({
          source_type: 'file',
          url: null,
          original_filename: 'exported-events.ics',
        }),
      );

      await expect(service.syncSource({ account, importSourceId: 'src-1' }))
        .rejects.toThrow(/not a syncable url source/);
      // The fetch phase must never run for a non-url source.
      expect(fetcher.fetch.called).toBe(false);
    });

    it('throws for a url source whose url is unexpectedly null', async () => {
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(
        makeSourceEntity({ source_type: 'url', url: null }),
      );

      await expect(service.syncSource({ account, importSourceId: 'src-1' }))
        .rejects.toThrow(/not a syncable url source/);
      expect(fetcher.fetch.called).toBe(false);
    });

    it('refuses sync when verification is unverified', async () => {
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(
        makeSourceEntity({ verification_state: 'unverified' }),
      );
      await expect(service.syncSource({ account, importSourceId: 'src-1' }))
        .rejects.toBeInstanceOf(ImportSourceNotVerifiedError);
    });

    it('refuses sync when verification has lapsed beyond the grace window', async () => {
      const longAgo = new Date('2020-01-01T00:00:00Z');
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(
        makeSourceEntity({
          verification_state: 'verified',
          verification_expires_at: longAgo,
        }),
      );
      await expect(service.syncSource({ account, importSourceId: 'src-1' }))
        .rejects.toBeInstanceOf(ImportSourceNotVerifiedError);
    });

    it('allows sync when lapsed but inside the 14-day grace window', async () => {
      const now = new Date('2026-04-22T00:00:00Z');
      const expiresAt = new Date('2026-04-20T00:00:00Z'); // 2 days ago
      const src = makeSourceEntity({
        verification_state: 'verified',
        verification_expires_at: expiresAt,
      });
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({ outcome: 'not_modified', httpStatus: 304 });

      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => ({}) as never,
        now: () => now,
      });

      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('no_changes');
    });
  });

  describe('before expiry', () => {
    it('allows sync when verified and the expiry is still in the future', async () => {
      const now = new Date('2026-04-22T00:00:00Z');
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(
        makeSourceEntity({
          verification_state: 'verified',
          verification_expires_at: new Date('2026-05-01T00:00:00Z'),
        }),
      );
      fetcher.fetch.resolves({ outcome: 'not_modified', httpStatus: 304 });
      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => ({}) as never,
        now: () => now,
      });
      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('no_changes');
    });
  });

  // --------------------------------------------------------------------------
  // Rate limiting
  // --------------------------------------------------------------------------

  describe('rate limiter', () => {
    it('tryAcquire allows up to SYNC_PER_SOURCE_HOURLY_LIMIT within the window', () => {
      const rl = new SyncRateLimiter();
      const start = 1_000_000;
      for (let i = 0; i < SYNC_PER_SOURCE_HOURLY_LIMIT; i++) {
        expect(rl.tryAcquire('src-1', start + i)).toBe(true);
      }
      expect(rl.tryAcquire('src-1', start + SYNC_PER_SOURCE_HOURLY_LIMIT)).toBe(false);
    });

    it('tryAcquire releases capacity after the window elapses', () => {
      const rl = new SyncRateLimiter();
      const start = 1_000_000;
      for (let i = 0; i < SYNC_PER_SOURCE_HOURLY_LIMIT; i++) {
        rl.tryAcquire('src-1', start + i);
      }
      // Jump more than 1 hour forward.
      expect(rl.tryAcquire('src-1', start + 60 * 60 * 1000 + 1)).toBe(true);
    });

    it('tracks sources independently', () => {
      const rl = new SyncRateLimiter();
      for (let i = 0; i < SYNC_PER_SOURCE_HOURLY_LIMIT; i++) {
        expect(rl.tryAcquire('src-1', i)).toBe(true);
      }
      // Different source — full budget still available.
      expect(rl.tryAcquire('src-2', 0)).toBe(true);
    });

    it('throws ImportSourceVerifyRateLimitError once the limit is hit', async () => {
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(makeSourceEntity());
      fetcher.fetch.resolves({ outcome: 'not_modified', httpStatus: 304 });

      for (let i = 0; i < SYNC_PER_SOURCE_HOURLY_LIMIT; i++) {
        await service.syncSource({ account, importSourceId: 'src-1' });
      }

      await expect(service.syncSource({ account, importSourceId: 'src-1' }))
        .rejects.toBeInstanceOf(ImportSourceVerifyRateLimitError);
    });
  });

  // --------------------------------------------------------------------------
  // 304 Not Modified / content-hash short-circuits
  // --------------------------------------------------------------------------

  describe('no-change outcomes', () => {
    it('records no_changes on 304 and updates last_fetched_at / last_status=ok', async () => {
      const src = makeSourceEntity({ etag: 'W/"abc"' });
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({ outcome: 'not_modified', httpStatus: 304, etag: 'W/"abc"' });

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.outcome).toBe('no_changes');
      expect(result.eventsCreated).toBe(0);
      expect(src.last_status).toBe('ok');
      expect((src.save as sinon.SinonStub).called).toBe(true);
      // conditional GET sent with stored etag
      expect(fetcher.fetch.firstCall.args[0]).toMatchObject({ etag: 'W/"abc"' });
    });

    it('propagates the real run start time on SyncResult.startedAt', async () => {
      // Item 1 of pv-1qcp.15: SyncResult must preserve the actual run start
      // time (captured at syncSource() entry), not be overwritten by any
      // later clock reading. We simulate time advancing by returning a
      // monotonically increasing clock value on each nowFn() call. The
      // verification-state check reads the clock too, so we use a counter
      // rather than `onFirstCall` semantics to make the assertion robust
      // to internal call order.
      const startTs = new Date('2026-04-22T10:00:00.000Z');
      const finishTs = new Date('2026-04-22T10:00:05.000Z');
      let firstCall = true;
      const now = (): Date => {
        if (firstCall) {
          return startTs;
        }
        return finishTs;
      };

      const src = makeSourceEntity({ etag: 'W/"abc"' });
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.callsFake(async () => {
        firstCall = false;
        return { outcome: 'not_modified', httpStatus: 304, etag: 'W/"abc"' };
      });

      const scoped = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => ({}) as never,
        now,
      });

      const result = await scoped.syncSource({ account, importSourceId: 'src-1' });

      expect(result.startedAt).toBeInstanceOf(Date);
      expect(result.startedAt.getTime()).toBe(startTs.getTime());
      // Sanity: startedAt must NOT be clobbered by a later clock read.
      expect(result.startedAt.getTime()).not.toBe(finishTs.getTime());
    });

    it('records no_changes when content_hash matches the stored hash', async () => {
      const src = makeSourceEntity({ content_hash: 'HASH-UNCHANGED' });
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR'),
        contentHash: 'HASH-UNCHANGED',
        etag: 'W/"new"',
        bytesReceived: 10,
      });

      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('no_changes');
      expect(result.eventsDispatchIncomplete).toBe(0);
      expect(eventService.createEvent.called).toBe(false);
      expect(eventService.updateEvent.called).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // Fetch / parse error paths
  // --------------------------------------------------------------------------

  describe('fetch/parse errors', () => {
    it('records fetch_error when the fetcher throws ImportSourceFetchError', async () => {
      const src = makeSourceEntity();
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.rejects(new ImportSourceFetchError({ reason: 'network_error' }));

      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('fetch_error');
      expect(result.errorMessage).toBe('IMPORT_FETCH_ERROR');
      expect(src.last_status).toBe('fetch_error');
    });

    it('records ssrf_blocked when the fetcher throws ImportSourceSsrfBlockedError', async () => {
      const src = makeSourceEntity();
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.rejects(new ImportSourceSsrfBlockedError({ reason: 'private_ip_resolved' }));

      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('ssrf_blocked');
      expect(result.errorMessage).toBe('IMPORT_SSRF_BLOCKED');
      expect(src.last_status).toBe('ssrf_blocked');
    });

    it('records parse_error when parseICS throws', async () => {
      const src = makeSourceEntity();
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('junk'),
        contentHash: 'HASH-1',
        etag: undefined,
        bytesReceived: 4,
      });

      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => { throw new Error('malformed calendar'); },
      });

      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('parse_error');
      expect(src.last_status).toBe('parse_error');
    });
  });

  // --------------------------------------------------------------------------
  // Run history trimming
  // --------------------------------------------------------------------------

  describe('run history trimming', () => {
    const fetched = {
      outcome: 'ok' as const,
      httpStatus: 200,
      body: Buffer.from('BEGIN:VCALENDAR'),
      contentHash: 'HASH-FETCHED',
      etag: undefined,
      bytesReceived: 15,
    };

    it.each([
      { run: 'a successful run', outcome: 'success', arrange: () => { fetcher.fetch.resolves(fetched); } },
      {
        run: 'a 304 response',
        outcome: 'no_changes',
        arrange: () => { fetcher.fetch.resolves({ outcome: 'not_modified', httpStatus: 304 }); },
      },
      {
        run: 'unchanged content',
        outcome: 'no_changes',
        arrange: () => { fetcher.fetch.resolves({ ...fetched, contentHash: 'HASH-STORED' }); },
      },
      {
        run: 'a failed fetch',
        outcome: 'fetch_error',
        arrange: () => { fetcher.fetch.rejects(new ImportSourceFetchError({ reason: 'network_error' })); },
      },
      {
        run: 'a blocked address',
        outcome: 'ssrf_blocked',
        arrange: () => { fetcher.fetch.rejects(new ImportSourceSsrfBlockedError({ reason: 'private_ip_resolved' })); },
      },
      {
        run: 'a feed that does not parse',
        outcome: 'parse_error',
        arrange: () => { fetcher.fetch.resolves(fetched); },
        parseICS: () => { throw new Error('malformed calendar'); },
      },
      {
        run: 'a rolled-back write',
        outcome: 'parse_error',
        arrange: () => {
          fetcher.fetch.resolves(fetched);
          eventService.createEvent.rejects(new Error('write failure'));
        },
      },
    ])('trims after $run ($outcome)', async ({ outcome, arrange, parseICS }) => {
      const src = makeSourceEntity({ content_hash: 'HASH-STORED' });
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      sandbox.stub(EventImportOriginEntity, 'findAll').resolves([]);
      eventService.createEvent.resolves({ id: 'evt-1' } as never);
      const findRuns = ImportRunEntity.findAll as sinon.SinonStub;
      findRuns.resolves([{ id: 'run-kept' }]);
      arrange();
      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: parseICS ?? (() => ({ a: makeVEvent() }) as never),
      });

      const result = await service.syncSource({ account, importSourceId: src.id });

      expect(result.outcome).toBe(outcome);
      expect(findRuns.calledOnce).toBe(true);
      expect(findRuns.calledAfter(ImportRunEntity.create as sinon.SinonStub)).toBe(true);
      expect(findRuns.firstCall.args[0]).toMatchObject({
        where: { import_source_id: src.id },
        order: [['started_at', 'DESC']],
        limit: IMPORT_RUN_RETENTION,
      });
      sinon.assert.calledOnceWithExactly(ImportRunEntity.destroy as sinon.SinonStub, {
        where: { import_source_id: src.id, id: { [Op.notIn]: ['run-kept'] } },
      });
    });
  });

  // --------------------------------------------------------------------------
  // Four-case dispatch (NEW, locally_edited, newer, unchanged)
  // --------------------------------------------------------------------------

  describe('four-case event dispatch', () => {
    function setupWith(
      vevents: VEvent[],
      existingOrigins: EventImportOriginEntity[] = [],
      sourceOverrides: Partial<ImportSourceEntity> = {},
    ) {
      const src = makeSourceEntity(sourceOverrides);
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR...'),
        contentHash: 'HASH-CHANGED',
        etag: undefined,
        bytesReceived: 1,
      });

      // Dedup bulk-load queries the sibling origin table with EventEntity
      // eager-joined. Tests supply origin rows (not event rows); the
      // orchestrator reads external_uid / external_recurrence_id straight
      // off the origin row.
      sandbox.stub(EventImportOriginEntity, 'findAll').resolves(
        existingOrigins as unknown as EventImportOriginEntity[],
      );

      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => {
          const out: Record<string, VEvent> = {};
          vevents.forEach((v, i) => { out[`v-${i}`] = v; });
          return out as never;
        },
      });

      return src;
    }

    it('dedup bulk-load queries EventImportOriginEntity with EventEntity eager-joined', async () => {
      // Use a fresh findAll spy so we can inspect the call args directly.
      const vevent = makeVEvent({ uid: 'new-a@example.test' });
      const src = setupWith([vevent], [], { id: 'src-input-id' });
      void src;

      eventService.createEvent.callsFake(async () => ({ id: 'evt-new-a' } as never));

      // The pipeline keys the dedup query on the resolved source's id
      // (findByPk(importSourceId).id === importSourceId in production); we align
      // the fixture's id with the input and assert the query carried it.
      await service.syncSource({ account, importSourceId: 'src-input-id' });

      const findAllStub = EventImportOriginEntity.findAll as sinon.SinonStub;
      expect(findAllStub.calledOnce).toBe(true);
      const args = findAllStub.firstCall.args[0] as Record<string, unknown>;
      expect(args.where).toMatchObject({ import_source_id: 'src-input-id' });
      expect(args.include).toBeDefined();
      const include = args.include as Array<Record<string, unknown>>;
      expect(include[0]).toMatchObject({ model: EventEntity });
    });

    it('creates NEW events via EventService.createEvent with source=import context', async () => {
      const veventA = makeVEvent({ uid: 'new-a@example.test' });
      const veventB = makeVEvent({ uid: 'new-b@example.test' });
      setupWith([veventA, veventB]);

      eventService.createEvent.callsFake(async (_acct, params: Record<string, unknown>) => {
        void params;
        return { id: 'evt-create' } as never;
      });

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.outcome).toBe('success');
      expect(result.eventsCreated).toBe(2);
      expect(eventService.createEvent.callCount).toBe(2);
      for (const call of eventService.createEvent.getCalls()) {
        expect(call.args[2]).toEqual({ source: 'import' });
      }
    });

    it('stampImportOrigin omits locally_edited from the upsert values', async () => {
      const vevent = makeVEvent({ uid: 'new-a@example.test' });
      setupWith([vevent]);
      eventService.createEvent.callsFake(async () => ({ id: 'evt-new-a' } as never));

      await service.syncSource({ account, importSourceId: 'src-1' });

      expect(originUpsertStub.called).toBe(true);
      const values = originUpsertStub.firstCall.args[0] as Record<string, unknown>;
      expect(values).not.toHaveProperty('locally_edited');
      // Sanity: the shape is otherwise as expected.
      expect(values).toHaveProperty('event_id');
      expect(values).toHaveProperty('import_source_id');
      expect(values).toHaveProperty('external_uid');
    });

    it('stampImportOrigin receives the transaction handle from the caller', async () => {
      const vevent = makeVEvent({ uid: 'new-a@example.test' });
      setupWith([vevent]);
      eventService.createEvent.callsFake(async () => ({ id: 'evt-new-a' } as never));

      await service.syncSource({ account, importSourceId: 'src-1' });

      expect(originUpsertStub.called).toBe(true);
      const options = originUpsertStub.firstCall.args[1] as Record<string, unknown>;
      // Inside the transaction callback, the orchestrator threads the
      // sentinel tx object through to upsert. Assert the transaction key is
      // present and non-undefined (fake tx sentinel from the db.transaction
      // stub is `{ LEVEL: 'test' }`).
      expect(options.transaction).toBeDefined();
      expect(options.transaction).toMatchObject({ LEVEL: 'test' });
    });

    it('skips events with locally_edited=true — updates source_last_seen_at on the origin row only', async () => {
      const vevent = makeVEvent({ uid: 'held@example.test' });
      const existing = makeOriginEntity({
        event_id: 'evt-held',
        external_uid: 'held@example.test',
        locally_edited: true,
        source_last_seen_at: new Date('2026-04-01T00:00:00Z'),
      });
      setupWith([vevent], [existing]);

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.eventsSkippedLocallyEdited).toBe(1);
      expect(result.eventsUpdated).toBe(0);
      expect(eventService.updateEvent.called).toBe(false);
      expect(eventService.createEvent.called).toBe(false);
      // source_last_seen_at refreshed on the origin row, not on EventEntity
      expect(existing.source_last_seen_at).not.toEqual(new Date('2026-04-01T00:00:00Z'));
      expect((existing.save as sinon.SinonStub).called).toBe(true);
    });

    it('updates existing events when source_last_modified is newer', async () => {
      const vevent = makeVEvent({
        uid: 'changing@example.test',
        lastmodified: new Date('2026-04-22T12:00:00Z'),
      });
      const existing = makeOriginEntity({
        event_id: 'evt-changing',
        external_uid: 'changing@example.test',
        source_last_modified: new Date('2026-04-22T10:00:00Z'),
      });
      setupWith([vevent], [existing]);

      eventService.updateEvent.resolves({ id: 'evt-changing' } as never);

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.eventsUpdated).toBe(1);
      expect(eventService.updateEvent.calledOnce).toBe(true);
      expect(eventService.updateEvent.firstCall.args[2]).toEqual(expect.objectContaining({
        calendarId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      }));
      expect(eventService.updateEvent.firstCall.args[3]).toEqual({ source: 'import' });
    });

    it('leaves unchanged events untouched — only source_last_seen_at is refreshed on the origin row', async () => {
      const vevent = makeVEvent({
        uid: 'stable@example.test',
        lastmodified: new Date('2026-04-22T10:00:00Z'),
      });
      const existing = makeOriginEntity({
        event_id: 'evt-stable',
        external_uid: 'stable@example.test',
        source_last_modified: new Date('2026-04-22T10:00:00Z'),
      });
      setupWith([vevent], [existing]);

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.eventsCreated).toBe(0);
      expect(result.eventsUpdated).toBe(0);
      expect(eventService.createEvent.called).toBe(false);
      expect(eventService.updateEvent.called).toBe(false);
      // The origin row's save() is invoked to stamp a fresh source_last_seen_at.
      expect((existing.save as sinon.SinonStub).called).toBe(true);
    });

    it('touchSourceLastSeen writes source_last_seen_at to the origin row, not the event', async () => {
      const vevent = makeVEvent({
        uid: 'seen@example.test',
        lastmodified: new Date('2026-04-22T10:00:00Z'),
      });
      const existing = makeOriginEntity({
        event_id: 'evt-seen',
        external_uid: 'seen@example.test',
        source_last_modified: new Date('2026-04-22T10:00:00Z'),
        source_last_seen_at: new Date('2026-04-01T00:00:00Z'),
      });
      setupWith([vevent], [existing]);

      await service.syncSource({ account, importSourceId: 'src-1' });

      // source_last_seen_at advanced on the origin row itself.
      expect(existing.source_last_seen_at).toBeInstanceOf(Date);
      expect((existing.source_last_seen_at as Date).getTime()).toBeGreaterThan(
        new Date('2026-04-01T00:00:00Z').getTime(),
      );
      expect((existing.save as sinon.SinonStub).called).toBe(true);
      // The save on the origin row must receive the transaction.
      const saveArgs = (existing.save as sinon.SinonStub).firstCall.args[0];
      expect(saveArgs).toMatchObject({ transaction: { LEVEL: 'test' } });
    });

    it('counts disappeared events without writing to them', async () => {
      const vevent = makeVEvent({ uid: 'present@example.test' });
      const present = makeOriginEntity({
        event_id: 'evt-present',
        external_uid: 'present@example.test',
        source_last_modified: null,
      });
      const gone = makeOriginEntity({
        event_id: 'evt-gone',
        external_uid: 'gone@example.test',
        source_last_seen_at: new Date('2026-04-01T00:00:00Z'),
      });
      setupWith([vevent], [present, gone]);

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.eventsDisappeared).toBe(1);
      // The disappeared origin row is NOT saved.
      expect((gone.save as sinon.SinonStub).called).toBe(false);
    });

    it('records partial parse failure when one VEVENT in a batch throws during mapping', async () => {
      // Three VEVENTs — the middle one is missing DTSTART, which causes the
      // real mapper to throw. The other two should still be created in the
      // same run, and the orchestrator should record an overall 'parse_error'
      // outcome with parseErrorCount > 0 while eventsCreated counts only the
      // successes.
      const veventA = makeVEvent({ uid: 'uid-a@example.test' });
      const veventB = makeVEvent({ uid: 'uid-b@example.test' });
      delete (veventB as Partial<VEvent>).start;
      const veventC = makeVEvent({ uid: 'uid-c@example.test' });

      const src = setupWith([veventA, veventB, veventC]);

      eventService.createEvent.callsFake(async () => ({ id: 'evt-any' } as never));

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.outcome).toBe('parse_error');
      expect(result.eventsCreated).toBe(2);
      expect(eventService.createEvent.callCount).toBe(2);
      expect(src.last_status).toBe('parse_error');
      expect(result.errorMessage).toBe('IMPORT_INTERNAL_ERROR');
    });
  });

  // --------------------------------------------------------------------------
  // VCALENDAR-level X-WR-TIMEZONE wiring
  // --------------------------------------------------------------------------

  describe('X-WR-TIMEZONE fallback wiring', () => {
    // The mapper's three-tier timezone resolution (TZID → X-WR-TIMEZONE → UTC)
    // is unit-tested in mapper.test.ts. These tests prove the orchestrator
    // actually extracts X-WR-TIMEZONE from `parsed.vcalendar` and threads it
    // into mapVEvent — without this the middle tier is permanently undefined
    // and an unrecognized TZID always falls through to UTC.

    function setupWithVcalendar(vevent: VEvent, vcalendar: Record<string, unknown> | null) {
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(makeSourceEntity());
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR...'),
        contentHash: 'HASH-CHANGED',
        etag: undefined,
        bytesReceived: 1,
      });
      sandbox.stub(EventImportOriginEntity, 'findAll').resolves([] as unknown as EventImportOriginEntity[]);

      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => {
          const parsed: Record<string, unknown> = { 'v-0': vevent };
          if (vcalendar) parsed.vcalendar = { type: 'VCALENDAR', ...vcalendar };
          return parsed as never;
        },
      });
    }

    it('threads parsed.vcalendar["WR-TIMEZONE"] into the mapper so unrecognized TZIDs resolve to the calendar fallback', async () => {
      // VEVENT carries a TZID node-ical does not recognize; the mapper would
      // otherwise drop straight to UTC.
      const vevent = makeVEvent({
        uid: 'fallback-needed@example.test',
        start: makeDtz('2026-04-22T10:00:00Z', 'Bogus/UnknownZone'),
        end: makeDtz('2026-04-22T11:00:00Z', 'Bogus/UnknownZone'),
      });
      setupWithVcalendar(vevent, { 'WR-TIMEZONE': 'America/Los_Angeles' });

      eventService.createEvent.callsFake(async () => ({ id: 'evt-x' } as never));

      await service.syncSource({ account, importSourceId: 'src-1' });

      expect(eventService.createEvent.calledOnce).toBe(true);
      const params = eventService.createEvent.firstCall.args[1] as Record<string, unknown>;
      const schedule = (params.schedules as Array<Record<string, unknown>>)[0];
      // 2026-04-22 is PDT — same UTC instant rendered in LA carries -07:00.
      expect(schedule.start).toMatch(/-07:00$|-08:00$/);
    });

    it('falls all the way to UTC when no WR-TIMEZONE is present and TZID is unrecognized', async () => {
      const vevent = makeVEvent({
        uid: 'no-fallback@example.test',
        start: makeDtz('2026-04-22T10:00:00Z', 'Bogus/UnknownZone'),
        end: makeDtz('2026-04-22T11:00:00Z', 'Bogus/UnknownZone'),
      });
      setupWithVcalendar(vevent, null);

      eventService.createEvent.callsFake(async () => ({ id: 'evt-x' } as never));

      await service.syncSource({ account, importSourceId: 'src-1' });

      expect(eventService.createEvent.calledOnce).toBe(true);
      const params = eventService.createEvent.firstCall.args[1] as Record<string, unknown>;
      const schedule = (params.schedules as Array<Record<string, unknown>>)[0];
      expect(schedule.start).toMatch(/Z$|\+00:00$/);
    });
  });

  // --------------------------------------------------------------------------
  // Transaction rollback
  // --------------------------------------------------------------------------

  describe('transaction rollback', () => {
    it('rolls back event writes on mid-run failure and records a separate-tx ImportRun', async () => {
      const vevents: VEvent[] = [];
      for (let i = 0; i < 5; i++) {
        vevents.push(makeVEvent({ uid: `uid-${i}@example.test` }));
      }

      const src = makeSourceEntity();
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR...'),
        contentHash: 'HASH-CHANGED',
        etag: undefined,
        bytesReceived: 1,
      });
      sandbox.stub(EventImportOriginEntity, 'findAll').resolves([] as unknown as EventImportOriginEntity[]);

      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => {
          const out: Record<string, VEvent> = {};
          vevents.forEach((v, i) => { out[`v-${i}`] = v; });
          return out as never;
        },
      });

      eventService.createEvent
        .onCall(0).resolves({ id: 'evt-0' } as never)
        .onCall(1).resolves({ id: 'evt-1' } as never)
        .onCall(2).resolves({ id: 'evt-2' } as never)
        .onCall(3).resolves({ id: 'evt-3' } as never)
        .onCall(4).rejects(new Error('write failure on fifth'));

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.outcome).toBe('parse_error');
      expect(result.eventsCreated).toBe(0);
      expect(result.errorMessage).toBe('IMPORT_INTERNAL_ERROR');
      expect((ImportRunEntity.create as sinon.SinonStub).calledOnce).toBe(true);
    });

    it('does not leak raw error message (e.g. DB connection string) to ImportRun.error_message', async () => {
      const leakyDbUrl = 'postgresql://admin:s3cret@db.internal:5432/pavillion_prod';
      const leakyMessage = `connection failed: could not connect to ${leakyDbUrl}`;

      const vevent = makeVEvent({ uid: 'leaky@example.test' });

      const src = makeSourceEntity();
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR...'),
        contentHash: 'HASH-CHANGED',
        etag: undefined,
        bytesReceived: 1,
      });
      sandbox.stub(EventImportOriginEntity, 'findAll').resolves([] as unknown as EventImportOriginEntity[]);

      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => ({ 'v-0': vevent } as never),
      });

      eventService.createEvent.rejects(new Error(leakyMessage));

      const result = await service.syncSource({ account, importSourceId: 'src-1' });

      expect(result.errorMessage).toBe('IMPORT_INTERNAL_ERROR');
      expect(result.errorMessage).not.toContain(leakyDbUrl);
      expect(result.errorMessage).not.toContain('s3cret');

      const createStub = ImportRunEntity.create as sinon.SinonStub;
      expect(createStub.calledOnce).toBe(true);
      const persistedArgs = createStub.firstCall.args[0] as { error_message: string | null };
      expect(persistedArgs.error_message).toBe('IMPORT_INTERNAL_ERROR');
      expect(persistedArgs.error_message).not.toContain(leakyDbUrl);
      expect(persistedArgs.error_message).not.toContain('s3cret');
    });
  });

  // --------------------------------------------------------------------------
  // Idempotency
  // --------------------------------------------------------------------------

  describe('idempotency', () => {
    it('second run with the same content hash is a no-op', async () => {
      const src = makeSourceEntity({ content_hash: 'HASH-1' });
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR'),
        contentHash: 'HASH-1', // same as stored
        etag: undefined,
        bytesReceived: 1,
      });

      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('no_changes');
      expect(eventService.createEvent.called).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // processIcsBuffer direct entry (pv-84da.1.2)
  // --------------------------------------------------------------------------

  describe('processIcsBuffer', () => {
    // The extraction target: pipeline steps 5–12 driven directly from an
    // in-memory buffer, bypassing the fetch phase. This is the entry point the
    // file-upload path (pv-84da.1.4) will reuse.

    function makeProcessService(vevents: VEvent[], existingOrigins: EventImportOriginEntity[] = []): SyncService {
      sandbox.stub(EventImportOriginEntity, 'findAll').resolves(
        existingOrigins as unknown as EventImportOriginEntity[],
      );
      return new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => {
          const out: Record<string, VEvent> = {};
          vevents.forEach((v, i) => { out[`v-${i}`] = v; });
          return out as never;
        },
      });
    }

    it('parses the buffer and creates events, recording a success run', async () => {
      const src = makeSourceEntity();
      const veventA = makeVEvent({ uid: 'buf-a@example.test' });
      const veventB = makeVEvent({ uid: 'buf-b@example.test' });
      const svc = makeProcessService([veventA, veventB]);
      eventService.createEvent.callsFake(async () => ({ id: 'evt-buf' } as never));

      const startedAt = new Date('2026-04-22T10:00:00Z');
      const result = await svc.processIcsBuffer(
        Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR'),
        src,
        { dedupScope: 'source', account, startedAt },
      );

      expect(result.outcome).toBe('success');
      expect(result.eventsCreated).toBe(2);
      expect(result.startedAt.getTime()).toBe(startedAt.getTime());
      expect(eventService.createEvent.callCount).toBe(2);
      for (const call of eventService.createEvent.getCalls()) {
        expect(call.args[2]).toEqual({ source: 'import' });
      }
    });

    it('runs the prepare phase with no transaction open and the write phase inside one', async () => {
      const src = makeSourceEntity();
      const svc = makeProcessService([makeVEvent({ uid: 'phase@example.test' })]);
      eventService.createEvent.callsFake(async () => ({ id: 'evt-phase' } as never));
      const log: string[] = [];
      let open = 0;
      (db.transaction as sinon.SinonStub).callsFake(async (fn: (tx: unknown) => unknown) => {
        open++;
        log.push('transaction opened');
        try {
          return await fn({ LEVEL: 'test' });
        }
        finally {
          open--;
        }
      });
      const openDuringRead: number[] = [];
      (EventImportOriginEntity.findAll as sinon.SinonStub).callsFake(async () => {
        openDuringRead.push(open);
        return [];
      });
      const openDuringWrite: number[] = [];
      eventService.createEvent.callsFake(async () => {
        openDuringWrite.push(open);
        return { id: 'evt-phase' } as never;
      });

      await svc.processIcsBuffer(
        Buffer.from('BEGIN:VCALENDAR'),
        src,
        { dedupScope: 'source', account, startedAt: new Date('2026-04-22T10:00:00Z') },
      );

      expect(openDuringRead).toEqual([0]);
      expect(openDuringWrite).toEqual([1]);
    });

    it('prepareIcs opens no transaction and writes nothing', async () => {
      const svc = makeProcessService([makeVEvent({ uid: 'prep@example.test' })]);

      const prepared = await svc.prepareIcs(
        Buffer.from('BEGIN:VCALENDAR'),
        { importSourceId: 'src-1', calendarId: 'cal-1' },
        { dedupScope: 'source', account },
      );

      expect(prepared.kind).toBe('ready');
      if (prepared.kind === 'ready') {
        expect(prepared.items.map(i => i.decision)).toEqual(['create']);
      }
      expect((db.transaction as sinon.SinonStub).called).toBe(false);
      expect(eventService.createEvent.called).toBe(false);
    });

    it('applies fetchBookkeeping onto the source only inside the successful transaction', async () => {
      const src = makeSourceEntity({ etag: 'W/"old"', content_hash: 'OLD-HASH' });
      const svc = makeProcessService([makeVEvent({ uid: 'buf-c@example.test' })]);
      eventService.createEvent.callsFake(async () => ({ id: 'evt-buf-c' } as never));

      const result = await svc.processIcsBuffer(
        Buffer.from('BEGIN:VCALENDAR'),
        src,
        {
          dedupScope: 'source',
          account,
          startedAt: new Date('2026-04-22T10:00:00Z'),
          fetchBookkeeping: { etag: 'W/"new"', contentHash: 'NEW-HASH' },
        },
      );

      expect(result.outcome).toBe('success');
      expect(src.etag).toBe('W/"new"');
      expect(src.content_hash).toBe('NEW-HASH');
      expect(src.last_status).toBe('ok');
      expect((src.save as sinon.SinonStub).called).toBe(true);
    });

    it('records parse_error without clobbering etag/content_hash when parsing throws', async () => {
      const src = makeSourceEntity({ etag: 'W/"keep"', content_hash: 'KEEP-HASH' });
      const svc = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => { throw new Error('malformed calendar'); },
      });

      const result = await svc.processIcsBuffer(
        Buffer.from('junk'),
        src,
        {
          dedupScope: 'source',
          account,
          startedAt: new Date('2026-04-22T10:00:00Z'),
          fetchBookkeeping: { etag: 'W/"new"', contentHash: 'NEW-HASH' },
        },
      );

      expect(result.outcome).toBe('parse_error');
      expect(src.last_status).toBe('parse_error');
      // Parse failed before the transaction — the stored etag/content_hash
      // survive so the next conditional GET stays valid.
      expect(src.etag).toBe('W/"keep"');
      expect(src.content_hash).toBe('KEEP-HASH');
    });

    it('enlists event writes in a caller-supplied transaction and never opens its own', async () => {
      // runTransactional has two branches: open a dedicated db.transaction
      // (URL-sync path, no tx) or reuse the caller's tx (file-upload path,
      // pv-84da.1.4). This exercises the caller-supplied branch: the tx must
      // thread through to the event write, the origin upsert, and the source
      // bookkeeping save, while db.transaction is never called.
      const src = makeSourceEntity();
      const svc = makeProcessService([makeVEvent({ uid: 'buf-tx@example.test' })]);
      eventService.createEvent.callsFake(async () => ({ id: 'evt-buf-tx' } as never));

      const callerTx = { LEVEL: 'caller-tx' } as unknown as Transaction;
      const dbTxStub = db.transaction as sinon.SinonStub;

      const result = await svc.processIcsBuffer(
        Buffer.from('BEGIN:VCALENDAR'),
        src,
        { dedupScope: 'source', account, startedAt: new Date('2026-04-22T10:00:00Z') },
        callerTx,
      );

      // Behavior: the run still succeeds and creates the event.
      expect(result.outcome).toBe('success');
      expect(result.eventsCreated).toBe(1);

      // The caller owns the transaction — the orchestrator must NOT open one.
      expect(dbTxStub.called).toBe(false);

      // The caller's tx flows through to every write in the transactional body.
      expect(eventService.createEvent.calledOnce).toBe(true);
      // createEvent(account, params, { source: 'import' }, tx) — tx is arg 3.
      expect(eventService.createEvent.firstCall.args[3]).toBe(callerTx);
      const upsertOptions = originUpsertStub.firstCall.args[1] as Record<string, unknown>;
      expect(upsertOptions.transaction).toBe(callerTx);
      const saveArgs = (src.save as sinon.SinonStub).firstCall.args[0];
      expect(saveArgs).toMatchObject({ transaction: callerTx });
    });

    it('throws ImportSourceFileTooManyEventsError when the VEVENT count exceeds maxEvents, before any write', async () => {
      // DoS bound (pv-84da fix round item 2): the ceiling is enforced after
      // extraction but BEFORE the create loop / transaction, so nothing is
      // written and — on the file path — the caller's transaction rolls back.
      const src = makeSourceEntity();
      const svc = makeProcessService([
        makeVEvent({ uid: 'cap-a@example.test' }),
        makeVEvent({ uid: 'cap-b@example.test' }),
      ]);

      await expect(
        svc.processIcsBuffer(
          Buffer.from('BEGIN:VCALENDAR'),
          src,
          { dedupScope: 'calendar', account, startedAt: new Date('2026-04-22T10:00:00Z'), maxEvents: 1 },
        ),
      ).rejects.toBeInstanceOf(ImportSourceFileTooManyEventsError);

      // The throw is BEFORE the create loop and the transaction: no event write,
      // and the orchestrator never opened a transaction.
      expect(eventService.createEvent.called).toBe(false);
      expect((db.transaction as sinon.SinonStub).called).toBe(false);
    });

    it('does not enforce maxEvents when the count is within the ceiling', async () => {
      const src = makeSourceEntity();
      const svc = makeProcessService([makeVEvent({ uid: 'cap-ok@example.test' })]);
      eventService.createEvent.callsFake(async () => ({ id: 'evt-cap-ok' } as never));

      const result = await svc.processIcsBuffer(
        Buffer.from('BEGIN:VCALENDAR'),
        src,
        { dedupScope: 'source', account, startedAt: new Date('2026-04-22T10:00:00Z'), maxEvents: 10 },
      );

      expect(result.outcome).toBe('success');
      expect(result.eventsCreated).toBe(1);
    });

    it('skips the standalone status save on a caller-tx parse error (item 4)', async () => {
      // On the file-upload path the source row is created inside the caller's
      // still-uncommitted transaction. A standalone save() on a parse failure
      // would match zero visible rows (silently lost) — so when a tx is
      // supplied, updateSourceOnFetchFailure mutates the entity but skips the
      // write. The enclosing transaction rolls the row back anyway.
      const src = makeSourceEntity({ etag: 'W/"keep"', content_hash: 'KEEP-HASH' });
      const svc = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => { throw new Error('malformed calendar'); },
      });

      const callerTx = { LEVEL: 'caller-tx' } as unknown as Transaction;
      const result = await svc.processIcsBuffer(
        Buffer.from('junk'),
        src,
        { dedupScope: 'calendar', account, startedAt: new Date('2026-04-22T10:00:00Z') },
        callerTx,
      );

      expect(result.outcome).toBe('parse_error');
      // In-memory bookkeeping still reflects the failure...
      expect(src.last_status).toBe('parse_error');
      // ...but no standalone write was issued against the doomed row.
      expect((src.save as sinon.SinonStub).called).toBe(false);
    });

    // ------------------------------------------------------------------------
    // Domain-event dispatch tally (eventsDispatchIncomplete)
    // ------------------------------------------------------------------------
    describe('dispatch tally', () => {
      let bus: EventEmitter;
      let settledSpy: sinon.SinonSpy;

      /**
       * Replace the passthrough db.transaction stub with one whose sentinel tx
       * supports afterCommit, running the hooks once the callback resolves —
       * a commit. A callback that throws never runs them — a rollback.
       */
      function useCommittingTransaction(): void {
        (db.transaction as sinon.SinonStub).callsFake(async (fn: (tx: unknown) => unknown) => {
          const hooks: Array<() => void> = [];
          const tx = { LEVEL: 'test', afterCommit: (hook: () => void) => { hooks.push(hook); } };
          const out = await fn(tx);
          hooks.forEach((hook) => hook());
          return out;
        });
      }

      /** Each created event emits eventCreated through emitAfterTx on the run's tx. */
      function emitOnCreate(): void {
        eventService.createEvent.callsFake(async (_account, params, _opts, tx) => {
          emitAfterTx(bus, 'eventCreated', { uid: (params as { id?: string }).id }, tx);
          return { id: 'evt-dispatch' } as never;
        });
      }

      beforeEach(() => {
        bus = new EventEmitter();
        settledSpy = sandbox.spy(DispatchTally.prototype, 'settled');
        useCommittingTransaction();
      });

      it('dispatchSettleMs is the configured pool acquire timeout plus 15 seconds', () => {
        expect(dispatchSettleMs()).toBe(config.get<number>('database.pool.acquire') + 15_000);
      });

      describe('with an unusual configured acquire timeout', () => {
        const SETTLE_CAP_MS = 5 * 60_000;
        const DEFAULT_ACQUIRE_MS = 30_000;

        function stubAcquire(value: unknown): void {
          const realGet = config.get.bind(config);
          sandbox.stub(config, 'get').callsFake(((key: string) => (
            key === 'database.pool.acquire' ? value : realGet(key)
          )) as never);
        }

        it('coerces a numeric string instead of concatenating it', () => {
          stubAcquire('30000');
          expect(dispatchSettleMs()).toBe(45_000);
        });

        it.each([['NaN', NaN], ['Infinity', Infinity], ['non-numeric string', 'abc'], ['undefined', undefined]])(
          'falls back to the default acquire timeout for %s',
          (_label, value) => {
            stubAcquire(value);
            expect(dispatchSettleMs()).toBe(DEFAULT_ACQUIRE_MS + 15_000);
          },
        );

        it('lets a negative acquire shorten the bound, never below zero', () => {
          stubAcquire(-14_800);
          expect(dispatchSettleMs()).toBe(200);
          sandbox.restore();
          stubAcquire(-60_000);
          expect(dispatchSettleMs()).toBe(0);
        });

        it('caps the bound below the setTimeout maximum', () => {
          stubAcquire(2 ** 31);
          expect(dispatchSettleMs()).toBe(SETTLE_CAP_MS);
        });

        it('leaves a value just under the cap unchanged', () => {
          stubAcquire(SETTLE_CAP_MS - 15_000);
          expect(dispatchSettleMs()).toBe(SETTLE_CAP_MS);
        });
      });

      it('counts emissions whose listener failed after its own transaction commits', async () => {
        const src = makeSourceEntity();
        const svc = makeProcessService([
          makeVEvent({ uid: 'dispatch-a@example.test' }),
          makeVEvent({ uid: 'dispatch-b@example.test' }),
        ]);
        emitOnCreate();
        let calls = 0;
        bus.on('eventCreated', async () => (++calls === 1 ? 'failed' : 'completed'));

        const result = await svc.processIcsBuffer(
          Buffer.from('BEGIN:VCALENDAR'),
          src,
          { dedupScope: 'source', account, startedAt: new Date('2026-04-22T10:00:00Z') },
        );

        expect(result.outcome).toBe('success');
        expect(result.eventsCreated).toBe(2);
        expect(calls).toBe(2);
        expect(result.eventsDispatchIncomplete).toBe(1);
        expect(settledSpy.calledOnce).toBe(true);
        expect(settledSpy.firstCall.args[0]).toBe(dispatchSettleMs());
        expect(settledSpy.firstCall.args[1]).toEqual({
          importSourceId: expect.any(String),
          calendarId: expect.any(String),
        });
      });

      it('records the run before waiting on dispatch', async () => {
        const src = makeSourceEntity();
        const svc = makeProcessService([makeVEvent({ uid: 'dispatch-order@example.test' })]);
        emitOnCreate();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        bus.on('eventCreated', async () => { await gate; });
        const createStub = ImportRunEntity.create as sinon.SinonStub;

        let done = false;
        const pending = svc.processIcsBuffer(
          Buffer.from('BEGIN:VCALENDAR'),
          src,
          { dedupScope: 'source', account, startedAt: new Date('2026-04-22T10:00:00Z') },
        ).then((r) => { done = true; return r; });

        for (let i = 0; i < 100 && !settledSpy.called; i++) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(settledSpy.called).toBe(true);
        expect(createStub.calledOnce).toBe(true);
        expect(createStub.calledBefore(settledSpy)).toBe(true);
        expect(done).toBe(false);

        release();
        const result = await pending;

        expect(result.outcome).toBe('success');
        expect(result.eventsDispatchIncomplete).toBe(0);
        expect((ImportRunEntity.findAll as sinon.SinonStub).called).toBe(true);
      });

      it('waits for the listeners to settle before returning', async () => {
        const src = makeSourceEntity();
        const svc = makeProcessService([makeVEvent({ uid: 'dispatch-wait@example.test' })]);
        emitOnCreate();
        let listenerSettled = false;
        bus.on('eventCreated', async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          listenerSettled = true;
        });

        const result = await svc.processIcsBuffer(
          Buffer.from('BEGIN:VCALENDAR'),
          src,
          { dedupScope: 'source', account, startedAt: new Date('2026-04-22T10:00:00Z') },
        );

        expect(listenerSettled).toBe(true);
        expect(result.eventsDispatchIncomplete).toBe(0);
      });

      it('returns 0 and leaves the tally to the caller when the caller owns the transaction', async () => {
        const src = makeSourceEntity();
        const svc = makeProcessService([makeVEvent({ uid: 'dispatch-caller@example.test' })]);
        emitOnCreate();
        bus.on('eventCreated', async () => 'failed');
        const callerTx = { LEVEL: 'caller-tx', afterCommit: sinon.stub() } as unknown as Transaction;

        const result = await svc.processIcsBuffer(
          Buffer.from('BEGIN:VCALENDAR'),
          src,
          { dedupScope: 'calendar', account, startedAt: new Date('2026-04-22T10:00:00Z') },
          callerTx,
        );

        expect(result.outcome).toBe('success');
        expect(result.eventsDispatchIncomplete).toBe(0);
        expect(settledSpy.called).toBe(false);
        // The emission was tallied on the caller's tx, which the caller awaits.
        expect((callerTx.afterCommit as sinon.SinonStub).calledOnce).toBe(true);
      });

      it('never waits on a rolled-back run', async () => {
        const src = makeSourceEntity();
        const svc = makeProcessService([
          makeVEvent({ uid: 'dispatch-ok@example.test' }),
          makeVEvent({ uid: 'dispatch-fail@example.test' }),
        ]);
        eventService.createEvent
          .onCall(0).callsFake(async (_account, _params, _opts, tx) => {
            emitAfterTx(bus, 'eventCreated', {}, tx);
            return { id: 'evt-0' } as never;
          })
          .onCall(1).rejects(new Error('write failure'));

        const result = await svc.processIcsBuffer(
          Buffer.from('BEGIN:VCALENDAR'),
          src,
          { dedupScope: 'source', account, startedAt: new Date('2026-04-22T10:00:00Z') },
        );

        expect(result.outcome).toBe('parse_error');
        expect(result.eventsDispatchIncomplete).toBe(0);
        expect(settledSpy.called).toBe(false);
      });

      it('reports 0 on a run that fails to parse', async () => {
        const src = makeSourceEntity();
        const svc = new SyncService({
          eventService: eventService as unknown as EventService,
          calendarService: calendarService as unknown as CalendarService,
          fetcher: fetcher as unknown as Fetcher,
          rateLimiter,
          parseICS: () => { throw new Error('malformed calendar'); },
        });

        const result = await svc.processIcsBuffer(
          Buffer.from('junk'),
          src,
          { dedupScope: 'source', account, startedAt: new Date('2026-04-22T10:00:00Z') },
        );

        expect(result.outcome).toBe('parse_error');
        expect(result.eventsDispatchIncomplete).toBe(0);
        expect(settledSpy.called).toBe(false);
      });
    });

    // ------------------------------------------------------------------------
    // Calendar-wide dedup (dedupScope: 'calendar') — pv-84da.1.3
    // ------------------------------------------------------------------------
    describe('calendar-wide dedup', () => {
      const UPLOAD_SRC_ID = 'file-upload-src';

      // The uploading source is always a file source on this path.
      function makeUploadSource(): ImportSourceEntity {
        return makeSourceEntity({
          id: UPLOAD_SRC_ID,
          source_type: 'file',
          url: null,
          original_filename: 'export.ics',
        });
      }

      // A calendar-wide origin row, tagged with its owning source's type + url
      // via the eager-joined ImportSourceEntity the orchestrator reads.
      function makeCalendarOrigin(fields: {
        event_id: string;
        external_uid: string;
        import_source_id: string;
        ownerType: 'file' | 'url';
        ownerUrl?: string | null;
        locally_edited?: boolean;
        source_fingerprint?: string | null;
        id?: string;
        created_at?: Date;
      }): EventImportOriginEntity {
        return makeOriginEntity({
          ...(fields.id ? { id: fields.id } : {}),
          ...(fields.created_at ? { created_at: fields.created_at } : {}),
          event_id: fields.event_id,
          external_uid: fields.external_uid,
          import_source_id: fields.import_source_id,
          locally_edited: fields.locally_edited ?? false,
          source_fingerprint: fields.source_fingerprint ?? null,
          importSource: {
            id: fields.import_source_id,
            source_type: fields.ownerType,
            url: fields.ownerUrl ?? null,
          },
        } as unknown as Partial<EventImportOriginEntity>);
      }

      function runCalendar(svc: SyncService, src: ImportSourceEntity) {
        return svc.processIcsBuffer(
          Buffer.from('BEGIN:VCALENDAR'),
          src,
          { dedupScope: 'calendar', account, startedAt: new Date('2026-04-22T10:00:00Z') },
        );
      }

      it('bulk-loads calendar-wide origins joined through import_source.calendar_id', async () => {
        const src = makeUploadSource();
        const svc = makeProcessService([makeVEvent({ uid: 'cal-new@example.test' })]);
        eventService.createEvent.callsFake(async () => ({ id: 'evt-new' } as never));

        await runCalendar(svc, src);

        const findAllStub = EventImportOriginEntity.findAll as sinon.SinonStub;
        expect(findAllStub.calledOnce).toBe(true);
        const args = findAllStub.firstCall.args[0] as Record<string, unknown>;
        // Calendar scope filters via the required INNER JOIN on the owning
        // source, NOT a top-level import_source_id where clause.
        expect(args.where).toBeUndefined();
        const include = args.include as Array<Record<string, unknown>>;
        expect(include).toEqual(expect.arrayContaining([
          expect.objectContaining({ model: EventEntity }),
          expect.objectContaining({
            model: ImportSourceEntity,
            required: true,
            where: { calendar_id: src.calendar_id },
          }),
        ]));
      });

      it('rule: new UID → creates event + stamps origin on the uploading source', async () => {
        const src = makeUploadSource();
        const svc = makeProcessService([makeVEvent({ uid: 'cal-new@example.test' })], []);
        eventService.createEvent.callsFake(async () => ({ id: 'evt-new' } as never));

        const result = await runCalendar(svc, src);

        expect(result.eventsCreated).toBe(1);
        expect(result.eventsUpdated).toBe(0);
        expect(result.eventsSkippedSyncManaged).toBe(0);
        expect(result.eventsPreservedLocalEdits).toBe(0);
        expect(eventService.createEvent.calledOnce).toBe(true);
        // Origin stamped onto the uploading source.
        expect(originUpsertStub.calledOnce).toBe(true);
        const values = originUpsertStub.firstCall.args[0] as Record<string, unknown>;
        expect(values.import_source_id).toBe(UPLOAD_SRC_ID);
        expect(result.duplicateOriginsSkipped).toBe(0);
      });

      it('rule: file-source-owned → updates event and re-points origin to the uploading source', async () => {
        const src = makeUploadSource();
        // Owned by a DIFFERENT file source on the same calendar.
        const existing = makeCalendarOrigin({
          event_id: 'evt-file-owned',
          external_uid: 'cal-file@example.test',
          import_source_id: 'other-file-src',
          ownerType: 'file',
        });
        const svc = makeProcessService(
          [makeVEvent({ uid: 'cal-file@example.test' })],
          [existing],
        );
        eventService.updateEvent.resolves({ id: 'evt-file-owned' } as never);

        const result = await runCalendar(svc, src);

        expect(result.eventsUpdated).toBe(1);
        expect(result.eventsCreated).toBe(0);
        expect(eventService.updateEvent.calledOnce).toBe(true);
        // Update targets the matched event.
        expect(eventService.updateEvent.firstCall.args[1]).toBe('evt-file-owned');
        // Re-point: the origin upsert rewrites import_source_id to the uploader.
        expect(originUpsertStub.calledOnce).toBe(true);
        const values = originUpsertStub.firstCall.args[0] as Record<string, unknown>;
        expect(values.event_id).toBe('evt-file-owned');
        expect(values.import_source_id).toBe(UPLOAD_SRC_ID);
      });

      it('rule: file-owned with a matching fingerprint → no updateEvent, origin re-pointed, counted unchanged', async () => {
        const src = makeUploadSource();
        const vevent = makeVEvent({ uid: 'cal-same@example.test' });
        const fingerprint = importFingerprint(
          mapVEvent({ vevent, calendarPrimaryLanguage: 'en' }),
        );
        const existing = makeCalendarOrigin({
          event_id: 'evt-same',
          external_uid: 'cal-same@example.test',
          import_source_id: 'other-file-src',
          ownerType: 'file',
          source_fingerprint: fingerprint,
        });
        const svc = makeProcessService([vevent], [existing]);

        const result = await runCalendar(svc, src);

        expect(result.eventsUnchanged).toBe(1);
        expect(result.eventsUpdated).toBe(0);
        expect(result.eventsCreated).toBe(0);
        expect(eventService.updateEvent.called).toBe(false);
        expect(originUpsertStub.calledOnce).toBe(true);
        const values = originUpsertStub.firstCall.args[0] as Record<string, unknown>;
        expect(values.event_id).toBe('evt-same');
        expect(values.import_source_id).toBe(UPLOAD_SRC_ID);
        expect(values.source_fingerprint).toBe(fingerprint);
      });

      it.each([
        ['a different', 'not-the-fingerprint'],
        ['a null', null],
      ])('rule: file-owned with %s fingerprint → updates the event and stores the new fingerprint', async (_label, stored) => {
        const src = makeUploadSource();
        const vevent = makeVEvent({ uid: 'cal-diff@example.test' });
        const existing = makeCalendarOrigin({
          event_id: 'evt-diff',
          external_uid: 'cal-diff@example.test',
          import_source_id: 'other-file-src',
          ownerType: 'file',
          source_fingerprint: stored,
        });
        const svc = makeProcessService([vevent], [existing]);
        eventService.updateEvent.resolves({ id: 'evt-diff' } as never);

        const result = await runCalendar(svc, src);

        expect(result.eventsUpdated).toBe(1);
        expect(result.eventsUnchanged).toBe(0);
        expect(eventService.updateEvent.calledOnce).toBe(true);
        const values = originUpsertStub.firstCall.args[0] as Record<string, unknown>;
        expect(values.source_fingerprint).toBe(
          importFingerprint(mapVEvent({ vevent, calendarPrimaryLanguage: 'en' })),
        );
      });

      it('rule: URL-sync-owned → skips untouched and reports the owning source URL', async () => {
        const src = makeUploadSource();
        const existing = makeCalendarOrigin({
          event_id: 'evt-sync-owned',
          external_uid: 'cal-sync@example.test',
          import_source_id: 'url-sync-src',
          ownerType: 'url',
          ownerUrl: 'https://feeds.example.test/city.ics',
        });
        const svc = makeProcessService(
          [makeVEvent({ uid: 'cal-sync@example.test' })],
          [existing],
        );

        const result = await runCalendar(svc, src);

        expect(result.eventsSkippedSyncManaged).toBe(1);
        expect(result.eventsCreated).toBe(0);
        expect(result.eventsUpdated).toBe(0);
        // The sync-owned event + origin are left completely untouched.
        expect(eventService.updateEvent.called).toBe(false);
        expect(eventService.createEvent.called).toBe(false);
        expect(originUpsertStub.called).toBe(false);
        expect((existing.save as sinon.SinonStub).called).toBe(false);
        // Owning source URL surfaced in the run detail.
        expect(result.skippedSyncManagedDetails).toEqual([
          { externalUid: 'cal-sync@example.test', sourceUrl: 'https://feeds.example.test/city.ics' },
        ]);
      });

      it('rule: locally_edited match → preserves the edit, skips content update', async () => {
        const src = makeUploadSource();
        // A file-owned match that would otherwise update — locally_edited wins.
        const existing = makeCalendarOrigin({
          event_id: 'evt-edited',
          external_uid: 'cal-edited@example.test',
          import_source_id: 'other-file-src',
          ownerType: 'file',
          locally_edited: true,
        });
        const svc = makeProcessService(
          [makeVEvent({ uid: 'cal-edited@example.test' })],
          [existing],
        );

        const result = await runCalendar(svc, src);

        expect(result.eventsPreservedLocalEdits).toBe(1);
        expect(result.eventsUpdated).toBe(0);
        expect(result.eventsSkippedSyncManaged).toBe(0);
        expect(eventService.updateEvent.called).toBe(false);
        expect(eventService.createEvent.called).toBe(false);
        // Preserved means untouched: no origin write at all.
        expect(originUpsertStub.called).toBe(false);
        expect((existing.save as sinon.SinonStub).called).toBe(false);
      });

      it('prefers the uploading source\'s own origin on a key collision (no unique-index clash on re-point)', async () => {
        const src = makeUploadSource();
        // Two origins share (uid, recurrence): one already owned by the
        // uploading source, one owned by another file source. The map must
        // keep the uploader's own row so the re-point is a self-update and
        // never collides with the (import_source_id, uid, recurrence) index.
        const ownRow = makeCalendarOrigin({
          event_id: 'evt-own',
          external_uid: 'cal-dup@example.test',
          import_source_id: UPLOAD_SRC_ID,
          ownerType: 'file',
        });
        const foreignRow = makeCalendarOrigin({
          event_id: 'evt-foreign',
          external_uid: 'cal-dup@example.test',
          import_source_id: 'other-file-src',
          ownerType: 'file',
        });
        // Foreign row listed first so a naive last-write-wins map would pick it.
        const svc = makeProcessService(
          [makeVEvent({ uid: 'cal-dup@example.test' })],
          [foreignRow, ownRow],
        );
        eventService.updateEvent.resolves({ id: 'evt-own' } as never);

        const result = await runCalendar(svc, src);

        expect(result.eventsUpdated).toBe(1);
        // The uploader's own event is the one updated — not the foreign row's.
        expect(eventService.updateEvent.firstCall.args[1]).toBe('evt-own');
        expect(result.duplicateOriginsSkipped).toBe(0);
      });

      describe('two non-uploading sources sharing a key', () => {
        const uid = 'cal-foreign-dup@example.test';
        const older = () => makeCalendarOrigin({
          id: 'id-b', event_id: 'evt-older', external_uid: uid,
          import_source_id: 'foreign-a', ownerType: 'file',
          created_at: new Date('2026-01-01T00:00:00Z'),
        });
        const newer = () => makeCalendarOrigin({
          id: 'id-a', event_id: 'evt-newer', external_uid: uid,
          import_source_id: 'foreign-b', ownerType: 'file',
          created_at: new Date('2026-02-01T00:00:00Z'),
        });

        for (const [label, order] of [['newer first', 'nf'], ['older first', 'of']] as const) {
          it(`keeps the earliest-created row and counts the loser (${label})`, async () => {
            const src = makeUploadSource();
            const rows = order === 'nf' ? [newer(), older()] : [older(), newer()];
            const svc = makeProcessService([makeVEvent({ uid })], rows);
            eventService.updateEvent.resolves({ id: 'evt-older' } as never);

            const result = await runCalendar(svc, src);

            expect(eventService.updateEvent.firstCall.args[1]).toBe('evt-older');
            expect(result.duplicateOriginsSkipped).toBe(1);
          });
        }

        for (const [label, order] of [['larger id first', 'lf'], ['smaller id first', 'sf']] as const) {
          it(`breaks a created_at tie by smaller id (${label})`, async () => {
            const src = makeUploadSource();
            const at = new Date('2026-01-01T00:00:00Z');
            const small = makeCalendarOrigin({
              id: 'id-1', event_id: 'evt-small', external_uid: uid,
              import_source_id: 'foreign-a', ownerType: 'file', created_at: at,
            });
            const large = makeCalendarOrigin({
              id: 'id-2', event_id: 'evt-large', external_uid: uid,
              import_source_id: 'foreign-b', ownerType: 'file', created_at: at,
            });
            const svc = makeProcessService(
              [makeVEvent({ uid })],
              order === 'lf' ? [large, small] : [small, large],
            );
            eventService.updateEvent.resolves({ id: 'evt-small' } as never);

            const result = await runCalendar(svc, src);

            expect(eventService.updateEvent.firstCall.args[1]).toBe('evt-small');
            expect(result.duplicateOriginsSkipped).toBe(1);
          });
        }

        it('does not count a collision on a uid the upload does not contain', async () => {
          const src = makeUploadSource();
          const svc = makeProcessService(
            [makeVEvent({ uid: 'cal-other@example.test' })],
            [newer(), older()],
          );
          eventService.createEvent.callsFake(async () => ({ id: 'evt-new' } as never));

          const result = await runCalendar(svc, src);

          expect(result.duplicateOriginsSkipped).toBe(0);
        });
      });

      it('records a success run without counting disappeared events for other calendar sources', async () => {
        const src = makeUploadSource();
        // A calendar origin the upload does NOT mention — must not be flagged
        // as disappeared (file upload is a partial snapshot).
        const untouched = makeCalendarOrigin({
          event_id: 'evt-untouched',
          external_uid: 'cal-absent@example.test',
          import_source_id: 'url-sync-src',
          ownerType: 'url',
          ownerUrl: 'https://feeds.example.test/other.ics',
        });
        const svc = makeProcessService(
          [makeVEvent({ uid: 'cal-new@example.test' })],
          [untouched],
        );
        eventService.createEvent.callsFake(async () => ({ id: 'evt-new' } as never));

        const result = await runCalendar(svc, src);

        expect(result.outcome).toBe('success');
        expect(result.eventsCreated).toBe(1);
        expect(result.eventsDisappeared).toBe(0);
      });
    });
  });

  // --------------------------------------------------------------------------
  // Image phase
  // --------------------------------------------------------------------------

  describe('image phase', () => {
    const IMAGE_A = 'https://img.example.test/a.png?token=SECRET';
    const BUFFER = Buffer.from('BEGIN:VCALENDAR');

    let uploadFile: sinon.SinonStub;
    let mediaInterface: MediaInterface;

    function imageEvent(uid: string, url: string | null): VEvent {
      return makeVEvent({ uid, ...(url ? { image: url } : {}) } as Partial<VEvent>);
    }

    function okImage(overrides: Record<string, unknown> = {}) {
      return {
        outcome: 'ok' as const,
        httpStatus: 200,
        body: Buffer.from('png-bytes'),
        contentHash: 'h',
        bytesReceived: 9,
        contentType: 'image/png',
        ...overrides,
      };
    }

    function makeImageService(
      vevents: VEvent[],
      options: { origins?: EventImportOriginEntity[]; withMedia?: boolean } = {},
    ): SyncService {
      sandbox.stub(EventImportOriginEntity, 'findAll').resolves(
        (options.origins ?? []) as unknown as EventImportOriginEntity[],
      );
      return new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        mediaInterface: options.withMedia === false ? undefined : mediaInterface,
        parseICS: () => {
          const out: Record<string, VEvent> = {};
          vevents.forEach((v, i) => { out[`v-${i}`] = v; });
          return out as never;
        },
      });
    }

    function run(svc: SyncService, dedupScope: 'source' | 'calendar' = 'source') {
      return svc.processIcsBuffer(
        BUFFER,
        makeSourceEntity(),
        { dedupScope, account, startedAt: new Date('2026-04-22T10:00:00Z') },
      );
    }

    function fileOwnedOrigin(uid: string): EventImportOriginEntity {
      return makeOriginEntity({
        external_uid: uid,
        event_id: `evt-${uid}`,
        source_fingerprint: 'stale',
        importSource: { source_type: 'file' },
      } as Partial<EventImportOriginEntity>);
    }

    function failureLogs() {
      return warnMock.mock.calls.filter(c => c[1] === 'ics.image.result');
    }

    beforeEach(() => {
      warnMock.mockClear();
      uploadFile = sandbox.stub().resolves({ id: 'media-1' });
      mediaInterface = {
        getUploadConstraints: () => ({
          allowedTypes: ['image/png', 'image/jpeg'],
          maxFileSize: 1_000_000,
          extensionByMimeType: { 'image/png': '.png', 'image/jpeg': '.jpg' },
        }),
        uploadFile,
      } as unknown as MediaInterface;
      eventService.createEvent.callsFake(async () => ({ id: 'evt-new' } as never));
      eventService.updateEvent.callsFake(async () => ({ id: 'evt-old' } as never));
      fetcher.fetch.resolves(okImage());
    });

    it('stores the image and creates the event with the returned media id', async () => {
      const svc = makeImageService([imageEvent('img-1@example.test', IMAGE_A)]);

      const result = await run(svc);

      expect(result.outcome).toBe('success');
      expect(result.images).toEqual({ imported: 1, failed: 0, skippedBudget: 0 });
      expect(uploadFile.calledOnce).toBe(true);
      const [acct, calendarId, body, filename, mimeType] = uploadFile.firstCall.args;
      expect(acct).toBe(account);
      expect(calendarId).toBe('cccccccc-cccc-cccc-cccc-cccccccccccc');
      expect(body).toEqual(Buffer.from('png-bytes'));
      expect(filename).toBe('import-image.png');
      expect(mimeType).toBe('image/png');
      expect(eventService.createEvent.firstCall.args[0]).toBe(account);
      expect(eventService.createEvent.firstCall.args[1]).toMatchObject({ mediaId: 'media-1' });
    });

    it('fetches with the image policy built from Media constraints', async () => {
      const svc = makeImageService([imageEvent('img-1@example.test', IMAGE_A)]);

      await run(svc);

      const policy = fetcher.fetch.firstCall.args[1] as FetchPolicy;
      expect([...policy.allowedContentTypes].sort()).toEqual(['image/jpeg', 'image/png']);
      expect(policy.maxBodyBytes).toBe(1_000_000);
      expect(fetcher.fetch.firstCall.args[0]).toMatchObject({ importSourceId: 'ssssssss-ssss-ssss-ssss-ssssssssssss' });
    });

    it('fetches a URL shared by several events once', async () => {
      const svc = makeImageService([
        imageEvent('img-1@example.test', IMAGE_A),
        imageEvent('img-2@example.test', IMAGE_A),
      ]);

      const result = await run(svc);

      expect(fetcher.fetch.callCount).toBe(1);
      expect(result.images?.imported).toBe(1);
      for (const call of eventService.createEvent.getCalls()) {
        expect(call.args[1]).toMatchObject({ mediaId: 'media-1' });
      }
    });

    it('replaces media on update when the feed carries an image, and leaves it alone otherwise', async () => {
      const svc = makeImageService(
        [imageEvent('with@example.test', IMAGE_A), imageEvent('without@example.test', null)],
        { origins: [fileOwnedOrigin('with@example.test'), fileOwnedOrigin('without@example.test')] },
      );

      const result = await run(svc, 'calendar');

      expect(result.eventsUpdated).toBe(2);
      const [withImage, withoutImage] = eventService.updateEvent.getCalls();
      expect(withImage.args[2]).toMatchObject({ mediaId: 'media-1' });
      expect(withoutImage.args[2]).not.toHaveProperty('mediaId');
    });

    it('fetches nothing for touch, locally edited and unchanged dispatches', async () => {
      const touched = makeOriginEntity({ external_uid: 'touch@example.test', source_last_modified: new Date('2030-01-01') });
      const edited = makeOriginEntity({ external_uid: 'edited@example.test', locally_edited: true });
      const svc = makeImageService(
        [imageEvent('touch@example.test', IMAGE_A), imageEvent('edited@example.test', IMAGE_A)],
        { origins: [touched, edited] },
      );

      const result = await run(svc);

      expect(fetcher.fetch.called).toBe(false);
      expect(uploadFile.called).toBe(false);
      expect(result.images).toEqual({ imported: 0, failed: 0, skippedBudget: 0 });
    });

    it('updates the event and fetches the new image when only the IMAGE changed', async () => {
      const IMAGE_B = 'https://img.example.test/b.png';
      const previous = mapVEvent({ vevent: imageEvent('moved@example.test', IMAGE_A), calendarPrimaryLanguage: 'en' });
      const origin = makeOriginEntity({
        external_uid: 'moved@example.test',
        event_id: 'evt-moved',
        source_fingerprint: importFingerprint(previous),
        importSource: { source_type: 'file' },
      } as Partial<EventImportOriginEntity>);
      const svc = makeImageService([imageEvent('moved@example.test', IMAGE_B)], { origins: [origin] });

      const result = await run(svc, 'calendar');

      expect(result.eventsUpdated).toBe(1);
      expect(result.eventsUnchanged).toBe(0);
      expect(fetcher.fetch.calledOnce).toBe(true);
      expect(fetcher.fetch.firstCall.args[0].url).toBe(IMAGE_B);
      expect(eventService.updateEvent.firstCall.args[2]).toMatchObject({ mediaId: 'media-1' });
    });

    it('fetches nothing for a calendar-scope unchanged match', async () => {
      const vevent = imageEvent('same@example.test', IMAGE_A);
      const mapped = mapVEvent({ vevent, calendarPrimaryLanguage: 'en' });
      const origin = makeOriginEntity({
        external_uid: 'same@example.test',
        source_fingerprint: importFingerprint(mapped),
        importSource: { source_type: 'file' },
      } as Partial<EventImportOriginEntity>);
      const svc = makeImageService([vevent], { origins: [origin] });

      const result = await run(svc, 'calendar');

      expect(result.eventsUnchanged).toBe(1);
      expect(fetcher.fetch.called).toBe(false);
    });

    it('never has two image requests in flight at once', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      fetcher.fetch.callsFake((async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight--;
        return okImage();
      }) as never);
      const svc = makeImageService([
        imageEvent('a@example.test', 'https://img.example.test/1.png'),
        imageEvent('b@example.test', 'https://img.example.test/2.png'),
        imageEvent('c@example.test', 'https://img.example.test/3.png'),
      ]);

      await run(svc);

      expect(fetcher.fetch.callCount).toBe(3);
      expect(maxInFlight).toBe(1);
    });

    it('opens no transaction until every image has been fetched', async () => {
      const log: string[] = [];
      (db.transaction as sinon.SinonStub).callsFake(async (fn: (tx: unknown) => unknown) => {
        log.push('tx');
        return fn({ LEVEL: 'test' });
      });
      fetcher.fetch.callsFake((async () => { log.push('fetch'); return okImage(); }) as never);
      uploadFile.callsFake(async () => { log.push('upload'); return { id: 'media-1' }; });
      const svc = makeImageService([
        imageEvent('a@example.test', 'https://img.example.test/1.png'),
        imageEvent('b@example.test', 'https://img.example.test/2.png'),
      ]);

      await run(svc);

      expect(log).toEqual(['fetch', 'upload', 'fetch', 'upload', 'tx']);
    });

    describe('budgets', () => {
      it(`stops after ${MAX_IMAGES_PER_RUN} distinct URLs and counts the rest as skipped, not failed`, async () => {
        const vevents = Array.from({ length: MAX_IMAGES_PER_RUN + 1 }, (_, i) =>
          imageEvent(`e${i}@example.test`, `https://img.example.test/${i}.png`));
        const svc = makeImageService(vevents);

        const result = await run(svc);

        expect(fetcher.fetch.callCount).toBe(MAX_IMAGES_PER_RUN);
        expect(result.images).toEqual({ imported: MAX_IMAGES_PER_RUN, failed: 0, skippedBudget: 1 });
        expect(result.outcome).toBe('success');
        const budgetLogs = warnMock.mock.calls.filter(c => c[1] === 'ics.image.budget_exhausted');
        expect(budgetLogs).toHaveLength(1);
        expect(budgetLogs[0][0]).toEqual({
          importSourceId: 'ssssssss-ssss-ssss-ssss-ssssssssssss',
          skippedBudget: 1,
        });
      });

      it('counts failed attempts against the URL budget', async () => {
        fetcher.fetch.rejects(new ImportSourceFetchError({ reason: 'http_error' }));
        const vevents = Array.from({ length: MAX_IMAGES_PER_RUN + 2 }, (_, i) =>
          imageEvent(`e${i}@example.test`, `https://img.example.test/${i}.png`));
        const svc = makeImageService(vevents);

        const result = await run(svc);

        expect(fetcher.fetch.callCount).toBe(MAX_IMAGES_PER_RUN);
        expect(result.images).toEqual({ imported: 0, failed: MAX_IMAGES_PER_RUN, skippedBudget: 2 });
      });

      it('stops fetching once the byte budget is spent', async () => {
        fetcher.fetch.callsFake((async () => okImage({ bytesReceived: MAX_IMAGE_BYTES_PER_RUN })) as never);
        const svc = makeImageService([
          imageEvent('a@example.test', 'https://img.example.test/1.png'),
          imageEvent('b@example.test', 'https://img.example.test/2.png'),
          imageEvent('c@example.test', 'https://img.example.test/3.png'),
        ]);

        const result = await run(svc);

        expect(fetcher.fetch.callCount).toBe(1);
        expect(result.images).toEqual({ imported: 1, failed: 0, skippedBudget: 2 });
        expect(warnMock.mock.calls.filter(c => c[1] === 'ics.image.budget_exhausted')).toHaveLength(1);
      });
    });

    describe('failures', () => {
      const cases: Array<[string, () => Error | null, string, Record<string, unknown>?]> = [
        ['ssrf block', () => new ImportSourceSsrfBlockedError({ reason: 'private_ip_resolved' }), 'ssrf_blocked'],
        ['disallowed content type', () => new ImportSourceFetchError({ reason: 'disallowed_content_type' }), 'disallowed_content_type'],
        ['rejected content type', () => new ImportSourceFetchError({ reason: 'rejected_content_type' }), 'disallowed_content_type'],
        ['oversized body', () => new ImportSourceFetchError({ reason: 'body_too_large' }), 'too_large'],
        ['http error', () => new ImportSourceFetchError({ reason: 'http_error' }), 'fetch_error'],
        ['unrecognised error', () => new Error('boom https://img.example.test/a.png?token=SECRET'), 'fetch_error'],
      ];

      it.each(cases)('reports %s as %s without writing an image', async (_label, makeErr, reason) => {
        fetcher.fetch.rejects(makeErr());
        const svc = makeImageService([imageEvent('img-1@example.test', IMAGE_A)]);

        const result = await run(svc);

        expect(result.outcome).toBe('success');
        expect(result.eventsCreated).toBe(1);
        expect(result.images).toEqual({ imported: 0, failed: 1, skippedBudget: 0 });
        expect(eventService.createEvent.firstCall.args[1]).not.toHaveProperty('mediaId');
        expect(failureLogs()).toHaveLength(1);
        expect(failureLogs()[0][0]).toEqual({
          importSourceId: 'ssssssss-ssss-ssss-ssss-ssssssssssss',
          host: 'img.example.test',
          reason,
        });
      });

      const storageCases: Array<[string, () => Error, string]> = [
        ['file too large', () => new MediaFileTooLargeError(), 'too_large'],
        ['invalid media type', () => new MediaInvalidTypeError(), 'invalid_type'],
        ['storage error', () => new MediaStorageError(), 'storage_error'],
        ['permission error', () => new Error('EACCES'), 'fetch_error'],
      ];

      it.each(storageCases)('reports an upload %s as %s', async (_label, makeErr, reason) => {
        uploadFile.rejects(makeErr());
        const svc = makeImageService([imageEvent('img-1@example.test', IMAGE_A)]);

        const result = await run(svc);

        expect(result.outcome).toBe('success');
        expect(result.images?.failed).toBe(1);
        expect(failureLogs()[0][0]).toMatchObject({ reason });
      });

      it('reports a mime type with no extension entry as invalid_type, without uploading', async () => {
        fetcher.fetch.resolves(okImage({ contentType: 'image/heic' }));
        const svc = makeImageService([imageEvent('img-1@example.test', IMAGE_A)]);

        const result = await run(svc);

        expect(uploadFile.called).toBe(false);
        expect(result.images?.failed).toBe(1);
        expect(failureLogs()[0][0]).toMatchObject({ reason: 'invalid_type' });
      });

      it('treats a not-modified result as a fetch error', async () => {
        fetcher.fetch.resolves({ outcome: 'not_modified', httpStatus: 304 } as never);
        const svc = makeImageService([imageEvent('img-1@example.test', IMAGE_A)]);

        const result = await run(svc);

        expect(result.images?.failed).toBe(1);
        expect(failureLogs()[0][0]).toMatchObject({ reason: 'fetch_error' });
      });

      it('never logs an error, a message, or any part of the URL beyond its host', async () => {
        fetcher.fetch.rejects(new Error('boom https://img.example.test/a.png?token=SECRET'));
        const svc = makeImageService([imageEvent('img-1@example.test', IMAGE_A)]);

        await run(svc);

        const serialised = JSON.stringify(warnMock.mock.calls);
        expect(serialised).not.toContain('SECRET');
        expect(serialised).not.toContain('a.png');
        expect(serialised).not.toContain('boom');
        for (const call of warnMock.mock.calls) {
          expect(call[0]).not.toHaveProperty('err');
        }
      });

      it('fetches a failing URL once even when several events share it', async () => {
        fetcher.fetch.rejects(new ImportSourceFetchError({ reason: 'http_error' }));
        const svc = makeImageService([
          imageEvent('a@example.test', IMAGE_A),
          imageEvent('b@example.test', IMAGE_A),
        ]);

        const result = await run(svc);

        expect(fetcher.fetch.callCount).toBe(1);
        expect(result.images?.failed).toBe(1);
        expect(result.eventsCreated).toBe(2);
      });
    });

    it('skips the phase with one warning when no MediaInterface is set', async () => {
      const svc = makeImageService([imageEvent('img-1@example.test', IMAGE_A)], { withMedia: false });

      const result = await run(svc);

      expect(result.outcome).toBe('success');
      expect(result.eventsCreated).toBe(1);
      expect(fetcher.fetch.called).toBe(false);
      expect(result.images).toEqual({ imported: 0, failed: 0, skippedBudget: 0 });
      const logs = warnMock.mock.calls.filter(c => c[1] === 'ics.image.skipped_no_media_interface');
      expect(logs).toHaveLength(1);
      expect(logs[0][0]).toEqual({ importSourceId: 'ssssssss-ssss-ssss-ssss-ssssssssssss' });
    });

    it('does not warn about a missing MediaInterface when no event carries an image', async () => {
      const svc = makeImageService([imageEvent('img-1@example.test', null)], { withMedia: false });

      await run(svc);

      expect(warnMock).not.toHaveBeenCalled();
    });

    describe('origin re-read', () => {
      it('reads origins once when no image is fetched', async () => {
        const svc = makeImageService([imageEvent('img-1@example.test', null)]);

        await run(svc);

        expect((EventImportOriginEntity.findAll as sinon.SinonStub).callCount).toBe(1);
      });

      it('re-decides dispatch after the image phase and follows the second read', async () => {
        const svc = makeImageService([imageEvent('race@example.test', IMAGE_A)]);
        // Another run created this event while the image was being fetched.
        (EventImportOriginEntity.findAll as sinon.SinonStub)
          .onFirstCall().resolves([])
          .onSecondCall().resolves([makeOriginEntity({
            external_uid: 'race@example.test',
            source_last_modified: new Date('2030-01-01'),
          })]);

        const result = await run(svc);

        expect((EventImportOriginEntity.findAll as sinon.SinonStub).callCount).toBe(2);
        expect(fetcher.fetch.calledOnce).toBe(true);
        expect(eventService.createEvent.called).toBe(false);
        expect(result.eventsCreated).toBe(0);
        expect(result.outcome).toBe('success');
      });
    });
  });

  // --------------------------------------------------------------------------
  // Calendar-language resolution DI surface (pv-1qcp.7)
  // --------------------------------------------------------------------------

  describe('calendar-language resolution DI', () => {
    function setupParseableFeed(): ImportSourceEntity {
      const src = makeSourceEntity();
      sandbox.stub(ImportSourceEntity, 'findByPk').resolves(src);
      fetcher.fetch.resolves({
        outcome: 'ok',
        httpStatus: 200,
        body: Buffer.from('BEGIN:VCALENDAR...'),
        contentHash: 'HASH-LANG-1',
        etag: undefined,
        bytesReceived: 1,
      });
      sandbox.stub(EventImportOriginEntity, 'findAll').resolves([] as unknown as EventImportOriginEntity[]);
      return src;
    }

    it('uses the injected CalendarService to resolve the primary language', async () => {
      setupParseableFeed();
      calendarService.getCalendar.resolves({ languages: ['fr', 'en'] } as never);

      const vevent = makeVEvent({ uid: 'lang-a@example.test' });
      service = new SyncService({
        eventService: eventService as unknown as EventService,
        calendarService: calendarService as unknown as CalendarService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => ({ 'v-0': vevent } as never),
      });

      eventService.createEvent.callsFake(async (_acct, params: Record<string, unknown>) => {
        // The mapper stamps the primary language onto the content map key.
        const content = params.content as Record<string, unknown>;
        expect(Object.keys(content)).toContain('fr');
        return { id: 'evt-lang-a' } as never;
      });

      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('success');
      expect(calendarService.getCalendar.calledOnce).toBe(true);
    });

    it('falls back to CalendarEntity.findByPk when no CalendarService is injected', async () => {
      setupParseableFeed();
      const findByPkStub = sandbox.stub()
        .withArgs('cccccccc-cccc-cccc-cccc-cccccccccccc')
        .resolves({ languages: 'de,en' } as never);
      // Stub CalendarEntity.findByPk via the dynamic import used inside sync.ts.
      const { CalendarEntity } = await import('@/server/calendar/entity/calendar');
      sandbox.stub(CalendarEntity, 'findByPk').callsFake(findByPkStub);

      const vevent = makeVEvent({ uid: 'lang-b@example.test' });
      service = new SyncService({
        // NOTE: no calendarService — fallback path exercised.
        eventService: eventService as unknown as EventService,
        fetcher: fetcher as unknown as Fetcher,
        rateLimiter,
        parseICS: () => ({ 'v-0': vevent } as never),
      });

      eventService.createEvent.callsFake(async (_acct, params: Record<string, unknown>) => {
        const content = params.content as Record<string, unknown>;
        // First non-empty entry from the comma-separated string is picked.
        expect(Object.keys(content)).toContain('de');
        return { id: 'evt-lang-b' } as never;
      });

      const result = await service.syncSource({ account, importSourceId: 'src-1' });
      expect(result.outcome).toBe('success');
      expect(findByPkStub.calledOnce).toBe(true);
    });
  });
});
