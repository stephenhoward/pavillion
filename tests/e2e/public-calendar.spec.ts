import { test, expect, APIRequestContext, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import axios from 'axios';
import { DateTime } from 'luxon';
import { startTestServer, TestEnvironment } from './helpers/test-server';
import { INSTANCE_SLUG_PATTERN, formatInstanceSlug } from '@/common/utils/instance-slug';

/**
 * E2E Tests: Public Calendar Browsing & Event Detail Viewing
 *
 * Tests anonymous access to the public calendar at /test_calendar (DEC-018:
 * public calendars are served from the domain root), event display, category
 * filtering, text search, and event detail navigation.
 *
 * The second describe block pins the routing contract itself: the discovery
 * page at /discover, a calendar at its root URL, and the permanent redirects
 * away from every legacy /view shape.
 *
 * No login required — all tests use anonymous/public access.
 *
 * Covers workflow audit gaps:
 * - 3.1 Browse Public Calendar
 * - 3.2 View Event Details
 *
 * UPDATED: Uses isolated test server with in-memory database for true test isolation
 */

let env: TestEnvironment;

// Configure tests to run serially within this file
// This ensures they share the same test server instance
test.describe.configure({ mode: 'serial' });

// File-level hooks: both describe blocks below share the one test server.
test.beforeAll(async () => {
  // Start isolated test server for this test file
  env = await startTestServer();
});

test.afterAll(async () => {
  // Clean up test server
  if (env?.cleanup) {
    await env.cleanup();
  }
});

test.describe('Public Calendar', () => {
  test.beforeEach(async ({ page }) => {
    // Navigate to the public calendar for test_calendar
    await page.goto(env.baseURL + '/test_calendar');

    // The HTML shell serves #app empty, so wait for the site to mount into it.
    await expect(page.locator('#app')).not.toBeEmpty({ timeout: 10000 });
  });

  test('should render the public calendar page', async ({ page }) => {
    // Verify the calendar loads with content
    const heading = page.locator('h1');
    await expect(heading).toBeVisible({ timeout: 10000 });

    // Verify we're not on a 404 or error page
    const pageContent = await page.textContent('body');
    expect(pageContent).not.toContain('Not Found');
  });

  test('should display seeded events on the public calendar', async ({ page }) => {
    // Wait for events to load
    // New redesign uses: section.day-section for day groups, li.day-event-item for event list items,
    // and article.event-card for the card rendered inside each list item.
    const eventItems = page.locator('li.day-event-item');
    const daySections = page.locator('section.day-section');

    // The seeded test_calendar always has events; an empty calendar is a regression.
    await expect(daySections.first()).toBeVisible({ timeout: 15000 });
    await expect(eventItems.first()).toBeVisible();

    // Each event card carries a title (article.event-card contains an h3 with a link)
    await expect(eventItems.first().locator('h3')).toBeVisible();
  });

  test('should filter events by category', async ({ page }) => {
    // Wait for categories to load
    // category-pill-selector is now the scrollable container div, not itself a button.
    // The interactive elements are button.category-pill inside it.
    // The seeded test_calendar has categories, so pills must render.
    const categoryPills = page.locator('button.category-pill');
    await expect(categoryPills.first()).toBeVisible({ timeout: 15000 });

    // Click the first category pill to filter
    await categoryPills.first().click();

    // Verify the pill is now selected
    await expect(categoryPills.first()).toHaveClass(/selected/);

    // Verify URL updates with category parameter
    const url = page.url();
    expect(url).toContain('categories=');

    // Click again to deselect
    await categoryPills.first().click();

    // Verify the pill is deselected
    await expect(categoryPills.first()).not.toHaveClass(/selected/);
  });

  test('should search events by text', async ({ page }) => {
    // Wait for page to load
    // New redesign uses section.day-section instead of section.day
    const searchInput = page.locator('#public-event-search');
    await expect(searchInput).toBeVisible({ timeout: 15000 });

    // Type a search query (use a term likely to exist in seeded data)
    await searchInput.fill('test');

    // Wait for debounce (300ms) and URL update
    await page.waitForTimeout(500);

    // Verify URL includes search parameter
    const url = page.url();
    expect(url).toContain('search=');

    // Clear search
    const clearBtn = page.locator('.clear-search');
    await expect(clearBtn).toBeVisible();
    await clearBtn.click();
    // Verify search is cleared
    await expect(searchInput).toHaveValue('');
  });

  test('should navigate to event detail page', async ({ page }) => {
    // Wait for events to load
    // New redesign uses li.day-event-item (containing article.event-card) instead of li.event
    const eventLinks = page.locator('li.day-event-item h3 a');
    await expect(eventLinks.first()).toBeVisible({ timeout: 15000 });

    // Get the event title before clicking
    const eventTitle = await eventLinks.first().textContent();

    // Click the first event link
    await eventLinks.first().click();

    // Wait for navigation to event detail page.
    // The URL may include an optional locale prefix (e.g. /es/) when the browser's
    // navigator.language is a non-default locale, so we allow for that with [a-z]{2,8}\/.
    // We escape the baseURL before embedding it in a RegExp to handle any special characters
    // (e.g. dots in IP addresses).
    //
    // Use waitUntil: 'commit' because this is a Vue Router SPA navigation via history.pushState.
    // Client-side routing does not fire a browser 'load' event (the default for waitForURL), so
    // we only wait for the URL to commit (change) rather than for a full page reload lifecycle.
    const escapedBase = env.baseURL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Verify the URL ends with a yyyymmdd-hhmm slug — proves the new
    // stable-slug routing is active (legacy UUID hrefs would not match).
    //
    // The assertion is on the settled destination, so it holds whether the card
    // links straight at the root URL or reaches it through the legacy /view 301.
    await page.waitForURL(
      new RegExp(`${escapedBase}(\\/[a-z]{2,8})?\\/test_calendar\\/events\\/[^/]+\\/${INSTANCE_SLUG_PATTERN}$`),
      { timeout: 10000, waitUntil: 'commit' },
    );

    // Verify event detail page renders
    const detailTitle = page.locator('h1');
    await expect(detailTitle).toBeVisible({ timeout: 10000 });

    // Verify the title matches
    if (eventTitle) {
      await expect(detailTitle).toContainText(eventTitle.trim());
    }

    // Verify breadcrumb navigation back to calendar exists
    const breadcrumb = page.locator('.breadcrumb a, p.breadcrumb a');
    await expect(breadcrumb).toBeVisible();
  });

  test('should restore the calendar page title after Back from an event', async ({ page }) => {
    await expect(page).toHaveTitle(/\| Pavillion$/, { timeout: 10000 });
    const calendarTitle = await page.title();

    const eventLinks = page.locator('li.day-event-item h3 a');
    await expect(eventLinks.first()).toBeVisible({ timeout: 15000 });

    // In-SPA navigation to the event page, which sets its own title.
    await eventLinks.first().click();
    await expect(page).not.toHaveTitle(calendarTitle, { timeout: 10000 });

    // Back re-shows the calendar from the store's cached events; the title
    // must follow it rather than keep the event's.
    await page.goBack();
    await expect(page).toHaveTitle(calendarTitle, { timeout: 10000 });
  });

  test('should title the dateless event page after the event', async ({ page }) => {
    const eventLinks = page.locator('li.day-event-item h3 a');
    await expect(eventLinks.first()).toBeVisible({ timeout: 15000 });

    const eventTitle = (await eventLinks.first().textContent())?.trim() ?? '';
    const href = await eventLinks.first().getAttribute('href');
    expect(href).toMatch(new RegExp(`/events/[^/]+/${INSTANCE_SLUG_PATTERN}$`));

    // Strip the date slug: the dateless event page is a separate view from the
    // dated one and must title itself the same way.
    const datelessPath = href!.replace(new RegExp(`/${INSTANCE_SLUG_PATTERN}$`), '');
    await page.goto(env.baseURL + datelessPath);

    await expect(page.locator('h1.event-title')).toHaveText(eventTitle, { timeout: 10000 });
    await expect(page).toHaveTitle(`${eventTitle} | Pavillion`, { timeout: 10000 });
  });

  // Only a visitor who cannot edit the calendar is shown the report link. The
  // scan is scoped to it: accent-coloured text on these pages is a separate matter.
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`should keep the report link readable in the ${colorScheme} theme`, async ({ page }) => {
      const eventLink = page.locator('li.day-event-item h3 a').first();
      await expect(eventLink).toBeVisible({ timeout: 15000 });
      const datedPath = (await eventLink.getAttribute('href'))!;
      const datelessPath = datedPath.replace(new RegExp(`/${INSTANCE_SLUG_PATTERN}$`), '');
      await page.emulateMedia({ colorScheme });

      for (const path of [datedPath, datelessPath]) {
        await page.goto(env.baseURL + path);
        const reportLink = page.locator('.report-link');
        await expect(reportLink).toBeVisible({ timeout: 10000 });
        const restingColor = await reportLink.evaluate(el => getComputedStyle(el).color);
        await expectReadableReportLink(page);

        await reportLink.hover();
        await expect(reportLink).not.toHaveCSS('color', restingColor);
        // Let the colour transition finish before scanning.
        await reportLink.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
        await expectReadableReportLink(page);
      }
    });
  }
});

