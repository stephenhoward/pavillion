import type { Sequelize } from 'sequelize';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];

/**
 * Throws unless the instance points at a database that may be erased:
 * in-memory SQLite, or a database named `*_test` on this machine.
 *
 * Reads the instance rather than the configuration, because the instance is
 * what gets erased and it carries Sequelize's own defaults.
 */
export function assertDisposableTestDatabase(sequelize: Sequelize): void {
  const dialect = sequelize.getDialect();
  const database = String(sequelize.getDatabaseName() ?? '');
  const { host } = (sequelize as any).config;
  const { storage } = (sequelize as any).options;

  const disposable = dialect === 'sqlite'
    ? storage === ':memory:'
    : database.endsWith('_test') && LOOPBACK_HOSTS.includes(host);

  if (!disposable) {
    throw new Error(
      'Refusing to erase a database that is not a test database '
      + `(dialect "${dialect}", database "${database}", host "${host ?? ''}", storage "${storage ?? ''}"). `
      + 'Use in-memory SQLite, or a database named *_test on localhost. Check the DB_* environment variables.',
    );
  }
}
