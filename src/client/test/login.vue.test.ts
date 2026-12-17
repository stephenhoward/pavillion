import { expect, describe, it, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';
import sinon from 'sinon';
import { flushPromises } from '@vue/test-utils';

import { ACCOUNT_CREATED_NOTICE } from '@/client/service/authn';
import { mountComponent } from '@/client/test/lib/vue';
import Login from '@/client/components/logged_out/login.vue';
import LoginForm from '@/client/components/logged_out/LoginForm.vue';
import PolicyLink from '@/client/components/common/PolicyLink.vue';
import enAuthentication from '@/client/locales/en/authentication.json';

const routes: RouteRecordRaw[] = [
  { path: '/login',  component: {}, name: 'login', props: true },
  { path: '/logout', component: {}, name: 'logout' },
  { path: '/register', component: {}, name: 'register', props: true },
  { path: '/forgot', component: {}, name: 'forgot_password', props: true },
  { path: '/apply',  component: {}, name: 'register-apply', props: true },
  { path: '/reset',  component: {}, name: 'reset_password', props: true },
  { path: '/calendar', component: {}, name: 'calendar' },
  { path: '/policy', component: {}, name: 'instance-policy' },
];

const mountLoginView = async (
  settings: Record<string, any> = {},
  query?: string | Record<string, string>,
) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: routes,
  });
  if (query !== undefined) {
    await router.push({
      path: '/login',
      query: typeof query === 'string' ? { email: query } : query,
    });
  }
  else {
    await router.push('/login');
  }
  await router.isReady();
  const authn = {
    login: async () => false,
  };
  const wrapper = mountComponent(Login, router, {
    provide: {
      site_config: {
        settings: () => settings,
      },
      authn,
    },
  });
  return { wrapper, router, authn };
};

// Helpers for link-presence assertions by href. The template has no #register
// or #apply IDs; selecting by ID would always yield a missing element and make
// negative assertions tautological.
const findRegisterLink = (wrapper: Awaited<ReturnType<typeof mountLoginView>>['wrapper']) =>
  wrapper.findAll('a').find(a => a.attributes('href')?.includes('/register'));
const findApplyLink = (wrapper: Awaited<ReturnType<typeof mountLoginView>>['wrapper']) =>
  wrapper.findAll('a').find(a => a.attributes('href')?.includes('/apply'));
const findForgotLink = (wrapper: Awaited<ReturnType<typeof mountLoginView>>['wrapper']) =>
  wrapper.findAll('a').find(a => a.attributes('href')?.includes('/forgot'));

describe('Login Route View', () => {
  it('renders the powered-by sentence with Pavillion as its link', async () => {
    const { wrapper } = await mountLoginView();
    // The "Learn more" link also points at pavillion.social; the sentence's link does not carry its class.
    const link = wrapper.findAll('a[href="https://pavillion.social"]')
      .find(a => !a.classes('learn-more'));
    expect(link).toBeDefined();
    expect(link!.text()).toBe('Pavillion');

    const expected = enAuthentication.login.info_panel.powered_by.replace('{link}', 'Pavillion');
    expect(link!.element.parentElement!.textContent!.trim()).toBe(expected);
    expect(wrapper.text()).not.toMatch(/<\/?\d>/);
  });

  const sandbox = sinon.createSandbox();
  afterEach(() => sandbox.restore());

  it('renders the welcome-card layout', async () => {
    const { wrapper } = await mountLoginView();
    expect(wrapper.find('.welcome-card').exists()).toBe(true);
    expect(wrapper.find('aside.welcome-card-info').exists()).toBe(true);
    expect(wrapper.findComponent(LoginForm).exists()).toBe(true);
  });

  it('renders the page title as an h2 outside of LoginForm', async () => {
    const { wrapper } = await mountLoginView();
    const h2 = wrapper.find('h2');
    expect(h2.exists()).toBe(true);
    expect(h2.text().length).toBeGreaterThan(0);
    // Title lives on the page, not inside the reusable LoginForm
    const loginForm = wrapper.findComponent(LoginForm);
    expect(loginForm.find('h2').exists()).toBe(false);
  });

  it('forwards ?email= query param to LoginForm as initialEmail', async () => {
    const { wrapper } = await mountLoginView({}, 'someone@example.com');
    const form = wrapper.findComponent(LoginForm);
    expect(form.props('initialEmail')).toBe('someone@example.com');
    // Verify input is actually preseeded
    const emailInput = wrapper.find('input[type="email"]');
    expect((emailInput.element as HTMLInputElement).value).toBe('someone@example.com');
  });

  it('passes empty initialEmail when ?email= is not set', async () => {
    const { wrapper } = await mountLoginView();
    const form = wrapper.findComponent(LoginForm);
    // Route passes undefined; LoginForm default coerces to ''
    expect(form.props('initialEmail')).toBe('');
    const emailInput = wrapper.find('input[type="email"]');
    expect((emailInput.element as HTMLInputElement).value).toBe('');
  });

  it('navigates to /calendar when LoginForm emits success', async () => {
    const { wrapper, router } = await mountLoginView();
    const pushStub = sandbox.stub(router, 'push');

    const form = wrapper.findComponent(LoginForm);
    form.vm.$emit('success');
    await wrapper.vm.$nextTick();

    expect(pushStub.calledWith('/calendar')).toBe(true);
  });
});

