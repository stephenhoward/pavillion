import { test, expect } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';
import { calendarLeaf, gotoSettings } from './helpers/settings-nav';
import { startTestServer, TestEnvironment } from './helpers/test-server';

/**
 * E2E Tests: Calendar Settings — Extended Features (Funding)
 *
 * The General page's Extended Features section appears only while the gate is
 * open. A closed gate is met where embedding is used, the Widget page:
 *   1. When the widget gate is shut, General shows nothing about funding.
 *   2. When the widget gate is shut, the Widget page shows the shared upsell.
 *   3. Acting on that upsell opens the FundingSheet overlay.
 *   4. When the gate is open, General shows the enabled badge with the disable
 *      option.
 *   5. When funding is not enabled on the instance, the gate is open and
 *      nothing is offered for sale.
 *   6. When the calendar is admin-exempt, shows the admin-exempt badge.
 *   7. When the funding state cannot be read, the section is absent entirely —
 *      neither an entitlement nor an upsell.
 *
 * All tests mock the funding API endpoints to control state without
 * requiring real payment provider configuration.
 *
 * The `features` key on the funding-summary mock is load-bearing: the section
 * reads its capability from there, never from `status`. A mock that omits it
 * leaves every gate `unknown` and the section renders nothing at all.
 *
 * Locators here are scoped to the open settings page's main landmark — see
 * `leafContent()` below.
 */

let env: TestEnvironment;

test.describe.configure({ mode: 'serial' });

/**
 * Mock funding API endpoints to simulate a specific funding state.
 */
async function mockFundingAPIs(page: import('@playwright/test').Page, options: {
  fundingPlansEnabled: boolean;
  fundingStatus: 'covered' | 'not_covered' | 'grant' | 'admin_exempt';
  /** The widget gate's answer. Independent of `fundingStatus` on purpose —
   *  the two can legitimately disagree, and only this one is an entitlement. */
  widgetEmbedding: boolean;
  /** Fail the funding-summary read, leaving the gate answer unknown. */
  fundingUnreadable?: boolean;
}) {
  // Mock funding plan status (the calendar has no plan)
  await page.route('**/api/funding/v1/status', async (route) => {
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'No funding plan found' }),
    });
  });

  // Mock funding plan options
  await page.route('**/api/funding/v1/options', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        enabled: options.fundingPlansEnabled,
        providers: options.fundingPlansEnabled
          ? [{ providerType: 'stripe', displayName: 'Stripe' }]
          : [],
        monthlyPrice: 500000,
        yearlyPrice: 5000000,
        currency: 'USD',
        payWhatYouCan: false,
        payWhatYouCanYearlyDiscount: 0,
      }),
    });
  });

  // Mock the funding summary for any calendar
  await page.route('**/api/funding/v1/calendars/*/funding', async (route) => {
    if (options.fundingUnreadable) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'funding state unreadable' }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: options.fundingStatus,
        currentPeriodEnd: null,
        accessExpiresAt: null,
        features: { widget_embedding: options.widgetEmbedding },
      }),
    });
  });
}

/**
 * The open settings page — General or Widget — the surface an assertion is
 * about.
 *
 * The funding upsell is one shared, self-gating card placed on the Widget page
 * only. Scoping keeps each assertion about the page it means.
 */
function leafContent(page: import('@playwright/test').Page) {
  return page.getByRole('main');
}

/**
 * Every upsell a user could actually see, anywhere on the page.
 *
 * The counterpart to scoping: scoping alone would let a real regression — two
 * upsells visible at once — pass unnoticed, so the denied-gate tests assert on
 * this as well.
 */
function visibleUpsells(page: import('@playwright/test').Page) {
  return page.locator('.funding-upsell:visible');
}

/**
 * Open the test calendar's General page.
 */
async function navigateToGeneralLeaf(page: import('@playwright/test').Page, baseURL: string) {
  await gotoSettings(page, baseURL, calendarLeaf('test_calendar', 'general'));
}

/**
 * Open the test calendar's Widget page.
 */
async function navigateToWidgetLeaf(page: import('@playwright/test').Page, baseURL: string) {
  await gotoSettings(page, baseURL, calendarLeaf('test_calendar', 'widget'));
}

