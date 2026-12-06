import { ProviderType } from '@/common/model/funding-plan';

/**
 * Parameters for creating a checkout session
 */
export interface CreateCheckoutSessionParams {
  priceId?: string; // Pre-created price ID for fixed pricing
  amount?: number; // Amount in millicents for PWYC pricing
  currency: string; // ISO 4217 currency code
  interval: 'month' | 'year';
  accountId: string;
  calendarIds?: string[];
  returnUrl: string;
  colorMode?: 'light' | 'dark'; // Client theme for checkout branding
  productName: string; // Name shown to the payer on checkout, receipts and the portal
}

/**
 * Per-request options for mutating provider calls
 *
 * `idempotencyKey` identifies one logical operation so a provider can
 * de-duplicate a replay of it. The service generates the key once per
 * logical operation (a stable operation name, the local entity id, and a
 * nonce minted for that attempt) and threads it through; an adapter that
 * makes several mutating calls for one operation derives one sub-key per
 * call from it. Providers without idempotency support may ignore it.
 */
export interface ProviderRequestOptions {
  idempotencyKey?: string;
}

/**
 * Result of creating a checkout session
 */
export interface CheckoutSessionResult {
  clientSecret: string;
  sessionId: string;
}

/**
 * Status of a checkout session
 */
export interface CheckoutSessionStatus {
  status: 'complete' | 'open' | 'expired';
  subscriptionId?: string;
  customerId?: string;
  metadata: {
    accountId: string;
    calendarIds?: string;
  };
}

/**
 * Subscription data returned by provider
 */
export interface ProviderSubscription {
  providerSubscriptionId: string;
  providerCustomerId: string;
  status: 'active' | 'past_due' | 'suspended' | 'cancelled';
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  amount: number; // in millicents
  currency: string;
  /**
   * Billing interval of the subscription, set only when `amount` is
   * trustworthy as the plan's total for one billing cycle of that interval.
   *
   * Pavillion creates single-item, quantity-1 subscriptions billed every
   * month or every year. An adapter leaves this undefined for anything else
   * (several items, a quantity above one, an interval count above one, an
   * interval Pavillion never creates), and a consumer must not sync a plan's
   * billing terms from a subscription without it.
   */
  interval?: 'month' | 'year';
  /**
   * When a scheduled cancellation takes effect, or null if none is scheduled.
   *
   * Separate from `status` because a provider reports a subscription that is
   * cancelling at the period end as still active — which it is: it is paid
   * through that date. `status` alone therefore cannot distinguish "continuing"
   * from "ending on a known date", and reading it as if it could is what made
   * a period-end cancellation invisible to Pavillion.
   *
   * `undefined` means the provider payload carried nothing usable, which is not
   * the same as `null` ("no cancellation scheduled"); a consumer storing this
   * must not collapse the two.
   */
  cancelAt?: Date | null;
}

/**
 * A provider call failed in a way that may succeed if retried: the provider
 * was unreachable, rate limited the request, or answered with a server error.
 *
 * Adapters throw this so the service can tell a failure worth redelivering a
 * webhook for from one that will fail the same way every time (a malformed
 * subscription, a key that may not read it). Any other error from an adapter
 * is to be treated as permanent. The original error is kept as `cause`.
 */
export class ProviderTransientError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProviderTransientError';
  }
}

/**
 * Provider credentials stored in ProviderConfig
 */
export interface ProviderCredentials {
  [key: string]: string | boolean | undefined;
}

/**
 * Webhook event from provider
 */
export interface WebhookEvent {
  eventId: string;
  eventType: string;
  subscriptionId?: string;
  customerId?: string;
  status?: 'active' | 'past_due' | 'suspended' | 'cancelled';
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  /**
   * Billing interval of the subscription's price, as this event reports it.
   *
   * `undefined` means this event carries no price, and the plan's billing
   * cycle and amount are left alone. When set, `amount` and `currency` are set
   * from the same price. The service treats these as a trigger only: it
   * re-reads the subscription from the provider before writing anything.
   */
  interval?: 'month' | 'year';
  amount?: number; // in millicents
  currency?: string;
  /**
   * When a scheduled cancellation takes effect, as this event reports it.
   *
   * Three states, and consumers must keep them apart:
   *  - `undefined` — this event type carries no cancellation schedule at all
   *    (an invoice event, a checkout completion), or the field it should have
   *    carried was unreadable. Leave the stored value alone. Never widen this
   *    to `null`: that would let a malformed payload un-cancel a plan.
   *  - `null` — the subscription has no scheduled cancellation. A pending
   *    cancellation that the customer reversed in the billing portal arrives
   *    this way, so it must clear the stored value rather than be ignored.
   *  - a Date — the subscription ends then.
   */
  cancelAt?: Date | null;
  rawPayload: any; // Provider-specific event data
  /** Account ID from checkout session metadata (checkout.session.completed only) */
  accountId?: string;
  /** JSON string of calendar IDs from checkout session metadata (checkout.session.completed only) */
  calendarIds?: string;
}

/**
 * Abstract interface for payment provider adapters
 *
 * This interface defines the contract that all payment provider implementations
 * must follow. It supports credential configuration, subscription management,
 * checkout sessions, and webhook handling.
 *
 * Webhook registration for Stripe is managed manually by the instance
 * administrator via the Stripe dashboard. The admin enters the webhook signing
 * secret (whsec_) through the admin credential form.
 */
