/**
 * Instance Host Utilities
 *
 * Defines "which instance is this host" for every instance-level gate. The
 * rule: an instance-level gate (throttle, block, report cap) keys on
 * `instanceDomainKey` of the sending host, so a peer cannot step around it by
 * minting subdomains (`a1.evil.example`, `a2.evil.example`, ...).
 *
 * The key is the host's registrable domain per the Public Suffix List,
 * including the list's private section, so tenants of a provider listed there
 * (`alice.github.io`, `bob.github.io`) stay apart. Tenants of a provider that
 * is not on the list share one key; that is an accepted cost. The list ships
 * inside `tldts`, so there is no runtime fetch; it changes only when the
 * dependency is upgraded.
 *
 * Keys use the hostname, never the host: a port is not part of any key.
 *
 * `src/server/calendar/service/import/hostname.ts` also consults the Public
 * Suffix List, but answers a different question (is a host strictly below its
 * public suffix, for import ownership verification). It is separate by
 * design; do not merge the two.
 */

import { getDomain } from 'tldts';

/**
 * Lowercases a hostname and strips exactly one trailing dot (the DNS root).
 * An empty string stays empty.
 */
export function normalizeInstanceHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

/**
 * Returns the normalized hostname of an origin such as `https://host:port`,
 * without the port. Returns an empty string for null, an empty origin, or one
 * that does not parse as a URL.
 */
export function instanceHostFromOrigin(origin: string | null): string {
  if (!origin) {
    return '';
  }
  try {
    return normalizeInstanceHost(new URL(origin).hostname);
  }
  catch {
    return '';
  }
}

/**
 * Returns the registrable domain of a host, honouring the Public Suffix
 * List's private section, or null when the host has none: a bare suffix
 * (`co.uk`, `github.io`), `localhost`, an IP address, or a malformed host.
 *
 * Callers that must refuse a host with no registrable domain use this; gates
 * that only need a key use `instanceDomainKey`.
 */
export function instanceRegistrableDomain(host: string): string | null {
  const normalized = normalizeInstanceHost(host);
  if (!normalized) {
    return null;
  }
  return getDomain(normalized, { allowPrivateDomains: true });
}

/**
 * Returns the key an instance-level gate uses for a host: its registrable
 * domain (private section included), or the normalized host itself when it
 * has none.
 */
export function instanceDomainKey(host: string): string {
  return instanceRegistrableDomain(host) ?? normalizeInstanceHost(host);
}

/**
 * Returns the hosts a block lookup must check for a sending host: the
 * normalized host, then each parent domain, ending at its ICANN registrable
 * domain. Returns `[host]` when the host has no ICANN registrable domain, and
 * an empty list for an empty host.
 *
 * The walk deliberately stops at the ICANN boundary (the Public Suffix List
 * WITHOUT its private section), one level further than `instanceDomainKey`
 * reaches for a private-section tenant. Do not "fix" the asymmetry:
 * - legacy block rows such as `github.io` must keep matching
 *   `alice.github.io`;
 * - it tolerates list drift: a stored `masto.host` row still matches
 *   `x.masto.host` if a later tldts release lists `masto.host` as a private
 *   suffix.
 *
 * The walk is bounded by the host's label count, which DNS caps (a hostname
 * is at most 253 characters).
 */
export function instanceBlockLookupHosts(host: string): string[] {
  const normalized = normalizeInstanceHost(host);
  if (!normalized) {
    return [];
  }

  const stop = getDomain(normalized) ?? normalized;
  if (normalized !== stop && !normalized.endsWith(`.${stop}`)) {
    return [normalized];
  }

  const labels = normalized.split('.');
  const stopLabelCount = stop.split('.').length;
  const hosts: string[] = [];
  for (let i = 0; labels.length - i >= stopLabelCount; i++) {
    hosts.push(labels.slice(i).join('.'));
  }
  return hosts;
}
