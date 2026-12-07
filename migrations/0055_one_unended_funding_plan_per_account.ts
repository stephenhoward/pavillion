import { Sequelize, QueryTypes, Op } from 'sequelize';
import {
  addIndexIfNotExists,
  removeIndexIfExists,
} from '../src/server/common/migrations/helpers.js';

/**
 * Enforce the funding plan lifecycle's uniqueness rules in the database.
 *
 *  - idx_funding_plan_one_unended_per_account: an account holds at most one
 *    plan that is not cancelled (DEC-022). The predicate is "not cancelled",
 *    never "active": a past-due or suspended plan is still being collected, so
 *    a second plan beside it would double-charge.
 *  - idx_funding_plan_one_per_provider_subscription: one local plan per
 *    provider subscription, so a replayed checkout cannot mint a second row.
 *  - idx_funding_event_one_per_provider_event: one row per provider event, the
 *    key webhook processing dedupes on.
 *
 * The names and predicate match the declarations on FundingPlanEntity and
 * FundingEventEntity, so a synced schema and a migrated one carry the same
 * indexes.
 *
 * Pre-flight rather than repair: which of two live plans an account keeps,
 * and which local row a provider subscription or event belongs to, is a
 * billing judgement with the provider's records as the source of truth — not
 * something a migration may infer (the 0042 precedent). So this refuses, names
 * the offending ids, and adds no index. A plan with no status is refused too:
 * NULL <> 'cancelled' is not true, so the partial index would never see it and
 * it could sit beside any later plan unchecked.
 *
 * The refusal names ids only — no email, amount or status — because its text
 * lands in deploy logs.
 */
export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    const accounts = await sequelize.query<{ account_id: string }>(
      `SELECT account_id
         FROM funding_plan
        WHERE account_id IS NOT NULL
          AND status <> 'cancelled'
        GROUP BY account_id
       HAVING COUNT(*) > 1`,
      { type: QueryTypes.SELECT },
    );
    const plansWithoutStatus = await sequelize.query<{ id: string }>(
      'SELECT id FROM funding_plan WHERE status IS NULL',
      { type: QueryTypes.SELECT },
    );
    const subscriptions = await sequelize.query<{ provider_subscription_id: string }>(
      `SELECT provider_subscription_id
         FROM funding_plan
        WHERE provider_subscription_id IS NOT NULL
        GROUP BY provider_subscription_id
       HAVING COUNT(*) > 1`,
      { type: QueryTypes.SELECT },
    );
    const events = await sequelize.query<{ provider_event_id: string }>(
      `SELECT provider_event_id
         FROM funding_event
        WHERE provider_event_id IS NOT NULL
        GROUP BY provider_event_id
       HAVING COUNT(*) > 1`,
      { type: QueryTypes.SELECT },
    );

    const problems: string[] = [];
    if (accounts.length > 0) {
      problems.push(
        'accounts holding more than one plan that is not cancelled (funding_plan.account_id): '
        + accounts.map((row) => row.account_id).join(', '),
      );
    }
    if (plansWithoutStatus.length > 0) {
      problems.push(
        'plans with no status (funding_plan.id): '
        + plansWithoutStatus.map((row) => row.id).join(', '),
      );
    }
    if (subscriptions.length > 0) {
      problems.push(
        'provider subscriptions held by more than one plan (funding_plan.provider_subscription_id): '
        + subscriptions.map((row) => row.provider_subscription_id).join(', '),
      );
    }
    if (events.length > 0) {
      problems.push(
        'provider events recorded more than once (funding_event.provider_event_id): '
        + events.map((row) => row.provider_event_id).join(', '),
      );
    }

    if (problems.length > 0) {
      throw new Error(
        'Cannot enforce one unended funding plan per account: existing rows already break it. '
        + 'Choosing which plan an account keeps, and which row a provider subscription or event '
        + 'belongs to, is a billing decision to make by hand; the payment provider\'s own records '
        + 'are the source of truth. Resolve these first. '
        + problems.join('; '),
      );
    }

    await addIndexIfNotExists(queryInterface, 'funding_plan', ['account_id'], {
      name: 'idx_funding_plan_one_unended_per_account',
      unique: true,
      where: { status: { [Op.ne]: 'cancelled' } },
    });
    await addIndexIfNotExists(queryInterface, 'funding_plan', ['provider_subscription_id'], {
      name: 'idx_funding_plan_one_per_provider_subscription',
      unique: true,
    });
    await addIndexIfNotExists(queryInterface, 'funding_event', ['provider_event_id'], {
      name: 'idx_funding_event_one_per_provider_event',
      unique: true,
    });
  },

  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await removeIndexIfExists(queryInterface, 'funding_event', 'idx_funding_event_one_per_provider_event');
    await removeIndexIfExists(queryInterface, 'funding_plan', 'idx_funding_plan_one_per_provider_subscription');
    await removeIndexIfExists(queryInterface, 'funding_plan', 'idx_funding_plan_one_unended_per_account');
  },
};
