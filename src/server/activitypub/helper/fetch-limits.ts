/**
 * Response-body byte caps for outbound ActivityPub fetches of actor-shaped
 * documents.
 *
 * Lives in a helper module rather than a service so that both the inbox
 * signature middleware (`helper/http_signature.ts`) and the follow service
 * (`service/members.ts`) can share one number without a helper importing
 * from a service.
 *
 * `ACTOR_PROFILE_MAX_BYTES` is defined in `@/server/common/constants`, because
 * the calendar domain's remote-editor lookup fetches actor documents too, and
 * is re-exported here for the ActivityPub callers.
 */

export { ACTOR_PROFILE_MAX_BYTES } from '@/server/common/constants';
import { ACTOR_PROFILE_MAX_BYTES } from '@/server/common/constants';

/**
 * Response-body byte cap for the reply to an activity we POST to a peer's
 * inbox. Delivery ignores the body (a typical reply is empty or a short
 * acknowledgement), so this only has to be larger than any legitimate one and
 * small enough that a hostile inbox cannot stream into memory through us.
 */
export const DELIVERY_RESPONSE_MAX_BYTES = 65_536;

/**
 * Response-body byte cap for the reply to a signed delivery whose caller reads
 * the body (a created event's document, as `createRemoteEventViaActivityPub`
 * does). Sized as the actor-document cap: an event document with per-language
 * content is the same order of size, and well above the ignored-reply cap.
 */
export const SIGNED_DELIVERY_RESPONSE_MAX_BYTES = ACTOR_PROFILE_MAX_BYTES;
