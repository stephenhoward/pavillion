import { describe, it, expect } from 'vitest';

import {
  normalizeInstanceHost,
  instanceHostFromOrigin,
  instanceRegistrableDomain,
  instanceDomainKey,
  instanceBlockLookupHosts,
} from '@/server/common/helper/instance-host';

// This is the only test file that asserts the Public Suffix List table. It
// relies on long-standing entries only: github.io (private section) and
// co.uk (ICANN section). `.example` is not on the list, so tldts's default
// `*` rule makes it a suffix and evil.example a registrable domain.

// The URL parser accepts hosts that strict DNS validation rejects; each of
// these still has a registrable domain.
const HOSTS_WITH_A_REGISTRABLE_DOMAIN: [string, string, string][] = [
  ['a label with a trailing hyphen', 'a-.evil.example', 'evil.example'],
  ['a label with a leading hyphen', '-a.evil.example', 'evil.example'],
  ['a label with an exclamation mark', 'a!b.evil.example', 'evil.example'],
  ['a label over 63 characters', `${'a'.repeat(70)}.evil.example`, 'evil.example'],
  ['a host over 255 characters', `${'a.'.repeat(200)}evil.example`, 'evil.example'],
  ['a host with an empty label left of its registrable domain', 'x..evil.example', 'evil.example'],
  ['a host with an empty label after a label with a trailing hyphen', 'a-..evil.example', 'evil.example'],
  ['a label with a trailing hyphen under a private-section tenant', 'a-.alice.github.io', 'alice.github.io'],
  ['a host with a trailing dot', 'evil.example.', 'evil.example'],
  ['a host with two trailing dots', 'evil.example..', 'evil.example'],
];

describe('normalizeInstanceHost', () => {
  it('returns the host lowercased with one trailing dot stripped', () => {
    expect(normalizeInstanceHost('EVIL.Example.')).toBe('evil.example');
  });

  it('returns an already-normal host unchanged', () => {
    expect(normalizeInstanceHost('evil.example')).toBe('evil.example');
  });

  it('returns a host with only one of two trailing dots stripped', () => {
    expect(normalizeInstanceHost('evil.example..')).toBe('evil.example.');
  });

  it('returns an empty string for an empty string', () => {
    expect(normalizeInstanceHost('')).toBe('');
  });
});

describe('instanceHostFromOrigin', () => {
  it('returns the normalized hostname without the port', () => {
    expect(instanceHostFromOrigin('https://A1.Evil.Example:8443')).toBe('a1.evil.example');
  });

  it('returns the hostname of an origin with no port', () => {
    expect(instanceHostFromOrigin('https://evil.example')).toBe('evil.example');
  });

  it('returns the hostname with a trailing dot stripped', () => {
    expect(instanceHostFromOrigin('https://evil.example.')).toBe('evil.example');
  });

  it('returns an empty string for null', () => {
    expect(instanceHostFromOrigin(null)).toBe('');
  });

  it('returns an empty string for an empty origin', () => {
    expect(instanceHostFromOrigin('')).toBe('');
  });

  it('returns an empty string for an unparseable origin', () => {
    expect(instanceHostFromOrigin('not a url')).toBe('');
  });
});

describe('instanceRegistrableDomain', () => {
  it('returns the registrable domain of a subdomain', () => {
    expect(instanceRegistrableDomain('a1.evil.example')).toBe('evil.example');
  });

  it('returns a private-section tenant as its own registrable domain', () => {
    expect(instanceRegistrableDomain('alice.github.io')).toBe('alice.github.io');
  });

  it('returns null for a private-section suffix', () => {
    expect(instanceRegistrableDomain('github.io')).toBeNull();
  });

  it('returns null for an ICANN suffix', () => {
    expect(instanceRegistrableDomain('co.uk')).toBeNull();
  });

  it('returns null for a host with an empty label', () => {
    expect(instanceRegistrableDomain('evil..example')).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(instanceRegistrableDomain('')).toBeNull();
  });

  it('returns null for an IPv6 address', () => {
    expect(instanceRegistrableDomain('[::1]')).toBeNull();
  });

  it('returns null for a host with an empty label inside its registrable domain', () => {
    expect(instanceRegistrableDomain('a.evil..example')).toBeNull();
  });

  it.each(HOSTS_WITH_A_REGISTRABLE_DOMAIN)('returns the registrable domain for %s', (_label, host, domain) => {
    expect(instanceRegistrableDomain(host)).toBe(domain);
  });
});

