import Stripe from 'stripe';
import {
  PaymentProviderAdapter,
  CreateCheckoutSessionParams,
  CheckoutSessionResult,
  CheckoutSessionStatus,
  ProviderSubscription,
  ProviderCredentials,
  ProviderRequestOptions,
  ProviderTransientError,
  WebhookEvent,
} from './adapter';
import { ProviderType, STRIPE_WEBHOOK_EVENTS, StripeWebhookCheck } from '@/common/model/funding-plan';
import { createLogger } from '@/server/common/helper/logger';

const logger = createLogger('funding');

/**
 * Reduce a webhook URL to the parts that decide where Stripe delivers:
 * scheme, host (case-folded by URL) and port, plus the path without a
 * trailing slash. An unparseable URL compares as itself.
 */
function normalizeWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  }
  catch {
    return url;
  }
}

/**
 * Stripe rejects Idempotency-Key headers longer than this.
 */
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/**
 * Upper bound on how many paid invoices are read when looking for a
 * subscription's first one. Stripe lists newest first, so a subscription with
 * more than this would hide its first invoice; the refund path only runs on a
 * subscription a few seconds old, which has one.
 */
const MAX_SUBSCRIPTION_INVOICES = 1000;

/**
 * Metadata key and value that mark a billing portal configuration as one
 * Pavillion created. Changing the pinned settings below means bumping the
 * version: configurations tagged with an older one are then ignored and a new
 * one is created. Old ones are left in place, since the API cannot delete them.
 */
const PORTAL_CONFIG_METADATA_KEY = 'pavillion_portal_config';
const PORTAL_CONFIG_VERSION = 'v1';

/**
 * Upper bound on how many billing portal configurations are read when looking
 * for Pavillion's own
 */
const MAX_PORTAL_CONFIGURATIONS = 1000;

/**
 * The billing portal every Pavillion session opens on. Every feature is set
 * explicitly so nothing from the operator's Dashboard default leaks in:
 *
 *  - subscription_update off: Pavillion's plan row records the billing cycle
 *    and amount, and adding a calendar prices from them, so a plan switch in
 *    the portal would leave both stale.
 *  - subscription_cancel at period end with no proration: an immediate
 *    cancellation would end a plan with no resume window (DEC-022).
 *  - customer_update may change email: lifecycle email goes to the Pavillion
 *    account's address (DEC-022), so a Stripe-side change reroutes nothing.
 *
 * The pinned API version has no portal pause feature, so there is nothing to
 * disable.
 */
const PINNED_PORTAL_FEATURES: Stripe.BillingPortal.ConfigurationCreateParams.Features = {
  subscription_update: { enabled: false },
  subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' },
  payment_method_update: { enabled: true },
  invoice_history: { enabled: true },
  customer_update: { enabled: true, allowed_updates: ['name', 'email', 'address', 'phone'] },
};

/**
 * Whether a billing portal configuration carries the settings Pavillion pins
 *
 * The metadata tag only says who created a configuration; anyone with
 * Dashboard access can edit one afterwards, so the settings themselves are
 * what decide whether it may be used.
 *
 * @param configuration - Configuration returned by Stripe
 * @returns True if every pinned setting holds
 */
function hasPinnedPortalFeatures(configuration: Stripe.BillingPortal.Configuration): boolean {
  const features = configuration.features;

  return features?.subscription_update?.enabled === false
    && features.subscription_cancel?.enabled === true
    && features.subscription_cancel.mode === 'at_period_end'
    && features.subscription_cancel.proration_behavior === 'none'
    && features.payment_method_update?.enabled === true;
}

/**
 * Stripe error types that may succeed on retry: the request never reached
 * Stripe or timed out, Stripe rate limited it, or Stripe failed on its side
 */
const TRANSIENT_STRIPE_ERROR_TYPES = new Set([
  'StripeConnectionError',
  'StripeRateLimitError',
  'StripeAPIError',
]);

/**
 * Whether a Stripe error is worth retrying
 *
 * Also counts any 5xx response, whatever type the SDK gave it. Everything
 * else (an invalid request, a key without permission, an unreadable
 * response) fails the same way on every retry.
 *
 * @param err - Error thrown by a Stripe call
 * @returns True for a transient failure
 */
function isTransientStripeError(err: unknown): boolean {
  const { type, statusCode } = (err ?? {}) as { type?: unknown; statusCode?: unknown };
  return (typeof type === 'string' && TRANSIENT_STRIPE_ERROR_TYPES.has(type))
    || (typeof statusCode === 'number' && statusCode >= 500);
}

/**
 * Whether a billing portal session error says the configuration it was
 * given is unusable (missing, or deactivated in the Dashboard)
 *
 * Keyed on the parameter Stripe names, so an error about the customer does
 * not discard a configuration that is fine.
 *
 * @param err - Error thrown by billingPortal.sessions.create
 * @returns True if the error refers to the configuration
 */
function isPortalConfigurationRejected(err: unknown): boolean {
  const { type, code, param } = (err ?? {}) as { type?: unknown; code?: unknown; param?: unknown };
  return param === 'configuration'
    && (code === 'resource_missing' || type === 'StripeInvalidRequestError');
}

/**
 * Billing period resolved from a Stripe subscription
 */
interface BillingPeriod {
  start: Date;
  end: Date;
}

/**
 * Stripe payment provider adapter
 *
 * Implements the PaymentProviderAdapter interface using Stripe SDK.
 * Handles subscription management, checkout sessions, webhook verification,
 * and billing portal.
 *
 * Webhook registration is managed manually by the instance administrator
 * via the Stripe dashboard. The admin enters the webhook signing secret
 * (whsec_) directly through the credential configuration form. The adapter
 * never creates or edits that destination; checkWebhookDestination only reads
 * it, to tell the admin when it omits events in STRIPE_WEBHOOK_EVENTS.
 */
