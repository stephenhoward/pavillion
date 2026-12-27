import { Sequelize, DataTypes } from 'sequelize';
import {
  addIndexIfNotExists,
  createTableIfNotExists,
  tableExists,
} from '../src/server/common/migrations/helpers.js';

/**
 * Create ap_blocked_actor: ActivityPub actors refused as followers, by one
 * calendar or, where calendar_id is null, by the whole instance.
 *
 * Design:
 * - actor_uri holds the canonical form (canonicalActorUri), so a lookup is a
 *   plain equality.
 * - Two unique indexes, because NULLs compare as distinct: the pair index
 *   would admit any number of instance-wide rows for one actor, so a partial
 *   index holds those to one.
 * - No column records which account blocked.
 * - A row lives until the block is undone or its calendar is deleted
 *   (cascade); instance-wide rows live until an administrator undoes them.
 *
 * The names and predicate match the declarations on BlockedActorEntity, so a
 * synced schema and a migrated one carry the same indexes.
 */
export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await createTableIfNotExists(queryInterface, 'ap_blocked_actor', {
      id: {
        type: DataTypes.UUID,
        primaryKey: true,
        allowNull: false,
      },
      actor_uri: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      calendar_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: {
          model: 'calendar',
          key: 'id',
        },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      createdAt: {
        type: DataTypes.DATE,
        allowNull: false,
      },
      updatedAt: {
        type: DataTypes.DATE,
        allowNull: false,
      },
    });

    await addIndexIfNotExists(queryInterface, 'ap_blocked_actor', ['calendar_id', 'actor_uri'], {
      name: 'idx_ap_blocked_actor_calendar_actor',
      unique: true,
    });
    await addIndexIfNotExists(queryInterface, 'ap_blocked_actor', ['actor_uri'], {
      name: 'idx_ap_blocked_actor_instance_wide',
      unique: true,
      where: { calendar_id: null },
    });
  },

  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    if (await tableExists(queryInterface, 'ap_blocked_actor')) {
      await queryInterface.dropTable('ap_blocked_actor');
    }
  },
};
