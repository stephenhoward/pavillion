import { describe, it, expect, beforeAll, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';

import { mountComponent } from '@/client/test/lib/vue';
import { initI18Next } from '@/client/service/locale';
import AcceptInvite from '@/client/components/logged_out/accept_invite.vue';
import LoginForm from '@/client/components/logged_out/LoginForm.vue';
import PasswordReset from '@/client/components/logged_out/password_reset.vue';

const PASSWORD = 'Str0ng!Passw0rd-xyz';

const routes: RouteRecordRaw[] = [
  { path: '/login', component: {}, name: 'login', props: true },
  { path: '/calendar', component: {}, name: 'calendar' },
  { path: '/reset', component: {}, name: 'reset_password', props: true },
  { path: '/forgot', component: {}, name: 'forgot_password', props: true },
  { path: '/accept', component: {}, name: 'accept' },
];

const makeRouter = (): Router => createRouter({ history: createMemoryHistory(), routes });

/**
 * A browser's Enter in a text field submits the form on keydown and then fires
 * keyup on the field. jsdom does neither implicitly, so replay both.
 */
async function pressEnter(wrapper: any, fieldSelector: string) {
  await wrapper.find('form').trigger('submit');
  await wrapper.find(fieldSelector).trigger('keyup.enter');
  await flushPromises();
}

describe('Enter in the last password field calls the service once', () => {
  beforeAll(() => {
    initI18Next();
  });

  it('accept invitation', async () => {
    const accept_invitation = vi.fn().mockResolvedValue({ signedIn: false });
    const authn = {
      check_invite_token: vi.fn().mockResolvedValue({ valid: true, email: 'a@example.com' }),
      accept_invitation,
    };
    const router = makeRouter();
    await router.push('/accept?code=abc');
    await router.isReady();
    const wrapper = mountComponent(AcceptInvite, router, { provide: { authn } });
    await flushPromises();

    await wrapper.find('input#invite-password').setValue(PASSWORD);
    await wrapper.find('input#invite-password2').setValue(PASSWORD);
    await pressEnter(wrapper, 'input#invite-password2');

    expect(accept_invitation).toHaveBeenCalledTimes(1);
  });

  it('accept invitation ignores a second submit while one is in flight', async () => {
    let resolve: (v: any) => void = () => {};
    const accept_invitation = vi.fn().mockReturnValue(new Promise(r => { resolve = r; }));
    const authn = {
      check_invite_token: vi.fn().mockResolvedValue({ valid: true, email: 'a@example.com' }),
      accept_invitation,
    };
    const router = makeRouter();
    await router.push('/accept?code=abc');
    await router.isReady();
    const wrapper = mountComponent(AcceptInvite, router, { provide: { authn } });
    await flushPromises();

    await wrapper.find('input#invite-password').setValue(PASSWORD);
    await wrapper.find('input#invite-password2').setValue(PASSWORD);
    await wrapper.find('form').trigger('submit');
    await wrapper.find('form').trigger('submit');
    expect(accept_invitation).toHaveBeenCalledTimes(1);

    resolve({ signedIn: false });
    await flushPromises();
  });

  it('sign in', async () => {
    const login = vi.fn().mockResolvedValue(false);
    const router = makeRouter();
    await router.push('/login');
    await router.isReady();
    const wrapper = mountComponent(LoginForm, router, { provide: { authn: { login } } });

    await wrapper.find('input#login-email').setValue('a@example.com');
    await wrapper.find('input#login-password').setValue(PASSWORD);
    await pressEnter(wrapper, 'input#login-password');

    expect(login).toHaveBeenCalledTimes(1);
  });

  it('password reset', async () => {
    const use_password_reset_token = vi.fn().mockResolvedValue({});
    const authn = {
      check_password_reset_token: vi.fn().mockResolvedValue({ valid: true, isNewAccount: false }),
      use_password_reset_token,
    };
    const router = makeRouter();
    await router.push('/reset');
    await router.isReady();
    const wrapper = mountComponent(PasswordReset, router, { provide: { authn } });

    await wrapper.find('input#reset-code').setValue('good-code');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    await wrapper.find('input#new-password').setValue(PASSWORD);
    await wrapper.find('input#confirm-password').setValue(PASSWORD);
    await pressEnter(wrapper, 'input#confirm-password');

    expect(use_password_reset_token).toHaveBeenCalledTimes(1);
  });
});
