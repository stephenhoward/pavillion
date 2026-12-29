import { Op, type Transaction } from 'sequelize';

import { BlockedActorEntity } from '@/server/activitypub/entity/activitypub';
import { canonicalActorUri } from '@/server/activitypub/helper/actor-uri';
import db from '@/server/common/entity/db';

/**
 * Holds an actor's follows still until the transaction ends, so that blocking
 * the actor and answering its Follow run one after the other. Both take this
 * before they read the blocks or the followers.
 *
 * The lock is on the canonical URI rather than on the stored actor row: a block
 * may name an actor with no row yet, and one actor can have several rows, under
 * other forms of its URI. What is read after it must see what committed while
 * it waited, which READ COMMITTED, PostgreSQL's default, gives.
 *
 * Does nothing on SQLite, which has no such lock.
 *
 * @param canonicalUri - The actor's URI in canonical form
 * @param transaction - The transaction that holds the lock
 */
export async function lockActorFollows(canonicalUri: string, transaction: Transaction): Promise<void> {
  if (db.getDialect() !== 'postgres') {
    return;
  }
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', { bind: [canonicalUri], transaction });
}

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
