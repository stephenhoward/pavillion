import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';
import sinon from 'sinon';
import { mountComponent } from '@/client/test/lib/vue';
import CalendarView from '@/client/components/logged_in/calendar/calendar.vue';
import CalendarService from '@/client/service/calendar';
import EventService from '@/client/service/event';
import { useEventStore } from '@/client/stores/eventStore';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { Calendar } from '@/common/model/calendar';
import { CalendarInfo } from '@/common/model/calendar_info';
import { createPinia } from 'pinia';

/**
 * Tests for the calendar view tab restructuring.
 *
 * Validates:
 * - 4 tabs render (Events, Places, Categories, Series)
 * - ARIA tab pattern (tablist, tab, tabpanel roles)
 * - Tab state syncs with ?tab= URL query parameter
 * - Default tab is "events"
 * - Tab switching preserves existing filter params
 * - SearchFilter is inside the Events tab panel
 * - Arrow key navigation with roving tabindex
 */

const routes: RouteRecordRaw[] = [
  { path: '/calendar/:calendar', component: {}, name: 'calendar' },
  { path: '/calendars', component: {}, name: 'calendars' },
  { path: '/event/new', component: {}, name: 'event_new' },
  { path: '/event/:eventId/edit', component: {}, name: 'event_edit' },
  { path: '/settings/calendar/:calendar', component: {}, name: 'calendar_management' },
];

const mockCalendar = {
  id: 'cal-1',
  urlName: 'test-calendar',
  publicUrl: 'https://pavillion.dev/test-calendar',
  content: (_lang: string) => ({ name: 'Test Calendar' }),
  languages: ['en'],
};

const mockEvent = {
  id: 'evt-1',
  content: (_lang: string) => ({ name: 'Test Event', description: 'Description' }),
  hasContent: (_lang: string) => true,
  getLanguages: () => ['en'],
  schedules: [],
  baseSchedule: () => null,
  categories: [],
  languages: ['en'],
  media: null,
  repostStatus: 'none',
};

const createWrapper = async (
  routeQuery = {},
  routeParams = { calendar: 'test-calendar' },
  { attach = false } = {},
) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });

  await router.push({
    name: 'calendar',
    params: routeParams,
    query: routeQuery,
  });

  const pinia = createPinia();

  const wrapper = mountComponent(CalendarView, router, {
    pinia,
    // Keyboard navigation focuses tabs via document.getElementById, which only
    // resolves when the component is attached to a live document.
    attachTo: attach ? document.body : undefined,
    stubs: {
      SearchFilter: { template: '<div class="search-filter-stub" />' },
      BulkOperationsMenu: { template: '<div />' },
      CategorySelectionDialog: { template: '<div />' },
      ModalLayout: { template: '<div />' },
      ReportEvent: { template: '<div />' },
      RepostCategoriesModal: { template: '<div />' },
      EventImage: { template: '<div />' },
      EmptyLayout: { template: '<div />' },
      PillButton: { template: '<button><slot /></button>', props: ['variant'] },
      CategoriesTab: { template: '<div class="categories-tab-stub" />' },
      SeriesTab: { template: '<div class="series-tab-stub" />' },
      PlacesTab: { template: '<div class="places-tab-stub" />' },
    },
  });

  await flushPromises();
  await nextTick();

  // Populate the event store so calendarEvents has data
  const eventStore = useEventStore(pinia);
  eventStore.setEventsForCalendar('cal-1', [mockEvent]);
  await nextTick();

  return { wrapper, router, pinia };
};

/**
 * Simulates a keydown event on the tablist.
 * Uses Vue Test Utils' trigger with KeyboardEvent-specific options.
 */
const triggerTabKeydown = async (wrapper, key: string) => {
  const tablist = wrapper.find('[role="tablist"]');
  // Vue test utils trigger creates proper KeyboardEvent when event name starts with 'key'
  await tablist.trigger('keydown', { key });
  await flushPromises();
  await nextTick();
};

