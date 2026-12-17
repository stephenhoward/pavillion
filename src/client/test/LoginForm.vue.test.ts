// @vitest-environment jsdom
//
// jsdom rather than the default happy-dom: under happy-dom the virtual
// screen reader does not resolve `<label for>` onto an `<input>`, so the
// fields are announced without their names even though browsers name them.
// See the environment note in src/common/test-utils/screen-reader.ts.
import { expect, describe, it, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';
import sinon from 'sinon';

import { mountComponent } from '@/client/test/lib/vue';
import LoginForm from '@/client/components/logged_out/LoginForm.vue';
import ErrorAlert from '@/client/components/logged_out/error-alert.vue';
import { screenReader, type ScreenReaderHandle } from '@/common/test-utils/screen-reader';
import { applySavedAccountLanguage } from '@/client/service/locale';
import enAuthentication from '@/client/locales/en/authentication.json';

vi.mock('@/client/service/locale', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/client/service/locale')>()),
  applySavedAccountLanguage: vi.fn().mockResolvedValue(undefined),
}));

const routes: RouteRecordRaw[] = [
  { path: '/login',  component: {}, name: 'login', props: true },
  { path: '/logout', component: {}, name: 'logout' },
  { path: '/reset',  component: {}, name: 'reset_password', props: true },
];

interface MountedLoginFormOptions {
  props?: Record<string, any>;
  attachTo?: Element;
}

const mountedLoginForm = (options: MountedLoginFormOptions = {}) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: routes,
  });
  const authn = {
    login: async () => {
      return false;
    },
    isLoggedIn: () => false,
  };

  const wrapper = mountComponent(LoginForm, router, {
    provide: {
      authn,
    },
    props: options.props ?? {},
    attachTo: options.attachTo,
  });

  return {
    wrapper,
    router,
    authn,
  };
};

describe('LoginForm Rendering', () => {

  it('should show basic login components', () => {
    const { wrapper } = mountedLoginForm();
    expect(wrapper.find('div.error').exists()).toBe(false);
    expect(wrapper.find('input[type="email"]').exists()).toBe(true);
    expect(wrapper.find('input[type="password"]').exists()).toBe(true);
    expect(wrapper.find('button[type="submit"]').exists()).toBe(true);
  });
});

describe('LoginForm Props', () => {

  it('preseeds email field from initialEmail prop', () => {
    const { wrapper } = mountedLoginForm({ props: { initialEmail: 'prefilled@example.com' } });
    const emailInput = wrapper.find('input[type="email"]');
    expect((emailInput.element as HTMLInputElement).value).toBe('prefilled@example.com');
  });

  it('starts with empty email when initialEmail is not provided', () => {
    const { wrapper } = mountedLoginForm();
    const emailInput = wrapper.find('input[type="email"]');
    expect((emailInput.element as HTMLInputElement).value).toBe('');
  });

  it('does not render its own heading — the containing page owns the title', () => {
    const { wrapper } = mountedLoginForm();
    expect(wrapper.find('h1').exists()).toBe(false);
    expect(wrapper.find('h2').exists()).toBe(false);
    expect(wrapper.find('h3').exists()).toBe(false);
  });
});

describe('LoginForm Emits', () => {

  it('emits update:email with the typed value when the user types into the email input', async () => {
    const { wrapper } = mountedLoginForm();

    await wrapper.find('input[type="email"]').setValue('typed@example.com');
    await wrapper.vm.$nextTick();

    const emitted = wrapper.emitted('update:email');
    expect(emitted).toBeDefined();
    expect(emitted!.length).toBe(1);
    expect(emitted![0]).toEqual(['typed@example.com']);
  });

  it('emits update:email with the empty string when the user clears the email input', async () => {
    const { wrapper } = mountedLoginForm({ props: { initialEmail: 'start@example.com' } });

    await wrapper.find('input[type="email"]').setValue('');
    await wrapper.vm.$nextTick();

    const emitted = wrapper.emitted('update:email');
    expect(emitted).toBeDefined();
    expect(emitted![emitted!.length - 1]).toEqual(['']);
  });
});