test.describe('Calendar Settings — Extended Features (Funding)', () => {
  test.beforeAll(async () => {
    env = await startTestServer();
  });

  test.afterAll(async () => {
    await env.cleanup();
  });

  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, env.baseURL);
  });

  test('shows nothing about funding on General when the widget gate is shut', async ({ page }) => {
    await mockFundingAPIs(page, {
      fundingPlansEnabled: true,
      fundingStatus: 'not_covered',
      widgetEmbedding: false,
    });

    // Absence only means something once the gate has been read.
    const fundingRead = page.waitForResponse('**/api/funding/v1/calendars/*/funding');
    await navigateToGeneralLeaf(page, env.baseURL);
    await fundingRead;
    await expect(leafContent(page).locator('.settings-content')).toBeVisible({ timeout: 10000 });

    await expect(leafContent(page).getByRole('heading', { name: 'Extended Features' })).toHaveCount(0);
    await expect(page.locator('.funding-upsell')).toHaveCount(0);
    await expect(leafContent(page).locator('.setting-badge--enabled')).toHaveCount(0);
  });

  test('shows the funding upsell on the Widget page when the widget gate is shut', async ({ page }) => {
    await mockFundingAPIs(page, {
      fundingPlansEnabled: true,
      fundingStatus: 'not_covered',
      widgetEmbedding: false,
    });

    await navigateToWidgetLeaf(page, env.baseURL);

    const upsellAction = leafContent(page).locator('.funding-upsell__action');
    await expect(upsellAction).toBeVisible({ timeout: 10000 });

    // One offer is on screen, and it is this page's.
    await expect(visibleUpsells(page)).toHaveCount(1);
    await expect(leafContent(page).locator('.funding-upsell:visible')).toHaveCount(1);
  });

  test('acting on the Widget page upsell opens the funding sheet', async ({ page }) => {
    await mockFundingAPIs(page, {
      fundingPlansEnabled: true,
      fundingStatus: 'not_covered',
      widgetEmbedding: false,
    });

    await navigateToWidgetLeaf(page, env.baseURL);

    const upsellAction = leafContent(page).locator('.funding-upsell__action');
    await expect(upsellAction).toBeVisible({ timeout: 10000 });
    await expect(visibleUpsells(page)).toHaveCount(1);
    await upsellAction.click();

    // FundingSheet dialog should appear (Sheet component uses .sheet-dialog).
    // The card renders its sheet in place, so the Widget page's card is the
    // one that must have opened it.
    const fundingSheet = leafContent(page).locator('.sheet-dialog');
    await expect(fundingSheet).toBeVisible({ timeout: 10000 });
  });

  test('shows enabled badge when calendar is covered', async ({ page }) => {
    await mockFundingAPIs(page, {
      fundingPlansEnabled: true,
      fundingStatus: 'covered',
      widgetEmbedding: true,
    });

    await navigateToGeneralLeaf(page, env.baseURL);

    // Should show enabled badge
    const enabledBadge = leafContent(page).locator('.setting-badge--enabled');
    await expect(enabledBadge).toBeVisible({ timeout: 10000 });

    // Should show disable button — a plan is the one source with something to cancel
    const disableButton = leafContent(page).locator('.setting-disable-btn');
    await expect(disableButton).toBeVisible();

    // An open gate sells nothing anywhere on the page.
    await expect(page.locator('.funding-upsell')).toHaveCount(0);
  });

  test('sells nothing when funding is not enabled on the instance', async ({ page }) => {
    // Instance-autonomy invariant: a non-charging instance leaves every gate
    // open, so the section reports the features as available and offers no
    // upsell. No separate "funding disabled" flag is consulted.
    await mockFundingAPIs(page, {
      fundingPlansEnabled: false,
      fundingStatus: 'not_covered',
      widgetEmbedding: true,
    });

    await navigateToGeneralLeaf(page, env.baseURL);

    const enabledBadge = leafContent(page).locator('.setting-badge--enabled');
    await expect(enabledBadge).toBeVisible({ timeout: 10000 });

    // Deliberately page-wide: the claim is that nothing is offered for sale
    // anywhere on the page.
    await expect(page.locator('.funding-upsell')).toHaveCount(0);
  });

  test('shows admin-exempt badge for admin-exempt calendars', async ({ page }) => {
    await mockFundingAPIs(page, {
      fundingPlansEnabled: true,
      fundingStatus: 'admin_exempt',
      widgetEmbedding: true,
    });

    await navigateToGeneralLeaf(page, env.baseURL);

    // Should show enabled badge (admin-exempt uses same badge style)
    const enabledBadge = leafContent(page).locator('.setting-badge--enabled');
    await expect(enabledBadge).toBeVisible({ timeout: 10000 });

    await expect(page.locator('.funding-upsell')).toHaveCount(0);
  });

  test('shows neither entitlement nor upsell when the funding state is unreadable', async ({ page }) => {
    await mockFundingAPIs(page, {
      fundingPlansEnabled: true,
      fundingStatus: 'not_covered',
      widgetEmbedding: false,
      fundingUnreadable: true,
    });

    await navigateToGeneralLeaf(page, env.baseURL);

    const settingsContent = leafContent(page).locator('.settings-content');
    await expect(settingsContent).toBeVisible({ timeout: 10000 });

    // Page-wide again: an unreadable funding state must not produce an upsell on
    // any surface of the page.
    await expect(page.locator('.funding-upsell')).toHaveCount(0);
    await expect(leafContent(page).locator('.setting-badge--enabled')).toHaveCount(0);
  });
});
