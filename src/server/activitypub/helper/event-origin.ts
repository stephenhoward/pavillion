/**
 * Event ownership by verified origin: whether the peer that authenticated an
 * activity is the instance the event object names as its own.
 *
 * The comparison keys on the verified origin, never on a host derived from the
 * self-asserted `actor` (DEC-013). It compares hosts, not registrable domains.
 *
 * It says nothing about the kind of actor. A remote editor's activity can name
 * the editor's own instance in both `id` and `attributedTo` and so match here;
 * a caller that must exclude editors checks that itself.
 */

import { instanceHostFromOrigin } from '@/server/common/helper/instance-host';

/**
 * Whether the verified origin's host equals the host of the event object's
 * `id`, and of its `attributedTo` when present. Fails closed: an absent or
 * unparseable origin or `id`, or a present `attributedTo` that is not a
 * parseable URL string, is a mismatch.
 *
 * @param apObject - Raw ActivityPub event object from the wire
 * @param verifiedOrigin - The origin verified at the ingest boundary, if known
 * @returns True only when every compared host equals the verified host
 */
export function verifiedOriginMatchesEvent(
  apObject: Record<string, any>,
  verifiedOrigin: string | null | undefined,
): boolean {
  const verifiedHost = instanceHostFromOrigin(verifiedOrigin ?? null);
  // An unparseable value reduces to '', so two of them would compare equal.
  if (!verifiedHost) {
    return false;
  }

  // The string check matters: `new URL` coerces a one-element array to a URL.
  const isOnVerifiedHost = (value: unknown): boolean =>
    typeof value === 'string' && instanceHostFromOrigin(value) === verifiedHost;

  return isOnVerifiedHost(apObject.id)
    && (apObject.attributedTo === undefined || isOnVerifiedHost(apObject.attributedTo));
}
