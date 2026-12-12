import { expect, describe, it, vi, afterEach } from 'vitest';
import { createMemoryHistory, createRouter, Router, RouteRecordRaw } from 'vue-router';
import { flushPromises } from '@vue/test-utils';

import { mountComponent } from '@/client/test/lib/vue';
import AcceptInvite from '@/client/components/logged_out/accept_invite.vue';
import { MIN_PASSWORD_LENGTH } from '@/common/validation/password';
import { ACCOUNT_CREATED_NOTICE } from '@/client/service/authn';
import enRegistration from '@/client/locales/en/registration.json';

const routes: RouteRecordRaw[] = [
  { path: '/login', component: {}, name: 'login' },
  { path: '/invitation', component: {}, name: 'accept_invite' },
  { path: '/calendar', component: {}, name: 'calendar' },
];

const INVITED_EMAIL = 'invitee@example.com';
const VALID_PASSWORD = 'password123';

const mountAcceptInvite = async (acceptInvitation: ReturnType<typeof vi.fn>) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });
  await router.push({ path: '/invitation', query: { code: 'invite-code' } });
  await router.isReady();

  const authn = {
    check_invite_token: vi.fn().mockResolvedValue({ valid: true, email: INVITED_EMAIL }),
    accept_invitation: acceptInvitation,
  };

  const wrapper = mountComponent(AcceptInvite, router, { provide: { authn } });
  await flushPromises();

  return { wrapper, router, authn };
};

const submitValidPassword = async (wrapper: Awaited<ReturnType<typeof mountAcceptInvite>>['wrapper']) => {
  await wrapper.find('#invite-password').setValue(VALID_PASSWORD);
  await wrapper.find('#invite-password2').setValue(VALID_PASSWORD);
  await wrapper.find('form').trigger('submit.prevent');
  await flushPromises();
};

describe('accept_invite.vue', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the invited email and the password rules, and describes the password input by the rules', async () => {
    const { wrapper } = await mountAcceptInvite(vi.fn());

    const email = wrapper.find('#invite-email');
    expect(email.exists()).toBe(true);
    expect((email.element as HTMLInputElement).value).toBe(INVITED_EMAIL);
    expect(email.attributes('type')).toBe('email');
    expect(email.attributes('readonly')).toBeDefined();
    expect(email.attributes('autocomplete')).toBe('username');
    expect(email.attributes('dir')).toBe('ltr');

    const label = wrapper.find('label[for="invite-email"]');
    expect(label.exists()).toBe(true);
    expect(label.classes()).not.toContain('sr-only');
    expect(label.text()).toBe('Email');

    const rules = wrapper.find('#accept-invite-password-rules');
    expect(rules.exists()).toBe(true);
    expect(rules.text()).toContain(String(MIN_PASSWORD_LENGTH));

    const describedBy = wrapper.find('#invite-password').attributes('aria-describedby') ?? '';
    expect(describedBy.split(' ')).toContain('accept-invite-password-rules');
  });

  it('describes the password input by both the rules and the error when an error shows', async () => {
    const { wrapper } = await mountAcceptInvite(vi.fn());

    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    const describedBy = (wrapper.find('#invite-password').attributes('aria-describedby') ?? '').split(' ');
    expect(describedBy).toContain('accept-invite-password-rules');
    expect(describedBy).toContain('accept-invite-error');
  });

  it('replaces the route with /calendar when the accept signs the person in', async () => {
    const acceptInvitation = vi.fn().mockResolvedValue({ signedIn: true });
    const { wrapper, router } = await mountAcceptInvite(acceptInvitation);
    const replace = vi.spyOn(router, 'replace');
    const push = vi.spyOn(router, 'push');

    await submitValidPassword(wrapper);

    expect(acceptInvitation).toHaveBeenCalledWith('invite-code', VALID_PASSWORD, INVITED_EMAIL);
    expect(replace).toHaveBeenCalledWith('/calendar');
    expect(push).not.toHaveBeenCalled();
  });

  it('replaces the route with sign in, the email and the account-created notice when signing in fails', async () => {
    const acceptInvitation = vi.fn().mockResolvedValue({ signedIn: false });
    const { wrapper, router } = await mountAcceptInvite(acceptInvitation);
    const replace = vi.spyOn(router, 'replace');

    await submitValidPassword(wrapper);

    expect(replace).toHaveBeenCalledWith({
      name: 'login',
      query: { email: INVITED_EMAIL, notice: ACCOUNT_CREATED_NOTICE },
    });
  });

  it('shows the unknown-error copy and does not navigate when the accept is rejected with an unrecognised message', async () => {
    const acceptInvitation = vi.fn().mockRejectedValue(new Error('bad_token'));
    const { wrapper, router } = await mountAcceptInvite(acceptInvitation);
    const replace = vi.spyOn(router, 'replace');
    const push = vi.spyOn(router, 'push');

    await submitValidPassword(wrapper);

    const text = wrapper.find('#accept-invite-error').text();
    expect(text).toContain(enRegistration.accept_invite.unknown_error);
    expect(text).not.toContain('bad_token');
    expect(wrapper.find('form').exists()).toBe(true);
    expect(replace).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe('/invitation');
  });

  it.each([
    ['InvitationAcceptanceError', 'bad_token'],
    ['password_too_short', 'password_too_short'],
    ['password_needs_variety', 'password_needs_variety'],
  ])('maps the server errorName %s to its fixed message', async (errorName, key) => {
    const acceptInvitation = vi.fn().mockRejectedValue({
      message: 'Request failed with status code 400',
      response: { data: { error: 'ignored text', errorName } },
    });
    const { wrapper } = await mountAcceptInvite(acceptInvitation);

    await submitValidPassword(wrapper);

    const text = wrapper.find('#accept-invite-error').text();
    expect(text).toContain(enRegistration.accept_invite[key]);
    expect(text).not.toContain('Request failed');
  });

  it('shows the unknown-error copy for an unrecognised errorName', async () => {
    const acceptInvitation = vi.fn().mockRejectedValue({
      response: { data: { errorName: 'RateLimitError' } },
    });
    const { wrapper } = await mountAcceptInvite(acceptInvitation);

    await submitValidPassword(wrapper);

    expect(wrapper.find('#accept-invite-error').text()).toContain(enRegistration.accept_invite.unknown_error);
  });
});
