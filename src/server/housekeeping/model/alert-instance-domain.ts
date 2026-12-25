import config from 'config';

/**
 * The domain an administrator alert email uses to name its instance.
 *
 * Read from configuration, not from the instance's stored name: these alerts
 * must still render when the database is failing.
 */
export function alertInstanceDomain(): string {
  return config.get<string>('domain');
}
