import { Sequelize, DataTypes } from 'sequelize';

/**
 * Widen account_invitation.message from VARCHAR(255) to TEXT.
 *
 * Invitation messages may be up to 1000 characters, which PostgreSQL
 * rejects in a VARCHAR(255) column.
 */
export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await queryInterface.changeColumn('account_invitation', 'message', {
      type: DataTypes.TEXT,
      allowNull: true,
    });
  },

  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await queryInterface.changeColumn('account_invitation', 'message', {
      type: DataTypes.STRING,
      allowNull: true,
    });
  },
};
