import { createHash } from 'crypto';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import type { Transaction } from 'sequelize';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import { MediaEntity } from '@/server/media/entity/media';
import { Fetcher } from '@/server/calendar/service/import/fetcher';
import CalendarInterface from '@/server/calendar/interface';
import { ImportSourceFileInternalError, ImportSourceParseError } from '@/common/exceptions/import';
import db from '@/server/common/entity/db';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
// Test-only cross-domain import: the image case wires the real Media domain.
import MediaDomain from '@/server/media';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * The logger module is mocked wholesale because pino is silent under test;
 * recording the calls is the only way to see which error the write phase
 * logged when a run fails.
 */
const { logCalls } = vi.hoisted(() => ({
  logCalls: [] as Array<{ domain: string; level: string; args: unknown[] }>,
}));

vi.mock('@/server/common/helper/logger', () => {
  const loggerFor = (domain: string): Record<string, unknown> => {
    const record = (level: string) => (...args: unknown[]) => { logCalls.push({ domain, level, args }); };
    const stub: Record<string, unknown> = {
      trace: record('trace'),
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      fatal: record('fatal'),
      level: 'silent',
    };
    stub.child = () => stub;
    return stub;
  };
  return { createLogger: loggerFor, default: loggerFor('root') };
});

/**
 * Real-DB integration tests for the file-upload import path (pv-84da.1.4 +
 * fix round). Exercises `createSourceFromFile` end-to-end through the interface
 * against a real SQLite database (real node-ical parse, real EventService,
 * real transaction), so the transactional rollback and the calendar-wide dedup
 * scoping are verified against actual persistence rather than stubs.
 */
