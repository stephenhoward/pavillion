import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Sequelize } from 'sequelize';
import migration from '../../../../../migrations/0058_create_backup_offsite_copy_state';
import { tableExists } from '@/server/common/migrations/helpers';

const TABLE = 'backup_offsite_copy_state';

/**
 * Migration 0058 creates the single-row table recording off-host copy state.
 * Housekeeping integration tests build their schema from the entities and never
 * run the migration, so its up and down are covered here.
 */
describe('Migration 0058: create backup_offsite_copy_state', () => {
  let sequelize: Sequelize;

  beforeEach(() => {
    sequelize = new Sequelize({
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false,
    });
  });

  afterEach(async () => {
    await sequelize.close();
  });

  it('creates the table keyed on state_key, with only last_success_at nullable', async () => {
    await migration.up({ context: sequelize });

    const columns = await sequelize.getQueryInterface().describeTable(TABLE);

    expect(Object.keys(columns).sort()).toEqual([
      'enabled',
      'last_success_at',
      'state_key',
      'written_at',
    ]);
    expect(columns.state_key).toMatchObject({ type: 'VARCHAR(255)', primaryKey: true, allowNull: false });
    expect(columns.enabled).toMatchObject({ type: 'TINYINT(1)', allowNull: false });
    expect(columns.last_success_at).toMatchObject({ type: 'DATETIME', allowNull: true });
    expect(columns.written_at).toMatchObject({ type: 'DATETIME', allowNull: false });
  });

  it('keeps the recorded state when up() runs again', async () => {
    await migration.up({ context: sequelize });
    await sequelize.getQueryInterface().bulkInsert(TABLE, [
      { state_key: 'offsite_copy', enabled: true, last_success_at: null, written_at: new Date() },
    ]);

    await migration.up({ context: sequelize });

    const [rows] = await sequelize.query(`SELECT state_key FROM ${TABLE}`);
    expect(rows).toEqual([{ state_key: 'offsite_copy' }]);
  });

  it('down() drops the table and is safe to repeat', async () => {
    const queryInterface = sequelize.getQueryInterface();
    await migration.up({ context: sequelize });
    expect(await tableExists(queryInterface, TABLE)).toBe(true);

    await migration.down({ context: sequelize });
    expect(await tableExists(queryInterface, TABLE)).toBe(false);

    await migration.down({ context: sequelize });
    expect(await tableExists(queryInterface, TABLE)).toBe(false);
  });
});
