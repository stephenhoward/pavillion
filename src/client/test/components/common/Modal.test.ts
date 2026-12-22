import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router } from 'vue-router';

import Modal from '@/client/components/common/modal.vue';
import { mountComponent } from '@/client/test/lib/vue';

const mountModal = async () => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: {}, name: 'home' }],
  });

  await router.push('/');
  await router.isReady();

  return mountComponent(Modal, router, { props: { title: 'Test Title' } });
};

describe('Modal', () => {
  let currentWrapper: any = null;

  beforeEach(() => {
    // happy-dom does not implement native <dialog> showModal()/close().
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

  afterEach(() => {
    if (currentWrapper) {
      currentWrapper.unmount();
      currentWrapper = null;
    }
    vi.restoreAllMocks();
    document.body.classList.remove('modal-open');
  });

  it('emits close once on escape key', async () => {
    const wrapper = await mountModal();
    currentWrapper = wrapper;
    await flushPromises();

    await wrapper.find('dialog').trigger('keydown.esc');

    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('emits close once and syncs state on a native cancel event', async () => {
    const wrapper = await mountModal();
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
    const wrapper = await mountModal();
    currentWrapper = wrapper;
    await flushPromises();

    const dialog = wrapper.find('dialog');
    await dialog.trigger('keydown.esc');
    dialog.element.dispatchEvent(new Event('cancel', { cancelable: true }));

    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('ignores a cancel event bubbling up from a child file input', async () => {
    const wrapper = await mountModal();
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
