import { test, expect, type Page } from '@playwright/test';
import axios from 'axios';
import { MIN_PASSWORD_LENGTH } from '@/common/validation/password';
import { TEST_ADMIN, waitForPostLoginUrl } from './helpers/auth';
import { expectLegible, expectThemedSurface, MIN_NORMAL_TEXT_CONTRAST, type Theme } from './helpers/color-mode';
import { ADMIN_CALENDAR_ID, ADMIN_CALENDAR_URL_NAME, loginViaApi } from './helpers/notification-fixtures';
import { startTestServer, TestEnvironment } from './helpers/test-server';
import { clearEmails, waitForEmail, extractLinkFromEmail } from './helpers/emails';
import {
  adminLeaf,
  DESKTOP,
  gotoSettings,
  logOutButton,
  PHONE,
  settingsLeaf,
  settingsList,
  settingsRootList,
  settingsTree,
} from './helpers/settings-nav';

/**
 * E2E Tests: Authentication Workflows
 *
 * Tests the complete authentication lifecycle:
 * - Login with valid credentials (redirect to /calendar)
 * - Login with wrong credentials (error message)
 * - Login with missing fields (validation message)
 * - Registration flow (submit email, verify success, check email sent)
 * - Accepting an invitation (from the instance admin, from a calendar owner) signs the person in
 * - Contrast of the accept page and the Sign in "account created" notice, light and dark
 * - Password reset full flow (request, email, code, new password, login)
 * - Logout (clear session, redirect to login)
 *
 * Uses isolated test server with in-memory database for true test isolation.
 * Tests run serially within this file to share the same test server instance.
 */

let env: TestEnvironment;

test.describe.configure({ mode: 'serial' });

