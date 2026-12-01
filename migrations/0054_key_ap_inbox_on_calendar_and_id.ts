import { Sequelize, DataTypes, QueryInterface } from 'sequelize';
import {
  addIndexIfNotExists,
} from '../src/server/common/migrations/helpers.js';

/**
 * Key ap_inbox on (calendar_id, id) instead of the activity id alone.
 *
 * ap_inbox holds one row per (recipient calendar, activity) (DEC-013): when
 * two local calendars receive the same activity — a peer's Create addressed to
 * both followers' inboxes, or a local outbox dispatched to two same-instance
 * followers — each needs its own row to be dispatched to. Keyed on `id` alone,
 * the second recipient's insert collided with the first's row, so only the
 * first local follower of a calendar was ever dispatched to.
 *
 * A primary-key column cannot be null, so rows with no calendar_id are deleted
 * first. No write path produces one (every row is written for a recipient
 * calendar, and deleting the calendar cascades), and such a row could never be
 * dispatched, so this removes nothing the application could use.
 *
 * PostgreSQL swaps the constraint in place, which keeps every other index.
 * SQLite cannot alter a primary key, so the table is rebuilt (see
 * {@link rebuildSqliteKey}); the rebuild drops the table's indexes, so the
 * inbox-drain index from 0047 is created again afterwards.
 *
 * Locking: the runner wraps the migration in a transaction. Rebuilding the
 * primary-key index holds an ACCESS EXCLUSIVE lock on ap_inbox for the build,
 * accepted for the same reason as 0047: the table is small on every current
 * deployment.
 */

const DRAIN_INDEX = 'idx_ap_inbox_unprocessed';

/**
 * Whether ap_inbox's primary key already includes calendar_id.
 *
 * @param queryInterface - The query interface for the migration connection
 * @returns True when calendar_id is part of the primary key
 */
async function keyedOnCalendar(queryInterface: QueryInterface): Promise<boolean> {
  const description = await queryInterface.describeTable('ap_inbox');
  return description.calendar_id?.primaryKey === true;
}

/**
 * Re-create the inbox-drain index (migration 0047) after a SQLite rebuild.
 *
 * @param queryInterface - The query interface for the migration connection
 */
async function restoreDrainIndex(queryInterface: QueryInterface): Promise<void> {
  await addIndexIfNotExists(queryInterface, 'ap_inbox', ['message_time', 'createdAt'], {
    name: DRAIN_INDEX,
    where: { processed_time: null },
  });
}

/**
 * Rebuild ap_inbox on SQLite with calendar_id in or out of the primary key.
 *
 * This is the rebuild `queryInterface.changeColumn` performs on SQLite, run
 * directly so `id` can be corrected too: `describeTable` reports the old
 * primary key's index as `unique`, and `changeColumn` would carry that
 * forward as a UNIQUE constraint on `id`, which still refuses a second
 * recipient of the same activity.
 *
 * @param queryInterface - The query interface for the migration connection
 * @param keyOnCalendar - Whether calendar_id joins id in the primary key
 */
async function rebuildSqliteKey(queryInterface: QueryInterface, keyOnCalendar: boolean): Promise<void> {
  const columns = await queryInterface.describeTable('ap_inbox') as unknown as Record<string, Record<string, unknown>>;
  columns.id.unique = false;
  Object.assign(columns.calendar_id, {
    type: DataTypes.UUID,
    allowNull: !keyOnCalendar,
    primaryKey: keyOnCalendar,
    unique: false,
    // describeTable reports the reference but not its actions; these are the
    // ones 0001 created the column with.
    references: { model: 'calendar', key: 'id' },
    onUpdate: 'CASCADE',
    onDelete: 'CASCADE',
  });

  const generator = queryInterface.queryGenerator as {
    removeColumnQuery(table: string, attributes: Record<string, unknown>): string;
  };
  const statements = generator.removeColumnQuery('ap_inbox', columns).split(';').filter((sql) => sql.trim() !== '');
  for (const sql of statements) {
    await queryInterface.sequelize.query(`${sql};`, { raw: true });
  }
  await restoreDrainIndex(queryInterface);
}

export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    if (await keyedOnCalendar(queryInterface)) {
      return;
    }

    await sequelize.query('DELETE FROM ap_inbox WHERE calendar_id IS NULL');

    if (sequelize.getDialect() === 'postgres') {
      await sequelize.query('ALTER TABLE ap_inbox DROP CONSTRAINT ap_inbox_pkey');
      await sequelize.query('ALTER TABLE ap_inbox ALTER COLUMN calendar_id SET NOT NULL');
      await sequelize.query('ALTER TABLE ap_inbox ADD CONSTRAINT ap_inbox_pkey PRIMARY KEY (calendar_id, id)');
      return;
    }

    await rebuildSqliteKey(queryInterface, true);
  },

  /**
   * Return to a primary key on `id` alone.
   *
   * The old key holds one row per activity id, so every copy of an id after
   * the earliest-written one is deleted first: the rollback keeps exactly the
   * rows the old schema would have accepted (the first recipient's), and the
   * later recipients' rows are lost.
   */
  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    if (!(await keyedOnCalendar(queryInterface))) {
      return;
    }

    await sequelize.query(`
      DELETE FROM ap_inbox
       WHERE EXISTS (
         SELECT 1 FROM ap_inbox AS earlier
          WHERE earlier.id = ap_inbox.id
            AND (earlier."createdAt" < ap_inbox."createdAt"
                 OR (earlier."createdAt" = ap_inbox."createdAt" AND earlier.calendar_id < ap_inbox.calendar_id))
       )
    `);

    if (sequelize.getDialect() === 'postgres') {
      await sequelize.query('ALTER TABLE ap_inbox DROP CONSTRAINT ap_inbox_pkey');
      await sequelize.query('ALTER TABLE ap_inbox ADD CONSTRAINT ap_inbox_pkey PRIMARY KEY (id)');
      await sequelize.query('ALTER TABLE ap_inbox ALTER COLUMN calendar_id DROP NOT NULL');
      return;
    }

    await rebuildSqliteKey(queryInterface, false);
  },
};
