import { Sequelize, DataTypes } from 'sequelize';
import {
  createTableIfNotExists,
  tableExists,
} from '../src/server/common/migrations/helpers.js';

/**
 * Create backup_offsite_copy_state — the worker's record of whether off-host
 * backup copies are enabled and when one last succeeded.
 *
 * Copies run in the worker, so the web process (admin status panel, metrics
 * endpoint) learns their state by reading it back from here.
 *
 * Design:
 * - state_key is the primary key and always holds 'offsite_copy': one row,
 *   upserted in place rather than appended. Only a success writes
 *   last_success_at, so overwriting loses nothing a consumer reads.
 * - Not a column on backup_metadata. RetentionService prunes those rows under
 *   GFS retention, so once copies stopped, the last copied backup would
 *   eventually be pruned and a stale signal would become an absent one, which
 *   a monitor reads as "off".
 * - last_success_at is nullable: copies can be enabled before any has succeeded.
 * - written_at is explicit rather than a Sequelize updatedAt, because it is
 *   read as data (the time of the last state write of either kind), not as row
 *   bookkeeping.
 */
export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await createTableIfNotExists(queryInterface, 'backup_offsite_copy_state', {
      state_key: {
        type: DataTypes.STRING,
        primaryKey: true,
        allowNull: false,
      },
      enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
      },
      last_success_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      written_at: {
        type: DataTypes.DATE,
        allowNull: false,
      },
    });
  },

  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    if (await tableExists(queryInterface, 'backup_offsite_copy_state')) {
      await queryInterface.dropTable('backup_offsite_copy_state');
    }
  },
};
