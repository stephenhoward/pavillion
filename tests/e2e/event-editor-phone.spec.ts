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
 * The save confirmation toast used to sit at the top and cover the calendar
 * page's title; below md it now stacks above the bottom navigation.
 *
 * Long place names, addresses and space names in the place picker wrap inside
 * their cards, clear of the selected tick and the "Add space" button.
 *
 * The leave dialog stacks its buttons in the order the keyboard and a screen
 * reader reach them, Stay first.
 *
 * Runs in the Chromium project and, through its testMatch entry, the WebKit
 * (iPhone 13) project.
 */

const VIEWPORT = { width: 390, height: 844 };

let env: TestEnvironment;

test.use({ viewport: VIEWPORT });

/** A place with a long name, address and space name, one word unbreakable. */
const LONG_PLACE = {
  id: '6f1d9a52-3c1e-4f0b-9a57-2b8f4c6d1e90',
  name: 'Riverside Branch Library and Llanfairpwllgwyngyllgogerychwyrndrobwll Annex',
  address: '200 River Road, Building C, Second Entrance Behind the Parking Structure',
  city: 'Riverside',
  state: 'OR',
  postalCode: '97301',
  spaces: [{
    id: '0b7e2c14-8d3a-4e65-b1f9-7a40c5d2e3f8',
    placeId: '6f1d9a52-3c1e-4f0b-9a57-2b8f4c6d1e90',
    content: {
      en: { language: 'en', name: 'Margaret Featherstonehaugh Memorial Community Meeting and Reading Room' },
    },
  }],
};

/**
 * Every way the picker's cards fail to hold their text, as readable strings.
 * Text is measured line box by line box, since overflowing text does not
 * widen the element that holds it.
 */
async function pickerLayoutFaults(page: Page): Promise<string[]> {
  return page.locator('.location-list').evaluate(async (list) => {
    // The sheet slides in, which would move the boxes between measurements.
    await Promise.allSettled(document.getAnimations().map(animation => animation.finished));

    const faults: string[] = [];
    const intersects = (a: DOMRect, b: DOMRect) =>
      a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

    list.querySelectorAll('.location-row').forEach((row, index) => {
      const card = row.querySelector('.location-item')!;
      const cardBox = card.getBoundingClientRect();
      const controls = [...row.querySelectorAll('.checkmark, .picker-add-space-button')];
      for (const control of controls) {
        const box = control.getBoundingClientRect();
        if (box.left < 0 || box.right > window.innerWidth) {
          faults.push(`row ${index}: ${control.getAttribute('class')} leaves the screen`);
        }
      }

      const walker = document.createTreeWalker(card.querySelector('.location-info')!, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent!.trim();
        if (!text) {
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        const lines = [...range.getClientRects()].filter(line => line.width > 0);
        if (lines.some(line => line.left < cardBox.left - 0.5 || line.right > cardBox.right + 0.5)) {
          faults.push(`row ${index}: "${text}" runs out of its card`);
        }
        for (const control of controls) {
          if (lines.some(line => intersects(line, control.getBoundingClientRect()))) {
            faults.push(`row ${index}: "${text}" overlaps ${control.getAttribute('class')}`);
          }
        }
      }
    });
    return faults;
  });
}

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

  test('shows the save confirmation toast clear of the page title and bottom navigation', async ({ page }) => {
    await openFilledEditor(page, env.baseURL);

    await page.locator('button.btn-save').click();
    await page.waitForURL(/\/calendar\/[^/]+$/);

    const toast = page.locator('.toast-container [role="status"]');
    const title = page.locator('.calendar-header h1');
    const bottomNav = page.locator('nav.bottom-nav');
    await expect(toast).toBeVisible();
    await expect(title).toBeVisible();
    await expect(bottomNav).toBeVisible();

    // Measure once the toast's own entry animation has settled, while it is
    // still up (a new event's confirmation stays for 15 seconds).
    const overlaps = await page.evaluate(async () => {
      const toastEl = document.querySelector('.toast-container [role="status"]')!;
      await Promise.all(toastEl.getAnimations().map(animation => animation.finished));

      const intersects = (a: DOMRect, b: DOMRect) =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      const toastBox = toastEl.getBoundingClientRect();
      return {
        title: intersects(toastBox, document.querySelector('.calendar-header h1')!.getBoundingClientRect()),
        bottomNav: intersects(toastBox, document.querySelector('nav.bottom-nav')!.getBoundingClientRect()),
      };
    });

    expect(overlaps).toEqual({ title: false, bottomNav: false });
  });

  test('stacks the leave dialog buttons in document order', async ({ page }) => {
    await openFilledEditor(page, env.baseURL);
    await page.locator('header.page-header').getByRole('button', { name: 'Cancel', exact: true }).click();

    const dialog = page.getByRole('dialog');
    const buttons = dialog.locator('.dialog-actions button');
    await expect(buttons).toHaveText(['Stay', 'Leave']);
    await expect(buttons.first()).toBeFocused();

    const stayBox = (await buttons.first().boundingBox())!;
    const leaveBox = (await buttons.last().boundingBox())!;
    expect(leaveBox.y, 'Leave is below Stay').toBeGreaterThanOrEqual(stayBox.y + stayBox.height);
  });

  for (const width of [320, 390]) {
    test(`wraps long place and space names inside their picker cards at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: VIEWPORT.height });
      await page.route('**/api/v1/calendars/*/locations', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([LONG_PLACE]),
      }));

      await openFilledEditor(page, env.baseURL);
      await page.getByRole('button', { name: 'Add Location' }).click();
      // Select the whole venue, then reopen so a card carries the tick.
      await page.locator('.location-item').first().click();
      await page.getByRole('button', { name: 'Change', exact: true }).click();

      await expect(page.locator('.location-item')).toHaveCount(2);
      await expect(page.locator('.location-item .checkmark')).toBeVisible();

      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await testInfo.attach(`picker-${width}-${colorScheme}`, {
          body: await page.screenshot({
            path: testInfo.outputPath(`picker-${width}-${colorScheme}.png`),
            // The cards transition between themes; capture the end state.
            animations: 'disabled',
          }),
          contentType: 'image/png',
        });
      }

      expect(await pickerLayoutFaults(page)).toEqual([]);
    });
  }
});
