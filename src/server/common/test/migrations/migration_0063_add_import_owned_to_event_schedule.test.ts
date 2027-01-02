import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Sequelize, DataTypes, QueryTypes } from 'sequelize';
import { DateTime } from 'luxon';
import migration from '../../../../../migrations/0063_add_import_owned_to_event_schedule';

/**
 * Migration 0063 adds `event_schedule.import_owned`, marks the cancellation
 * rows earlier feed imports wrote in the feed's zone, and rewrites those rows
 * as UTC instants (DEC-023). A wrong mark would let a later sync delete an
 * owner's cancellation, so most cases here are rows that must be left alone.
 *
 * It runs on in-memory SQLite by default. To check the backfill on PostgreSQL,
 * set MIGRATION_TEST_PG=1 and DB_DIALECT=postgres, plus the DB_HOST / DB_PORT /
 * DB_NAME / DB_USER / DB_PASSWORD variables. Use a scratch database: the test
 * drops and recreates `event_schedule` and `event_import_origin`.
 */
const IMPORTED_EVENT = '11111111-1111-4111-8111-111111111111';
const OTHER_IMPORTED_EVENT = '22222222-2222-4222-8222-222222222222';
const LOCAL_EVENT = '33333333-3333-4333-8333-333333333333';
const LA = 'America/Los_Angeles';

// Dropping tables needs an explicit opt-in, not just a PostgreSQL dialect.
const onPostgres = process.env.MIGRATION_TEST_PG === '1' && process.env.DB_DIALECT === 'postgres';

function openDatabase(): Sequelize {
  if (onPostgres) {
    return new Sequelize({
      dialect: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      database: process.env.DB_NAME,
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      logging: false,
    });
  }
  return new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
}

/** A row id whose sort order is `n`. */
function rowId(n: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
}

/** An event id outside the named ones above. */
function bulkEventId(n: number): string {
  return `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, '0')}`;
}

/** A stored date as ISO text. `new Date` would read SQLite's year 1 text as 2001. */
function toIso(value: string | Date): string {
  const date = typeof value === 'string' ? DateTime.fromSQL(value, { zone: 'utc' }).toJSDate() : value;
  return date.toISOString();
}

type StoredRow = { timezone: string | null; start: string; importOwned: boolean };

