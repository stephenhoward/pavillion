import { describe, it, expect, afterEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, nextTick, ref, type MaybeRefOrGetter } from 'vue';

import { useBeforeUnload } from '@/client/composables/useBeforeUnload';

describe('useBeforeUnload', () => {
  let wrapper: VueWrapper | null = null;

  const mountWith = (active: MaybeRefOrGetter<boolean>) => {
    wrapper = mount(defineComponent({
      setup() {
        useBeforeUnload(active);
        return () => null;
      },
    }));
    return wrapper;
  };

  const reloadIsWarned = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('warns when a ref is already true at setup', () => {
    mountWith(ref(true));

    expect(reloadIsWarned()).toBe(true);
  });

  it('warns only while a ref is true', async () => {
    const active = ref(false);
    mountWith(active);
    expect(reloadIsWarned()).toBe(false);

    active.value = true;
    await nextTick();
    expect(reloadIsWarned()).toBe(true);

    active.value = false;
    await nextTick();
    expect(reloadIsWarned()).toBe(false);
  });

  it('warns only while a getter returns true', async () => {
    const count = ref(1);
    mountWith(() => count.value > 0);
    expect(reloadIsWarned()).toBe(true);

    count.value = 0;
    await nextTick();
    expect(reloadIsWarned()).toBe(false);
  });

  it('does not warn after the component unmounts', () => {
    const host = mountWith(ref(true));
    expect(reloadIsWarned()).toBe(true);

    host.unmount();

    expect(reloadIsWarned()).toBe(false);
  });
});
