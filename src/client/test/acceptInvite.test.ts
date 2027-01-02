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

const mountAcceptInvite = async (
  acceptInvitation: ReturnType<typeof vi.fn>,
  checkInviteToken: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({ valid: true, email: INVITED_EMAIL }),
  options: { query?: Record<string, string>; attachTo?: HTMLElement; session?: { email: string | null } } = {},
) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });
  await router.push({ path: '/invitation', query: options.query ?? { code: 'invite-code' } });
  await router.isReady();

  const session = options.session ?? { email: null };
  const authn = {
    check_invite_token: checkInviteToken,
    accept_invitation: acceptInvitation,
    userEmail: vi.fn(() => session.email),
    logout: vi.fn(() => {
      session.email = null;
    }),
  };

  const wrapper = mountComponent(AcceptInvite, router, { provide: { authn }, ...(options.attachTo ? { attachTo: options.attachTo } : {}) } as any);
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
    ['password_needs_variety', 'password_needs_variety'],
    ['RateLimitError', 'rate_limited'],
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

  it('states the shared minimum length in the too-short message', async () => {
    const acceptInvitation = vi.fn().mockRejectedValue({
      response: { data: { errorName: 'password_too_short' } },
    });
    const { wrapper } = await mountAcceptInvite(acceptInvitation);

    await submitValidPassword(wrapper);

    const text = wrapper.find('#accept-invite-error').text();
    expect(text).toContain(String(MIN_PASSWORD_LENGTH));
    expect(text).not.toContain('{{min}}');
  });

  it('shows the unknown-error copy for an unrecognised errorName', async () => {
    const acceptInvitation = vi.fn().mockRejectedValue({
      response: { data: { errorName: 'SomeOtherError' } },
    });
    const { wrapper } = await mountAcceptInvite(acceptInvitation);

    await submitValidPassword(wrapper);

    expect(wrapper.find('#accept-invite-error').text()).toContain(enRegistration.accept_invite.unknown_error);
  });

  it('shows the rate-limit copy for a 429 on the accept with no errorName', async () => {
    const acceptInvitation = vi.fn().mockRejectedValue({ response: { status: 429, data: {} } });
    const { wrapper } = await mountAcceptInvite(acceptInvitation);

    await submitValidPassword(wrapper);

    expect(wrapper.find('#accept-invite-error').text()).toContain(enRegistration.accept_invite.rate_limited);
  });

  describe('when someone is already signed in', () => {
    const SIGNED_IN_EMAIL = "o'brien@example.com";
    const copy = enRegistration.accept_invite;

    it('names the account and offers sign out in place of the form', async () => {
      const acceptInvitation = vi.fn();
      const { wrapper } = await mountAcceptInvite(acceptInvitation, undefined, { session: { email: SIGNED_IN_EMAIL } });

      expect(wrapper.text()).toContain(SIGNED_IN_EMAIL);
      expect(wrapper.find('button').text()).toBe(copy.sign_out_button);
      expect(wrapper.find('form').exists()).toBe(false);
      expect(acceptInvitation).not.toHaveBeenCalled();
    });

    it('signs out, keeps the code and shows the form for the same invitation', async () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const acceptInvitation = vi.fn().mockResolvedValue({ signedIn: true });
      const { wrapper, router, authn } = await mountAcceptInvite(
        acceptInvitation, undefined, { session: { email: SIGNED_IN_EMAIL }, attachTo: host },
      );

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(authn.logout).toHaveBeenCalledTimes(1);
      expect(router.currentRoute.value.query.code).toBe('invite-code');
      expect(document.activeElement).toBe(wrapper.find('h3').element);

      await submitValidPassword(wrapper);

      expect(acceptInvitation).toHaveBeenCalledWith('invite-code', VALID_PASSWORD, INVITED_EMAIL);
      wrapper.unmount();
      host.remove();
    });

    it('does not accept when a sign-in happened elsewhere after the form was shown', async () => {
      const session: { email: string | null } = { email: null };
      const acceptInvitation = vi.fn();
      const { wrapper } = await mountAcceptInvite(acceptInvitation, undefined, { session });

      session.email = SIGNED_IN_EMAIL;
      await submitValidPassword(wrapper);

      expect(acceptInvitation).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain(SIGNED_IN_EMAIL);
    });
  });

  describe('invitation check', () => {
    const copy = enRegistration.accept_invite as Record<string, string>;
    const rateLimited = { response: { status: 429, data: { errorName: 'RateLimitError' } } };

    it('shows a status message, not the expired card or the form, while the check is pending', async () => {
      const { wrapper } = await mountAcceptInvite(vi.fn(), vi.fn().mockReturnValue(new Promise(() => {})));

      expect(wrapper.find('[role="status"]').text()).toBe(copy.checking);
      expect(wrapper.text()).not.toContain(copy.bad_invite_title);
      expect(wrapper.find('form').exists()).toBe(false);
    });

    it('shows the expired card without a retry button for an InvalidInviteCodeError 404', async () => {
      const check = vi.fn().mockRejectedValue({ response: { status: 404, data: { errorName: 'InvalidInviteCodeError' } } });
      const { wrapper } = await mountAcceptInvite(vi.fn(), check);

      expect(wrapper.text()).toContain(copy.bad_invite_title);
      expect(wrapper.find('button').exists()).toBe(false);
    });

    it.each([
      ['a 429 with RateLimitError', rateLimited],
      ['a bare 429', { response: { status: 429, data: {} } }],
    ])('shows the rate-limit card for %s', async (_label, error) => {
      const { wrapper } = await mountAcceptInvite(vi.fn(), vi.fn().mockRejectedValue(error));

      expect(wrapper.text()).toContain(copy.rate_limited_title);
      expect(wrapper.find('[role="alert"]').text()).toBe(copy.rate_limited);
      expect(wrapper.text()).not.toContain(copy.bad_invite_title);
      expect(wrapper.find('button').text()).toBe(copy.try_again);
    });

    it.each([
      ['a 500 response', { response: { status: 500, data: {} } }],
      ['a network error', new Error('Network Error')],
    ])('shows the could-not-check card for %s', async (_label, error) => {
      const { wrapper } = await mountAcceptInvite(vi.fn(), vi.fn().mockRejectedValue(error));

      expect(wrapper.text()).toContain(copy.check_failed_title);
      expect(wrapper.find('[role="alert"]').text()).toBe(copy.check_failed);
      expect(wrapper.text()).not.toContain(copy.bad_invite_title);
    });

    it('re-runs the check in place when Try again is clicked', async () => {
      const check = vi.fn()
        .mockRejectedValueOnce(new Error('Network Error'))
        .mockResolvedValueOnce({ valid: true, email: INVITED_EMAIL });
      const { wrapper } = await mountAcceptInvite(vi.fn(), check);

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(check).toHaveBeenCalledTimes(2);
      expect((wrapper.find('#invite-email').element as HTMLInputElement).value).toBe(INVITED_EMAIL);
    });

    it('shows the expired card without a request when there is no code', async () => {
      const check = vi.fn();
      const { wrapper } = await mountAcceptInvite(vi.fn(), check, { query: {} });

      expect(wrapper.text()).toContain(copy.bad_invite_title);
      expect(check).not.toHaveBeenCalled();
    });

    it('moves focus to the result heading after a failed check', async () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const { wrapper } = await mountAcceptInvite(
        vi.fn(), vi.fn().mockRejectedValue(new Error('Network Error')), { attachTo: host },
      );

      expect(document.activeElement).toBe(wrapper.find('h3').element);
      wrapper.unmount();
      host.remove();
    });
  });
});
