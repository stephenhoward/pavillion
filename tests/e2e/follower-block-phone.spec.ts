import { test, expect, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import axios from 'axios';
import { MULTI_CALENDAR_USER, loginAsAdmin } from './helpers/auth';
import {
  ADMIN_CALENDAR_ID,
  ADMIN_CALENDAR_URL_NAME,
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  LOCAL_DOMAIN,
  TESTUSER_CALENDAR_ID,
  TESTUSER_CALENDAR_URL_NAME,
  TESTUSER_EMAIL,
  TESTUSER_PASSWORD,
  loginViaApi,
} from './helpers/notification-fixtures';
import { WCAG_TAGS } from './helpers/settings-nav';
import { startTestServer, TestEnvironment } from './helpers/test-server';

/**
 * E2E Tests: removing and blocking a follower on a phone
 *
 * An owner removes and blocks a follower, sees it under "Removed followers",
 * and undoes it. The follower is another calendar on the same instance, so
 * the Reject and the later follow run through the server's own federation
 * path. Undo lifts the block only: the follower comes back by following again.
 *
 * Two calendars follow the admin's. The flow removes and restores one; the
 * other is blocked during setup, so both lists have a row in the axe scans.
 *
 * Runs in the WebKit (iPhone 13) project only: it taps, which Chromium's
 * project has no touch for, and keeps the device's own viewport.
 */

const FOLLOWER = `${TESTUSER_CALENDAR_URL_NAME}@${LOCAL_DOMAIN}`;

/** Seeded calendar of MULTI_CALENDAR_USER. */
const BLOCKED_CALENDAR_ID = 'c8569a35-dccb-4f97-a214-a4dec6c84262';
const BLOCKED_FOLLOWER = `multicalendar_calendar@${LOCAL_DOMAIN}`;

/** A Follow and a Reject are both applied after the request that caused them. */
const POLL = { timeout: 20000 };

/**
 * The feed page's tab bar, drawn by the shared tab-button mixin, misses 4.5:1
 * for the selected tab in light mode (3.41:1, pv-jqa4) and for the others in
 * dark mode (3.16:1, pv-w6w23). Drop each entry when its bead lands.
 */
const KNOWN_TAB_CONTRAST = {
  light: '[role="tab"][aria-selected="true"]',
  dark: '[role="tab"][aria-selected="false"]',
} as const;

let env: TestEnvironment;
let adminToken: string;
let followerToken: string;

// One server, tests in order: the flow changes the lists the scans read.
test.describe.configure({ mode: 'default' });

const auth = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

/** Follow the admin's calendar. Rejects on any error status, 409 included. */
async function followAdminCalendar(token: string, calendarId: string): Promise<void> {
  await axios.post(
    `${env.baseURL}/api/v1/social/follows`,
    { calendarId, remoteCalendar: `${ADMIN_CALENDAR_URL_NAME}@${LOCAL_DOMAIN}` },
    auth(token),
  );
}

/** The admin calendar's followers, as the API lists them. */
async function listFollowers(): Promise<{ id: string; calendarActorId: string }[]> {
  const response = await axios.get(
    `${env.baseURL}/api/v1/social/followers?calendarId=${ADMIN_CALENDAR_ID}`,
    auth(adminToken),
  );
  return response.data;
}

async function expectFollower(name: string): Promise<void> {
  await expect.poll(
    async () => (await listFollowers()).map(({ calendarActorId }) => calendarActorId),
    POLL,
  ).toContain(name);
}

/** The followers tab's controls. */
function followersPage(page: Page) {
  const panel = page.getByRole('tabpanel', { name: 'Followers', exact: true });
  const removed = panel.getByRole('region', { name: 'Removed followers', exact: true });
  return {
    removeButton: (name: string): Locator =>
      panel.getByRole('button', { name: `Remove and block ${name}`, exact: true }),
    undoButton: (name: string): Locator =>
      removed.getByRole('button', { name: `Undo removing ${name}`, exact: true }),
    status: panel.getByRole('status'),
    dialog: page.getByRole('dialog', { name: 'Remove and block this follower?', exact: true }),
  };
}

/** Load the feed page and open its Followers tab, with both lists loaded. */
async function openFollowers(page: Page): Promise<ReturnType<typeof followersPage>> {
  // Until the request answers, an empty list says nothing about the followers.
  const loaded = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/v1/social/followers' && response.ok());
  await page.goto(`${env.baseURL}/feed/${ADMIN_CALENDAR_URL_NAME}`);
  await loaded;
  await page.getByRole('tab', { name: 'Followers', exact: true }).tap();

  const followers = followersPage(page);
  await expect(followers.undoButton(BLOCKED_FOLLOWER)).toBeEnabled();
  return followers;
}

/** Each violation as "rule: targets", so a failure names the selector. */
async function axeViolations(page: Page, exclude: string): Promise<string[]> {
  // A colour still in transition measures as neither of its two values.
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map(({ finished }) => finished)));
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).exclude(exclude).analyze();
  return results.violations.map(
    ({ id, nodes }) => `${id}: ${nodes.map(({ target }) => target.join(' ')).join(', ')}`,
  );
}

