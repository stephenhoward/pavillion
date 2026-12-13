---
description: Set up Stripe so calendar owners can support your instance with voluntary funding plans — keys, CSP, webhooks, and testing the flow.
---

# Setting up funding plans

> Status: placeholder. This guide will be written before launch.

Pavillion supports voluntary funding plans — recurring contributions from the calendar owners on your instance that help you keep it online, closer to public radio than to a paywall. The plumbing for this is Stripe. As the instance administrator, you're the merchant of record: you create the Stripe account, get the keys into config, and the contributions support your operating costs. How to talk to your community about it is its own guide: [asking your community for money](./asking-your-community-for-money).

## Planned scope

- Creating a Stripe account for your instance — you, the admin, are the merchant of record. This is not Stripe Connect; calendar owners don't onboard into Stripe individually
- The keys you need: publishable key, secret key, webhook signing secret. Where each goes in config, how to rotate them ([secret rotation](./secret-rotation))
- CSP changes for the Stripe embedded checkout iframe — what loads from where, what to allow
- Webhook configuration on the Stripe side — the endpoint, the events to listen for, how to verify Pavillion is receiving them. The destination must send `checkout.session.completed`, `invoice.paid`, `invoice.payment_succeeded`, `invoice.payment_failed`, `customer.subscription.updated` and `customer.subscription.deleted`; Stripe's preset event groups do not cover them all. Without them checkout still works, but plans never renew, lapse or end — the admin funding page warns when they are missing
- The billing portal — Pavillion creates its own portal configuration in your Stripe account and opens every portal session on it, so the portal settings in your Stripe Dashboard don't apply to owners who open the portal from Pavillion. Owners can cancel at the end of the billing period, update their card, see invoices and edit their billing details; they can't switch plans there, so don't try to turn plan switching on. A restricted key needs the Customer portal permission set to write. Without it, owners can't open the billing portal at all
- Duplicate checkouts — if someone completes a checkout when their account already has a funding plan that hasn't ended, Pavillion cancels the new subscription in Stripe and keeps the existing plan. It doesn't refund the duplicate's payment. The money stays in your Stripe account until you refund it by hand
  - To find a duplicate, search the app's log (`docker compose logs app`) for `Cancelled a duplicate checkout for an account that already holds a funding plan; refund its first payment by hand`. The same line carries `subscriptionId`, the duplicate's subscription in Stripe, and `keptPlanId`, Pavillion's own ID for the plan it kept. In the Stripe Dashboard, that subscription is cancelled, with a paid invoice and no refund. The metadata on the Checkout Session that created it names the Pavillion account, as `pavillion_account_id`; the subscription itself doesn't carry it
  - Refund that invoice's payment from the Stripe Dashboard. Pavillion doesn't email the account holder about the duplicate, so you may want to tell them it was cancelled and refunded
- Testing the funding flow before announcing it: Stripe's test mode, the test card numbers, what a successful contribution looks like in the database and in Stripe
- The vocabulary, explained once so you can explain it later: a funding plan supports the instance — the money never goes to a calendar, and calendars are "covered by" a plan, not funded by anyone. "Subscription" is the word for the payment mechanics (renewal, billing, cancellation), which is also what Stripe's dashboard calls it
- The "what about VAT, taxes, 1099s, donations vs. revenue" question — out of scope for this guide, but pointers to where to start
