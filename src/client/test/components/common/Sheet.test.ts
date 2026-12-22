import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';

import Sheet from '@/client/components/common/sheet.vue';
import { mountComponent } from '@/client/test/lib/vue';

const routes: RouteRecordRaw[] = [
  { path: '/', component: {}, name: 'home' },
];

const mountSheet = async (props: { title: string } = { title: 'Test Title' }) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });

  await router.push('/');
  await router.isReady();

  const wrapper = mountComponent(Sheet, router, {
    props,
  });

  return wrapper;
};

describe('Sheet', () => {
  let currentWrapper: any = null;

  afterEach(() => {
    if (currentWrapper) {
      currentWrapper.unmount();
      currentWrapper = null;
    }
    vi.restoreAllMocks();
    document.body.classList.remove('modal-open');
  });

  it('renders with title', async () => {
    const wrapper = await mountSheet({ title: 'My Sheet Title' });
    currentWrapper = wrapper;

    await flushPromises();

    expect(wrapper.find('.sheet-header h2').text()).toBe('My Sheet Title');
  });

  it('opens dialog on mount', async () => {
    const wrapper = await mountSheet();
    currentWrapper = wrapper;

    await flushPromises();

    const dialog = wrapper.find('dialog');
    expect(dialog.exists()).toBe(true);
  });

  it('emits close when close button is clicked', async () => {
    const wrapper = await mountSheet();
    currentWrapper = wrapper;

    await flushPromises();

    const closeButton = wrapper.find('.sheet-header button');
    await closeButton.trigger('click');

    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('emits close on escape key', async () => {
    const wrapper = await mountSheet();
    currentWrapper = wrapper;

    await flushPromises();

    const dialog = wrapper.find('dialog');
    await dialog.trigger('keydown.esc');

    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  describe('native close requests', () => {
    beforeEach(() => {
      vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(
        function (this: HTMLDialogElement) {
          this.open = true;
        },
      );
      vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(
        function (this: HTMLDialogElement) {
          this.open = false;
        },
      );
    });

    it('emits close once and syncs state on a native cancel event', async () => {
      const wrapper = await mountSheet();
      currentWrapper = wrapper;
      await flushPromises();

      const dialog = wrapper.find('dialog').element as HTMLDialogElement;
      expect(dialog.open).toBe(true);

      const cancel = new Event('cancel', { cancelable: true });
      dialog.dispatchEvent(cancel);

      expect(wrapper.emitted('close')).toHaveLength(1);
      expect(cancel.defaultPrevented).toBe(true);
      expect(dialog.open).toBe(false);
      expect(document.body.classList.contains('modal-open')).toBe(false);
    });

    it('emits close once when escape is followed by cancel', async () => {
      const wrapper = await mountSheet();
      currentWrapper = wrapper;
      await flushPromises();

      const dialog = wrapper.find('dialog');
      await dialog.trigger('keydown.esc');
      dialog.element.dispatchEvent(new Event('cancel', { cancelable: true }));

      expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('ignores a cancel event bubbling up from a child file input', async () => {
      const wrapper = await mountSheet();
      currentWrapper = wrapper;
      await flushPromises();

      const dialog = wrapper.find('dialog').element as HTMLDialogElement;
      const input = document.createElement('input');
      input.type = 'file';
      dialog.appendChild(input);

      input.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true }));

      expect(wrapper.emitted('close')).toBeUndefined();
      expect(dialog.open).toBe(true);
    });
  });

  it('renders slot content', async () => {
    const router: Router = createRouter({
      history: createMemoryHistory(),
      routes,
    });

    await router.push('/');
    await router.isReady();

    const wrapper = mountComponent(Sheet, router, {
      props: { title: 'Test' },
    });
    currentWrapper = wrapper;

    await flushPromises();

    expect(wrapper.find('.sheet-body').exists()).toBe(true);
  });

  it('has correct aria attributes', async () => {
    const wrapper = await mountSheet({ title: 'Accessible Sheet' });
    currentWrapper = wrapper;

    await flushPromises();

    const dialog = wrapper.find('dialog');
    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(dialog.attributes('aria-labelledby')).toBeDefined();

    const titleId = dialog.attributes('aria-labelledby');
    const h2 = wrapper.find(`#${titleId}`);
    expect(h2.exists()).toBe(true);
    expect(h2.text()).toBe('Accessible Sheet');
  });
});
