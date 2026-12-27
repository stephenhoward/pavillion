import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { loginAsAdmin } from './helpers/auth';
import { PHONE, WCAG_TAGS } from './helpers/settings-nav';
import { startTestServer, TestEnvironment } from './helpers/test-server';

/**
 * E2E Tests: an owner cancels a whole event and restores it
 *
 * Keyboard only, at phone width. One logged-in page and one dated one-off
 * event are shared by two serial tests: the first leaves the event cancelled,
 * the second restores it.
 *
 * Runs in the Chromium project and, through its testMatch entry, the WebKit
 * (iPhone 13) project.
 */

test.use({ viewport: PHONE });
test.describe.configure({ mode: 'serial' });

const ADMIN_CALENDAR = 'test_calendar';
const EVENT_TITLE = `Whole Event Cancel E2E ${Date.now()}`;

/** Narrow phone width; also what a 640px window reflows to at 200% zoom. */
const NARROW = { width: 320, height: 640 };

/**
 * The key that moves focus to the next button. On macOS, WebKit's plain Tab
 * skips buttons, as Safari's does by default, and Option+Tab reaches them.
 */
const TAB = process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';

// A near-future date keeps the event inside the public view's default date
// window (today..today+14 in LOCAL time). Compute it in local time: a UTC
// slice lands one day ahead of local every evening.
const EVENT_DATE = ((): string => {
  const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
})();

let env: TestEnvironment;
let context: BrowserContext;
let page: Page;

/** The event's row in the owner's events list. */
function eventRow(): Locator {
  return page.locator('.event-item').filter({ hasText: EVENT_TITLE });
}

function cancelledPill(): Locator {
  return eventRow().getByTestId('event-cancelled-pill');
}

async function openEventsList(): Promise<void> {
  await page.goto(`${env.baseURL}/calendar/${ADMIN_CALENDAR}`);
  await expect(eventRow()).toBeVisible({ timeout: 15000 });
}

/** Create a one-off event on the admin's calendar, ending on the events list. */
async function createSingleEvent(): Promise<void> {
  await page.goto(`${env.baseURL}/event`);
  await page.waitForSelector('#event-form', { timeout: 10000 });

  await page.locator('#event-name-en').fill(EVENT_TITLE);
  await page.locator('.schedule-grid input[type="date"]').first().fill(EVENT_DATE);
  await page.locator('.schedule-grid input[type="time"]').first().fill('14:00');
  await page.locator('button.btn-save').click();

  await page.waitForURL(`**/calendar/${ADMIN_CALENDAR}`, { timeout: 15000 });
  await expect(eventRow()).toBeVisible({ timeout: 10000 });
}

/** Press Tab until `target` has focus. */
async function tabTo(target: Locator, maxPresses = 80): Promise<void> {
  await expect(target).toBeVisible();
  for (let i = 0; i < maxPresses; i++) {
    await page.keyboard.press(TAB);
    if (await target.evaluate(el => el === document.activeElement)) return;
  }
  throw new Error(`Tab did not reach the target in ${maxPresses} presses`);
}

/** Open the event's editor from the events list, by keyboard. */
async function openEditor(): Promise<void> {
  await openEventsList();
  await tabTo(eventRow().locator('.edit-btn'));
  await page.keyboard.press('Enter');
  await page.waitForSelector('#event-form', { timeout: 10000 });
}

test.describe('Whole-event cancellation', () => {
  test.beforeAll(async ({ browser }, testInfo) => {
    env = await startTestServer();
    // A context made by hand does not take the project's options, so the
    // device and this file's viewport are passed on.
    const { isMobile, hasTouch, userAgent, deviceScaleFactor } = testInfo.project.use;
    context = await browser.newContext({
      isMobile, hasTouch, userAgent, deviceScaleFactor, viewport: PHONE,
    });
    page = await context.newPage();
    await loginAsAdmin(page, env.baseURL);
    await createSingleEvent();
  });

  test.afterAll(async () => {
    await context?.close();
    await env?.cleanup();
  });

  test('the owner cancels the event from the editor and the events list marks it', async () => {
    await openEditor();
    const cancelButton = page.getByRole('button', { name: 'Cancel event' });
    await tabTo(cancelButton);
    await page.keyboard.press('Enter');

    const sheet = page.getByRole('dialog', { name: 'Cancel this event?' });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('heading')).toBeFocused();

    const results = await new AxeBuilder({ page })
      .include('dialog.sheet-dialog')
      .withTags(WCAG_TAGS)
      .analyze();
    expect(results.violations).toEqual([]);

    // Tab wraps from the last button to the first without leaving the sheet.
    const confirm = sheet.getByRole('button', { name: 'Cancel event' });
    const close = sheet.locator('.sheet-header button');
    await tabTo(confirm, 3);
    await page.keyboard.press(TAB);
    await expect(close).toBeFocused();

    await page.setViewportSize(NARROW);
    const overflow = await sheet.evaluate((dialog) => {
      const content = dialog.querySelector('.sheet-content')!;
      return {
        page: document.documentElement.scrollWidth - window.innerWidth,
        dialog: dialog.scrollWidth - dialog.clientWidth,
        content: content.scrollWidth - content.clientWidth,
      };
    });
    expect(overflow.page).toBeLessThanOrEqual(0);
    expect(overflow.dialog).toBeLessThanOrEqual(0);
    expect(overflow.content).toBeLessThanOrEqual(0);
    await page.setViewportSize(PHONE);

    await tabTo(confirm, 3);
    await page.keyboard.press('Enter');

    await expect(sheet).toBeHidden();
    await expect(page.getByRole('button', { name: 'Restore event' })).toBeFocused();
    await expect(page.getByTestId('event-status-message')).toHaveText(
      'This event is cancelled. Calendars that follow yours have been told.',
    );

    await openEventsList();
    await expect(cancelledPill()).toBeVisible();
    await expect(cancelledPill()).toHaveText('Cancelled');
  });

  test('the owner restores the event and the mark is gone', async () => {
    await openEditor();
    await tabTo(page.getByRole('button', { name: 'Restore event' }));
    await page.keyboard.press('Enter');

    await expect(page.getByRole('button', { name: 'Cancel event' })).toBeFocused();
    await expect(page.getByTestId('event-status-message')).toHaveText(
      'This event is back on. Calendars that follow yours have been told.',
    );

    await openEventsList();
    await expect(cancelledPill()).toHaveCount(0);
  });
});
