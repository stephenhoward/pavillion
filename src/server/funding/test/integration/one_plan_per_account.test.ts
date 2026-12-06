import { describe, it, expect, beforeEach } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { UniqueConstraintError } from 'sequelize';
import db from '@/server/common/entity/db';
import { ProviderConfigEntity } from '@/server/funding/entity/provider_config';
import { FundingPlanEntity } from '@/server/funding/entity/funding_plan';
import { FundingEventEntity } from '@/server/funding/entity/funding_event';
import { AccountEntity } from '@/server/common/entity/account';
import { ProviderConfig } from '@/common/model/funding-plan';
import type { FundingPlanStatus } from '@/common/model/funding-plan';

/**
 * The funding uniqueness indexes declared on FundingPlanEntity and
 * FundingEventEntity, observed on the synced schema.
 *
 * These write rows directly rather than through FundingService: the point is
 * that the database itself refuses what DEC-022 forbids, whatever path the
 * write takes.
 */
describe('Funding uniqueness indexes', () => {
  let accountId: string;
  let providerConfigId: string;

  beforeEach(async () => {
    await db.sync({ force: true });

    const account = AccountEntity.build({
      id: uuidv4(),
      email: 'one-plan@example.com',
      password_hash: 'hash',
      status: 'active',
      languages: 'en',
    });
    await account.save();
    accountId = account.id;

    const providerModel = new ProviderConfig(uuidv4(), 'stripe');
    providerModel.enabled = true;
    providerModel.displayName = 'Credit Card';
    providerModel.credentials = JSON.stringify({ apiKey: 'sk_test_123' });
    providerModel.webhookSecret = 'whsec_test_secret';
    const providerConfig = ProviderConfigEntity.fromModel(providerModel);
    await providerConfig.save();
    providerConfigId = providerConfig.id;
  });

  function createPlan(status: FundingPlanStatus, subscriptionId: string): Promise<FundingPlanEntity> {
    return FundingPlanEntity.create({
      id: uuidv4(),
      account_id: accountId,
      provider_config_id: providerConfigId,
      provider_subscription_id: subscriptionId,
      provider_customer_id: 'cus_one_plan',
      status,
      billing_cycle: 'monthly',
      amount: 1000000,
      currency: 'USD',
      current_period_start: new Date(),
      current_period_end: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
  }

  it.each<FundingPlanStatus>(['active', 'past_due', 'suspended'])(
    'should refuse a second unended plan beside a %s plan for one account',
    async (existingStatus) => {
      await createPlan(existingStatus, 'sub_first');

      await expect(createPlan('active', 'sub_second')).rejects.toBeInstanceOf(UniqueConstraintError);
      expect(await FundingPlanEntity.count({ where: { account_id: accountId } })).toBe(1);
    },
  );

  it('should admit a new unended plan beside a cancelled one for the same account', async () => {
    await createPlan('cancelled', 'sub_ended');

    await createPlan('active', 'sub_new');

    expect(await FundingPlanEntity.count({ where: { account_id: accountId } })).toBe(2);
  });

  it('should admit several cancelled plans and one unended plan for the same account', async () => {
    await createPlan('cancelled', 'sub_ended_one');
    await createPlan('cancelled', 'sub_ended_two');
    await createPlan('cancelled', 'sub_ended_three');

    await createPlan('past_due', 'sub_current');

    expect(await FundingPlanEntity.count({ where: { account_id: accountId, status: 'cancelled' } })).toBe(3);
    expect(await FundingPlanEntity.count({ where: { account_id: accountId } })).toBe(4);
  });

  it('should refuse a second plan row for one provider subscription', async () => {
    await createPlan('cancelled', 'sub_shared');

    await expect(createPlan('active', 'sub_shared')).rejects.toBeInstanceOf(UniqueConstraintError);
    expect(await FundingPlanEntity.count({ where: { provider_subscription_id: 'sub_shared' } })).toBe(1);
  });

  it('should refuse a second funding event for one provider event', async () => {
    const plan = await createPlan('active', 'sub_events');
    const createEvent = () => FundingEventEntity.create({
      id: uuidv4(),
      funding_plan_id: plan.id,
      event_type: 'invoice.paid',
      provider_event_id: 'evt_shared',
      payload: JSON.stringify({ type: 'invoice.paid' }),
      processed_at: new Date(),
    });

    await createEvent();

    await expect(createEvent()).rejects.toBeInstanceOf(UniqueConstraintError);
    expect(await FundingEventEntity.count({ where: { provider_event_id: 'evt_shared' } })).toBe(1);
  });
});
