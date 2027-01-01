import { inspect } from 'node:util';
import { expect, describe, it, vi, afterEach } from 'vitest';
import { flushPromises, VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router, RouteRecordRaw } from 'vue-router';
import axios, { AxiosError } from 'axios';
import sinon from 'sinon';

import { mountComponent } from '@/client/test/lib/vue';
import PasswordReset from '@/client/components/logged_out/password_reset.vue';
import AuthenticationService from '@/client/service/authn';
import enAuthentication from '@/client/locales/en/authentication.json';

const copy = enAuthentication.reset_password;
const VALID_PASSWORD = 'password123';

const routes: RouteRecordRaw[] = [
  { path: '/auth/login', component: {}, name: 'login' },
  { path: '/reset', component: {}, name: 'reset_password' },
  { path: '/forgot', component: {}, name: 'forgot_password' },
];

const sandbox = sinon.createSandbox();
const services: AuthenticationService[] = [];
let mounted: VueWrapper | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  sandbox.restore();
  for (const service of services) {
    axios.interceptors.request.eject(service._requestInterceptorId);
    axios.interceptors.response.eject(service._responseInterceptorId);
  }
  services.length = 0;
});

const mountPasswordReset = async (authn: unknown, path = '/reset?code=test-code') => {
  const router: Router = createRouter({ history: createMemoryHistory(), routes });
  await router.push(path);
  await router.isReady();
  const push = vi.spyOn(router, 'push');
  const wrapper = mountComponent(PasswordReset, router, { provide: { authn }, attachTo: document.body });
  mounted = wrapper;
  return { wrapper, router, push };
};

/** The real service, so these tests cover how it reports a failed request. */
const realAuthn = () => {
  const service = new AuthenticationService(window.localStorage);
  services.push(service);
  return service;
};