describe('LoginForm Behavior', () => {
  const sandbox = sinon.createSandbox();
  afterEach(() => sandbox.restore());

  describe('when the sign-in request fails', () => {
    const submitRejected = async (rejection: unknown) => {
      const { wrapper, authn } = mountedLoginForm();
      sandbox.stub(authn, 'login').rejects(rejection);
      await wrapper.find('input[type="email"]').setValue('user@example.com');
      await wrapper.find('input[type="password"]').setValue('password');
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();
      return wrapper.find('[role="alert"]').text();
    };

    it('shows the rate-limit message for RateLimitError', async () => {
      const text = await submitRejected({ response: { status: 429, data: { errorName: 'RateLimitError', error: 'Too many requests' } } });
      expect(text).toBe(enAuthentication.login.RateLimitError);
    });

    it.each([
      ['a body with only error text', { response: { data: { error: 'Internal server error' } } }],
      ['an unknown errorName', { response: { data: { errorName: 'SomethingNew' } } }],
      ['a thrown string that is a real key', 'RateLimitError'],
    ])('shows the unknown-error copy for %s', async (_label, rejection) => {
      const text = await submitRejected(rejection);
      expect(text).toBe(enAuthentication.login.unknown_error);
      expect(text).not.toContain('login.');
    });
  });

  it('missing email', async () => {
    const { wrapper, authn } = mountedLoginForm();
    const loginStub = sandbox.stub(authn, 'login');

    await wrapper.find('input[type="email"]').setValue('');
    await wrapper.find('input[type="password"]').setValue('password');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.emitted('success')).toBeUndefined();
    expect(loginStub.called).toBe(false);
  });

  it('invalid email format', async () => {
    const { wrapper, authn } = mountedLoginForm();
    const loginStub = sandbox.stub(authn, 'login');

    await wrapper.find('input[type="email"]').setValue('not-an-email');
    await wrapper.find('input[type="password"]').setValue('password');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.emitted('success')).toBeUndefined();
    expect(loginStub.called).toBe(false);
  });

  it('missing password', async () => {
    const { wrapper, authn } = mountedLoginForm();
    const loginStub = sandbox.stub(authn, 'login');

    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('input[type="password"]').setValue('');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.emitted('success')).toBeUndefined();
    expect(loginStub.called).toBe(false);
  });

  it('fail login', async () => {
    const { wrapper, authn } = mountedLoginForm();
    const loginStub = sandbox.stub(authn, 'login');

    loginStub.resolves(false);

    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('input[type="password"]').setValue('password');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.emitted('success')).toBeUndefined();
    expect(loginStub.called).toBe(true);
  });

  it('failed login renders translated alert text with proper ARIA wiring', async () => {
    const { wrapper, authn } = mountedLoginForm();
    const loginStub = sandbox.stub(authn, 'login');

    loginStub.resolves(false);

    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('input[type="password"]').setValue('password');
    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.text().length).toBeGreaterThan(0);
    expect(alert.attributes('id')).toBe('login-error');
    expect(alert.attributes('aria-live')).toBe('polite');

    const emailInput = wrapper.find('input[type="email"]');
    const passwordInput = wrapper.find('input[type="password"]');
    const submitButton = wrapper.find('button[type="submit"]');

    expect(emailInput.attributes('aria-describedby')).toBe('login-error');
    expect(passwordInput.attributes('aria-describedby')).toBe('login-error');
    expect(submitButton.attributes('aria-describedby')).toBe('login-error');

    // aria-describedby should resolve to a real element in the DOM
    expect(wrapper.find('#login-error').exists()).toBe(true);

    // The red field state is applied alongside the alert
    expect(emailInput.classes()).toContain('form-control--error');
    expect(passwordInput.classes()).toContain('form-control--error');

    expect(wrapper.emitted('success')).toBeUndefined();
  });

  it('successful retry clears both the red field class and the alert text', async () => {
    const { wrapper, authn } = mountedLoginForm();
    const loginStub = sandbox.stub(authn, 'login');

    // First: failed login
    loginStub.onFirstCall().resolves(false);
    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('input[type="password"]').setValue('password');
    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.find('input[type="email"]').classes()).toContain('form-control--error');

    // Then: successful retry
    loginStub.onSecondCall().resolves(true);
    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').text()).toBe('');
    expect(wrapper.find('input[type="email"]').classes()).not.toContain('form-control--error');
    expect(wrapper.find('input[type="email"]').attributes('aria-describedby')).toBeUndefined();
    expect(wrapper.find('input[type="password"]').attributes('aria-describedby')).toBeUndefined();
  });

  it('catch login error', async () => {
    const { wrapper, authn } = mountedLoginForm();
    const loginStub = sandbox.stub(authn, 'login');

    loginStub.throws('ouch');

    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('input[type="password"]').setValue('password');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.emitted('success')).toBeUndefined();
    expect(loginStub.called).toBe(true);
  });

  it('empty-string error on ErrorAlert keeps an empty, unstyled live region mounted', () => {
    const wrapper = mountComponent(
      { components: { ErrorAlert }, template: '<ErrorAlert id="test-error" error="" />' },
      createRouter({ history: createMemoryHistory(), routes }),
      {},
    );
    // A live region inserted together with its text is not announced, so
    // the region must already be in the document before the first error.
    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.attributes('id')).toBe('test-error');
    expect(alert.attributes('aria-live')).toBe('polite');
    expect(alert.text()).toBe('');
    expect(alert.classes()).not.toContain('error-alert');
  });

  it('first failed login writes its error into the live region that was already mounted', async () => {
    const { wrapper, authn } = mountedLoginForm();
    sandbox.stub(authn, 'login').resolves(false);

    const regionBefore = wrapper.find('[role="alert"]');
    expect(regionBefore.exists()).toBe(true);
    expect(regionBefore.text()).toBe('');

    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('input[type="password"]').setValue('password');
    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    const regionAfter = wrapper.find('[role="alert"]');
    expect(regionAfter.element).toBe(regionBefore.element);
    expect(regionAfter.text()).toBe('bad sign in');
    expect(regionAfter.classes()).toContain('error-alert');
  });

  it('emits success event on valid login', async () => {
    const { wrapper, authn } = mountedLoginForm();
    const loginStub = sandbox.stub(authn, 'login');

    loginStub.resolves(true);

    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('input[type="password"]').setValue('password');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').text()).toBe('');
    expect(wrapper.emitted('success')).toBeDefined();
    expect(wrapper.emitted('success')!.length).toBe(1);
    expect(loginStub.called).toBe(true);
  });
});


