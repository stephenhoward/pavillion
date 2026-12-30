import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { DateTime } from 'luxon';
import { loginAsAdmin } from './helpers/auth';
import { expectThemedSurface, type Theme } from './helpers/color-mode';
import { PHONE, WCAG_TAGS, calendarLeafPath } from './helpers/settings-nav';
import { startTestServer, TestEnvironment } from './helpers/test-server';
import { eventPath } from '@/common/routing/public-paths';
import { formatInstanceSlug } from '@/common/utils/instance-slug';

/**
 * E2E Tests: "Who can attend?" at phone width
 *
 * An owner answers the question in the event editor, finds the default for new
 * events in calendar settings, and the public page labels only the event that
 * is not open. Each screen is also scanned with axe in light and in dark.
 *
 * The owner's logged-in page, a signed-out visitor's page and two events are
 * shared by serial tests: the first test creates the events, and the last
 * cancels the one that is not open. Public pages are read signed out, because
 * the badge is for visitors and the event page differs for an owner. That a
 * not-open default is preselected in the editor is a component test.
 *
 * Runs in the Chromium project and, through its testMatch entry, the WebKit
 * (iPhone 13) project.
 */

test.use({ viewport: PHONE });
test.describe.configure({ mode: 'serial' });

const ADMIN_CALENDAR = 'test_calendar';
const THEMES: Theme[] = ['light', 'dark'];
const OPEN = 'Open to the public';
const NOT_OPEN = 'Not open to the public';
const NOT_OPEN_HELP = "Still shown on your calendar. Community calendars on Pavillion won't pick it up automatically; some other services may still list it.";

/*
 * Contrast failures of the brand orange that predate this feature, tracked as
 * pv-jqa4 and excluded by selector, never by disabling color-contrast for the
 * page. exclude() skips every rule on the matched elements, not only contrast,
 * so nothing else about them is checked either. Drop each when pv-jqa4 lands.
 */

/** The editor's Save button: white on `#F97316`, 2.8:1. */
const KNOWN_SAVE_BUTTON_CONTRAST = '.btn-save';

/** The selected language tab in light: `#EA580C` on white, 3.55:1. It passes in dark. */
const KNOWN_SELECTED_TAB_CONTRAST: Record<Theme, string[]> = {
  light: ['[role="tab"][aria-selected="true"]'],
  dark: [],
};

const RUN = Date.now();
const OPEN_TITLE = `Open audience E2E ${RUN}`;
const NOT_OPEN_TITLE = `Members audience E2E ${RUN}`;
const START = DateTime.local().plus({ days: 7 }).set({ hour: 14, minute: 0, second: 0, millisecond: 0 });

let env: TestEnvironment;
let context: BrowserContext;
let visitorContext: BrowserContext;
/** The owner's page, logged in: the editor and settings. */
let page: Page;
/** A visitor's page, never logged in: the public pages. */
let visitor: Page;
let openEventId: string;
let notOpenEventId: string;

async function openEditor(path = '/event'): Promise<void> {
  await page.goto(env.baseURL + path);
  await page.waitForSelector('#event-form', { timeout: 10000 });
}

/** The editor's audience question, found by the question itself. */
function audienceQuestion(): Locator {
  return page.getByRole('group', { name: 'Who can attend?' });
}

/** Fill and save the open editor as a one-off event, returning its id. */
async function saveEvent(title: string): Promise<string> {
  await page.locator('#event-name-en').fill(title);
  await page.locator('.schedule-grid input[type="date"]').first().fill(START.toFormat('yyyy-MM-dd'));
  await page.locator('.schedule-grid input[type="time"]').first().fill(START.toFormat('HH:mm'));
  const [response] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && res.url().endsWith('/api/v1/events')),
    page.locator('button.btn-save').click(),
  ]);
  expect(response.ok()).toBe(true);
  await page.waitForURL(`**/calendar/${ADMIN_CALENDAR}`, { timeout: 15000 });
  return (await response.json()).id;
}

