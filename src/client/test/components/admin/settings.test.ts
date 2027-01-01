import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushPromises, VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { mountComponent } from '@/client/test/lib/vue';
import AdminSettings from '@/client/components/admin/settings.vue';
import Config from '@/client/service/config';

const settings = {
  registrationMode: 'open',
  defaultDateRange: '2weeks' as const,
  enabledLanguages: ['en', 'es'],
};

describe('Admin settings', () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  it('should wire the selected language tab to the panel holding its fields', async () => {
    vi.spyOn(Config, 'init').mockResolvedValue({ settings: () => settings } as unknown as Config);
    const router = createRouter({ history: createMemoryHistory(), routes: [] });
    wrapper = mountComponent(AdminSettings, router, {
      provide: { site_config: { settings: () => settings } },
      stubs: { HousekeepingStatus: true, LanguageSettings: true },
    });
    await flushPromises();

    const expectSelectedTabPanel = () => {
      const tab = wrapper.find('[role="tab"][aria-selected="true"]');
      const panel = wrapper.find(`[id="${tab.attributes('aria-controls')}"]`);
      expect(panel.exists()).toBe(true);
      expect(panel.attributes('role')).toBe('tabpanel');
      expect(panel.attributes('aria-labelledby')).toBe(tab.attributes('id'));
      expect(panel.findAll('textarea').map(field => field.attributes('id')))
        .toEqual(['instanceDescription', 'instancePolicy']);
      expect(panel.find('select').exists()).toBe(false);
    };

    expectSelectedTabPanel();
    const firstTabId = wrapper.find('[role="tab"][aria-selected="true"]').attributes('id');
    await wrapper.findAll('[role="tab"]')[1].trigger('click');
    expect(wrapper.find('[role="tab"][aria-selected="true"]').attributes('id')).not.toBe(firstTabId);
    expectSelectedTabPanel();
  });
});
