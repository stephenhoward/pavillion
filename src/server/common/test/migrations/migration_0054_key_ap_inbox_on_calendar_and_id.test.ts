import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Sequelize, DataTypes, QueryTypes } from 'sequelize';
import migration from '../../../../../migrations/0054_key_ap_inbox_on_calendar_and_id';

const CALENDAR_A = '00000000-0000-4000-8000-00000000000a';
const CALENDAR_B = '00000000-0000-4000-8000-00000000000b';
const ACTIVITY = 'https://remote.example/events/1/create';

/**
 * Migration 0054 moves ap_inbox's primary key from `id` to
 * `(calendar_id, id)`, so one activity delivered to two local calendars can
 * hold one row per recipient. On SQLite the key change rebuilds the table, so
 * the test also checks that the rows and the inbox-drain index from 0047
 * survive it.
 */
describe('Migration 0054: key ap_inbox on (calendar_id, id)', () => {
  let sequelize: Sequelize;

  beforeEach(async () => {
    sequelize = new Sequelize({
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false,
    });
    const queryInterface = sequelize.getQueryInterface();

    await queryInterface.createTable('calendar', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    });
    await queryInterface.createTable('ap_inbox', {
      id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
      type: { type: DataTypes.STRING, allowNull: true },
      message_time: { type: DataTypes.DATE, allowNull: true },
      calendar_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: 'calendar', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      processed_time: { type: DataTypes.DATE, allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false },
      updatedAt: { type: DataTypes.DATE, allowNull: false },
    });
    await queryInterface.addIndex('ap_inbox', ['message_time', 'createdAt'], {
      name: 'idx_ap_inbox_unprocessed',
      where: { processed_time: null },
    });
    await queryInterface.bulkInsert('calendar', [{ id: CALENDAR_A }, { id: CALENDAR_B }]);
  });

  afterEach(async () => {
    await sequelize.close();
  });

  /**
   * Insert an inbox row with the given recipient and id.
   *
   * @param calendarId - The recipient calendar, or null
   * @param id - The activity id
   * @param createdAt - When the row was written
   */
  async function insertRow(calendarId: string | null, id: string, createdAt = new Date('2026-01-01T00:00:00Z')) {
    await sequelize.getQueryInterface().bulkInsert('ap_inbox', [{
      id, type: 'Create', calendar_id: calendarId, createdAt, updatedAt: createdAt,
    }]);
  }

  /** The table's primary-key columns, in key order. */
  async function primaryKey(): Promise<string[]> {
    const columns = await sequelize.query<{ name: string; pk: number }>(
      'PRAGMA table_info(ap_inbox)',
      { type: QueryTypes.SELECT },
    );
    return columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  }

  /** The rows' (calendar_id, id) pairs, sorted by calendar. */
  async function rows(): Promise<Array<{ calendar_id: string | null; id: string }>> {
    return sequelize.query<{ calendar_id: string | null; id: string }>(
      'SELECT calendar_id, id FROM ap_inbox ORDER BY calendar_id',
      { type: QueryTypes.SELECT },
    );
  }

  /** Whether the inbox-drain index exists. */
  async function hasDrainIndex(): Promise<boolean> {
    const found = await sequelize.query(
      'SELECT name FROM sqlite_master WHERE type = \'index\' AND name = \'idx_ap_inbox_unprocessed\'',
      { type: QueryTypes.SELECT },
    );
    return found.length === 1;
  }

  it('should accept the same activity id for two calendars once applied', async () => {
    await insertRow(CALENDAR_A, ACTIVITY);
    await expect(insertRow(CALENDAR_B, ACTIVITY), 'the old key refuses a second recipient').rejects.toThrow();

    await migration.up({ context: sequelize });

    expect(await primaryKey()).toEqual(expect.arrayContaining(['calendar_id', 'id']));
    expect(await primaryKey()).toHaveLength(2);
    await insertRow(CALENDAR_B, ACTIVITY);
    expect(await rows()).toEqual([
      { calendar_id: CALENDAR_A, id: ACTIVITY },
      { calendar_id: CALENDAR_B, id: ACTIVITY },
    ]);
    await expect(insertRow(CALENDAR_A, ACTIVITY), 'one row per recipient and activity').rejects.toThrow();
  });

  it('should keep existing rows and the inbox-drain index', async () => {
    await insertRow(CALENDAR_A, ACTIVITY);
    await insertRow(CALENDAR_B, 'https://remote.example/events/2/create');

    await migration.up({ context: sequelize });

    expect(await rows()).toHaveLength(2);
    expect(await hasDrainIndex()).toBe(true);
    const foreignKeys = await sequelize.query<{ table: string; from: string; on_delete: string }>(
      'PRAGMA foreign_key_list(ap_inbox)',
      { type: QueryTypes.SELECT },
    );
    expect(foreignKeys.map(({ table, from, on_delete }) => ({ table, from, on_delete })))
      .toEqual([{ table: 'calendar', from: 'calendar_id', on_delete: 'CASCADE' }]);
  });

  it('should delete rows with no recipient calendar', async () => {
    await insertRow(null, 'https://remote.example/orphan');
    await insertRow(CALENDAR_A, ACTIVITY);

    await migration.up({ context: sequelize });

    expect(await rows()).toEqual([{ calendar_id: CALENDAR_A, id: ACTIVITY }]);
  });

  it('should be safe to apply twice', async () => {
    await insertRow(CALENDAR_A, ACTIVITY);

    await migration.up({ context: sequelize });
    await migration.up({ context: sequelize });

    expect(await primaryKey()).toHaveLength(2);
    expect(await rows()).toHaveLength(1);
  });

  it('should restore the id key on rollback, keeping the earliest recipient of each id', async () => {
    await migration.up({ context: sequelize });
    await insertRow(CALENDAR_B, ACTIVITY, new Date('2026-01-01T00:00:00Z'));
    await insertRow(CALENDAR_A, ACTIVITY, new Date('2026-01-02T00:00:00Z'));

    await migration.down({ context: sequelize });

    expect(await primaryKey()).toEqual(['id']);
    expect(await rows()).toEqual([{ calendar_id: CALENDAR_B, id: ACTIVITY }]);
    expect(await hasDrainIndex()).toBe(true);
  });
});
