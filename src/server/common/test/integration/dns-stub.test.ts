import dns from 'node:dns';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

import { validateUrlNotPrivate } from '@/server/common/helper/ip-validation';

describe('integration DNS stub', () => {
  it('should fail a hostname lookup with ENOTFOUND', async () => {
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      dns.lookup('remotedomain', { all: true }, (err) => resolve(err));
    });

    expect(error?.code).toBe('ENOTFOUND');
  });

  it('should reject a promisified hostname lookup with ENOTFOUND', async () => {
    await expect(promisify(dns.lookup)('remotedomain', { all: true }))
      .rejects.toMatchObject({ code: 'ENOTFOUND' });
  });

  it('should still answer an IP literal', async () => {
    const address = await new Promise<string>((resolve, reject) => {
      dns.lookup('127.0.0.1', (err, result) => (err ? reject(err) : resolve(result)));
    });

    expect(address).toBe('127.0.0.1');
  });

  it('should leave an unresolved hostname passing URL validation', async () => {
    await expect(validateUrlNotPrivate('https://remotedomain/inbox')).resolves.toBe(true);
  });

  it('should still reject private and localhost URLs', async () => {
    await expect(validateUrlNotPrivate('https://10.0.0.5/inbox')).rejects.toThrow();
    await expect(validateUrlNotPrivate('https://localhost/inbox')).rejects.toThrow();
  });
});
