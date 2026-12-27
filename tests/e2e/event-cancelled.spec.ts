import { readFileSync } from 'node:fs';
import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { DateTime } from 'luxon';
import ical from 'node-ical';
import { loginAsAdmin } from './helpers/auth';
import { PHONE, WCAG_TAGS, calendarLeafPath } from './helpers/settings-nav';
import { startTestServer, TestEnvironment } from './helpers/test-server';
import { calendarPath, eventPath } from '@/common/routing/public-paths';
import { formatInstanceSlug } from '@/common/utils/instance-slug';

/**
 * E2E Tests: an owner cancels a whole event, every public surface says so in
 * words, and the owner restores it
 *
 * One logged-in page and one dated one-off event are shared by serial tests:
 * the first leaves the event cancelled, the last restores it, and the public
 * surfaces are read in between. The owner flow is keyboard only. Everything is
 * at phone width except the month and week grids, which a phone never shows:
 * those tests widen the window.
 *
 * Runs in the WebKit (iPhone 13) project through its testMatch entry. The
 * Chromium project runs the owner flow and the event-page test only.
 */

test.use({ viewport: PHONE });
test.describe.configure({ mode: 'serial' });

const ADMIN_CALENDAR = 'test_calendar';
const EVENT_DESCRIPTION = 'Bring a chair and a dish to share.';
const EVENT_TIME = '14:00';
const EVENT_TITLE = `Whole Event Cancel E2E ${Date.now()}`;

/** Narrow phone width; also what a 640px window reflows to at 200% zoom. */
const NARROW = { width: 320, height: 640 };

/** Wide enough for the list, week and month views (VIEWS_BY_TIER). */
const WIDE = { width: 1280, height: 900 };

/** Medium width: the month grid at its narrowest, a 600px calendar. */
const MEDIUM = { width: 648, height: 900 };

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

const SITE_CALENDAR = calendarPath(ADMIN_CALENDAR);
const WIDGET_CALENDAR = `/widget${SITE_CALENDAR}`;

let env: TestEnvironment;
let context: BrowserContext;
let page: Page;
let eventId: string;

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
  await page.locator('#event-description-en').fill(EVENT_DESCRIPTION);
  await page.locator('.schedule-grid input[type="date"]').first().fill(EVENT_DATE);
  await page.locator('.schedule-grid input[type="time"]').first().fill(EVENT_TIME);
  const [response] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && res.url().endsWith('/api/v1/events')),
    page.locator('button.btn-save').click(),
  ]);
  eventId = (await response.json()).id;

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

/** The public path of the event's one occurrence. */
function occurrencePath(): string {
  const start = DateTime.fromISO(`${EVENT_DATE}T${EVENT_TIME}`);
  return eventPath(ADMIN_CALENDAR, eventId, formatInstanceSlug(start));
}

/**
 * Open a public calendar page narrowed to the event, on the event's date where
 * the view has one, so neither the list's length nor a busy day hides it.
 */
async function openPublicCalendar(path: string, view?: 'month' | 'week'): Promise<void> {
  const query = new URLSearchParams({ search: EVENT_TITLE });
  if (view) {
    query.set('view', view);
    query.set('date', EVENT_DATE);
  }
  await page.goto(`${env.baseURL}${path}?${query}`);
}

/** The event's card in the site's or the widget's list. */
function eventCard(): Locator {
  return page.locator('li.day-event-item').filter({ hasText: EVENT_TITLE });
}

/** The event's chip in a month or week grid. */
function gridChip(grid: '.month-view' | '.week-view'): Locator {
  return page.locator(grid).getByRole('link').filter({ hasText: EVENT_TITLE });
}

/** The entry is listed and says "Cancelled" in words. */
async function expectReadsCancelled(entry: Locator): Promise<void> {
  await expect(entry).toBeVisible({ timeout: 15000 });
  await expect(entry.getByText('Cancelled', { exact: true })).toBeVisible();
}

/** The chip says "Cancelled", and only the event's name is struck through. */
async function expectChipReadsCancelled(chip: Locator): Promise<void> {
  await expectReadsCancelled(chip);
  await expect(chip.getByText(EVENT_TITLE)).toHaveCSS('text-decoration-line', 'line-through');
  await expect(chip.getByText('Cancelled', { exact: true })).toHaveCSS('text-decoration-line', 'none');
  await expect(chip.locator('.event-time')).toHaveCSS('text-decoration-line', 'none');
  // A strike on the chip would be painted across its children, yet they would
  // still compute to none.
  await expect(chip).toHaveCSS('text-decoration-line', 'none');
}

