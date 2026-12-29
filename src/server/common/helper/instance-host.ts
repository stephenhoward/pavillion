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
 * A key must exist for every host a URL can name, including hosts that break
 * strict DNS spelling (a label that starts or ends with a hyphen, an odd
 * character, a label over 63 characters, a host over 255). Such a host keys
 * on its registrable domain like any other. `evil..example` has no
 * registrable domain, so `isHostBlocked` (`activitypub/helper/blocked-host.ts`),
 * which the inbox and the outbox both use, checks for empty labels before it
 * asks the block list.
 *
 * `src/server/calendar/service/import/hostname.ts` also consults the Public
 * Suffix List, but answers a different question (is a host strictly below its
 * public suffix, for import ownership verification). It is separate by
 * design; do not merge the two.
 */

import { getDomain } from 'tldts';

/** The DNS limit on a host name's length. */
const MAX_HOSTNAME_LENGTH = 253;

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
 * Returns the registrable domain of a normalized host per the Public Suffix
 * List, with or without its private section, or null when it has none.
 *
 * The URL parser accepts hosts that strict DNS validation rejects, so
 * hostname validation is off: every host a URL can name needs a key. The
 * library answers `.example` for `evil..example`; that is not a domain, so it
 * is null.
 */
function registrableDomain(host: string, allowPrivateDomains: boolean): string | null {
  const domain = getDomain(host, { allowPrivateDomains, validateHostname: false });
  return domain && !domain.startsWith('.') ? domain : null;
}

/**
 * Returns the registrable domain of a host, honouring the Public Suffix
 * List's private section, or null when the host has none: a bare suffix
 * (`co.uk`, `github.io`), `localhost`, an IP address, or a host with an empty
 * label inside its registrable domain (`evil..example`).
 *
 * Callers that must refuse a host with no registrable domain use this; gates
 * that only need a key use `instanceDomainKey`.
 */
export function instanceRegistrableDomain(host: string): string | null {
  const normalized = normalizeInstanceHost(host);
  if (!normalized) {
    return null;
  }
  return registrableDomain(normalized, true);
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
 * A host longer than DNS allows (253 characters) is not walked label by
 * label; it returns its registrable domain only, preceded by its
 * private-section registrable domain when that differs, so a block stored on
 * a private-section tenant still matches. That keeps the result to at most
 * two entries whatever the host's length.
 */
export function instanceBlockLookupHosts(host: string): string[] {
  const normalized = normalizeInstanceHost(host);
  if (!normalized) {
    return [];
  }

  const stop = registrableDomain(normalized, false) ?? normalized;
  if (normalized !== stop && !normalized.endsWith(`.${stop}`)) {
    return [normalized];
  }

  // A host longer than DNS allows is not walked label by label; it returns
  // its registrable domain only.
  if (normalized.length > MAX_HOSTNAME_LENGTH) {
    const tenant = instanceRegistrableDomain(normalized);
    return tenant && tenant !== stop ? [tenant, stop] : [stop];
  }

  const labels = normalized.split('.');
  const stopLabelCount = stop.split('.').length;
  const hosts: string[] = [];
  for (let i = 0; labels.length - i >= stopLabelCount; i++) {
    hosts.push(labels.slice(i).join('.'));
  }
  return hosts;
}
