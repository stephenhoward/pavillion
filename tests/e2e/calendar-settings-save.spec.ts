import { test, expect, type Locator, type Page } from '@playwright/test';
import axios from 'axios';
import { MULTI_CALENDAR_USER, loginAsAdmin, loginViaUi } from './helpers/auth';
import { ADMIN_CALENDAR_URL_NAME, loginViaApi } from './helpers/notification-fixtures';
import {
  backLink,
  calendarLeaf,
  calendarLeafPath,
  expectNoHorizontalScroll,
  gotoSettings,
  mobileNav,
} from './helpers/settings-nav';
import { startTestServer, TestEnvironment } from './helpers/test-server';

/**
 * E2E Tests: saving a calendar's General settings on a phone
 *
 * The screen used to save each field when it lost focus. Tapping page text on
 * a phone does not blur a field, so a typed description could be lost on
 * reload or on leaving, with nothing on screen to say so. Now a Save bar that
 * stays in view commits the whole screen, and leaving with unsaved changes
 * asks first. These cases cover what component tests cannot: the saved values
 * coming back from the server, the bar's place among the page's own fixed
 * parts, and the browser's native dialog and focus.
 *
 * Runs in the WebKit (iPhone 13) project only: it taps, and Chromium's project
 * has no touch. It keeps the device's own viewport, which is the space Safari
 * leaves between its bars.
 */

const GENERAL = calendarLeaf(ADMIN_CALENDAR_URL_NAME, 'general');

/** The admin calendar's seeded name, which titles the drill-down parent. */
const ADMIN_CALENDAR_NAME = 'Test Calendar';

/** Seeded calendar of MULTI_CALENDAR_USER, whose UI language the 320px cases change. */
const MULTI_CALENDAR_URL_NAME = 'multicalendar_calendar';

const ALL_SAVED = 'All changes saved';
const UNSAVED = 'Unsaved changes';

/**
 * The key that moves focus to the next button. On macOS, WebKit's plain Tab
 * skips buttons, as Safari's does by default, and Option+Tab reaches them.
 */
const TAB = process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';

/** Long enough for the page's smooth scrolling to finish, had it started. */
const SCROLL_SETTLE_MS = 1000;

let env: TestEnvironment;

// One server, tests in order. Not 'serial': a failing geometry check must not
// skip the cases after it.
test.describe.configure({ mode: 'default' });