describe('ImportSource file upload integration', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let account: Account;
  let calendarA: Calendar;
  let calendarB: Calendar;
  let eventBus: EventEmitter;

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

    const accountInfo = await accountService._setupAccount('fileupload@pavillion.dev', 'testpassword');
    account = accountInfo.account;
    calendarA = await calendarInterface.createCalendar(account, 'fileuploadcala');
    calendarB = await calendarInterface.createCalendar(account, 'fileuploadcalb');
  });

  afterAll(async () => {
    if (eventBus) {
      eventBus.removeAllListeners();
    }
    await env.cleanup();
  });

  /** Build a minimal single-VEVENT ICS body for the given uid + summary. */
  function icsWith(uid: string, summary: string): Buffer {
    return Buffer.from(
      'BEGIN:VCALENDAR\r\n'
      + 'VERSION:2.0\r\n'
      + 'PRODID:-//pavillion//test//EN\r\n'
      + 'BEGIN:VEVENT\r\n'
      + `UID:${uid}\r\n`
      + 'DTSTAMP:20260422T100000Z\r\n'
      + 'DTSTART:20260422T100000Z\r\n'
      + 'DTEND:20260422T110000Z\r\n'
      + `SUMMARY:${summary}\r\n`
      + 'END:VEVENT\r\n'
      + 'END:VCALENDAR\r\n',
    );
  }

  // --------------------------------------------------------------------------
  // Rollback leaves no orphan source row
  // --------------------------------------------------------------------------

  describe('transactional rollback', () => {
    it('leaves no orphan source row when the upload yields zero usable VEVENTs', async () => {
      const sourcesBefore = await ImportSourceEntity.count({ where: { calendar_id: calendarA.id } });
      const eventsBefore = await EventEntity.count({ where: { calendar_id: calendarA.id } });

      // Valid VCALENDAR (passes the BEGIN:VCALENDAR sniff and parses) but with
      // no VEVENTs — createSourceFromFile must throw 422 and roll the source
      // row insert back so no orphan source is left behind.
      const emptyCalendar = Buffer.from(
        'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pavillion//test//EN\r\nEND:VCALENDAR\r\n',
      );

      await expect(
        calendarInterface.createImportSourceFromFile(account, calendarA.id, emptyCalendar, 'empty.ics'),
      ).rejects.toBeInstanceOf(ImportSourceParseError);

      const sourcesAfter = await ImportSourceEntity.count({ where: { calendar_id: calendarA.id } });
      const eventsAfter = await EventEntity.count({ where: { calendar_id: calendarA.id } });

      // Rollback is atomic: no source row, no event rows added.
      expect(sourcesAfter).toBe(sourcesBefore);
      expect(eventsAfter).toBe(eventsBefore);
    });

    describe('when the origin read fails in the prepare phase', () => {
      afterEach(() => {
        vi.restoreAllMocks();
        logCalls.length = 0;
      });

      it('returns ImportSourceFileInternalError, commits no write transaction and logs the read failure', async () => {
        const sourcesBefore = await ImportSourceEntity.count({ where: { calendar_id: calendarA.id } });
        const eventsBefore = await EventEntity.count({ where: { calendar_id: calendarA.id } });
        const originsBefore = await EventImportOriginEntity.count();

        // The prepare phase's existing-origin read is the only origin lookup an
        // upload makes before writing.
        const readFailure = new Error('origin read failed');
        const findAllSpy = vi.spyOn(EventImportOriginEntity, 'findAll').mockRejectedValueOnce(readFailure);

        // Count every transaction the upload opens that goes on to commit.
        let commits = 0;
        const openTransaction = db.transaction.bind(db);
        vi.spyOn(db, 'transaction').mockImplementation(((fn: (t: Transaction) => Promise<unknown>) =>
          openTransaction(async (t: Transaction) => {
            t.afterCommit(() => { commits++; });
            return fn(t);
          })) as typeof db.transaction);

        await expect(
          calendarInterface.createImportSourceFromFile(
            account,
            calendarA.id,
            icsWith('origin-read-fails@example.test', 'Never Written'),
            'origin-read-fails.ics',
          ),
        ).rejects.toBeInstanceOf(ImportSourceFileInternalError);

        expect(findAllSpy).toHaveBeenCalledTimes(1);
        expect(commits).toBe(0);
        expect(await ImportSourceEntity.count({ where: { calendar_id: calendarA.id } })).toBe(sourcesBefore);
        expect(await EventEntity.count({ where: { calendar_id: calendarA.id } })).toBe(eventsBefore);
        expect(await EventImportOriginEntity.count()).toBe(originsBefore);

        // The write phase rethrows the prepare-phase error, so the logged cause
        // is the read failure itself, not a failure of the write loop running
        // on a run that was never prepared.
        const failureLog = logCalls.find(c =>
          c.domain === 'calendar.import.sync' && c.args[1] === 'ics.sync.transaction_failed');
        expect(failureLog?.level).toBe('error');
        expect((failureLog?.args[0] as { err: unknown }).err).toBe(readFailure);
      });
    });
  });

  // --------------------------------------------------------------------------
  // Cross-calendar dedup isolation (gap carried from pv-84da.1.3)
  // --------------------------------------------------------------------------

  describe('cross-calendar dedup isolation', () => {
    it('does not touch another calendar\'s event or origin sharing the same external_uid', async () => {
      const SHARED_UID = 'shared-uid@example.test';

      // Seed calendar B with an imported event carrying SHARED_UID.
      const bResult = await calendarInterface.createImportSourceFromFile(
        account,
        calendarB.id,
        icsWith(SHARED_UID, 'Calendar B Event'),
        'b.ics',
      );
      expect(bResult.run.eventsCreated).toBe(1);
      const sourceBId = bResult.source.id;

      // Snapshot calendar B's origin row + event before the calendar-A upload.
      const bOriginBefore = await EventImportOriginEntity.findOne({
        where: { import_source_id: sourceBId, external_uid: SHARED_UID },
      });
      expect(bOriginBefore).not.toBeNull();
      const bEventId = bOriginBefore!.event_id;
      const bEventBefore = await EventEntity.findByPk(bEventId);
      expect(bEventBefore).not.toBeNull();

      // Upload a file to calendar A carrying the SAME external_uid. Calendar-wide
      // dedup is scoped to the uploading calendar (joined through
      // import_source.calendar_id), so calendar B's origin is NOT in calendar A's
      // dedup map: A must CREATE its own event, never update or re-point B's.
      const aResult = await calendarInterface.createImportSourceFromFile(
        account,
        calendarA.id,
        icsWith(SHARED_UID, 'Calendar A Event'),
        'a.ics',
      );
      expect(aResult.run.eventsCreated).toBe(1);
      expect(aResult.run.eventsUpdated).toBe(0);
      const sourceAId = aResult.source.id;

      // Calendar A got its own separate event + origin.
      const aOrigin = await EventImportOriginEntity.findOne({
        where: { import_source_id: sourceAId, external_uid: SHARED_UID },
      });
      expect(aOrigin).not.toBeNull();
      expect(aOrigin!.event_id).not.toBe(bEventId);

      // Calendar B's origin row is UNTOUCHED: still owned by source B (not
      // re-pointed to source A) and still bound to the same event.
      const bOriginAfter = await EventImportOriginEntity.findOne({
        where: { external_uid: SHARED_UID, event_id: bEventId },
      });
      expect(bOriginAfter).not.toBeNull();
      expect(bOriginAfter!.import_source_id).toBe(sourceBId);
      expect(bOriginAfter!.event_id).toBe(bEventId);

      // And calendar B's event still exists (content preserved, not deleted).
      const bEventAfter = await EventEntity.findByPk(bEventId);
      expect(bEventAfter).not.toBeNull();
      expect(bEventAfter!.calendar_id).toBe(calendarB.id);
    });
  });

  // --------------------------------------------------------------------------
  // Imported images enter the media pipeline
  // --------------------------------------------------------------------------

  describe('image import', () => {
    const IMAGE_URL = 'https://images.example.test/upload-poster.png';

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

    beforeAll(() => {
      // Mirror the web process: uploadFile stores media as pending and only the
      // mediaAttachedToEvent listener approves it, so the handlers are required.
      const mediaDomain = new MediaDomain(eventBus, calendarInterface);
      mediaDomain.installEventHandlers();
      calendarInterface.setMediaInterface(mediaDomain.interface);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('fetches the image before the upload transaction opens and attaches it to the event', async () => {
      // The upload makes no feed fetch, so the only fetch is the image's.
      const fetchSpy = vi.spyOn(Fetcher.prototype, 'fetch').mockResolvedValue({
        outcome: 'ok',
        httpStatus: 200,
        body: png,
        contentHash: pngSha256,
        bytesReceived: png.length,
        contentType: 'image/png',
      });
      // The source-row insert is the first statement of the upload transaction.
      const createSpy = vi.spyOn(ImportSourceEntity, 'create');

      const attached: Array<{ mediaId: string; eventId: string }> = [];
      const onAttached = (e: { mediaId: string; eventId: string }): void => { attached.push(e); };
      eventBus.on('mediaAttachedToEvent', onAttached);

      const ics = Buffer.from(
        'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pavillion//test//EN\r\n'
        + 'BEGIN:VEVENT\r\n'
        + 'UID:upload-image@example.test\r\n'
        + 'DTSTAMP:20260422T100000Z\r\n'
        + 'DTSTART:20260422T100000Z\r\n'
        + 'DTEND:20260422T110000Z\r\n'
        + 'SUMMARY:With Image\r\n'
        + `IMAGE;VALUE=URI:${IMAGE_URL}\r\n`
        + 'END:VEVENT\r\nEND:VCALENDAR\r\n',
      );

      try {
        const { source, run } = await calendarInterface.createImportSourceFromFile(
          account, calendarA.id, ics, 'with-image.ics',
        );

        expect(run.eventsCreated).toBe(1);
        expect(run.images).toStrictEqual({ imported: 1, failed: 0, skippedBudget: 0 });

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.invocationCallOrder[0]).toBeLessThan(createSpy.mock.invocationCallOrder[0]);

        const mediaRows = await MediaEntity.findAll({ where: { calendar_id: calendarA.id } });
        expect(mediaRows).toHaveLength(1);
        expect(mediaRows[0].sha256).toBe(pngSha256);

        const origin = await EventImportOriginEntity.findOne({ where: { import_source_id: source.id } });
        const event = await EventEntity.findByPk(origin!.event_id);
        expect(event!.media_id).toBe(mediaRows[0].id);
        expect(attached).toStrictEqual([{ mediaId: mediaRows[0].id, eventId: event!.id }]);
      }
      finally {
        eventBus.off('mediaAttachedToEvent', onAttached);
      }
    });
  });

  // --------------------------------------------------------------------------
  // Schedules an author could not enter still import
  // --------------------------------------------------------------------------

  describe('old and unusual schedules', () => {
    async function importDaily(uid: string, dtstart: string, rrule: string): Promise<string> {
      const ics = Buffer.from(
        'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pavillion//test//EN\r\n'
        + 'BEGIN:VEVENT\r\n'
        + `UID:${uid}\r\n`
        + 'DTSTAMP:20260422T100000Z\r\n'
        + `DTSTART:${dtstart}\r\n`
        + `RRULE:${rrule}\r\n`
        + 'SUMMARY:Daily Event\r\n'
        + 'END:VEVENT\r\nEND:VCALENDAR\r\n',
      );
      const { source, run } = await calendarInterface.createImportSourceFromFile(account, calendarA.id, ics, 'daily.ics');
      expect(run.eventsCreated).toBe(1);
      const origin = await EventImportOriginEntity.findOne({ where: { import_source_id: source.id } });
      return origin!.event_id;
    }

    it('imports a daily event from the year 100 with the right stored dates', async () => {
      const eventId = await importDaily('year-100@example.test', '01000305T100000Z', 'FREQ=DAILY');

      const schedules = await EventScheduleEntity.findAll({ where: { event_id: eventId } });
      expect(schedules.map(s => s.start_date.toISOString())).toEqual(['0100-03-05T10:00:00.000Z']);
      expect(schedules[0].frequency).toBe('daily');

      const today = DateTime.utc().startOf('day');
      await calendarInterface.buildEventInstances(await calendarInterface.getEventById(eventId));
      const instances = await EventInstanceEntity.findAll({
        where: { event_id: eventId },
        order: [['start_time', 'ASC']],
      });
      const starts = instances.map(i => i.start_time.toISOString());
      // From the day after tomorrow on, so the hour the suite runs at does not matter.
      const expected = Array.from({ length: 30 }, (_, i) =>
        today.plus({ days: i + 2, hours: 10 }).toJSDate().toISOString());
      const from = starts.indexOf(expected[0]);
      expect(starts.slice(from, from + 30)).toEqual(expected);
    });

    it('stores an interval and a count over an author\'s limits as the file gave them', async () => {
      const eventId = await importDaily(
        'over-limits@example.test', '20260422T100000Z', 'FREQ=DAILY;INTERVAL=5000;COUNT=20000',
      );

      const schedules = await EventScheduleEntity.findAll({ where: { event_id: eventId } });
      expect(schedules.map(s => [s.interval, s.count])).toEqual([[5000, 20000]]);
    });
  });
});
