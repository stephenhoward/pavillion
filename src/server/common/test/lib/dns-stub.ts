/**
 * Keeps the integration tests off the network's resolver. Wired in as a
 * `setupFiles` entry in vitest.integration.config.ts.
 *
 * Tests deliver to made-up federation hosts, and delivery resolves each one to
 * check it is not private. A slow resolver then delays the ActivityPub handlers
 * past the tests' bounded waits. So every hostname fails at once with
 * ENOTFOUND; only IP literals and `localhost`, which need no query, reach the
 * real lookup.
 *
 * A test that needs a made-up name to resolve adds its own file-level
 * `vi.mock('dns')`, as the users of `activitypub/test/helper/pinned-dns.ts` do.
 *
 * The real module object is patched, not mocked, so lookups made by
 * dependencies and by Node's own socket code are covered too. `dns.resolve*`
 * is not covered.
 */
import dns from 'node:dns';
import net from 'node:net';
import { promisify } from 'node:util';

type LookupFunction = (hostname: string, ...rest: unknown[]) => unknown;

const realLookup = dns.lookup as unknown as LookupFunction;
const realPromisesLookup = dns.promises.lookup as unknown as LookupFunction;

function isLocal(hostname: string): boolean {
  return net.isIP(hostname) !== 0 || hostname === 'localhost';
}

function notFound(hostname: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
    code: 'ENOTFOUND',
    syscall: 'getaddrinfo',
    hostname,
  });
}

function stubLookup(hostname: string, ...rest: unknown[]): unknown {
  if (isLocal(hostname)) {
    return realLookup(hostname, ...rest);
  }
  const callback = rest[rest.length - 1] as (error: NodeJS.ErrnoException) => void;
  process.nextTick(callback, notFound(hostname));
  return {};
}

async function stubPromisesLookup(hostname: string, ...rest: unknown[]): Promise<unknown> {
  if (isLocal(hostname)) {
    return realPromisesLookup(hostname, ...rest);
  }
  throw notFound(hostname);
}

// Without this, promisify(dns.lookup) would resolve to the bare address string
// instead of the `{ address, family }` shape the real one gives.
Object.defineProperty(stubLookup, promisify.custom, { value: stubPromisesLookup });

dns.lookup = stubLookup as unknown as typeof dns.lookup;
dns.promises.lookup = stubPromisesLookup as unknown as typeof dns.promises.lookup;