async function openPublicPage(path: string, title: string): Promise<void> {
  await visitor.goto(env.baseURL + path);
  await expect(visitor.getByRole('heading', { level: 1, name: title })).toBeVisible({ timeout: 15000 });
}

function badge(text: string): Locator {
  return visitor.getByRole('main').getByText(text, { exact: true });
}

/** Both badges are above the title, cancelled first, and do not overlap. */
async function expectBadgesApart(): Promise<void> {
  const cancelled = visitor.locator('.cancelled-badge');
  await expect(cancelled).toBeVisible();
  await expect(cancelled).toHaveText('Cancelled');
  await expect(badge(NOT_OPEN)).toBeVisible();

  // The audience badge comes straight after the cancelled one in the page.
  await expect(visitor.locator('.cancelled-badge + *')).toHaveText(NOT_OPEN);

  const a = (await cancelled.boundingBox())!;
  const b = (await badge(NOT_OPEN).boundingBox())!;
  const title = (await visitor.getByRole('heading', { level: 1 }).boundingBox())!;
  const intersects = a.x < b.x + b.width && b.x < a.x + a.width
    && a.y < b.y + b.height && b.y < a.y + a.height;
  expect(intersects, 'badges overlap').toBe(false);
  expect(Math.max(a.y + a.height, b.y + b.height)).toBeLessThanOrEqual(title.y);
}

/**
 * The whole page, less any known failures, has no WCAG 2.1 AA violations,
 * reported as "rule: targets".
 */
async function expectNoAxeViolations(target: Page, exclude: string[] = []): Promise<void> {
  const builder = new AxeBuilder({ page: target }).withTags(WCAG_TAGS);
  for (const selector of exclude) {
    builder.exclude(selector);
  }
  const { violations } = await builder.analyze();
  expect(violations.map(
    violation => `${violation.id}: ${violation.nodes.map(node => node.target.join(' ')).join(', ')}`,
  )).toEqual([]);
}