test.describe('Remove and block a follower on a phone', () => {
  test.beforeAll(async () => {
    env = await startTestServer({ extraEnv: { LOCAL_DOMAIN } });
    adminToken = await loginViaApi(env.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    followerToken = await loginViaApi(env.baseURL, TESTUSER_EMAIL, TESTUSER_PASSWORD);
    const blockedToken = await loginViaApi(env.baseURL, MULTI_CALENDAR_USER.email, MULTI_CALENDAR_USER.password);

    await followAdminCalendar(followerToken, TESTUSER_CALENDAR_ID);
    await expectFollower(FOLLOWER);
    await followAdminCalendar(blockedToken, BLOCKED_CALENDAR_ID);
    await expectFollower(BLOCKED_FOLLOWER);

    const toBlock = (await listFollowers()).find(({ calendarActorId }) => calendarActorId === BLOCKED_FOLLOWER);
    await axios.post(
      `${env.baseURL}/api/v1/social/followers/${toBlock!.id}/block`,
      { calendarId: ADMIN_CALENDAR_ID },
      auth(adminToken),
    );
  });

  test.afterAll(async () => {
    await env?.cleanup();
  });

  for (const theme of ['light', 'dark'] as const) {
    test.describe(`axe (${theme})`, () => {
      test.use({ colorScheme: theme });

      test('the followers page and the open confirmation have no violations', async ({ page }) => {
        await loginAsAdmin(page, env.baseURL);
        const followers = await openFollowers(page);
        await expect(followers.removeButton(FOLLOWER)).toBeEnabled();

        expect(await axeViolations(page, KNOWN_TAB_CONTRAST[theme]), 'followers page').toEqual([]);

        await followers.removeButton(FOLLOWER).tap();
        await expect(followers.dialog).toBeVisible();

        expect(await axeViolations(page, KNOWN_TAB_CONTRAST[theme]), 'confirmation open').toEqual([]);
      });
    });
  }

  test('removes and blocks a follower, undoes it, and the follower can follow again', async ({ page }) => {
    await loginAsAdmin(page, env.baseURL);
    let followers = await openFollowers(page);

    await followers.removeButton(FOLLOWER).tap();
    await expect(followers.dialog).toContainText(FOLLOWER);
    await followers.dialog.getByRole('button', { name: 'Remove and block', exact: true }).tap();

    await expect(followers.dialog).toHaveCount(0);
    await expect(followers.status).toHaveText(`${FOLLOWER} was removed and blocked.`);
    await expect(followers.undoButton(FOLLOWER)).toBeVisible();
    await expect(followers.removeButton(FOLLOWER)).toHaveCount(0);

    await followers.undoButton(FOLLOWER).tap();

    await expect(followers.status).toHaveText(`Your calendar no longer blocks ${FOLLOWER}.`);
    await expect(followers.undoButton(FOLLOWER)).toHaveCount(0);
    await expect(followers.removeButton(FOLLOWER)).toHaveCount(0);

    // The Reject reaches the follower's calendar after the block returns. Until
    // its own follow is gone, following again answers 409.
    await expect.poll(async () => {
      const response = await axios.get(
        `${env.baseURL}/api/v1/social/follows?calendarId=${TESTUSER_CALENDAR_ID}`,
        auth(followerToken),
      );
      return response.data;
    }, POLL).toEqual([]);

    followers = await openFollowers(page);
    await expect(followers.undoButton(FOLLOWER)).toHaveCount(0);
    await expect(followers.removeButton(FOLLOWER)).toHaveCount(0);

    await followAdminCalendar(followerToken, TESTUSER_CALENDAR_ID);
    await expectFollower(FOLLOWER);

    followers = await openFollowers(page);
    await expect(followers.removeButton(FOLLOWER)).toBeVisible();
    await expect(followers.undoButton(FOLLOWER)).toHaveCount(0);
  });
});
