import { test, expect } from '@playwright/test';
import axios from 'axios';
import { TEST_FRESH_USER } from './helpers/auth';
import { extractLinkFromEmail, waitForEmail } from './helpers/emails';
import { startTestServer, TestEnvironment } from './helpers/test-server';

/**
 * E2E Tests: setting a new password on a phone when the request is cut
 *
 * A person opens the link from the reset email and submits a new password, but
 * the connection drops before the server answers. They must stay on the page,
 * be told the password was not changed, and be able to submit again without
 * retyping it. The full reset flow without a failure is in auth-flows.spec.ts.
 *
 * Runs in the WebKit (iPhone 13) project only: a dropped connection is mostly
 * a phone's problem, and one run there is enough. It taps, which Chromium's
 * project has no touch for, and keeps the device's own viewport.
 */

const NEW_PASSWORD = 'NewSecurePass123!';

let env: TestEnvironment;

test.describe('Password reset on a phone', () => {
  test.beforeAll(async () => {
    env = await startTestServer();
  });

  test.afterAll(async () => {
    await env?.cleanup();
  });

  test('a cut set-password request keeps the person and their entries on the page, and a retry works', async ({ page }) => {
    await axios.post(`${env.baseURL}/api/auth/v1/reset-password`, { email: TEST_FRESH_USER.email });
    const email = await waitForEmail(env.baseURL, TEST_FRESH_USER.email);
    const code = extractLinkFromEmail(email, /[?&]code=([a-zA-Z0-9_-]+)/);
    expect(code, 'reset email carries a code').toBeTruthy();

    // Cut only the POST that sets the password. The link check is a GET on the
    // same path and must reach the server for the form to appear.
    const setPasswordRoute = '**/api/auth/v1/reset-password/*';
    await page.route(setPasswordRoute, (route) =>
      route.request().method() === 'POST' ? route.abort() : route.continue());

    await page.goto(`${env.baseURL}/auth/password?code=${code}`);
    const newPassword = page.locator('#new-password');
    const confirmPassword = page.locator('#confirm-password');
    const submit = page.getByRole('button', { name: 'Reset Password', exact: true });

    await newPassword.fill(NEW_PASSWORD);
    await confirmPassword.fill(NEW_PASSWORD);
    await submit.tap();

    await expect(page.getByRole('alert')).toHaveText('Your password was not changed. Please try again.');
    await expect(page).toHaveURL((url) => url.pathname === '/auth/password');
    await expect(newPassword).toHaveValue(NEW_PASSWORD);
    await expect(confirmPassword).toHaveValue(NEW_PASSWORD);

    await page.unroute(setPasswordRoute);
    await submit.tap();
    await expect(page).toHaveURL((url) => url.pathname === '/auth/login');
  });
});
