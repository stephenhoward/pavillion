import { test, expect, Page, Locator } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';
import { startTestServer, TestEnvironment } from './helpers/test-server';

/**
 * E2E Tests: Leaving the event editor with unsaved changes, at phone width
 *
 * The browser's Back has already moved through history by the time the route
 * guard asks, so Stay has to undo that move and Leave has to keep it. Only a
 * real browser history shows whether either one adds an entry or strands the
 * owner on the wrong page.
 *
 * Runs in the Chromium project and, through its testMatch entry, the WebKit
 * (iPhone 13) project.
 */

const EVENT_TITLE = 'Unsaved harvest supper';
const EVENT_DATE = '2030-06-15';
const PLACE_NAME = 'Grange Hall';

let env: TestEnvironment;

test.use({ viewport: { width: 390, height: 844 } });

/**
 * Open a new event from the calendar, so the calendar is the history entry
 * behind the editor, and fill in a title, a date and a place.
 *
 * @returns The calendar's URL
 */
async function openFilledEditorFromCalendar(page: Page): Promise<string> {
  await page.goto(env.baseURL + '/calendar');
  await page.waitForSelector('.event-list', { timeout: 10000 });
  const calendarUrl = page.url();

  await page.getByRole('button', { name: 'Create an Event' }).click();
  await page.waitForSelector('[role="group"][aria-label="Event Schedules"]', { timeout: 10000 });

  await page.locator('#event-name-en').fill(EVENT_TITLE);
  await page.locator('.schedule-grid input[type="date"]').first().fill(EVENT_DATE);

  await page.getByRole('button', { name: /add location/i }).click();
  await page.getByRole('button', { name: 'Create New' }).click();
  await page.locator('input[placeholder="Location name *"]').fill(PLACE_NAME);
  await page.getByRole('button', { name: 'Create Location' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expectFieldsKept(page);

  return calendarUrl;
}

async function expectFieldsKept(page: Page): Promise<void> {
  await expect(page.locator('#event-name-en')).toHaveValue(EVENT_TITLE);
  await expect(page.locator('.schedule-grid input[type="date"]').first()).toHaveValue(EVENT_DATE);
  await expect(page.locator('.location-display-card')).toContainText(PLACE_NAME);
}

function leaveDialog(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Unsaved Changes' });
}

async function expectDialogOpenOnStay(page: Page): Promise<void> {
  await expect(leaveDialog(page)).toBeVisible();
  await expect(leaveDialog(page).getByRole('button', { name: 'Stay' })).toBeFocused();
}

/**
 * Press the browser's Back and wait for the dialog. page.goBack() would wait
 * for a navigation that the route guard is holding.
 */
async function pressBrowserBack(page: Page): Promise<void> {
  await page.evaluate(() => history.back());
  await expectDialogOpenOnStay(page);
}

function historyLength(page: Page): Promise<number> {
  return page.evaluate(() => history.length);
}

test.describe('Leaving the event editor with unsaved changes', () => {
  test.beforeAll(async () => {
    env = await startTestServer();
  });

  test.afterAll(async () => {
    await env.cleanup();
  });

  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, env.baseURL);
  });

  test('asks on browser Back, and keeps history intact through Stay, Escape and Leave', async ({ page }) => {
    const calendarUrl = await openFilledEditorFromCalendar(page);
    const editorUrl = page.url();
    const lengthInEditor = await historyLength(page);

    const expectStillInEditor = async () => {
      await expect(leaveDialog(page)).toHaveCount(0);
      await expect(page).toHaveURL(editorUrl);
      expect(await historyLength(page)).toBe(lengthInEditor);
      await expectFieldsKept(page);
    };

    await test.step('Stay', async () => {
      await pressBrowserBack(page);
      await leaveDialog(page).getByRole('button', { name: 'Stay' }).click();
      await expectStillInEditor();
    });

    await test.step('Escape', async () => {
      await pressBrowserBack(page);
      await page.keyboard.press('Escape');
      await expectStillInEditor();
    });

    await test.step('Leave', async () => {
      await pressBrowserBack(page);
      await leaveDialog(page).getByRole('button', { name: 'Leave' }).click();
      await expect(page.locator('.event-list')).toBeVisible({ timeout: 10000 });
      await expect(page).toHaveURL(calendarUrl);
      expect(await historyLength(page)).toBeLessThanOrEqual(lengthInEditor);
    });
  });

  test('asks on Cancel, and returns focus to it on Stay', async ({ page }) => {
    await openFilledEditorFromCalendar(page);
    const cancel = page.locator('header.page-header').getByRole('button', { name: 'Cancel' });

    // From the keyboard: whether a tap focuses a button differs between WebKit
    // on macOS and on Linux, so a tap has no one answer to check.
    await cancel.focus();
    await page.keyboard.press('Enter');
    await expectDialogOpenOnStay(page);
    await page.keyboard.press('Enter');

    await expect(leaveDialog(page)).toHaveCount(0);
    await expect(cancel).toBeFocused();
    await expectFieldsKept(page);
  });
});
