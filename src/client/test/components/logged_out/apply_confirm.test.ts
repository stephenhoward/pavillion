import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { flushPromises, VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';

import { mountComponent } from '@/client/test/lib/vue';
import { initI18Next } from '@/client/service/locale';
import ApplyConfirm from '@/client/components/logged_out/apply_confirm.vue';

const TEST_TOKEN = 'test-confirm-token-abc123';

const routes: RouteRecordRaw[] = [
  { path: '/', component: { template: '<div />' }, name: 'app' },
  { path: '/auth/login', component: { template: '<div />' }, name: 'login' },
  { path: '/auth/apply', component: { template: '<div />' }, name: 'register-apply' },
  { path: '/auth/apply/confirm/:token', component: ApplyConfirm, name: 'apply-confirm' },
];

interface MockAuthn {
  confirmApplication: ReturnType<typeof vi.fn>;
}

function makeAuthn(confirmApplication: ReturnType<typeof vi.fn>): MockAuthn {
  return { confirmApplication };
}

async function mountApplyConfirm(
  authn: MockAuthn,
  token: string = TEST_TOKEN,
): Promise<VueWrapper> {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });
  await router.push(`/auth/apply/confirm/${token}`);
  await router.isReady();
  return mountComponent(ApplyConfirm, router, { provide: { authn } });
}

