import { describe, it, expect, beforeEach, afterEach, beforeAll } from 'vitest';
import { EventEmitter } from 'events';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import db from '@/server/common/entity/db';
import { FundingPlanEntity } from '@/server/funding/entity/funding_plan';
import { FundingSettingsEntity } from '@/server/funding/entity/funding_settings';
import { AccountEntity } from '@/server/common/entity/account';
import { ProviderConfigEntity } from '@/server/funding/entity/provider_config';
import FundingService from '@/server/funding/service/funding';
import { checkGracePeriodExpiry, startScheduledJobs } from '@/server/funding/service/jobs';
import { backdatePastDue } from '@/server/funding/test/fixtures/past-due';

describe('Funding Plan Scheduled Jobs', () => {
  let sandbox: sinon.SinonSandbox;
  let eventBus: EventEmitter;
  let service: FundingService;
  let _clock: sinon.SinonFakeTimers;

  beforeAll(async () => {
    // Sync database schema before running tests
    await db.sync({ force: true });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    service = new FundingService(eventBus);

    // Use fake timers to control date/time
    _clock = sandbox.useFakeTimers({
      now: new Date('2026-01-15T12:00:00Z'),
      shouldAdvanceTime: false,
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('startScheduledJobs', () => {
    it('emits job events on the event bus it is given', async () => {
      // The grace job's suspension is what emails the plan owner, and the
      // email handler listens on the domain's bus. A job running on any
      // other bus suspends the plan and drops the event.
      sandbox.stub(FundingService.prototype, 'suspendExpiredFundingPlans').callsFake(async function (this: any) {
        this.eventBus.emit('funding:plan:suspended', { fundingPlan: { id: 'plan-1' } });
      });
      sandbox.stub(FundingService.prototype, 'revokeExpiredGrants').resolves();
      const suspended = sandbox.spy();
      eventBus.on('funding:plan:suspended', suspended);

      const stopJobs = startScheduledJobs(eventBus);
      try {
        await _clock.tickAsync(10_000); // the initial run after startup
      }
      finally {
        stopJobs();
      }

      expect(suspended.calledOnceWith({ fundingPlan: { id: 'plan-1' } })).toBe(true);
    });
  });

  describe('checkGracePeriodExpiry', () => {
    it('should identify past_due funding plans past grace period', async () => {
      // Create settings with 7-day grace period
      const settings = FundingSettingsEntity.build({
        id: uuidv4(),
        enabled: true,
        monthly_price: 1000000, // $10 in millicents
        yearly_price: 10000000,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
      });
      await settings.save();

      // Create account
      const account = AccountEntity.build({
        id: uuidv4(),
        email: 'test@example.com',
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      });
      await account.save();

      // Create provider config
      const providerConfig = ProviderConfigEntity.build({
        id: uuidv4(),
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Credit Card',
        credentials: '{}',
        webhook_secret: 'test_secret',
      });
      await providerConfig.save();

      // Create funding plan that went past_due 8 days ago (beyond grace period)
      const expiredPlan = FundingPlanEntity.build({
        id: uuidv4(),
        account_id: account.id,
        provider_config_id: providerConfig.id,
        provider_subscription_id: 'sub_expired',
        provider_customer_id: 'cus_expired',
        status: 'past_due',
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date('2026-01-01T00:00:00Z'),
        current_period_end: new Date('2026-02-01T00:00:00Z'),
        cancelled_at: null,
        suspended_at: null,
      });
      await expiredPlan.save();

      // Past due since 8 days ago
      const eightDaysAgo = new Date('2026-01-07T12:00:00Z');
      await backdatePastDue(expiredPlan.id, eightDaysAgo);

      // Run the job
      await checkGracePeriodExpiry(service);

      // Reload funding plan to check status
      await expiredPlan.reload();

      // Should be suspended
      expect(expiredPlan.status).toBe('suspended');
    });

    it('should transition status to suspended', async () => {
      // Create settings
      const settings = FundingSettingsEntity.build({
        id: uuidv4(),
        enabled: true,
        monthly_price: 1000000,
        yearly_price: 10000000,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
      });
      await settings.save();

      // Create account
      const account = AccountEntity.build({
        id: uuidv4(),
        email: 'test2@example.com',
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      });
      await account.save();

      // Create provider config
      const providerConfig = ProviderConfigEntity.build({
        id: uuidv4(),
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Credit Card',
        credentials: '{}',
        webhook_secret: 'test_secret',
      });
      await providerConfig.save();

      // Create past_due funding plan beyond grace period
      const plan = FundingPlanEntity.build({
        id: uuidv4(),
        account_id: account.id,
        provider_config_id: providerConfig.id,
        provider_subscription_id: 'sub_test',
        provider_customer_id: 'cus_test',
        status: 'past_due',
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date('2026-01-01T00:00:00Z'),
        current_period_end: new Date('2026-02-01T00:00:00Z'),
        cancelled_at: null,
        suspended_at: null,
      });
      await plan.save();

      // Past due since 10 days ago
      const tenDaysAgo = new Date('2026-01-05T12:00:00Z');
      await backdatePastDue(plan.id, tenDaysAgo);

      // Verify initial status
      expect(plan.status).toBe('past_due');

      // Run the job
      await checkGracePeriodExpiry(service);

      // Reload and verify transition
      await plan.reload();
      expect(plan.status).toBe('suspended');
    });

    it('should set suspended_at timestamp', async () => {
      // Create settings
      const settings = FundingSettingsEntity.build({
        id: uuidv4(),
        enabled: true,
        monthly_price: 1000000,
        yearly_price: 10000000,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
      });
      await settings.save();

      // Create account
      const account = AccountEntity.build({
        id: uuidv4(),
        email: 'test3@example.com',
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      });
      await account.save();

      // Create provider config
      const providerConfig = ProviderConfigEntity.build({
        id: uuidv4(),
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Credit Card',
        credentials: '{}',
        webhook_secret: 'test_secret',
      });
      await providerConfig.save();

      // Create past_due funding plan
      const plan = FundingPlanEntity.build({
        id: uuidv4(),
        account_id: account.id,
        provider_config_id: providerConfig.id,
        provider_subscription_id: 'sub_timestamp',
        provider_customer_id: 'cus_timestamp',
        status: 'past_due',
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date('2026-01-01T00:00:00Z'),
        current_period_end: new Date('2026-02-01T00:00:00Z'),
        cancelled_at: null,
        suspended_at: null,
      });
      await plan.save();

      // Past due since 9 days ago
      const nineDaysAgo = new Date('2026-01-06T12:00:00Z');
      await backdatePastDue(plan.id, nineDaysAgo);

      // Verify no suspended_at initially
      expect(plan.suspended_at).toBeNull();

      // Run the job
      await checkGracePeriodExpiry(service);

      // Reload and verify suspended_at is set
      await plan.reload();
      expect(plan.suspended_at).not.toBeNull();
      expect(plan.suspended_at).toBeInstanceOf(Date);

      // Should be set to current time (within fake timer context)
      const expectedTime = new Date('2026-01-15T12:00:00Z');
      expect(plan.suspended_at?.getTime()).toBe(expectedTime.getTime());
    });

    it('should not affect funding plans within grace period', async () => {
      // Create settings with 7-day grace period
      const settings = FundingSettingsEntity.build({
        id: uuidv4(),
        enabled: true,
        monthly_price: 1000000,
        yearly_price: 10000000,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
      });
      await settings.save();

      // Create account
      const account = AccountEntity.build({
        id: uuidv4(),
        email: 'test4@example.com',
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      });
      await account.save();

      // Create provider config
      const providerConfig = ProviderConfigEntity.build({
        id: uuidv4(),
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Credit Card',
        credentials: '{}',
        webhook_secret: 'test_secret',
      });
      await providerConfig.save();

      // Create funding plan that went past_due 5 days ago (within grace period)
      const recentPlan = FundingPlanEntity.build({
        id: uuidv4(),
        account_id: account.id,
        provider_config_id: providerConfig.id,
        provider_subscription_id: 'sub_recent',
        provider_customer_id: 'cus_recent',
        status: 'past_due',
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date('2026-01-01T00:00:00Z'),
        current_period_end: new Date('2026-02-01T00:00:00Z'),
        cancelled_at: null,
        suspended_at: null,
      });
      await recentPlan.save();

      // Past due since 5 days ago
      const fiveDaysAgo = new Date('2026-01-10T12:00:00Z');
      await backdatePastDue(recentPlan.id, fiveDaysAgo);

      // A second account: one account may hold only one unended plan
      const secondAccount = AccountEntity.build({
        id: uuidv4(),
        email: 'test4b@example.com',
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      });
      await secondAccount.save();

      // Create funding plan that went past_due 1 day ago (well within grace period)
      const veryRecentPlan = FundingPlanEntity.build({
        id: uuidv4(),
        account_id: secondAccount.id,
        provider_config_id: providerConfig.id,
        provider_subscription_id: 'sub_very_recent',
        provider_customer_id: 'cus_very_recent',
        status: 'past_due',
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date('2026-01-01T00:00:00Z'),
        current_period_end: new Date('2026-02-01T00:00:00Z'),
        cancelled_at: null,
        suspended_at: null,
      });
      await veryRecentPlan.save();

      // Past due since 1 day ago
      const oneDayAgo = new Date('2026-01-14T12:00:00Z');
      await backdatePastDue(veryRecentPlan.id, oneDayAgo);

      // Run the job
      await checkGracePeriodExpiry(service);

      // Reload both funding plans
      await recentPlan.reload();
      await veryRecentPlan.reload();

      // Both should still be past_due
      expect(recentPlan.status).toBe('past_due');
      expect(recentPlan.suspended_at).toBeNull();

      expect(veryRecentPlan.status).toBe('past_due');
      expect(veryRecentPlan.suspended_at).toBeNull();
    });
  });

  /*
   * The scan is an unlocked snapshot. These hand the job a scan result that
   * has gone stale and let the real database answer the locked re-read.
   */
  describe('suspendExpiredFundingPlans with a stale scan', () => {
    /**
     * Seed a plan in its current state and return a copy of it as the scan saw
     * it: past due since well before the cutoff.
     *
     * @param status - The plan's status by the time the row is locked
     * @param pastDueSince - When the plan became past due, by then
     */
    async function seedStaleCandidate(status: 'past_due' | 'suspended' | 'active', pastDueSince: Date) {
      await FundingSettingsEntity.build({
        id: uuidv4(),
        enabled: true,
        monthly_price: 1000000,
        yearly_price: 10000000,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
      }).save();

      const account = AccountEntity.build({
        id: uuidv4(),
        email: `stale-${uuidv4()}@example.com`,
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      });
      await account.save();

      const providerConfig = ProviderConfigEntity.build({
        id: uuidv4(),
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Credit Card',
        credentials: '{}',
        webhook_secret: 'test_secret',
      });
      await providerConfig.save();

      const plan = FundingPlanEntity.build({
        id: uuidv4(),
        account_id: account.id,
        provider_config_id: providerConfig.id,
        provider_subscription_id: `sub_${uuidv4()}`,
        provider_customer_id: 'cus_stale',
        status,
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date('2026-01-01T00:00:00Z'),
        current_period_end: new Date('2026-02-01T00:00:00Z'),
        cancelled_at: null,
        suspended_at: null,
      });
      await plan.save();
      await backdatePastDue(plan.id, pastDueSince);

      // Only the scan is replaced. Sequelize's findOne is built on findAll, so
      // the locked re-read (the one query naming an id) goes to the database.
      const realFindAll = FundingPlanEntity.findAll.bind(FundingPlanEntity);
      sandbox.stub(FundingPlanEntity, 'findAll').callsFake(((options: any) =>
        (options?.where?.id
          ? realFindAll(options)
          : Promise.resolve([{ id: plan.id, status: 'past_due' }]))) as any);
      const emitted = sandbox.spy();
      eventBus.on('funding:plan:suspended', emitted);

      return { plan, emitted };
    }

    it('should not suspend, or announce, a plan a webhook already suspended', async () => {
      const { plan, emitted } = await seedStaleCandidate('suspended', new Date('2026-01-05T12:00:00Z'));

      await service.suspendExpiredFundingPlans();
      await _clock.runAllAsync();

      await plan.reload();
      expect(plan.suspended_at).toBeNull();
      expect(emitted.called).toBe(false);
    });

    it('should not suspend a plan whose grace period restarted after the scan', async () => {
      // Past due again when the row is locked, but only since yesterday: it
      // recovered and failed once more between scan and lock.
      const { plan, emitted } = await seedStaleCandidate('past_due', new Date('2026-01-14T12:00:00Z'));

      await service.suspendExpiredFundingPlans();
      await _clock.runAllAsync();

      await plan.reload();
      expect(plan.status).toBe('past_due');
      expect(emitted.called).toBe(false);
    });

    it('should suspend, and announce once, a plan the scan read correctly', async () => {
      const { plan, emitted } = await seedStaleCandidate('past_due', new Date('2026-01-05T12:00:00Z'));

      await service.suspendExpiredFundingPlans();
      await _clock.runAllAsync();

      await plan.reload();
      expect(plan.status).toBe('suspended');
      expect(emitted.callCount).toBe(1);
    });
  });

  /*
   * The provider keeps a subscription past_due while it retries, long after
   * the job has suspended the plan locally. Its reports must not hand the plan
   * back to the job for a second suspension.
   */
  describe('suspendExpiredFundingPlans after the provider reports past due again', () => {
    it('should not suspend, or announce, a plan a second time', async () => {
      await FundingSettingsEntity.build({
        id: uuidv4(),
        enabled: true,
        monthly_price: 1000000,
        yearly_price: 10000000,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
      }).save();

      const account = AccountEntity.build({
        id: uuidv4(),
        email: `resuspend-${uuidv4()}@example.com`,
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      });
      await account.save();

      const providerConfig = ProviderConfigEntity.build({
        id: uuidv4(),
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Credit Card',
        credentials: '{}',
        webhook_secret: 'test_secret',
      });
      await providerConfig.save();

      const subscriptionId = `sub_${uuidv4()}`;
      const plan = FundingPlanEntity.build({
        id: uuidv4(),
        account_id: account.id,
        provider_config_id: providerConfig.id,
        provider_subscription_id: subscriptionId,
        provider_customer_id: 'cus_resuspend',
        status: 'suspended',
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date('2026-01-01T00:00:00Z'),
        current_period_end: new Date('2026-02-01T00:00:00Z'),
        cancelled_at: null,
        suspended_at: new Date('2026-01-10T12:00:00Z'),
      });
      await plan.save();

      const emitted = sandbox.spy();
      eventBus.on('funding:plan:suspended', emitted);

      await service.processWebhookEvent({
        eventId: `evt_${uuidv4()}`,
        eventType: 'invoice.payment_failed',
        subscriptionId,
        status: 'past_due',
        rawPayload: {},
      }, providerConfig.id);
      // A grace period on, the job runs again.
      _clock.tick(8 * 24 * 60 * 60 * 1000);

      await service.suspendExpiredFundingPlans();
      await _clock.runAllAsync();

      await plan.reload();
      expect(plan.status).toBe('suspended');
      expect(plan.suspended_at).toEqual(new Date('2026-01-10T12:00:00Z'));
      // This suite shares one database across tests, so the job may suspend
      // other tests' plans on this run; only this plan's announcement counts.
      const announcedThisPlan = emitted.getCalls().some((call) => call.args[0].fundingPlan.id === plan.id);
      expect(announcedThisPlan).toBe(false);
    });
  });

  describe('suspendExpiredFundingPlans with no recorded past-due instant', () => {
    it('should suspend a past-due plan whose grace cannot be measured, as the gate denies it', async () => {
      await FundingSettingsEntity.build({
        id: uuidv4(),
        enabled: true,
        monthly_price: 1000000,
        yearly_price: 10000000,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
      }).save();

      const account = AccountEntity.build({
        id: uuidv4(),
        email: `unmeasured-${uuidv4()}@example.com`,
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      });
      await account.save();

      const providerConfig = ProviderConfigEntity.build({
        id: uuidv4(),
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Credit Card',
        credentials: '{}',
        webhook_secret: 'test_secret',
      });
      await providerConfig.save();

      const plan = FundingPlanEntity.build({
        id: uuidv4(),
        account_id: account.id,
        provider_config_id: providerConfig.id,
        provider_subscription_id: `sub_${uuidv4()}`,
        provider_customer_id: 'cus_unmeasured',
        status: 'past_due',
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date('2026-01-01T00:00:00Z'),
        current_period_end: new Date('2026-02-01T00:00:00Z'),
        cancelled_at: null,
        suspended_at: null,
      });
      await plan.save();
      // Bulk update, so the status hook that owns the column does not run.
      await FundingPlanEntity.update({ past_due_since: null }, { where: { id: plan.id } });

      await service.suspendExpiredFundingPlans();

      await plan.reload();
      expect(plan.status).toBe('suspended');
    });
  });
});
