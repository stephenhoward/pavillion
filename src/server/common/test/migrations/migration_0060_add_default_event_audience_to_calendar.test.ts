import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Sequelize, DataTypes } from 'sequelize';
import migration from '../../../../../migrations/0060_add_default_event_audience_to_calendar';

/**
 * Migration 0060 adds the audience for new events to the calendar table. It
 * is additive: a calendar stored before the deploy reads as open.
 */
describe('Migration 0060: add default_event_audience to calendar', () => {
  const EXISTING_ID = '11111111-1111-4111-8111-111111111111';

  let sequelize: Sequelize;

  beforeEach(async () => {
    sequelize = new Sequelize({
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false,
    });

    // The pre-0060 calendar table, reduced to the columns these tests read.
    await sequelize.getQueryInterface().createTable('calendar', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
      url_name: { type: DataTypes.STRING, allowNull: true },
    });
    await sequelize.query(
      `INSERT INTO calendar (id, url_name) VALUES ('${EXISTING_ID}', 'existing')`,
    );
  });

  afterEach(async () => {
    await sequelize.close();
  });

  it('reads an existing row as open, in a NOT NULL column', async () => {
    await migration.up({ context: sequelize });

    const [rows] = await sequelize.query('SELECT * FROM calendar');
    expect(rows).toEqual([
      { id: EXISTING_ID, url_name: 'existing', default_event_audience: 'open' },
    ]);

    const description = await sequelize.getQueryInterface().describeTable('calendar');
    expect(description.default_event_audience.allowNull).toBe(false);
  });

  it('up is idempotent and keeps a value stored since the first run', async () => {
    await migration.up({ context: sequelize });
    await sequelize.query(`UPDATE calendar SET default_event_audience = 'not_open' WHERE id = '${EXISTING_ID}'`);

    await migration.up({ context: sequelize });

    const [rows] = await sequelize.query('SELECT default_event_audience FROM calendar');
    expect(rows).toEqual([{ default_event_audience: 'not_open' }]);
  });

  it('down removes the column, and is idempotent when it is already absent', async () => {
    await migration.up({ context: sequelize });
    await migration.down({ context: sequelize });
    await migration.down({ context: sequelize });

    const [rows] = await sequelize.query('SELECT * FROM calendar');
    expect(rows).toEqual([{ id: EXISTING_ID, url_name: 'existing' }]);
  });
});
