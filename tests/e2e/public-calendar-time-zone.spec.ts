import { test, expect, type Page } from '@playwright/test';
import axios from 'axios';
import { DateTime } from 'luxon';
import { startTestServer, TestEnvironment } from './helpers/test-server';

/**
 * E2E Tests: a date range on the public calendar covers whole days in the
 * visitor's time zone, behind and ahead of the server's UTC.
 */

// test_calendar, owned by the seeded admin.
const CALENDAR_ID = 'c71f5c9e-7a3d-4e5f-8e1a-66c3612a05f3';

let env: TestEnvironment;
let token: string;

test.beforeAll(async () => {
  env = await startTestServer({ extraEnv: { TZ: 'UTC' } });
  const login = await axios.post(`${env.baseURL}/api/auth/v1/login`, {
    email: 'admin@pavillion.dev',
    password: 'admin',
  });
  token = login.data;
});

test.afterAll(async () => {
  await env?.cleanup();
});

async function createEvent(name: string, start: DateTime): Promise<void> {
  await axios.post(
    `${env.baseURL}/api/v1/events`,
    {
      calendarId: CALENDAR_ID,
      content: { en: { name } },
      schedules: [{
        start: start.toISO(),
        eventEndTime: start.plus({ minutes: 20 }).toISO(),
        timezone: start.zoneName,
        frequency: null,
        interval: 0,
        count: 0,
      }],
    },
    { headers: { Authorization: `Bearer ${token}` } },
  );
}

/** Picks `day` as both ends of the custom date range. */
async function pickOneDay(page: Page, day: DateTime): Promise<void> {
  await page.goto(`${env.baseURL}/test_calendar`);
  await page.locator('.date-filter-button').click();
  await page.locator('.date-pill.calendar-pill').click();
  const dateInputs = page.locator('.date-input');
  await dateInputs.first().fill(day.toISODate()!);
  await dateInputs.last().fill(day.toISODate()!);
}

async function expectUnderDay(page: Page, day: DateTime, eventName: string): Promise<void> {
  const section = page.locator('section.day-section').filter({
    has: page.getByRole('heading', { level: 2, name: day.setLocale('en').toFormat('cccc, LLLL d'), exact: true }),
  });
  await expect(section.getByText(eventName)).toBeVisible({ timeout: 15000 });
}

test.describe('a visitor behind UTC', () => {
  const ZONE = 'America/Los_Angeles';
  test.use({ timezoneId: ZONE });

  test('picking one day lists its evening events and not the evening before', async ({ page }) => {
    const day = DateTime.now().setZone(ZONE).startOf('day').plus({ days: 20 });
    await createEvent('LA Afternoon Market', day.set({ hour: 16 }));
    await createEvent('LA Late Show', day.set({ hour: 23, minute: 30 }));
    await createEvent('LA Show The Night Before', day.minus({ days: 1 }).set({ hour: 23, minute: 30 }));

    await pickOneDay(page, day);

    await expectUnderDay(page, day, 'LA Afternoon Market');
    await expectUnderDay(page, day, 'LA Late Show');
    await expect(page.getByText('LA Show The Night Before')).toHaveCount(0);
  });
});

test.describe('a visitor ahead of UTC', () => {
  const ZONE = 'Europe/Berlin';
  test.use({ timezoneId: ZONE });

  test('picking one day lists its first hour and not the next day\'s', async ({ page }) => {
    const day = DateTime.now().setZone(ZONE).startOf('day').plus({ days: 20 });
    await createEvent('Berlin Night Walk', day.set({ hour: 0, minute: 30 }));
    await createEvent('Berlin Walk The Next Night', day.plus({ days: 1 }).set({ hour: 0, minute: 30 }));

    await pickOneDay(page, day);

    await expectUnderDay(page, day, 'Berlin Night Walk');
    await expect(page.getByText('Berlin Walk The Next Night')).toHaveCount(0);
  });
});
