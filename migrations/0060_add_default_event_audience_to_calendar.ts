import { Sequelize, DataTypes } from 'sequelize';
import {
  addColumnIfNotExists,
  removeColumnIfExists,
} from '../src/server/common/migrations/helpers.js';

/**
 * Add `default_event_audience` ('open' | 'not_open') to the calendar table: the
 * audience the calendar's new events start with.
 *
 * NOT NULL with a default, so existing rows read as open with no backfill.
 */
export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await addColumnIfNotExists(queryInterface, 'calendar', 'default_event_audience', {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: 'open',
    });
  },

  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await removeColumnIfExists(queryInterface, 'calendar', 'default_event_audience');
  },
};