describe('Migration 0063: add import_owned to event_schedule', () => {
  let sequelize: Sequelize;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sequelize = openDatabase();
    const queryInterface = sequelize.getQueryInterface();
    await queryInterface.dropTable('event_import_origin');
    await queryInterface.dropTable('event_schedule');

    // The pre-0063 columns the backfill reads.
    await queryInterface.createTable('event_schedule', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
      event_id: { type: DataTypes.UUID },
      timezone: { type: DataTypes.STRING },
      start_date: { type: DataTypes.DATE },
      end_date: { type: DataTypes.DATE },
      frequency: { type: DataTypes.STRING },
      is_exclusion: { type: DataTypes.BOOLEAN },
    });
    await queryInterface.createTable('event_import_origin', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
      event_id: { type: DataTypes.UUID, allowNull: false, unique: true },
    });
    await queryInterface.bulkInsert('event_import_origin', [
      { id: rowId(901), event_id: IMPORTED_EVENT },
      { id: rowId(902), event_id: OTHER_IMPORTED_EVENT },
    ]);
  });

  afterEach(async () => {
    warn.mockRestore();
    await sequelize.close();
  });

  /** Seeds a row; `digits` is the stored wall time, written as UTC digits. */
  async function insertRow(
    n: number,
    timezone: string | null,
    digits: string,
    overrides: Record<string, unknown> = {},
  ): Promise<void> {
    await sequelize.getQueryInterface().bulkInsert('event_schedule', [{
      id: rowId(n),
      event_id: IMPORTED_EVENT,
      timezone,
      start_date: new Date(`${digits}Z`),
      end_date: null,
      frequency: null,
      is_exclusion: true,
      ...overrides,
    }]);
  }

  async function readRows(): Promise<Record<string, StoredRow>> {
    const rows = await sequelize.query<{
      id: string; timezone: string | null; start_date: string | Date; import_owned: boolean | number;
    }>('SELECT id, timezone, start_date, import_owned FROM event_schedule ORDER BY id', { type: QueryTypes.SELECT });
    return Object.fromEntries(rows.map(row => [row.id, {
      timezone: row.timezone,
      start: toIso(row.start_date),
      importOwned: Boolean(row.import_owned),
    }]));
  }

  const marked = (start: string): StoredRow => ({ timezone: 'UTC', start, importOwned: true });
  const untouched = (timezone: string | null, start: string): StoredRow => ({ timezone, start, importOwned: false });

  it('adds a non-null import_owned column that defaults to false', async () => {
    await migration.up({ context: sequelize });
    await insertRow(1, 'UTC', '2026-01-05T18:00:00.000');

    const description = await sequelize.getQueryInterface().describeTable('event_schedule');
    expect(description.import_owned.allowNull).toBe(false);
    expect((await readRows())[rowId(1)].importOwned).toBe(false);
  });

  it('marks feed rows and rewrites them to the same instant in UTC', async () => {
    await insertRow(1, LA, '2026-01-05T10:00:00.000');
    // The clocks go forward at 02:00 on 8 March: before, inside and after the gap.
    await insertRow(2, LA, '2026-03-08T01:00:00.000');
    await insertRow(3, LA, '2026-03-08T02:30:00.000');
    await insertRow(4, LA, '2026-03-08T09:00:00.000');
    // The clocks go back at 02:00 on 1 November.
    await insertRow(5, LA, '2026-11-01T09:00:00.000');

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual({
      [rowId(1)]: marked('2026-01-05T18:00:00.000Z'),
      [rowId(2)]: marked('2026-03-08T09:00:00.000Z'),
      [rowId(3)]: marked('2026-03-08T10:30:00.000Z'),
      [rowId(4)]: marked('2026-03-08T16:00:00.000Z'),
      [rowId(5)]: marked('2026-11-01T17:00:00.000Z'),
    });
  });

  it('leaves rows whose zone is UTC under any name', async () => {
    const zones = ['UTC', 'utc', 'Etc/UTC', 'GMT', 'Etc/GMT', 'etc/gmt', '', null];
    for (const [i, zone] of zones.entries()) {
      await insertRow(i, zone, `2026-01-0${i + 1}T10:00:00.000`);
    }

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual(Object.fromEntries(
      zones.map((zone, i) => [rowId(i), untouched(zone, `2026-01-0${i + 1}T10:00:00.000Z`)]),
    ));
  });

  it('leaves rows that are not feed cancellations', async () => {
    await insertRow(1, LA, '2026-01-05T10:00:00.000', { event_id: LOCAL_EVENT });
    await insertRow(2, LA, '2026-01-06T10:00:00.000', { is_exclusion: false });
    // The import writes one-off rows with a start only.
    await insertRow(3, LA, '2026-01-07T10:00:00.000', { frequency: 'weekly' });
    await insertRow(4, LA, '2026-01-08T10:00:00.000', { end_date: new Date('2026-01-08T11:00:00Z') });

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual({
      [rowId(1)]: untouched(LA, '2026-01-05T10:00:00.000Z'),
      [rowId(2)]: untouched(LA, '2026-01-06T10:00:00.000Z'),
      [rowId(3)]: untouched(LA, '2026-01-07T10:00:00.000Z'),
      [rowId(4)]: untouched(LA, '2026-01-08T10:00:00.000Z'),
    });
  });

  it('leaves a row whose zone cannot be converted, logs its id only, and carries on', async () => {
    await insertRow(1, 'Bad/Zone', '2026-01-05T10:00:00.000');
    await insertRow(2, LA, '2026-01-06T10:00:00.000');

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual({
      [rowId(1)]: untouched('Bad/Zone', '2026-01-05T10:00:00.000Z'),
      [rowId(2)]: marked('2026-01-06T18:00:00.000Z'),
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls[0].join(' ');
    expect(logged).toContain(rowId(1));
    expect(logged).not.toContain('Bad/Zone');
    expect(logged).not.toContain(IMPORTED_EVENT);
  });

  it('leaves a row whose UTC instant falls before year 1, logs its id only, and carries on', async () => {
    // 05:00 on 1 January of year 1 in Tokyo is still year 0 in UTC, which PostgreSQL rejects.
    await insertRow(1, 'Asia/Tokyo', '0001-01-01T05:00:00.000');
    await insertRow(2, LA, '2026-01-06T10:00:00.000');

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual({
      [rowId(1)]: untouched('Asia/Tokyo', '0001-01-01T05:00:00.000Z'),
      [rowId(2)]: marked('2026-01-06T18:00:00.000Z'),
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls[0].join(' ');
    expect(logged).toContain(rowId(1));
    expect(logged).not.toContain('Asia/Tokyo');
    expect(logged).not.toContain(IMPORTED_EVENT);
  });

  it('converts up to the edges of years 1 and 9999, whatever zone the process runs in', async () => {
    // Tokyo's offset in year 1 is its local mean time, +09:18:59.
    await insertRow(1, 'Asia/Tokyo', '0001-01-01T09:18:59.000');
    await insertRow(2, LA, '9999-12-31T15:59:59.000');
    await insertRow(3, LA, '9999-12-31T16:00:00.000');

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual({
      [rowId(1)]: marked('0001-01-01T00:00:00.000Z'),
      [rowId(2)]: marked('9999-12-31T23:59:59.000Z'),
      [rowId(3)]: untouched(LA, '9999-12-31T16:00:00.000Z'),
    });
  });

  it('rejects when a row cannot be updated', async () => {
    await insertRow(1, LA, '2026-01-05T10:00:00.000');
    const query = sequelize.query.bind(sequelize) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(sequelize, 'query').mockImplementation(((...args: unknown[]) => (
      String(args[0]).startsWith('UPDATE event_schedule')
        ? Promise.reject(new Error('update failed'))
        : query(...args)
    )) as typeof sequelize.query);

    await expect(migration.up({ context: sequelize })).rejects.toThrow('update failed');
  });

  it('leaves a feed row at the instant of an owner row on the same event', async () => {
    // The feed row sorts first, so the owner row wins by ownership, not by order.
    await insertRow(1, LA, '2026-01-05T10:00:00.000');
    await insertRow(2, 'UTC', '2026-01-05T18:00:00.000');
    // The same instant on another event is no collision.
    await insertRow(3, LA, '2026-01-05T10:00:00.000', { event_id: OTHER_IMPORTED_EVENT });

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual({
      [rowId(1)]: untouched(LA, '2026-01-05T10:00:00.000Z'),
      [rowId(2)]: untouched('UTC', '2026-01-05T18:00:00.000Z'),
      [rowId(3)]: marked('2026-01-05T18:00:00.000Z'),
    });
  });

  it('leaves a feed row at the instant of a non-UTC exclusion the import did not write', async () => {
    await insertRow(1, LA, '2026-01-05T10:00:00.000');
    await insertRow(2, 'America/New_York', '2026-01-05T13:00:00.000', { end_date: new Date('2026-01-05T14:00:00Z') });
    await insertRow(3, LA, '2026-01-06T10:00:00.000');
    await insertRow(4, 'America/New_York', '2026-01-06T13:00:00.000', { frequency: 'weekly' });

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual({
      [rowId(1)]: untouched(LA, '2026-01-05T10:00:00.000Z'),
      [rowId(2)]: untouched('America/New_York', '2026-01-05T13:00:00.000Z'),
      [rowId(3)]: untouched(LA, '2026-01-06T10:00:00.000Z'),
      [rowId(4)]: untouched('America/New_York', '2026-01-06T13:00:00.000Z'),
    });
  });

  it('marks only the first of two feed rows at one instant', async () => {
    await insertRow(1, LA, '2026-01-05T10:00:00.000');
    await insertRow(2, 'America/New_York', '2026-01-05T13:00:00.000');

    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual({
      [rowId(1)]: marked('2026-01-05T18:00:00.000Z'),
      [rowId(2)]: untouched('America/New_York', '2026-01-05T13:00:00.000Z'),
    });
  });

  it('covers every event when there is more than one batch', async () => {
    const total = 1203;
    const indexes = Array.from({ length: total }, (_, i) => i);
    const queryInterface = sequelize.getQueryInterface();
    await queryInterface.bulkInsert('event_import_origin', indexes.map(i => ({
      id: rowId(10000 + i), event_id: bulkEventId(i),
    })));
    await queryInterface.bulkInsert('event_schedule', indexes.map(i => ({
      id: rowId(i),
      event_id: bulkEventId(i),
      timezone: LA,
      start_date: new Date('2026-01-05T10:00:00Z'),
      is_exclusion: true,
    })));

    await migration.up({ context: sequelize });

    const rows = Object.values(await readRows());
    expect(rows).toHaveLength(total);
    expect(rows.filter(row => !row.importOwned)).toEqual([]);
  });

  it('changes nothing on a second up', async () => {
    await insertRow(1, LA, '2026-01-05T10:00:00.000');
    await insertRow(2, 'America/New_York', '2026-01-05T13:00:00.000');
    await insertRow(3, 'Bad/Zone', '2026-01-06T10:00:00.000');
    await insertRow(4, 'UTC', '2026-01-07T18:00:00.000');
    await insertRow(5, LA, '2026-01-07T10:00:00.000');

    await migration.up({ context: sequelize });
    const afterFirst = await readRows();
    expect(afterFirst[rowId(1)]).toEqual(marked('2026-01-05T18:00:00.000Z'));
    await migration.up({ context: sequelize });

    expect(await readRows()).toEqual(afterFirst);
  });

  it('down drops the column and leaves rewritten rows in UTC', async () => {
    await insertRow(1, LA, '2026-01-05T10:00:00.000');
    await migration.up({ context: sequelize });

    await migration.down({ context: sequelize });

    const description = await sequelize.getQueryInterface().describeTable('event_schedule');
    expect(description.import_owned).toBeUndefined();
    const [row] = await sequelize.query<{ timezone: string; start_date: string | Date }>(
      'SELECT timezone, start_date FROM event_schedule', { type: QueryTypes.SELECT },
    );
    expect(row.timezone).toBe('UTC');
    expect(toIso(row.start_date)).toBe('2026-01-05T18:00:00.000Z');
  });
});