/** The report link was scanned for contrast and passed. */
async function expectReadableReportLink(page: Page): Promise<void> {
  const { violations, passes } = await new AxeBuilder({ page })
    .include('.report-link')
    .withRules(['color-contrast'])
    .analyze();
  expect(violations.flatMap(violation => violation.nodes.map(node => node.failureSummary))).toEqual([]);
  expect(passes.map(pass => pass.id)).toEqual(['color-contrast']);
}

/**
 * A dated event link names the occurrence's start, so a link shared before
 * the owner changes the time names a start that no longer exists. Each case
 * creates its own event through the API, changes it the way an owner would,
 * and opens the address handed out before the change.
 */
test.describe('Dated links after a time change', () => {
  const ZONE = 'America/Chicago';

  // The page formats dates in the browser's zone; the same instant can fall on
  // a different day, or year, there than in ZONE.
  test.use({ timezoneId: ZONE });

  // test_calendar, owned by the seeded admin.
  const CALENDAR_ID = 'c71f5c9e-7a3d-4e5f-8e1a-66c3612a05f3';
  let token: string;

  type ScheduleInput = { start: DateTime; frequency?: 'weekly' };

  /** The local day `days` from now in the event's zone, at `hour:minute`. */
  function at(days: number, hour: number, minute: number = 0): DateTime {
    return DateTime.now().setZone(ZONE).plus({ days }).set({ hour, minute, second: 0, millisecond: 0 });
  }

  function schedulePayload(input: ScheduleInput, id?: string): Record<string, unknown> {
    return {
      ...(id ? { id } : {}),
      start: input.start.toISO(),
      eventEndTime: input.start.plus({ hours: 2 }).toISO(),
      timezone: ZONE,
      frequency: input.frequency ?? null,
      interval: input.frequency ? 1 : 0,
      count: 0,
    };
  }

  async function createEvent(name: string, schedules: ScheduleInput[]): Promise<{ id: string; scheduleIds: string[] }> {
    const response = await axios.post(
      `${env.baseURL}/api/v1/events`,
      {
        calendarId: CALENDAR_ID,
        content: { en: { name } },
        schedules: schedules.map(s => schedulePayload(s)),
      },
      { headers: { Authorization: `Bearer ${token}` } },
    );
    return { id: response.data.id, scheduleIds: response.data.schedules.map((s: { id: string }) => s.id) };
  }

  /** Moves the event's one schedule, as the owner does in the editor. */
  async function moveSchedule(eventId: string, scheduleId: string, name: string, to: ScheduleInput): Promise<void> {
    await axios.put(
      `${env.baseURL}/api/v1/events/${eventId}`,
      {
        calendarId: CALENDAR_ID,
        content: { en: { name } },
        schedules: [schedulePayload(to, scheduleId)],
      },
      { headers: { Authorization: `Bearer ${token}` } },
    );
  }

  /** The event's current dated slug, read from the public calendar listing. */
  async function currentSlug(eventId: string): Promise<string> {
    const response = await axios.get(`${env.baseURL}/api/public/v1/calendar/test_calendar/events`);
    const starts = (response.data as Array<{ start: string; event: { id: string } }>)
      .filter(instance => instance.event.id === eventId)
      .map(instance => instance.start);
    expect(starts).toHaveLength(1);
    return formatInstanceSlug(DateTime.fromISO(starts[0]));
  }

  function datedPath(calendar: string, eventId: string, slug: string): string {
    return `/${calendar}/events/${eventId}/${slug}`;
  }

  async function expectNoNotFound(page: Page): Promise<void> {
    await expect(page.getByRole('heading', { name: 'Not Found' })).toHaveCount(0);
  }

  test.beforeAll(async () => {
    const login = await axios.post(`${env.baseURL}/api/auth/v1/login`, {
      email: 'admin@pavillion.dev',
      password: 'admin',
    });
    token = login.data;
  });

  test('opens a one-off event\'s old link on its new date', async ({ page }) => {
    const name = 'Moved Supper';
    const event = await createEvent(name, [{ start: at(20, 18) }]);
    const oldSlug = await currentSlug(event.id);

    await moveSchedule(event.id, event.scheduleIds[0], name, { start: at(23, 10, 30) });
    const newSlug = await currentSlug(event.id);
    expect(newSlug).not.toBe(oldSlug);

    await page.goto(env.baseURL + datedPath('test_calendar', event.id, oldSlug));

    await expect(page.locator('h1.instance-title')).toHaveText(name, { timeout: 10000 });
    await expect(page).toHaveURL(new RegExp(`${datedPath('test_calendar', event.id, newSlug)}$`));
    await expectNoNotFound(page);
  });

  test('opens a one-off event moved within its day on its new time', async ({ page }) => {
    const name = 'Earlier Supper';
    const event = await createEvent(name, [{ start: at(20, 18) }]);
    const oldSlug = await currentSlug(event.id);

    await moveSchedule(event.id, event.scheduleIds[0], name, { start: at(20, 10, 30) });
    const newSlug = await currentSlug(event.id);

    await page.goto(env.baseURL + datedPath('test_calendar', event.id, oldSlug));

    await expect(page.locator('h1.instance-title')).toHaveText(name, { timeout: 10000 });
    await expect(page).toHaveURL(new RegExp(`${datedPath('test_calendar', event.id, newSlug)}$`));
  });

  test('opens a series\' old link on that day\'s new time', async ({ page }) => {
    const name = 'Weekly Choir';
    const event = await createEvent(name, [{ start: at(14, 18), frequency: 'weekly' }]);
    const linkedOccurrence = at(21, 18);

    await moveSchedule(event.id, event.scheduleIds[0], name, { start: at(14, 10, 30), frequency: 'weekly' });

    await page.goto(env.baseURL + datedPath('test_calendar', event.id, formatInstanceSlug(linkedOccurrence)));

    await expect(page.locator('h1.instance-title')).toHaveText(name, { timeout: 10000 });
    await expect(page).toHaveURL(new RegExp(`${datedPath('test_calendar', event.id, formatInstanceSlug(at(21, 10, 30)))}$`));
  });

  test('opens a series on its undated page, with a note, for a date it never had', async ({ page }) => {
    const name = 'Weekly Reading';
    const event = await createEvent(name, [{ start: at(14, 18), frequency: 'weekly' }]);
    const neverOccurred = at(16, 18);

    await page.goto(env.baseURL + datedPath('test_calendar', event.id, formatInstanceSlug(neverOccurred)));

    await expect(page.locator('h1.event-title')).toHaveText(name, { timeout: 10000 });
    await expect(page).toHaveURL(new RegExp(`/test_calendar/events/${event.id}$`));
    const note = page.locator('p[role="status"].event-note');
    await expect(note).toBeVisible();
    await expect(note).toContainText(String(neverOccurred.year));
    await expectNoNotFound(page);
  });

  test('opens an event with two dates that day on its undated page, with a note', async ({ page }) => {
    const name = 'Two Sittings';
    const event = await createEvent(name, [{ start: at(18, 10) }, { start: at(18, 15) }]);

    await page.goto(env.baseURL + datedPath('test_calendar', event.id, formatInstanceSlug(at(18, 18))));

    await expect(page.locator('h1.event-title')).toHaveText(name, { timeout: 10000 });
    await expect(page.locator('p[role="status"].event-note')).toBeVisible();
  });

  test('stays Not Found for an event the link\'s calendar does not show', async ({ page }) => {
    const event = await createEvent('Elsewhere Supper', [{ start: at(20, 18) }]);
    const path = datedPath('testuser_calendar', event.id, formatInstanceSlug(at(21, 18)));

    await page.goto(env.baseURL + path);

    await expect(page.getByRole('heading', { name: 'Not Found' })).toBeVisible({ timeout: 10000 });
    await expect(page).toHaveURL(new RegExp(`${path}$`));
  });
});

