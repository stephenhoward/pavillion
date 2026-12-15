import { expect, describe, it, vi, beforeEach, afterEach } from 'vitest';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';
import { VueWrapper, flushPromises } from '@vue/test-utils';
import sinon from 'sinon';

import { mountComponent } from '@/client/test/lib/vue';
import Setup from '@/client/components/logged_out/setup.vue';
import enSetup from '@/client/locales/en/setup.json';

const routes: RouteRecordRaw[] = [
  { path: '/setup', component: {}, name: 'setup' },
  { path: '/auth/login', component: {}, name: 'login' },
];

/**
 * Helper to create a mounted setup component with mocked dependencies
 * By default, proceeds past the language selection screen to show the setup form
 */
const mountSetup = async (setupService?: any, skipLanguageSelection = true) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: routes,
  });

  const mockSetupService = setupService || {
    completeSetup: vi.fn().mockResolvedValue(undefined),
    checkSetupStatus: vi.fn().mockResolvedValue({ setupRequired: true }),
  };

  const wrapper = mountComponent(Setup, router, {
    provide: {
      setupService: mockSetupService,
    },
  });

  // Click through language selection to reach the actual setup form
  if (skipLanguageSelection) {
    // Wait for component to mount
    await wrapper.vm.$nextTick();

    // Find and click the Continue button on language selection screen
    // The button has no class="primary" - it's a plain button with type="button"
    const buttons = wrapper.findAll('button[type="button"]');
    const continueButton = buttons.find(btn => btn.text().length > 0);
    if (continueButton) {
      await continueButton.trigger('click');
      await wrapper.vm.$nextTick();
    }
  }

  return {
    wrapper,
    router,
    setupService: mockSetupService,
  };
};

/**
 * Helper to fill in all form fields with valid data
 */
async function fillValidForm(wrapper: VueWrapper) {
  await wrapper.find('input#setup-token').setValue(' 0123456789abcdef0123456789abcdef ');
  await wrapper.find('input[type="email"]').setValue('admin@example.com');
  await wrapper.find('input#setup-password').setValue('password123');
  await wrapper.find('input#setup-password-confirm').setValue('password123');
  await wrapper.find('input#setup-site-title').setValue('My Calendar');
  await wrapper.find('select#setup-registration-mode').setValue('closed');
}