/** The whole page has no WCAG 2.1 AA violations, reported as "rule: targets". */
async function expectNoAxeViolations(): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  expect(violations.map(
    violation => `${violation.id}: ${violation.nodes.map(node => node.target.join(' ')).join(', ')}`,
  )).toEqual([]);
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

    // The footer is end-aligned, so a button cut off at the start edge adds
    // nothing to scrollWidth; compare the boxes as well.
    const sheetBox = (await sheet.boundingBox())!;
    const footerButtons = await sheet.locator('.sheet-body').getByRole('button').all();
    expect(footerButtons.length).toBeGreaterThan(0);
    for (const button of footerButtons) {
      const box = (await button.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(sheetBox.x);
      expect(box.x + box.width).toBeLessThanOrEqual(sheetBox.x + sheetBox.width);
    }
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

  test('the event page says the event is cancelled', async () => {
    await page.goto(env.baseURL + eventPath(ADMIN_CALENDAR, eventId));

    await expect(page.getByRole('heading', { level: 1, name: EVENT_TITLE })).toBeVisible({ timeout: 15000 });
    await expectReadsCancelled(page.getByRole('main'));
    await expectNoAxeViolations();
  });

  test.describe('on the other public surfaces', () => {
    test.skip(({ browserName }) => browserName !== 'webkit', 'the iPhone 13 WebKit project covers these');

    test.afterEach(async () => {
      await page.setViewportSize(PHONE);
    });

    test('the occurrence page says the event is cancelled', async () => {
      await page.goto(env.baseURL + occurrencePath());

      await expect(page.getByRole('heading', { level: 1, name: EVENT_TITLE })).toBeVisible({ timeout: 15000 });
      await expectReadsCancelled(page.getByRole('main'));
      await expectNoAxeViolations();
    });

    test('the calendar lists the event as cancelled on a phone', async () => {
      await openPublicCalendar(SITE_CALENDAR);
      await expectReadsCancelled(eventCard());
      await expectNoAxeViolations();

      // A phone is too narrow for the month grid and gets the list instead.
      await openPublicCalendar(SITE_CALENDAR, 'month');
      await expectReadsCancelled(eventCard());
      await expect(page.locator('.month-view')).toHaveCount(0);
    });

    test('the month and week grids mark the event cancelled', async () => {
      await page.setViewportSize(WIDE);

      await openPublicCalendar(SITE_CALENDAR, 'month');
      await expectChipReadsCancelled(gridChip('.month-view'));
      await expectNoAxeViolations();

      await openPublicCalendar(SITE_CALENDAR, 'week');
      await expectChipReadsCancelled(gridChip('.week-view'));
    });

    test('the word stays inside its month cell with text spacing applied', async () => {
      await page.setViewportSize(MEDIUM);
      await openPublicCalendar(SITE_CALENDAR, 'month');
      const chip = gridChip('.month-view');
      await expectReadsCancelled(chip);

      // The WCAG 1.4.12 text spacing values, set from script because the
      // page's CSP refuses an injected stylesheet.
      await chip.evaluate((link) => {
        for (const el of [link, ...link.querySelectorAll<HTMLElement>('*')] as HTMLElement[]) {
          el.style.lineHeight = '1.5';
          el.style.letterSpacing = '0.12em';
          el.style.wordSpacing = '0.16em';
        }
      });

      const spill = await chip.locator('.event-cancelled').evaluate((word) => {
        const text = document.createRange();
        text.selectNodeContents(word);
        return text.getBoundingClientRect().right - word.closest('.event-item')!.getBoundingClientRect().right;
      });
      expect(spill).toBeLessThanOrEqual(0);
    });

    test('the widget marks the event cancelled in its list, month grid and overlay', async () => {
      await openPublicCalendar(WIDGET_CALENDAR);
      await expectReadsCancelled(eventCard());
      await expectNoAxeViolations();

      await eventCard().getByRole('link', { name: EVENT_TITLE }).click();
      const overlay = page.locator('.event-detail-overlay');
      await expect(overlay.getByRole('heading', { level: 1, name: EVENT_TITLE })).toBeVisible({ timeout: 15000 });
      await expectReadsCancelled(overlay);

      await page.setViewportSize(WIDE);
      await openPublicCalendar(WIDGET_CALENDAR, 'month');
      await expectChipReadsCancelled(gridChip('.month-view'));
    });

    test('the calendar export carries STATUS:CANCELLED on the event', async () => {
      await page.goto(env.baseURL + calendarLeafPath(ADMIN_CALENDAR, 'export'));
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download', exact: true }).click(),
      ]);

      const file = ical.sync.parseICS(readFileSync(await download.path(), 'utf8'));
      const statuses = Object.values(file).flatMap(
        component => component?.type === 'VEVENT' && component.summary === EVENT_TITLE ? [component.status] : [],
      );
      expect(statuses).toEqual(['CANCELLED']);
    });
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

    await page.goto(env.baseURL + eventPath(ADMIN_CALENDAR, eventId));
    await expect(page.getByRole('heading', { level: 1, name: EVENT_TITLE })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Cancelled', { exact: true })).toHaveCount(0);
  });
});