describe('Calendar View Tabs', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();

    sandbox.stub(CalendarService.prototype, 'getCalendarByUrlName').resolves(mockCalendar);
    sandbox.stub(EventService.prototype, 'loadCalendarEvents').resolves([mockEvent]);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('Tab Bar Rendering', () => {
    it('should render a tablist with 4 tabs', async () => {
      const { wrapper } = await createWrapper();

      const tablist = wrapper.find('[role="tablist"]');
      expect(tablist.exists()).toBe(true);

      const tabs = tablist.findAll('[role="tab"]');
      expect(tabs.length).toBe(4);
    });

    it('should render tabs with correct labels', async () => {
      const { wrapper } = await createWrapper();

      const tabs = wrapper.findAll('[role="tab"]');
      const tabTexts = tabs.map(t => t.text());

      expect(tabTexts).toContain('Events');
      expect(tabTexts).toContain('Places');
      expect(tabTexts).toContain('Categories');
      expect(tabTexts).toContain('Series');
    });

    it('should have proper aria-controls on each tab', async () => {
      const { wrapper } = await createWrapper();

      expect(wrapper.find('#events-tab').attributes('aria-controls')).toBe('events-panel');
      expect(wrapper.find('#places-tab').attributes('aria-controls')).toBe('places-panel');
      expect(wrapper.find('#categories-tab').attributes('aria-controls')).toBe('categories-panel');
      expect(wrapper.find('#series-tab').attributes('aria-controls')).toBe('series-panel');
    });

    it('should have corresponding tabpanels with aria-labelledby', async () => {
      const { wrapper } = await createWrapper();

      expect(wrapper.find('#events-panel').attributes('aria-labelledby')).toBe('events-tab');
      expect(wrapper.find('#places-panel').attributes('aria-labelledby')).toBe('places-tab');
      expect(wrapper.find('#categories-panel').attributes('aria-labelledby')).toBe('categories-tab');
      expect(wrapper.find('#series-panel').attributes('aria-labelledby')).toBe('series-tab');
    });

    /**
     * The header link is the organizer's shareable address — the string they
     * copy and hand to other people — so where it points and what it reads must
     * be the same value, and that value is the server's `publicUrl`. Building
     * the href locally is how the two drifted apart while `/view/` was retired.
     */
    it('should point the public link at the server-supplied publicUrl', async () => {
      const { wrapper } = await createWrapper();

      const publicLink = wrapper.find('a.calendar-public-link');
      expect(publicLink.attributes('href')).toBe(mockCalendar.publicUrl);
      expect(publicLink.text()).toContain(mockCalendar.publicUrl);
    });

    /**
     * `publicUrl` defaults to '' when the server has not stamped it, and an
     * empty href resolves to the current page: a link that looks shareable but
     * goes nowhere. A missing address must render no link at all.
     */
    it('should render no public link when publicUrl is empty', async () => {
      (CalendarService.prototype.getCalendarByUrlName as sinon.SinonStub)
        .resolves({ ...mockCalendar, publicUrl: '' });

      const { wrapper } = await createWrapper();

      expect(wrapper.find('a.calendar-public-link').exists()).toBe(false);
      expect(wrapper.find('a[href=""]').exists()).toBe(false);
    });
  });

  describe('Header switcher', () => {
    it('should render the calendar name as the switcher trigger inside the heading', async () => {
      const { wrapper } = await createWrapper();

      const trigger = wrapper.find('h1 button[aria-haspopup="dialog"]');
      expect(trigger.exists()).toBe(true);
      expect(trigger.text()).toContain('Test Calendar');
      expect(trigger.attributes('aria-label')).toBeUndefined();
    });

    it('should keep Documentation and Manage calendar in the actions menu, without Create calendar', async () => {
      const { wrapper } = await createWrapper();

      await wrapper.find('button[aria-haspopup="menu"]').trigger('click');
      const items = wrapper.findAll('[role="menuitem"]').map((item) => item.text());
      expect(items).toHaveLength(2);
      expect(items.some((text) => /Documentation/.test(text))).toBe(true);
      expect(items.some((text) => /Manage/.test(text))).toBe(true);
      expect(items.some((text) => /New Calendar/i.test(text))).toBe(false);
    });

    it('should update the heading when the calendar is renamed in the store', async () => {
      const { wrapper, pinia } = await createWrapper();
      const store = useCalendarStore(pinia);
      const calendar = new Calendar('cal-1', 'test-calendar');
      calendar.content('en').name = 'Test Calendar';
      store.setCalendarInfos([new CalendarInfo(calendar, 'owner')]);
      await nextTick();

      const renamed = new Calendar('cal-1', 'test-calendar');
      renamed.content('en').name = 'Renamed Calendar';
      store.updateCalendar(renamed);
      await nextTick();

      expect(wrapper.find('h1 button[aria-haspopup="dialog"]').text()).toContain('Renamed Calendar');
    });

    it('should reload the calendar when the :calendar param changes', async () => {
      const { router } = await createWrapper();
      const getCalendar = CalendarService.prototype.getCalendarByUrlName as sinon.SinonStub;
      const callsBefore = getCalendar.callCount;

      await router.push({ name: 'calendar', params: { calendar: 'other-calendar' } });
      await flushPromises();

      expect(getCalendar.callCount).toBe(callsBefore + 1);
      expect(getCalendar.lastCall.args[0]).toBe('other-calendar');
    });
  });

  describe('Default Tab State', () => {
    it('should default to events tab when no ?tab= param', async () => {
      const { wrapper } = await createWrapper();

      const eventsTab = wrapper.find('#events-tab');
      expect(eventsTab.attributes('aria-selected')).toBe('true');

      const eventsPanel = wrapper.find('#events-panel');
      expect(eventsPanel.attributes('aria-hidden')).toBe('false');
    });

    it('should hide non-active tab panels', async () => {
      const { wrapper } = await createWrapper();

      expect(wrapper.find('#places-panel').attributes('aria-hidden')).toBe('true');
      expect(wrapper.find('#categories-panel').attributes('aria-hidden')).toBe('true');
      expect(wrapper.find('#series-panel').attributes('aria-hidden')).toBe('true');
    });
  });

  describe('Roving Tabindex', () => {
    it('should set tabindex=0 on the active tab and tabindex=-1 on inactive tabs', async () => {
      const { wrapper } = await createWrapper();

      expect(wrapper.find('#events-tab').attributes('tabindex')).toBe('0');
      expect(wrapper.find('#places-tab').attributes('tabindex')).toBe('-1');
      expect(wrapper.find('#categories-tab').attributes('tabindex')).toBe('-1');
      expect(wrapper.find('#series-tab').attributes('tabindex')).toBe('-1');
    });

    it('should update tabindex when switching tabs', async () => {
      const { wrapper } = await createWrapper();

      await wrapper.find('#places-tab').trigger('click');
      await nextTick();

      expect(wrapper.find('#events-tab').attributes('tabindex')).toBe('-1');
      expect(wrapper.find('#places-tab').attributes('tabindex')).toBe('0');
    });
  });

  describe('Arrow Key Navigation', () => {
    it('should activate the next tab when ArrowRight is pressed on the tablist', async () => {
      // Exercises the real @keydown="handleTabKeydown" binding end-to-end.
      // The arrow-key semantics themselves (wrapping, Home/End, preventDefault)
      // are covered exhaustively in useTabNavigation.test.ts; this asserts only
      // that calendar.vue wires that composable to the tablist with ORDERED_TABS.
      // Requires a DOM-attached mount because the handler focuses the target tab
      // via document.getElementById; unmount afterward to detach from body.
      const { wrapper, router } = await createWrapper({}, { calendar: 'test-calendar' }, { attach: true });

      try {
        expect(wrapper.find('#events-tab').attributes('aria-selected')).toBe('true');

        await triggerTabKeydown(wrapper, 'ArrowRight');

        expect(wrapper.find('#places-tab').attributes('aria-selected')).toBe('true');
        expect(wrapper.find('#events-tab').attributes('aria-selected')).toBe('false');
        expect(router.currentRoute.value.query.tab).toBe('places');
      }
      finally {
        wrapper.unmount();
      }
    });

    it('should navigate through tabs in correct order via sequential clicks', async () => {
      const { wrapper } = await createWrapper();

      // Verify the tab order matches ORDERED_TABS: events, places, categories, series
      const tabs = wrapper.findAll('[role="tab"]');
      expect(tabs[0].attributes('id')).toBe('events-tab');
      expect(tabs[1].attributes('id')).toBe('places-tab');
      expect(tabs[2].attributes('id')).toBe('categories-tab');
      expect(tabs[3].attributes('id')).toBe('series-tab');

      // Navigate forward through all tabs
      await tabs[1].trigger('click');
      await nextTick();
      expect(wrapper.find('#places-tab').attributes('aria-selected')).toBe('true');
      expect(wrapper.find('#places-tab').attributes('tabindex')).toBe('0');

      await tabs[2].trigger('click');
      await nextTick();
      expect(wrapper.find('#categories-tab').attributes('aria-selected')).toBe('true');

      await tabs[3].trigger('click');
      await nextTick();
      expect(wrapper.find('#series-tab').attributes('aria-selected')).toBe('true');
    });

    it('should render tabindex correctly for the initial tab from URL', async () => {
      const { wrapper } = await createWrapper({ tab: 'series' });

      expect(wrapper.find('#series-tab').attributes('tabindex')).toBe('0');
      expect(wrapper.find('#events-tab').attributes('tabindex')).toBe('-1');
      expect(wrapper.find('#places-tab').attributes('tabindex')).toBe('-1');
      expect(wrapper.find('#categories-tab').attributes('tabindex')).toBe('-1');
    });
  });

  describe('Tab URL Sync', () => {
    it('should activate the tab specified in ?tab= query param', async () => {
      const { wrapper } = await createWrapper({ tab: 'categories' });

      const categoriesTab = wrapper.find('#categories-tab');
      expect(categoriesTab.attributes('aria-selected')).toBe('true');

      const categoriesPanel = wrapper.find('#categories-panel');
      expect(categoriesPanel.attributes('aria-hidden')).toBe('false');
    });

    it('should update URL when tab is clicked', async () => {
      const { wrapper, router } = await createWrapper();

      const placesTab = wrapper.find('#places-tab');
      await placesTab.trigger('click');
      await flushPromises();

      expect(router.currentRoute.value.query.tab).toBe('places');
    });

    it('should preserve existing filter params when switching tabs', async () => {
      const { wrapper, router } = await createWrapper({ search: 'workshop', categories: 'cat1,cat2' });

      const placesTab = wrapper.find('#places-tab');
      await placesTab.trigger('click');
      await flushPromises();

      expect(router.currentRoute.value.query.tab).toBe('places');
      expect(router.currentRoute.value.query.search).toBe('workshop');
      expect(router.currentRoute.value.query.categories).toBe('cat1,cat2');
    });

    it('should default to events when ?tab= has invalid value', async () => {
      const { wrapper } = await createWrapper({ tab: 'nonexistent' });

      const eventsTab = wrapper.find('#events-tab');
      expect(eventsTab.attributes('aria-selected')).toBe('true');
    });
  });

  describe('Tab Panel Content', () => {
    it('should contain SearchFilter inside events tab panel', async () => {
      const { wrapper } = await createWrapper();

      const eventsPanel = wrapper.find('#events-panel');
      expect(eventsPanel.find('.search-filter-stub').exists()).toBe(true);
    });

    it('should not contain SearchFilter in the sticky header', async () => {
      const { wrapper } = await createWrapper();

      const header = wrapper.find('.calendar-header');
      expect(header.find('.search-filter-stub').exists()).toBe(false);
    });
  });

  describe('Tab Switching', () => {
    it('should show places panel when places tab is clicked', async () => {
      const { wrapper } = await createWrapper();

      await wrapper.find('#places-tab').trigger('click');
      await nextTick();

      expect(wrapper.find('#places-panel').attributes('aria-hidden')).toBe('false');
      expect(wrapper.find('#events-panel').attributes('aria-hidden')).toBe('true');
    });

    it('should update aria-selected when switching tabs', async () => {
      const { wrapper } = await createWrapper();

      await wrapper.find('#series-tab').trigger('click');
      await nextTick();

      expect(wrapper.find('#series-tab').attributes('aria-selected')).toBe('true');
      expect(wrapper.find('#events-tab').attributes('aria-selected')).toBe('false');
    });
  });

  describe('Calendar not found', () => {
    it('renders the not-found state in place with a link to the current calendar', async () => {
      (CalendarService.prototype.getCalendarByUrlName as sinon.SinonStub).resolves(null);

      const { wrapper, router } = await createWrapper({}, { calendar: 'not-mine' });

      expect(router.currentRoute.value.fullPath).toBe('/calendar/not-mine');
      const paragraphs = wrapper.findAll('[role="alert"] p');
      expect(paragraphs).toHaveLength(2);
      expect(paragraphs[0].text()).toContain('not-mine');
      expect(paragraphs[1].find('a').attributes('href')).toBe('/calendars');
      expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
    });

    it('shows a translated error when the calendar fails to load', async () => {
      (CalendarService.prototype.getCalendarByUrlName as sinon.SinonStub).rejects(new Error('network'));

      const { wrapper } = await createWrapper();

      expect(wrapper.find('[role="alert"] p').text()).toBe('Failed to load calendar data');
    });
  });
});
