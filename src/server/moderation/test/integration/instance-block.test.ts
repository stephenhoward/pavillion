import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import config from 'config';

import { Account } from '@/common/model/account';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import ModerationService from '@/server/moderation/service/moderation';
import { BlockedInstanceEntity } from '@/server/moderation/entity/blocked_instance';
import { InstanceAlreadyBlockedError, InvalidDomainError } from '@/server/moderation/exceptions';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * Instance blocks are stored under the registrable domain of what the admin
 * entered, and a sending host is blocked when it or any parent down to its
 * ICANN registrable domain has a row. Run against a real database so the
 * `Op.in` lookup and the unique `domain` index are the ones in production.
 */
describe('Instance blocks by registrable domain (integration)', () => {
  let env: TestEnvironment;
  let service: ModerationService;
  let admin: Account;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const info = await accountService._setupAccount('instance-block-admin@pavillion.dev', 'testpassword');
    admin = info.account;

    service = new ModerationService(eventBus);
  });

  afterEach(async () => {
    await BlockedInstanceEntity.destroy({ where: {} });
  });

  afterAll(async () => {
    await env.cleanup();
  });

  async function seedLegacyRow(domain: string): Promise<void> {
    await BlockedInstanceEntity.create({
      domain,
      reason: 'legacy row',
      blocked_at: new Date(),
      blocked_by: admin.id,
    });
  }

  async function storedDomains(): Promise<string[]> {
    const rows = await BlockedInstanceEntity.findAll();
    return rows.map((row) => row.domain).sort();
  }

  it('stores and returns the registrable domain of the entered host', async () => {
    const blocked = await service.blockInstance('A1.Evil.Example', 'spam', admin.id);

    expect(blocked.domain).toBe('evil.example');
    expect(await storedDomains()).toEqual(['evil.example']);
  });

  it('blocks the registrable domain and every host below it, and nothing else', async () => {
    await service.blockInstance('evil.example', 'spam', admin.id);

    expect(await service.isInstanceBlocked('evil.example')).toBe(true);
    expect(await service.isInstanceBlocked('a1.evil.example')).toBe(true);
    expect(await service.isInstanceBlocked('x.a1.evil.example')).toBe(true);
    expect(await service.isInstanceBlocked('notevil.example')).toBe(false);
    expect(await service.isInstanceBlocked('evil.example.org')).toBe(false);
  });

  // The URL parser accepts hosts that strict DNS validation rejects.
  it.each([
    ['a label with a trailing hyphen', 'a-.evil.example'],
    ['a label with a leading hyphen', '-a.evil.example'],
  ])('blocks a host with %s under a blocked registrable domain', async (_label, host) => {
    await service.blockInstance('evil.example', 'spam', admin.id);

    expect(await service.isInstanceBlocked(host)).toBe(true);
  });

  it.each([
    ['a label with a trailing hyphen', 'a-.evil.example'],
    ['a label with a leading hyphen', '-a.evil.example'],
  ])('stores the registrable domain of an entered host with %s', async (_label, host) => {
    await expect(service.blockInstance(host, 'spam', admin.id))
      .resolves.toMatchObject({ domain: 'evil.example' });
    expect(await storedDomains()).toEqual(['evil.example']);
  });

  it('keeps tenants of a private-section suffix apart', async () => {
    const blocked = await service.blockInstance('alice.github.io', 'spam', admin.id);

    expect(blocked.domain).toBe('alice.github.io');
    expect(await service.isInstanceBlocked('alice.github.io')).toBe(true);
    expect(await service.isInstanceBlocked('bob.github.io')).toBe(false);
  });

  it.each([
    ['a bare private-section suffix', 'github.io'],
    ['a bare ICANN suffix', 'co.uk'],
    ['a domain with an empty label', 'evil..example'],
    ['a host under this instance\'s own registrable domain', `cal.${config.get<string>('domain')}`],
  ])('refuses %s without storing a row', async (_label, domain) => {
    await expect(service.blockInstance(domain, 'spam', admin.id)).rejects.toThrow(InvalidDomainError);
    expect(await storedDomains()).toEqual([]);
  });

  it('refuses a subdomain of an already-blocked registrable domain as already blocked', async () => {
    await service.blockInstance('evil.example', 'spam', admin.id);

    await expect(service.blockInstance('a2.evil.example', 'spam', admin.id))
      .rejects.toThrow(InstanceAlreadyBlockedError);
    expect(await storedDomains()).toEqual(['evil.example']);
  });

  it('honours a legacy subdomain row without widening it, and still lets its parent be blocked', async () => {
    await seedLegacyRow('a1.evil.example');

    expect(await service.isInstanceBlocked('a1.evil.example')).toBe(true);
    expect(await service.isInstanceBlocked('x.a1.evil.example')).toBe(true);
    expect(await service.isInstanceBlocked('a2.evil.example')).toBe(false);

    const blocked = await service.blockInstance('evil.example', 'spam', admin.id);

    expect(blocked.domain).toBe('evil.example');
    expect(await storedDomains()).toEqual(['a1.evil.example', 'evil.example']);
  });

  it('honours a legacy row on a bare private-section suffix', async () => {
    await seedLegacyRow('github.io');

    expect(await service.isInstanceBlocked('alice.github.io')).toBe(true);
  });

  it('refuses a new block covered by a legacy parent row', async () => {
    await seedLegacyRow('github.io');

    await expect(service.blockInstance('alice.github.io', 'spam', admin.id))
      .rejects.toThrow(InstanceAlreadyBlockedError);
    expect(await storedDomains()).toEqual(['github.io']);
  });

  it('unblocks exactly the named row, without reducing it to a key', async () => {
    await seedLegacyRow('a1.evil.example');
    await service.blockInstance('other.example', 'spam', admin.id);

    await service.unblockInstance('a1.evil.example');

    expect(await storedDomains()).toEqual(['other.example']);
    expect(await service.isInstanceBlocked('a1.evil.example')).toBe(false);
  });
});