describe('Login Account Created Notice', () => {

  it('mounts the status region empty, then sets its text after mount', async () => {
    vi.useFakeTimers();
    try {
      const { wrapper } = await mountLoginView({}, {
        email: 'new@example.com',
        notice: ACCOUNT_CREATED_NOTICE,
      });

      const region = wrapper.find('.alert.alert--success[role="status"]');
      expect(region.exists()).toBe(true);
      expect(region.text()).toBe('');

      await vi.advanceTimersByTimeAsync(500);

      const same = wrapper.find('.alert.alert--success[role="status"]');
      expect(same.element).toBe(region.element);
      expect(same.text()).toBe('Your account was created. Sign in to continue.');
      expect(same.classes()).not.toContain('account-created-notice--pending');
    }
    finally {
      vi.useRealTimers();
    }
  });

  it('shows the account-created status, prefills the email, and strips email and notice from the URL', async () => {
    vi.useFakeTimers();
    const { wrapper, router } = await mountLoginView({}, {
      email: 'new@example.com',
      notice: ACCOUNT_CREATED_NOTICE,
      keep: 'yes',
    });
    await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();
    await flushPromises();

    const notice = wrapper.find('.alert.alert--success[role="status"]');
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toBe('Your account was created. Sign in to continue.');

    const emailInput = wrapper.find('input[type="email"]');
    expect((emailInput.element as HTMLInputElement).value).toBe('new@example.com');
    expect(wrapper.findComponent(LoginForm).props('initialEmail')).toBe('new@example.com');

    expect(router.currentRoute.value.query).toEqual({ keep: 'yes' });
  });

  it('shows no status message for an unknown notice value', async () => {
    const { wrapper } = await mountLoginView({}, {
      email: 'new@example.com',
      notice: 'something_else',
    });
    await flushPromises();

    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(wrapper.find('.alert--success').exists()).toBe(false);
  });
});

describe('Login Registration Mode Affordances', () => {

  describe('Closed Registration', () => {
    it('no registration link', async () => {
      const { wrapper } = await mountLoginView({ registrationMode: 'closed' });
      expect(findRegisterLink(wrapper)).toBeUndefined();
    });

    it('no apply link', async () => {
      const { wrapper } = await mountLoginView({ registrationMode: 'closed' });
      expect(findApplyLink(wrapper)).toBeUndefined();
    });
  });

  describe('Open Registration', () => {
    it('has registration link', async () => {
      const { wrapper } = await mountLoginView({ registrationMode: 'open' });
      expect(findRegisterLink(wrapper)).toBeDefined();
    });

    it('no apply link', async () => {
      const { wrapper } = await mountLoginView({ registrationMode: 'open' });
      expect(findApplyLink(wrapper)).toBeUndefined();
    });
  });

  describe('Open Applies', () => {
    it('no registration link', async () => {
      const { wrapper } = await mountLoginView({ registrationMode: 'apply' });
      expect(findRegisterLink(wrapper)).toBeUndefined();
    });

    it('has apply link', async () => {
      const { wrapper } = await mountLoginView({ registrationMode: 'apply' });
      expect(findApplyLink(wrapper)).toBeDefined();
    });
  });

  describe('Invitation Mode', () => {
    it('no registration link', async () => {
      const { wrapper } = await mountLoginView({ registrationMode: 'invitation' });
      expect(findRegisterLink(wrapper)).toBeUndefined();
    });

    it('no apply link', async () => {
      const { wrapper } = await mountLoginView({ registrationMode: 'invitation' });
      expect(findApplyLink(wrapper)).toBeUndefined();
    });
  });
});