describe('instanceDomainKey', () => {
  it('returns the registrable domain for a subdomain', () => {
    expect(instanceDomainKey('a1.evil.example')).toBe('evil.example');
  });

  it('returns the registrable domain for a deeper subdomain with case and trailing dot', () => {
    expect(instanceDomainKey('X.A1.evil.example.')).toBe('evil.example');
  });

  it('returns distinct keys for two private-section tenants', () => {
    expect(instanceDomainKey('alice.github.io')).toBe('alice.github.io');
    expect(instanceDomainKey('bob.github.io')).toBe('bob.github.io');
  });

  it('returns the registrable domain under an ICANN multi-label suffix', () => {
    expect(instanceDomainKey('foo.co.uk')).toBe('foo.co.uk');
    expect(instanceDomainKey('www.foo.co.uk')).toBe('foo.co.uk');
  });

  it('returns a bare suffix as itself', () => {
    expect(instanceDomainKey('co.uk')).toBe('co.uk');
    expect(instanceDomainKey('github.io')).toBe('github.io');
  });

  it('returns localhost as itself', () => {
    expect(instanceDomainKey('localhost')).toBe('localhost');
  });

  it('returns an IP address as itself', () => {
    expect(instanceDomainKey('127.0.0.1')).toBe('127.0.0.1');
  });

  it('returns an empty string for an empty string', () => {
    expect(instanceDomainKey('')).toBe('');
  });

  it('returns an IPv6 address as itself', () => {
    expect(instanceDomainKey('[::1]')).toBe('[::1]');
  });

  it('returns a host with an empty label inside its registrable domain as itself', () => {
    expect(instanceDomainKey('a.evil..example')).toBe('a.evil..example');
  });

  it.each(HOSTS_WITH_A_REGISTRABLE_DOMAIN)('returns the registrable domain for %s', (_label, host, domain) => {
    expect(instanceDomainKey(host)).toBe(domain);
  });
});

describe('instanceBlockLookupHosts', () => {
  it('returns the host and each parent down to the registrable domain', () => {
    expect(instanceBlockLookupHosts('x.a1.evil.example')).toEqual([
      'x.a1.evil.example',
      'a1.evil.example',
      'evil.example',
    ]);
  });

  it('returns the walk for a normalized host', () => {
    expect(instanceBlockLookupHosts('A1.Evil.Example.')).toEqual([
      'a1.evil.example',
      'evil.example',
    ]);
  });

  it('returns a walk through a private-section tenant down to the ICANN registrable domain', () => {
    expect(instanceBlockLookupHosts('alice.github.io')).toEqual([
      'alice.github.io',
      'github.io',
    ]);
  });

  it('returns only the registrable domain when the host is one', () => {
    expect(instanceBlockLookupHosts('evil.example')).toEqual(['evil.example']);
  });

  it('returns a bare ICANN suffix as the only entry', () => {
    expect(instanceBlockLookupHosts('co.uk')).toEqual(['co.uk']);
  });

  it('returns localhost as the only entry', () => {
    expect(instanceBlockLookupHosts('localhost')).toEqual(['localhost']);
  });

  it('returns an IP address as the only entry', () => {
    expect(instanceBlockLookupHosts('127.0.0.1')).toEqual(['127.0.0.1']);
  });

  it('returns an empty list for an empty string', () => {
    expect(instanceBlockLookupHosts('')).toEqual([]);
  });

  it('returns a bare private-section suffix as the only entry', () => {
    expect(instanceBlockLookupHosts('github.io')).toEqual(['github.io']);
  });

  it('returns an IPv6 address as the only entry', () => {
    expect(instanceBlockLookupHosts('[::1]')).toEqual(['[::1]']);
  });

  it('returns a host with two trailing dots as the only entry', () => {
    expect(instanceBlockLookupHosts('evil.example..')).toEqual(['evil.example.']);
  });

  // The URL parser accepts hosts that strict DNS validation rejects.
  it.each([
    ['a label with a trailing hyphen', 'a-.evil.example'],
    ['a label with a leading hyphen', '-a.evil.example'],
    ['a label with an exclamation mark', 'a!b.evil.example'],
  ])('returns the host and its registrable domain for %s', (_label, host) => {
    expect(instanceBlockLookupHosts(host)).toEqual([host, 'evil.example']);
  });

  it('returns the full walk for a host of exactly 253 characters', () => {
    const host = `aa.${'a.'.repeat(119)}evil.example`;
    expect(host).toHaveLength(253);

    const hosts = instanceBlockLookupHosts(host);

    expect(hosts).toHaveLength(121);
    expect(hosts[0]).toBe(host);
    expect(hosts[hosts.length - 1]).toBe('evil.example');
  });

  it('returns only the registrable domain for a host of 254 characters', () => {
    const host = `${'a.'.repeat(121)}evil.example`;
    expect(host).toHaveLength(254);

    expect(instanceBlockLookupHosts(host)).toEqual(['evil.example']);
  });

  it('returns the private-section tenant and then the ICANN registrable domain for a host over 253 characters', () => {
    const host = `${'a.'.repeat(120)}alice.github.io`;
    expect(host).toHaveLength(255);

    expect(instanceBlockLookupHosts(host)).toEqual(['alice.github.io', 'github.io']);
  });

  it('returns one entry for a host of several thousand labels', () => {
    expect(instanceBlockLookupHosts(`${'a.'.repeat(5000)}evil.example`)).toEqual(['evil.example']);
  });
});
