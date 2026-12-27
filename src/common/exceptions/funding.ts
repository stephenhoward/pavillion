import { ValidationError } from '@/common/exceptions/base';

export class InvalidBillingCycleError extends ValidationError {
  constructor(message?: string) {
    super(message || 'Invalid billing cycle. Must be "monthly" or "yearly"');
    this.name = 'InvalidBillingCycleError';
  }
}

export class InvalidProviderTypeError extends ValidationError {
  constructor(message?: string) {
    super(message || 'Invalid provider type. Must be "stripe" or "paypal"');
    this.name = 'InvalidProviderTypeError';
  }
}

export class InvalidAmountError extends ValidationError {
  constructor(message?: string) {
    super(message || 'Invalid amount. Must be a non-negative number');
    this.name = 'InvalidAmountError';
  }
}

export class MissingRequiredFieldError extends ValidationError {
  constructor(fieldName: string) {
    super(`Missing required field: ${fieldName}`);
    this.name = 'MissingRequiredFieldError';
  }
}

export class InvalidCurrencyError extends ValidationError {
  constructor(message?: string) {
    super(message || 'Invalid currency. Must be a 3-letter ISO 4217 code');
    this.name = 'InvalidCurrencyError';
  }
}

export class InvalidCredentialsError extends ValidationError {
  constructor(message?: string) {
    super(message || 'Invalid credentials provided');
    this.name = 'InvalidCredentialsError';
  }
}

export class InvalidEnvironmentError extends ValidationError {
  constructor(message?: string) {
    super(message || 'Invalid environment. Must be "sandbox" or "production"');
    this.name = 'InvalidEnvironmentError';
  }
}

export class AccountNotFoundError extends Error {
  constructor(accountId: string) {
    super(`Account not found: ${accountId}`);
    this.name = 'AccountNotFoundError';
    Object.setPrototypeOf(this, AccountNotFoundError.prototype);
  }
}

export class DuplicateGrantError extends Error {
  constructor(calendarId: string) {
    super(`An active grant already exists for calendar: ${calendarId}`);
    this.name = 'DuplicateGrantError';
    Object.setPrototypeOf(this, DuplicateGrantError.prototype);
  }
}

export class GrantNotFoundError extends Error {
  constructor(grantId: string) {
    super(`Grant not found: ${grantId}`);
    this.name = 'GrantNotFoundError';
    Object.setPrototypeOf(this, GrantNotFoundError.prototype);
  }
}

export class FundingPlanNotFoundError extends Error {
  constructor(fundingPlanId: string) {
    super(`Funding plan not found: ${fundingPlanId}`);
    this.name = 'FundingPlanNotFoundError';
    Object.setPrototypeOf(this, FundingPlanNotFoundError.prototype);
  }
}

export class CalendarFundingPlanNotFoundError extends Error {
  constructor(fundingPlanId: string, calendarId: string) {
    super(`No active calendar funding plan found for funding plan ${fundingPlanId} and calendar ${calendarId}`);
    this.name = 'CalendarFundingPlanNotFoundError';
    Object.setPrototypeOf(this, CalendarFundingPlanNotFoundError.prototype);
  }
}

export class DuplicateCalendarFundingPlanError extends Error {
  constructor(fundingPlanId: string, calendarId: string) {
    super(`An active calendar funding plan already exists for funding plan ${fundingPlanId} and calendar ${calendarId}`);
    this.name = 'DuplicateCalendarFundingPlanError';
    Object.setPrototypeOf(this, DuplicateCalendarFundingPlanError.prototype);
  }
}

/**
 * Thrown when a calendar is covered by a funding plan another account holds.
 * Takes no arguments so the message cannot identify that plan or its holder:
 * payment state is disclosed only to the plan-holding account (DEC-022).
 */
export class CalendarCoveredByAnotherPlanError extends Error {
  constructor() {
    super('Calendar is already covered by another funding plan');
    this.name = 'CalendarCoveredByAnotherPlanError';
    Object.setPrototypeOf(this, CalendarCoveredByAnotherPlanError.prototype);
  }
}

export class ActiveFundingPlanExistsError extends Error {
  constructor(accountId: string) {
    super(`Account ${accountId} already has an active funding plan`);
    this.name = 'ActiveFundingPlanExistsError';
    Object.setPrototypeOf(this, ActiveFundingPlanExistsError.prototype);
  }
}

/**
 * Thrown when a funding plan has no pending cancellation that can still be
 * reversed: none was scheduled, the plan has already ended, or the boundary
 * it was cancelling at has passed. A plan that has ended is replaced by a
 * fresh checkout, never revived.
 */
export class FundingPlanNotResumableError extends Error {
  constructor(fundingPlanId: string) {
    super(`Funding plan ${fundingPlanId} has no pending cancellation to resume`);
    this.name = 'FundingPlanNotResumableError';
    Object.setPrototypeOf(this, FundingPlanNotResumableError.prototype);
  }
}

export class ProviderNotConfiguredError extends Error {
  constructor(message?: string) {
    super(message || 'No Stripe provider configured or enabled');
    this.name = 'ProviderNotConfiguredError';
    Object.setPrototypeOf(this, ProviderNotConfiguredError.prototype);
  }
}

export class InvalidSessionIdError extends ValidationError {
  constructor(message?: string) {
    super(message || 'Invalid session ID format');
    this.name = 'InvalidSessionIdError';
    Object.setPrototypeOf(this, InvalidSessionIdError.prototype);
  }
}

/**
 * Thrown when a funding gate cannot establish its answer: either the instance
 * funding settings could not be read, so we cannot say whether the instance
 * charges for anything at all, or a source of cover (the owner's admin role, a
 * complimentary grant, a funding plan) could not be read and no other source
 * allows, so we cannot say whether the calendar is covered.
 *
 * Unlike a `false` from checkFundingAccess, this denial does NOT mean "this
 * calendar is not covered". It is our outage, not the caller's unpaid bill, and
 * it must reach the client as a server error. Answering it with 402 /
 * SubscriptionRequiredError would tell a covered calendar's owner, or an
 * operator whose instance never enabled funding, that they owe money to fix our
 * database problem — the failure mode DEC-001 is most pointed about avoiding.
 *
 * The throw is still fail-closed: it denies access, it just refuses to blame
 * the caller for the denial. A consumer that wants to degrade some other way
 * can catch it.
 */
export class FundingAccessIndeterminateError extends Error {
  constructor(message?: string) {
    super(message || 'Funding access could not be determined');
    this.name = 'FundingAccessIndeterminateError';
    Object.setPrototypeOf(this, FundingAccessIndeterminateError.prototype);
  }
}

export class WebhookSignatureError extends Error {
  constructor(message?: string) {
    super(message || 'Webhook signature verification failed');
    this.name = 'WebhookSignatureError';
    Object.setPrototypeOf(this, WebhookSignatureError.prototype);
  }
}
