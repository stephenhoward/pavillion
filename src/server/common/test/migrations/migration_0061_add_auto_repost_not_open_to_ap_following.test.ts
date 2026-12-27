import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Sequelize, DataTypes } from 'sequelize';
import migration from '../../../../../migrations/0061_add_auto_repost_not_open_to_ap_following';

/**
 * Migration 0061 adds the switch for auto-reposting events that are not open
 * to the public. It is additive: a follow stored before the deploy reads false.
 */
describe('Migration 0061: add auto_repost_not_open to ap_following', () => {
  let sequelize: Sequelize;

  beforeEach(async () => {
    sequelize = new Sequelize({
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false,
    });

    // The pre-0061 ap_following table, reduced to the columns these tests read.
    await sequelize.getQueryInterface().createTable('ap_following', {
      id: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
      auto_repost_originals: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    });
    await sequelize.query("INSERT INTO ap_following (id, auto_repost_originals) VALUES ('existing', 1)");
  });

  afterEach(async () => {
    await sequelize.close();
  });

  it('reads an existing follow as false, in a NOT NULL column', async () => {
    await migration.up({ context: sequelize });

    const [rows] = await sequelize.query('SELECT * FROM ap_following');
    expect(rows).toEqual([{ id: 'existing', auto_repost_originals: 1, auto_repost_not_open: 0 }]);

    const description = await sequelize.getQueryInterface().describeTable('ap_following');
    expect(description.auto_repost_not_open.allowNull).toBe(false);
  });

  it('up is idempotent and keeps a value stored since the first run', async () => {
    await migration.up({ context: sequelize });
    await sequelize.query('UPDATE ap_following SET auto_repost_not_open = 1');

    await migration.up({ context: sequelize });

    const [rows] = await sequelize.query('SELECT auto_repost_not_open FROM ap_following');
    expect(rows).toEqual([{ auto_repost_not_open: 1 }]);
  });

  it('down removes the column, and is idempotent when it is already absent', async () => {
    await migration.up({ context: sequelize });
    await migration.down({ context: sequelize });
    await migration.down({ context: sequelize });

    const [rows] = await sequelize.query('SELECT * FROM ap_following');
    expect(rows).toEqual([{ id: 'existing', auto_repost_originals: 1 }]);
  });
});