export interface PaymentProviderAdapter {
  /**
   * Provider type identifier
   */
  readonly providerType: ProviderType;

  /**
   * Validate provider credentials format
   *
   * @param credentials - Provider credentials to validate
   * @returns True if credentials are valid format, false otherwise
   */
  validateCredentials(credentials: ProviderCredentials): Promise<boolean>;

  /**
   * Cancel an existing subscription
   *
   * @param subscriptionId - Provider's subscription ID
   * @param immediate - If true, cancel immediately; otherwise at period end
   * @param options - Per-request options (idempotency key)
   */
  cancelSubscription(subscriptionId: string, immediate: boolean, options?: ProviderRequestOptions): Promise<void>;

  /**
   * Withdraw a scheduled period-end cancellation, so the subscription renews
   * as if it had never been cancelled
   *
   * @param subscriptionId - Provider's subscription ID
   * @param options - Per-request options (idempotency key)
   */
  resumeSubscription(subscriptionId: string, options?: ProviderRequestOptions): Promise<void>;

  /**
   * Refund whatever is still unrefunded of a subscription's first payment
   *
   * Finds the subscription's earliest paid invoice — never its latest
   * invoice, which a later invoice could have replaced — and refunds the
   * unrefunded remainder of that invoice's charge, never more than the
   * invoice's own paid amount. No paid invoice, a paid invoice that charged
   * nothing, or a charge already fully refunded, does nothing. An unpaid
   * invoice is left alone: the caller cancels the subscription, which then
   * never collects it.
   *
   * Throws when the first paid invoice charged a positive amount but no
   * refundable charge can be found for it (for example a payment recorded
   * outside the provider), so the caller learns the money was not returned.
   *
   * Safe to repeat: implementations make a second call for the same
   * subscription refund nothing further. Provider errors propagate.
   *
   * @param subscriptionId - Provider's subscription ID
   */
  refundSubscriptionFirstPayment(subscriptionId: string): Promise<void>;

  /**
   * Whether the provider supports in-place subscription amount updates
   *
   * Stripe supports updating amounts on existing subscriptions.
   * PayPal does not; subscriptions have fixed amounts set at creation.
   *
   * @returns True if updateSubscriptionAmount can be called
   */
  supportsAmountUpdates(): boolean;

  /**
   * Update the amount on an existing subscription
   *
   * @param providerSubscriptionId - Provider's subscription ID
   * @param newAmount - New subscription amount in millicents
   * @param currency - ISO 4217 currency code
   * @param productName - Product name shown to the payer
   * @param options - Per-request options (idempotency key)
   */
  updateSubscriptionAmount(
    providerSubscriptionId: string,
    newAmount: number,
    currency: string,
    productName: string,
    options?: ProviderRequestOptions,
  ): Promise<void>;

  /**
   * Retrieve current subscription status from provider
   *
   * @param subscriptionId - Provider's subscription ID
   * @returns Current subscription data
   */
  getSubscription(subscriptionId: string): Promise<ProviderSubscription>;

  /**
   * Get URL to provider's billing portal for customer self-service
   *
   * @param customerId - Provider's customer ID
   * @param returnUrl - URL to return to after portal session
   * @param options - Per-request options (idempotency key)
   * @returns Billing portal URL
   */
  getBillingPortalUrl(customerId: string, returnUrl: string, options?: ProviderRequestOptions): Promise<string>;

  /**
   * Verify webhook signature from provider
   *
   * @param payload - Raw webhook payload (string)
   * @param signature - Signature header from webhook request
   * @returns True if signature is valid, false otherwise
   */
  verifyWebhookSignature(payload: string, signature: string): boolean;

  /**
   * Parse webhook event from provider
   *
   * @param payload - Raw webhook payload (already verified)
   * @returns Parsed webhook event data
   */
  parseWebhookEvent(payload: string): WebhookEvent;

  /**
   * Create a checkout session for embedded payment UI
   *
   * For fixed pricing, pass priceId. For PWYC pricing, pass amount
   * which will be used to create a price on the fly.
   *
   * @param params - Checkout session parameters
   * @param options - Per-request options (idempotency key)
   * @returns Client secret and session ID for the embedded checkout
   */
  createCheckoutSession(
    params: CreateCheckoutSessionParams,
    options?: ProviderRequestOptions,
  ): Promise<CheckoutSessionResult>;

  /**
   * Retrieve the status of a checkout session
   *
   * @param sessionId - The checkout session ID
   * @returns Current status, subscription/customer IDs, and metadata
   */
  getCheckoutSessionStatus(sessionId: string): Promise<CheckoutSessionStatus>;

  /**
   * Create a recurring price with the provider
   *
   * @param amount - Amount in millicents
   * @param currency - ISO 4217 currency code
   * @param interval - Billing interval ('month' or 'year')
   * @param productName - Product name shown to the payer
   * @param options - Per-request options (idempotency key)
   * @returns Provider price ID
   */
  createPrice(
    amount: number,
    currency: string,
    interval: 'month' | 'year',
    productName: string,
    options?: ProviderRequestOptions,
  ): Promise<string>;
}
