import { AS_PUBLIC } from '@/server/activitypub/model/base';
import { addressList } from '@/server/activitypub/helper/outbox';

/**
 * The forms of the public collection's id. ActivityPub section 5.6 asks
 * consumers that do not process JSON-LD to treat the three as equivalent.
 */
const PUBLIC_ADDRESSES: readonly string[] = [AS_PUBLIC, 'as:Public', 'Public'];

/**
 * Whether an address is the ActivityStreams public collection.
 *
 * @param uri - One entry of a `to` or `cc`
 */
export function isPublicAddress(uri: string): boolean {
  return PUBLIC_ADDRESSES.includes(uri);
}

/** The string entries of a copy's `to` and `cc`; empty for any other shape. */
function addressesOf(copy: unknown): string[] {
  if (typeof copy !== 'object' || copy === null) {
    return [];
  }
  const { to, cc } = copy as { to?: unknown; cc?: unknown };
  return [...addressList(to), ...addressList(cc)];
}

/**
 * Whether an inbound activity is addressed to the public: as:Public is named
 * in `to` or `cc`.
 *
 * An activity and the object embedded in it can each carry addressing. Every
 * copy that does must name as:Public, so neither widens the other; a copy with
 * none (absent, empty, or a string object) leaves the answer to the other.
 * With no addressing at all the answer is false. `bto`, `bcc` and entries that
 * are not strings are ignored, and malformed input never throws.
 *
 * This deliberately differs from `isPublicOutboxActivity` (DEC-024), and the
 * two must never be unified. That one classifies Pavillion's own outbox rows,
 * where addressing the calendar's followers collection counts as public. This
 * one reads untrusted peer input, where only as:Public does and a followers
 * collection is not public.
 *
 * @param activity - The inbound activity
 * @param object - The object embedded in it, when it carries one
 */
export function isPubliclyAddressed(activity: unknown, object?: unknown): boolean {
  const addressedCopies = [addressesOf(activity), addressesOf(object)]
    .filter(addresses => addresses.length > 0);
  return addressedCopies.length > 0
    && addressedCopies.every(addresses => addresses.some(isPublicAddress));
}

/**
 * Whether an inbound event is addressed quietly: as:Public is named in `cc`
 * and not in `to`.
 *
 * When the object carries addressing, the object decides; otherwise (absent,
 * empty, or a string object) the envelope does. `bto`, `bcc` and entries that
 * are not strings are ignored, and malformed input is false, never a throw.
 *
 * This is not the converse of {@link isPubliclyAddressed}, and the two must
 * never be merged. That one asks whether an activity may be treated as public,
 * so every addressed copy must agree. This one asks how the event's owner
 * addressed the event, which the event's own copy answers alone.
 *
 * @param activity - The inbound activity, or the event itself when it was
 *   fetched and has no envelope
 * @param object - The object embedded in the activity, when it carries one
 */
export function isQuietlyAddressed(activity: unknown, object?: unknown): boolean {
  const deciding = addressesOf(object).length > 0 ? object : activity;
  if (typeof deciding !== 'object' || deciding === null) {
    return false;
  }
  const { to, cc } = deciding as { to?: unknown; cc?: unknown };
  return addressList(cc).some(isPublicAddress) && !addressList(to).some(isPublicAddress);
}
