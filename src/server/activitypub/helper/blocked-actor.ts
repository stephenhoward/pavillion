import { Op, type Transaction } from 'sequelize';

import { BlockedActorEntity } from '@/server/activitypub/entity/activitypub';
import { canonicalActorUri } from '@/server/activitypub/helper/actor-uri';

/**
 * Whether an actor may not follow a calendar: the calendar has blocked it, or
 * the whole instance has. Another calendar's block does not count.
 *
 * An actor URI with no canonical form counts as not blocked. Inbound
 * validation has already refused such an actor, and this check only ever adds
 * a refusal.
 *
 * @param calendarId - The calendar the actor wants to follow
 * @param actorUri - The actor's URI, as received
 * @param transaction - The transaction to read in, if any
 */
export async function isActorBlocked(
  calendarId: string,
  actorUri: string,
  transaction?: Transaction,
): Promise<boolean> {
  const canonicalUri = canonicalActorUri(actorUri);
  if (!canonicalUri) {
    return false;
  }

  const blocks = await BlockedActorEntity.count({
    where: {
      actor_uri: canonicalUri,
      calendar_id: { [Op.or]: [calendarId, null] },
    },
    transaction,
  });
  return blocks > 0;
}
