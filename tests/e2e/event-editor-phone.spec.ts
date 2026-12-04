import { test, expect, Page, Locator } from '@playwright/test';
import { loginAsAdmin } from './helpers/auth';
import { startTestServer, TestEnvironment } from './helpers/test-server';

/**
 * E2E Tests: Event editor feedback at phone width
 *
 * The editor's page header is sticky and wraps to two lines below 480px.
 * A save error used to be scrolled to the viewport top, under that header,
 * and nothing moved focus to it, so a failed Save looked like it did
 * nothing. These cases check that a server error and a client-side
 * validation failure are each revealed below the header and focused.
 *
 * Runs in the Chromium project and, through its testMatch entry, the WebKit
 * (iPhone 13) project.
 */

const VIEWPORT = { width: 390, height: 844 };

let env: TestEnvironment;

test.use({ viewport: VIEWPORT });

/**
 * Log in, open the new-event editor and fill a valid schedule. The title is
 * filled unless `title` is null, which leaves the form failing validation.
 */
async function openFilledEditor(
  page: Page,
  baseURL: string,
  { title = `Phone editor event ${Date.now()}` }: { title?: string | null } = {},
): Promise<void> {
  await loginAsAdmin(page, baseURL);
  await page.goto(baseURL + '/event');
  await page.waitForSelector('#event-form', { timeout: 10000 });

  if (title !== null) {
    await page.locator('#event-name-en').fill(title);
  }
  await page.locator('.schedule-grid input[type="date"]').first().fill('2030-06-15');
  await page.locator('.schedule-grid input[type="time"]').first().fill('14:00');
}

/**
 * Scroll the document to its bottom without the page's smooth scrolling, so
 * the element being revealed starts out of place.
 */
async function scrollToBottom(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo({
    top: document.documentElement.scrollHeight,
    behavior: 'instant',
  }));
  expect(await page.evaluate(() => window.scrollY), 'form is scrolled').toBeGreaterThan(0);
}

/** Distance from the sticky header's bottom edge to the element's top. */
async function topBelowHeader(page: Page, target: Locator): Promise<number> {
  const header = await page.locator('header.page-header').boundingBox();
  const box = await target.boundingBox();
  expect(header).not.toBeNull();
  expect(box).not.toBeNull();
  return box!.y - (header!.y + header!.height);
}

test.describe('Event editor at phone width', () => {
  test.beforeAll(async () => {
    env = await startTestServer();
  });

  test.afterAll(async () => {
    await env.cleanup();
  });

  for (const reducedMotion of [false, true]) {
    const variant = reducedMotion ? 'with reduced motion' : 'with default motion';

    test(`reveals and focuses a server save error below the header ${variant}`, async ({ page }) => {
      if (reducedMotion) {
        await page.emulateMedia({ reducedMotion: 'reduce' });
      }

      await page.route('**/api/v1/events', async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Server error' }),
        });
      });

      await openFilledEditor(page, env.baseURL);
      await scrollToBottom(page);

      await page.locator('button.btn-save').click();

      const errorBox = page.locator('.error[role="alert"]');
      await expect(errorBox).toBeFocused();

      if (reducedMotion) {
        // The reveal does not animate, so the box is in place once focused.
        expect(await topBelowHeader(page, errorBox)).toBeGreaterThanOrEqual(0);
      }
      else {
        await expect.poll(() => topBelowHeader(page, errorBox)).toBeGreaterThanOrEqual(0);
      }
      await expect(errorBox).toBeInViewport({ ratio: 1 });
    });
  }

  test('reveals and focuses the first invalid field below the header', async ({ page }) => {
    await openFilledEditor(page, env.baseURL, { title: null });
    await scrollToBottom(page);

    await page.locator('button.btn-save').click();

    const titleInput = page.locator('#event-name-en');
    await expect(titleInput).toBeFocused();
    await expect.poll(() => topBelowHeader(page, titleInput)).toBeGreaterThanOrEqual(0);
    await expect(titleInput).toBeInViewport({ ratio: 1 });
  });
});
