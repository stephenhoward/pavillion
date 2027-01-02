import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia, Pinia } from 'pinia';
import { createMemoryHistory, createRouter, Router, RouteRecordRaw } from 'vue-router';
import { flushPromises, VueWrapper } from '@vue/test-utils';
import sinon from 'sinon';

import { mountComponent } from '@/client/test/lib/vue';
import CalendarsDashboard from '@/client/components/admin/calendars-dashboard.vue';
import AdminCalendarService from '@/client/service/admin-calendar';
import type {
  AdminCalendarListResponse,
  AdminCalendarRow,
} from '@/client/service/admin-calendar';
import { useCalendarAdminStore } from '@/client/stores/calendarAdminStore';

const routes: RouteRecordRaw[] = [
  { path: '/test', component: {}, name: 'test' },
  { path: '/settings/admin/moderation', component: {}, name: 'moderation' },
];

/**
 * Builds a mock admin calendar row for the test fixtures.
 */
function mockRow(overrides: Partial<AdminCalendarRow> = {}): AdminCalendarRow {
  return {
    id: 'calendar-1',
    urlName: 'test-calendar',
    title: 'Test Calendar',
    owner: {
      accountId: 'account-1',
      displayName: 'Test Owner',
    },
    upcomingEventCount: 3,
    lastActivityAt: '2026-01-15T10:00:00Z',
    fundingStatus: 'none',
    openReportCount: 0,
    widgetAllowedDomain: null,
    ...overrides,
  };
}

/**
 * Wraps a row list into the service response shape.
 */
function mockResponse(
  rows: AdminCalendarRow[],
  overrides: Partial<AdminCalendarListResponse> = {},
): AdminCalendarListResponse {
  return {
    items: rows,
    pagination: {
      currentPage: 1,
      totalPages: 1,
      totalCount: rows.length,
      limit: 20,
    },
    embeddedWithoutCoverCount: 0,
    ...overrides,
  };
}

const mountDashboard = (pinia: Pinia, router: Router = createRouter({ history: createMemoryHistory(), routes })) => {
  return mountComponent(CalendarsDashboard, router, { pinia });
};

/**
 * Finds the checkbox whose label contains the given text.
 */
function findCheckbox(wrapper: VueWrapper, labelText: string) {
  const label = wrapper.findAll('label').find((candidate) => candidate.text().includes(labelText));
  expect(label, `a label containing "${labelText}"`).toBeDefined();
  return label!.find('input[type="checkbox"]');
}

