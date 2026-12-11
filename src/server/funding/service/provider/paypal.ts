import {
  PaymentProviderAdapter,
  CreateCheckoutSessionParams,
  CheckoutSessionResult,
  CheckoutSessionStatus,
  ProviderSubscription,
  ProviderCredentials,
  WebhookEvent,
} from './adapter';
import { ProviderType } from '@/common/model/funding-plan';
import { Client as PayPalClient, Environment as PayPalEnvironment } from '@paypal/paypal-server-sdk';

/**
 * PayPal payment provider adapter
 *
 * Implements the PaymentProviderAdapter interface using PayPal SDK.
 * Handles subscription management, webhook verification, and billing portal.
 */
export class PayPalAdapter implements PaymentProviderAdapter {
  readonly providerType: ProviderType = 'paypal';
  private client: PayPalClient;
  private webhookSecret: string;
  private credentials: ProviderCredentials;

  /**
   * Initialize PayPal adapter with credentials
   *
   * @param credentials - Provider credentials containing clientId and secret
   * @param webhookSecret - Webhook signature verification secret
   */
  constructor(credentials: ProviderCredentials, webhookSecret: string) {
    const clientId = credentials.clientId as string;
    const secret = credentials.secret as string;
    const mode = (credentials.mode as string) || 'sandbox'; // 'sandbox' or 'live'

    if (!clientId || !secret) {
      throw new Error('PayPal client ID and secret are required');
    }

    // Initialize PayPal client
    this.client = new PayPalClient({
      clientCredentialsAuthCredentials: {
        oAuthClientId: clientId,
        oAuthClientSecret: secret,
      },
      environment: mode === 'live' ? PayPalEnvironment.Production : PayPalEnvironment.Sandbox,
    });

    this.webhookSecret = webhookSecret;
    this.credentials = credentials;
  }

  /**
   * Validate provider credentials format
   *
   * @param credentials - Provider credentials to validate
   * @returns True if credentials are valid format
   */
  async validateCredentials(credentials: ProviderCredentials): Promise<boolean> {
    // Check that required fields exist
    if (!credentials.clientId || !credentials.secret) {
      return false;
    }

    // Optionally, could make a test API call to verify credentials work
    // For now, just check format
    return true;
  }

  /**
   * Cancel an existing subscription
   *
   * @param subscriptionId - Provider's subscription ID
   * @param immediate - If true, cancel immediately; otherwise at period end (PayPal only supports immediate)
   */
  async cancelSubscription(subscriptionId: string, _immediate: boolean): Promise<void> {
    // Note: PayPal doesn't have native "cancel at period end" functionality
    // We'll cancel immediately and the service layer should handle the timing
    await (this.client as any).subscriptions.subscriptionsCancel({
      subscriptionId,
      body: {
        reason: 'User requested cancellation',
      },
    });
  }

  /**
   * PayPal cancels immediately (see cancelSubscription), so there is never a
   * pending cancellation to withdraw.
   *
   * @param _subscriptionId - Provider's subscription ID
   */
  async resumeSubscription(_subscriptionId: string): Promise<void> {
    throw new Error('PayPal subscriptions cannot be resumed once cancelled');
  }

  /**
   * Refund a subscription's first payment
   *
   * Not implemented: PayPal is inert in v1 (DEC-007).
   *
   * @param _subscriptionId - Provider's subscription ID
   * @throws Error always
   */
  async refundSubscriptionFirstPayment(_subscriptionId: string): Promise<void> {
    throw new Error('refundSubscriptionFirstPayment is not implemented for PayPal');
  }

  /**
   * PayPal does not support in-place subscription amount updates
   *
   * @returns False
   */
  supportsAmountUpdates(): boolean {
    return false;
  }

  /**
   * Update the amount on an existing subscription
   *
   * PayPal does not support in-place subscription amount updates.
   * This operation requires cancelling and recreating the subscription.
   *
   * @param providerSubscriptionId - Provider's subscription ID
   * @param newAmount - New subscription amount in millicents
   * @param currency - ISO 4217 currency code
   * @throws Error always, as PayPal does not support this operation
   */
  async updateSubscriptionAmount(
    _providerSubscriptionId: string,
    _newAmount: number,
    _currency: string,
    _productName: string,
  ): Promise<void> {
    throw new Error('updateSubscriptionAmount is not implemented for PayPal');
  }

  /**
   * Retrieve current subscription status from provider
   *
   * @param subscriptionId - Provider's subscription ID
   * @returns Current subscription data
   */
  async getSubscription(subscriptionId: string): Promise<ProviderSubscription> {
    const response = await (this.client as any).subscriptions.subscriptionsGet({
      subscriptionId,
    });

    if (!response.result) {
      throw new Error('Failed to retrieve PayPal subscription');
    }

    return this.convertPayPalSubscription(response.result);
  }

  /**
   * Get URL to PayPal's subscription management page
   *
   * @param customerId - Provider's customer ID (not used for PayPal)
   * @param returnUrl - URL to return to after management
   * @returns Management portal URL
   */
  async getBillingPortalUrl(_customerId: string, _returnUrl: string): Promise<string> {
    // PayPal doesn't have a dedicated billing portal like Stripe
    // Direct users to their PayPal account subscription management
    const mode = (this.credentials.mode as string) || 'sandbox';
    const baseUrl = mode === 'live' ? 'https://www.paypal.com' : 'https://www.sandbox.paypal.com';

    return `${baseUrl}/myaccount/autopay`;
  }