test.describe('Authentication Workflows', () => {
  test.beforeAll(async () => {
    console.log('[Test] Starting test server...');
    try {
      env = await startTestServer();
      console.log(`[Test] Server started successfully at ${env.baseURL}`);
    }
    catch (error) {
      console.error('[Test] Failed to start server:', error);
      throw error;
    }
  });

  test.afterAll(async () => {
    console.log('[Test] Cleaning up test server...');
    if (env?.cleanup) {
      await env.cleanup();
    }
  });

  test.describe('Login', () => {
    test('should redirect to the current calendar on successful login', async ({ page }) => {
      await page.goto(env.baseURL + '/auth/login');

      await page.locator('#login-email').fill(TEST_ADMIN.email);
      await page.locator('#login-password').fill(TEST_ADMIN.password);
      await page.getByRole('button', { name: 'Sign in' }).click();

      await waitForPostLoginUrl(page);
      await expect(page).toHaveURL(/\/calendar\/test_calendar$/);
    });

    test('should show error message with wrong credentials', async ({ page }) => {
      await page.goto(env.baseURL + '/auth/login');

      await page.locator('#login-email').fill(TEST_ADMIN.email);
      await page.locator('#login-password').fill('wrongpassword');
      await page.getByRole('button', { name: 'Sign in' }).click();

      // The ErrorAlert component uses role="alert" and class "error-alert"
      const errorAlert = page.locator('[role="alert"]');
      await expect(errorAlert).toBeVisible({ timeout: 5000 });
      await expect(errorAlert).toContainText('bad sign in');
    });

    test('should show validation message when fields are missing', async ({ page }) => {
      await page.goto(env.baseURL + '/auth/login');

      // Submit with empty fields
      await page.getByRole('button', { name: 'Sign in' }).click();

      const errorAlert = page.locator('[role="alert"]');
      await expect(errorAlert).toBeVisible({ timeout: 5000 });
      await expect(errorAlert).toContainText('missing email or password');
    });
  });

  test.describe('Registration', () => {
    test('should submit registration and show success message', async ({ page }) => {
      // First, log in as admin to set registration mode to 'open'
      await page.goto(env.baseURL + '/auth/login');
      await page.locator('#login-email').fill(TEST_ADMIN.email);
      await page.locator('#login-password').fill(TEST_ADMIN.password);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await waitForPostLoginUrl(page);

      // Navigate to admin settings page to set registration mode
      await gotoSettings(page, env.baseURL, adminLeaf('settings'));
      await expect(page).toHaveURL(new RegExp(adminLeaf('settings').path + '$'));

      // Find and change registration mode to 'open'
      const registrationSelect = page.locator('select#registrationMode');
      await registrationSelect.selectOption('open');

      // Click the Save Settings button within the Instance Settings section
      const instanceSettingsForm = page.getByLabel('Instance Settings');
      await instanceSettingsForm.getByRole('button', { name: 'Save Settings' }).click();
      await expect(instanceSettingsForm.locator('.message-success')).toBeVisible({ timeout: 5000 });

      // Clear emails before registration
      await clearEmails(env.baseURL);

      // Now navigate to register page (logged-out page)
      await page.goto(env.baseURL + '/auth/register');

      const registerEmail = `newuser-${Date.now()}@example.com`;
      const emailInput = page.locator('#register-email');
      await expect(emailInput).toBeVisible({ timeout: 5000 });

      await emailInput.fill(registerEmail);
      await page.getByRole('button', { name: 'Create an account' }).click();

      // Verify success message appears
      const successMessage = page.locator('.success-message');
      await expect(successMessage).toBeVisible({ timeout: 10000 });
      await expect(successMessage).toContainText('receive an email');

      // Verify email was sent via test endpoint
      const email = await waitForEmail(env.baseURL, registerEmail, { timeout: 10000 });
      expect(email).toBeTruthy();
      expect(email.to).toContain(registerEmail);
    });
  });

  test.describe('Accept invitation', () => {
    const INVITEE_PASSWORD = 'InviteeSecure123!';

    /**
     * Invite an address through the API and return the code from the email it
     * was sent. Signs in with the seeded admin password, so it only works
     * before the Password Reset tests change it.
     */
    async function inviteAndReadCode(invitePath: string, email: string): Promise<string> {
      const adminToken = await loginViaApi(env.baseURL, TEST_ADMIN.email, TEST_ADMIN.password);
      await axios.post(
        `${env.baseURL}${invitePath}`,
        { email },
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );

      const message = await waitForEmail(env.baseURL, email);
      const code = extractLinkFromEmail(message, /\/auth\/invitation\?code=([a-f0-9]+)/);
      expect(code, `invitation link in the email to ${email}`).toBeTruthy();
      return code!;
    }

    /** Invite as the instance admin, with no calendar attached. */
    const inviteFromAdmin = (email: string) => inviteAndReadCode('/api/v1/admin/invitations', email);

    /** Invite as the owner of the admin's calendar, to edit that calendar. */
    const inviteFromCalendarOwner = (email: string) =>
      inviteAndReadCode(`/api/v1/calendars/${ADMIN_CALENDAR_ID}/editors`, email);

    /** Open the accept page and wait until it shows whose account it is. */
    async function openInvitation(page: Page, code: string, email: string) {
      await page.goto(`${env.baseURL}/auth/invitation?code=${code}`);
      await expect(page.getByRole('textbox', { name: 'Email' })).toHaveValue(email, { timeout: 10000 });
    }

    async function createAccount(page: Page) {
      await page.locator('#invite-password').fill(INVITEE_PASSWORD);
      await page.locator('#invite-password2').fill(INVITEE_PASSWORD);
      await page.getByRole('button', { name: 'Create Account' }).click();
      await waitForPostLoginUrl(page);
    }

    test('an admin invitation shows the email and password rules, then lands signed in', async ({ page }) => {
      const email = 'admin-invitee@example.com';
      await openInvitation(page, await inviteFromAdmin(email), email);

      await expect(page.getByRole('textbox', { name: 'Email' })).toBeVisible();
      await expect(page.getByText(`At least ${MIN_PASSWORD_LENGTH} characters`)).toBeVisible();

      await createAccount(page);

      // An account with no calendars stays on the bare /calendar empty state.
      await expect(page).toHaveURL(/\/calendar$/);
      await expect(page.getByRole('heading', { name: 'Create your first calendar' })).toBeVisible();
    });

    test('a calendar owner\'s invitation lands signed in on the shared calendar', async ({ page }) => {
      const email = 'calendar-invitee@example.com';
      await openInvitation(page, await inviteFromCalendarOwner(email), email);

      await createAccount(page);

      await expect(page).toHaveURL(new RegExp(`/calendar/${ADMIN_CALENDAR_URL_NAME}$`));
      await expect(page.getByRole('heading', { level: 1, name: 'Test Calendar' })).toBeVisible();
    });

    for (const theme of ['light', 'dark'] as const satisfies readonly Theme[]) {
      test.describe(`contrast (${theme})`, () => {
        test.use({ colorScheme: theme });

        test('the accept page\'s email and password rules are legible', async ({ page }) => {
          const email = `contrast-${theme}@example.com`;
          await openInvitation(page, await inviteFromAdmin(email), email);

          await expectThemedSurface(page, '.welcome-card', theme);
          await expectLegible(page, '#invite-email', 'color', MIN_NORMAL_TEXT_CONTRAST);
          await expectLegible(page, '#accept-invite-password-rules', 'color', MIN_NORMAL_TEXT_CONTRAST);
        });

        test('the Sign in "account created" notice is legible', async ({ page }) => {
          const email = 'created@example.com';
          // The literal address the accept page falls back to when it cannot sign the person in.
          await page.goto(`${env.baseURL}/auth/login?email=${email}&notice=account_created`);

          const notice = page.getByRole('status').filter({ hasText: 'Your account was created' });
          await expect(notice).toBeVisible();
          // The notice and the prefilled email outlive the query they came from.
          await expect(page).toHaveURL(/\/auth\/login$/);
          await expect(page.locator('#login-email')).toHaveValue(email);

          await expectThemedSurface(page, '.welcome-card', theme);
          await expectLegible(page, '.account-created-notice', 'color', MIN_NORMAL_TEXT_CONTRAST);
        });
      });
    }
  });

  test.describe('Password Reset', () => {
    test('should complete full password reset flow: request, email, code, new password, login', async ({ page }) => {
      // Clear any previous emails
      await clearEmails(env.baseURL);

      const targetEmail = TEST_ADMIN.email;
      const newPassword = 'NewSecurePass123!';

      // Step 1: Navigate to forgot password page
      await page.goto(env.baseURL + '/auth/forgot');

      // Step 2: Submit password reset request
      await page.locator('#reset-email').fill(targetEmail);
      await page.getByRole('button', { name: 'Send Password Reset' }).click();

      // Step 3: Verify success message appears
      const successMessage = page.locator('.success-message');
      await expect(successMessage).toBeVisible({ timeout: 10000 });
      await expect(successMessage).toContainText(targetEmail);

      // Step 4: Extract reset code from email
      const email = await waitForEmail(env.baseURL, targetEmail, { timeout: 10000 });
      expect(email).toBeTruthy();

      // Extract the code from the email text (format: resetUrl?code=TOKEN)
      const resetCode = extractLinkFromEmail(email, /[?&]code=([a-zA-Z0-9_-]+)/);
      expect(resetCode).toBeTruthy();
      console.log('[Test] Extracted reset code from email');

      // Step 5: Navigate to password reset page with the code
      await page.goto(`${env.baseURL}/auth/password?code=${resetCode}`);

      // Step 6: The code should auto-validate and show the password form
      const newPasswordInput = page.locator('#new-password');
      await expect(newPasswordInput).toBeVisible({ timeout: 10000 });

      const confirmPasswordInput = page.locator('#confirm-password');
      await expect(confirmPasswordInput).toBeVisible({ timeout: 5000 });

      // Step 7: Set new password
      await newPasswordInput.fill(newPassword);
      await confirmPasswordInput.fill(newPassword);
      await page.getByRole('button', { name: 'Reset Password' }).click();

      // Step 8: Should redirect to login page after successful reset
      await page.waitForURL('**/auth/login', { timeout: 10000 });

      // Step 9: Login with new password
      await page.locator('#login-email').fill(targetEmail);
      await page.locator('#login-password').fill(newPassword);
      await page.getByRole('button', { name: 'Sign in' }).click();

      // Step 10: Verify successful login redirects to /calendar
      await waitForPostLoginUrl(page);
      await expect(page).toHaveURL(/\/calendar\/test_calendar$/);
    });
  });

  test.describe('Logout', () => {
    // Since tests are serial, the admin password was changed in the reset test
    const currentPassword = 'NewSecurePass123!';

    async function logIn(page: Page) {
      await page.goto(env.baseURL + '/auth/login');
      await page.locator('#login-email').fill(TEST_ADMIN.email);
      await page.locator('#login-password').fill(currentPassword);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await waitForPostLoginUrl(page);
    }

    test.describe('at desktop width', () => {
      test.use({ viewport: DESKTOP });

      test('Log out in the settings tree footer clears the session and redirects to login', async ({ page }) => {
        await logIn(page);

        // At md+ Log out is in the settings tree's footer on every leaf
        await gotoSettings(page, env.baseURL, settingsLeaf.profile);

        const logoutButton = logOutButton(settingsTree(page));
        await expect(logoutButton).toBeVisible({ timeout: 5000 });
        await logoutButton.click();

        await page.waitForURL('**/auth/login', { timeout: 10000 });
      });
    });

    test.describe('at phone width', () => {
      test.use({ viewport: PHONE });

      test('Log out in the settings root list clears the session and redirects to login', async ({ page }) => {
        await logIn(page);

        // Below md Log out is a row in the settings root list
        await gotoSettings(page, env.baseURL, settingsRootList);

        const logoutButton = logOutButton(settingsList(page));
        await expect(logoutButton).toBeVisible({ timeout: 5000 });
        await logoutButton.click();

        await page.waitForURL('**/auth/login', { timeout: 10000 });
      });
    });
  });
});
