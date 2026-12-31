import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import sinon from 'sinon';
import { DateTime } from 'luxon';
import type { Transaction } from 'sequelize';

import type { Calendar } from '@/common/model/calendar';
import type { CalendarEvent } from '@/common/model/events';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { ImportRunEntity } from '@/server/calendar/entity/import_run';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import EventService from '@/server/calendar/service/events';
import { IcsImportHarness, vcalendar, vevent } from '@/server/calendar/test/integration/helpers/ics_import_harness';
import db from '@/server/common/entity/db';
// Importing the runner also turns on Sequelize CLS, as it does in production.
import { runMigrations } from '@/server/common/migrations/runner';

const onPostgres = process.env.DB_DIALECT === 'postgres';

// CI sets this so that losing the DB_* variables fails the step instead of
// skipping every test and passing.
if (process.env.REQUIRE_POSTGRES && !onPostgres) {
  throw new Error('REQUIRE_POSTGRES is set but DB_DIALECT is not "postgres"');
}

/**
 * Empties the database and builds production's schema with the migrations.
 * Refuses a database that is not on this machine or not named `*_test`.
 */
async function rebuildSchema(): Promise<void> {
  const name = db.getDatabaseName();
  const host = db.config.host ?? '';
  if (!name.endsWith('_test') || !['localhost', '127.0.0.1', '::1'].includes(host)) {
    throw new Error(`This suite erases its database, and "${name}" on "${host}" is not a local *_test database`);
  }
  const [connected] = await db.query('SELECT current_database() AS name');
  if ((connected[0] as { name: string }).name !== name) {
    throw new Error(`This suite erases its database, and it is not connected to "${name}"`);
  }
  await db.query('DROP SCHEMA public CASCADE');
  await db.query('CREATE SCHEMA public');
  const migrated = await runMigrations(db);
  if (!migrated.success) {
    throw migrated.error;
  }
}

/**
 * What an ICS import must do, checked with calendar text, the real parser, the
 * real EventService and PostgreSQL. {@link IcsImportHarness} says what is
 * replaced.
 *
 * Runs only when DB_DIALECT is `postgres` (a step of the migration smoke test
 * job): SQLite ignores column lengths and has a weaker deduplication index. To
 * run it locally, against a PostgreSQL database that may be erased:
 *
 *   DB_DIALECT=postgres DB_HOST=localhost DB_PORT=5432 \
 *   DB_NAME=pavillion_migrate_test DB_USER=pavillion DB_PASSWORD=testpassword \
 *   npx vitest run src/server/calendar/test/integration/import_postgres_judge.test.ts \
 *     --config vitest.integration.config.ts
 *
 * Set the variables on the command as shown and never export them: the other
 * integration suites rebuild whatever database they name, without the checks
 * this one makes first.
 *
 * A skipped case fails today. The comment above it names the work that makes
 * it pass and removes the skip.
 */