  /**
   * Verify webhook signature from PayPal
   *
   * PayPal webhook verification requires an async API call to PayPal's
   * /v1/notifications/verify-webhook-signature endpoint, which is incompatible
   * with the current synchronous adapter interface. Until the interface is made
   * async and a PayPal webhook route is implemented, all PayPal webhooks are
   * rejected to prevent processing unverified payloads.
   *
   * @param payload - Raw webhook payload (string)
   * @param signature - Signature header from webhook request
   * @returns Always false — PayPal webhook verification is not yet implemented
   */
  verifyWebhookSignature(_payload: string, _signature: string): boolean {
    // PayPal webhook verification requires calling PayPal's API:
    //   POST /v1/notifications/verify-webhook-signature
    // with transmission_id, transmission_time, cert_url, auth_algo,
    // transmission_sig, and webhook_id. This is inherently async.
    //
    // The adapter interface must be made async before this can be implemented.
    // Until then, reject all PayPal webhooks to avoid processing unverified data.
    return false;
  }

  /**
   * Parse webhook event from PayPal
   *
   * @param payload - Raw webhook payload (already verified)
   * @returns Parsed webhook event data
   */
  parseWebhookEvent(payload: string): WebhookEvent {
    const event = JSON.parse(payload);

    // Extract common event data
    const webhookEvent: WebhookEvent = {
      eventId: event.id || '',
      eventType: event.event_type || '',
      rawPayload: event,
    };

    // Parse event-specific data
    const resource = event.resource;

    switch (event.event_type) {
      case 'PAYMENT.SALE.COMPLETED': {
        webhookEvent.subscriptionId = resource.billing_agreement_id;
        webhookEvent.status = 'active';
        break;
      }

      case 'BILLING.SUBSCRIPTION.ACTIVATED': {
        webhookEvent.subscriptionId = resource.id;
        webhookEvent.status = 'active';
        if (resource.billing_info) {
          webhookEvent.currentPeriodStart = new Date(resource.start_time);
          webhookEvent.currentPeriodEnd = new Date(resource.billing_info.next_billing_time);
        }
        break;
      }

      case 'BILLING.SUBSCRIPTION.CANCELLED': {
        webhookEvent.subscriptionId = resource.id;
        webhookEvent.status = 'cancelled';
        break;
      }

      case 'BILLING.SUBSCRIPTION.SUSPENDED': {
        webhookEvent.subscriptionId = resource.id;
        webhookEvent.status = 'suspended';
        break;
      }

      case 'BILLING.SUBSCRIPTION.PAYMENT.FAILED': {
        webhookEvent.subscriptionId = resource.id;
        webhookEvent.status = 'past_due';
        break;
      }
    }

    return webhookEvent;
  }

  /**
   * Create a checkout session for PayPal
   *
   * PayPal does not support embedded checkout sessions in the same way as Stripe.
   * This is a stub that throws an error.
   *
   * @param params - Checkout session parameters
   * @throws Error always, as PayPal does not support embedded checkout sessions
   */
  async createCheckoutSession(_params: CreateCheckoutSessionParams): Promise<CheckoutSessionResult> {
    throw new Error('createCheckoutSession is not implemented for PayPal');
  }

  /**
   * Get checkout session status for PayPal
   *
   * PayPal does not support checkout sessions.
   * This is a stub that throws an error.
   *
   * @param sessionId - The checkout session ID
   * @throws Error always, as PayPal does not support checkout sessions
   */
  async getCheckoutSessionStatus(_sessionId: string): Promise<CheckoutSessionStatus> {
    throw new Error('getCheckoutSessionStatus is not implemented for PayPal');
  }

  /**
   * Create a recurring price for PayPal
   *
   * PayPal does not support standalone price creation.
   * This is a stub that throws an error.
   *
   * @param amount - Amount in millicents
   * @param currency - ISO 4217 currency code
   * @param interval - Billing interval
   * @throws Error always, as PayPal uses billing plans instead
   */
  async createPrice(_amount: number, _currency: string, _interval: 'month' | 'year', _productName: string): Promise<string> {
    throw new Error('createPrice is not implemented for PayPal');
  }

  /**
   * Convert PayPal subscription to ProviderSubscription format
   *
   * @param subscription - PayPal subscription object
   * @returns Standardized subscription data
   * @private
   */
  private convertPayPalSubscription(subscription: any): ProviderSubscription {
    // Extract billing info
    const billingInfo = subscription.billing_info || {};

    // Get amount from billing cycles (simplified)
    const amount = 0; // Would need to fetch from plan details in production

    return {
      providerSubscriptionId: subscription.id,
      providerCustomerId: subscription.subscriber?.email_address || '',
      status: this.mapPayPalStatus(subscription.status),
      currentPeriodStart: new Date(subscription.start_time || Date.now()),
      currentPeriodEnd: new Date(billingInfo.next_billing_time || Date.now()),
      amount: amount, // Would be populated from plan details
      currency: 'USD', // Would be populated from plan details
    };
  }

  /**
   * Map PayPal subscription status to our internal status
   *
   * @param paypalStatus - PayPal subscription status
   * @returns Internal subscription status
   * @private
   */
  private mapPayPalStatus(
    paypalStatus: string,
  ): 'active' | 'past_due' | 'suspended' | 'cancelled' {
    switch (paypalStatus?.toUpperCase()) {
      case 'ACTIVE':
      case 'APPROVAL_PENDING':
      case 'APPROVED':
        return 'active';
      case 'SUSPENDED':
        return 'suspended';
      case 'CANCELLED':
      case 'EXPIRED':
        return 'cancelled';
      default:
        return 'cancelled';
    }
  }
}
