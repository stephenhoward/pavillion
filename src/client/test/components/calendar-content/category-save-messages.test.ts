import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { flushPromises } from '@vue/test-utils';
import axios from 'axios';
import { mountComponent } from '@/client/test/lib/vue';
import categories from '@/client/components/logged_in/calendar-content/categories.vue';
import { useToast, resetToastState } from '@/client/composables/useToast';

const URL = '/api/v1/calendars/calendar-123/categories';

/**
 * Real list, editor and CategoryService; only HTTP is stubbed.
 */
describe('Category save messages', () => {
  let wrapper: any;
  let stored: Record<string, any>[];

  const mountList = async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: {} }],
    });
    wrapper = mountComponent(categories, router, { props: { calendarId: 'calendar-123' } });
    await flushPromises();
  };

  const toastMessages = () => useToast().toasts.value.map(toast => toast.message);
  const listedNames = () => wrapper.findAll('.category-info__name').map((name: any) => name.text());

  const submit = async (name: string) => {
    await wrapper.find('input.language-input').setValue(name);
    await wrapper.find('input.language-input').trigger('keyup.enter');
    await flushPromises();
  };

  beforeEach(() => {
    resetToastState();
    stored = [{
      id: 'cat-1',
      calendarId: 'calendar-123',
      content: { en: { name: 'Music' }, es: { name: 'Música' } },
    }];
    vi.spyOn(axios, 'get').mockImplementation(async () => ({ data: structuredClone(stored) }));
    vi.spyOn(axios, 'post').mockImplementation(async (_url, body: any) => {
      const created = { ...body, id: 'cat-2' };
      stored.push(created);
      return { data: created };
    });
    vi.spyOn(axios, 'put').mockImplementation(async (_url, body: any) => {
      stored[0] = body;
      return { data: body };
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  it('says the category was created after adding one', async () => {
    await mountList();

    const addButton = wrapper.findAll('button').find((b: any) => b.text() === 'Add Category');
    await addButton.trigger('click');
    await submit('Festivals');

    expect(axios.post).toHaveBeenCalledWith(URL, expect.objectContaining({ calendarId: 'calendar-123' }));
    expect(toastMessages()).toEqual(['Category created successfully']);
    expect(listedNames()).toEqual(['Music', 'Festivals']);
  });

  it('says the category was updated after editing one, keeping every language', async () => {
    await mountList();

    await wrapper.find('.category-actions button').trigger('click');
    await submit('Concerts');

    expect(axios.put).toHaveBeenCalledWith(`${URL}/cat-1`, expect.objectContaining({
      id: 'cat-1',
      calendarId: 'calendar-123',
      content: {
        en: { language: 'en', name: 'Concerts' },
        es: { language: 'es', name: 'Música' },
      },
    }));
    expect(toastMessages()).toEqual(['Category updated successfully']);
    expect(listedNames()).toEqual(['Concerts']);
  });
});