describe.skipIf(!onPostgres)('ICS import on PostgreSQL', () => {
  const sandbox = sinon.createSandbox();
  let harness: IcsImportHarness;

  beforeAll(async () => {
    await rebuildSchema();
    harness = await IcsImportHarness.create('importjudge@pavillion.dev');
  }, 120_000);

  afterEach(() => {
    sandbox.restore();
    harness.eventBus.removeAllListeners();
  });

  afterAll(async () => {
    await db.close();
  });

  /** Imports the text by one of the two paths and returns the source's id. */
  async function importBy(path: 'feed' | 'file', calendar: Calendar, body: Buffer): Promise<string> {
    if (path === 'file') {
      return (await harness.uploadFile(calendar, body)).source.id;
    }
    const feed = await harness.createVerifiedFeed(calendar);
    await harness.syncFeed(feed, body);
    return feed.id;
  }

  /** The source's newest run, as stored. */
  async function latestRun(sourceId: string): Promise<object> {
    const run = await ImportRunEntity.findOne({
      where: { import_source_id: sourceId },
      order: [['started_at', 'DESC']],
    });
    return run!.toJSON();
  }

  /** The event a source imported under a UID, or null when it imported none. */
  async function importedEvent(sourceId: string, uid: string): Promise<CalendarEvent | null> {
    const origin = await EventImportOriginEntity.findOne({
      where: { import_source_id: sourceId, external_uid: uid },
    });
    return origin && harness.calendarInterface.getEventById(origin.event_id);
  }

  /** The event's first dates from the start of 2026, as yyyy-MM-dd in UTC. */
  async function listedDates(event: CalendarEvent, limit: number): Promise<string[]> {
    const { occurrences } = await harness.calendarInterface.listUpcomingOccurrences(
      event, DateTime.utc(2026, 1, 1), limit,
    );
    return occurrences.map(occurrence => occurrence.start.toFormat('yyyy-MM-dd'));
  }

  describe('the suite itself', () => {
    it('has the deduplication index and the CLS transactions production has', async () => {
      const [indexes] = await db.query(
        'SELECT indexdef FROM pg_indexes WHERE indexname = \'idx_event_import_dedup\'',
      );
      expect(indexes).toStrictEqual([{ indexdef: expect.stringContaining('COALESCE(external_recurrence_id') }]);

      // A query given no transaction joins the one whose callback it runs in.
      const transactionId = async (transaction?: Transaction) => {
        const [rows] = await db.query('SELECT pg_current_xact_id()::text AS id', { transaction });
        return (rows[0] as { id: string }).id;
      };
      await db.transaction(async tx => {
        expect(await transactionId()).toBe(await transactionId(tx));
      });
    });

    it.each(['feed', 'file'] as const)('imports a %s in which every event is fine', async (path) => {
      const calendar = await harness.createCalendar(`fine${path}`);

      const sourceId = await importBy(path, calendar, vcalendar(vevent('one'), vevent('two')));

      expect(await latestRun(sourceId)).toMatchObject({ outcome: 'success', events_created: 2 });
      expect(await importedEvent(sourceId, 'one')).not.toBeNull();
      expect(await importedEvent(sourceId, 'two')).not.toBeNull();
    });
  });

  describe('case 1: one event that cannot be saved', () => {
    /**
     * Makes the database refuse the event with this title after EventService
     * has written it, so its rows and its domain event both have to be undone.
     */
    function refuseEventTitled(title: string): void {
      const createEvent = EventService.prototype.createEvent;
      sandbox.stub(EventService.prototype, 'createEvent').callsFake(
        async function (this: EventService, account, params, context, tx) {
          const event = await createEvent.call(this, account, params, context, tx);
          if (event.content('en').name === title) {
            await db.query('SELECT 1 / 0', { transaction: tx });
          }
          return event;
        },
      );
    }

    // unskipped by pv-masdb.2
    it.skip.each(['feed', 'file'] as const)('imports the others from a %s, names it and announces nothing about it', async (path) => {
      const calendar = await harness.createCalendar(`unsaveable${path}`);
      refuseEventTitled('Cannot be saved');
      const announced: string[] = [];
      harness.eventBus.on('eventCreated', ({ event }: { event: CalendarEvent }) => {
        announced.push(event.content('en').name);
      });

      const sourceId = await importBy(path, calendar, vcalendar(
        vevent('first', { summary: 'First' }),
        vevent('refused', { summary: 'Cannot be saved' }),
        vevent('last', { summary: 'Last' }),
      ));

      expect(await latestRun(sourceId)).toMatchObject({
        outcome: 'partial',
        events_created: 2,
        events_rejected: 1,
        rejected_events: [
          { uid: 'refused', title: 'Cannot be saved', reason: 'not_saved', state: 'left_out' },
        ],
      });
      expect(await EventEntity.count({ where: { calendar_id: calendar.id } })).toBe(2);
      expect(announced).toStrictEqual(['First', 'Last']);
    });
  });

  describe('case 2: a second sync of the same bytes', () => {
    // unskipped by pv-masdb.2
    it.skip('does not report success after a partly failed one', async () => {
      const calendar = await harness.createCalendar('samebytes');
      const feed = await harness.createVerifiedFeed(calendar);
      const body = vcalendar(vevent('dated'), vevent('undated', { when: [] }));
      const first = await harness.syncFeed(feed, body);
      expect(first.eventsCreated).toBe(1);

      const second = await harness.syncFeed(feed, body);

      const { last_status } = (await ImportSourceEntity.findByPk(feed.id))!;
      expect({ outcome: second.outcome, last_status }).toStrictEqual({
        outcome: 'partial',
        last_status: 'partial',
      });
    });
  });

  describe('case 3: run history', () => {
    // unskipped by pv-masdb.4
    it.skip('keeps 50 run records after sixty unchanged syncs', async () => {
      const calendar = await harness.createCalendar('runhistory');
      const feed = await harness.createVerifiedFeed(calendar);
      const body = vcalendar(vevent('steady'));
      const start = Date.now();
      await harness.syncFeed(feed, body, new Date(start));

      const outcomes = new Set<string>();
      let newestRunId = '';
      for (let hour = 1; hour <= 60; hour++) {
        const run = await harness.syncFeed(feed, body, new Date(start + hour * 60 * 60 * 1000));
        outcomes.add(run.outcome);
        newestRunId = run.runId;
      }

      expect([...outcomes]).toStrictEqual(['no_changes']);
      expect(await ImportRunEntity.count({ where: { import_source_id: feed.id } })).toBe(50);
      expect(await ImportRunEntity.findByPk(newestRunId)).not.toBeNull();
    });
  });

  describe('case 4: dates and times without a zone', () => {
    const originalZone = process.env.TZ;

    afterEach(() => {
      if (originalZone === undefined) {
        delete process.env.TZ;
      }
      else {
        process.env.TZ = originalZone;
      }
    });

    // unskipped by pv-masdb.5
    it.skip.each([
      { serverZone: 'UTC', januaryOffset: 0 },
      { serverZone: 'America/Los_Angeles', januaryOffset: 480 },
    ])('are stored as written when the server runs in $serverZone', async ({ serverZone, januaryOffset }) => {
      process.env.TZ = serverZone;
      expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(januaryOffset);
      const calendar = await harness.createCalendar(`zone${januaryOffset}`);

      const sourceId = await importBy('feed', calendar, vcalendar(
        'X-WR-TIMEZONE:America/New_York',
        vevent('all-day', { when: ['DTSTART;VALUE=DATE:20260422'] }),
        vevent('no-zone', { when: ['DTSTART:20260422T190000'] }),
      ));

      const storedStart = async (uid: string) => {
        const event = await importedEvent(sourceId, uid);
        return event!.schedules[0].startDate!.toFormat('yyyy-MM-dd HH:mm z');
      };
      expect({
        allDay: await storedStart('all-day'),
        noZone: await storedStart('no-zone'),
      }).toStrictEqual({
        allDay: '2026-04-22 00:00 America/New_York',
        noZone: '2026-04-22 19:00 America/New_York',
      });
    });
  });

  describe('case 5: repeat rules', () => {
    // unskipped by pv-masdb.6
    it.skip('lists last Fridays only for a rule that names the last Friday by position', async () => {
      const calendar = await harness.createCalendar('lastfridays');

      const sourceId = await importBy('feed', calendar, vcalendar(vevent('last-friday', {
        when: ['DTSTART:20260130T190000Z', 'RRULE:FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1'],
      })));

      const event = await importedEvent(sourceId, 'last-friday');
      expect(await listedDates(event!, 6)).toStrictEqual([
        '2026-01-30', '2026-02-27', '2026-03-27', '2026-04-24', '2026-05-29', '2026-06-26',
      ]);
    });

    // unskipped by pv-masdb.6
    it.skip('publishes no date that a rule with no exact form does not describe, and names the event', async () => {
      const calendar = await harness.createCalendar('fridaythe13th');

      const sourceId = await importBy('feed', calendar, vcalendar(
        vevent('plain'),
        vevent('friday-the-13th', {
          when: ['DTSTART:20260213T190000Z', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=13;BYDAY=FR'],
        }),
      ));

      const event = await importedEvent(sourceId, 'friday-the-13th');
      const listed = event ? await listedDates(event, 12) : [];
      const describedIn2026 = ['2026-02-13', '2026-03-13', '2026-11-13'];
      expect(listed.filter(date => date < '2027' && !describedIn2026.includes(date))).toStrictEqual([]);
      expect(await importedEvent(sourceId, 'plain')).not.toBeNull();
      expect(await latestRun(sourceId)).toMatchObject({
        outcome: 'partial',
        events_created: 1,
        rejected_events: [{ uid: 'friday-the-13th', reason: 'unsupported_repeat', state: 'left_out' }],
      });
    });
  });

  describe('events without a UID', () => {
    // Two in one file collide on idx_event_import_dedup, on PostgreSQL only.
    // unskipped by pv-masdb.2
    it.skip('are left out by themselves when one file has two', async () => {
      const calendar = await harness.createCalendar('nouid');

      const sourceId = await importBy('file', calendar, vcalendar(
        vevent('has-uid'),
        vevent(null, { summary: 'Nameless one' }),
        vevent(null, { summary: 'Nameless two' }),
      ));

      expect(await latestRun(sourceId)).toMatchObject({
        outcome: 'partial',
        events_created: 1,
        events_rejected: 2,
        rejected_events: [
          { uid: '', title: 'Nameless one', reason: 'no_uid', state: 'left_out' },
          { uid: '', title: 'Nameless two', reason: 'no_uid', state: 'left_out' },
        ],
      });
      expect(await EventEntity.count({ where: { calendar_id: calendar.id } })).toBe(1);
    });
  });
});