describe('LoginForm account language', () => {
  const sandbox = sinon.createSandbox();
  beforeEach(() => vi.mocked(applySavedAccountLanguage).mockClear());
  afterEach(() => sandbox.restore());

  const submitValidLogin = async (wrapper: ReturnType<typeof mountedLoginForm>['wrapper']) => {
    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('input[type="password"]').setValue('password');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
  };

  it('applies the account\'s saved language after a successful login, before emitting success', async () => {
    const { wrapper, authn } = mountedLoginForm();
    sandbox.stub(authn, 'login').resolves(true);
    let emittedWhenApplied: unknown;
    vi.mocked(applySavedAccountLanguage).mockImplementationOnce(async () => {
      emittedWhenApplied = wrapper.emitted('success');
    });

    await submitValidLogin(wrapper);

    expect(applySavedAccountLanguage).toHaveBeenCalledTimes(1);
    expect(applySavedAccountLanguage).toHaveBeenCalledWith(authn);
    expect(emittedWhenApplied).toBeUndefined();
    expect(wrapper.emitted('success')).toHaveLength(1);
  });

  it('does not apply an account language when the login fails', async () => {
    const { wrapper, authn } = mountedLoginForm();
    sandbox.stub(authn, 'login').resolves(false);

    await submitValidLogin(wrapper);

    expect(applySavedAccountLanguage).not.toHaveBeenCalled();
    expect(wrapper.emitted('success')).toBeUndefined();
  });
});

describe('LoginForm', () => {
  describe('screen reader announcement', () => {
    const sandbox = sinon.createSandbox();
    let sr: ScreenReaderHandle | undefined;
    let unmount: (() => void) | undefined;

    afterEach(async () => {
      if (sr) {
        await sr.stop();
        sr = undefined;
      }
      // The form is attached to the document so aria-describedby resolves
      // against a live tree; detach it so later tests start clean.
      unmount?.();
      unmount = undefined;
      sandbox.restore();
    });

    const mountAttached = () => {
      const mounted = mountedLoginForm({ attachTo: document.body });
      unmount = () => mounted.wrapper.unmount();
      return mounted;
    };

    const walk = async (element: Element) => {
      sr = await screenReader(element as unknown as Node);
      return sr.walk();
    };

    it('announces the named fields and the submit button in reading order', async () => {
      const { wrapper } = mountAttached();

      const phrases = await walk(wrapper.element);

      // The leading 'alert' is the empty live region, kept mounted so the
      // first error is announced; the virtual screen reader names it even
      // with no content.
      expect(phrases).toEqual([
        'alert',
        'email',
        'textbox, email, not invalid, placeholder email, required',
        'password',
        'password',
        'button, Sign in',
        'end of form',
      ]);
    });

    it('announces a failed sign-in as an alert ahead of the fields it describes', async () => {
      const { wrapper, authn } = mountAttached();
      sandbox.stub(authn, 'login').resolves(false);

      await wrapper.find('input[type="email"]').setValue('user@example.com');
      await wrapper.find('input[type="password"]').setValue('secret');
      await wrapper.find('form').trigger('submit.prevent');
      await wrapper.vm.$nextTick();

      const phrases = await walk(wrapper.element);

      expect(phrases).toEqual([
        'alert',
        'bad sign in',
        'end of alert',
        'email',
        'textbox, email, user@example.com, bad sign in, invalid, required',
        'password',
        'password, secret, bad sign in',
        'button, Sign in, bad sign in',
        'end of form',
      ]);
    });
  });
});