describe('Login Live Email Propagation', () => {

  it('updates register/forgot-password link ?email= query params as the user types', async () => {
    const { wrapper } = await mountLoginView({ registrationMode: 'open' });

    const emailInput = wrapper.find('input[type="email"]');
    await emailInput.setValue('typed@example.com');
    await wrapper.vm.$nextTick();

    const registerLink = findRegisterLink(wrapper);
    const forgotLink = findForgotLink(wrapper);

    expect(registerLink).toBeDefined();
    expect(forgotLink).toBeDefined();
    expect(registerLink!.attributes('href')).toContain('email=typed@example.com');
    expect(forgotLink!.attributes('href')).toContain('email=typed@example.com');
  });

  it('updates apply/forgot-password link ?email= query params as the user types (apply mode)', async () => {
    const { wrapper } = await mountLoginView({ registrationMode: 'apply' });

    const emailInput = wrapper.find('input[type="email"]');
    await emailInput.setValue('applicant@example.com');
    await wrapper.vm.$nextTick();

    const applyLink = findApplyLink(wrapper);
    const forgotLink = findForgotLink(wrapper);

    expect(applyLink).toBeDefined();
    expect(forgotLink).toBeDefined();
    expect(applyLink!.attributes('href')).toContain('email=applicant@example.com');
    expect(forgotLink!.attributes('href')).toContain('email=applicant@example.com');
  });
});

describe('Login Info Panel', () => {

  const defaultDescription = 'Your community\'s events, all in one place. Browse what\'s happening without an account, or sign in to share your own.';

  describe('default copy fallback', () => {

    it('renders default copy when instanceDescription is undefined', async () => {
      const { wrapper } = await mountLoginView({});

      const aside = wrapper.find('aside.welcome-card-info');
      expect(aside.exists()).toBe(true);
      expect(aside.text()).toContain(defaultDescription);
    });

    it('renders default copy when instanceDescription is empty object', async () => {
      const { wrapper } = await mountLoginView({ instanceDescription: {} });

      const aside = wrapper.find('aside.welcome-card-info');
      expect(aside.exists()).toBe(true);
      expect(aside.text()).toContain(defaultDescription);
    });
  });

  describe('configured instance description', () => {

    it('renders instance description for current language when configured', async () => {
      const customDescription = 'Welcome to our community events hub!';
      const { wrapper } = await mountLoginView({
        instanceDescription: {
          en: customDescription,
        },
      });

      const aside = wrapper.find('aside.welcome-card-info');
      expect(aside.exists()).toBe(true);
      expect(aside.text()).toContain(customDescription);
      expect(aside.text()).not.toContain(defaultDescription);
    });

    it('falls back to defaultLanguage when current language is not in instanceDescription', async () => {
      // i18next.language is 'en' by default from initI18Next,
      // but we only provide a French description with defaultLanguage set to 'fr'
      const frenchDescription = 'Bienvenue dans notre communauté';
      const { wrapper } = await mountLoginView({
        instanceDescription: {
          fr: frenchDescription,
        },
        defaultLanguage: 'fr',
      });

      const aside = wrapper.find('aside.welcome-card-info');
      expect(aside.exists()).toBe(true);
      expect(aside.text()).toContain(frenchDescription);
      expect(aside.text()).not.toContain(defaultDescription);
    });
  });

  describe('learn more link', () => {

    it('has correct href, target, and rel attributes', async () => {
      const { wrapper } = await mountLoginView({});

      const learnMoreLink = wrapper.find('a.learn-more');
      expect(learnMoreLink.exists()).toBe(true);
      expect(learnMoreLink.attributes('href')).toContain('pavillion.social');
      expect(learnMoreLink.attributes('target')).toBe('_blank');
      expect(learnMoreLink.attributes('rel')).toContain('noopener');
    });
  });

  describe('policy link', () => {

    it('renders the shared PolicyLink component', async () => {
      const { wrapper } = await mountLoginView({});
      expect(wrapper.findComponent(PolicyLink).exists()).toBe(true);
    });
  });
});