export class StripeAdapter implements PaymentProviderAdapter {
  readonly providerType: ProviderType = 'stripe';
  private stripe: Stripe;
  private webhookSecret: string;
  private credentials: ProviderCredentials;
  /** Billing portal configuration resolved for this account; see resolvePortalConfiguration */
  private portalConfigurationId: string | null = null;
  /** The resolution in flight, shared by concurrent first portal opens */
  private portalConfigurationResolving: Promise<string> | null = null;

  /**
   * Initialize Stripe adapter with credentials
   *
   * @param credentials - Provider credentials containing apiKey
   * @param webhookSecret - Webhook signature verification secret
   */
  constructor(credentials: ProviderCredentials, webhookSecret: string) {
    const apiKey = credentials.apiKey as string;
    if (!apiKey) {
      throw new Error('Stripe API key is required');
    }

    // Pinned to the version the installed SDK's types describe. Bump this in
    // lockstep with the stripe dependency, or the API will answer in an older
    // shape than the field reads below expect.
    //
    // timeout and maxNetworkRetries are set explicitly because provider calls
    // run inside database transactions, and a transaction pins a connection
    // from the pool the whole application shares. Stripe's timeout is a
    // socket-inactivity timeout (req.setTimeout under the hood), not a cap on
    // total request duration: it fires only after that many milliseconds of
    // silence, so a response that keeps dribbling bytes can run far longer
    // than the configured value without ever tripping it. The hard cap on
    // how long a call can pin a connection is therefore PostgreSQL's
    // idle_in_transaction_session_timeout (60s, config/default.yaml), which
    // terminates the transaction while the app is parked waiting on a slow
    // provider response. Every Stripe call this adapter makes is a short
    // interactive operation; none of them wants the SDK's default 80s of
    // inactivity allowance. Retries are dropped rather than reduced because
    // a caller holding a transaction open is the wrong place to wait out a
    // Stripe outage — failing fast and rolling back is.
    //
    // Dropping retries also drops the idempotency key the SDK would have
    // generated for them, and a local rollback does not roll Stripe back: a
    // request that times out client-side may still have been applied. Every
    // mutating call in this adapter therefore sends an explicit
    // Idempotency-Key derived from the caller's operation identity (see
    // requestOptions), so a caller that replays the operation with the same
    // key gets Stripe's cached result instead of a second mutation. This
    // adapter still does not retry; it only makes a retry safe.
    //
    // ProviderFactory caches one adapter per provider config, so this single
    // client serves every call path.
    this.stripe = new Stripe(apiKey, {
      apiVersion: '2026-11-18.endive',
      timeout: 8000,
      maxNetworkRetries: 0,
    });
    this.webhookSecret = webhookSecret;
    this.credentials = credentials;
  }

  /**
   * Validate provider credentials by making a test API call
   *
   * Attempts a balance.retrieve() call to verify that the configured
   * API key is valid. All errors are swallowed and result in false.
   *
   * @param _credentials - Provider credentials (unused; adapter already initialized with key)
   * @returns True if the Stripe API key is valid
   */
  async validateCredentials(_credentials: ProviderCredentials): Promise<boolean> {
    try {
      await this.stripe.balance.retrieve();
      return true;
    }
    catch {
      return false;
    }
  }

  /**
   * Report whether the Stripe account's webhook destinations for `webhookUrl`
   * send every event in STRIPE_WEBHOOK_EVENTS.
   *
   * Read-only: the operator owns the destination. A destination created from
   * one of Stripe's preset event groups answers 200 to everything it sends
   * while omitting the events that end plans, so the gap is invisible from
   * the instance side — this is the only place it can be seen. Events from
   * every enabled destination for the URL count together. A read failure
   * (typically a restricted key without webhook read access) is `unchecked`,
   * never an error: the check informs the admin and must not block a save.
   *
   * @param webhookUrl - The instance's Stripe webhook URL
   * @returns What the account's destinations for that URL deliver
   */
  async checkWebhookDestination(webhookUrl: string): Promise<StripeWebhookCheck> {
    let endpoints: Stripe.WebhookEndpoint[];
    try {
      endpoints = await this.stripe.webhookEndpoints.list({ limit: 100 }).autoPagingToArray({ limit: 100 });
    }
    catch (err) {
      logger.warn({
        providerType: this.providerType,
        errorType: err instanceof Error ? err.constructor.name : 'unknown',
      }, 'Could not list Stripe webhook destinations to check their events');
      return { status: 'unchecked', missingEvents: [] };
    }

    const target = normalizeWebhookUrl(webhookUrl);
    const matching = endpoints.filter(endpoint => normalizeWebhookUrl(endpoint.url) === target);
    if (matching.length === 0) {
      return { status: 'no_destination', missingEvents: [] };
    }

    const enabled = matching.filter(endpoint => endpoint.status === 'enabled');
    if (enabled.length === 0) {
      return { status: 'disabled', missingEvents: [] };
    }

    const delivered = new Set(enabled.flatMap(endpoint => endpoint.enabled_events));
    if (delivered.has('*')) {
      return { status: 'ok', missingEvents: [] };
    }

    const missingEvents = STRIPE_WEBHOOK_EVENTS.filter(type => !delivered.has(type));
    return missingEvents.length === 0
      ? { status: 'ok', missingEvents: [] }
      : { status: 'missing_events', missingEvents };
  }

  /**
   * Validate Stripe API key formats by prefix
   *
   * Checks that publishable key starts with pk_test_ or pk_live_,
   * secret key starts with sk_test_ or sk_live_,
   * and webhook secret starts with whsec_.
   * Format check only - no test API call.
   *
   * @param publishableKey - Stripe publishable key
   * @param secretKey - Stripe secret key
   * @param webhookSecret - Stripe webhook signing secret
   * @returns Object with valid flag and error message if invalid
   */
  static validateKeyFormats(
    publishableKey: string,
    secretKey: string,
    webhookSecret: string,
  ): { valid: boolean; error?: string } {
    if (!publishableKey || (!publishableKey.startsWith('pk_test_') && !publishableKey.startsWith('pk_live_'))) {
      return { valid: false, error: 'Invalid publishable key format. Must start with pk_test_ or pk_live_' };
    }

    if (!secretKey || (!secretKey.startsWith('sk_test_') && !secretKey.startsWith('sk_live_'))) {
      return { valid: false, error: 'Invalid secret key format. Must start with sk_test_ or sk_live_' };
    }

    if (!webhookSecret || !webhookSecret.startsWith('whsec_')) {
      return { valid: false, error: 'Invalid webhook secret format. Must start with whsec_' };
    }

    return { valid: true };
  }

