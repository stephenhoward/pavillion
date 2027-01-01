/**
 * The headers Pavillion sends when it fetches a peer's ActivityPub documents.
 *
 * Lives in `common/` because the calendar domain fetches actor documents too,
 * and may not import ActivityPub internals.
 */

/** Accept value for ActivityPub content negotiation. */
export const ACTIVITYPUB_ACCEPT = 'application/activity+json';

/** User-Agent for federation requests. No version or instance hostname. */
export const FEDERATION_USER_AGENT = 'Pavillion ActivityPub Server';

/**
 * Headers for an ActivityPub GET. Returns a new object on each call, so a
 * caller may add its own headers (such as Signature and Date) to it.
 */
export function activityPubGetHeaders(): Record<string, string> {
  return {
    'Accept': ACTIVITYPUB_ACCEPT,
    'User-Agent': FEDERATION_USER_AGENT,
  };
}