describe('ApplyConfirm Component (client logged_out)', () => {
  beforeAll(() => {
    initI18Next();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('Confirming State', () => {
    it('should render the in-progress message while the POST is in flight', async () => {
      // Arrange a pending POST so the component stays in the confirming state
      const authn = makeAuthn(vi.fn().mockReturnValueOnce(new Promise(() => {
        // never resolves
      })));

      const wrapper = await mountApplyConfirm(authn);

      expect(wrapper.text()).toContain('Confirming your email address');
      // No button is ever rendered — the confirm fires automatically on mount
      expect(wrapper.find('button').exists()).toBe(false);
      wrapper.unmount();
    });

    it('should confirm automatically on mount with the route token', async () => {
      const authn = makeAuthn(vi.fn().mockResolvedValueOnce(true));

      const wrapper = await mountApplyConfirm(authn);
      await flushPromises();

      expect(authn.confirmApplication).toHaveBeenCalledTimes(1);
      expect(authn.confirmApplication).toHaveBeenCalledWith(TEST_TOKEN);
      wrapper.unmount();
    });
  });

  describe('Successful Confirmation', () => {
    it('should render the success message after a successful POST', async () => {
      const authn = makeAuthn(vi.fn().mockResolvedValueOnce(true));

      const wrapper = await mountApplyConfirm(authn);
      await flushPromises();

      expect(wrapper.text()).toContain('application is now under review');
      expect(wrapper.find('button').exists()).toBe(false);
      wrapper.unmount();
    });

    it('should render a router-link back to login in the success state', async () => {
      const authn = makeAuthn(vi.fn().mockResolvedValueOnce(true));

      const wrapper = await mountApplyConfirm(authn);
      await flushPromises();

      const homeLink = wrapper.find('a.forgot');
      expect(homeLink.exists()).toBe(true);
      expect(homeLink.attributes('href')).toBe('/auth/login');
      wrapper.unmount();
    });
  });

  describe('Invalid / Expired Token State', () => {
    it('should render the generic invalid/expired copy when the confirmation is rejected', async () => {
      const authn = makeAuthn(vi.fn().mockResolvedValueOnce(false));

      const wrapper = await mountApplyConfirm(authn);
      await flushPromises();

      expect(wrapper.text()).toContain('confirmation link is invalid');
      // The success copy must NOT appear
      expect(wrapper.text()).not.toContain('application is now under review');
      wrapper.unmount();
    });

    it.each([400, 403, 404])('should render the same generic copy for a %i answer', async (status) => {
      const authn = makeAuthn(vi.fn().mockRejectedValue(Object.assign(new Error('refused'), { status })));

      const wrapper = await mountApplyConfirm(authn);
      await flushPromises();

      expect(wrapper.text()).toContain('confirmation link is invalid');
      expect(wrapper.find('button').exists()).toBe(false);
      wrapper.unmount();
    });

    it('should render a router-link back to the apply form in the invalid state', async () => {
      const authn = makeAuthn(vi.fn().mockResolvedValueOnce(false));

      const wrapper = await mountApplyConfirm(authn);
      await flushPromises();

      const reapplyLink = wrapper.find('a.forgot');
      expect(reapplyLink.exists()).toBe(true);
      expect(reapplyLink.attributes('href')).toBe('/auth/apply');
      wrapper.unmount();
    });
  });

  describe('Could Not Confirm State', () => {
    const noAnswer = () => new Error('Network Error');
    const answered = (status: number) => Object.assign(new Error('failed'), { status });

    it.each<[string, () => Error]>([
      ['no answer', noAnswer],
      ['a 500', () => answered(500)],
      ['a 503', () => answered(503)],
      ['a 429', () => answered(429)],
    ])('should offer a retry, not call the link invalid, after %s', async (_case, failure) => {
      const authn = makeAuthn(vi.fn().mockRejectedValue(failure()));

      const wrapper = await mountApplyConfirm(authn);
      await flushPromises();

      expect(wrapper.find('[role="alert"]').text()).toContain('could not be confirmed');
      expect(wrapper.text()).not.toContain('confirmation link is invalid');
      expect(wrapper.find('button').text()).toBe('Try again');
      expect(wrapper.find('a.forgot').attributes('href')).toBe('/auth/login');
      wrapper.unmount();
    });

    it('should confirm again once per retry and keep focus on the heading', async () => {
      let answer: (confirmed: boolean) => void = () => {};
      const authn = makeAuthn(vi.fn()
        .mockRejectedValueOnce(noAnswer())
        .mockReturnValueOnce(new Promise((resolve) => {
          answer = resolve;
        })));

      const wrapper = await mountApplyConfirm(authn);
      document.body.appendChild(wrapper.element);
      await flushPromises();

      const button = wrapper.find('button');
      button.trigger('click');
      button.trigger('click');
      await flushPromises();

      expect(authn.confirmApplication).toHaveBeenCalledTimes(2);
      expect(authn.confirmApplication).toHaveBeenLastCalledWith(TEST_TOKEN);
      expect(wrapper.text()).toContain('Confirming your email address');
      expect(document.activeElement).toBe(wrapper.find('h2').element);

      answer(true);
      await flushPromises();

      expect(wrapper.text()).toContain('application is now under review');
      expect(document.activeElement).toBe(wrapper.find('h2').element);
      wrapper.element.remove();
      wrapper.unmount();
    });

    it('should show the refusal copy when a retry is refused', async () => {
      const authn = makeAuthn(vi.fn()
        .mockRejectedValueOnce(noAnswer())
        .mockResolvedValueOnce(false));

      const wrapper = await mountApplyConfirm(authn);
      await flushPromises();
      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(wrapper.text()).toContain('confirmation link is invalid');
      expect(wrapper.find('button').exists()).toBe(false);
      wrapper.unmount();
    });
  });

  describe('Result Focus', () => {
    it.each<[string, boolean, string]>([
      ['success', true, 'application is now under review'],
      ['refusal', false, 'confirmation link is invalid'],
    ])('should move focus to the heading on %s', async (_case, confirmed, copy) => {
      let answer: (value: boolean) => void = () => {};
      const authn = makeAuthn(vi.fn().mockReturnValueOnce(new Promise((resolve) => {
        answer = resolve;
      })));

      const wrapper = await mountApplyConfirm(authn);
      document.body.appendChild(wrapper.element);
      answer(confirmed);
      await flushPromises();

      expect(wrapper.text()).toContain(copy);
      expect(document.activeElement).toBe(wrapper.find('h2').element);
      wrapper.element.remove();
      wrapper.unmount();
    });
  });
});
