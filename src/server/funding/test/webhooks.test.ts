import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import express, { Application } from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import db from '@/server/common/entity/db';
import FundingService from '@/server/funding/service/funding';
import FundingApiV1 from '@/server/funding/api/v1';
import AccountApiV1 from '@/server/accounts/api/v1';
import { FundingPlanEntity } from '@/server/funding/entity/funding_plan';
import { FundingEventEntity } from '@/server/funding/entity/funding_event';
import { CalendarFundingPlanEntity } from '@/server/funding/entity/calendar_funding_plan';
import { ProviderConfigEntity } from '@/server/funding/entity/provider_config';
import { ProviderConfig } from '@/common/model/funding-plan';
import { ProviderFactory } from '@/server/funding/service/provider/factory';
import { StripeAdapter } from '@/server/funding/service/provider/stripe';
import {
  ProviderNotConfiguredError,
  WebhookSignatureError,
} from '@/common/exceptions/funding';

// Mock Stripe module
const { mockConstructEvent } = vi.hoisted(() => ({ mockConstructEvent: vi.fn() }));

vi.mock('stripe', () => {
  return {
    default: class Stripe {
      webhooks = {
        constructEvent: mockConstructEvent,
      };
    },
  };
});

import { capturedStripeEvent, capturedStripeEventPayload } from './fixtures/stripe';

/**
 * INVARIANT (pv-ufag): every test in this file mounts the webhook route
 * through FundingApiV1.install, never by constructing WebhookRoutes and
 * calling installHandlers directly.
 *
 * The production bug was a middleware-ordering bug, not a handler bug: a
 * global express.json() registered ahead of the raw webhook route consumed and
 * parsed the body, so the handler received "[object Object]" instead of the
 * bytes Stripe signed, and every signature check failed. FundingApiV1.install
 * is where the compensating scope lives — it applies express.json() to
 * /api/funding/v1 only (api/v1.ts) and mounts the webhook route outside it. A
 * test that mounts an isolated router builds an app that has no JSON parser at
 * all, so it passes whether or not that scoping survives, and the regression
 * can return unnoticed.
 *
 * All Stripe payloads here come from src/server/funding/test/fixtures/stripe:
 * real test-mode deliveries at the API version the adapter pins. Identity
 * fields (event, subscription, customer, account, calendar ids) are rebound so
 * a payload can line up with a locally-seeded plan; field placement is left
 * exactly as Stripe sent it.
 */

// The funding service's domain logger is created at import, so the lines it
// writes can only be observed by replacing createLogger. Every other logger
// stays real.
const { fundingLogError } = vi.hoisted(() => ({ fundingLogError: vi.fn() }));

vi.mock('@/server/common/helper/logger', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/server/common/helper/logger')>();
  return {
    ...original,
    createLogger: (name: string) => name === 'funding'
      ? { info: vi.fn(), warn: vi.fn(), error: fundingLogError, debug: vi.fn() }
      : original.createLogger(name),
  };
});

/**
 * The price on the captured customer.subscription.updated: $5.00 a month, in
 * millicents. A plan seeded to receive that capture carries the same billing
 * terms, so the delivery reads as Pavillion's own echo. A plan that differed
 * would make the service re-read the subscription from Stripe (the billing
 * cycle and amount sync), which the mocked SDK here cannot answer.
 */
const CAPTURED_MONTHLY_AMOUNT = 500000;

/**
 * Create a parseWebhookEvent function that matches StripeAdapter behavior.
 * Used by test mocks so the webhook handler can delegate parsing to the adapter.
 */
function createParseWebhookEvent() {
  const adapter = new StripeAdapter({ apiKey: 'sk_test_mock' }, 'whsec_mock');
  return (payload: string) => adapter.parseWebhookEvent(payload);
}

/**
 * Build a minimal mock FundingInterface for thin-handler tests.
 * Only the methods called by WebhookRoutes need to be stubbed.
 */
function buildMockInterface(sandbox: sinon.SinonSandbox) {
  return {
    handleStripeWebhook: sandbox.stub().resolves(),
  };
}

