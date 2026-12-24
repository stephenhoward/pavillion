import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Sequelize, DataTypes } from 'sequelize';
import migration from '../../../../../migrations/0059_add_audience_to_event';

/**
 * Migration 0059 adds the audience to the event table. It is additive: an
 * event stored before the deploy reads as open.
 */
describe('Migration 0059: add audience to event', () => {
  const EXISTING_ID = '11111111-1111-4111-8111-111111111111';

  let sequelize: Sequelize;

  beforeEach(async () => {
    sequelize = new Sequelize({
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false,
    });

    // The pre-0059 event table, reduced to the columns these tests read.
    await sequelize.getQueryInterface().createTable('event', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
      event_source_url: { type: DataTypes.STRING, allowNull: true },
    });
    await sequelize.query(
      `INSERT INTO event (id, event_source_url) VALUES ('${EXISTING_ID}', '/cal/existing')`,
    );
  });

  afterEach(async () => {
    await sequelize.close();
  });

  it('reads an existing row as open, in a NOT NULL column', async () => {
    await migration.up({ context: sequelize });

    const [rows] = await sequelize.query('SELECT * FROM event');
    expect(rows).toEqual([
      { id: EXISTING_ID, event_source_url: '/cal/existing', audience: 'open' },
    ]);

    const description = await sequelize.getQueryInterface().describeTable('event');
    expect(description.audience.allowNull).toBe(false);
  });

  it('up is idempotent and keeps a value stored since the first run', async () => {
    await migration.up({ context: sequelize });
    await sequelize.query(`UPDATE event SET audience = 'not_open' WHERE id = '${EXISTING_ID}'`);

    await migration.up({ context: sequelize });

    const [rows] = await sequelize.query('SELECT audience FROM event');
    expect(rows).toEqual([{ audience: 'not_open' }]);
  });

  it('down removes the column, and is idempotent when it is already absent', async () => {
    await migration.up({ context: sequelize });
    await migration.down({ context: sequelize });
    await migration.down({ context: sequelize });

    const [rows] = await sequelize.query('SELECT * FROM event');
    expect(rows).toEqual([{ id: EXISTING_ID, event_source_url: '/cal/existing' }]);
  });
});