/**
 * The root-URL routing contract (DEC-018), proved through the real server
 * rather than a mounted router: the discovery page answers at /discover, a
 * calendar answers at its own root URL, and every legacy /view shape answers
 * 301 with a same-origin Location.
 *
 * The unit tier (src/server/common/test/app_routes.test.ts) already covers the
 * route table exhaustively. What only this tier can show is that a redirect
 * target actually resolves: the 301 lands on a URL the site SPA has a route
 * for, in a real browser, after the full middleware stack has run.
 */
test.describe('Root URLs and legacy /view redirects', () => {
  /**
   * Issue a request without following redirects and return the status and
   * Location header, so a redirect is asserted by the response itself rather
   * than by whatever page happens to render at the end of the chain.
   */
  async function redirectFor(
    request: APIRequestContext,
    path: string,
  ): Promise<{ status: number; location: string | undefined }> {
    const response = await request.get(env.baseURL + path, { maxRedirects: 0 });
    return { status: response.status(), location: response.headers()['location'] };
  }

  test('serves the discovery page at /discover', async ({ page }) => {
    const response = await page.goto(env.baseURL + '/discover');
    expect(response?.status()).toBe(200);

    // The discovery heading and its subheading render regardless of how many
    // calendars the seeded instance lists, so this holds for the empty state too.
    await expect(page.locator('h1.discovery-title')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('h2.discovery-subheading')).toBeVisible();
  });

  test('restores the discovery scroll position on Back once the list has rendered', async ({ page }) => {
    // Short enough that the seeded calendar list overflows the window.
    await page.setViewportSize({ width: 1280, height: 400 });
    await page.goto(env.baseURL + '/discover');
    const tiles = page.locator('a.discovery-tile');
    await expect(tiles.first()).toBeVisible({ timeout: 10000 });

    const savedY = await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      return window.scrollY;
    });
    expect(savedY).toBeGreaterThan(0);

    await tiles.last().click();
    await expect(page.locator('h1.discovery-title')).toHaveCount(0, { timeout: 10000 });

    // Discovery refetches its list on every mount. Delaying that response keeps
    // the page at loading-frame height for longer than the router's tick, which
    // is the window in which an unheld saved position gets clamped.
    await page.route(/\/api\/public\/v1\/calendars(\?|$)/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 750));
      await route.continue();
    });

    await page.goBack();
    await expect(tiles.first()).toBeVisible({ timeout: 10000 });
    await expect.poll(() => page.evaluate(() => window.scrollY), { timeout: 5000 }).toBe(savedY);
  });

  test('serves a calendar at its root URL', async ({ page }) => {
    const response = await page.goto(env.baseURL + '/test_calendar');
    expect(response?.status()).toBe(200);

    // The calendar page renders its own h1 and is not the discovery page.
    await expect(page.locator('h1')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('h1.discovery-title')).toHaveCount(0);
    await expect(page.locator('#public-event-search')).toBeVisible({ timeout: 10000 });
  });

  // Each legacy shape redirects exactly once, to its final destination. A
  // default-locale prefix is dropped in the same hop as the /view segment, so
  // /en/view/test_calendar must not stop at /test_calendar via /en/test_calendar.
  const redirectCases: { from: string; to: string; why: string }[] = [
    { from: '/view', to: '/discover', why: 'bare /view carries no calendar' },
    { from: '/view/', to: '/discover', why: 'trailing slash, still no calendar' },
    { from: '/view/test_calendar', to: '/test_calendar', why: 'calendar moves to the root' },
    {
      from: '/view/test_calendar/events/abc/20260101-1200',
      to: '/test_calendar/events/abc/20260101-1200',
      why: 'the whole tail is preserved',
    },
    { from: '/es/view/test_calendar', to: '/es/test_calendar', why: 'a non-default locale prefix survives' },
    { from: '/en/view/test_calendar', to: '/test_calendar', why: 'the default locale prefix is dropped in the same hop' },
    { from: '/en/view', to: '/discover', why: 'default locale + bare /view, one hop' },
    { from: '/es/view', to: '/es/discover', why: 'non-default locale + bare /view' },
    { from: '/en', to: '/discover', why: 'a bare default-locale root has no page of its own' },
    { from: '/es', to: '/es/discover', why: 'a bare locale root lands on that locale discovery page' },
  ];

  for (const { from, to, why } of redirectCases) {
    test(`301s ${from} to ${to} (${why})`, async ({ request }) => {
      const { status, location } = await redirectFor(request, from);

      expect(status).toBe(301);
      expect(location).toBe(to);
    });
  }

  test('re-attaches a query string verbatim, repeated parameters included', async ({ request }) => {
    const { status, location } = await redirectFor(
      request,
      '/view/test_calendar?categories=one&categories=two&search=fair',
    );

    expect(status).toBe(301);
    // Verbatim means lossless: a repeated parameter survives as two entries,
    // which a parse-and-rebuild of req.query would have collapsed to one.
    expect(location).toBe('/test_calendar?categories=one&categories=two&search=fair');
  });

  test('cannot be steered off-origin by a doubled slash', async ({ request, page }) => {
    // Express does not collapse repeated slashes, so without the same-origin
    // normalisation this would answer Location: //evil.com — a protocol-relative
    // URL the browser resolves against evil.com.
    const { status, location } = await redirectFor(request, '/view//evil.com');

    expect(status).toBe(301);
    expect(location).toBe('/evil.com');
    expect(location?.startsWith('//')).toBe(false);

    // And prove it in the browser: following the redirect stays on this origin.
    await page.goto(env.baseURL + '/view//evil.com');
    expect(new URL(page.url()).origin).toBe(new URL(env.baseURL).origin);
  });

  test('lands a legacy calendar URL on the rendered root page', async ({ page }) => {
    // End-to-end proof that the redirect target is a URL the site SPA can
    // actually route: the calendar page renders after the hop, not a blank shell.
    await page.goto(env.baseURL + '/view/test_calendar');

    expect(page.url()).toBe(env.baseURL + '/test_calendar');
    await expect(page.locator('h1')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#public-event-search')).toBeVisible({ timeout: 10000 });
  });
});