test.describe('Event audience at phone width', () => {
  test.beforeAll(async ({ browser }, testInfo) => {
    env = await startTestServer();
    // A context made by hand does not take the project's options, so the
    // device and this file's viewport are passed on to both.
    const { isMobile, hasTouch, userAgent, deviceScaleFactor } = testInfo.project.use;
    const device = { isMobile, hasTouch, userAgent, deviceScaleFactor, viewport: PHONE };
    context = await browser.newContext(device);
    page = await context.newPage();
    visitorContext = await browser.newContext(device);
    visitor = await visitorContext.newPage();
    await loginAsAdmin(page, env.baseURL);
  });

  test.afterAll(async () => {
    await context?.close();
    await visitorContext?.close();
    await env?.cleanup();
  });

  test('the editor asks who can attend, starting on open, and saves either answer', async () => {
    await openEditor();
    const question = audienceQuestion();
    const open = question.getByRole('radio', { name: OPEN, exact: true });
    const notOpen = question.getByRole('radio', { name: NOT_OPEN, exact: true });

    await expect(question).toBeVisible();
    await expect(question.getByRole('radio')).toHaveCount(2);
    await expect(open).toBeChecked();
    await expect(notOpen).not.toBeChecked();
    await expect(question.getByText(NOT_OPEN_HELP, { exact: true })).toBeVisible();
    await expect(notOpen).toHaveAccessibleDescription(NOT_OPEN_HELP);

    openEventId = await saveEvent(OPEN_TITLE);

    await openEditor();
    await question.getByText(NOT_OPEN, { exact: true }).click();
    await expect(notOpen).toBeChecked();
    await expect(open).not.toBeChecked();
    notOpenEventId = await saveEvent(NOT_OPEN_TITLE);

    await openEditor(`/event/${notOpenEventId}`);
    await expect(notOpen).toBeChecked();
  });

  test('the public page labels the not-open event and leaves the open one unlabelled', async () => {
    await openPublicPage(eventPath(ADMIN_CALENDAR, notOpenEventId), NOT_OPEN_TITLE);
    await expect(badge(NOT_OPEN)).toBeVisible();
    await expect(visitor.locator('.cancelled-badge')).toHaveCount(0);

    await openPublicPage(eventPath(ADMIN_CALENDAR, openEventId), OPEN_TITLE);
    await expect(badge(NOT_OPEN)).toHaveCount(0);
  });

  test('calendar settings show the default for new events', async () => {
    await page.goto(env.baseURL + calendarLeafPath(ADMIN_CALENDAR, 'general'));
    const card = page.getByRole('group', { name: 'Who can attend new events?' });
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card.getByRole('radio', { name: OPEN, exact: true })).toBeChecked();
    await expect(card.getByRole('radio', { name: NOT_OPEN, exact: true })).toBeVisible();
  });

  for (const theme of THEMES) {
    test.describe(`in ${theme}`, () => {
      // Set before each page loads, so no colour transition is under way when
      // it is scanned.
      test.beforeEach(async () => {
        await page.emulateMedia({ colorScheme: theme });
        await visitor.emulateMedia({ colorScheme: theme });
      });

      // The pages are shared, so the theme would carry into later tests.
      test.afterEach(async () => {
        await page.emulateMedia({ colorScheme: null });
        await visitor.emulateMedia({ colorScheme: null });
      });

      test('the editor has no WCAG violations', async () => {
        await openEditor(`/event/${notOpenEventId}`);
        await expect(audienceQuestion().getByRole('radio', { name: NOT_OPEN, exact: true })).toBeChecked();
        await expectThemedSurface(page, '#event-form', theme);
        await expectNoAxeViolations(page, [KNOWN_SAVE_BUTTON_CONTRAST, ...KNOWN_SELECTED_TAB_CONTRAST[theme]]);
      });

      test('the settings page has no WCAG violations', async () => {
        await page.goto(env.baseURL + calendarLeafPath(ADMIN_CALENDAR, 'general'));
        await expect(page.getByRole('group', { name: 'Who can attend new events?' })).toBeVisible({ timeout: 15000 });
        await expectThemedSurface(page, '.setting-card', theme);
        await expectNoAxeViolations(page, KNOWN_SELECTED_TAB_CONTRAST[theme]);
      });

      test('the public page has no WCAG violations', async () => {
        await openPublicPage(eventPath(ADMIN_CALENDAR, notOpenEventId), NOT_OPEN_TITLE);
        await expect(badge(NOT_OPEN)).toBeVisible();
        await expectThemedSurface(visitor, '.audience-badge', theme);
        await expectNoAxeViolations(visitor);
      });
    });
  }

  test('a cancelled, not-open event shows both badges without overlap', async () => {
    await openEditor(`/event/${notOpenEventId}`);
    await page.getByRole('button', { name: 'Cancel event' }).click();
    const sheet = page.getByRole('dialog', { name: 'Cancel this event?' });
    await sheet.getByRole('button', { name: 'Cancel event' }).click();
    await expect(page.getByTestId('event-status-message')).toHaveText('This event is cancelled.');

    const slug = formatInstanceSlug(START);
    await openPublicPage(eventPath(ADMIN_CALENDAR, notOpenEventId, slug), NOT_OPEN_TITLE);
    await expectBadgesApart();
    // A date with no occurrence is replaced by the undated event page, which
    // shows the same badges; still being on the dated URL rules that out.
    expect(new URL(visitor.url()).pathname.endsWith(`/${slug}`), visitor.url()).toBe(true);

    await openPublicPage(eventPath(ADMIN_CALENDAR, notOpenEventId), NOT_OPEN_TITLE);
    await expectBadgesApart();
  });
});