/** A string no other run or test has typed. */
function unique(label: string): string {
  return `${label} ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The page's controls. The title and description are the selected language's. */
function generalPage(page: Page) {
  const main = page.getByRole('main');
  const bar = main.locator('.save-bar');
  return {
    title: main.locator('input[id^="calendarTitle-"]'),
    description: main.locator('textarea[id^="calendarDescription-"]'),
    listed: main.locator('#listed'),
    lastCard: main.locator('.setting-card').last(),
    addLanguage: main.getByRole('button', { name: 'Add language', exact: true }),
    bar,
    save: bar.getByRole('button'),
    status: bar.getByRole('status'),
    nav: mobileNav(page),
  };
}

async function openGeneral(page: Page): Promise<ReturnType<typeof generalPage>> {
  await loginAsAdmin(page, env.baseURL);
  await gotoSettings(page, env.baseURL, GENERAL);
  const general = generalPage(page);
  await expect(general.description).toBeVisible();
  return general;
}

/** The unsaved-changes dialog and its two answers. */
function leaveDialog(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Unsaved Changes', exact: true });
  return {
    dialog,
    stay: dialog.getByRole('button', { name: 'Stay', exact: true }),
    leave: dialog.getByRole('button', { name: 'Leave', exact: true }),
  };
}

/** An element's edges in the viewport, read in one go so they belong together. */
async function edges(target: Locator): Promise<{ top: number; bottom: number; left: number; right: number }> {
  return target.evaluate((el) => {
    const { top, bottom, left, right } = el.getBoundingClientRect();
    return { top, bottom, left, right };
  });
}

/**
 * An element's box in the document rather than the viewport, so that content
 * pushed down shows and scrolling does not. tap() scrolls the page before it
 * taps Save: the bar sits inside the page's scroll padding, which Playwright
 * takes for out of view. A finger on Save scrolls nothing.
 */
async function pageBox(target: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  return target.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x: Math.round(x), y: Math.round(y + window.scrollY), width, height };
  });
}

/** Scroll the document to its end without the page's smooth scrolling. */
async function scrollToEnd(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo({
    top: document.documentElement.scrollHeight,
    behavior: 'instant',
  }));
  expect(await page.evaluate(() => window.scrollY), 'page is scrolled').toBeGreaterThan(0);
}

test.describe('Calendar General settings on a phone', () => {
  test.beforeAll(async () => {
    env = await startTestServer();
  });

  test.afterAll(async () => {
    await env?.cleanup();
  });

  test('a typed description and the Listed choice survive Save and a reload', async ({ page }) => {
    const { description, listed, save, status } = await openGeneral(page);
    const typed = unique('Phone description');
    const wasListed = await listed.isChecked();

    await description.tap();
    await description.fill(typed);
    await listed.tap();
    await expect(listed).toBeChecked({ checked: !wasListed });
    await expect(status).toHaveText(UNSAVED);

    await save.tap();
    await expect(status).toHaveText(ALL_SAVED);

    await page.reload();
    await expect(description).toHaveValue(typed);
    await expect(listed).toBeChecked({ checked: !wasListed });
  });

  test('the Save bar docks above the bottom nav and covers neither the last card nor a focused field', async ({ page }) => {
    const { description, lastCard, bar, nav } = await openGeneral(page);

    // At the top of the page the description starts out under the bar.
    const navTop = (await edges(nav)).top;
    const docked = await edges(bar);
    expect(docked.bottom, 'bar is above the nav at the page top').toBeLessThanOrEqual(navTop);
    expect((await edges(description)).bottom, 'description starts under the bar').toBeGreaterThan(docked.top);

    // focus(), not tap(): Playwright scrolls a target into view before it
    // taps, and here the browser's own reveal is what is being checked.
    await description.focus();
    await expect(async () => {
      expect((await edges(description)).bottom, 'focused description is above the bar')
        .toBeLessThanOrEqual((await edges(bar)).top);
    }).toPass({ timeout: 5000 });

    await scrollToEnd(page);
    const atEnd = await edges(bar);
    expect((await edges(lastCard)).bottom, 'last card is above the bar').toBeLessThanOrEqual(atEnd.top);
    expect(atEnd.bottom, 'bar is above the nav at the page end').toBeLessThanOrEqual(navTop);

    // Too short to dock the bar: it ends the pane instead, and the fixed nav
    // must still not cover it.
    await page.setViewportSize({ width: 390, height: 480 });
    await expect(bar).toHaveCSS('position', 'static');
    await scrollToEnd(page);
    expect((await edges(bar)).bottom, 'in-flow bar is above the nav')
      .toBeLessThanOrEqual((await edges(nav)).top);
  });

  // Both run longer than English. French has the longest Save label, and the
  // label does not wrap.
  for (const { language, pageTitle, saveLabel, unsaved } of [
    { language: 'es', pageTitle: 'General', saveLabel: 'Guardar', unsaved: 'Cambios sin guardar' },
    { language: 'fr', pageTitle: 'Général', saveLabel: 'Enregistrer', unsaved: 'Modifications non enregistrées' },
  ]) {
    test(`nothing overflows and Save is in view at 320px wide in ${language}`, async ({ page }) => {
      // The saved account language wins over the browser's. This account is
      // used by these two cases only, so it is not set back.
      const token = await loginViaApi(env.baseURL, MULTI_CALENDAR_USER.email, MULTI_CALENDAR_USER.password);
      await axios.patch(
        `${env.baseURL}/api/v1/accounts/me/profile`,
        { language },
        { headers: { Authorization: `Bearer ${token}` } },
      );

      await page.setViewportSize({ width: 320, height: 568 });
      await loginViaUi(page, env.baseURL, MULTI_CALENDAR_USER.email, MULTI_CALENDAR_USER.password);
      await gotoSettings(page, env.baseURL, {
        path: calendarLeafPath(MULTI_CALENDAR_URL_NAME, 'general'),
        title: pageTitle,
      });

      // An edit puts the status line in the bar beside the button.
      const { description, save, status } = generalPage(page);
      await description.fill(unique('320px'));
      await expect(status).toHaveText(unsaved);
      await expect(save).toHaveText(saveLabel);

      await expectNoHorizontalScroll(page);
      await expectNoHorizontalScroll(page, save);
      const button = await edges(save);
      expect(button.left, 'Save left edge').toBeGreaterThanOrEqual(0);
      expect(button.right, 'Save right edge').toBeLessThanOrEqual(320);
      await expect(save).toBeInViewport({ ratio: 1 });
    });
  }

  test('the Back link asks before leaving unsaved changes, and Stay or Escape keeps them', async ({ page }) => {
    const { description } = await openGeneral(page);
    const { dialog, stay, leave } = leaveDialog(page);
    const back = backLink(page, ADMIN_CALENDAR_NAME);
    const typed = unique('Unsaved description');

    await description.tap();
    await description.fill(typed);
    await back.tap();

    await expect(dialog).toBeVisible();
    await expect(stay).toBeFocused();
    await page.keyboard.press(TAB);
    await expect(leave).toBeFocused();
    await page.keyboard.press(TAB);
    await expect(dialog.getByRole('button', { name: 'Close dialog', exact: true })).toBeFocused();
    await page.keyboard.press(TAB);
    await expect(stay).toBeFocused();

    await stay.tap();
    await expect(dialog).toBeHidden();
    await expect(description).toHaveValue(typed);
    await expect(page).toHaveURL(env.baseURL + GENERAL.path);

    await back.tap();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(description).toHaveValue(typed);
    await expect(page).toHaveURL(env.baseURL + GENERAL.path);
  });

  test('moving focus to the docked Save button does not scroll the page', async ({ page }) => {
    const { title, save } = await openGeneral(page);
    const { dialog, stay } = leaveDialog(page);
    const scrollY = () => page.evaluate(() => window.scrollY);

    // Stay hands focus to Save when nothing had it as the dialog opened. A tap
    // on the link leaves it that way in WebKit on macOS but focuses the link on
    // Linux, so follow the link with a click event, which focuses nothing.
    await title.fill(unique('Unsaved title'));
    await title.blur();
    const beforeStay = await scrollY();
    await backLink(page, ADMIN_CALENDAR_NAME).dispatchEvent('click');
    await stay.tap();
    await expect(dialog).toBeHidden();
    await expect(save).toBeFocused();
    await page.waitForTimeout(SCROLL_SETTLE_MS);
    expect(await scrollY(), 'Stay leaves the page where it was').toBe(beforeStay);

    // Tab into the bar from the control before it, without scrolling there.
    await page.evaluate(() => {
      const controls = [...document.querySelectorAll<HTMLElement>('main :is(button, input, select, textarea, a[href], [tabindex="0"])')]
        .filter((el) => !el.closest('.save-bar') && el.checkVisibility() && !el.matches(':disabled'));
      controls.at(-1)?.focus({ preventScroll: true });
    });
    const beforeTab = await scrollY();
    await page.keyboard.press(TAB);
    await expect(save).toBeFocused();
    await page.waitForTimeout(SCROLL_SETTLE_MS);
    expect(await scrollY(), 'Tab to Save leaves the page where it was').toBe(beforeTab);
  });

  test('an added language is kept through Stay, saved, and later removed', async ({ page }) => {
    const { title, description, addLanguage, save, status } = await openGeneral(page);
    const { dialog, stay } = leaveDialog(page);
    const picker = page.getByRole('dialog', { name: 'Select a Language', exact: true });
    const germanTab = page.getByRole('tab', { name: 'Edit German content', exact: true });
    const typedTitle = unique('Kalender');
    const typedDescription = unique('Beschreibung');

    await addLanguage.tap();
    await picker.getByRole('searchbox').fill('German');
    await picker.getByRole('button', { name: /^Deutsch/ }).tap();
    await expect(picker).toBeHidden();
    await title.fill(typedTitle);
    await description.fill(typedDescription);
    await expect(germanTab).toHaveAttribute('aria-selected', 'true');

    await backLink(page, ADMIN_CALENDAR_NAME).tap();
    await expect(dialog).toBeVisible();
    await stay.tap();
    await expect(dialog).toBeHidden();

    // The outcome is reported in the bar, so nothing on the page moves.
    const before = await pageBox(addLanguage);
    await save.tap();
    await expect(status).toHaveText(ALL_SAVED);
    expect(await pageBox(addLanguage), 'Save does not move the Add language button').toEqual(before);

    // One tap, straight from the focused field.
    await description.tap();
    await expect(description).toBeFocused();
    await addLanguage.tap();
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: 'Close dialog', exact: true }).tap();
    await expect(picker).toBeHidden();

    await page.reload();
    await germanTab.tap();
    await expect(title).toHaveValue(typedTitle);
    await expect(description).toHaveValue(typedDescription);

    await page.getByRole('button', { name: 'Remove German translation', exact: true }).tap();
    await expect(status).toHaveText(UNSAVED);
    await save.tap();
    await expect(status).toHaveText(ALL_SAVED);

    await page.reload();
    await expect(page.getByRole('tab', { name: 'Edit English content', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: /German/ })).toHaveCount(0);
  });
});
