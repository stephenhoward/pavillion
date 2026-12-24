import { Sequelize, DataTypes } from 'sequelize';
import {
  addColumnIfNotExists,
  removeColumnIfExists,
} from '../src/server/common/migrations/helpers.js';

/**
 * Add the whole-event `status` ('scheduled' | 'cancelled') to the event table.
 *
 * It covers the event as a whole. Cancelling one date of a series is separate
 * and stays in event_schedule rows.
 *
 * NOT NULL with a default, so existing rows read as scheduled with no backfill.
 */
export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await addColumnIfNotExists(queryInterface, 'event', 'status', {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: 'scheduled',
    });
  },

  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await removeColumnIfExists(queryInterface, 'event', 'status');
  },
};
