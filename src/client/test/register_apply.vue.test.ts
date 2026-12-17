import { expect, describe, it, afterEach } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';
import sinon from 'sinon';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { mountComponent } from '@/client/test/lib/vue';
import RegisterApply from '@/client/components/logged_out/register_apply.vue';
import PolicyLink from '@/client/components/common/PolicyLink.vue';
import enRegistration from '@/client/locales/en/registration.json';

const routes: RouteRecordRaw[] = [
  { path: '/login',  component: {}, name: 'login', props: true },
  { path: '/register', component: {}, name: 'register', props: true },
  { path: '/apply',  component: {}, name: 'register-apply', props: true },
  { path: '/reset',  component: {}, name: 'reset_password', props: true },
  { path: '/policy', component: {}, name: 'instance-policy' },
];

const mountedApply = () => {
  let router = createRouter({
    history: createMemoryHistory(),
    routes: routes,
  });
  let authn = {
    register_apply: async () => {
      return true;
    },
  };

  const wrapper = mountComponent(RegisterApply, router, {
    provide: {
      site_config: {
        settings: () => ({ registrationMode: 'apply' }),
      },
      authn,
    },
    stubs: {
      SuccessState: { template: '<div class="success-stub"><slot /></div>' },
    },
  });

  return { wrapper, router, authn };
};

describe('Register Apply Form Validation', () => {
  const sandbox = sinon.createSandbox();
  let currentWrapper: ReturnType<typeof mountedApply>['wrapper'] | null = null;

  afterEach(() => {
    currentWrapper?.unmount();
    currentWrapper = null;
    sandbox.restore();
  });

  it('missing email shows error', async () => {
    const { wrapper, authn } = mountedApply();
    currentWrapper = wrapper;
    let applyStub = sandbox.stub(authn, 'register_apply');

    await wrapper.find('input[type="email"]').setValue('');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(applyStub.called).toBe(false);
  });

  it('missing message with valid email shows error', async () => {
    const { wrapper, authn } = mountedApply();
    currentWrapper = wrapper;
    let applyStub = sandbox.stub(authn, 'register_apply');

    await wrapper.find('input[type="email"]').setValue('user@example.com');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(applyStub.called).toBe(false);
  });

  it('invalid email format shows error', async () => {
    const { wrapper, authn } = mountedApply();
    currentWrapper = wrapper;
    let applyStub = sandbox.stub(authn, 'register_apply');

    await wrapper.find('input[type="email"]').setValue('not-an-email');
    await wrapper.find('textarea').setValue('I would like to join');

    await wrapper.find('form').trigger('submit.prevent');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(applyStub.called).toBe(false);
  });

  it('renders the shared PolicyLink component', async () => {
    const { wrapper } = mountedApply();
    currentWrapper = wrapper;
    await flushPromises();

    expect(wrapper.findComponent(PolicyLink).exists()).toBe(true);
  });

  describe('server and exception failures', () => {
    const rateLimited = {
      message: 'Request failed with status code 429',
      response: { status: 429, data: { errorName: 'RateLimitError', error: 'Too many requests' } },
    };
    const named = (errorName: string) => ({ message: 'x', response: { status: 400, data: { errorName } } });

    const submitRejected = async (rejection: unknown) => {
      const { wrapper, authn } = mountedApply();
      currentWrapper = wrapper;
      sandbox.stub(authn, 'register_apply').rejects(rejection);
      await wrapper.find('input[type="email"]').setValue('user@example.com');
      await wrapper.find('textarea').setValue('I would like to join');
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();
      return wrapper.find('[role="alert"]').text();
    };

    it.each([
      ['RateLimitError', rateLimited, enRegistration.apply.rate_limited],
      ['AccountApplicationsClosedError', named('AccountApplicationsClosedError'), enRegistration.apply.account_applications_closed],
      ['ApplicationProcessingError', named('ApplicationProcessingError'), enRegistration.apply.application_processing_error],
    ])('shows the fixed message for %s', async (_name, rejection, expected) => {
      expect(await submitRejected(rejection)).toBe(expected);
    });

    it.each([
      ['an unrecognised errorName', named('SomethingNew')],
      ['a message that is a real key and no response', { message: 'account_applications_closed' }],
      ['a thrown string', 'account_applications_closed'],
      ['a response with only data.error', { message: 'x', response: { data: { error: 'account_applications_closed' } } }],
    ])('shows the unknown-error copy for %s', async (_label, rejection) => {
      const text = await submitRejected(rejection);
      expect(text).toBe(enRegistration.apply.unknown_error);
      expect(text).not.toContain('apply.');
    });
  });

  it('valid email with message proceeds to apply', async () => {
    const { wrapper, authn } = mountedApply();
    currentWrapper = wrapper;
    let applyStub = sandbox.stub(authn, 'register_apply');
    applyStub.resolves();

    await wrapper.find('input[type="email"]').setValue('user@example.com');
    await wrapper.find('textarea').setValue('I would like to join');

    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    expect(applyStub.calledWith('user@example.com', 'I would like to join')).toBe(true);
    expect(wrapper.find('.success-stub').isVisible()).toBe(true);
  });
});

describe('Register Apply stylesheet', () => {
  const source = readFileSync(
    resolve(__dirname, '../components/logged_out/register_apply.vue'),
    'utf8',
  );
  const style = source.slice(source.indexOf('<style'));

  it('takes the textarea placeholder colour from the muted text token', () => {
    expect(style).toMatch(/&::placeholder\s*\{\s*color:\s*var\(--pav-text-muted\)/);
  });

  it('has no prefers-color-scheme block', () => {
    expect(style).not.toContain('prefers-color-scheme');
  });
});
