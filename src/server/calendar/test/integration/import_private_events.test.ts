import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import sinon from 'sinon';

import type { Calendar } from '@/common/model/calendar';
import { EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import { Fetcher } from '@/server/calendar/service/import/fetcher';
import { IcsImportHarness, vcalendar, vevent } from '@/server/calendar/test/integration/helpers/ics_import_harness';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * Events marked CLASS:PRIVATE or CLASS:CONFIDENTIAL are not imported. Runs
 * calendar text through both import paths with the real parser, mapper and
 * EventService.
 */
describe('ICS import of private and confidential events', () => {
  let env: TestEnvironment;
  let harness: IcsImportHarness;
  let calendarCount = 0;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
    harness = await IcsImportHarness.create('importprivate@pavillion.dev');
  });

  afterAll(async () => {
    harness.eventBus.removeAllListeners();
    await env.cleanup();
  });

  const createCalendar = () => harness.createCalendar(`privateimport${++calendarCount}`);

  const WHEN = ['DTSTART:20260422T100000Z', 'DTEND:20260422T110000Z'];
  const WEEKLY = [...WHEN, 'RRULE:FREQ=WEEKLY;COUNT=4'];
  const SECOND_WEEK = 'RECURRENCE-ID:20260429T100000Z';
  const marked = (uid: string, classValue: string | null, extra: string[] = []) => vevent(uid, {
    when: [...WHEN, ...(classValue === null ? [] : [`CLASS:${classValue}`]), ...extra],
  });

  const mixedFeed = () => vcalendar(
    marked('private', 'PRIVATE'),
    marked('confidential', 'CONFIDENTIAL'),
    marked('lowercase', 'private'),
    marked('mixedcase', 'Confidential'),
    marked('public', 'PUBLIC'),
    marked('unmarked', null),
  );

  /** The external UIDs of every event imported onto the calendar. */
  async function importedUids(calendar: Calendar): Promise<string[]> {
    const origins = await EventImportOriginEntity.findAll({
      include: [{ model: ImportSourceEntity, required: true, where: { calendar_id: calendar.id } }],
    });
    return origins.map(origin => origin.external_uid).sort();
  }

  /** The instants skipped by the calendar's only event, as ISO strings. */
  async function skippedDates(calendar: Calendar): Promise<string[]> {
    const event = await EventEntity.findOne({ where: { calendar_id: calendar.id } });
    const exclusions = await EventScheduleEntity.findAll({
      where: { event_id: event!.id, is_exclusion: true },
    });
    return exclusions.map(row => new Date(row.start_date).toISOString()).sort();
  }

  describe('from a feed', () => {
    it('imports only the events not marked private or confidential, without reporting an error', async () => {
      const calendar = await createCalendar();
      const source = await harness.createVerifiedFeed(calendar);

      const result = await harness.syncFeed(source, mixedFeed());

      expect(await importedUids(calendar)).toEqual(['public', 'unmarked']);
      expect(result.outcome).toBe('success');
      expect(result.errorMessage).toBeNull();
      expect(result.eventsCreated).toBe(2);
    });

    it('does not report a parse error for a private event that could not be mapped', async () => {
      const calendar = await createCalendar();
      const source = await harness.createVerifiedFeed(calendar);

      const result = await harness.syncFeed(source, vcalendar(
        vevent('no-start', { when: ['CLASS:PRIVATE'] }),
        marked('public', null),
      ));

      expect(result.outcome).toBe('success');
      expect(result.errorMessage).toBeNull();
    });

    it('leaves an imported event unchanged, and not disappeared, when its entry turns private', async () => {
      const calendar = await createCalendar();
      const source = await harness.createVerifiedFeed(calendar);
      await harness.syncFeed(source, vcalendar(
        vevent('turns-private', { summary: 'Before', when: [...WHEN, 'LAST-MODIFIED:20260401T000000Z'] }),
      ));
      const before = await EventImportOriginEntity.findOne({ where: { import_source_id: source.id } });

      const result = await harness.syncFeed(source, vcalendar(
        vevent('turns-private', {
          summary: 'After',
          when: [...WHEN, 'LAST-MODIFIED:20260402T000000Z', 'CLASS:PRIVATE'],
        }),
      ));

      expect(result).toMatchObject({
        outcome: 'success',
        eventsUpdated: 0,
        eventsDisappeared: 0,
      });
      const event = await harness.calendarInterface.getEventById(before!.event_id);
      expect(event.content('en').name).toBe('Before');
      const after = await EventImportOriginEntity.findOne({ where: { import_source_id: source.id } });
      expect(after!.source_last_modified).toEqual(before!.source_last_modified);
    });
  });

  describe('from an uploaded file', () => {
    it('imports only the events not marked private or confidential, without reporting an error', async () => {
      const calendar = await createCalendar();

      const { run } = await harness.uploadFile(calendar, mixedFeed());

      expect(await importedUids(calendar)).toEqual(['public', 'unmarked']);
      expect(run.outcome).toBe('success');
      expect(run.errorMessage).toBeNull();
      expect(run.eventsCreated).toBe(2);
    });

    it('accepts a file holding only private events and imports nothing from it', async () => {
      const calendar = await createCalendar();

      const { run } = await harness.uploadFile(calendar, vcalendar(marked('private', 'PRIVATE')));

      expect(run).toMatchObject({ outcome: 'success', eventsCreated: 0 });
      expect(await importedUids(calendar)).toEqual([]);
    });

    it('leaves an imported event unchanged when a re-uploaded entry turns private', async () => {
      const calendar = await createCalendar();
      await harness.uploadFile(calendar, vcalendar(vevent('turns-private', { summary: 'Before' })));

      const { run } = await harness.uploadFile(calendar, vcalendar(
        vevent('turns-private', { summary: 'After', when: [...WHEN, 'CLASS:CONFIDENTIAL'] }),
      ));

      expect(run).toMatchObject({ outcome: 'success', eventsUpdated: 0, eventsCreated: 0 });
      const origin = await EventImportOriginEntity.findOne({
        include: [{ model: ImportSourceEntity, required: true, where: { calendar_id: calendar.id } }],
      });
      const event = await harness.calendarInterface.getEventById(origin!.event_id);
      expect(event.content('en').name).toBe('Before');
    });
  });

  describe('recurrence overrides', () => {
    const master = (classValue: string | null) => vevent('series', {
      when: [...WEEKLY, ...(classValue === null ? [] : [`CLASS:${classValue}`])],
    });
    const override = (classValue: string | null) => marked('series', classValue, [SECOND_WEEK]);

    it.each([
      ['after', () => vcalendar(master('PRIVATE'), override('PUBLIC'))],
      ['before', () => vcalendar(override('PUBLIC'), master('PRIVATE'))],
    ])('imports nothing from a private series with a public override %s it', async (_order, body) => {
      const calendar = await createCalendar();

      await harness.uploadFile(calendar, body());

      expect(await importedUids(calendar)).toEqual([]);
    });

    it.each([
      ['after', () => vcalendar(master(null), override('PRIVATE'))],
      ['before', () => vcalendar(override('PRIVATE'), master(null))],
    ])('skips the date of a private override %s its public series', async (_order, body) => {
      const calendar = await createCalendar();

      await harness.uploadFile(calendar, body());

      expect(await importedUids(calendar)).toEqual(['series']);
      expect(await skippedDates(calendar)).toEqual(['2026-04-29T10:00:00.000Z']);
    });

    it('imports nothing from a private override that has no series in the feed', async () => {
      const calendar = await createCalendar();

      await harness.uploadFile(calendar, vcalendar(override('PRIVATE')));

      expect(await importedUids(calendar)).toEqual([]);
    });

    it('does not count an imported override as disappeared when it turns private', async () => {
      const calendar = await createCalendar();
      const source = await harness.createVerifiedFeed(calendar);
      await harness.syncFeed(source, vcalendar(override(null)));

      const result = await harness.syncFeed(source, vcalendar(override('PRIVATE')));

      expect(result.eventsDisappeared).toBe(0);
      expect(await importedUids(calendar)).toEqual(['series']);
    });
  });

  it('does not fetch the image of a private event', async () => {
    const fetcher = sinon.createStubInstance(Fetcher);
    const syncService = harness.calendarInterface.createSyncService({
      fetcher: fetcher as unknown as Fetcher,
      mediaInterface: {
        getUploadConstraints: () => ({
          maxFileSize: 1024,
          allowedMimeTypes: ['image/png'],
          extensionByMimeType: { 'image/png': '.png' },
        }),
      } as never,
    });
    const calendar = await createCalendar();

    await syncService.prepareIcs(
      vcalendar(marked('private', 'PRIVATE', ['IMAGE;VALUE=URI:https://images.example.test/a.png'])),
      { importSourceId: (await harness.createVerifiedFeed(calendar)).id, calendarId: calendar.id },
      { dedupScope: 'source', account: harness.account },
    );

    expect(fetcher.fetch.called).toBe(false);
  });
});