  /**
   * Build Stripe request options for one mutating call
   *
   * Stripe scopes an idempotency key to a single request, so an operation
   * that makes several mutating calls needs a distinct key per call. The
   * step name keeps sibling calls apart while leaving each key a pure
   * function of the caller's key, so a replay of the whole operation hits
   * the same keys in the same order.
   *
   * @param options - Caller-supplied request options
   * @param step - Name of this call within the operation
   * @returns Stripe request options, empty when no key was supplied
   * @private
   */
  private requestOptions(options: ProviderRequestOptions | undefined, step: string): Stripe.RequestOptions {
    if (!options?.idempotencyKey) {
      return {};
    }

    const idempotencyKey = `${options.idempotencyKey}:${step}`;
    if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new Error(`Stripe idempotency key exceeds ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
    }

    return { idempotencyKey };
  }

  /**
   * Cancel an existing subscription
   *
   * @param subscriptionId - Provider's subscription ID
   * @param immediate - If true, cancel immediately; otherwise at period end
   * @param options - Per-request options (idempotency key)
   */
  async cancelSubscription(
    subscriptionId: string,
    immediate: boolean,
    options?: ProviderRequestOptions,
  ): Promise<void> {
    if (immediate) {
      // Cancel immediately
      await this.stripe.subscriptions.cancel(subscriptionId, {}, this.requestOptions(options, 'cancel'));
    }
    else {
      // Cancel at period end
      await this.stripe.subscriptions.update(subscriptionId, {
        cancel_at_period_end: true,
      }, this.requestOptions(options, 'cancel-at-period-end'));
    }
  }

  /**
   * Withdraw a scheduled cancellation
   *
   * The inverse of cancelSubscription's period-end branch, but it has to cover
   * more than that branch writes: a cancellation scheduled for a specific date
   * (from the Stripe dashboard or the billing portal) lives in `cancel_at`, and
   * clearing `cancel_at_period_end` leaves it standing. So the subscription
   * Stripe returns is checked, and a `cancel_at` still on it is unset in a
   * second request (the two parameters are sent separately rather than
   * together, since Stripe treats them as alternative ways of scheduling).
   *
   * Throws when Stripe still reports a scheduled cancellation afterwards. The
   * caller clears its own boundary only once this returns, so a throw keeps the
   * local record saying what Stripe will actually do: delete the subscription.
   *
   * @param subscriptionId - Provider's subscription ID
   * @param options - Per-request options (idempotency key)
   */
  async resumeSubscription(subscriptionId: string, options?: ProviderRequestOptions): Promise<void> {
    let subscription = await this.stripe.subscriptions.update(subscriptionId, {
      cancel_at_period_end: false,
    }, this.requestOptions(options, 'resume'));

    if (subscription.cancel_at !== null) {
      subscription = await this.stripe.subscriptions.update(subscriptionId, {
        cancel_at: '',
      }, this.requestOptions(options, 'resume-clear-cancel-at'));
    }

    if (subscription.cancel_at !== null) {
      throw new Error(`Stripe subscription ${subscriptionId} still has a scheduled cancellation after resume`);
    }
  }

  /**
   * Refund the unrefunded remainder of a subscription's first payment
   *
   * The first payment is the earliest paid invoice by `created`, never
   * `latest_invoice`: a later invoice can replace that, and Stripe lists
   * invoices newest first. Under the pinned API version an invoice carries no
   * top-level charge; its charge is reached through its paid invoice payment,
   * which names either a PaymentIntent (the usual case for subscriptions,
   * read through its `latest_charge`) or a bare charge. A paid invoice with
   * no paid payment, or one whose `amount_paid` is zero, charged nothing (a
   * zero-amount invoice), so there is nothing to refund. A subscription
   * invoice is paid by one payment; only the first paid one is refunded.
   *
   * The refund is capped at that payment's `amount_paid` as well as at the
   * charge's unrefunded remainder: a PaymentIntent can pay several invoices,
   * and only this invoice's share may be returned.
   *
   * The idempotency key is deliberately deterministic —
   * `pavillion:duplicate-refund:<invoiceId>`, with no nonce, unlike
   * buildProviderIdempotencyKey and bypassing requestOptions. It names one
   * invoice's one refund rather than one caller's attempt, so a webhook and a
   * checkout-session return racing on the same duplicate subscription send
   * the same key and Stripe performs a single refund. After the key expires,
   * the unrefunded-amount check is what keeps a retry from refunding twice.
   *
   * Errors propagate; the caller decides how to report them.
   *
   * @param subscriptionId - Stripe subscription ID
   */
  async refundSubscriptionFirstPayment(subscriptionId: string): Promise<void> {
    const paidInvoices = await this.stripe.invoices
      .list({ subscription: subscriptionId, status: 'paid', limit: 100 })
      .autoPagingToArray({ limit: MAX_SUBSCRIPTION_INVOICES });
    if (paidInvoices.length === 0) {
      return;
    }

    const firstInvoice = paidInvoices.reduce(
      (earliest, invoice) => (invoice.created < earliest.created ? invoice : earliest),
    );

    const payments = await this.stripe.invoicePayments.list({ invoice: firstInvoice.id, status: 'paid' });
    const invoicePayment = payments.data[0];
    const amountPaid = invoicePayment?.amount_paid ?? 0;
    if (!invoicePayment || amountPaid <= 0) {
      return;
    }

    const charge = await this.chargeForInvoicePayment(invoicePayment.payment, firstInvoice.id);
    const refundAmount = Math.min(charge.amount_captured - charge.amount_refunded, amountPaid);
    if (refundAmount <= 0) {
      return;
    }

    await this.stripe.refunds.create({
      charge: charge.id,
      amount: refundAmount,
      reason: 'duplicate',
    }, { idempotencyKey: `pavillion:duplicate-refund:${firstInvoice.id}` });
  }

  /**
   * Resolve the charge behind an invoice payment
   *
   * @param payment - The invoice payment's payment reference
   * @param invoiceId - Invoice the payment belongs to, for error messages
   * @returns The charge, with its captured and refunded amounts
   * @throws Error when the payment carries no Stripe charge (a payment record
   *   made outside Stripe, or a PaymentIntent with no charge)
   * @private
   */
  private async chargeForInvoicePayment(
    payment: Stripe.InvoicePayment.Payment,
    invoiceId: string,
  ): Promise<Stripe.Charge> {
    if (payment.type === 'charge' && payment.charge) {
      const chargeId = typeof payment.charge === 'string' ? payment.charge : payment.charge.id;
      return this.stripe.charges.retrieve(chargeId);
    }

    if (payment.type === 'payment_intent' && payment.payment_intent) {
      const intentId = typeof payment.payment_intent === 'string'
        ? payment.payment_intent
        : payment.payment_intent.id;
      const intent = await this.stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] });
      if (intent.latest_charge && typeof intent.latest_charge !== 'string') {
        return intent.latest_charge;
      }
    }

    throw new Error(`Stripe invoice ${invoiceId} was paid by a ${payment.type} payment with no refundable charge`);
  }

  /**
   * Stripe supports in-place subscription amount updates
   *
   * @returns True
   */
  supportsAmountUpdates(): boolean {
    return true;
  }

  /**
   * Update the amount on an existing subscription
   *
   * Creates a new price and updates the subscription item to reflect the new amount.
   * Uses no proration to avoid mid-cycle charges; the new amount applies at the next billing cycle.
   *
   * @param providerSubscriptionId - Provider's subscription ID
   * @param newAmount - New subscription amount in millicents
   * @param currency - ISO 4217 currency code
   * @param productName - Product name shown to the payer
   * @param options - Per-request options (idempotency key)
   */
  async updateSubscriptionAmount(
    providerSubscriptionId: string,
    newAmount: number,
    currency: string,
    productName: string,
    options?: ProviderRequestOptions,
  ): Promise<void> {
    // Retrieve the current subscription to get the existing item
    const subscription = await this.stripe.subscriptions.retrieve(providerSubscriptionId);
    const currentItem = subscription.items.data[0];

    if (!currentItem) {
      throw new Error('Subscription has no items to update');
    }

    // Determine the billing interval from the current price
    const currentInterval = currentItem.price?.recurring?.interval || 'month';

    // Create a new price with the updated amount
    const newPrice = await this.stripe.prices.create({
      unit_amount: Math.round(newAmount / 1000), // Convert millicents to cents
      currency: currency.toLowerCase(),
      recurring: {
        interval: currentInterval,
      },
      product_data: {
        name: productName,
      },
    }, this.requestOptions(options, 'price'));

    // Update the subscription item with the new price, no proration
    await this.stripe.subscriptions.update(providerSubscriptionId, {
      items: [
        {
          id: currentItem.id,
          price: newPrice.id,
        },
      ],
      proration_behavior: 'none',
    }, this.requestOptions(options, 'update'));
  }

  /**
   * Retrieve current subscription status from provider
   *
   * A failure that may succeed on retry is rethrown as ProviderTransientError
   * (see isTransientStripeError); anything else, including a subscription
   * that cannot be converted, is thrown as it is.
   *
   * @param subscriptionId - Provider's subscription ID
   * @returns Current subscription data
   * @throws ProviderTransientError when Stripe was unreachable, rate limited or failing
   */
  async getSubscription(subscriptionId: string): Promise<ProviderSubscription> {
    let subscription: Stripe.Subscription;
    try {
      subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
    }
    catch (err) {
      if (isTransientStripeError(err)) {
        throw new ProviderTransientError(err instanceof Error ? err.message : 'Stripe request failed', { cause: err });
      }
      throw err;
    }
    return this.convertStripeSubscription(subscription);
  }

  /**
   * Get URL to Stripe's billing portal for customer self-service
   *
   * The session opens on Pavillion's own portal configuration (see
   * PINNED_PORTAL_FEATURES), never on the operator's Dashboard default, which
   * Pavillion does not control.
   *
   * A failure to resolve the configuration propagates and no session is
   * opened; it is not cached, so the next open resolves again. That includes
   * a key that may not manage portal configurations: Stripe grants
   * configurations and sessions under one "Customer portal" permission, so
   * such a key could not open a session either.
   *
   * If Stripe rejects the configuration itself (deleted or deactivated in the
   * Dashboard), the cached id is dropped and the error propagates; the next
   * open resolves again. An error about anything else, the customer for
   * instance, keeps it. There is no retry within the call.
   *
   * Nothing here logs the session URL, which is a bearer link to the
   * customer's billing, or the customer id.
   *
   * @param customerId - Provider's customer ID
   * @param returnUrl - URL to return to after portal session
   * @param options - Per-request options (idempotency key)
   * @returns Billing portal URL
   */
  async getBillingPortalUrl(
    customerId: string,
    returnUrl: string,
    options?: ProviderRequestOptions,
  ): Promise<string> {
    const configuration = await this.resolvePortalConfiguration(options);

    try {
      const session = await this.stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
        configuration,
      }, this.requestOptions(options, 'portal-session'));

      return session.url;
    }
    catch (err) {
      if (isPortalConfigurationRejected(err) && this.portalConfigurationId === configuration) {
        this.portalConfigurationId = null;
      }
      throw err;
    }
  }

  /**
   * Resolve the billing portal configuration Pavillion's sessions open on
   *
   * Held on the adapter rather than stored: the admin credential form
   * rebuilds the stored credentials on every save, and a stored id would go
   * stale on a key swap anyway. ProviderFactory caches one adapter per
   * provider config and builds a new one when that config changes, so a new
   * key resolves afresh.
   *
   * Concurrent first calls in one process share the resolution in flight and
   * so create at most one configuration. Two processes racing on their first
   * open can each create one; both carry the pinned settings, and every later
   * resolve picks the newest, so the duplicate is harmless.
   *
   * @param options - Caller's request options; the create derives its key from them
   * @returns Configuration id
   * @private
   */
  private async resolvePortalConfiguration(options?: ProviderRequestOptions): Promise<string> {
    if (this.portalConfigurationId) {
      return this.portalConfigurationId;
    }

    if (!this.portalConfigurationResolving) {
      this.portalConfigurationResolving = this.findOrCreatePortalConfiguration(options)
        .then((id) => {
          this.portalConfigurationId = id;
          return id;
        })
        .finally(() => {
          this.portalConfigurationResolving = null;
        });
    }

    return this.portalConfigurationResolving;
  }

  /**
   * Find the newest active configuration tagged with the current version and
   * carrying the pinned settings, or create one
   *
   * @param options - Caller's request options
   * @returns Configuration id
   * @private
   */
  private async findOrCreatePortalConfiguration(options?: ProviderRequestOptions): Promise<string> {
    const configurations = await this.stripe.billingPortal.configurations
      .list({ active: true, limit: 100 })
      .autoPagingToArray({ limit: MAX_PORTAL_CONFIGURATIONS });

    const candidates = configurations.filter((configuration) =>
      configuration.metadata?.[PORTAL_CONFIG_METADATA_KEY] === PORTAL_CONFIG_VERSION
      && hasPinnedPortalFeatures(configuration));

    if (candidates.length > 0) {
      return candidates.reduce((newest, candidate) =>
        candidate.created > newest.created ? candidate : newest).id;
    }

    const created = await this.stripe.billingPortal.configurations.create({
      features: PINNED_PORTAL_FEATURES,
      metadata: { [PORTAL_CONFIG_METADATA_KEY]: PORTAL_CONFIG_VERSION },
    }, this.requestOptions(options, 'portal-config'));

    return created.id;
  }

  /**
   * Verify webhook signature from Stripe
   *
   * Fails closed when no signing secret is configured. `constructEvent` keys an
   * HMAC with the secret, and an empty key still yields a well-defined digest —
   * so an unset secret turns signature verification into something an attacker
   * who knows it is unset can satisfy (CVE-2026-41432 pattern). The secret is
   * admin-supplied at runtime (stored on ProviderConfigEntity, not in config),
   * so it cannot be asserted at startup; the check has to guard the call site.
   *
   * The check is deliberately unconditional rather than production-only. In
   * development with no Stripe credentials at all, ProviderFactory hands back
   * MockStripeAdapter, which skips verification entirely — that is the only
   * intended bypass, and configuring real credentials removes it.
   *
   * @param payload - Raw webhook payload (string)
   * @param signature - Signature header from webhook request
   * @returns True if signature is valid, false otherwise
   */
  verifyWebhookSignature(payload: string, signature: string): boolean {
    if (!this.webhookSecret || this.webhookSecret.trim() === '') {
      logger.error({
        providerType: this.providerType,
      }, 'Stripe webhook rejected: no signing secret is configured. Add the whsec_ signing secret to the Stripe provider configuration.');
      return false;
    }

    try {
      this.stripe.webhooks.constructEvent(payload, signature, this.webhookSecret);
      return true;
    }
    catch {
      return false;
    }
  }

  /**
   * Parse webhook event from Stripe
   *
   * Handles all Stripe event types relevant to funding plan lifecycle:
   * checkout completion, invoice payments, and subscription updates.
   *
   * @param payload - Raw webhook payload (already verified)
   * @returns Parsed webhook event data
   */
  parseWebhookEvent(payload: string): WebhookEvent {
    const event = JSON.parse(payload) as Stripe.Event;

    // Extract common event data
    const webhookEvent: WebhookEvent = {
      eventId: event.id,
      eventType: event.type,
      rawPayload: event,
    };

    // Parse event-specific data. A type handled here must also be listed in
    // STRIPE_WEBHOOK_EVENTS, or admins are never told to subscribe to it.
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        webhookEvent.subscriptionId = this.resolveSubscriptionReference(session.subscription, {
          eventId: event.id,
          eventType: event.type,
        });
        webhookEvent.customerId = session.customer as string;
        webhookEvent.status = 'active';
        webhookEvent.accountId = session.metadata?.pavillion_account_id;
        webhookEvent.calendarIds = session.metadata?.pavillion_calendar_ids;
        break;
      }

      case 'invoice.paid':
      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as Stripe.Invoice;
        webhookEvent.subscriptionId = this.extractInvoiceSubscriptionId(invoice, event);
        webhookEvent.customerId = invoice.customer as string;
        webhookEvent.status = 'active';
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        webhookEvent.subscriptionId = this.extractInvoiceSubscriptionId(invoice, event);
        webhookEvent.customerId = invoice.customer as string;
        webhookEvent.status = 'past_due';
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        webhookEvent.subscriptionId = subscription.id;
        webhookEvent.customerId = subscription.customer as string;
        webhookEvent.status = this.mapStripeStatus(subscription.status);
        webhookEvent.cancelAt = this.extractCancelAt(subscription, {
          eventId: event.id,
          eventType: event.type,
        });

        const period = this.extractBillingPeriod(subscription);
        if (period) {
          webhookEvent.currentPeriodStart = period.start;
          webhookEvent.currentPeriodEnd = period.end;
        }
        else {
          logger.warn({
            eventId: event.id,
            eventType: event.type,
            subscriptionId: subscription.id,
            itemCount: subscription.items?.data?.length ?? 0,
          }, 'Stripe subscription webhook has no resolvable billing period');
        }

        // Pavillion's subscriptions are single-item, quantity 1, and an amount
        // update replaces that item's price with the plan total, so the first
        // item's unit amount is the plan's total. Left undefined rather than
        // defaulted when the price is incomplete: a default would read as a
        // real price downstream.
        const price = subscription.items?.data?.[0]?.price;
        const interval = this.toPlanInterval(price?.recurring?.interval);
        if (interval && typeof price?.unit_amount === 'number' && typeof price.currency === 'string') {
          webhookEvent.interval = interval;
          webhookEvent.amount = price.unit_amount * 1000; // Convert cents to millicents
          webhookEvent.currency = price.currency.toUpperCase();
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        webhookEvent.subscriptionId = subscription.id;
        webhookEvent.customerId = subscription.customer as string;
        webhookEvent.status = 'cancelled';
        // Stripe clears cancel_at once the deletion it scheduled has happened,
        // so this is normally null. Carried anyway rather than left undefined:
        // the schedule is over either way, and a stale marker must not outlive
        // the subscription it was scheduled on.
        webhookEvent.cancelAt = this.extractCancelAt(subscription, {
          eventId: event.id,
          eventType: event.type,
        });
        break;
      }
    }

    return webhookEvent;
  }

  /**
   * Resolve the subscription that generated an invoice
   *
   * Stripe moved this link from the top-level `subscription` field to
   * `parent.subscription_details.subscription` in the Basil API. Webhook
   * payloads are serialized with the API version configured on the endpoint,
   * which the instance administrator sets independently of this adapter's
   * pin, so the legacy field is still honoured as a fallback.
   *
   * The resolved id is used downstream as a lookup and authorization key for
   * the local funding plan, so it is returned only after being confirmed to
   * be a non-empty string.
   *
   * @param invoice - Invoice object from a webhook payload
   * @param event - Enclosing event, used for diagnostic markers only
   * @returns Subscription ID, or undefined for an invoice with no subscription
   * @private
   */
  private extractInvoiceSubscriptionId(invoice: Stripe.Invoice, event: Stripe.Event): string | undefined {
    const parentReference = invoice.parent?.subscription_details?.subscription;
    const legacyReference = (invoice as unknown as {
      subscription?: string | Stripe.Subscription;
    }).subscription;

    // The parent shape wins whenever it is present, so resolution stays
    // deterministic for payloads that carry both.
    const reference = parentReference ?? legacyReference;

    if (reference === undefined || reference === null) {
      if (invoice.parent?.type === 'subscription_details') {
        // The parent claims a subscription but carries no reference: drift.
        logger.warn({
          eventId: event.id,
          eventType: event.type,
        }, 'Stripe invoice parent claims a subscription but carries no reference');
      }
      else {
        // No parent, or a parent of some other kind: an ordinary one-off or
        // quote invoice, not a signal worth raising.
        logger.debug({
          eventId: event.id,
          eventType: event.type,
          parentType: invoice.parent?.type,
        }, 'Stripe invoice webhook has no subscription parent');
      }
      return undefined;
    }

    const subscriptionId = this.resolveSubscriptionReference(reference, {
      eventId: event.id,
      eventType: event.type,
    });

    if (subscriptionId === undefined) {
      return undefined;
    }

    if (parentReference === undefined || parentReference === null) {
      logger.debug({
        eventId: event.id,
        eventType: event.type,
        subscriptionId,
      }, 'Stripe invoice webhook used the legacy top-level subscription field');
    }

    return subscriptionId;
  }

  /**
   * Resolve a Stripe subscription reference to a usable id
   *
   * Stripe types these fields `string | Stripe.Subscription | null`, so a
   * reference may arrive as a bare id or as an expanded subscription object.
   * The resolved id is used downstream as a lookup and authorization key for
   * the local funding plan, so it is returned only after being confirmed to
   * be a non-empty string.
   *
   * @param reference - Subscription reference from a Stripe payload
   * @param logContext - Diagnostic markers identifying the calling context
   * @returns Subscription ID, or undefined when no usable id can be resolved
   * @private
   */
  private resolveSubscriptionReference(
    reference: string | Stripe.Subscription | null | undefined,
    logContext: Record<string, unknown>,
  ): string | undefined {
    if (reference === undefined || reference === null) {
      return undefined;
    }

    const subscriptionId = typeof reference === 'string'
      ? reference
      : (reference as { id?: unknown }).id;

    if (typeof subscriptionId !== 'string' || subscriptionId.length === 0) {
      logger.warn({
        ...logContext,
        referenceType: typeof reference,
      }, 'Stripe subscription reference is not a usable id');
      return undefined;
    }

    return subscriptionId;
  }

  /**
   * Resolve the current billing period of a subscription
   *
   * Stripe moved `current_period_start` / `current_period_end` from the
   * subscription to its items in the Basil API. The legacy top-level fields
   * remain a fallback for webhook payloads serialized with an older API
   * version (see extractInvoiceSubscriptionId).
   *
   * Both bounds are taken from a single shape. Item-level and
   * subscription-level anchors are not guaranteed to describe the same
   * window, and the end bound drives access expiry, so a period spliced from
   * two shapes could grant entitlement beyond what was paid for.
   *
   * @param subscription - Stripe subscription object
   * @returns Billing period, or null when neither shape carries a whole one
   * @private
   */
  private extractBillingPeriod(subscription: Stripe.Subscription): BillingPeriod | null {
    const item = subscription.items?.data?.[0];
    const legacy = subscription as unknown as {
      current_period_start?: number;
      current_period_end?: number;
    };

    return this.toBillingPeriod(item?.current_period_start, item?.current_period_end)
      ?? this.toBillingPeriod(legacy.current_period_start, legacy.current_period_end);
  }

  /**
   * Resolve the instant a subscription's scheduled cancellation takes effect
   *
   * Stripe keeps a period-end cancellation entirely out of `status`: the
   * subscription reports "active" — correctly, it is paid through the period —
   * and records the cancellation in `cancel_at_period_end` and `cancel_at`.
   * Reading status alone therefore cannot see a pending cancellation at all,
   * which is exactly how one used to vanish on the way into Pavillion.
   *
   * `cancel_at` is preferred over deriving the boundary from
   * `cancel_at_period_end` plus the period end, because Stripe also supports
   * cancelling at an arbitrary future date, and in both cases `cancel_at` is
   * the instant Stripe will actually act on. `canceled_at` is deliberately not
   * consulted: it records when the cancellation was *requested*, which for a
   * period-end cancellation is already in the past.
   *
   * Three outcomes, because downstream `null` is not a neutral value — it is an
   * instruction to clear a stored cancellation, which is how a customer
   * resuming their plan in the billing portal reaches us:
   *
   *  - a Date — Stripe reports a scheduled cancellation.
   *  - `null`  — Stripe explicitly reports none. Clears any stored boundary.
   *  - `undefined` — the field is missing or is not a usable timestamp. Read
   *    as "this payload says nothing", so the stored boundary is left alone.
   *    Collapsing an unreadable value into `null` would let one malformed
   *    payload silently un-cancel a plan, which is the one direction that
   *    grants access nobody is paying for.
   *
   * @param subscription - Stripe subscription object
   * @param logContext - Diagnostic markers identifying the calling context
   * @returns The scheduled cancellation instant, null if none, undefined if unreadable
   * @private
   */
  private extractCancelAt(
    subscription: Stripe.Subscription,
    logContext: Record<string, unknown>,
  ): Date | null | undefined {
    const cancelAt = subscription.cancel_at;

    if (cancelAt === null) {
      return null;
    }

    if (typeof cancelAt !== 'number' || !Number.isFinite(cancelAt)) {
      logger.warn({
        ...logContext,
        subscriptionId: subscription.id,
        cancelAtType: cancelAt === undefined ? 'undefined' : typeof cancelAt,
      }, 'Stripe subscription carries no usable cancel_at; leaving the stored cancellation boundary unchanged');
      return undefined;
    }

    return new Date(cancelAt * 1000);
  }

  /**
   * Build a billing period from a pair of Stripe epoch-second timestamps
   *
   * Rejects anything that is not a finite number, so a malformed bound
   * becomes an absent period rather than an invalid Date.
   *
   * @param start - Period start in epoch seconds
   * @param end - Period end in epoch seconds
   * @returns Billing period, or null if either bound is unusable
   * @private
   */
  private toBillingPeriod(start: number | undefined, end: number | undefined): BillingPeriod | null {
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return null;
    }

    return {
      start: new Date((start as number) * 1000),
      end: new Date((end as number) * 1000),
    };
  }

  /**
   * Create a checkout session for Stripe embedded checkout
   *
   * Uses ui_mode: 'embedded_page' and mode: 'subscription'. For fixed pricing,
   * uses the provided priceId directly. For PWYC pricing, creates a price
   * on the fly using the provided amount.
   *
   * @param params - Checkout session parameters
   * @param options - Per-request options (idempotency key)
   * @returns Client secret and session ID
   */
  async createCheckoutSession(
    params: CreateCheckoutSessionParams,
    options?: ProviderRequestOptions,
  ): Promise<CheckoutSessionResult> {
    // Determine the price to use
    let priceId = params.priceId;

    if (!priceId && params.amount) {
      // PWYC: create a price on the fly
      priceId = await this.createPrice(params.amount, params.currency, params.interval, params.productName, options);
    }

    if (!priceId) {
      throw new Error('Either priceId or amount must be provided');
    }

    // Build metadata
    const metadata: Record<string, string> = {
      pavillion_account_id: params.accountId,
    };
    if (params.calendarIds && params.calendarIds.length > 0) {
      metadata.pavillion_calendar_ids = JSON.stringify(params.calendarIds);
    }

    // Build branding settings based on client color mode
    const brandingSettings: Stripe.Checkout.SessionCreateParams.BrandingSettings = {};
    if (params.colorMode === 'dark') {
      brandingSettings.background_color = '#1C1917'; // Stone 900
      brandingSettings.button_color = '#F97316'; // Orange 500
    }

    // Build return URL with session ID placeholder for redirect-based payments.
    // Stripe substitutes only the literal {CHECKOUT_SESSION_ID} template, and
    // URLSearchParams would percent-encode its braces, so the template is
    // appended as text once the rest of the URL is built.
    const returnUrl = new URL(params.returnUrl);
    returnUrl.searchParams.delete('session_id');
    const fragment = returnUrl.hash;
    returnUrl.hash = '';
    const separator = returnUrl.search ? '&' : '?';
    const returnUrlWithSession = `${returnUrl.toString()}${separator}session_id={CHECKOUT_SESSION_ID}${fragment}`;

    // Create the embedded checkout session
    const session = await this.stripe.checkout.sessions.create({
      ui_mode: 'embedded_page',
      mode: 'subscription',
      redirect_on_completion: 'if_required',
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      metadata,
      return_url: returnUrlWithSession,
      ...(Object.keys(brandingSettings).length > 0 && { branding_settings: brandingSettings }),
    }, this.requestOptions(options, 'checkout-session'));

    return {
      clientSecret: session.client_secret as string,
      sessionId: session.id,
    };
  }

  /**
   * Retrieve the status of a checkout session
   *
   * @param sessionId - The checkout session ID
   * @returns Current status, subscription/customer IDs, and metadata
   */
  async getCheckoutSessionStatus(sessionId: string): Promise<CheckoutSessionStatus> {
    const session = await this.stripe.checkout.sessions.retrieve(sessionId);

    return {
      status: session.status as 'complete' | 'open' | 'expired',
      subscriptionId: this.resolveSubscriptionReference(session.subscription, { sessionId }),
      customerId: session.customer as string | undefined,
      metadata: {
        accountId: session.metadata?.pavillion_account_id || '',
        calendarIds: session.metadata?.pavillion_calendar_ids,
      },
    };
  }

  /**
   * Create a recurring price in Stripe
   *
   * Converts millicents to Stripe's cents-based amount.
   *
   * @param amount - Amount in millicents
   * @param currency - ISO 4217 currency code
   * @param interval - Billing interval ('month' or 'year')
   * @param productName - Product name shown to the payer
   * @param options - Per-request options (idempotency key)
   * @returns Stripe Price ID
   */
  async createPrice(
    amount: number,
    currency: string,
    interval: 'month' | 'year',
    productName: string,
    options?: ProviderRequestOptions,
  ): Promise<string> {
    const price = await this.stripe.prices.create({
      unit_amount: Math.round(amount / 1000), // Convert millicents to cents
      currency: currency.toLowerCase(),
      recurring: {
        interval,
      },
      product_data: {
        name: productName,
      },
    }, this.requestOptions(options, 'price'));

    return price.id;
  }

  /**
   * Convert Stripe subscription to ProviderSubscription format
   *
   * @param subscription - Stripe subscription object
   * @returns Standardized subscription data
   * @throws Error if the subscription carries no billing period
   * @private
   */
  private convertStripeSubscription(subscription: Stripe.Subscription): ProviderSubscription {
    // Get amount from first subscription item
    const amount = subscription.items.data[0]?.price?.unit_amount || 0;

    const period = this.extractBillingPeriod(subscription);
    if (!period) {
      // A period is required by ProviderSubscription; persisting an invalid
      // date would silently corrupt the local funding plan instead.
      throw new Error(`Stripe subscription ${subscription.id} has no billing period`);
    }

    return {
      providerSubscriptionId: subscription.id,
      providerCustomerId: subscription.customer as string,
      // ProviderSubscription.status is not optional — this feeds the status a
      // brand-new local plan is created with, and there is no prior value to
      // leave alone. An unrecognised Stripe status therefore falls back to
      // `past_due`: it is not terminal, so a plan created during a status we
      // do not yet understand can still recover when the next event names one
      // we do, and it grants access only through the dunning grace period.
      status: this.mapStripeStatus(subscription.status) ?? 'past_due',
      currentPeriodStart: period.start,
      currentPeriodEnd: period.end,
      amount: amount * 1000, // Convert cents to millicents
      currency: subscription.items.data[0]?.price?.currency?.toUpperCase() || 'USD',
      interval: this.trustedPlanInterval(subscription),
      cancelAt: this.extractCancelAt(subscription, { source: 'subscription.retrieve' }),
    };
  }

  /**
   * The subscription's interval, only when its amount is the plan's total
   * for one cycle of that interval
   *
   * Pavillion creates one item, quantity 1, billed every month or every year.
   * Anything else (several items, a quantity above one, every three months)
   * means the first item's unit amount is not the plan total, so no interval
   * is reported and the service leaves the plan's terms alone.
   *
   * @param subscription - Stripe subscription object
   * @returns 'month' or 'year', or undefined when the terms are not trustworthy
   * @private
   */
  private trustedPlanInterval(subscription: Stripe.Subscription): 'month' | 'year' | undefined {
    const items = subscription.items.data;
    if (items.length !== 1 || items[0].quantity !== 1 || items[0].price?.recurring?.interval_count !== 1) {
      return undefined;
    }
    return this.toPlanInterval(items[0].price.recurring.interval);
  }

  /**
   * Narrow a Stripe price interval to the two Pavillion bills on
   *
   * @param interval - Stripe recurring interval
   * @returns 'month' or 'year', or undefined for anything else
   * @private
   */
  private toPlanInterval(interval: unknown): 'month' | 'year' | undefined {
    return interval === 'month' || interval === 'year' ? interval : undefined;
  }

  /**
   * Map Stripe subscription status to our internal status
   *
   * `'cancelled'` is terminal downstream: FundingService refuses to move a plan
   * out of it, and reaching it closes the plan's calendar allocations. So only
   * the two Stripe statuses that genuinely mean "this subscription is over"
   * may produce it — `canceled` and `incomplete_expired`. Everything else has
   * to stay recoverable.
   *
   * `incomplete` in particular must not: it means the first payment has not
   * confirmed yet, which is the ordinary state of an SCA or async-payment
   * checkout. The session-return path creates the local plan as soon as the
   * session reads `complete`, which can precede the subscription leaving
   * `incomplete`, so mapping it to `cancelled` would kill a plan the customer
   * is in the middle of paying for and leave no way back. `past_due` says the
   * same thing — payment outstanding — without being terminal, and the dunning
   * job already understands it. It does grant the plan's calendars coverage
   * through the instance grace period (DEC-022); for `incomplete` that window
   * is normally cut short by Stripe expiring the subscription to
   * `incomplete_expired` (→ `cancelled`) within a day.
   *
   * `unpaid` and `paused` map to `suspended`, but Pavillion also suspends on
   * its own once the grace period runs out while Stripe still says `past_due`.
   * FundingService therefore holds a suspended plan against a later `past_due`
   * report; only `active` or `cancelled` lifts a suspension.
   *
   * An unrecognised status returns undefined rather than guessing. Stripe adds
   * statuses; a `default:` that fed the terminal state would let a future one
   * silently destroy paid plans. Undefined means "this payload carries no
   * status I understand", and every consumer leaves the stored status alone.
   *
   * @param stripeStatus - Stripe subscription status
   * @returns Internal subscription status, or undefined if unrecognised
   * @private
   */
  private mapStripeStatus(
    stripeStatus: Stripe.Subscription.Status,
  ): 'active' | 'past_due' | 'suspended' | 'cancelled' | undefined {
    switch (stripeStatus) {
      case 'active':
      case 'trialing':
        return 'active';
      case 'past_due':
      case 'incomplete':
        return 'past_due';
      case 'unpaid':
      case 'paused':
        return 'suspended';
      case 'canceled':
      case 'incomplete_expired':
        return 'cancelled';
      default:
        logger.warn({
          providerType: this.providerType,
          stripeStatus,
        }, 'Unrecognised Stripe subscription status; leaving the local funding plan status unchanged');
        return undefined;
    }
  }
}