describe('Webhook Handling', () => {

  // -------------------------------------------------------------------------
  // Thin API handler tests — service is mocked, only HTTP concerns are tested
  // -------------------------------------------------------------------------
  describe('API handler (thin layer)', () => {
    let app: Application;
    let sandbox: sinon.SinonSandbox;
    let mockInterface: ReturnType<typeof buildMockInterface>;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      mockInterface = buildMockInterface(sandbox);

      app = express();
      FundingApiV1.install(app, mockInterface as any);
    });

    afterEach(() => {
      sandbox.restore();
      vi.clearAllMocks();
    });

    describe('Stripe webhook handler', () => {
      it('should delegate to service and return 200 on success', async () => {
        const webhookPayload = capturedStripeEventPayload('invoice.paid', { eventId: 'evt_ok' });

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ received: true });
        expect(mockInterface.handleStripeWebhook.calledOnce).toBe(true);

        const [rawBody, sig] = mockInterface.handleStripeWebhook.firstCall.args;
        expect(rawBody).toBe(webhookPayload);
        expect(sig).toBe('valid_signature');
      });

      it('should return 400 when stripe-signature header is missing', async () => {
        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('Content-Type', 'application/json')
          .send(capturedStripeEventPayload('invoice.paid', { eventId: 'evt_nosig' }));

        expect(response.status).toBe(400);
        expect(response.body.error).toContain('Missing Stripe signature');
        expect(mockInterface.handleStripeWebhook.called).toBe(false);
      });

      it('should return 200 and discard event when Stripe is not configured', async () => {
        mockInterface.handleStripeWebhook.rejects(new ProviderNotConfiguredError('Stripe not configured'));

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'some_signature')
          .set('Content-Type', 'application/json')
          .send(capturedStripeEventPayload('invoice.paid', { eventId: 'evt_noconfig' }));

        // Returns 200 so Stripe stops retrying — event has no handler on this instance
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ received: true });
        // Must NOT expose configuration state to the caller
        expect(response.body.error).toBeUndefined();
      });

      it('should return 400 with generic message when signature verification fails', async () => {
        mockInterface.handleStripeWebhook.rejects(new WebhookSignatureError());

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'bad_signature')
          .set('Content-Type', 'application/json')
          .send(capturedStripeEventPayload('invoice.paid', { eventId: 'evt_badsig' }));

        expect(response.status).toBe(400);
        // Must return a generic message — must NOT echo the Stripe SDK error detail
        expect(response.body.error).toBe('Webhook signature verification failed');
        expect(response.body.error).not.toContain('No signatures found');
        expect(response.body.error).not.toContain('raw request body');
      });

      it('should return 500 for unexpected service errors', async () => {
        mockInterface.handleStripeWebhook.rejects(new Error('Unexpected DB error'));

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'some_signature')
          .set('Content-Type', 'application/json')
          .send(capturedStripeEventPayload('invoice.paid', { eventId: 'evt_err' }));

        expect(response.status).toBe(500);
        expect(response.body.error).toBe('Internal server error');
      });
    });
  });

  // -------------------------------------------------------------------------
  // Full-wiring tests — mounts through FundingApiV1.install, exactly as the
  // running app does. Regression guard for pv-ufag: a global express.json()
  // registered before the raw webhook route consumes the body, so the handler
  // receives the parsed object ("[object Object]") instead of the raw bytes
  // Stripe signed — making signature verification fail for every real event.
  // -------------------------------------------------------------------------
  describe('Full FundingApiV1 wiring (raw body preservation)', () => {
    let app: Application;
    let sandbox: sinon.SinonSandbox;
    let handleStripeWebhook: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      handleStripeWebhook = sandbox.stub().resolves();
      const mockInterface = {
        handleStripeWebhook,
      };

      app = express();
      FundingApiV1.install(app, mockInterface as any);
    });

    afterEach(() => {
      sandbox.restore();
      vi.clearAllMocks();
    });

    it('delivers the exact raw JSON body to the service for signature verification', async () => {
      const webhookPayload = capturedStripeEventPayload('invoice.paid', { eventId: 'evt_raw_body' });

      const response = await request(app)
        .post('/api/funding/webhooks/stripe')
        .set('stripe-signature', 'valid_signature')
        .set('Content-Type', 'application/json')
        .send(webhookPayload);

      expect(response.status).toBe(200);
      expect(handleStripeWebhook.calledOnce).toBe(true);

      // The raw body must reach the service byte-for-byte. If a global json
      // parser ran first, this would be "[object Object]" and Stripe signature
      // verification would fail.
      const [rawBody, signature] = handleStripeWebhook.firstCall.args;
      expect(rawBody).toBe(webhookPayload);
      expect(signature).toBe('valid_signature');
    });

    it('preserves the raw body when an earlier domain has already registered a parser (boot-order regression)', async () => {
      // The production bug was cross-domain: accounts (and authentication)
      // initialize before funding in server.ts and used to register a GLOBAL
      // express.json() that consumed the webhook body before funding's raw route
      // ran. A funding-only test cannot catch that — this composes the real
      // accounts installer first, exactly as the app boots. Every domain parser
      // must be scoped so /api/funding/webhooks stays raw (pv-ufag).
      const bootApp = express();
      AccountApiV1.install(bootApp, {} as any);
      FundingApiV1.install(bootApp, {
        handleStripeWebhook,
      } as any);

      const webhookPayload = capturedStripeEventPayload('invoice.paid', { eventId: 'evt_boot_order' });

      const response = await request(bootApp)
        .post('/api/funding/webhooks/stripe')
        .set('stripe-signature', 'valid_signature')
        .set('Content-Type', 'application/json')
        .send(webhookPayload);

      expect(response.status).toBe(200);
      expect(handleStripeWebhook.calledOnce).toBe(true);
      const [rawBody] = handleStripeWebhook.firstCall.args;
      expect(rawBody).toBe(webhookPayload);
    });
  });

  // -------------------------------------------------------------------------
  // Fail-closed signing secret — CVE-2026-41432 pattern.
  //
  // Stripe's constructEvent computes an HMAC over the payload keyed by the
  // signing secret. Given an empty key it still produces a well-defined digest,
  // so anyone who knows the secret is unset can forge a "valid" signature. A
  // missing or blank secret must therefore reject the request outright rather
  // than reach constructEvent at all.
  //
  // This is unconditional, not environment-gated: the assertions below run
  // under NODE_ENV=test and still expect rejection. Development instances that
  // have configured no Stripe credentials at all get MockStripeAdapter from
  // ProviderFactory, which bypasses signature verification entirely — that is
  // the only path where an unsigned webhook is accepted, and it is unreachable
  // once real credentials exist.
  // -------------------------------------------------------------------------
  describe('Fail-closed webhook signing secret', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      ProviderFactory.clearAllCaches();
    });

    afterEach(() => {
      vi.clearAllMocks();
      ProviderFactory.clearAllCaches();
    });

    it('refuses to verify against an empty secret without calling constructEvent', () => {
      const adapter = new StripeAdapter({ apiKey: 'sk_test_empty_secret' }, '');

      expect(adapter.verifyWebhookSignature('{"id":"evt_x"}', 'any_signature')).toBe(false);
      expect(mockConstructEvent).not.toHaveBeenCalled();
    });

    it('refuses to verify against a whitespace-only secret', () => {
      const adapter = new StripeAdapter({ apiKey: 'sk_test_blank_secret' }, '   ');

      expect(adapter.verifyWebhookSignature('{"id":"evt_x"}', 'any_signature')).toBe(false);
      expect(mockConstructEvent).not.toHaveBeenCalled();
    });

    it('rejects a webhook with 400 when the stored signing secret is empty', async () => {
      await db.sync({ force: true });

      // Real API credentials but no signing secret — ProviderFactory builds a
      // real StripeAdapter (not the mock), exactly as a misconfigured instance
      // whose admin saved keys but never pasted the whsec_ value.
      const stripeModel = new ProviderConfig(uuidv4(), 'stripe');
      stripeModel.enabled = true;
      stripeModel.displayName = 'Credit Card';
      const unconfigured = ProviderConfigEntity.fromModel(stripeModel);
      unconfigured._decryptedCredentials = JSON.stringify({ apiKey: 'sk_test_123' });
      unconfigured._decryptedWebhookSecret = '';
      await unconfigured.save();

      const service = new FundingService(new EventEmitter());
      const app = express();
      FundingApiV1.install(app, service as any);

      const webhookPayload = capturedStripeEventPayload('invoice.payment_failed', {
        eventId: 'evt_forged_no_secret',
        subscriptionId: 'sub_forged',
        customerId: 'cus_forged',
      });

      const response = await request(app)
        .post('/api/funding/webhooks/stripe')
        .set('stripe-signature', 'forged_signature')
        .set('Content-Type', 'application/json')
        .send(webhookPayload);

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Webhook signature verification failed');

      // The payload must never reach Stripe's verifier with an empty key...
      expect(mockConstructEvent).not.toHaveBeenCalled();
      // ...and the forged event must leave no trace in the event log.
      const logged = await FundingEventEntity.findOne({
        where: { provider_event_id: 'evt_forged_no_secret' },
      });
      expect(logged).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Integration tests — real service, tests business logic through the stack
  // -------------------------------------------------------------------------
  describe('Integration (full stack)', () => {
    let app: Application;
    let service: FundingService;
    let eventBus: EventEmitter;
    let sandbox: sinon.SinonSandbox;
    let stripeConfig: ProviderConfigEntity;

    beforeEach(async () => {
      sandbox = sinon.createSandbox();
      await db.sync({ force: true });

      eventBus = new EventEmitter();
      service = new FundingService(eventBus);

      // Create test Stripe provider configuration
      const stripeModel = new ProviderConfig(uuidv4(), 'stripe');
      stripeModel.enabled = true;
      stripeModel.displayName = 'Credit Card';
      stripeConfig = ProviderConfigEntity.fromModel(stripeModel);
      stripeConfig._decryptedCredentials = JSON.stringify({ apiKey: 'sk_test_123' });
      stripeConfig._decryptedWebhookSecret = 'whsec_test_stripe';
      await stripeConfig.save();

      app = express();
      FundingApiV1.install(app, service as any);
    });

    afterEach(() => {
      sandbox.restore();
      vi.clearAllMocks();
      ProviderFactory.clearAllCaches();
    });

    describe('Webhook event processing', () => {
      it('should update funding plan status when webhook event is processed', async () => {
        const fundingPlanId = uuidv4();
        const plan = new FundingPlanEntity();
        plan.id = fundingPlanId;
        plan.account_id = uuidv4();
        plan.provider_config_id = stripeConfig.id;
        plan.provider_subscription_id = 'sub_test_123';
        plan.provider_customer_id = 'cus_test_123';
        plan.status = 'active';
        plan.billing_cycle = 'monthly';
        plan.amount = 1000000;
        plan.currency = 'USD';
        plan.current_period_start = new Date();
        plan.current_period_end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await plan.save();

        const webhookPayload = capturedStripeEventPayload('invoice.payment_failed', {
          eventId: 'evt_payment_failed',
          subscriptionId: 'sub_test_123',
          customerId: 'cus_test_123',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const updatedPlan = await FundingPlanEntity.findByPk(fundingPlanId);
        expect(updatedPlan).toBeDefined();
        expect(updatedPlan?.status).toBe('past_due');
      });

      it('should store local FundingPlan UUID in funding_plan_id, not the Stripe subscription ID', async () => {
        const localPlanId = uuidv4();
        const plan = new FundingPlanEntity();
        plan.id = localPlanId;
        plan.account_id = uuidv4();
        plan.provider_config_id = stripeConfig.id;
        plan.provider_subscription_id = 'sub_fk_test_456';
        plan.provider_customer_id = 'cus_fk_test_456';
        plan.status = 'active';
        plan.billing_cycle = 'monthly';
        plan.amount = CAPTURED_MONTHLY_AMOUNT;
        plan.currency = 'USD';
        plan.current_period_start = new Date();
        plan.current_period_end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await plan.save();

        const webhookPayload = capturedStripeEventPayload('customer.subscription.updated', {
          eventId: 'evt_fk_test',
          subscriptionId: 'sub_fk_test_456',
          customerId: 'cus_fk_test_456',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const loggedEvent = await FundingEventEntity.findOne({
          where: { provider_event_id: 'evt_fk_test' },
        });
        expect(loggedEvent).toBeDefined();
        expect(loggedEvent?.funding_plan_id).toBe(localPlanId);
        expect(loggedEvent?.funding_plan_id).not.toBe('sub_fk_test_456');
      });

      it('should write no funding_event row when no matching FundingPlan exists', async () => {
        const webhookPayload = capturedStripeEventPayload('invoice.paid', {
          eventId: 'evt_unknown_sub',
          subscriptionId: 'sub_nonexistent_999',
          customerId: 'cus_nonexistent_999',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        // Acknowledged, so the provider stops delivering — but nothing is
        // logged against a plan that does not exist.
        expect(response.status).toBe(200);
        expect(await FundingEventEntity.count()).toBe(0);
      });

      it('should treat a redelivered event with no matching FundingPlan as a no-op', async () => {
        const webhookPayload = capturedStripeEventPayload('invoice.paid', {
          eventId: 'evt_unknown_sub_redelivered',
          subscriptionId: 'sub_nonexistent_redelivered',
          customerId: 'cus_nonexistent_redelivered',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        for (let delivery = 0; delivery < 2; delivery++) {
          const response = await request(app)
            .post('/api/funding/webhooks/stripe')
            .set('stripe-signature', 'valid_signature')
            .set('Content-Type', 'application/json')
            .send(webhookPayload);
          expect(response.status).toBe(200);
        }

        // No dedupe row is needed: the handler has no side effects to repeat.
        expect(await FundingEventEntity.count()).toBe(0);
        expect(await FundingPlanEntity.count()).toBe(0);
      });
    });

    describe('Cancellation lifecycle', () => {
      const periodEnd = new Date(1790704220 * 1000);

      /**
       * Seed a funding plan matching the captured subscription, covering one
       * calendar, in whatever lifecycle state a test needs.
       *
       * The identity fields line up with the captures' own subscription and
       * customer ids so the payloads need no rebinding beyond the event id —
       * everything else stays exactly as Stripe sent it.
       *
       * @param overrides - Plan fields to vary
       * @returns The seeded plan and its calendar allocation
       */
      async function seedPlan(overrides: Record<string, unknown> = {}) {
        const plan = FundingPlanEntity.build({
          id: uuidv4(),
          account_id: uuidv4(),
          provider_config_id: stripeConfig.id,
          provider_subscription_id: 'sub_1U9qOYLM7gkEdqMfd7WoHNz7',
          provider_customer_id: 'cus_VAAjKPe5TGoA44',
          status: 'active',
          billing_cycle: 'monthly',
          amount: CAPTURED_MONTHLY_AMOUNT,
          currency: 'USD',
          current_period_start: new Date(1788025820 * 1000),
          current_period_end: periodEnd,
          cancelled_at: null,
          cancel_at: null,
          suspended_at: null,
          ...overrides,
        });
        await plan.save();

        const allocation = CalendarFundingPlanEntity.build({
          id: uuidv4(),
          funding_plan_id: plan.id,
          calendar_id: uuidv4(),
          amount: CAPTURED_MONTHLY_AMOUNT,
          end_time: null,
        });
        await allocation.save();

        return { plan, allocation };
      }

      /**
       * Deliver a captured Stripe event through the mounted webhook route.
       *
       * @param type - Captured event type to deliver
       * @param eventId - Event id to rebind, keeping deliveries distinct
       */
      async function deliver(
        type: 'customer.subscription.updated' | 'customer.subscription.deleted',
        eventId: string,
      ) {
        const webhookPayload = capturedStripeEventPayload(type, { eventId });
        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);
      }

      it('should record the boundary from a captured period-end cancellation and keep the plan active', async () => {
        // The capture is a genuine cancel-at-period-end: status "active" with
        // cancel_at_period_end true. Reading status alone reports nothing has
        // changed, which is how a cancellation used to disappear.
        const { plan } = await seedPlan();

        await deliver('customer.subscription.updated', 'evt_capture_period_end_cancel');

        await plan.reload();
        expect(plan.status).toBe('active');
        expect(plan.cancel_at).toEqual(periodEnd);
        expect(plan.cancelled_at).toBeNull();
      });

      it('should finalize a captured deletion and close the calendar allocations at the boundary', async () => {
        const { plan, allocation } = await seedPlan({ cancel_at: periodEnd });

        await deliver('customer.subscription.deleted', 'evt_capture_deleted');

        await plan.reload();
        await allocation.reload();
        expect(plan.status).toBe('cancelled');
        expect(plan.cancelled_at).not.toBeNull();
        expect(allocation.end_time).toEqual(periodEnd);
      });

      it('should refuse to revive a cancelled plan from a captured status-active update', async () => {
        // The exact payload that reproduced the defect: a real
        // customer.subscription.updated carrying status "active", delivered
        // against a plan that is already cancelled. Applying it resurrected
        // the plan and the entity hook then wiped its cancelled_at.
        const cancelledAt = new Date('2026-08-01T00:00:00Z');
        const { plan } = await seedPlan({ status: 'cancelled', cancelled_at: cancelledAt });

        const reactivated = sandbox.stub();
        eventBus.on('funding:plan:reactivated', reactivated);

        await deliver('customer.subscription.updated', 'evt_capture_zombie_active');

        await plan.reload();
        expect(plan.status).toBe('cancelled');
        expect(plan.cancelled_at).toEqual(cancelledAt);
        expect(reactivated.called).toBe(false);
      });
    });

    describe('Webhook event deduplication', () => {
      it('should handle duplicate webhook events idempotently', async () => {
        const fundingPlanId = uuidv4();
        const plan = new FundingPlanEntity();
        plan.id = fundingPlanId;
        plan.account_id = uuidv4();
        plan.provider_config_id = stripeConfig.id;
        plan.provider_subscription_id = 'sub_test_dup';
        plan.provider_customer_id = 'cus_test_dup';
        plan.status = 'active';
        plan.billing_cycle = 'monthly';
        plan.amount = 1000000;
        plan.currency = 'USD';
        plan.current_period_start = new Date();
        plan.current_period_end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await plan.save();

        const webhookPayload = capturedStripeEventPayload('invoice.paid', {
          eventId: 'evt_duplicate_test',
          subscriptionId: 'sub_test_dup',
          customerId: 'cus_test_dup',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response1 = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);
        expect(response1.status).toBe(200);

        const event1 = await FundingEventEntity.findOne({
          where: { provider_event_id: 'evt_duplicate_test' },
        });
        expect(event1).toBeDefined();
        expect(event1?.processed_at).toBeDefined();

        const response2 = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);
        expect(response2.status).toBe(200);

        const eventCount = await FundingEventEntity.count({
          where: { provider_event_id: 'evt_duplicate_test' },
        });
        expect(eventCount).toBe(1);

        const finalPlan = await FundingPlanEntity.findByPk(fundingPlanId);
        expect(finalPlan?.status).toBe('active');
      });
    });

    describe('checkout.session.completed webhook', () => {
      const testAccountId = uuidv4();
      const testCalendarId1 = uuidv4();
      const testCalendarId2 = uuidv4();

      let mockAdapter: any;
      let mockCalendarInterface: any;

      beforeEach(() => {
        const now = new Date();
        const periodEnd = new Date(now);
        periodEnd.setMonth(periodEnd.getMonth() + 1);

        mockAdapter = {
          providerType: 'stripe',
          verifyWebhookSignature: sandbox.stub().returns(true),
          parseWebhookEvent: createParseWebhookEvent(),
          getSubscription: sandbox.stub().resolves({
            providerSubscriptionId: 'sub_checkout_123',
            providerCustomerId: 'cus_checkout_123',
            status: 'active',
            currentPeriodStart: now,
            currentPeriodEnd: periodEnd,
            amount: 1000000,
            currency: 'USD',
          }),
        };

        sandbox.stub(ProviderFactory, 'getAdapter').returns(mockAdapter);

        mockCalendarInterface = {
          isCalendarOwnerById: sandbox.stub().resolves(true),
        };
        service.setCalendarInterface(mockCalendarInterface as any);
      });

      it('should create a funding plan from completed checkout session', async () => {
        const webhookPayload = capturedStripeEventPayload('checkout.session.completed', {
          eventId: 'evt_checkout_complete',
          subscriptionId: 'sub_checkout_123',
          customerId: 'cus_checkout_123',
          accountId: testAccountId,
          calendarIds: [testCalendarId1],
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_123' },
        });
        expect(fundingPlan).toBeDefined();
        expect(fundingPlan?.account_id).toBe(testAccountId);
        expect(fundingPlan?.provider_customer_id).toBe('cus_checkout_123');
        expect(fundingPlan?.provider_config_id).toBe(stripeConfig.id);
        expect(fundingPlan?.status).toBe('active');
        expect(fundingPlan?.amount).toBe(1000000);
        expect(fundingPlan?.currency).toBe('USD');
      });

      it('should allocate funding to validated calendars', async () => {
        const webhookPayload = capturedStripeEventPayload('checkout.session.completed', {
          eventId: 'evt_checkout_with_calendars',
          subscriptionId: 'sub_checkout_cal',
          customerId: 'cus_checkout_cal',
          accountId: testAccountId,
          calendarIds: [testCalendarId1, testCalendarId2],
        });

        const now = new Date();
        const periodEnd = new Date(now);
        periodEnd.setMonth(periodEnd.getMonth() + 1);
        mockAdapter.getSubscription.resolves({
          providerSubscriptionId: 'sub_checkout_cal',
          providerCustomerId: 'cus_checkout_cal',
          status: 'active',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          amount: 2000000,
          currency: 'USD',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_cal' },
        });
        expect(fundingPlan).toBeDefined();

        const allocations = await CalendarFundingPlanEntity.findAll({
          where: { funding_plan_id: fundingPlan!.id },
        });
        expect(allocations).toHaveLength(2);

        const amounts = allocations.map((a) => a.amount);
        expect(amounts).toContain(1000000);
      });

      it('should re-validate calendarIds and skip unowned calendars', async () => {
        mockCalendarInterface.isCalendarOwnerById
          .withArgs(testAccountId, testCalendarId1).resolves(true);
        mockCalendarInterface.isCalendarOwnerById
          .withArgs(testAccountId, testCalendarId2).resolves(false);

        const webhookPayload = capturedStripeEventPayload('checkout.session.completed', {
          eventId: 'evt_checkout_revalidate',
          subscriptionId: 'sub_checkout_reval',
          customerId: 'cus_checkout_reval',
          accountId: testAccountId,
          calendarIds: [testCalendarId1, testCalendarId2],
        });

        const now = new Date();
        const periodEnd = new Date(now);
        periodEnd.setMonth(periodEnd.getMonth() + 1);
        mockAdapter.getSubscription.resolves({
          providerSubscriptionId: 'sub_checkout_reval',
          providerCustomerId: 'cus_checkout_reval',
          status: 'active',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          amount: 1000000,
          currency: 'USD',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_reval' },
        });
        expect(fundingPlan).toBeDefined();

        const allocations = await CalendarFundingPlanEntity.findAll({
          where: { funding_plan_id: fundingPlan!.id },
        });
        expect(allocations).toHaveLength(1);
        expect(allocations[0].calendar_id).toBe(testCalendarId1);
      });

      it('should handle duplicate checkout.session.completed events idempotently', async () => {
        const webhookPayload = capturedStripeEventPayload('checkout.session.completed', {
          eventId: 'evt_checkout_dup',
          subscriptionId: 'sub_checkout_dup',
          customerId: 'cus_checkout_dup',
          accountId: testAccountId,
          calendarIds: [testCalendarId1],
        });

        const now = new Date();
        const periodEnd = new Date(now);
        periodEnd.setMonth(periodEnd.getMonth() + 1);
        mockAdapter.getSubscription.resolves({
          providerSubscriptionId: 'sub_checkout_dup',
          providerCustomerId: 'cus_checkout_dup',
          status: 'active',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          amount: 1000000,
          currency: 'USD',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response1 = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);
        expect(response1.status).toBe(200);

        const response2 = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);
        expect(response2.status).toBe(200);

        const plans = await FundingPlanEntity.findAll({
          where: { provider_subscription_id: 'sub_checkout_dup' },
        });
        expect(plans).toHaveLength(1);

        const eventCount = await FundingEventEntity.count({
          where: { provider_event_id: 'evt_checkout_dup' },
        });
        expect(eventCount).toBe(1);
      });

      it('should handle checkout without calendarIds metadata', async () => {
        // Derived from the capture by removing the one key under test.
        const checkoutEvent = capturedStripeEvent('checkout.session.completed', {
          eventId: 'evt_checkout_no_cals',
          subscriptionId: 'sub_checkout_nocals',
          customerId: 'cus_checkout_nocals',
          accountId: testAccountId,
        });
        delete (checkoutEvent.data.object.metadata as Record<string, string>).pavillion_calendar_ids;
        const webhookPayload = JSON.stringify(checkoutEvent);

        const now = new Date();
        const periodEnd = new Date(now);
        periodEnd.setMonth(periodEnd.getMonth() + 1);
        mockAdapter.getSubscription.resolves({
          providerSubscriptionId: 'sub_checkout_nocals',
          providerCustomerId: 'cus_checkout_nocals',
          status: 'active',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          amount: 500000,
          currency: 'USD',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_nocals' },
        });
        expect(fundingPlan).toBeDefined();
        expect(fundingPlan?.amount).toBe(500000);

        const allocations = await CalendarFundingPlanEntity.findAll({
          where: { funding_plan_id: fundingPlan!.id },
        });
        expect(allocations).toHaveLength(0);
      });

      it('should detect yearly billing cycle from subscription period', async () => {
        const yearlyEvent = capturedStripeEvent('checkout.session.completed', {
          eventId: 'evt_checkout_yearly',
          subscriptionId: 'sub_checkout_yearly',
          customerId: 'cus_checkout_yearly',
          accountId: testAccountId,
        });
        delete (yearlyEvent.data.object.metadata as Record<string, string>).pavillion_calendar_ids;
        const webhookPayload = JSON.stringify(yearlyEvent);

        const now = new Date();
        const periodEnd = new Date(now);
        periodEnd.setFullYear(periodEnd.getFullYear() + 1);
        mockAdapter.getSubscription.resolves({
          providerSubscriptionId: 'sub_checkout_yearly',
          providerCustomerId: 'cus_checkout_yearly',
          status: 'active',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          amount: 10000000,
          currency: 'USD',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_yearly' },
        });
        expect(fundingPlan).toBeDefined();
        expect(fundingPlan?.billing_cycle).toBe('yearly');
      });

      it('should handle missing accountId in metadata gracefully', async () => {
        // A checkout session created outside Pavillion carries no Pavillion
        // metadata, so the capture is stripped of it rather than rebound.
        const unattributedEvent = capturedStripeEvent('checkout.session.completed', {
          eventId: 'evt_checkout_no_account',
          subscriptionId: 'sub_checkout_noaccount',
          customerId: 'cus_checkout_noaccount',
        });
        unattributedEvent.data.object.metadata = {};
        const webhookPayload = JSON.stringify(unattributedEvent);

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_noaccount' },
        });
        expect(fundingPlan).toBeNull();
        expect(fundingLogError.mock.calls).toEqual([
          [{ eventId: 'evt_checkout_no_account', branch: 'missing_ids' }, expect.any(String)],
        ]);
      });

      it('should log an error and create no plan when the account id is not a UUID', async () => {
        const webhookPayload = capturedStripeEventPayload('checkout.session.completed', {
          eventId: 'evt_checkout_bad_account',
          subscriptionId: 'sub_checkout_badaccount',
          customerId: 'cus_checkout_badaccount',
          accountId: 'not-a-uuid',
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);
        expect(await FundingPlanEntity.count()).toBe(0);
        expect(fundingLogError.mock.calls).toEqual([
          [{ eventId: 'evt_checkout_bad_account', branch: 'invalid_account_id' }, expect.any(String)],
        ]);
      });

      it('should log an error and create no plan when the provider configuration row is gone', async () => {
        const webhookPayload = capturedStripeEventPayload('checkout.session.completed', {
          eventId: 'evt_checkout_no_provider',
          subscriptionId: 'sub_checkout_noprovider',
          customerId: 'cus_checkout_noprovider',
          accountId: testAccountId,
        });

        await service.processWebhookEvent(createParseWebhookEvent()(webhookPayload), uuidv4());

        expect(await FundingPlanEntity.count()).toBe(0);
        expect(fundingLogError.mock.calls).toEqual([
          [{ eventId: 'evt_checkout_no_provider', branch: 'missing_provider_config' }, expect.any(String)],
        ]);
      });

      it.each([
        ['is not valid JSON', 'not json', 'unparseable_calendar_ids'],
        ['is not a list', '{"id":"a"}', 'calendar_ids_not_array'],
      ])('should log an error and create the plan with no allocations when the calendar list %s', async (_label, calendarIds, branch) => {
        const checkoutEvent = capturedStripeEvent('checkout.session.completed', {
          eventId: 'evt_checkout_bad_cals',
          subscriptionId: 'sub_checkout_badcals',
          customerId: 'cus_checkout_badcals',
          accountId: testAccountId,
        });
        (checkoutEvent.data.object.metadata as Record<string, string>).pavillion_calendar_ids = calendarIds;
        const webhookPayload = JSON.stringify(checkoutEvent);

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);
        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_badcals' },
        });
        expect(fundingPlan?.account_id).toBe(testAccountId);
        expect(await CalendarFundingPlanEntity.count()).toBe(0);
        expect(fundingLogError.mock.calls).toEqual([
          [{ eventId: 'evt_checkout_bad_cals', branch }, expect.any(String)],
        ]);
      });

      it('should leave no plan or dedupe row behind when subscription retrieval throws', async () => {
        // The adapter throws when a Stripe subscription carries no resolvable
        // billing period. Retrieval happens before the write transaction, so
        // nothing must be persisted — otherwise the dedupe check would swallow
        // Stripe's retry and the paid-for plan would never be created.
        mockAdapter.getSubscription.rejects(
          new Error('Stripe subscription sub_checkout_throw has no billing period'),
        );

        const webhookPayload = capturedStripeEventPayload('checkout.session.completed', {
          eventId: 'evt_checkout_throw',
          subscriptionId: 'sub_checkout_throw',
          customerId: 'cus_checkout_throw',
          accountId: testAccountId,
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        // 500 asks Stripe to retry rather than silently dropping the payment
        expect(response.status).toBe(500);

        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_throw' },
        });
        expect(fundingPlan).toBeNull();

        const eventCount = await FundingEventEntity.count({
          where: { provider_event_id: 'evt_checkout_throw' },
        });
        expect(eventCount).toBe(0);
      });

      it('should process a later unrelated event after one delivery fails', async () => {
        // Stripe delivers one event per request, so a throw can only fail the
        // delivery that caused it. This guards against state from a failed
        // delivery leaking into the next one.
        mockAdapter.getSubscription
          .withArgs('sub_checkout_broken')
          .rejects(new Error('Stripe subscription sub_checkout_broken has no billing period'));

        const now = new Date();
        const periodEnd = new Date(now);
        periodEnd.setMonth(periodEnd.getMonth() + 1);
        mockAdapter.getSubscription.withArgs('sub_checkout_healthy').resolves({
          providerSubscriptionId: 'sub_checkout_healthy',
          providerCustomerId: 'cus_checkout_healthy',
          status: 'active',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          amount: 1000000,
          currency: 'USD',
        });

        const buildPayload = (eventId: string, subscriptionId: string) =>
          capturedStripeEventPayload('checkout.session.completed', {
            eventId,
            subscriptionId,
            customerId: `cus_${subscriptionId}`,
            accountId: testAccountId,
          });

        const brokenPayload = buildPayload('evt_checkout_broken', 'sub_checkout_broken');
        mockConstructEvent.mockReturnValue(JSON.parse(brokenPayload) as any);
        const brokenResponse = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(brokenPayload);
        expect(brokenResponse.status).toBe(500);

        const healthyPayload = buildPayload('evt_checkout_healthy', 'sub_checkout_healthy');
        mockConstructEvent.mockReturnValue(JSON.parse(healthyPayload) as any);
        const healthyResponse = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(healthyPayload);
        expect(healthyResponse.status).toBe(200);

        const fundingPlan = await FundingPlanEntity.findOne({
          where: { provider_subscription_id: 'sub_checkout_healthy' },
        });
        expect(fundingPlan).not.toBeNull();
      });
    });

    describe('Funding event data minimization', () => {
      it('should not persist the raw provider payload for a lifecycle event', async () => {
        const plan = new FundingPlanEntity();
        plan.id = uuidv4();
        plan.account_id = uuidv4();
        plan.provider_config_id = stripeConfig.id;
        plan.provider_subscription_id = 'sub_minimization';
        plan.provider_customer_id = 'cus_minimization';
        plan.status = 'active';
        plan.billing_cycle = 'monthly';
        plan.amount = 1000000;
        plan.currency = 'USD';
        plan.current_period_start = new Date();
        plan.current_period_end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await plan.save();

        // The capture is the point here: a real failed invoice carries the
        // payer's email, name and a hosted invoice URL, so this asserts against
        // the fields Stripe actually sends rather than an author's guess.
        const failedInvoice = capturedStripeEvent('invoice.payment_failed', {
          eventId: 'evt_minimization',
          subscriptionId: 'sub_minimization',
          customerId: 'cus_minimization',
        });
        const invoiceObject = failedInvoice.data.object;
        expect(invoiceObject.customer_email).toBe('funding+capture@example.com');
        expect(invoiceObject.customer_name).toBe('Capture Test');
        const hostedInvoiceUrl = invoiceObject.hosted_invoice_url as string;
        expect(hostedInvoiceUrl).toBeTruthy();
        const webhookPayload = JSON.stringify(failedInvoice);

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const loggedEvent = await FundingEventEntity.findOne({
          where: { provider_event_id: 'evt_minimization' },
        });
        expect(loggedEvent).not.toBeNull();

        const storedPayload = loggedEvent!.toModel().payload;
        expect(storedPayload).not.toContain('funding+capture@example.com');
        expect(storedPayload).not.toContain('Capture Test');
        expect(storedPayload).not.toContain(hostedInvoiceUrl);
        expect(storedPayload).not.toContain('cus_minimization');
        expect(JSON.parse(storedPayload)).toEqual({ status: 'past_due' });
      });

      it('should write no funding_event row for an event type the adapter does not parse', async () => {
        // The adapter only sets a status for the six lifecycle event types it
        // switches on. Endpoints are often subscribed to more than that, so
        // any other delivery lands here carrying no status and no subscription.
        //
        // Hand-built by necessity: the fixture set covers exactly the types the
        // adapter handles, and this test needs one it does not.
        const webhookPayload = JSON.stringify({
          id: 'evt_unparsed_type',
          type: 'payment_intent.succeeded',
          data: {
            object: {
              id: 'pi_test_123',
              customer: 'cus_unparsed',
              receipt_email: 'payer@example.com',
              charges: { data: [{ billing_details: { name: 'A Payer' } }] },
            },
          },
        });

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);
        expect(await FundingEventEntity.count()).toBe(0);
      });

      it('should not persist the raw provider payload on checkout completion', async () => {
        const accountId = uuidv4();
        const now = new Date();
        const periodEnd = new Date(now);
        periodEnd.setMonth(periodEnd.getMonth() + 1);

        sandbox.stub(ProviderFactory, 'getAdapter').returns({
          providerType: 'stripe',
          verifyWebhookSignature: sandbox.stub().returns(true),
          parseWebhookEvent: createParseWebhookEvent(),
          getSubscription: sandbox.stub().resolves({
            providerSubscriptionId: 'sub_min_checkout',
            providerCustomerId: 'cus_min_checkout',
            status: 'active',
            currentPeriodStart: now,
            currentPeriodEnd: periodEnd,
            amount: 1000000,
            currency: 'USD',
          }),
        } as any);

        // A real completed checkout session carries customer_details.email and
        // .name; none of it may reach the funding event log.
        const checkoutEvent = capturedStripeEvent('checkout.session.completed', {
          eventId: 'evt_min_checkout',
          subscriptionId: 'sub_min_checkout',
          customerId: 'cus_min_checkout',
          accountId,
        });
        const customerDetails = checkoutEvent.data.object.customer_details as {
          email: string;
          name: string;
        };
        expect(customerDetails.email).toBe('funding+capture@example.com');
        expect(customerDetails.name).toBe('Capture Test');
        const webhookPayload = JSON.stringify(checkoutEvent);

        mockConstructEvent.mockReturnValue(JSON.parse(webhookPayload) as any);

        const response = await request(app)
          .post('/api/funding/webhooks/stripe')
          .set('stripe-signature', 'valid_signature')
          .set('Content-Type', 'application/json')
          .send(webhookPayload);

        expect(response.status).toBe(200);

        const loggedEvent = await FundingEventEntity.findOne({
          where: { provider_event_id: 'evt_min_checkout' },
        });
        expect(loggedEvent).not.toBeNull();

        const storedPayload = loggedEvent!.toModel().payload;
        expect(storedPayload).not.toContain(customerDetails.email);
        expect(storedPayload).not.toContain(customerDetails.name);
        expect(storedPayload).not.toContain('cus_min_checkout');
        expect(JSON.parse(storedPayload)).toEqual({ status: 'active' });
      });
    });
  });
});
