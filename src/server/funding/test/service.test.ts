import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import sinon from 'sinon';
import { inspect } from 'util';
import { EventEmitter } from 'events';
import { Op, UniqueConstraintError } from 'sequelize';
import db from '@/server/common/entity/db';
import FundingService, { MIN_PWYC_AMOUNT, MAX_PWYC_AMOUNT } from '@/server/funding/service/funding';
import { FundingSettingsEntity } from '@/server/funding/entity/funding_settings';
import { ProviderConfigEntity } from '@/server/funding/entity/provider_config';
import { FundingPlanEntity } from '@/server/funding/entity/funding_plan';
import { FundingEventEntity } from '@/server/funding/entity/funding_event';
import { ComplimentaryGrantEntity } from '@/server/funding/entity/complimentary_grant';
import { CalendarFundingPlanEntity } from '@/server/funding/entity/calendar_funding_plan';
import { AccountEntity } from '@/server/common/entity/account';
import { ProviderFactory } from '@/server/funding/service/provider/factory';
import { FundingSettings, ProviderConfig, FundingPlan } from '@/common/model/funding-plan';
import { ComplimentaryGrant } from '@/common/model/complimentary_grant';
import { WebhookEvent, ProviderTransientError } from '@/server/funding/service/provider/adapter';
import {
  DuplicateGrantError,
  GrantNotFoundError,
  ActiveFundingPlanExistsError,
  InvalidAmountError,
  ProviderNotConfiguredError,
  InvalidSessionIdError,
  WebhookSignatureError,
  FundingPlanNotFoundError,
  FundingAccessIndeterminateError,
} from '@/common/exceptions/funding';
import { ValidationError } from '@/common/exceptions/base';
import { v4 as uuidv4 } from 'uuid';
import config from 'config';
import logger from '@/server/common/helper/logger';

// The funding service's domain logger is created at import, so the warning it
// raises can only be observed by replacing createLogger. The default export
// stays real: logError writes through it, and tests below stub it directly.
const { fundingLogWarn, fundingLogInfo, fundingLogError } = vi.hoisted(() => ({
  fundingLogWarn: vi.fn(),
  fundingLogInfo: vi.fn(),
  fundingLogError: vi.fn(),
}));

