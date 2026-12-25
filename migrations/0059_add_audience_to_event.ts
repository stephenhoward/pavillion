import { Sequelize, DataTypes } from 'sequelize';
import {
  addColumnIfNotExists,
  removeColumnIfExists,
} from '../src/server/common/migrations/helpers.js';

/**
 * Add `audience` ('open' | 'not_open') to the event table: who can attend.
 *
 * It is a label and a repost preference, never access control. The event is
 * public either way.
 *
 * NOT NULL with a default, so existing rows read as open with no backfill.
 */
export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await addColumnIfNotExists(queryInterface, 'event', 'audience', {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: 'open',
    });
  },

  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await removeColumnIfExists(queryInterface, 'event', 'audience');
  },
};