const noResponse = () => new AxiosError('Network Error', 'ERR_NETWORK');
const httpError = (status: number) => new AxiosError(
  `Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', undefined, undefined, { status, data: {} } as any,
);

const submitPasswords = async (wrapper: VueWrapper, password = VALID_PASSWORD, confirm = password) => {
  await wrapper.find('#new-password').setValue(password);
  await wrapper.find('#confirm-password').setValue(confirm);
  await wrapper.find('form').trigger('submit');
  await flushPromises();
};

describe('password_reset.vue link check', () => {
  it('shows a loading message and no fields while the check is pending', async () => {
    const { wrapper } = await mountPasswordReset({
      check_password_reset_token: () => new Promise(() => {}),
    });
    await flushPromises();

    expect(wrapper.find('[role="status"]').text()).toBe(copy.checking);
    expect(wrapper.find('input').exists()).toBe(false);
    expect(wrapper.find('form').exists()).toBe(false);
  });

  it('says a refused link is invalid or expired and links to request a new one', async () => {
    // The server refuses a code with a 200 that carries no `valid`.
    sandbox.stub(axios, 'get').resolves({
      status: 200,
      data: { error: 'Invalid or expired password reset code', errorName: 'InvalidPasswordResetCodeError' },
    });
    const { wrapper } = await mountPasswordReset(realAuthn());
    await flushPromises();

    expect(wrapper.find('[role="alert"]').text()).toBe(copy.invalid_link);
    expect(copy.invalid_link).toMatch(/invalid or has expired/);
    expect(wrapper.find('a').attributes('href')).toBe('/forgot');
    expect(wrapper.find('input').exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.find('h3').element);
  });

  it('shows not valid without calling the check when the address has no code', async () => {
    const check = vi.fn();
    const { wrapper } = await mountPasswordReset({ check_password_reset_token: check }, '/reset');
    await flushPromises();

    expect(wrapper.find('[role="alert"]').text()).toBe(copy.invalid_link);
    expect(wrapper.find('a').attributes('href')).toBe('/forgot');
    expect(check).not.toHaveBeenCalled();
  });

  it.each([
    ['no response', noResponse],
    ['a 429', () => httpError(429)],
    ['a 500', () => httpError(500)],
  ])('says the check could not be completed, not that the link expired, on %s', async (_label, failure) => {
    sandbox.stub(axios, 'get').rejects(failure());
    const { wrapper } = await mountPasswordReset(realAuthn());
    await flushPromises();

    expect(wrapper.find('[role="alert"]').text()).toBe(copy.check_failed);
    expect(wrapper.find('button').text()).toBe(copy.try_again);
    expect(wrapper.text()).not.toMatch(/expired|invalid/i);
    expect(wrapper.find('input').exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.find('h3').element);
  });

  it('re-runs the check from Try again, back through the loading message', async () => {
    let answer: (value: unknown) => void = () => {};
    const get = sandbox.stub(axios, 'get');
    get.onFirstCall().rejects(noResponse());
    get.onSecondCall().returns(new Promise(resolve => { answer = resolve; }));
    const { wrapper } = await mountPasswordReset(realAuthn());
    await flushPromises();

    await wrapper.find('button').trigger('click');
    expect(wrapper.find('[role="status"]').text()).toBe(copy.checking);

    answer({ status: 200, data: { valid: true, isNewAccount: false } });
    await flushPromises();
    expect(get.callCount).toBe(2);
    expect(wrapper.find('h3').text()).toBe(copy.code_validated_title);
    expect(wrapper.find('#new-password').exists()).toBe(true);
    expect(document.activeElement).toBe(wrapper.find('h3').element);
  });

  it('shows the registration title and prompt for a new account', async () => {
    const { wrapper } = await mountPasswordReset({
      check_password_reset_token: async () => ({ valid: true, isNewAccount: true }),
    });
    await flushPromises();

    expect(wrapper.find('h3').text()).toBe(copy.new_account_password_title);
    expect(wrapper.find('.instructions').text()).toBe(copy.registration_new_password);
  });
});

describe('password_reset.vue setting the password', () => {
  it('stays on the page with the entries kept when the request gets no response, and submitting again retries', async () => {
    sandbox.stub(axios, 'get').resolves({ status: 200, data: { valid: true } });
    const post = sandbox.stub(axios, 'post');
    post.onFirstCall().rejects(noResponse());
    post.onSecondCall().resolves({ status: 200, data: {} });
    const { wrapper, push } = await mountPasswordReset(realAuthn());
    await flushPromises();

    await submitPasswords(wrapper);

    const alert = wrapper.find('#reset-password-error');
    expect(alert.text()).toBe(copy.password_not_changed);
    expect(copy.password_not_changed).toMatch(/password was not changed/);
    expect((wrapper.find('#new-password').element as HTMLInputElement).value).toBe(VALID_PASSWORD);
    expect((wrapper.find('#confirm-password').element as HTMLInputElement).value).toBe(VALID_PASSWORD);
    for (const field of ['#new-password', '#confirm-password']) {
      expect(wrapper.find(field).attributes('aria-describedby')).toBe('reset-password-error');
      expect(wrapper.find(field).attributes('aria-invalid')).toBe('false');
    }
    expect(push).not.toHaveBeenCalled();

    await wrapper.find('form').trigger('submit');
    await flushPromises();
    expect(post.callCount).toBe(2);
    expect(post.secondCall.args[1]).toEqual({ password: VALID_PASSWORD });
    expect(push).toHaveBeenCalledWith('/auth/login');
  });

  it('sends one request for two submits while it is pending, and allows another try after a failure', async () => {
    let fail: (error: unknown) => void = () => {};
    const setToken = vi.fn()
      .mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }))
      .mockResolvedValue({});
    const { wrapper } = await mountPasswordReset({
      check_password_reset_token: async () => ({ valid: true }),
      use_password_reset_token: setToken,
    });
    await flushPromises();

    await submitPasswords(wrapper);
    await wrapper.find('form').trigger('submit');
    expect(setToken).toHaveBeenCalledTimes(1);

    fail(noResponse());
    await flushPromises();
    await wrapper.find('form').trigger('submit');
    await flushPromises();
    expect(setToken).toHaveBeenCalledTimes(2);
  });

  it('ignores a submit after the password is set, while the page is still changing', async () => {
    const setToken = vi.fn().mockResolvedValue({});
    const { wrapper, push } = await mountPasswordReset({
      check_password_reset_token: async () => ({ valid: true }),
      use_password_reset_token: setToken,
    });
    await flushPromises();
    push.mockReturnValue(new Promise(() => {}));

    await submitPasswords(wrapper);
    await submitPasswords(wrapper);

    expect(setToken).toHaveBeenCalledTimes(1);
    expect(wrapper.find('#reset-password-error').text()).toBe('');
  });

  it('replaces an earlier field error with the failure message', async () => {
    const { wrapper } = await mountPasswordReset({
      check_password_reset_token: async () => ({ valid: true }),
      use_password_reset_token: async () => { throw noResponse(); },
    });
    await flushPromises();
    await wrapper.find('#new-password').setValue('abc');
    await wrapper.find('#new-password').trigger('blur');
    expect(wrapper.find('#reset-password-error').text()).toContain('at least');
    expect(wrapper.find('#new-password').attributes('aria-invalid')).toBe('true');

    await submitPasswords(wrapper);

    expect(wrapper.find('#reset-password-error').text()).toBe(copy.password_not_changed);
  });

  it('links a mismatched-passwords alert to both password inputs', async () => {
    const { wrapper } = await mountPasswordReset({
      check_password_reset_token: async () => ({ valid: true, isNewAccount: false }),
    });
    await flushPromises();

    await submitPasswords(wrapper, 'abc', 'xyz');

    const alert = wrapper.find('[role="alert"]');
    expect(alert.attributes('id')).toBe('reset-password-error');
    expect(alert.text()).toBe(copy.bad_password_match);
    expect(wrapper.find('#new-password').attributes('aria-invalid')).toBe('true');
    expect(wrapper.find('#confirm-password').attributes('aria-invalid')).toBe('true');
    expect(wrapper.find('#new-password').attributes('aria-describedby')).toBe('reset-password-error');
    expect(wrapper.find('#confirm-password').attributes('aria-describedby')).toBe('reset-password-error');
  });
});

describe('password_reset.vue console output', () => {
  const CODE = 'secret-reset-code';
  const PASSWORD = 'secretpassword123';

  const failedRequest = () => new AxiosError('Network Error', 'ERR_NETWORK', {
    url: `/api/auth/v1/reset-password/${CODE}`,
    data: JSON.stringify({ code: CODE, password: PASSWORD }),
  } as any);

  it('logs neither the code nor the password when the link check and the new password are rejected', async () => {
    const spies = (Object.keys(console) as (keyof Console)[])
      .filter(name => typeof console[name] === 'function')
      .map(name => sandbox.stub(console, name as any));
    const get = sandbox.stub(axios, 'get');
    get.onFirstCall().rejects(failedRequest());
    get.onSecondCall().resolves({ status: 200, data: { valid: true } });
    const post = sandbox.stub(axios, 'post').rejects(failedRequest());
    const { wrapper } = await mountPasswordReset(realAuthn(), `/reset?code=${CODE}`);
    await flushPromises();

    await wrapper.find('button').trigger('click');
    await flushPromises();
    await submitPasswords(wrapper, PASSWORD);

    expect(get.callCount).toBe(2);
    expect(post.callCount).toBe(1);
    const logged = spies.flatMap(spy => spy.args.map(args => inspect(args, { depth: Infinity })));
    expect(logged.filter(line => line.includes(CODE) || line.includes(PASSWORD))).toEqual([]);
  });
});