vi.mock('@/server/common/helper/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/common/helper/logger')>()),
  createLogger: () => ({ info: fundingLogInfo, warn: fundingLogWarn, error: fundingLogError, debug: vi.fn() }),
}));

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('FundingService', () => {
  let sandbox: sinon.SinonSandbox;
  let eventBus: EventEmitter;
  let service: FundingService;
  let mockCalendarInterface: {
    isCalendarOwnerById: sinon.SinonStub;
    calendarExists: sinon.SinonStub;
    getCalendarOwnerAccountId: sinon.SinonStub;
    getCalendar: sinon.SinonStub;
  };
  let mockAccountsInterface: {
    accountIsAdmin: sinon.SinonStub;
  };
  beforeAll(async () => {
    // Sync database schema before running tests
    await db.sync({ force: true });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    service = new FundingService(eventBus);

    // Create mock CalendarInterface and inject it
    mockCalendarInterface = {
      isCalendarOwnerById: sandbox.stub(),
      calendarExists: sandbox.stub(),
      getCalendarOwnerAccountId: sandbox.stub(),
      getCalendar: sandbox.stub().resolves(null),
    };
    service.setCalendarInterface(mockCalendarInterface as any);

    // Create mock AccountsInterface and inject it
    mockAccountsInterface = {
      accountIsAdmin: sandbox.stub().resolves(false),
    };
    service.setAccountsInterface(mockAccountsInterface as any);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('getSettings', () => {
    it('should return instance funding settings', async () => {
      const settingsId = uuidv4();
      const mockEntity = {
        id: settingsId,
        enabled: true,
        monthly_price: 1000000, // $10.00 in millicents
        yearly_price: 10000000, // $100.00 in millicents
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
        toModel: function() {
          const settings = new FundingSettings(this.id);
          settings.enabled = this.enabled;
          settings.monthlyPrice = this.monthly_price;
          settings.yearlyPrice = this.yearly_price;
          settings.currency = this.currency;
          settings.payWhatYouCan = this.pay_what_you_can;
          settings.gracePeriodDays = this.grace_period_days;
          return settings;
        },
      };

      sandbox.stub(FundingSettingsEntity, 'findOne').resolves(mockEntity as any);

      const settings = await service.getSettings();

      expect(settings).toBeDefined();
      expect(settings.enabled).toBe(true);
      expect(settings.monthlyPrice).toBe(1000000);
      expect(settings.yearlyPrice).toBe(10000000);
      expect(settings.currency).toBe('USD');
    });
  });

  describe('updateSettings', () => {
    it('should validate and save settings', async () => {
      const settingsId = uuidv4();
      const existingEntity = {
        id: settingsId,
        enabled: false,
        monthly_price: 0,
        yearly_price: 0,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
        pay_what_you_can_yearly_discount: 0,
        save: sandbox.stub().resolves(),
      };

      sandbox.stub(FundingSettingsEntity, 'findOne').resolves(existingEntity as any);

      const updatedSettings = new FundingSettings(settingsId);
      updatedSettings.enabled = true;
      updatedSettings.monthlyPrice = 1000000;
      updatedSettings.yearlyPrice = 10000000;
      updatedSettings.currency = 'USD';
      updatedSettings.payWhatYouCanYearlyDiscount = 20;

      await service.updateSettings(updatedSettings);

      expect(existingEntity.enabled).toBe(true);
      expect(existingEntity.monthly_price).toBe(1000000);
      expect(existingEntity.yearly_price).toBe(10000000);
      expect(existingEntity.pay_what_you_can_yearly_discount).toBe(20);
      expect(existingEntity.save.called).toBe(true);
    });
  });

  describe('cancel', () => {
    const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    /**
     * Seed a cancellable plan and the provider plumbing behind it, returning
     * the row so a test can assert what cancel() wrote to it.
     *
     * @param overrides - Plan fields to vary (period end, prior markers)
     * @returns The plan row and the adapter its cancellation is issued through
     */
    function stubCancellablePlan(overrides: Record<string, unknown> = {}) {
      const mockEntity = {
        id: uuidv4(),
        account_id: uuidv4(),
        provider_config_id: uuidv4(),
        provider_subscription_id: 'sub_123',
        provider_customer_id: 'cus_123',
        status: 'active',
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: new Date(),
        current_period_end: periodEnd,
        cancelled_at: null as Date | null,
        cancel_at: null as Date | null,
        suspended_at: null,
        save: sandbox.stub().resolves(),
        toModel: function() {
          const sub = new FundingPlan(this.id);
          sub.status = this.status;
          return sub;
        },
        ...overrides,
      };

      const mockAdapter = {
        cancelSubscription: sandbox.stub().resolves(),
      };

      sandbox.stub(FundingPlanEntity, 'findByPk').resolves(mockEntity as any);
      sandbox.stub(ProviderConfigEntity, 'findByPk').resolves({
        toModel: () => new ProviderConfig(uuidv4(), 'stripe'),
      } as any);
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);

      return { mockEntity, mockAdapter };
    }

    describe('at period end', () => {
      it('should record the paid-through boundary and leave the plan active', async () => {
        const { mockEntity, mockAdapter } = stubCancellablePlan();

        await service.cancel(mockEntity.id, false);

        expect(mockAdapter.cancelSubscription.calledWith(mockEntity.provider_subscription_id, false)).toBe(true);
        // The customer paid through the period end and keeps every
        // entitlement until it. Flipping the status to 'cancelled' here
        // revoked access that had been paid for.
        expect(mockEntity.status).toBe('active');
        expect(mockEntity.cancel_at).toEqual(periodEnd);
        expect(mockEntity.save.called).toBe(true);
      });

      it('should leave cancelled_at unwritten', async () => {
        const { mockEntity } = stubCancellablePlan();

        await service.cancel(mockEntity.id, false);

        // cancelled_at is a request timestamp — the instant the customer
        // clicked cancel. planAccessExpiry would have to ignore it on an
        // active plan or revoke immediately; not writing it at all is what
        // keeps that trap shut.
        expect(mockEntity.cancelled_at).toBeNull();
      });

      it('should take effect immediately when the plan has no paid-through date', async () => {
        const before = Date.now();
        const { mockEntity } = stubCancellablePlan({ current_period_end: null });

        await service.cancel(mockEntity.id, false);

        // No period end means no paid-through date to run to. The boundary
        // has to be now rather than never, or the cancellation would never
        // take effect at all.
        expect(mockEntity.status).toBe('active');
        expect(mockEntity.cancel_at!.getTime()).toBeGreaterThanOrEqual(before);
      });
    });

    describe('immediately', () => {
      it('should cancel the plan outright', async () => {
        const { mockEntity, mockAdapter } = stubCancellablePlan();

        await service.cancel(mockEntity.id, true);

        expect(mockAdapter.cancelSubscription.calledWith(mockEntity.provider_subscription_id, true)).toBe(true);
        expect(mockEntity.status).toBe('cancelled');
        expect(mockEntity.cancelled_at).toBeInstanceOf(Date);
        // No boundary to run to: the status join is what denies from here.
        expect(mockEntity.cancel_at).toBeNull();
        expect(mockEntity.save.called).toBe(true);
      });

      it('should still end coverage now for a plan pending period-end cancellation', async () => {
        const { mockEntity, mockAdapter } = stubCancellablePlan({ cancel_at: periodEnd });

        await service.cancel(mockEntity.id, true);

        expect(mockAdapter.cancelSubscription.calledWith(mockEntity.provider_subscription_id, true)).toBe(true);
        expect(mockEntity.status).toBe('cancelled');
        expect(mockEntity.save.called).toBe(true);
      });
    });

    /*
     * Every emitted cancellation emails the plan owner, so a cancel that would
     * change nothing must not reach the provider, write, or emit.
     */
    describe('when the cancellation is already recorded', () => {
      const cases: Array<[string, Record<string, unknown>, boolean]> = [
        ['a period-end cancel of a plan with cancel_at set', { cancel_at: periodEnd }, false],
        ['a period-end cancel of a cancelled plan', { status: 'cancelled', cancelled_at: new Date() }, false],
        ['an immediate cancel of a cancelled plan', { status: 'cancelled', cancelled_at: new Date() }, true],
      ];

      for (const [label, overrides, immediate] of cases) {
        it(`should do nothing for ${label}`, async () => {
          const { mockEntity, mockAdapter } = stubCancellablePlan(overrides);
          const emitted = sandbox.spy();
          eventBus.on('funding:plan:cancelled', emitted);

          await service.cancel(mockEntity.id, immediate);
          await new Promise(resolve => setImmediate(resolve));

          expect(mockAdapter.cancelSubscription.called).toBe(false);
          expect(mockEntity.save.called).toBe(false);
          expect(emitted.called).toBe(false);
        });
      }
    });
  });

  describe('processWebhookEvent', () => {
    it('should update funding plan status based on webhook event', async () => {
      const fundingPlanId = uuidv4();
      const providerEventId = 'evt_123';

      const mockEntity = {
        id: fundingPlanId,
        account_id: uuidv4(),
        provider_config_id: uuidv4(),
        provider_subscription_id: 'sub_123',
        status: 'active',
        current_period_start: new Date(),
        current_period_end: new Date(),
        save: sandbox.stub().resolves(),
        toModel: function() {
          const sub = new FundingPlan(this.id);
          sub.status = this.status;
          return sub;
        },
      };

      const webhookEvent: WebhookEvent = {
        eventId: providerEventId,
        eventType: 'invoice.payment_failed',
        subscriptionId: 'sub_123',
        status: 'past_due',
        rawPayload: {},
      };

      const mockEventEntity = {
        id: uuidv4(),
        save: sandbox.stub().resolves(),
      };

      sandbox.stub(FundingPlanEntity, 'findOne').resolves(mockEntity as any);
      sandbox.stub(FundingEventEntity, 'findOne').resolves(null);
      sandbox.stub(FundingEventEntity.prototype, 'save').resolves(mockEventEntity as any);

      await service.processWebhookEvent(webhookEvent, uuidv4());

      expect(mockEntity.status).toBe('past_due');
      expect(mockEntity.save.called).toBe(true);
    });

    /**
     * Seed the plan a provider event will be matched against, plus the event
     * log write that precedes any plan update.
     *
     * @param overrides - Plan fields to vary
     * @returns The plan row the event will be applied to
     */
    function stubWebhookTarget(overrides: Record<string, unknown> = {}) {
      const mockEntity = {
        id: uuidv4(),
        account_id: uuidv4(),
        provider_config_id: uuidv4(),
        provider_subscription_id: 'sub_lifecycle',
        status: 'active',
        current_period_start: new Date(Date.now() - 30 * DAY),
        current_period_end: new Date(Date.now() + DAY),
        cancelled_at: null as Date | null,
        cancel_at: null as Date | null,
        save: sandbox.stub().resolves(),
        toModel: function() {
          const plan = new FundingPlan(this.id);
          plan.status = this.status;
          return plan;
        },
        ...overrides,
      };

      sandbox.stub(FundingPlanEntity, 'findOne').resolves(mockEntity as any);
      sandbox.stub(FundingEventEntity, 'findOne').resolves(null);
      sandbox.stub(FundingEventEntity.prototype, 'save').resolves({} as any);

      return mockEntity;
    }

    describe('cancellation lifecycle', () => {
      it('should record the boundary a period-end cancellation reports while leaving the plan active', async () => {
        // What Stripe actually sends for a cancel-at-period-end: status
        // "active" — the subscription is paid through the period — with the
        // cancellation carried only in cancel_at. Copying the status alone is
        // what used to erase a locally-recorded cancellation.
        const cancelAt = new Date(Date.now() + DAY);
        const plan = stubWebhookTarget();

        await service.processWebhookEvent({
          eventId: 'evt_period_end_cancel',
          eventType: 'customer.subscription.updated',
          subscriptionId: plan.provider_subscription_id,
          status: 'active',
          cancelAt,
          rawPayload: {},
        }, plan.provider_config_id);

        expect(plan.status).toBe('active');
        expect(plan.cancel_at).toEqual(cancelAt);
      });

      it('should clear a scheduled cancellation the provider reports as reversed', async () => {
        // A customer who resumes their plan in the billing portal. null is
        // not "no information" here — it is Stripe saying there is no longer a
        // cancellation, and leaving the boundary standing would cut off a
        // paying customer at it.
        const plan = stubWebhookTarget({ cancel_at: new Date(Date.now() + DAY) });

        await service.processWebhookEvent({
          eventId: 'evt_cancel_reversed',
          eventType: 'customer.subscription.updated',
          subscriptionId: plan.provider_subscription_id,
          status: 'active',
          cancelAt: null,
          rawPayload: {},
        }, plan.provider_config_id);

        expect(plan.cancel_at).toBeNull();
      });

      it('should leave the boundary alone for an event type that carries no cancellation schedule', async () => {
        // Invoice events say nothing about cancellation. Absent must mean
        // "unchanged", not "cleared", or every renewal invoice would silently
        // undo a pending cancellation.
        const cancelAt = new Date(Date.now() + DAY);
        const plan = stubWebhookTarget({ cancel_at: cancelAt });

        await service.processWebhookEvent({
          eventId: 'evt_invoice_paid_pending_cancel',
          eventType: 'invoice.paid',
          subscriptionId: plan.provider_subscription_id,
          status: 'active',
          rawPayload: {},
        }, plan.provider_config_id);

        expect(plan.cancel_at).toEqual(cancelAt);
      });

      it('should finalize to cancelled and end the calendar allocations at the boundary', async () => {
        const cancelAt = new Date(Date.now() - 60 * 1000);
        const plan = stubWebhookTarget({ cancel_at: cancelAt });
        const allocationUpdate = sandbox.stub(CalendarFundingPlanEntity, 'update').resolves([0] as any);

        await service.processWebhookEvent({
          eventId: 'evt_sub_deleted',
          eventType: 'customer.subscription.deleted',
          subscriptionId: plan.provider_subscription_id,
          status: 'cancelled',
          cancelAt: null,
          rawPayload: {},
        }, plan.provider_config_id);

        expect(plan.status).toBe('cancelled');
        expect(allocationUpdate.calledOnce).toBe(true);

        const [values, options] = allocationUpdate.firstCall.args as [any, any];
        // Dated from the boundary the customer paid through, not from
        // whenever the provider got around to sending the deletion.
        expect(values.end_time).toEqual(cancelAt);
        expect(options.where.funding_plan_id).toBe(plan.id);
      });

      it('should end the calendar allocations now when the cancellation had no scheduled boundary', async () => {
        const before = Date.now();
        const plan = stubWebhookTarget({ cancel_at: null });
        const allocationUpdate = sandbox.stub(CalendarFundingPlanEntity, 'update').resolves([0] as any);

        await service.processWebhookEvent({
          eventId: 'evt_sub_deleted_immediate',
          eventType: 'customer.subscription.deleted',
          subscriptionId: plan.provider_subscription_id,
          status: 'cancelled',
          cancelAt: null,
          rawPayload: {},
        }, plan.provider_config_id);

        const [values] = allocationUpdate.firstCall.args as [any, any];
        expect(values.end_time.getTime()).toBeGreaterThanOrEqual(before);
      });

      it('should repair a cancelled plan whose allocations were left open', async () => {
        // Keying finalization on the resulting status rather than the
        // transition makes the next event a cancelled plan receives repair a
        // row set that some earlier path left open. Keying it on the
        // transition would have frozen that state in place forever, and the
        // unique index on open allocations would then trip the next time the
        // calendar was bought.
        const plan = stubWebhookTarget({ status: 'cancelled', cancelled_at: new Date(Date.now() - DAY) });
        const allocationUpdate = sandbox.stub(CalendarFundingPlanEntity, 'update').resolves([1] as any);

        await service.processWebhookEvent({
          eventId: 'evt_invoice_after_cancel',
          eventType: 'invoice.paid',
          subscriptionId: plan.provider_subscription_id,
          status: 'active',
          rawPayload: {},
        }, plan.provider_config_id);

        // The status is ignored (the plan stays cancelled) and the allocations
        // are closed anyway.
        expect(plan.status).toBe('cancelled');
        expect(allocationUpdate.calledOnce).toBe(true);
      });

      it('should refuse to move a cancelled plan back to active on a status-only update', async () => {
        // The event a cancelled subscription's later updates carry. Applying
        // it would resurrect the plan and, through the entity's transition
        // hook, wipe its cancelled_at as well — leaving a row identical to one
        // that was never cancelled.
        //
        // A real entity with a real save-time hook, not a plain object: the
        // claim under test is that cancelled_at survives, and only the
        // production hook can falsify that.
        const cancelledAt = new Date(Date.now() - DAY);
        const plan = FundingPlanEntity.build({
          id: uuidv4(),
          account_id: uuidv4(),
          provider_config_id: uuidv4(),
          provider_subscription_id: 'sub_zombie',
          provider_customer_id: 'cus_zombie',
          status: 'cancelled',
          billing_cycle: 'monthly',
          amount: 1000000,
          currency: 'USD',
          current_period_start: new Date(Date.now() - 30 * DAY),
          current_period_end: new Date(Date.now() + DAY),
          cancelled_at: cancelledAt,
          cancel_at: null,
          suspended_at: null,
        }, { isNewRecord: false, raw: true });
        sandbox.stub(plan, 'save').callsFake(async () => {
          FundingPlanEntity.validateStatusTransition(plan);
          return plan;
        });

        sandbox.stub(FundingPlanEntity, 'findOne').resolves(plan);
        sandbox.stub(FundingEventEntity, 'findOne').resolves(null);
        sandbox.stub(FundingEventEntity.prototype, 'save').resolves({} as any);

        const reactivated = sandbox.stub();
        eventBus.on('funding:plan:reactivated', reactivated);

        await service.processWebhookEvent({
          eventId: 'evt_zombie_active',
          eventType: 'customer.subscription.updated',
          subscriptionId: plan.provider_subscription_id,
          status: 'active',
          rawPayload: {},
        }, plan.provider_config_id);

        expect(plan.status).toBe('cancelled');
        expect(plan.cancelled_at).toBe(cancelledAt);
        expect(reactivated.called).toBe(false);
      });
    });

    /**
     * Pavillion's suspension is a local overlay on a subscription the provider
     * still calls past due and keeps retrying (DEC-022). Only a paid or ended
     * report may lift it.
     */
    describe('suspension held against provider past_due reports', () => {
      /** Every lifecycle event the plan emits, flushed past commit. */
      function recordLifecycleEmits(): string[] {
        const emitted: string[] = [];
        for (const name of ['payment_failed', 'suspended', 'reactivated', 'cancelled']) {
          eventBus.on(`funding:plan:${name}`, () => emitted.push(name));
        }
        return emitted;
      }

      const flushEmits = () => new Promise(resolve => setImmediate(resolve));

      it('should leave a suspended plan suspended, and announce nothing, on a past_due report', async () => {
        const plan = stubWebhookTarget({ status: 'suspended' });
        const emitted = recordLifecycleEmits();

        await service.processWebhookEvent({
          eventId: 'evt_retry_failed',
          eventType: 'invoice.payment_failed',
          subscriptionId: plan.provider_subscription_id,
          status: 'past_due',
          rawPayload: {},
        }, plan.provider_config_id);
        await flushEmits();

        expect(plan.status).toBe('suspended');
        expect(emitted).toEqual([]);
      });

      it('should reactivate a suspended plan the provider reports paid', async () => {
        const plan = stubWebhookTarget({ status: 'suspended' });
        const emitted = recordLifecycleEmits();

        await service.processWebhookEvent({
          eventId: 'evt_retry_paid',
          eventType: 'invoice.payment_succeeded',
          subscriptionId: plan.provider_subscription_id,
          status: 'active',
          rawPayload: {},
        }, plan.provider_config_id);
        await flushEmits();

        expect(plan.status).toBe('active');
        expect(emitted).toEqual(['reactivated']);
      });

      it('should end a suspended plan the provider reports cancelled', async () => {
        const plan = stubWebhookTarget({ status: 'suspended' });
        sandbox.stub(CalendarFundingPlanEntity, 'update').resolves([0] as any);

        await service.processWebhookEvent({
          eventId: 'evt_retries_exhausted',
          eventType: 'customer.subscription.deleted',
          subscriptionId: plan.provider_subscription_id,
          status: 'cancelled',
          cancelAt: null,
          rawPayload: {},
        }, plan.provider_config_id);

        expect(plan.status).toBe('cancelled');
      });
    });

    /**
     * The provider delivers one event concurrently: both deliveries pass the
     * dedupe read, and the event log's unique index decides between them.
     */
    describe('concurrent delivery of one event', () => {
      let plan: FundingPlanEntity;
      let event: WebhookEvent;
      let paymentFailed: sinon.SinonSpy;

      const loggedEvents = () => FundingEventEntity.count({ where: { provider_event_id: event.eventId } });

      beforeEach(async () => {
        const accountId = uuidv4();
        await AccountEntity.create({
          id: accountId,
          email: `${accountId}@pavillion.dev`,
          password_hash: 'hash',
          status: 'active',
          languages: 'en',
        } as any);

        const providerModel = new ProviderConfig(uuidv4(), 'stripe');
        providerModel.enabled = true;
        providerModel.displayName = 'Credit Card';
        const providerEntity = ProviderConfigEntity.fromModel(providerModel);
        await providerEntity.save();

        plan = await FundingPlanEntity.create({
          id: uuidv4(),
          account_id: accountId,
          provider_config_id: providerEntity.id,
          provider_subscription_id: `sub_${uuidv4()}`,
          provider_customer_id: 'cus_concurrent',
          status: 'active',
          billing_cycle: 'monthly',
          amount: 1000000,
          currency: 'USD',
          current_period_start: new Date(Date.now() - 30 * DAY),
          current_period_end: new Date(Date.now() + DAY),
        });

        event = {
          eventId: `evt_${uuidv4()}`,
          eventType: 'invoice.payment_failed',
          subscriptionId: plan.provider_subscription_id,
          status: 'past_due',
          rawPayload: {},
        };

        paymentFailed = sandbox.spy();
        eventBus.on('funding:plan:payment_failed', paymentFailed);
      });

      it('should settle as already processed when another delivery logs the event first', async () => {
        await FundingEventEntity.create({
          id: uuidv4(),
          funding_plan_id: plan.id,
          event_type: event.eventType,
          provider_event_id: event.eventId,
          payload: '{}',
          processed_at: new Date(),
        });
        // This delivery's dedupe read ran before the other one committed.
        const dedupeRead = sandbox.stub(FundingEventEntity, 'findOne');
        dedupeRead.callThrough();
        dedupeRead.onFirstCall().resolves(null);

        await expect(service.processWebhookEvent(event, plan.provider_config_id)).resolves.toBeUndefined();
        await new Promise(resolve => setImmediate(resolve));

        // The plan was seeded without the event's status, so a write or an
        // announcement made by the losing delivery would show here.
        await plan.reload();
        expect(plan.status).toBe('active');
        expect(paymentFailed.called).toBe(false);
        expect(await loggedEvents()).toBe(1);
      });

      it('should propagate any other failure and leave the event unlogged for the redelivery', async () => {
        sandbox.stub(FundingPlanEntity.prototype, 'save').rejects(new Error('connection lost'));

        await expect(service.processWebhookEvent(event, plan.provider_config_id))
          .rejects.toThrow('connection lost');

        expect(await loggedEvents()).toBe(0);
      });
    });

    it('should propagate a checkout plan-creation failure so the provider retries', async () => {
      // The session-return path degrades this failure to a still-open status;
      // the webhook path must not, or the provider would never redeliver.
      const providerConfigId = uuidv4();
      sandbox.stub(FundingEventEntity, 'findOne').resolves(null);
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      sandbox.stub(ProviderConfigEntity, 'findByPk').resolves({ id: providerConfigId } as any);
      sandbox.stub(ProviderFactory, 'getAdapter').returns({
        getSubscription: sandbox.stub().rejects(new Error('no resolvable billing period')),
      } as any);

      await expect(service.processWebhookEvent({
        eventId: 'evt_checkout_unbuildable',
        eventType: 'checkout.session.completed',
        subscriptionId: 'sub_unbuildable',
        customerId: 'cus_unbuildable',
        accountId: uuidv4(),
        rawPayload: {},
      }, providerConfigId)).rejects.toThrow('no resolvable billing period');
    });
  });

  describe('handleStripeWebhook', () => {
    const rawBody = JSON.stringify({
      id: 'evt_handle_test',
      type: 'invoice.paid',
      data: {
        object: {
          subscription: 'sub_handle_test',
          customer: 'cus_handle_test',
        },
      },
    });

    const signature = 'valid_signature';

    function makeStripeConfigEntity(id: string): any {
      const creds = JSON.stringify({ apiKey: 'sk_test_mock' });
      const whSecret = 'whsec_test';
      return {
        id,
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Credit Card',
        toModel: function() {
          const config = new ProviderConfig(this.id, this.provider_type);
          config.enabled = this.enabled;
          config.displayName = this.display_name;
          return config;
        },
        decryptCredentials: () => creds,
        decryptWebhookSecret: () => whSecret,
      };
    }

    it('should throw ProviderNotConfiguredError when Stripe is not configured', async () => {
      sandbox.stub(ProviderConfigEntity, 'findOne').resolves(null);

      await expect(
        service.handleStripeWebhook(rawBody, signature),
      ).rejects.toThrow(ProviderNotConfiguredError);
    });

    it('should throw WebhookSignatureError when signature is invalid', async () => {
      const configId = uuidv4();
      sandbox.stub(ProviderConfigEntity, 'findOne').resolves(makeStripeConfigEntity(configId) as any);

      const mockAdapter = {
        providerType: 'stripe' as const,
        verifyWebhookSignature: sandbox.stub().returns(false),
        parseWebhookEvent: sandbox.stub(),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);

      await expect(
        service.handleStripeWebhook(rawBody, signature),
      ).rejects.toThrow(WebhookSignatureError);

      expect(mockAdapter.parseWebhookEvent.called).toBe(false);
    });

    it('should parse and process event when signature is valid', async () => {
      const configId = uuidv4();
      sandbox.stub(ProviderConfigEntity, 'findOne').resolves(makeStripeConfigEntity(configId) as any);

      const parsedEvent: WebhookEvent = {
        eventId: 'evt_handle_test',
        eventType: 'invoice.paid',
        subscriptionId: 'sub_handle_test',
        rawPayload: {},
      };

      const mockAdapter = {
        providerType: 'stripe' as const,
        verifyWebhookSignature: sandbox.stub().returns(true),
        parseWebhookEvent: sandbox.stub().returns(parsedEvent),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);
      const processStub = sandbox.stub(service, 'processWebhookEvent').resolves();

      await service.handleStripeWebhook(rawBody, signature);

      expect(mockAdapter.verifyWebhookSignature.calledWith(rawBody, signature)).toBe(true);
      expect(mockAdapter.parseWebhookEvent.calledWith(rawBody)).toBe(true);
      expect(processStub.calledWith(parsedEvent, configId)).toBe(true);
    });
  });

  describe('status transitions', () => {
    it('should transition from active to past_due on payment failure', async () => {
      const fundingPlanId = uuidv4();
      const mockEntity = {
        id: fundingPlanId,
        status: 'active',
        save: sandbox.stub().resolves(),
        toModel: function() {
          const sub = new FundingPlan(this.id);
          sub.status = this.status;
          return sub;
        },
      };

      const mockEventEntity = {
        id: uuidv4(),
        save: sandbox.stub().resolves(),
      };

      sandbox.stub(FundingPlanEntity, 'findOne').resolves(mockEntity as any);
      sandbox.stub(FundingEventEntity, 'findOne').resolves(null);
      sandbox.stub(FundingEventEntity.prototype, 'save').resolves(mockEventEntity as any);

      const webhookEvent: WebhookEvent = {
        eventId: 'evt_123',
        eventType: 'payment_failed',
        subscriptionId: 'sub_123',
        status: 'past_due',
        rawPayload: {},
      };

      await service.processWebhookEvent(webhookEvent, uuidv4());

      expect(mockEntity.status).toBe('past_due');
    });

    it('should transition from past_due to suspended after grace period', async () => {
      const fundingPlanId = uuidv4();
      const gracePeriodDays = 7;
      const pastDueDate = new Date(Date.now() - (gracePeriodDays + 1) * 24 * 60 * 60 * 1000);

      const mockEntity = {
        id: fundingPlanId,
        status: 'past_due',
        past_due_since: pastDueDate,
        save: sandbox.stub().resolves(),
        toModel: function() {
          const sub = new FundingPlan(this.id);
          sub.status = this.status;
          return sub;
        },
      };

      sandbox.stub(FundingPlanEntity, 'findAll').resolves([mockEntity] as any);
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(mockEntity as any);

      const mockSettings = {
        toModel: () => {
          const settings = new FundingSettings();
          settings.gracePeriodDays = gracePeriodDays;
          return settings;
        },
      };
      sandbox.stub(FundingSettingsEntity, 'findOne').resolves(mockSettings as any);

      await service.suspendExpiredFundingPlans();

      expect(mockEntity.status).toBe('suspended');
      expect(mockEntity.save.called).toBe(true);
    });
  });

  describe('hasActiveFundingPlan', () => {
    it('should return true for calendar with active funding plan via calendar_funding_plan join', async () => {
      const calendarId = uuidv4();
      const mockCalendarSub = {
        calendar_id: calendarId,
        end_time: null,
      };

      sandbox.stub(CalendarFundingPlanEntity, 'findOne').resolves(mockCalendarSub as any);

      const hasActive = await service.hasActiveFundingPlan(calendarId);

      expect(hasActive).toBe(true);
    });

    it('should return false for calendar without active funding plan', async () => {
      const calendarId = uuidv4();

      sandbox.stub(CalendarFundingPlanEntity, 'findOne').resolves(null);

      const hasActive = await service.hasActiveFundingPlan(calendarId);

      expect(hasActive).toBe(false);
    });
  });

  describe('getPlanStatusForCalendars', () => {
    it('should return empty map for empty input without issuing queries', async () => {
      const grantFindAll = sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([]);
      const subFindAll = sandbox.stub(CalendarFundingPlanEntity, 'findAll').resolves([]);

      const result = await service.getPlanStatusForCalendars([]);

      expect(result).toBeInstanceOf(Map);
      expect(result.size).toBe(0);
      expect(grantFindAll.called).toBe(false);
      expect(subFindAll.called).toBe(false);
    });

    it('should return all calendars as subscribed when all have active funding plans', async () => {
      const id1 = uuidv4();
      const id2 = uuidv4();
      const id3 = uuidv4();

      sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([]);
      sandbox.stub(CalendarFundingPlanEntity, 'findAll').resolves([
        { calendar_id: id1 } as any,
        { calendar_id: id2 } as any,
        { calendar_id: id3 } as any,
      ]);

      const result = await service.getPlanStatusForCalendars([id1, id2, id3]);

      expect(result.size).toBe(3);
      expect(result.get(id1)).toBe('subscribed');
      expect(result.get(id2)).toBe('subscribed');
      expect(result.get(id3)).toBe('subscribed');
    });

    it('should return a mix of subscribed, grant, and none, omitting calendars with no record', async () => {
      const grantedId = uuidv4();
      const subscribedId = uuidv4();
      const unknownId = uuidv4();

      sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([
        { calendar_id: grantedId } as any,
      ]);
      sandbox.stub(CalendarFundingPlanEntity, 'findAll').resolves([
        { calendar_id: subscribedId } as any,
      ]);

      const result = await service.getPlanStatusForCalendars([grantedId, subscribedId, unknownId]);

      expect(result.get(grantedId)).toBe('grant');
      expect(result.get(subscribedId)).toBe('subscribed');
      // Unknown IDs must be absent from the map so callers default to 'none'
      expect(result.has(unknownId)).toBe(false);
      expect(result.size).toBe(2);
    });

    it('should prefer grant over subscribed when a calendar has both', async () => {
      const calendarId = uuidv4();

      sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([
        { calendar_id: calendarId } as any,
      ]);
      sandbox.stub(CalendarFundingPlanEntity, 'findAll').resolves([
        { calendar_id: calendarId } as any,
      ]);

      const result = await service.getPlanStatusForCalendars([calendarId]);

      expect(result.get(calendarId)).toBe('grant');
      expect(result.size).toBe(1);
    });

    it('should issue a single bulk IN query per table (no per-id loop)', async () => {
      const ids = [uuidv4(), uuidv4(), uuidv4(), uuidv4()];
      const grantFindAll = sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([]);
      const subFindAll = sandbox.stub(CalendarFundingPlanEntity, 'findAll').resolves([]);

      await service.getPlanStatusForCalendars(ids);

      // One bulk query per table — no loop over single-ID calls
      expect(grantFindAll.callCount).toBe(1);
      expect(subFindAll.callCount).toBe(1);
    });
  });

  describe('createGrant', () => {
    it('should create a grant with valid calendarId', async () => {
      const calendarId = uuidv4();
      const grantedBy = uuidv4();
      const grantId = uuidv4();

      const mockGrantEntity = {
        id: grantId,
        account_id: grantedBy,
        calendar_id: calendarId,
        granted_by: grantedBy,
        reason: null,
        expires_at: null,
        revoked_at: null,
        revoked_by: null,
        save: sandbox.stub().resolves(),
        toModel: function() {
          const grant = new ComplimentaryGrant(this.id);
          grant.accountId = this.account_id;
          grant.calendarId = this.calendar_id;
          grant.grantedBy = this.granted_by;
          grant.reason = this.reason;
          grant.expiresAt = this.expires_at;
          grant.revokedAt = this.revoked_at;
          grant.revokedBy = this.revoked_by;
          return grant;
        },
      };

      mockCalendarInterface.calendarExists.withArgs(calendarId).resolves(true);
      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(null);
      sandbox.stub(ComplimentaryGrantEntity, 'build').returns(mockGrantEntity as any);

      const grant = await service.createGrant(calendarId, grantedBy);

      expect(grant).toBeDefined();
      expect(grant.calendarId).toBe(calendarId);
      expect(grant.grantedBy).toBe(grantedBy);
      expect(mockGrantEntity.save.called).toBe(true);
    });

    it('should create a grant with optional reason and expiresAt', async () => {
      const calendarId = uuidv4();
      const grantedBy = uuidv4();
      const reason = 'Beta tester reward';
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

      const mockGrantEntity = {
        id: uuidv4(),
        account_id: grantedBy,
        calendar_id: calendarId,
        granted_by: grantedBy,
        reason: reason,
        expires_at: expiresAt,
        revoked_at: null,
        revoked_by: null,
        save: sandbox.stub().resolves(),
        toModel: function() {
          const grant = new ComplimentaryGrant(this.id);
          grant.accountId = this.account_id;
          grant.calendarId = this.calendar_id;
          grant.grantedBy = this.granted_by;
          grant.reason = this.reason;
          grant.expiresAt = this.expires_at;
          grant.revokedAt = this.revoked_at;
          grant.revokedBy = this.revoked_by;
          return grant;
        },
      };

      mockCalendarInterface.calendarExists.withArgs(calendarId).resolves(true);
      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(null);
      sandbox.stub(ComplimentaryGrantEntity, 'build').returns(mockGrantEntity as any);

      const grant = await service.createGrant(calendarId, grantedBy, reason, expiresAt);

      expect(grant.reason).toBe(reason);
      expect(grant.expiresAt).toEqual(expiresAt);
    });

    it('should throw DuplicateGrantError if active grant already exists for calendar', async () => {
      const calendarId = uuidv4();
      const grantedBy = uuidv4();
      const existingGrantEntity = {
        id: uuidv4(),
        calendar_id: calendarId,
        revoked_at: null,
        expires_at: null,
      };

      mockCalendarInterface.calendarExists.withArgs(calendarId).resolves(true);
      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(existingGrantEntity as any);

      await expect(service.createGrant(calendarId, grantedBy)).rejects.toThrow(DuplicateGrantError);
    });

    it('should throw ValidationError for invalid calendarId UUID', async () => {
      await expect(
        service.createGrant('not-a-uuid', uuidv4()),
      ).rejects.toThrow(ValidationError);
    });

    it('should throw ValidationError for invalid grantedBy UUID', async () => {
      await expect(
        service.createGrant(uuidv4(), 'not-a-uuid'),
      ).rejects.toThrow(ValidationError);
    });

    it('should throw ValidationError for reason exceeding 500 characters', async () => {
      const calendarId = uuidv4();
      const grantedBy = uuidv4();
      const longReason = 'a'.repeat(501);

      await expect(
        service.createGrant(calendarId, grantedBy, longReason),
      ).rejects.toThrow(ValidationError);
    });

    it('should throw ValidationError for expiresAt in the past', async () => {
      const calendarId = uuidv4();
      const grantedBy = uuidv4();
      const pastDate = new Date(Date.now() - 1000);

      await expect(
        service.createGrant(calendarId, grantedBy, undefined, pastDate),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('revokeGrant', () => {
    it('should set revoked_at and revoked_by on the grant', async () => {
      const grantId = uuidv4();
      const revokedBy = uuidv4();

      const mockGrantEntity = {
        id: grantId,
        revoked_at: null,
        revoked_by: null,
        save: sandbox.stub().resolves(),
        toModel: function() {
          const grant = new ComplimentaryGrant(this.id);
          grant.revokedAt = this.revoked_at;
          grant.revokedBy = this.revoked_by;
          return grant;
        },
      };

      sandbox.stub(ComplimentaryGrantEntity, 'findByPk').resolves(mockGrantEntity as any);

      await service.revokeGrant(grantId, revokedBy);

      expect(mockGrantEntity.revoked_at).toBeInstanceOf(Date);
      expect(mockGrantEntity.revoked_by).toBe(revokedBy);
      expect(mockGrantEntity.save.called).toBe(true);
    });

    it('should throw GrantNotFoundError if grant does not exist', async () => {
      const grantId = uuidv4();
      const revokedBy = uuidv4();

      sandbox.stub(ComplimentaryGrantEntity, 'findByPk').resolves(null);

      await expect(service.revokeGrant(grantId, revokedBy)).rejects.toThrow(GrantNotFoundError);
    });

    it('should throw ValidationError for invalid grantId UUID', async () => {
      await expect(
        service.revokeGrant('not-a-uuid', uuidv4()),
      ).rejects.toThrow(ValidationError);
    });

    it('should throw ValidationError for invalid revokedBy UUID', async () => {
      await expect(
        service.revokeGrant(uuidv4(), 'not-a-uuid'),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('revokeExpiredGrants', () => {
    it('should revoke grants with expires_at in the past', async () => {
      const expiredGrant = {
        id: uuidv4(),
        calendar_id: uuidv4(),
        granted_by: uuidv4(),
        expires_at: new Date(Date.now() - 1000), // expired 1 second ago
        revoked_at: null,
        revoked_by: null,
        save: sandbox.stub().resolves(),
        toModel: function() {
          const grant = new ComplimentaryGrant(this.id);
          grant.calendarId = this.calendar_id;
          grant.grantedBy = this.granted_by;
          grant.expiresAt = this.expires_at;
          grant.revokedAt = this.revoked_at;
          grant.revokedBy = this.revoked_by;
          return grant;
        },
      };

      sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([expiredGrant as any]);

      await service.revokeExpiredGrants();

      expect(expiredGrant.save.calledOnce).toBe(true);
      expect(expiredGrant.revoked_at).toBeInstanceOf(Date);
      expect(expiredGrant.revoked_by).toBeNull(); // auto-revoked by system
    });

    it('should not revoke grants that have not expired', async () => {
      sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([]);

      await service.revokeExpiredGrants();
      // No errors, nothing to revoke
    });

    it('should not revoke already-revoked grants', async () => {
      // The query filters by revoked_at IS NULL, so already-revoked grants
      // won't be returned by findAll. Just verify findAll is called with
      // the correct where clause.
      const findAllStub = sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([]);

      await service.revokeExpiredGrants();

      const whereClause = findAllStub.firstCall.args[0]?.where;
      expect(whereClause).toBeDefined();
      expect(whereClause.revoked_at).toBeDefined();
    });
  });

  describe('listGrants', () => {
    it('should return only active grants by default', async () => {
      const activeGrant = {
        id: uuidv4(),
        account_id: uuidv4(),
        revoked_at: null,
        expires_at: null,
        toModel: function() {
          const grant = new ComplimentaryGrant(this.id);
          grant.accountId = this.account_id;
          grant.revokedAt = this.revoked_at;
          return grant;
        },
      };

      const findAllStub = sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([activeGrant] as any);

      const grants = await service.listGrants();

      expect(grants).toHaveLength(1);
      expect(findAllStub.called).toBe(true);
      // Should have a where clause filtering revoked
      const callArgs = findAllStub.firstCall.args[0];
      expect(callArgs).toHaveProperty('where');
    });

    it('should return all grants including revoked when includeRevoked is true', async () => {
      const activeGrant = {
        id: uuidv4(),
        account_id: uuidv4(),
        revoked_at: null,
        expires_at: null,
        toModel: function() {
          return new ComplimentaryGrant(this.id);
        },
      };
      const revokedGrant = {
        id: uuidv4(),
        account_id: uuidv4(),
        revoked_at: new Date(),
        revoked_by: uuidv4(),
        expires_at: null,
        toModel: function() {
          return new ComplimentaryGrant(this.id);
        },
      };

      const findAllStub = sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves([activeGrant, revokedGrant] as any);

      const grants = await service.listGrants(true);

      expect(grants).toHaveLength(2);
      expect(findAllStub.called).toBe(true);
      // Should not have a where clause when including revoked
      const callArgs = findAllStub.firstCall.args[0];
      expect(callArgs).not.toHaveProperty('where');
    });
  });

  describe('hasActiveGrant', () => {
    it('should return true for calendar with active grant', async () => {
      const calendarId = uuidv4();
      const mockGrant = {
        id: uuidv4(),
        calendar_id: calendarId,
        revoked_at: null,
        expires_at: null,
      };

      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(mockGrant as any);

      const result = await service.hasActiveGrant(calendarId);

      expect(result).toBe(true);
    });

    it('should return false for calendar with no grant', async () => {
      const calendarId = uuidv4();

      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(null);

      const result = await service.hasActiveGrant(calendarId);

      expect(result).toBe(false);
    });

    it('should return false for calendar with revoked grant', async () => {
      const calendarId = uuidv4();

      // hasActiveGrant queries with WHERE revoked_at IS NULL, so it returns null for revoked grants
      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(null);

      const result = await service.hasActiveGrant(calendarId);

      expect(result).toBe(false);
    });

    it('should return false for calendar with expired grant', async () => {
      const calendarId = uuidv4();

      // hasActiveGrant queries with WHERE expires_at > NOW(), so expired returns null
      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(null);

      const result = await service.hasActiveGrant(calendarId);

      expect(result).toBe(false);
    });
  });

  describe('getGrantForCalendar', () => {
    it('should return active grant for calendar', async () => {
      const calendarId = uuidv4();
      const grantId = uuidv4();
      const mockGrantEntity = {
        id: grantId,
        calendar_id: calendarId,
        revoked_at: null,
        expires_at: null,
        toModel: function() {
          const grant = new ComplimentaryGrant(this.id);
          grant.calendarId = this.calendar_id;
          grant.revokedAt = this.revoked_at;
          grant.expiresAt = this.expires_at;
          return grant;
        },
      };

      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(mockGrantEntity as any);

      const grant = await service.getGrantForCalendar(calendarId);

      expect(grant).not.toBeNull();
      expect(grant?.calendarId).toBe(calendarId);
    });

    it('should return null when no active grant exists for calendar', async () => {
      const calendarId = uuidv4();

      sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(null);

      const grant = await service.getGrantForCalendar(calendarId);

      expect(grant).toBeNull();
    });
  });

  describe('hasFundingAccess', () => {
    it('should return true if hasActiveGrant returns true', async () => {
      const calendarId = uuidv4();

      sandbox.stub(service, 'hasActiveGrant').resolves(true);
      sandbox.stub(service, 'hasActiveFundingPlan').resolves(false);

      const result = await service.hasFundingAccess(calendarId);

      expect(result).toBe(true);
    });

    it('should return true if hasActiveFundingPlan returns true', async () => {
      const calendarId = uuidv4();

      sandbox.stub(service, 'hasActiveGrant').resolves(false);
      sandbox.stub(service, 'hasActiveFundingPlan').resolves(true);

      const result = await service.hasFundingAccess(calendarId);

      expect(result).toBe(true);
    });

    it('should return false if both hasActiveGrant and hasActiveFundingPlan return false', async () => {
      const calendarId = uuidv4();

      sandbox.stub(service, 'hasActiveGrant').resolves(false);
      sandbox.stub(service, 'hasActiveFundingPlan').resolves(false);

      const result = await service.hasFundingAccess(calendarId);

      expect(result).toBe(false);
    });

    it('should return false if grant check errors and plan check returns false (fail-secure)', async () => {
      const calendarId = uuidv4();

      sandbox.stub(service, 'hasActiveGrant').rejects(new Error('DB error'));
      sandbox.stub(service, 'hasActiveFundingPlan').resolves(false);

      const result = await service.hasFundingAccess(calendarId);

      expect(result).toBe(false);
    });

    it('should return false if grant check returns false and plan check errors (fail-secure)', async () => {
      const calendarId = uuidv4();

      sandbox.stub(service, 'hasActiveGrant').resolves(false);
      sandbox.stub(service, 'hasActiveFundingPlan').rejects(new Error('DB error'));

      const result = await service.hasFundingAccess(calendarId);

      expect(result).toBe(false);
    });

    it('should return false if both checks error (fail-secure)', async () => {
      const calendarId = uuidv4();

      sandbox.stub(service, 'hasActiveGrant').rejects(new Error('Grant DB error'));
      sandbox.stub(service, 'hasActiveFundingPlan').rejects(new Error('Sub DB error'));

      const result = await service.hasFundingAccess(calendarId);

      expect(result).toBe(false);
    });

    it('should not check funding plan if grant check succeeds with true', async () => {
      const calendarId = uuidv4();

      sandbox.stub(service, 'hasActiveGrant').resolves(true);
      const subStub = sandbox.stub(service, 'hasActiveFundingPlan').resolves(false);

      await service.hasFundingAccess(calendarId);

      expect(subStub.called).toBe(false);
    });
  });

  describe('checkFundingAccess', () => {
    const feature = 'widget_embedding';
    let calendarId: string;
    let ownerId: string;

    beforeEach(() => {
      calendarId = uuidv4();
      ownerId = uuidv4();
      mockCalendarInterface.getCalendarOwnerAccountId.resolves(ownerId);
    });

    /** Stub the single instance funding-settings row. */
    function stubFundingEnabled(enabled: boolean): sinon.SinonStub {
      return sandbox.stub(FundingSettingsEntity, 'findOne').resolves({
        id: uuidv4(),
        enabled,
        monthly_price: 1000000,
        yearly_price: 10000000,
        currency: 'USD',
        pay_what_you_can: false,
        grace_period_days: 7,
        toModel: function() {
          const settings = new FundingSettings(this.id);
          settings.enabled = this.enabled;
          settings.monthlyPrice = this.monthly_price;
          settings.yearlyPrice = this.yearly_price;
          settings.currency = this.currency;
          settings.payWhatYouCan = this.pay_what_you_can;
          settings.gracePeriodDays = this.grace_period_days;
          return settings;
        },
      } as any);
    }

    /**
     * Stub the accounts-domain admin check for the calendar owner. Returns the
     * stub so tests can assert the accounts domain was never consulted at all.
     */
    function stubOwnerIsAdmin(isAdmin: boolean): sinon.SinonStub {
      mockAccountsInterface.accountIsAdmin.withArgs(ownerId).resolves(isAdmin);
      return mockAccountsInterface.accountIsAdmin;
    }

    /** Stub the active complimentary grant lookup for the calendar. */
    function stubGrant(hasGrant: boolean): sinon.SinonStub {
      return sandbox.stub(ComplimentaryGrantEntity, 'findOne').resolves(
        hasGrant ? { calendar_id: calendarId, revoked_at: null, expires_at: null } as any : null,
      );
    }

    /**
     * Stub the calendar's funding-plan allocation. Pass null for no allocation,
     * or plan overrides to shape the funding plan the allocation belongs to.
     *
     * The fake honours the include's status filter — an exact status, or an
     * `Op.in` list — exactly as the database would: a query written without
     * the status join still sees the allocation row, whatever state its plan
     * is in. That asymmetry is what lets the suspended and cancelled tests
     * below fail if the join filter is ever dropped from qualifyingFundingPlan.
     *
     * Two query shapes read this table and both land here, because sinon can
     * only stub a method once:
     *  - `findOne` — the gate (qualifyingFundingPlan) and the deprecated
     *    hasActiveFundingPlan baseline.
     *  - `findAll` — the bulk admin vocabulary (getPlanStatusForCalendars),
     *    which selects calendar ids only.
     *
     * @param plan - Funding plan overrides, or null for no allocation at all
     * @returns The findOne stub, for tests asserting the gate consulted it
     */
    function stubAllocation(
      plan: {
        status?: string;
        cancelled_at?: Date | null;
        cancel_at?: Date | null;
        current_period_end?: Date | null;
        past_due_since?: Date | null;
      } | null,
    ): sinon.SinonStub {
      /** The allocation row as the query in `options` would see it, or null. */
      const visibleRow = (options?: any) => {
        if (plan === null) {
          return null;
        }

        const fundingPlan = {
          status: 'active',
          cancelled_at: null,
          cancel_at: null,
          current_period_end: new Date(Date.now() + 30 * DAY),
          past_due_since: null,
          ...plan,
        };

        const joinedStatus = options?.include?.[0]?.where?.status;
        const admitted = joinedStatus === undefined
          || (typeof joinedStatus === 'string'
            ? fundingPlan.status === joinedStatus
            : (joinedStatus[Op.in] as string[]).includes(fundingPlan.status));
        if (!admitted) {
          return null;
        }

        return {
          calendar_id: calendarId,
          end_time: null,
          fundingPlan,
        } as any;
      };

      sandbox.stub(CalendarFundingPlanEntity, 'findAll').callsFake(async (options?: any) => {
        const row = visibleRow(options);
        if (!row) {
          return [];
        }

        // The bulk vocabulary selects calendar_id only and never reads the
        // joined plan, so hand it the shape it actually consumes.
        return options?.attributes ? [{ calendar_id: calendarId } as any] : [row];
      });

      return sandbox.stub(CalendarFundingPlanEntity, 'findOne').callsFake(async (options?: any) => visibleRow(options));
    }

    describe('invariant 1: funding not enabled on the instance', () => {
      it('should open the gate without consulting any funding state', async () => {
        stubFundingEnabled(false);
        const grantStub = stubGrant(false);
        const allocationStub = stubAllocation(null);
        const adminStub = stubOwnerIsAdmin(false);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
        // Instance autonomy (DEC-001): a calendar's funding state is irrelevant
        // when the instance operator has not turned funding on at all.
        expect(grantStub.called).toBe(false);
        expect(allocationStub.called).toBe(false);
        expect(adminStub.called).toBe(false);
      });
    });

    describe('invariant 2: admin-exempt', () => {
      it('should open the gate for a calendar owned by an admin', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(true);
        const grantStub = stubGrant(false);
        const allocationStub = stubAllocation(null);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
        // Admin exemption is decided before any funding state is read
        expect(grantStub.called).toBe(false);
        expect(allocationStub.called).toBe(false);
      });

      it('should fall through to funding state when the owner is not an admin', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        const allocationStub = stubAllocation(null);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
        expect(allocationStub.called).toBe(true);
      });

      it('should fall through to funding state when the calendar has no resolvable owner', async () => {
        stubFundingEnabled(true);
        mockCalendarInterface.getCalendarOwnerAccountId.resolves(null);
        const adminStub = stubOwnerIsAdmin(true);
        stubGrant(true);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
        expect(adminStub.called).toBe(false);
      });
    });

    describe('invariant 3: active plan or grant', () => {
      it('should open the gate for an active complimentary grant', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(true);
        const allocationStub = stubAllocation(null);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
        expect(allocationStub.called).toBe(false);
      });

      it('should open the gate for an active funding plan allocation', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        stubAllocation({});

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
      });

      it('should close the gate with neither a grant nor a funding plan allocation', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        stubAllocation(null);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      /**
       * The two cases below give the plan dates that would grant access on
       * their own (no cancellation, a period end weeks away, written just
       * now), so only the status join filter in qualifyingFundingPlan can
       * produce the denial. Each fails if that filter is removed.
       */
      it('should close the gate when the allocation points at a cancelled plan', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        stubAllocation({ status: 'cancelled' });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      it('should close the gate when the allocation points at a suspended plan', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        stubAllocation({ status: 'suspended' });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      /**
       * A past-due plan keeps its calendars covered through the instance grace
       * period (DEC-022). The grace is measured from past_due_since, the
       * instant the plan became past due, as the suspension job measures it,
       * so coverage ends at the instant the job becomes entitled to suspend —
       * whether or not it has run yet.
       */
      it('should keep the gate open for a past_due plan inside its grace period', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // Payment failed two days ago; the instance grace period is 7 days.
        stubAllocation({ status: 'past_due', past_due_since: new Date(Date.now() - 2 * DAY) });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
      });

      it('should close the gate for a past_due plan whose grace period has expired', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // Eight days past due and the suspension job has not run yet: the
        // period end weeks ahead must not stretch the dunning window.
        stubAllocation({
          status: 'past_due',
          past_due_since: new Date(Date.now() - 8 * DAY),
          current_period_end: new Date(Date.now() + 30 * DAY),
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      // A missing or unparseable instant must not leave the period end weeks
      // ahead as the only boundary standing.
      it.each([
        ['missing', null],
        ['unreadable', new Date(Number.NaN)],
      ])('should close the gate for a past_due plan whose past-due instant is %s', async (_label, pastDueSince) => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        stubAllocation({ status: 'past_due', past_due_since: pastDueSince });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      it('should ignore later writes to a past_due plan when measuring its grace', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // Past due for eight days but written a minute ago — a resume, or a
        // provider echo. The grace runs from the failure, not the last write.
        stubAllocation({
          status: 'past_due',
          past_due_since: new Date(Date.now() - 8 * DAY),
          updatedAt: new Date(Date.now() - 60 * 1000),
        } as any);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      it('should close the gate for a past_due plan whose scheduled cancellation has passed', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // Still inside the dunning grace, but the plan was set to end an hour
        // ago. Earliest boundary wins: grace never outlasts a cancellation.
        stubAllocation({
          status: 'past_due',
          past_due_since: new Date(Date.now() - DAY),
          cancel_at: new Date(Date.now() - HOUR),
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      it('should close the gate once the paid-through period and its grace window have passed', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // The plan the missed-webhook case actually produces: a deletion that
        // never arrived leaves status 'active' and no cancellation marker at
        // all, so only the paid-through date can end access.
        stubAllocation({
          status: 'active',
          cancelled_at: null,
          current_period_end: new Date(Date.now() - 30 * DAY),
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      it('should keep the gate open inside the grace window after the paid-through date', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // Two days past the period end with a 7-day grace window: a customer
        // mid-dunning, or a renewal whose webhook has not landed yet, keeps
        // access until the instance's own grace period runs out.
        stubAllocation({
          status: 'active',
          cancelled_at: null,
          current_period_end: new Date(Date.now() - 2 * DAY),
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
      });

      /**
       * The cases below are the cancel-at-period-end states: an 'active' plan
       * carrying a cancel_at boundary, which is exactly what cancel(id, false)
       * now writes. Access has to survive right up to the boundary and stop at
       * it, whether or not the provider's deletion event ever arrives.
       */
      it('should keep the gate open until a scheduled cancellation is reached', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // Cancelled, but paid through a boundary still an hour away: the
        // customer bought this time and must keep it.
        stubAllocation({
          status: 'active',
          cancel_at: new Date(Date.now() + HOUR),
          current_period_end: new Date(Date.now() + HOUR),
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
      });

      it('should close the gate once a scheduled cancellation has passed, with no deletion webhook', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // The missed-webhook path: customer.subscription.deleted never
        // arrived, so the plan still says 'active' and its period end is
        // inside the grace window. Only cancel_at reveals that access ended.
        stubAllocation({
          status: 'active',
          cancel_at: new Date(Date.now() - HOUR),
          current_period_end: new Date(Date.now() - HOUR),
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      it('should close the gate on a passed cancellation however long the period runs', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // Cancelling earlier than the period end is a shape Stripe supports
        // (cancel_at set to an arbitrary date). Earliest-wins means the
        // cancellation governs, not the weeks of period still on the row.
        stubAllocation({
          status: 'active',
          cancel_at: new Date(Date.now() - HOUR),
          current_period_end: new Date(Date.now() + 30 * DAY),
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      it('should close the gate on a passed cancellation with no period end recorded', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        stubAllocation({
          status: 'active',
          cancel_at: new Date(Date.now() - HOUR),
          current_period_end: null,
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(false);
      });

      it('should ignore cancelled_at on an active plan, which records a request rather than an end', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        // cancelled_at is written the instant the customer clicks cancel. If
        // planAccessExpiry read it, a cancel-at-period-end would revoke
        // access on the spot — the exact defect cancel_at exists to fix. No
        // writer produces this combination today; the assertion is here so
        // that stays true.
        stubAllocation({
          status: 'active',
          cancelled_at: new Date(Date.now() - HOUR),
          cancel_at: null,
          current_period_end: new Date(Date.now() + 30 * DAY),
        });

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
      });
    });

    describe('invariant 4: indeterminate reads', () => {
      it('should close every gate when the instance funding settings cannot be read', async () => {
        sandbox.stub(FundingSettingsEntity, 'findOne').rejects(new Error('DB error'));
        stubOwnerIsAdmin(false);
        stubGrant(true);

        // Still fail-closed — but signalled by throwing rather than by
        // returning false, because a consumer that answers this one with 402
        // tells an operator their community owes money to fix our outage.
        // A bare boolean cannot carry that distinction.
        await expect(service.checkFundingAccess(calendarId, feature))
          .rejects.toThrow(FundingAccessIndeterminateError);
      });

      it('should name the indeterminate denial distinctly from any other failure', async () => {
        sandbox.stub(FundingSettingsEntity, 'findOne').rejects(new Error('DB error'));

        // errorName is what crosses the wire, so it is what a consumer can
        // key on to keep this out of the 402 path.
        await expect(service.checkFundingAccess(calendarId, feature))
          .rejects.toMatchObject({ name: 'FundingAccessIndeterminateError' });
      });

      it('should raise the indeterminate error rather than exempt an admin when no calendar interface is wired', async () => {
        const unwiredService = new FundingService(eventBus);
        stubFundingEnabled(true);
        stubOwnerIsAdmin(true);
        stubGrant(false);
        stubAllocation(null);

        // A construction-order guard, not a production path: the owner really
        // may be an admin, but with no calendar domain injected this source
        // cannot answer. That neither grants nor proves "not covered".
        await expect(unwiredService.checkFundingAccess(calendarId, feature))
          .rejects.toThrow(FundingAccessIndeterminateError);
      });

      it('should open the gate on a determinate grant when the owner admin-role lookup fails', async () => {
        stubFundingEnabled(true);
        mockAccountsInterface.accountIsAdmin.rejects(new Error('DB error'));
        stubGrant(true);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
      });

      it('should open the gate on a determinate grant when the owner lookup fails', async () => {
        stubFundingEnabled(true);
        mockCalendarInterface.getCalendarOwnerAccountId.rejects(new Error('Calendar domain unavailable'));
        stubGrant(true);

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
      });

      it('should open the gate on a determinate plan allocation when the owner admin-role lookup fails', async () => {
        stubFundingEnabled(true);
        mockAccountsInterface.accountIsAdmin.rejects(new Error('DB error'));
        stubGrant(false);
        stubAllocation({});

        const allowed = await service.checkFundingAccess(calendarId, feature);

        expect(allowed).toBe(true);
      });

      it('should open the gate on a determinate plan allocation when the grant lookup fails', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        sandbox.stub(ComplimentaryGrantEntity, 'findOne').rejects(new Error('DB error'));
        const allocationStub = stubAllocation({});

        const allowed = await service.checkFundingAccess(calendarId, feature);

        // A grant read that fell over says nothing about the paid allocation
        // sitting right next to it
        expect(allowed).toBe(true);
        expect(allocationStub.called).toBe(true);
      });

      it('should raise the indeterminate error when the owner admin-role lookup fails and nothing else covers the calendar', async () => {
        stubFundingEnabled(true);
        mockAccountsInterface.accountIsAdmin.rejects(new Error('DB error'));
        stubGrant(false);
        stubAllocation(null);

        await expect(service.checkFundingAccess(calendarId, feature))
          .rejects.toThrow(FundingAccessIndeterminateError);
      });

      it('should raise the indeterminate error when the grant lookup fails and there is no plan allocation', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        sandbox.stub(ComplimentaryGrantEntity, 'findOne').rejects(new Error('DB error'));
        stubAllocation(null);

        await expect(service.checkFundingAccess(calendarId, feature))
          .rejects.toThrow(FundingAccessIndeterminateError);
      });

      it('should raise the indeterminate error when the funding plan lookup fails', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        sandbox.stub(CalendarFundingPlanEntity, 'findOne').rejects(new Error('DB error'));

        await expect(service.checkFundingAccess(calendarId, feature))
          .rejects.toThrow(FundingAccessIndeterminateError);
      });

      it('should log an unreadable source without naming the calendar in the log or the error', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        const readError = new Error('DB error');
        sandbox.stub(CalendarFundingPlanEntity, 'findOne').rejects(readError);
        const errorLog = sandbox.stub(logger, 'error');

        const thrown = await service.checkFundingAccess(calendarId, feature).catch((error: unknown) => error);

        expect(thrown).toBeInstanceOf(FundingAccessIndeterminateError);
        expect((thrown as Error).message).not.toContain(calendarId);
        sinon.assert.calledOnce(errorLog);
        sinon.assert.calledWithMatch(errorLog, {
          err: readError,
          context: 'checkFundingAccess: funding plan lookup unreadable',
        });
        expect(inspect(errorLog.firstCall.args, { depth: null })).not.toContain(calendarId);
      });

      it('should raise the indeterminate error when every funding read fails', async () => {
        stubFundingEnabled(true);
        mockAccountsInterface.accountIsAdmin.rejects(new Error('DB error'));
        sandbox.stub(ComplimentaryGrantEntity, 'findOne').rejects(new Error('DB error'));
        sandbox.stub(CalendarFundingPlanEntity, 'findOne').rejects(new Error('DB error'));

        await expect(service.checkFundingAccess(calendarId, feature))
          .rejects.toThrow(FundingAccessIndeterminateError);
      });
    });

    describe('input validation', () => {
      it('should reject a calendarId that is not a UUID', async () => {
        await expect(service.checkFundingAccess('not-a-uuid', feature))
          .rejects.toThrow(ValidationError);
      });

      it('should reject a feature key that is not in the registry', async () => {
        await expect(service.checkFundingAccess(calendarId, 'made_up_feature' as any))
          .rejects.toThrow(ValidationError);
      });
    });

    describe('calendarIdsWithoutFundingAccess', () => {
      it.each([
        { name: 'an administrator\'s calendar', isAdmin: true, hasGrant: false, plan: null, allowed: true },
        { name: 'a grant', isAdmin: false, hasGrant: true, plan: null, allowed: true },
        { name: 'an active plan', isAdmin: false, hasGrant: false, plan: {}, allowed: true },
        {
          name: 'a plan past its access boundary',
          isAdmin: false,
          hasGrant: false,
          plan: { current_period_end: new Date(Date.now() - 30 * DAY) },
          allowed: false,
        },
        { name: 'no cover', isAdmin: false, hasGrant: false, plan: null, allowed: false },
      ])('should agree with the gate for $name', async ({ isAdmin, hasGrant, plan, allowed }) => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(isAdmin);
        stubGrant(hasGrant);
        stubAllocation(plan);

        expect(await service.checkFundingAccess(calendarId, feature)).toBe(allowed);
        expect(await service.calendarIdsWithoutFundingAccess([calendarId], feature))
          .toEqual(allowed ? [] : [calendarId]);
      });

      it('should return exactly the uncovered ids, reading the settings once', async () => {
        const [uncoveredFirst, covered, uncoveredLast] = [uuidv4(), uuidv4(), uuidv4()];
        const settingsStub = stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        sandbox.stub(ComplimentaryGrantEntity, 'findOne').callsFake(async (options?: any) => (
          options.where.calendar_id === covered ? { calendar_id: covered } as any : null
        ));
        stubAllocation(null);

        const ids = await service.calendarIdsWithoutFundingAccess(
          [uncoveredFirst, covered, uncoveredLast],
          feature,
        );

        expect(ids).toEqual([uncoveredFirst, uncoveredLast]);
        expect(settingsStub.callCount).toBe(1);
      });

      it('should return nothing, without any per-calendar read, when funding is off', async () => {
        stubFundingEnabled(false);
        const adminStub = stubOwnerIsAdmin(false);
        const grantStub = stubGrant(false);
        const allocationStub = stubAllocation(null);

        const ids = await service.calendarIdsWithoutFundingAccess([calendarId, uuidv4()], feature);

        expect(ids).toEqual([]);
        expect(mockCalendarInterface.getCalendarOwnerAccountId.called).toBe(false);
        expect(adminStub.called).toBe(false);
        expect(grantStub.called).toBe(false);
        expect(allocationStub.called).toBe(false);
      });

      it.each([
        ['a list of calendars', () => [calendarId]],
        ['an empty list', () => []],
      ])('should raise the indeterminate error for %s when the settings cannot be read', async (_label, ids) => {
        sandbox.stub(FundingSettingsEntity, 'findOne').rejects(new Error('DB error'));

        await expect(service.calendarIdsWithoutFundingAccess(ids(), feature))
          .rejects.toThrow(FundingAccessIndeterminateError);
      });

      it.each(['grant', 'plan'])('should raise the indeterminate error when one calendar has an unreadable %s', async (unreadable) => {
        const unreadableId = uuidv4();
        const readSource = (source: string) => async (options?: any) => {
          if (source === unreadable && options.where.calendar_id === unreadableId) {
            throw new Error('DB error');
          }
          return null;
        };
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        sandbox.stub(ComplimentaryGrantEntity, 'findOne').callsFake(readSource('grant'));
        sandbox.stub(CalendarFundingPlanEntity, 'findOne').callsFake(readSource('plan'));

        await expect(service.calendarIdsWithoutFundingAccess([calendarId, unreadableId, uuidv4()], feature))
          .rejects.toThrow(FundingAccessIndeterminateError);
      });

      it.each([true, false])('should reject an unregistered feature key when funding enabled is %s', async (enabled) => {
        stubFundingEnabled(enabled);

        await expect(service.calendarIdsWithoutFundingAccess([], 'made_up_feature' as any))
          .rejects.toThrow(ValidationError);
      });

      it('should reject an id that is not a UUID when funding is on', async () => {
        stubFundingEnabled(true);
        stubOwnerIsAdmin(false);
        stubGrant(false);
        stubAllocation(null);

        await expect(service.calendarIdsWithoutFundingAccess([calendarId, 'not-a-uuid'], feature))
          .rejects.toThrow(ValidationError);
      });

      it('should return nothing for an id that is not a UUID when funding is off', async () => {
        stubFundingEnabled(false);

        expect(await service.calendarIdsWithoutFundingAccess(['not-a-uuid'], feature)).toEqual([]);
      });
    });

    describe('parity with the legacy status vocabularies', () => {
      /**
       * Builds the funding plan a resubscribe leaves behind, by driving a real
       * entity through the production status-transition hook rather than
       * asserting what we imagine that hook writes. Assigning .status is what
       * populates previous('status'), which is what the hook reads.
       */
      function buildReactivatedPlan(): {
        status: string;
        cancelled_at: Date | null;
        cancel_at: Date | null;
        current_period_end: Date | null;
      } {
        const plan = FundingPlanEntity.build({
          id: uuidv4(),
          account_id: uuidv4(),
          provider_config_id: uuidv4(),
          provider_subscription_id: 'sub_test',
          provider_customer_id: 'cus_test',
          status: 'cancelled',
          billing_cycle: 'monthly',
          amount: 1000000,
          currency: 'USD',
          current_period_start: new Date(Date.now() - DAY),
          current_period_end: new Date(Date.now() + 30 * DAY),
          cancelled_at: new Date(Date.now() - 10 * DAY),
          cancel_at: new Date(Date.now() - 10 * DAY),
          suspended_at: null,
        });

        plan.status = 'active';
        FundingPlanEntity.validateStatusTransition(plan);

        return {
          status: plan.status,
          cancelled_at: plan.cancelled_at,
          cancel_at: plan.cancel_at,
          current_period_end: plan.current_period_end,
        };
      }

      function planFor(world: { reactivated: boolean; plan: Record<string, unknown> }): Record<string, unknown> {
        return world.reactivated ? buildReactivatedPlan() : world.plan;
      }

      /**
       * Each world is a database state that produces one value of each status
       * vocabulary. checkFundingAccess must reach the same allow/deny outcome
       * the legacy widget gate reached for that state, where the legacy gate is
       * the composite: instance enabled -> admin bypass -> hasFundingAccess.
       *
       * The last two worlds are the ones that give the display/gate assertion
       * its teeth. Every world above them is decided the same way by an
       * allocation-row lookup and by the boundary-aware predicate, so none of
       * them can tell those two rules apart. The boundary worlds can: the
       * allocation row is present and its plan still says 'active', and only
       * the plan's own dates reveal that access has ended. They are therefore
       * also the worlds where the legacy vocabularies visibly disagree with the
       * current ones — `legacyAllowed` and `legacyPlanStatus` still say the
       * calendar is covered — which is the divergence recorded on
       * hasActiveFundingPlan and getPlanStatusForCalendars, not a defect here.
       */
      const worlds = [
        {
          name: 'admin-owned calendar with no funding state',
          isAdmin: true,
          hasGrant: false,
          hasAllocation: false,
          reactivated: false,
          plan: {},
          calendarStatus: 'admin_exempt',
          legacyPlanStatus: undefined,
          allowed: true,
          legacyAllowed: true,
        },
        {
          name: 'calendar with an active complimentary grant',
          isAdmin: false,
          hasGrant: true,
          hasAllocation: false,
          reactivated: false,
          plan: {},
          calendarStatus: 'grant',
          legacyPlanStatus: 'grant',
          allowed: true,
          legacyAllowed: true,
        },
        {
          name: 'calendar with an active funding plan allocation',
          isAdmin: false,
          hasGrant: false,
          hasAllocation: true,
          reactivated: false,
          plan: {},
          calendarStatus: 'covered',
          legacyPlanStatus: 'subscribed',
          allowed: true,
          legacyAllowed: true,
        },
        {
          // A plan resubscribed after cancellation. The status-transition hook
          // clears cancelled_at on cancelled -> active, so no stale
          // cancellation marker can deny a customer who is paying again.
          name: 'calendar whose funding plan was reactivated after cancellation',
          isAdmin: false,
          hasGrant: false,
          hasAllocation: true,
          reactivated: true,
          plan: {},
          calendarStatus: 'covered',
          legacyPlanStatus: 'subscribed',
          allowed: true,
          legacyAllowed: true,
        },
        {
          name: 'calendar with no funding state at all',
          isAdmin: false,
          hasGrant: false,
          hasAllocation: false,
          reactivated: false,
          plan: {},
          calendarStatus: 'not_covered',
          legacyPlanStatus: undefined,
          allowed: false,
          legacyAllowed: false,
        },
        {
          // A cancel-at-period-end whose boundary has passed while the
          // provider's customer.subscription.deleted never arrived. The plan
          // still says 'active' — deliberately, that is what this cancellation
          // mode writes — and the allocation row is untouched, so cancel_at is
          // the only thing that ends access.
          name: 'calendar whose funding plan passed its scheduled cancellation with no deletion webhook',
          isAdmin: false,
          hasGrant: false,
          hasAllocation: true,
          reactivated: false,
          plan: { cancel_at: new Date(Date.now() - DAY) },
          calendarStatus: 'not_covered',
          legacyPlanStatus: 'subscribed',
          allowed: false,
          legacyAllowed: true,
        },
        {
          // The same cancellation before its boundary. Still fully entitled:
          // the customer paid through it. Nothing in the legacy vocabularies
          // disagrees here, which is the point — a scheduled cancellation must
          // cost nothing until it lands.
          name: 'calendar whose funding plan is cancelling at a boundary still ahead of it',
          isAdmin: false,
          hasGrant: false,
          hasAllocation: true,
          reactivated: false,
          plan: { cancel_at: new Date(Date.now() + 10 * DAY) },
          calendarStatus: 'covered',
          legacyPlanStatus: 'subscribed',
          allowed: true,
          legacyAllowed: true,
        },
        {
          // A plan whose renewal silently never happened: still 'active', still
          // allocated, but its paid-through date and the instance grace period
          // are both behind us.
          name: 'calendar whose funding plan ran past its paid-through date and grace period',
          isAdmin: false,
          hasGrant: false,
          hasAllocation: true,
          reactivated: false,
          plan: { current_period_end: new Date(Date.now() - 30 * DAY) },
          calendarStatus: 'not_covered',
          legacyPlanStatus: 'subscribed',
          allowed: false,
          legacyAllowed: true,
        },
      ] as const;

      for (const world of worlds) {
        it(`should decide identically to the legacy vocabularies for a ${world.name}`, async () => {
          stubFundingEnabled(true);
          stubOwnerIsAdmin(world.isAdmin);
          stubGrant(world.hasGrant);
          stubAllocation(world.hasAllocation ? planFor(world) : null);
          mockCalendarInterface.isCalendarOwnerById.resolves(true);
          sandbox.stub(ComplimentaryGrantEntity, 'findAll').resolves(
            world.hasGrant ? [{ calendar_id: calendarId } as any] : [],
          );
          // The bulk allocation read is served by stubAllocation above — it
          // owns CalendarFundingPlanEntity.findAll for every query shape.

          // Unified single-calendar vocabulary. No longer "legacy": this and
          // the gate now share one predicate, so this assertion is a check
          // that the display and the decision agree, not a compatibility
          // mapping between two different rules.
          expect(await service.getFundingStatusForCalendar(ownerId, calendarId))
            .toBe(world.calendarStatus);

          // Legacy vocabulary 2: bulk plan status ('none' is an absent key)
          const bulk = await service.getPlanStatusForCalendars([calendarId]);
          expect(bulk.get(calendarId)).toBe(world.legacyPlanStatus);

          // Legacy composite gate decision (calendar.ts widget gate)
          const legacyDecision = world.isAdmin || await service.hasFundingAccess(calendarId);
          expect(legacyDecision).toBe(world.legacyAllowed);

          expect(await service.checkFundingAccess(calendarId, feature)).toBe(world.allowed);
        });
      }
    });
  });

  describe('createCheckoutSession', () => {
    const accountId = uuidv4();
    const calendarId = uuidv4();
    const providerConfigId = uuidv4();
    const returnUrl = 'https://pavillion.dev/return';

    beforeEach(() => {
      // Stub config domain so URL validation uses the same domain as the test returnUrl,
      // regardless of local.yaml overrides in the developer's environment.
      sandbox.stub(config, 'get').withArgs('domain').returns('pavillion.dev');
    });

    function stubEnabledStripeProvider() {
      const mockEntity = {
        id: providerConfigId,
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Stripe',
        toModel: function() {
          const config = new ProviderConfig(this.id, 'stripe');
          config.enabled = true;
          config.displayName = this.display_name;
          return config;
        },
        decryptCredentials: () => '{}',
        decryptWebhookSecret: () => 'whsec_test',
      };
      sandbox.stub(ProviderConfigEntity, 'findOne').resolves(mockEntity as any);
      return mockEntity;
    }

    function stubSettings(overrides?: Partial<{
      monthlyPrice: number;
      yearlyPrice: number;
      currency: string;
      payWhatYouCan: boolean;
    }>) {
      const mockSettings = {
        toModel: () => {
          const settings = new FundingSettings();
          settings.monthlyPrice = overrides?.monthlyPrice ?? 1000000;
          settings.yearlyPrice = overrides?.yearlyPrice ?? 10000000;
          settings.currency = overrides?.currency ?? 'USD';
          settings.payWhatYouCan = overrides?.payWhatYouCan ?? false;
          return settings;
        },
      };
      sandbox.stub(FundingSettingsEntity, 'findOne').resolves(mockSettings as any);
    }

    function stubMockAdapter() {
      const mockAdapter = {
        createCheckoutSession: sandbox.stub().resolves({
          clientSecret: 'cs_secret_abc',
          sessionId: 'cs_test_abc123',
        }),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);
      return mockAdapter;
    }

    it('should create checkout session with valid inputs (fixed pricing)', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();
      const mockAdapter = stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(true);

      const result = await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [calendarId]);

      expect(result.clientSecret).toBe('cs_secret_abc');
      expect(result.sessionId).toBe('cs_test_abc123');
      expect(mockAdapter.createCheckoutSession.calledOnce).toBe(true);

      const params = mockAdapter.createCheckoutSession.firstCall.args[0];
      expect(params.accountId).toBe(accountId);
      expect(params.interval).toBe('month');
      expect(params.amount).toBe(1000000);
      expect(params.currency).toBe('USD');
    });

    it('should pass the instance title as the product name', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();
      const mockAdapter = stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(true);
      service.setConfigurationInterface({
        getAllSettings: sandbox.stub().resolves({ siteTitle: 'Pavillion Staging' }),
      } as any);

      await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [calendarId]);

      expect(mockAdapter.createCheckoutSession.firstCall.args[0].productName).toBe('Pavillion Staging');
    });

    it('should fall back to the configured domain when the instance title is empty', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();
      const mockAdapter = stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(true);
      service.setConfigurationInterface({
        getAllSettings: sandbox.stub().resolves({ siteTitle: '' }),
      } as any);

      await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [calendarId]);

      expect(mockAdapter.createCheckoutSession.firstCall.args[0].productName).toBe('pavillion.dev');
    });

    it('should fall back to the configured domain when no configuration interface is injected', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();
      const mockAdapter = stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(true);

      await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [calendarId]);

      expect(mockAdapter.createCheckoutSession.firstCall.args[0].productName).toBe('pavillion.dev');
    });

    it('should use yearly price for yearly billing cycle', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings({ yearlyPrice: 10000000 });
      const mockAdapter = stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(true);

      await service.createCheckoutSession(accountId, 'yearly', returnUrl, undefined, [calendarId]);

      const params = mockAdapter.createCheckoutSession.firstCall.args[0];
      expect(params.interval).toBe('year');
      expect(params.amount).toBe(10000000);
    });

    it('should create checkout session with PWYC amount', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings({ payWhatYouCan: true });
      const mockAdapter = stubMockAdapter();

      const pwycAmount = 500000; // $5.00

      await service.createCheckoutSession(accountId, 'monthly', returnUrl, pwycAmount);

      const params = mockAdapter.createCheckoutSession.firstCall.args[0];
      expect(params.amount).toBe(pwycAmount);
    });

    it('should pass calendarIds to adapter when provided', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();
      const mockAdapter = stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(true);

      const calIds = [calendarId];
      await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, calIds);

      const params = mockAdapter.createCheckoutSession.firstCall.args[0];
      expect(params.calendarIds).toEqual(calIds);
    });

    it('should reject if user already has active funding plan', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves({ id: uuidv4(), status: 'active' } as any);

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl),
      ).rejects.toThrow(ActiveFundingPlanExistsError);
    });


    it('should reject if no Stripe provider is configured', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      sandbox.stub(ProviderConfigEntity, 'findOne').resolves(null);

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl),
      ).rejects.toThrow(ProviderNotConfiguredError);
    });

    it('should reject if Stripe provider is disabled', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      // findOne returns null because query has enabled: true
      sandbox.stub(ProviderConfigEntity, 'findOne').resolves(null);

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl),
      ).rejects.toThrow(ProviderNotConfiguredError);
    });

    it('should reject invalid billing cycle', async () => {
      await expect(
        service.createCheckoutSession(accountId, 'weekly' as any, returnUrl),
      ).rejects.toThrow(/billing cycle/i);
    });

    it('should reject PWYC amount below minimum', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings({ payWhatYouCan: true });

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl, MIN_PWYC_AMOUNT - 1),
      ).rejects.toThrow(/at least/i);
    });

    it('should reject PWYC amount above maximum', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings({ payWhatYouCan: true });

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl, MAX_PWYC_AMOUNT + 1),
      ).rejects.toThrow(/must not exceed/i);
    });

    it('should reject non-integer PWYC amount', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings({ payWhatYouCan: true });

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl, 150000.5),
      ).rejects.toThrow(/integer/i);
    });

    it('should reject calendarId that user does not own', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();
      stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(false);

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [calendarId]),
      ).rejects.toThrow(ValidationError);
    });

    it('should reject invalid UUID in calendarIds', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, ['not-a-uuid']),
      ).rejects.toThrow(ValidationError);
    });

    it('should reject calendarIds exceeding maximum count', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();

      const tooManyIds = Array.from({ length: 51 }, () => uuidv4());

      await expect(
        service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, tooManyIds),
      ).rejects.toThrow(ValidationError);
    });

    it('should accept PWYC amount at exact minimum boundary', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings({ payWhatYouCan: true });
      const mockAdapter = stubMockAdapter();

      await service.createCheckoutSession(accountId, 'monthly', returnUrl, MIN_PWYC_AMOUNT);

      const params = mockAdapter.createCheckoutSession.firstCall.args[0];
      expect(params.amount).toBe(MIN_PWYC_AMOUNT);
    });

    it('should accept PWYC amount at exact maximum boundary', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings({ payWhatYouCan: true });
      const mockAdapter = stubMockAdapter();

      await service.createCheckoutSession(accountId, 'monthly', returnUrl, MAX_PWYC_AMOUNT);

      const params = mockAdapter.createCheckoutSession.firstCall.args[0];
      expect(params.amount).toBe(MAX_PWYC_AMOUNT);
    });

    it('should reject return_url with foreign origin', async () => {
      await expect(
        service.createCheckoutSession(accountId, 'monthly', 'https://evil.com/phish'),
      ).rejects.toThrow(ValidationError);
    });

    it('should reject return_url with non-http schemes', async () => {
      const maliciousUrls = [
        'javascript:alert(1)',
        'data:text/html,<h1>hi</h1>',
        'ftp://pavillion.dev/file',
      ];

      for (const url of maliciousUrls) {
        await expect(
          service.createCheckoutSession(accountId, 'monthly', url),
        ).rejects.toThrow(ValidationError);
      }
    });

    it('should reject unparseable return_url', async () => {
      await expect(
        service.createCheckoutSession(accountId, 'monthly', 'not a url at all'),
      ).rejects.toThrow(ValidationError);
    });

    it('should accept return_url matching configured domain', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();
      stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(true);

      // Should not throw - pavillion.dev is the test config domain
      await expect(
        service.createCheckoutSession(accountId, 'monthly', 'https://pavillion.dev/return', undefined, [calendarId]),
      ).resolves.toBeDefined();
    });

    it('should accept return_url with path and query params on valid domain', async () => {
      sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
      stubEnabledStripeProvider();
      stubSettings();
      stubMockAdapter();
      mockCalendarInterface.isCalendarOwnerById.resolves(true);

      await expect(
        service.createCheckoutSession(accountId, 'monthly', 'https://pavillion.dev/funding/complete?session_id={CHECKOUT_SESSION_ID}&plan=monthly', undefined, [calendarId]),
      ).resolves.toBeDefined();
    });
  });

  describe('per-calendar pricing', () => {
    const PRICE = 1000000; // $10.00 a month in millicents
    const YEARLY_PRICE = 10000000;
    const returnUrl = 'https://pavillion.dev/return';
    const subscriptionPeriod = {
      currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
      currentPeriodEnd: new Date('2026-02-01T00:00:00Z'),
    };

    let accountId: string;
    let providerConfigId: string;
    let adapter: {
      createCheckoutSession: sinon.SinonStub;
      getSubscription: sinon.SinonStub;
      supportsAmountUpdates: sinon.SinonStub;
      updateSubscriptionAmount: sinon.SinonStub;
    };

    function stubPricing(payWhatYouCan: boolean) {
      sandbox.stub(FundingSettingsEntity, 'findOne').resolves({
        toModel: () => {
          const settings = new FundingSettings();
          settings.monthlyPrice = PRICE;
          settings.yearlyPrice = YEARLY_PRICE;
          settings.currency = 'USD';
          settings.payWhatYouCan = payWhatYouCan;
          return settings;
        },
      } as any);
    }

    /**
     * Complete the checkout the adapter was last asked to create, reporting
     * back what the provider actually charged and carrying the session's
     * calendar metadata through as the provider would.
     */
    async function completeCheckout(chargedAmount: number, period = subscriptionPeriod) {
      const params = adapter.createCheckoutSession.lastCall.args[0];
      const subscriptionId = `sub_${uuidv4()}`;
      adapter.getSubscription.resolves({
        ...period,
        status: 'active',
        amount: chargedAmount,
        currency: 'USD',
      });

      await service.processWebhookEvent({
        eventId: `evt_${uuidv4()}`,
        eventType: 'checkout.session.completed',
        subscriptionId,
        customerId: 'cus_pricing',
        accountId,
        calendarIds: JSON.stringify(params.calendarIds),
        rawPayload: {},
      }, providerConfigId);

      const plan = await FundingPlanEntity.findOne({ where: { provider_subscription_id: subscriptionId } });
      const allocations = await CalendarFundingPlanEntity.findAll({ where: { funding_plan_id: plan!.id } });
      return { plan: plan!, allocations };
    }

    async function seedActivePlan(billingCycle: 'monthly' | 'yearly', existingAmount: number) {
      const plan = await FundingPlanEntity.create({
        id: uuidv4(),
        account_id: accountId,
        provider_config_id: providerConfigId,
        provider_subscription_id: `sub_${uuidv4()}`,
        provider_customer_id: 'cus_pricing',
        status: 'active',
        billing_cycle: billingCycle,
        amount: existingAmount,
        currency: 'USD',
        current_period_start: subscriptionPeriod.currentPeriodStart,
        current_period_end: subscriptionPeriod.currentPeriodEnd,
      });
      const existing = await CalendarFundingPlanEntity.create({
        id: uuidv4(),
        funding_plan_id: plan.id,
        calendar_id: uuidv4(),
        amount: existingAmount,
        end_time: null,
      });
      return { plan, existing };
    }

    const openAllocation = (calendarId: string) => CalendarFundingPlanEntity.findOne({
      where: { calendar_id: calendarId, end_time: { [Op.is]: null as any } },
    });

    beforeEach(async () => {
      fundingLogWarn.mockClear();
      accountId = uuidv4();
      await AccountEntity.create({
        id: accountId,
        email: `${accountId}@pavillion.dev`,
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      } as any);

      const providerModel = new ProviderConfig(uuidv4(), 'stripe');
      providerModel.enabled = true;
      providerModel.displayName = 'Credit Card';
      const providerEntity = ProviderConfigEntity.fromModel(providerModel);
      await providerEntity.save();
      providerConfigId = providerEntity.id;

      adapter = {
        createCheckoutSession: sandbox.stub().resolves({ clientSecret: 'cs_secret', sessionId: 'cs_test_pricing' }),
        getSubscription: sandbox.stub(),
        supportsAmountUpdates: sandbox.stub().returns(true),
        updateSubscriptionAmount: sandbox.stub().resolves(),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(adapter as any);
      sandbox.stub(config, 'get').withArgs('domain').returns('pavillion.dev');
      mockCalendarInterface.isCalendarOwnerById.resolves(true);
    });

    describe('at checkout, on a fixed-price instance', () => {
      beforeEach(() => stubPricing(false));

      it('should charge the price per calendar and allocate that price to each', async () => {
        const calendarIds = [uuidv4(), uuidv4()];

        await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, calendarIds);

        expect(adapter.createCheckoutSession.firstCall.args[0].amount).toBe(2 * PRICE);

        const { plan, allocations } = await completeCheckout(2 * PRICE);

        expect(plan.amount).toBe(2 * PRICE);
        expect(allocations.map((a) => a.calendar_id).sort()).toEqual([...calendarIds].sort());
        expect(allocations.map((a) => a.amount)).toEqual([PRICE, PRICE]);
        expect(fundingLogWarn).not.toHaveBeenCalled();
      });

      it('should price a yearly plan from the yearly price', async () => {
        await service.createCheckoutSession(accountId, 'yearly', returnUrl, undefined, [uuidv4(), uuidv4()]);

        expect(adapter.createCheckoutSession.firstCall.args[0].amount).toBe(2 * YEARLY_PRICE);

        const { allocations } = await completeCheckout(2 * YEARLY_PRICE, {
          currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
          currentPeriodEnd: new Date('2027-01-01T00:00:00Z'),
        });

        expect(allocations.map((a) => a.amount)).toEqual([YEARLY_PRICE, YEARLY_PRICE]);
      });

      it('should ignore an amount the caller sends', async () => {
        await service.createCheckoutSession(accountId, 'monthly', returnUrl, MIN_PWYC_AMOUNT, [uuidv4()]);

        expect(adapter.createCheckoutSession.firstCall.args[0].amount).toBe(PRICE);
      });

      it('should charge for a repeated calendar id once', async () => {
        // Charging per entry would bill twice for one calendar, and the second
        // entry would then break the open-allocation index when the plan is built.
        const calendarId = uuidv4();

        await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [calendarId, calendarId]);

        const params = adapter.createCheckoutSession.firstCall.args[0];
        expect(params.amount).toBe(PRICE);
        expect(params.calendarIds).toEqual([calendarId]);
      });

      it.each([
        ['omitted', undefined],
        ['empty', []],
      ])('should refuse a session whose calendar ids are %s', async (_label, calendarIds) => {
        await expect(
          service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, calendarIds),
        ).rejects.toThrow(ValidationError);

        expect(adapter.createCheckoutSession.called).toBe(false);
      });
    });

    describe('when the charge no longer matches the configured price', () => {
      beforeEach(() => stubPricing(false));

      it('should split what was charged when the price changed after checkout', async () => {
        await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [uuidv4(), uuidv4()]);

        // The session was opened at an older price: the customer paid 1.5P
        const charged = 3 * PRICE / 2;
        const { plan, allocations } = await completeCheckout(charged);

        expect(plan.amount).toBe(charged);
        expect(allocations.map((a) => a.amount)).toEqual([charged / 2, charged / 2]);
        expect(fundingLogWarn).toHaveBeenCalledOnce();
      });

      it('should keep amounts out of the warning', async () => {
        await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [uuidv4(), uuidv4()]);

        const { plan } = await completeCheckout(3 * PRICE / 2);

        expect(fundingLogWarn.mock.calls[0][0]).toEqual({
          fundingPlanId: plan.id,
          billingCycle: 'monthly',
          calendarCount: 2,
        });
      });

      it('should split the charge across the calendars still owned at completion', async () => {
        const [kept, lost] = [uuidv4(), uuidv4()];
        await service.createCheckoutSession(accountId, 'monthly', returnUrl, undefined, [kept, lost]);
        mockCalendarInterface.isCalendarOwnerById.withArgs(accountId, lost).resolves(false);

        const { allocations } = await completeCheckout(2 * PRICE);

        expect(allocations.map((a) => [a.calendar_id, a.amount])).toEqual([[kept, 2 * PRICE]]);
        expect(fundingLogWarn).toHaveBeenCalledOnce();
      });
    });

    describe('on a pay-what-you-can instance', () => {
      beforeEach(() => stubPricing(true));

      it('should charge the chosen amount once, however many calendars it covers', async () => {
        const amount = 3 * MIN_PWYC_AMOUNT;

        await service.createCheckoutSession(accountId, 'monthly', returnUrl, amount, [uuidv4(), uuidv4()]);

        expect(adapter.createCheckoutSession.firstCall.args[0].amount).toBe(amount);
      });

      it('should divide the plan amount across its calendars', async () => {
        const amount = 3 * MIN_PWYC_AMOUNT;
        await service.createCheckoutSession(accountId, 'monthly', returnUrl, amount, [uuidv4(), uuidv4()]);

        const { allocations } = await completeCheckout(amount);

        expect(allocations.map((a) => a.amount)).toEqual([amount / 2, amount / 2]);
        expect(fundingLogWarn).not.toHaveBeenCalled();
      });

      it('should still start a session that names no calendar', async () => {
        await service.createCheckoutSession(accountId, 'monthly', returnUrl, MIN_PWYC_AMOUNT);

        expect(adapter.createCheckoutSession.calledOnce).toBe(true);
      });

      it('should allocate the caller\'s amount when adding a calendar', async () => {
        await seedActivePlan('monthly', PRICE);
        const calendarId = uuidv4();

        await service.addCalendarToFundingPlan(accountId, calendarId, 2 * MIN_PWYC_AMOUNT);

        expect((await openAllocation(calendarId))!.amount).toBe(2 * MIN_PWYC_AMOUNT);
        expect(adapter.updateSubscriptionAmount.firstCall.args[1]).toBe(PRICE + 2 * MIN_PWYC_AMOUNT);
      });

      it.each([
        ['omitted', undefined],
        ['below the minimum', MIN_PWYC_AMOUNT - 1],
      ])('should refuse to add a calendar when the amount is %s', async (_label, amount) => {
        await seedActivePlan('monthly', PRICE);
        const calendarId = uuidv4();

        await expect(
          service.addCalendarToFundingPlan(accountId, calendarId, amount),
        ).rejects.toThrow(InvalidAmountError);

        expect(await openAllocation(calendarId)).toBeNull();
        expect(adapter.updateSubscriptionAmount.called).toBe(false);
      });
    });

    describe('adding and removing calendars on a fixed-price instance', () => {
      beforeEach(() => stubPricing(false));

      it('should allocate the configured price whatever amount the caller sends', async () => {
        await seedActivePlan('monthly', PRICE);
        const calendarId = uuidv4();

        await service.addCalendarToFundingPlan(accountId, calendarId, 1000);

        expect((await openAllocation(calendarId))!.amount).toBe(PRICE);
        expect(adapter.updateSubscriptionAmount.calledOnce).toBe(true);
        expect(adapter.updateSubscriptionAmount.firstCall.args[1]).toBe(2 * PRICE);
      });

      it('should accept an add that sends no amount', async () => {
        await seedActivePlan('monthly', PRICE);
        const calendarId = uuidv4();

        await service.addCalendarToFundingPlan(accountId, calendarId);

        expect((await openAllocation(calendarId))!.amount).toBe(PRICE);
      });

      it('should price an added calendar from the plan\'s own billing cycle', async () => {
        await seedActivePlan('yearly', YEARLY_PRICE);
        const calendarId = uuidv4();

        await service.addCalendarToFundingPlan(accountId, calendarId);

        expect((await openAllocation(calendarId))!.amount).toBe(YEARLY_PRICE);
        expect(adapter.updateSubscriptionAmount.firstCall.args[1]).toBe(2 * YEARLY_PRICE);
      });

      it('should bill the remaining calendars after one is removed', async () => {
        const { existing } = await seedActivePlan('monthly', PRICE);
        const calendarId = uuidv4();
        await service.addCalendarToFundingPlan(accountId, calendarId);
        adapter.updateSubscriptionAmount.resetHistory();

        await service.removeCalendarFromFundingPlan(accountId, existing.calendar_id);

        expect(adapter.updateSubscriptionAmount.calledOnce).toBe(true);
        expect(adapter.updateSubscriptionAmount.firstCall.args[1]).toBe(PRICE);
      });

      it('should keep the plan amount at the provider total as calendars come and go', async () => {
        const { plan, existing } = await seedActivePlan('monthly', PRICE);

        await service.addCalendarToFundingPlan(accountId, uuidv4());
        await plan.reload();
        expect(plan.amount).toBe(2 * PRICE);

        await service.removeCalendarFromFundingPlan(accountId, existing.calendar_id);
        await plan.reload();
        expect(plan.amount).toBe(PRICE);
      });

      it('should leave the plan amount alone when the provider refuses an add', async () => {
        const { plan } = await seedActivePlan('monthly', PRICE);
        adapter.updateSubscriptionAmount.rejects(new Error('provider refused'));

        await expect(service.addCalendarToFundingPlan(accountId, uuidv4())).rejects.toThrow('provider refused');

        await plan.reload();
        expect(plan.amount).toBe(PRICE);
      });

      it('should leave the plan amount alone when the provider refuses a removal', async () => {
        const { plan, existing } = await seedActivePlan('monthly', PRICE);
        await service.addCalendarToFundingPlan(accountId, uuidv4());
        adapter.updateSubscriptionAmount.rejects(new Error('provider refused'));

        await expect(service.removeCalendarFromFundingPlan(accountId, existing.calendar_id))
          .rejects.toThrow('provider refused');

        await plan.reload();
        expect(plan.amount).toBe(2 * PRICE);
      });

      it('should keep a fixed amount on a provider that cannot change one', async () => {
        const { plan } = await seedActivePlan('monthly', PRICE);
        adapter.supportsAmountUpdates.returns(false);

        await service.addCalendarToFundingPlan(accountId, uuidv4());

        await plan.reload();
        expect(plan.amount).toBe(PRICE);
      });
    });

    /**
     * A subscription changed outside Pavillion (in the Stripe Dashboard, say)
     * must not leave the plan row pricing the next added calendar on the
     * wrong cycle.
     */
    describe('syncing billing cycle and amount from subscription updates', () => {
      beforeEach(() => {
        stubPricing(false);
        fundingLogInfo.mockClear();
      });

      /** Add an allocation row to a seeded plan. */
      function addAllocation(plan: FundingPlanEntity, amount: number, endTime: Date | null = null) {
        return CalendarFundingPlanEntity.create({
          id: uuidv4(),
          funding_plan_id: plan.id,
          calendar_id: uuidv4(),
          amount,
          end_time: endTime,
        });
      }

      /** The subscription as the provider reports it on a live re-read. */
      function liveSubscription(plan: FundingPlanEntity, overrides: Record<string, unknown> = {}) {
        return {
          providerSubscriptionId: plan.provider_subscription_id,
          providerCustomerId: plan.provider_customer_id,
          status: 'active',
          ...subscriptionPeriod,
          amount: YEARLY_PRICE,
          currency: 'USD',
          interval: 'year',
          cancelAt: null,
          ...overrides,
        };
      }

      /** Deliver a customer.subscription.updated for the plan's subscription. */
      function deliverUpdate(plan: FundingPlanEntity, fields: Partial<WebhookEvent> = {}) {
        return service.processWebhookEvent({
          eventId: `evt_${uuidv4()}`,
          eventType: 'customer.subscription.updated',
          subscriptionId: plan.provider_subscription_id,
          customerId: plan.provider_customer_id,
          status: 'active',
          rawPayload: {},
          ...fields,
        }, providerConfigId);
      }

      it('should adopt a yearly cycle the provider reports on a monthly plan, and price the next add from it', async () => {
        // Billed below the configured yearly price (a Dashboard discount, say),
        // so the existing row's rescaled amount is distinguishable from the
        // price a new calendar is added at.
        const liveYearly = 9 * PRICE;
        const { plan, existing } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.resolves(liveSubscription(plan, { amount: liveYearly }));
        const eventId = `evt_${uuidv4()}`;

        await deliverUpdate(plan, { eventId, interval: 'year', amount: liveYearly, currency: 'USD' });

        await plan.reload();
        await existing.reload();
        expect(adapter.getSubscription.calledOnceWith(plan.provider_subscription_id)).toBe(true);
        expect(plan.billing_cycle).toBe('yearly');
        expect(plan.amount).toBe(liveYearly);
        expect(existing.amount).toBe(liveYearly);
        expect(fundingLogWarn).toHaveBeenCalledWith({
          eventId,
          eventType: 'customer.subscription.updated',
          fundingPlanId: plan.id,
          previousCycle: 'monthly',
          newCycle: 'yearly',
        }, expect.any(String));

        const calendarId = uuidv4();
        await service.addCalendarToFundingPlan(accountId, calendarId);

        expect((await openAllocation(calendarId))!.amount).toBe(YEARLY_PRICE);
        expect(adapter.updateSubscriptionAmount.firstCall.args[1]).toBe(liveYearly + YEARLY_PRICE);
      });

      it('should write the live values, not the payload\'s', async () => {
        // The payload only says something may have changed; it is not
        // trusted to say what.
        const { plan } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.resolves(liveSubscription(plan, { amount: 2 * YEARLY_PRICE }));

        await deliverUpdate(plan, { interval: 'year', amount: 999000, currency: 'USD' });

        await plan.reload();
        expect(plan.amount).toBe(2 * YEARLY_PRICE);
      });

      it('should adopt an amount-only change without touching the cycle or warning', async () => {
        const { plan } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.resolves(liveSubscription(plan, { interval: 'month', amount: 2 * PRICE }));
        const eventId = `evt_${uuidv4()}`;

        await deliverUpdate(plan, { eventId, interval: 'month', amount: 2 * PRICE, currency: 'USD' });

        await plan.reload();
        expect(plan.billing_cycle).toBe('monthly');
        expect(plan.amount).toBe(2 * PRICE);
        expect(fundingLogWarn).not.toHaveBeenCalled();
        expect(fundingLogInfo).toHaveBeenCalledWith({
          eventId,
          eventType: 'customer.subscription.updated',
          fundingPlanId: plan.id,
        }, expect.any(String));
      });

      it('should rescale the open allocations to the new amount and leave closed ones alone', async () => {
        const { plan, existing } = await seedActivePlan('monthly', PRICE);
        const second = await addAllocation(plan, 2 * PRICE);
        const closed = await addAllocation(plan, PRICE, new Date('2026-01-15T00:00:00Z'));
        plan.amount = 3 * PRICE;
        await plan.save();

        // Odd on purpose: a third of it is not a whole number of millicents.
        const liveAmount = 4 * PRICE + 1;
        adapter.getSubscription.resolves(liveSubscription(plan, { interval: 'month', amount: liveAmount }));

        await deliverUpdate(plan, { interval: 'month', amount: liveAmount, currency: 'USD' });

        await Promise.all([plan.reload(), existing.reload(), second.reload(), closed.reload()]);
        expect(plan.amount).toBe(liveAmount);
        expect(existing.amount + second.amount).toBe(liveAmount);

        // Each keeps its share, rounded down, and the lowest id takes the
        // remainder.
        const floors = new Map([
          [existing.id, Math.floor(PRICE * liveAmount / (3 * PRICE))],
          [second.id, Math.floor(2 * PRICE * liveAmount / (3 * PRICE))],
        ]);
        const remainder = liveAmount - floors.get(existing.id)! - floors.get(second.id)!;
        const lowestId = [existing.id, second.id].sort()[0];
        floors.set(lowestId, floors.get(lowestId)! + remainder);
        expect(existing.amount).toBe(floors.get(existing.id));
        expect(second.amount).toBe(floors.get(second.id));

        expect(closed.amount).toBe(PRICE);
      });

      it('should not re-read the subscription for Pavillion\'s own echo', async () => {
        const { plan } = await seedActivePlan('monthly', PRICE);

        await deliverUpdate(plan, { interval: 'month', amount: PRICE, currency: 'USD' });

        await plan.reload();
        expect(adapter.getSubscription.called).toBe(false);
        expect(plan.billing_cycle).toBe('monthly');
        expect(plan.amount).toBe(PRICE);
      });

      it('should leave the plan alone when the live subscription already matches it', async () => {
        // An out-of-order delivery: the payload describes a state the
        // subscription has since left.
        const { plan } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.resolves(liveSubscription(plan, { interval: 'month', amount: PRICE }));

        await deliverUpdate(plan, { interval: 'year', amount: YEARLY_PRICE, currency: 'USD' });

        await plan.reload();
        expect(adapter.getSubscription.calledOnce).toBe(true);
        expect(plan.billing_cycle).toBe('monthly');
        expect(plan.amount).toBe(PRICE);
        expect(fundingLogWarn).not.toHaveBeenCalled();
      });

      it('should propagate a transient re-read failure so the provider redelivers', async () => {
        const { plan } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.rejects(new ProviderTransientError('provider unavailable'));
        const eventId = `evt_${uuidv4()}`;

        await expect(
          deliverUpdate(plan, { eventId, interval: 'year', amount: YEARLY_PRICE, currency: 'USD', status: 'past_due' }),
        ).rejects.toThrow('provider unavailable');

        await plan.reload();
        expect(plan.billing_cycle).toBe('monthly');
        expect(plan.amount).toBe(PRICE);
        expect(plan.status).toBe('active');
        // No dedupe row, or the redelivery would be dropped as a duplicate.
        expect(await FundingEventEntity.findOne({ where: { provider_event_id: eventId } })).toBeNull();
      });

      it('should skip only the sync when the re-read fails permanently', async () => {
        // A subscription the adapter cannot convert, or a key that may not
        // read it, fails every redelivery the same way. Propagating would lose
        // the event's status, period and cancellation along with the sync.
        const { plan } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.rejects(new Error('Stripe subscription sub_x has no billing period'));
        const eventId = `evt_${uuidv4()}`;
        const cancelAt = new Date('2026-02-01T00:00:00Z');

        await deliverUpdate(plan, {
          eventId,
          interval: 'year',
          amount: YEARLY_PRICE,
          currency: 'USD',
          status: 'past_due',
          cancelAt,
        });

        await plan.reload();
        expect(plan.billing_cycle).toBe('monthly');
        expect(plan.amount).toBe(PRICE);
        expect(plan.status).toBe('past_due');
        expect(plan.cancel_at).toEqual(cancelAt);
        expect(fundingLogWarn).toHaveBeenCalledOnce();
        expect(await FundingEventEntity.findOne({ where: { provider_event_id: eventId } })).not.toBeNull();
      });

      it.each([
        // The adapter reports no interval for several items, a quantity above
        // one, or an interval count above one (see its getSubscription tests).
        ['reports no trustworthy interval', { interval: undefined }],
        ['is billed in another currency', { currency: 'EUR' }],
        ['belongs to another customer', { providerCustomerId: 'cus_someone_else' }],
        ['is a different subscription', { providerSubscriptionId: 'sub_someone_else' }],
        ['reports a non-positive amount', { amount: 0 }],
        ['reports a fractional amount', { amount: 1000.5 }],
      ])('should skip the sync with a warning when the live subscription %s, and still apply the rest of the event', async (_label, overrides) => {
        const { plan } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.resolves(liveSubscription(plan, overrides));
        const newPeriodEnd = new Date('2026-03-01T00:00:00Z');

        await deliverUpdate(plan, {
          interval: 'year',
          amount: YEARLY_PRICE,
          currency: 'USD',
          status: 'past_due',
          currentPeriodEnd: newPeriodEnd,
        });

        await plan.reload();
        expect(plan.billing_cycle).toBe('monthly');
        expect(plan.amount).toBe(PRICE);
        expect(plan.status).toBe('past_due');
        expect(plan.current_period_end).toEqual(newPeriodEnd);
        expect(fundingLogWarn).toHaveBeenCalledOnce();
      });

      it('should not re-read the subscription of a cancelled plan', async () => {
        const { plan } = await seedActivePlan('monthly', PRICE);
        plan.status = 'cancelled';
        await plan.save();

        await deliverUpdate(plan, { interval: 'year', amount: YEARLY_PRICE, currency: 'USD' });

        await plan.reload();
        expect(adapter.getSubscription.called).toBe(false);
        expect(plan.billing_cycle).toBe('monthly');
        expect(plan.amount).toBe(PRICE);
      });

      it('should not sync from an event that carries no price', async () => {
        const { plan } = await seedActivePlan('monthly', PRICE);

        await deliverUpdate(plan, { amount: YEARLY_PRICE });

        await plan.reload();
        expect(adapter.getSubscription.called).toBe(false);
        expect(plan.amount).toBe(PRICE);
      });

      it('should yield to a local write that lands while the subscription is being re-read', async () => {
        // addCalendarToFundingPlan holds the plan lock while it pushes a new
        // total; a re-read taken before that commit would carry the old one.
        const { plan, existing } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.callsFake(async () => {
          await FundingPlanEntity.update({ amount: 3 * PRICE }, { where: { id: plan.id } });
          return liveSubscription(plan, { interval: 'month', amount: 2 * PRICE });
        });

        await deliverUpdate(plan, { interval: 'month', amount: 2 * PRICE, currency: 'USD' });

        await plan.reload();
        expect(plan.amount).toBe(3 * PRICE);
        expect((await openAllocation(existing.calendar_id))!.amount).toBe(PRICE);
      });

      it('should yield when the billing cycle changed while the subscription was being re-read', async () => {
        const { plan, existing } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.callsFake(async () => {
          await FundingPlanEntity.update({ billing_cycle: 'yearly' }, { where: { id: plan.id } });
          return liveSubscription(plan, { amount: 9 * PRICE });
        });

        await deliverUpdate(plan, { interval: 'year', amount: 9 * PRICE, currency: 'USD' });

        await plan.reload();
        await existing.reload();
        expect(plan.amount).toBe(PRICE);
        expect(existing.amount).toBe(PRICE);
      });

      it('should not sync a plan that was cancelled while the subscription was being re-read', async () => {
        const { plan, existing } = await seedActivePlan('monthly', PRICE);
        adapter.getSubscription.callsFake(async () => {
          await FundingPlanEntity.update({ status: 'cancelled' }, { where: { id: plan.id } });
          return liveSubscription(plan);
        });

        await deliverUpdate(plan, { interval: 'year', amount: YEARLY_PRICE, currency: 'USD' });

        await plan.reload();
        await existing.reload();
        expect(plan.status).toBe('cancelled');
        expect(plan.billing_cycle).toBe('monthly');
        expect(plan.amount).toBe(PRICE);
        expect(existing.amount).toBe(PRICE);
      });
    });
  });

  describe('checkout completion for an account that may already hold a plan', () => {
    const period = {
      currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
      currentPeriodEnd: new Date('2026-02-01T00:00:00Z'),
    };

    let accountId: string;
    let providerConfigId: string;
    let adapter: {
      getSubscription: sinon.SinonStub;
      cancelSubscription: sinon.SinonStub;
    };
    let planCreated: sinon.SinonSpy;

    const providerSubscription = (status: FundingPlan['status']) => ({
      ...period,
      status,
      amount: 1000000,
      currency: 'USD',
      cancelAt: null,
    });

    const checkoutEvent = (subscriptionId: string, calendarIds: string[] = []): WebhookEvent => ({
      eventId: `evt_${uuidv4()}`,
      eventType: 'checkout.session.completed',
      subscriptionId,
      customerId: 'cus_held',
      accountId,
      calendarIds: JSON.stringify(calendarIds),
      rawPayload: {},
    });

    /** Drive the completion directly, so its outcome can be read. */
    const completeCheckout = (event: WebhookEvent): Promise<'duplicate' | 'handled'> =>
      (service as any).processCheckoutCompleted(event, providerConfigId);

    async function seedPlan(status: FundingPlan['status'], subscriptionId = `sub_${uuidv4()}`) {
      return FundingPlanEntity.create({
        id: uuidv4(),
        account_id: accountId,
        provider_config_id: providerConfigId,
        provider_subscription_id: subscriptionId,
        provider_customer_id: 'cus_held',
        status,
        billing_cycle: 'monthly',
        amount: 1000000,
        currency: 'USD',
        current_period_start: period.currentPeriodStart,
        current_period_end: period.currentPeriodEnd,
      });
    }

    const plansOfAccount = () => FundingPlanEntity.findAll({ where: { account_id: accountId } });

    beforeEach(async () => {
      fundingLogError.mockClear();
      accountId = uuidv4();
      await AccountEntity.create({
        id: accountId,
        email: `${accountId}@pavillion.dev`,
        password_hash: 'hash',
        status: 'active',
        languages: 'en',
      } as any);

      const providerModel = new ProviderConfig(uuidv4(), 'stripe');
      providerModel.enabled = true;
      providerModel.displayName = 'Credit Card';
      const providerEntity = ProviderConfigEntity.fromModel(providerModel);
      await providerEntity.save();
      providerConfigId = providerEntity.id;

      // Reads and the one write the duplicate path may make: any other
      // provider call, a refund included, would fail on this literal.
      adapter = {
        getSubscription: sandbox.stub().resolves(providerSubscription('active')),
        cancelSubscription: sandbox.stub().resolves(),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(adapter as any);
      mockCalendarInterface.isCalendarOwnerById.resolves(true);

      planCreated = sandbox.spy();
      eventBus.on('funding:plan:created', planCreated);
    });

    it('should keep the held plan and cancel a second checkout for the account', async () => {
      const first = `sub_${uuidv4()}`;
      const second = `sub_${uuidv4()}`;
      const secondEvent = checkoutEvent(second);

      await service.processWebhookEvent(checkoutEvent(first), providerConfigId);
      await service.processWebhookEvent(secondEvent, providerConfigId);

      const plans = await plansOfAccount();
      expect(plans).toHaveLength(1);
      expect(plans[0].provider_subscription_id).toBe(first);

      expect(adapter.cancelSubscription.calledOnce).toBe(true);
      const [cancelledId, immediate, options] = adapter.cancelSubscription.firstCall.args;
      expect(cancelledId).toBe(second);
      expect(immediate).toBe(true);
      expect(options.idempotencyKey).toMatch(new RegExp(`^pavillion:duplicate-cancel:${second}:`));

      expect(await FundingEventEntity.count({ where: { provider_event_id: secondEvent.eventId } })).toBe(0);
      expect(planCreated.callCount).toBe(1);
      expect(planCreated.firstCall.args[0].fundingPlan.providerSubscriptionId).toBe(first);
    });

    it.each(['active', 'past_due', 'suspended'] as const)(
      'should keep a held %s plan and report the new checkout a duplicate',
      async (status) => {
        const held = await seedPlan(status);
        const calendarId = uuidv4();
        const duplicate = `sub_${uuidv4()}`;

        const outcome = await completeCheckout(checkoutEvent(duplicate, [calendarId]));

        expect(outcome).toBe('duplicate');
        const plans = await plansOfAccount();
        expect(plans.map((p) => p.id)).toEqual([held.id]);
        expect(plans[0].status).toBe(status);
        expect(adapter.cancelSubscription.calledOnceWith(duplicate, true)).toBe(true);
        expect(await CalendarFundingPlanEntity.count({ where: { calendar_id: calendarId } })).toBe(0);
        expect(planCreated.called).toBe(false);
      },
    );

    it('should answer the webhook normally for a duplicate checkout', async () => {
      await seedPlan('active');

      await expect(
        service.processWebhookEvent(checkoutEvent(`sub_${uuidv4()}`), providerConfigId),
      ).resolves.toBeUndefined();
    });

    it('should create the plan when the account\'s only earlier plans are cancelled', async () => {
      await seedPlan('cancelled');
      await seedPlan('cancelled');
      const fresh = `sub_${uuidv4()}`;

      const outcome = await completeCheckout(checkoutEvent(fresh));

      expect(outcome).toBe('handled');
      const created = await FundingPlanEntity.findOne({ where: { provider_subscription_id: fresh } });
      expect(created?.status).toBe('active');
      expect(await plansOfAccount()).toHaveLength(3);
      expect(adapter.cancelSubscription.called).toBe(false);
      expect(planCreated.calledOnce).toBe(true);
    });

    it('should create nothing for a subscription the provider already reports cancelled', async () => {
      adapter.getSubscription.resolves(providerSubscription('cancelled'));
      const calendarId = uuidv4();

      const outcome = await completeCheckout(checkoutEvent(`sub_${uuidv4()}`, [calendarId]));

      expect(outcome).toBe('handled');
      expect(await plansOfAccount()).toHaveLength(0);
      expect(await CalendarFundingPlanEntity.count({ where: { calendar_id: calendarId } })).toBe(0);
      expect(adapter.cancelSubscription.called).toBe(false);
      expect(planCreated.called).toBe(false);
    });

    it('should report a duplicate whose subscription the provider already cancelled', async () => {
      // The webhook cancelled the duplicate first; the session return then
      // finds it cancelled and must still tell the customer it was a duplicate.
      const held = await seedPlan('active');
      adapter.getSubscription.resolves(providerSubscription('cancelled'));

      const outcome = await completeCheckout(checkoutEvent(`sub_${uuidv4()}`));

      expect(outcome).toBe('duplicate');
      expect((await plansOfAccount()).map((p) => p.id)).toEqual([held.id]);
      expect(adapter.cancelSubscription.called).toBe(false);
    });

    it('should propagate a failed provider cancel and create no plan', async () => {
      const held = await seedPlan('active');
      adapter.cancelSubscription.rejects(new Error('provider unavailable'));

      await expect(
        service.processWebhookEvent(checkoutEvent(`sub_${uuidv4()}`), providerConfigId),
      ).rejects.toThrow('provider unavailable');

      expect((await plansOfAccount()).map((p) => p.id)).toEqual([held.id]);
      expect(fundingLogError).not.toHaveBeenCalled();
    });

    it('should report a duplicate when a concurrent completion cancelled it first', async () => {
      // Both completions read the subscription as live, so both cancel it; the
      // provider refuses the second cancel.
      const held = await seedPlan('active');
      const duplicate = `sub_${uuidv4()}`;
      adapter.getSubscription.onSecondCall().resolves(providerSubscription('cancelled'));
      adapter.cancelSubscription.rejects(new Error('No such subscription'));

      const outcome = await completeCheckout(checkoutEvent(duplicate));

      expect(outcome).toBe('duplicate');
      expect(adapter.getSubscription.secondCall.args[0]).toBe(duplicate);
      expect((await plansOfAccount()).map((p) => p.id)).toEqual([held.id]);
      expect(fundingLogError).toHaveBeenCalledTimes(1);
      expect(fundingLogError.mock.calls[0][0]).toEqual({ subscriptionId: duplicate, keptPlanId: held.id });
    });

    it('should propagate the cancel failure when the subscription cannot be re-read', async () => {
      await seedPlan('active');
      adapter.getSubscription.onSecondCall().rejects(new Error('re-read failed'));
      adapter.cancelSubscription.rejects(new Error('provider unavailable'));

      await expect(completeCheckout(checkoutEvent(`sub_${uuidv4()}`)))
        .rejects.toThrow('provider unavailable');

      expect(fundingLogError).not.toHaveBeenCalled();
    });

    it('should log a cancelled duplicate once with only its subscription id and the kept plan id', async () => {
      const held = await seedPlan('active');
      const duplicate = `sub_${uuidv4()}`;

      await completeCheckout(checkoutEvent(duplicate));

      expect(fundingLogError).toHaveBeenCalledTimes(1);
      expect(fundingLogError.mock.calls[0][0]).toEqual({ subscriptionId: duplicate, keptPlanId: held.id });
    });

    it.each([
      ['the same subscription', true, false],
      ['the same subscription, with a calendar', true, true],
      ['another subscription', false, false],
    ])('should leave one plan when a racing completion for %s wins the insert', async (_label, sameSubscription, withCalendar) => {
      const winnerSubscription = `sub_${uuidv4()}`;
      const winner = await seedPlan('active', winnerSubscription);
      const calendarId = uuidv4();
      if (withCalendar) {
        await CalendarFundingPlanEntity.create({
          id: uuidv4(),
          funding_plan_id: winner.id,
          calendar_id: calendarId,
          amount: 1000000,
          end_time: null,
        });
      }
      const loserSubscription = sameSubscription ? winnerSubscription : `sub_${uuidv4()}`;

      // The first pass reads before the winner commits: the unlocked
      // idempotency read, the locked re-check and the held-plan read all see
      // nothing. The re-run reads for real.
      const findOne = sandbox.stub(FundingPlanEntity, 'findOne');
      findOne.callThrough();
      findOne.onCall(0).resolves(null);
      findOne.onCall(1).resolves(null);
      findOne.onCall(2).resolves(null);

      const outcome = await completeCheckout(
        checkoutEvent(loserSubscription, withCalendar ? [calendarId] : []),
      );

      expect(outcome).toBe(sameSubscription ? 'handled' : 'duplicate');
      expect((await FundingPlanEntity.findAll({ where: { account_id: accountId } })).map((p) => p.id))
        .toEqual([winner.id]);
      expect(adapter.cancelSubscription.called).toBe(!sameSubscription);
      if (!sameSubscription) {
        expect(adapter.cancelSubscription.firstCall.args[0]).toBe(loserSubscription);
      }
      const open = await CalendarFundingPlanEntity.findAll({
        where: { calendar_id: calendarId, end_time: { [Op.is]: null as any } },
      });
      expect(open.map((a) => a.funding_plan_id)).toEqual(withCalendar ? [winner.id] : []);
      expect(planCreated.called).toBe(false);
    });

    it('should keep the subscription when its own plan commits just before the held-plan read', async () => {
      const subscriptionId = `sub_${uuidv4()}`;
      const winner = await seedPlan('active', subscriptionId);
      await winner.reload();
      const before = winner.toJSON();

      // The webhook and the session return complete one subscription. The other
      // commits after this one's locked re-check, so only the held-plan read
      // sees the plan.
      const findOne = sandbox.stub(FundingPlanEntity, 'findOne');
      findOne.callThrough();
      findOne.onCall(0).resolves(null);
      findOne.onCall(1).resolves(null);

      const outcome = await completeCheckout(checkoutEvent(subscriptionId));

      expect(outcome).toBe('handled');
      expect(findOne.callCount).toBe(3);
      expect(adapter.cancelSubscription.called).toBe(false);
      expect(fundingLogError).not.toHaveBeenCalled();
      expect((await plansOfAccount()).map((p) => p.toJSON())).toEqual([before]);
      expect(planCreated.called).toBe(false);
    });

    it('should propagate a second unique violation on the re-run', async () => {
      const save = sandbox.stub(FundingPlanEntity.prototype, 'save')
        .rejects(new UniqueConstraintError({ message: 'unique violation' }));

      await expect(completeCheckout(checkoutEvent(`sub_${uuidv4()}`)))
        .rejects.toBeInstanceOf(UniqueConstraintError);

      expect(save.callCount).toBe(2);
      expect(adapter.getSubscription.callCount).toBe(2);
    });

    describe('reached by the session return', () => {
      let duplicate: string;

      /** Serve a complete checkout session whose metadata names the given account. */
      async function stubCompleteSession(metadataAccountId: string) {
        const providerEntity = await ProviderConfigEntity.findByPk(providerConfigId);
        sandbox.stub(ProviderConfigEntity, 'findOne').resolves(providerEntity);
        duplicate = `sub_${uuidv4()}`;
        Object.assign(adapter, {
          getCheckoutSessionStatus: sandbox.stub().resolves({
            status: 'complete',
            subscriptionId: duplicate,
            customerId: 'cus_held',
            metadata: { accountId: metadataAccountId, calendarIds: '[]' },
          }),
        });
      }

      it('should refuse a duplicate checkout and create no plan', async () => {
        const held = await seedPlan('active');
        await stubCompleteSession(accountId);
        const deferred = sandbox.stub(logger, 'error');

        await expect(service.getCheckoutSessionStatus(accountId, 'cs_test_duplicate'))
          .rejects.toBeInstanceOf(ActiveFundingPlanExistsError);

        expect((await plansOfAccount()).map((p) => p.id)).toEqual([held.id]);
        expect(adapter.cancelSubscription.calledOnceWith(duplicate, true)).toBe(true);
        // Not reported as a failed creation left to the webhook
        expect(deferred.called).toBe(false);
      });

      it('should refuse a duplicate checkout the webhook already cancelled', async () => {
        const held = await seedPlan('active');
        await stubCompleteSession(accountId);
        adapter.getSubscription.resolves(providerSubscription('cancelled'));

        await expect(service.getCheckoutSessionStatus(accountId, 'cs_test_duplicate'))
          .rejects.toBeInstanceOf(ActiveFundingPlanExistsError);

        expect((await plansOfAccount()).map((p) => p.id)).toEqual([held.id]);
        expect(adapter.cancelSubscription.called).toBe(false);
      });

      it('should report the session open when the duplicate could not be cancelled', async () => {
        await seedPlan('active');
        await stubCompleteSession(accountId);
        adapter.cancelSubscription.rejects(new Error('provider unavailable'));
        sandbox.stub(logger, 'error');

        await expect(service.getCheckoutSessionStatus(accountId, 'cs_test_duplicate'))
          .resolves.toEqual({ status: 'open' });
      });

      it('should answer not found for another account\'s session before attempting any creation', async () => {
        const held = await seedPlan('active');
        await stubCompleteSession(accountId);
        const plansBefore = await FundingPlanEntity.count();

        await expect(service.getCheckoutSessionStatus(uuidv4(), 'cs_test_duplicate'))
          .rejects.toBeInstanceOf(FundingPlanNotFoundError);

        expect(adapter.getSubscription.called).toBe(false);
        expect(adapter.cancelSubscription.called).toBe(false);
        expect(await FundingPlanEntity.count()).toBe(plansBefore);
        expect((await plansOfAccount()).map((p) => p.id)).toEqual([held.id]);
      });
    });
  });

  describe('getBillingPortalUrl', () => {
    const accountId = uuidv4();
    const providerConfigId = uuidv4();

    beforeEach(() => {
      // Pin the configured domain so origin validation does not depend on the
      // developer's local.yaml.
      sandbox.stub(config, 'get').withArgs('domain').returns('pavillion.dev');
    });

    function stubPlanAndAdapter() {
      const plan = new FundingPlan(uuidv4());
      plan.accountId = accountId;
      plan.providerConfigId = providerConfigId;
      plan.providerCustomerId = 'cus_123';
      sandbox.stub(service, 'getStatus').resolves(plan);
      sandbox.stub(ProviderConfigEntity, 'findByPk').resolves({ id: providerConfigId } as any);
      const adapter = {
        getBillingPortalUrl: sandbox.stub().resolves('https://billing.stripe.com/p/session/test'),
      };
      const getAdapter = sandbox.stub(ProviderFactory, 'getAdapter').returns(adapter as any);
      return { adapter, getAdapter };
    }

    it('returns the portal URL for a return URL on this instance', async () => {
      const { adapter } = stubPlanAndAdapter();
      const returnUrl = 'https://pavillion.dev/settings/account/funding';

      const portalUrl = await service.getBillingPortalUrl(accountId, returnUrl);

      expect(portalUrl).toBe('https://billing.stripe.com/p/session/test');
      expect(adapter.getBillingPortalUrl.firstCall.args[0]).toBe('cus_123');
      expect(adapter.getBillingPortalUrl.firstCall.args[1]).toBe(returnUrl);
    });

    it('rejects a return URL on a foreign origin before reaching the provider', async () => {
      const { getAdapter } = stubPlanAndAdapter();

      await expect(
        service.getBillingPortalUrl(accountId, 'https://evil.com/phish'),
      ).rejects.toThrow(ValidationError);
      expect(getAdapter.called).toBe(false);
    });

    it('rejects a return URL with a non-http scheme', async () => {
      stubPlanAndAdapter();

      await expect(
        service.getBillingPortalUrl(accountId, 'javascript:alert(1)'),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('getCheckoutSessionStatus', () => {
    const accountId = uuidv4();
    const providerConfigId = uuidv4();

    function stubEnabledStripeProvider() {
      const mockEntity = {
        id: providerConfigId,
        provider_type: 'stripe',
        enabled: true,
        display_name: 'Stripe',
        toModel: function() {
          const config = new ProviderConfig(this.id, 'stripe');
          config.enabled = true;
          return config;
        },
        decryptCredentials: () => '{}',
        decryptWebhookSecret: () => 'whsec_test',
      };
      sandbox.stub(ProviderConfigEntity, 'findOne').resolves(mockEntity as any);
    }

    function stubMockAdapter(metadataAccountId: string) {
      const mockAdapter = {
        getCheckoutSessionStatus: sandbox.stub().resolves({
          status: 'complete',
          subscriptionId: 'sub_mock_123',
          customerId: 'cus_mock_123',
          metadata: {
            accountId: metadataAccountId,
            calendarIds: JSON.stringify([uuidv4()]),
          },
        }),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);
      // Stub idempotency check so processCheckoutCompleted returns early
      // without needing full funding-plan/DB mocking
      sandbox.stub(FundingPlanEntity, 'findOne').resolves({ id: uuidv4() } as any);
      return mockAdapter;
    }

    function stubMockAdapterWithMissingAccountId(metadataAccountId: string | undefined | null) {
      const mockAdapter = {
        getCheckoutSessionStatus: sandbox.stub().resolves({
          status: 'complete',
          subscriptionId: 'sub_mock_123',
          customerId: 'cus_mock_123',
          metadata: {
            accountId: metadataAccountId,
            calendarIds: JSON.stringify([uuidv4()]),
          },
        }),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);
      return mockAdapter;
    }

    it('should return status for valid session owned by requesting user', async () => {
      stubEnabledStripeProvider();
      stubMockAdapter(accountId);

      const result = await service.getCheckoutSessionStatus(accountId, 'cs_test_abc123def');

      expect(result.status).toBe('complete');
    });

    it('should throw FundingPlanNotFoundError on IDOR mismatch (not 403)', async () => {
      stubEnabledStripeProvider();
      const differentAccountId = uuidv4();
      stubMockAdapter(differentAccountId);

      await expect(
        service.getCheckoutSessionStatus(accountId, 'cs_test_abc123def'),
      ).rejects.toThrow(FundingPlanNotFoundError);
    });

    it('should throw FundingPlanNotFoundError when metadata.accountId is empty string', async () => {
      stubEnabledStripeProvider();
      stubMockAdapterWithMissingAccountId('');

      await expect(
        service.getCheckoutSessionStatus(accountId, 'cs_test_abc123def'),
      ).rejects.toThrow(FundingPlanNotFoundError);
    });

    it('should throw FundingPlanNotFoundError when metadata.accountId is undefined', async () => {
      stubEnabledStripeProvider();
      stubMockAdapterWithMissingAccountId(undefined);

      await expect(
        service.getCheckoutSessionStatus(accountId, 'cs_test_abc123def'),
      ).rejects.toThrow(FundingPlanNotFoundError);
    });

    it('should throw FundingPlanNotFoundError when metadata.accountId is null', async () => {
      stubEnabledStripeProvider();
      stubMockAdapterWithMissingAccountId(null);

      await expect(
        service.getCheckoutSessionStatus(accountId, 'cs_test_abc123def'),
      ).rejects.toThrow(FundingPlanNotFoundError);
    });

    it('should reject empty sessionId', async () => {
      await expect(
        service.getCheckoutSessionStatus(accountId, ''),
      ).rejects.toThrow(InvalidSessionIdError);
    });

    it('should reject sessionId exceeding 200 characters', async () => {
      const longId = 'cs_test_' + 'a'.repeat(200);

      await expect(
        service.getCheckoutSessionStatus(accountId, longId),
      ).rejects.toThrow(InvalidSessionIdError);
    });

    it('should reject sessionId without cs_test_ or cs_live_ prefix', async () => {
      await expect(
        service.getCheckoutSessionStatus(accountId, 'invalid_prefix_abc'),
      ).rejects.toThrow(InvalidSessionIdError);
    });

    it('should reject sessionId with special characters', async () => {
      await expect(
        service.getCheckoutSessionStatus(accountId, 'cs_test_abc$def!'),
      ).rejects.toThrow(InvalidSessionIdError);
    });

    it('should accept cs_live_ prefix', async () => {
      stubEnabledStripeProvider();
      stubMockAdapter(accountId);

      const result = await service.getCheckoutSessionStatus(accountId, 'cs_live_abc123def');

      expect(result.status).toBe('complete');
    });

    it('should accept sessionId with underscores', async () => {
      stubEnabledStripeProvider();
      stubMockAdapter(accountId);

      const result = await service.getCheckoutSessionStatus(accountId, 'cs_test_abc_123_def');

      expect(result.status).toBe('complete');
    });

    it('should reject null sessionId', async () => {
      await expect(
        service.getCheckoutSessionStatus(accountId, null as any),
      ).rejects.toThrow(InvalidSessionIdError);
    });

    it('should reject non-string sessionId', async () => {
      await expect(
        service.getCheckoutSessionStatus(accountId, 12345 as any),
      ).rejects.toThrow(InvalidSessionIdError);
    });

    it('should eagerly trigger processCheckoutCompleted when session is complete', async () => {
      stubEnabledStripeProvider();
      const mockAdapter = {
        getCheckoutSessionStatus: sandbox.stub().resolves({
          status: 'complete',
          subscriptionId: 'sub_eager_123',
          customerId: 'cus_eager_123',
          metadata: {
            accountId: accountId,
            calendarIds: JSON.stringify([uuidv4()]),
          },
        }),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);

      // Idempotency check finds existing plan — processCheckoutCompleted returns early
      // This proves the method was called without needing full DB mocking
      const findOneStub = sandbox.stub(FundingPlanEntity, 'findOne').resolves({
        id: uuidv4(),
        provider_subscription_id: 'sub_eager_123',
      } as any);

      const result = await service.getCheckoutSessionStatus(accountId, 'cs_test_eager123');

      expect(result.status).toBe('complete');
      // Verify processCheckoutCompleted was entered by checking the idempotency query
      expect(findOneStub.calledOnce).toBe(true);
      expect(findOneStub.firstCall.args[0]).toEqual({
        where: { provider_subscription_id: 'sub_eager_123' },
      });
    });

    describe('when eager plan creation throws', () => {
      function stubCompleteSessionWhosePlanCannotBeBuilt() {
        stubEnabledStripeProvider();
        const getSubscription = sandbox.stub().rejects(
          new Error('Stripe subscription sub_eager_fail has no resolvable billing period'),
        );
        sandbox.stub(ProviderFactory, 'getAdapter').returns({
          getCheckoutSessionStatus: sandbox.stub().resolves({
            status: 'complete',
            subscriptionId: 'sub_eager_fail',
            customerId: 'cus_eager_fail',
            metadata: {
              accountId: accountId,
              calendarIds: JSON.stringify([uuidv4()]),
            },
          }),
          getSubscription,
        } as any);
        // No plan yet, so processCheckoutCompleted goes on to fetch the
        // subscription — which is where it fails
        sandbox.stub(FundingPlanEntity, 'findOne').resolves(null);
        sandbox.stub(ProviderConfigEntity, 'findByPk').resolves({ id: providerConfigId } as any);
        return { getSubscription };
      }

      it('should report the session as still open rather than failing', async () => {
        const { getSubscription } = stubCompleteSessionWhosePlanCannotBeBuilt();
        sandbox.stub(logger, 'error');

        const result = await service.getCheckoutSessionStatus(accountId, 'cs_test_eagerfail');

        expect(getSubscription.calledOnce).toBe(true);
        expect(result).toEqual({ status: 'open' });
      });

      it('should log the failure', async () => {
        stubCompleteSessionWhosePlanCannotBeBuilt();
        const errorStub = sandbox.stub(logger, 'error');

        await service.getCheckoutSessionStatus(accountId, 'cs_test_eagerfail');

        expect(errorStub.calledOnce).toBe(true);
        const [fields] = errorStub.firstCall.args as unknown as [{ err: Error; context: string }];
        expect(fields.err.message).toMatch(/no resolvable billing period/);
        expect(fields.context).toMatch(/getCheckoutSessionStatus/);
      });
    });

    it('should skip eager creation when session is not complete', async () => {
      stubEnabledStripeProvider();
      const mockAdapter = {
        getCheckoutSessionStatus: sandbox.stub().resolves({
          status: 'open',
          subscriptionId: undefined,
          customerId: undefined,
          metadata: {
            accountId: accountId,
          },
        }),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);

      const findOneSpy = sandbox.stub(FundingPlanEntity, 'findOne');

      const result = await service.getCheckoutSessionStatus(accountId, 'cs_test_open123');

      expect(result.status).toBe('open');
      // processCheckoutCompleted should NOT have been called
      expect(findOneSpy.called).toBe(false);
    });

    it('should skip eager creation when subscriptionId is missing', async () => {
      stubEnabledStripeProvider();
      const mockAdapter = {
        getCheckoutSessionStatus: sandbox.stub().resolves({
          status: 'complete',
          subscriptionId: undefined,
          customerId: 'cus_mock_123',
          metadata: {
            accountId: accountId,
          },
        }),
      };
      sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter as any);

      const findOneSpy = sandbox.stub(FundingPlanEntity, 'findOne');

      const result = await service.getCheckoutSessionStatus(accountId, 'cs_test_nosub123');

      expect(result.status).toBe('complete');
      // processCheckoutCompleted should NOT have been called
      expect(findOneSpy.called).toBe(false);
    });
  });
});