describe('Setup Component', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('Form Rendering', () => {
    it('should render form with all required fields', async () => {
      const { wrapper } = await mountSetup();

      // Check for the setup token field, described by its help line
      const tokenInput = wrapper.find('input#setup-token');
      expect(tokenInput.exists()).toBe(true);
      expect(wrapper.find('label[for="setup-token"]').exists()).toBe(true);
      const helpId = tokenInput.attributes('aria-describedby');
      expect(helpId).toContain('setup-token-description');
      expect(wrapper.find('#setup-token-description').text().length).toBeGreaterThan(0);

      // Check for email field
      expect(wrapper.find('input[type="email"]').exists()).toBe(true);

      // Check for password field
      expect(wrapper.find('input#setup-password').exists()).toBe(true);

      // Check for password confirmation field
      expect(wrapper.find('input#setup-password-confirm').exists()).toBe(true);

      // Check for site title field
      expect(wrapper.find('input#setup-site-title').exists()).toBe(true);

      // Check for registration mode dropdown
      expect(wrapper.find('select#setup-registration-mode').exists()).toBe(true);

      // Check for submit button
      expect(wrapper.find('button[type="submit"]').exists()).toBe(true);
    });
  });

  describe('Password Validation', () => {
    it('should show error for passwords that are too short', async () => {
      const { wrapper } = await mountSetup();

      // Enter a short password
      await wrapper.find('input#setup-password').setValue('short1');
      await wrapper.find('input#setup-password').trigger('blur');
      await wrapper.vm.$nextTick();

      // Check that validation error is displayed
      const errorEl = wrapper.find('.error-alert');
      expect(errorEl.exists()).toBe(true);
    });

    it('should show error for passwords lacking variety', async () => {
      const { wrapper } = await mountSetup();

      // Enter a password with only letters (no numbers or special chars)
      await wrapper.find('input#setup-password').setValue('onlyletters');
      await wrapper.find('input#setup-password').trigger('blur');
      await wrapper.vm.$nextTick();

      // Check that validation error is displayed
      const errorEl = wrapper.find('.error-alert');
      expect(errorEl.exists()).toBe(true);
    });
  });

  describe('Password Confirmation', () => {
    it('should show error when passwords do not match', async () => {
      const { wrapper } = await mountSetup();

      // Enter valid password
      await wrapper.find('input#setup-password').setValue('password123');
      // Enter non-matching confirmation
      await wrapper.find('input#setup-password-confirm').setValue('different456');
      await wrapper.find('input#setup-password-confirm').trigger('blur');
      await wrapper.vm.$nextTick();

      // Trigger form submission
      await wrapper.find('form').trigger('submit.prevent');
      await wrapper.vm.$nextTick();

      // Check that password mismatch error is displayed
      expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    });
  });

  describe('Form Submission', () => {
    it('should call API with correct data on valid submission', async () => {
      // Create a mock that doesn't immediately resolve to avoid DOM update issues
      let resolveSetup: () => void;
      const setupPromise = new Promise<void>((resolve) => {
        resolveSetup = resolve;
      });
      const mockSetupService = {
        completeSetup: vi.fn().mockReturnValue(setupPromise),
        checkSetupStatus: vi.fn().mockResolvedValue({ setupRequired: true }),
      };
      const { wrapper } = await mountSetup(mockSetupService);

      // Fill in all fields
      await fillValidForm(wrapper);

      // Submit form (this will call the API but not resolve yet)
      await wrapper.find('form').trigger('submit.prevent');
      await wrapper.vm.$nextTick();

      // Verify API was called with correct data before resolving
      expect(mockSetupService.completeSetup).toHaveBeenCalledWith({
        defaultLanguage: 'en',
        email: 'admin@example.com',
        password: 'password123',
        siteTitle: 'My Calendar',
        registrationMode: 'closed',
        setupToken: '0123456789abcdef0123456789abcdef',
      });

      // Clean up - unmount before resolving to avoid DOM update issues
      wrapper.unmount();
      resolveSetup!();
    });

    it('should disable submit button while submitting', async () => {
      // Create a mock that doesn't resolve until we want it to
      const setupPromise = new Promise<void>(() => {
        // Never resolves during test
      });
      const mockSetupService = {
        completeSetup: vi.fn().mockReturnValue(setupPromise),
        checkSetupStatus: vi.fn().mockResolvedValue({ setupRequired: true }),
      };
      const { wrapper } = await mountSetup(mockSetupService);

      // Fill in all fields
      await fillValidForm(wrapper);

      // Verify button is enabled before submission
      const submitButton = wrapper.find('button[type="submit"]');
      expect(submitButton.attributes('disabled')).toBeUndefined();

      // Submit form
      await wrapper.find('form').trigger('submit.prevent');
      await wrapper.vm.$nextTick();

      // Button should now be disabled
      expect(submitButton.attributes('disabled')).toBeDefined();

      // Clean up
      wrapper.unmount();
    });
  });

  describe('Setup Token', () => {
    it('should not submit without a setup token', async () => {
      const { wrapper, setupService } = await mountSetup();

      await fillValidForm(wrapper);
      await wrapper.find('input#setup-token').setValue('   ');
      await wrapper.find('form').trigger('submit.prevent');
      await wrapper.vm.$nextTick();

      expect(wrapper.find('.error-alert').exists()).toBe(true);
      expect(setupService.completeSetup).not.toHaveBeenCalled();
    });

    it('should show a specific message when the server rejects the token', async () => {
      const mockSetupService = {
        completeSetup: vi.fn().mockRejectedValue(new Error('setup_token_invalid')),
        checkSetupStatus: vi.fn().mockResolvedValue({ setupRequired: true }),
      };
      const { wrapper } = await mountSetup(mockSetupService);

      await fillValidForm(wrapper);
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();

      const alert = wrapper.find('.error-alert');
      expect(alert.exists()).toBe(true);
      expect(alert.text()).toContain('setup token is not valid');
    });
  });

  describe('Per-field invalid marking', () => {
    const ids = ['setup-token', 'setup-email', 'setup-password', 'setup-password-confirm', 'setup-site-title'];

    const invalidMap = (wrapper: VueWrapper) =>
      Object.fromEntries(ids.map(id => [id, wrapper.find(`#${id}`).attributes('aria-invalid')]));

    it('marks only the token field invalid after a rejected token', async () => {
      const mockSetupService = {
        completeSetup: vi.fn().mockRejectedValue(new Error('setup_token_invalid')),
        checkSetupStatus: vi.fn().mockResolvedValue({ setupRequired: true }),
      };
      const { wrapper } = await mountSetup(mockSetupService);

      await fillValidForm(wrapper);
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();

      expect(invalidMap(wrapper)).toEqual({
        'setup-token': 'true',
        'setup-email': 'false',
        'setup-password': 'false',
        'setup-password-confirm': 'false',
        'setup-site-title': 'false',
      });
      expect(wrapper.find('#setup-token').attributes('aria-describedby')).toContain('setup-error');
      expect(wrapper.find('#setup-email').attributes('aria-describedby')).toBeUndefined();
    });

    it('marks only the two password fields invalid on a password mismatch', async () => {
      const { wrapper } = await mountSetup();

      await fillValidForm(wrapper);
      await wrapper.find('input#setup-password-confirm').setValue('different456');
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();

      expect(invalidMap(wrapper)).toEqual({
        'setup-token': 'false',
        'setup-email': 'false',
        'setup-password': 'true',
        'setup-password-confirm': 'true',
        'setup-site-title': 'false',
      });
      expect(wrapper.find('#setup-token').attributes('aria-describedby')).toBe('setup-token-description');
    });
  });

  describe('Help text association', () => {
    it('associates the site title and registration mode help lines with their controls', async () => {
      const { wrapper } = await mountSetup();

      const titleHelp = wrapper.find('#setup-site-title-description');
      const modeHelp = wrapper.find('#setup-registration-mode-description');
      expect(titleHelp.exists()).toBe(true);
      expect(modeHelp.exists()).toBe(true);
      expect(wrapper.find('#setup-site-title').attributes('aria-describedby')).toBe('setup-site-title-description');
      expect(wrapper.find('#setup-registration-mode').attributes('aria-describedby')).toBe('setup-registration-mode-description');
    });

    it('keeps the site title help and adds the error when the site title is invalid', async () => {
      const { wrapper } = await mountSetup();

      await wrapper.find('input#setup-token').setValue('0123456789abcdef0123456789abcdef');
      await wrapper.find('input[type="email"]').setValue('admin@example.com');
      await wrapper.find('input#setup-password').setValue('password123');
      await wrapper.find('input#setup-password-confirm').setValue('password123');
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();

      expect(wrapper.find('#setup-site-title').attributes('aria-invalid')).toBe('true');
      expect(wrapper.find('#setup-site-title').attributes('aria-describedby'))
        .toBe('setup-site-title-description setup-error');
    });
  });

  describe('API Error Handling', () => {
    it('should display error when validation fails', async () => {
      const mockSetupService = {
        completeSetup: vi.fn(),
        checkSetupStatus: vi.fn().mockResolvedValue({ setupRequired: true }),
      };
      const { wrapper } = await mountSetup(mockSetupService);

      // Fill form with missing email
      await wrapper.find('input#setup-password').setValue('password123');
      await wrapper.find('input#setup-password-confirm').setValue('password123');
      await wrapper.find('input#setup-site-title').setValue('My Calendar');
      await wrapper.find('select#setup-registration-mode').setValue('closed');

      // Submit form - should fail validation
      await wrapper.find('form').trigger('submit.prevent');
      await wrapper.vm.$nextTick();

      // Check that error alert is shown
      expect(wrapper.find('.error-alert').exists()).toBe(true);

      // API should NOT have been called since validation failed
      expect(mockSetupService.completeSetup).not.toHaveBeenCalled();
    });

    it('says the address is not valid, on the email field only, without calling the service', async () => {
      const mockSetupService = {
        completeSetup: vi.fn(),
        checkSetupStatus: vi.fn().mockResolvedValue({ setupRequired: true }),
      };
      const { wrapper } = await mountSetup(mockSetupService);

      await fillValidForm(wrapper);
      await wrapper.find('input[type="email"]').setValue('admin@example');
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();

      expect(wrapper.find('.error-alert').text()).toBe(enSetup.error_invalid_email);
      expect(wrapper.find('#setup-email').attributes('aria-invalid')).toBe('true');
      expect(wrapper.find('#setup-email').attributes('aria-describedby')).toBe('setup-error');
      for (const id of ['setup-token', 'setup-password', 'setup-password-confirm', 'setup-site-title']) {
        expect(wrapper.find(`#${id}`).attributes('aria-invalid')).toBe('false');
      }
      expect(mockSetupService.completeSetup).not.toHaveBeenCalled();
    });

    it.each([
      ['server text that is not a key', new Error('Invalid email format')],
      ['server text that is a real setup key', new Error('title')],
    ])('shows the generic error for %s', async (_label, rejection) => {
      const mockSetupService = {
        completeSetup: vi.fn().mockRejectedValue(rejection),
        checkSetupStatus: vi.fn().mockResolvedValue({ setupRequired: true }),
      };
      const { wrapper } = await mountSetup(mockSetupService);

      await fillValidForm(wrapper);
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();

      expect(wrapper.find('.error-alert').text()).toBe(enSetup.error_unknown);
    });
  });
});
