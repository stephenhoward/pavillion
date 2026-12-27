import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Sequelize, DataTypes, UniqueConstraintError } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';
import migration from '../../../../../migrations/0062_add_ap_blocked_actor';

const ACTOR = 'https://remote.example/users/alice';

/**
 * Migration 0062 adds ap_blocked_actor. What needs proving is uniqueness in
 * both scopes: NULLs compare as distinct, so the (calendar_id, actor_uri)
 * index alone would admit duplicate instance-wide rows.
 */
describe('Migration 0062: add ap_blocked_actor', () => {
  let sequelize: Sequelize;

  beforeEach(async () => {
    sequelize = new Sequelize({
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false,
    });

    await sequelize.getQueryInterface().createTable('calendar', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
    });
    await sequelize.query("INSERT INTO calendar (id) VALUES ('cal-1'), ('cal-2')");
    await migration.up({ context: sequelize });
  });

  afterEach(async () => {
    await sequelize.close();
  });

  /**
   * Insert one block row.
   *
   * @param calendarId - The blocking calendar, or null for instance-wide
   * @param actorUri - The blocked actor
   */
  async function insertBlock(calendarId: string | null, actorUri: string = ACTOR): Promise<void> {
    await sequelize.query(
      `INSERT INTO ap_blocked_actor (id, actor_uri, calendar_id, "createdAt", "updatedAt")
       VALUES ($id, $actorUri, $calendarId, '2026-01-01', '2026-01-01')`,
      { bind: { id: uuidv4(), actorUri, calendarId } },
    );
  }

  it('should refuse a second block of the same actor by the same calendar', async () => {
    await insertBlock('cal-1');

    await expect(insertBlock('cal-1')).rejects.toThrow(UniqueConstraintError);
  });

  it('should refuse a second instance-wide block of the same actor', async () => {
    await insertBlock(null);

    await expect(insertBlock(null)).rejects.toThrow(UniqueConstraintError);
  });

  it('should admit one row per scope for the same actor, and other actors in each scope', async () => {
    await insertBlock('cal-1');
    await insertBlock('cal-2');
    await insertBlock(null);
    await insertBlock('cal-1', 'https://remote.example/users/bob');
    await insertBlock(null, 'https://remote.example/users/bob');

    const [rows] = await sequelize.query('SELECT id FROM ap_blocked_actor');
    expect(rows).toHaveLength(5);
  });
});