describe('CalendarsDashboard', () => {
  let sandbox: sinon.SinonSandbox;
  let listStub: sinon.SinonStub;
  let pinia: Pinia;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    sandbox = sinon.createSandbox();
    listStub = sandbox.stub(AdminCalendarService.prototype, 'listCalendars');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('renders calendar rows from store data', async () => {
    const rows = [
      mockRow({ id: 'cal-a', title: 'Alpha Calendar', urlName: 'alpha' }),
      mockRow({ id: 'cal-b', title: 'Beta Calendar', urlName: 'beta' }),
    ];
    listStub.resolves(mockResponse(rows));

    const wrapper = mountDashboard(pinia);
    await flushPromises();
    await wrapper.vm.$nextTick();

    const renderedRows = wrapper.findAll('[data-testid="calendar-row"]');
    expect(renderedRows).toHaveLength(2);
    expect(wrapper.text()).toContain('Alpha Calendar');
    expect(wrapper.text()).toContain('Beta Calendar');
  });

  it('shows the open-report badge only when openReportCount > 0', async () => {
    const rows = [
      mockRow({ id: 'cal-a', openReportCount: 0 }),
      mockRow({ id: 'cal-b', openReportCount: 4 }),
    ];
    listStub.resolves(mockResponse(rows));

    const wrapper = mountDashboard(pinia);
    await flushPromises();
    await wrapper.vm.$nextTick();

    const badges = wrapper.findAll('[data-testid="open-reports-badge"]');
    expect(badges).toHaveLength(1);
    expect(badges[0].text()).toContain('4');
  });

  it('opens the moderation dashboard filtered to the calendar from its reports badge', async () => {
    listStub.resolves(mockResponse([mockRow({ id: 'cal-b', openReportCount: 4 })]));
    const router: Router = createRouter({ history: createMemoryHistory(), routes });

    const wrapper = mountDashboard(pinia, router);
    await flushPromises();

    await wrapper.find('[data-testid="open-reports-badge"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('moderation');
    expect(router.currentRoute.value.fullPath).toBe('/settings/admin/moderation?calendar_id=cal-b');
  });

  it('updates store filter state when the search input changes', async () => {
    listStub.resolves(mockResponse([mockRow()]));

    const wrapper = mountDashboard(pinia);
    await flushPromises();
    await wrapper.vm.$nextTick();

    const store = useCalendarAdminStore();
    expect(store.filters.search).toBe('');

    const searchInput = wrapper.find('#search-filter');
    expect(searchInput.exists()).toBe(true);

    await searchInput.setValue('music');
    await searchInput.trigger('input');

    // Wait for the 300ms debounce to fire.
    await new Promise((resolve) => setTimeout(resolve, 350));
    await flushPromises();

    expect(store.filters.search).toBe('music');
  });

  it('shows each calendar\'s embed domain as plain text, or a dash when none is set', async () => {
    listStub.resolves(mockResponse([
      mockRow({ id: 'cal-a', widgetAllowedDomain: 'library.example.org' }),
      mockRow({ id: 'cal-b', widgetAllowedDomain: null }),
    ]));

    const wrapper = mountDashboard(pinia);
    await flushPromises();

    const headers = wrapper.findAll('th').map((header) => header.text());
    const column = headers.indexOf('Embed domain');
    expect(column).toBe(headers.indexOf('Funding status') + 1);

    const cells = wrapper.findAll('[data-testid="calendar-row"]').map((row) => row.findAll('td')[column]);
    expect(cells[0].text()).toBe('library.example.org');
    expect(cells[0].find('a').exists()).toBe(false);
    expect(cells[1].text()).toBe('\u2014');
  });

  describe('embedded without cover filter', () => {
    it.each([
      { count: 7, label: 'Embedded without cover (7)' },
      { count: 0, label: 'Embedded without cover (0)' },
      { count: null, label: 'Embedded without cover' },
    ])('labels the filter "$label" when the count is $count', async ({ count, label }) => {
      listStub.resolves(mockResponse([mockRow()], { embeddedWithoutCoverCount: count }));

      const wrapper = mountDashboard(pinia);
      await flushPromises();

      const labels = wrapper.findAll('label').map((candidate) => candidate.text());
      expect(labels).toContain(label);
      expect(wrapper.findAll('[data-testid="calendar-row"]')).toHaveLength(1);
    });

    it('requests the filtered list when ticked, and the full list after a reset', async () => {
      listStub.resolves(mockResponse([mockRow()]));

      const wrapper = mountDashboard(pinia);
      await flushPromises();
      expect(wrapper.find('.reset-filters-button').exists()).toBe(false);

      await findCheckbox(wrapper, 'Embedded without cover').setValue(true);
      await flushPromises();
      expect(listStub.lastCall.args[0].embeddedWithoutCover).toBe(true);

      await wrapper.find('.reset-filters-button').trigger('click');
      await flushPromises();

      expect(listStub.callCount).toBe(3);
      expect(listStub.lastCall.args[0].embeddedWithoutCover).toBeUndefined();
      const checkbox = findCheckbox(wrapper, 'Embedded without cover').element as HTMLInputElement;
      expect(checkbox.checked).toBe(false);
      expect(wrapper.find('.reset-filters-button').exists()).toBe(false);
    });
  });

  describe('empty list', () => {
    const NO_MATCH = 'No calendars match your current filters';
    const NONE_YET = 'There are no calendars on this instance yet';

    it.each([
      { name: 'the embedded without cover filter', filters: { embeddedWithoutCover: true } },
      { name: 'the open reports filter', filters: { hasOpenReports: true } },
      { name: 'a search', filters: { search: 'music' } },
    ])('says nothing matches when $name is active', async ({ filters }) => {
      listStub.resolves(mockResponse([]));
      Object.assign(useCalendarAdminStore().filters, filters);

      const wrapper = mountDashboard(pinia);
      await flushPromises();

      expect(wrapper.text()).toContain('Embedded without cover (0)');
      expect(wrapper.text()).toContain(NO_MATCH);
      expect(wrapper.text()).not.toContain(NONE_YET);
    });

    it.each([
      { name: 'nothing is filtered', filters: {} },
      { name: 'only the sort order is changed', filters: { sortBy: 'created', sortDir: 'asc' } },
    ])('says the instance has no calendars when $name', async ({ filters }) => {
      listStub.resolves(mockResponse([]));
      Object.assign(useCalendarAdminStore().filters, filters);

      const wrapper = mountDashboard(pinia);
      await flushPromises();

      expect(wrapper.text()).toContain(NONE_YET);
      expect(wrapper.text()).not.toContain(NO_MATCH);
    });
  });

  // Vitest fails the run on an unhandled rejection, so each of these also
  // checks that the control handles the one the store rethrows.
  describe('failed loads', () => {
    it('announces a failed filtered load in the alert that was already there', async () => {
      listStub.onFirstCall().resolves(mockResponse([]));
      listStub.onSecondCall().rejects(new Error('Cover is unreadable'));

      const wrapper = mountDashboard(pinia);
      await flushPromises();

      const alert = wrapper.find('[role="alert"]');
      const alertElement = alert.element;
      expect(alert.text()).toBe('');
      expect(alert.classes()).toContain('sr-only');
      expect(alert.classes()).not.toContain('error-message');
      expect(wrapper.text()).toContain('No calendars');

      await findCheckbox(wrapper, 'Embedded without cover').setValue(true);
      await flushPromises();

      const alertAfter = wrapper.find('[role="alert"]');
      expect(alertAfter.element).toBe(alertElement);
      expect(alertAfter.text()).toContain('Cover is unreadable');
      expect(alertAfter.classes()).toContain('error-message');
      expect(alertAfter.classes()).not.toContain('sr-only');
      expect(wrapper.text()).not.toContain('No calendars');
      expect(wrapper.text()).not.toContain('Embedded without cover (');
    });

    it('shows the error when the first load fails', async () => {
      listStub.rejects(new Error('First load failed'));

      const wrapper = mountDashboard(pinia);
      await flushPromises();

      expect(wrapper.find('[role="alert"]').text()).toContain('First load failed');
    });

    const controls: { name: string; use: (wrapper: VueWrapper) => Promise<unknown> }[] = [
      {
        name: 'search',
        use: async (wrapper) => {
          await wrapper.find('#search-filter').setValue('music');
          // Wait for the 300ms debounce to fire.
          await new Promise((resolve) => setTimeout(resolve, 350));
        },
      },
      {
        name: 'open reports',
        use: (wrapper) => findCheckbox(wrapper, 'open reports').setValue(false),
      },
      {
        name: 'sort by',
        use: (wrapper) => wrapper.find('#sort-by-filter').setValue('created'),
      },
      {
        name: 'sort direction',
        use: (wrapper) => wrapper.find('#sort-dir-filter').setValue('asc'),
      },
      {
        name: 'reset',
        use: (wrapper) => wrapper.find('.reset-filters-button').trigger('click'),
      },
      {
        name: 'paging',
        use: (wrapper) => wrapper.findAll('.pagination-button')[1].trigger('click'),
      },
    ];

    it.each(controls)('shows the error when a load started by $name fails', async ({ use }) => {
      listStub.onFirstCall().resolves(mockResponse([mockRow()], {
        pagination: { currentPage: 1, totalPages: 2, totalCount: 21, limit: 20 },
      }));
      listStub.onSecondCall().rejects(new Error('Reload failed'));
      // An active filter, so that the reset button is on the page.
      useCalendarAdminStore().filters.hasOpenReports = true;

      const wrapper = mountDashboard(pinia);
      await flushPromises();
      expect(wrapper.find('[role="alert"]').text()).toBe('');

      await use(wrapper);
      await flushPromises();

      expect(listStub.callCount).toBe(2);
      expect(wrapper.find('[role="alert"]').text()).toContain('Reload failed');
    });
  });
});
