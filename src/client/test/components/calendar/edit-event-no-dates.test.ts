import { expect, describe, it, afterEach, beforeEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, RouteRecordRaw } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import sinon from 'sinon';
import { nextTick } from 'vue';
import { flushPromises } from '@vue/test-utils';
import { DateTime, Settings } from 'luxon';

import { Calendar } from '@/common/model/calendar';
import { EventFrequency } from '@/common/model/events';
import { mountComponent } from '@/client/test/lib/vue';
import EditEvent from '@/client/components/logged_in/calendar/edit_event.vue';
import EventRecurrenceView from '@/client/components/logged_in/calendar/event_recurrence.vue';
import CalendarService from '@/client/service/calendar';

vi.mock('@/client/stores/calendarStore', () => ({
  useCalendarStore: () => ({
    selectedCalendar: null,
    setSelectedCalendar: vi.fn(),
    calendars: [],
    addCalendar: vi.fn(),
  }),
}));

vi.mock('@/client/service/category', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      getEventCategories: vi.fn().mockResolvedValue([]),
      assignCategoriesToEvent: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock('@/client/service/location', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      getLocations: vi.fn().mockResolvedValue([]),
      createLocation: vi.fn().mockResolvedValue({}),
    };
  }),
}));

const ZONE = 'America/New_York';
const NO_DATES = 'This event has no dates';

const routes: RouteRecordRaw[] = [
  { path: '/calendar', component: {}, name: 'calendars' },
  { path: '/calendar/:calendar', component: {}, name: 'calendar' },
  { path: '/event', component: EditEvent, name: 'event_new' },
];

const mountEditor = async () => {
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/event');
  await router.isReady();

  const calendar = new Calendar('testId', 'testName');
  calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });
  sinon.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

  const pinia = createPinia();
  setActivePinia(pinia);

  // Attached to the live document so the region's computed styles and
  // attributes are those a browser would see.
  const host = document.createElement('div');
  document.body.appendChild(host);

  const wrapper = mountComponent(EditEvent, router, {
    pinia,
    provide: { site_config: { settings: () => ({}) } },
    stubs: {
      languagePicker: true,
      ImageUpload: true,
      CategorySelector: true,
    },
    attachTo: host,
  });

  await flushPromises();
  await nextTick();
  await nextTick();

  return wrapper;
};

describe('Editor warning when the schedules produce no date', () => {
  let wrapper: any = null;
  const originalZone = Settings.defaultZone;

  beforeEach(() => {
    sinon.restore();
    vi.clearAllMocks();
    Settings.defaultZone = ZONE;
  });

  afterEach(async () => {
    if (wrapper) {
      wrapper.unmount();
      wrapper = null;
      await nextTick();
    }
    document.body.innerHTML = '';
    Settings.defaultZone = originalZone;
  });

  /** The editor's region, never the recurrence sheet's own warning. */
  const findRegion = () => wrapper.find('p[role="status"].recurrence-warning--fit');

  const fillStart = async () => {
    const [startDate] = wrapper.findAll('.schedule-list input[type="date"]');
    const [startTime] = wrapper.findAll('.schedule-list input[type="time"]');
    await startDate.setValue('2030-06-03');
    await startTime.setValue('10:00');
  };

  /** The editor's own reactive schedule, as the recurrence sheet edits it. */
  const schedule = () => wrapper.findComponent(EventRecurrenceView).props('schedule');

  const setRuleEnd = async (iso: string) => {
    const s = schedule();
    s.frequency = EventFrequency.WEEKLY;
    s.interval = 1;
    s.endDate = DateTime.fromISO(iso, { zone: s.startDate.zoneName });
    await nextTick();
  };

  it('is present and empty below the schedules list for an untouched new event', async () => {
    wrapper = await mountEditor();

    expect(wrapper.find('.schedule-list').exists()).toBe(true);
    const region = findRegion();
    expect(region.exists()).toBe(true);
    expect(region.text()).toBe('');
    expect(region.classes()).not.toContain('recurrence-warning--active');
    expect(region.classes()).toContain('recurrence-warning');

    // A sibling of the list, not inside it or any other live region.
    expect(region.element.closest('.schedule-list')).toBeNull();
    expect(region.element.parentElement?.closest('[role="status"], [role="alert"]')).toBeNull();
  });

  it('fills when the recurrence ends before the start, and empties when fixed, in one node', async () => {
    wrapper = await mountEditor();
    expect(wrapper.find('.schedule-list').exists()).toBe(true);
    expect(findRegion().exists()).toBe(true);
    const node = findRegion().element as HTMLElement;

    await fillStart();
    expect(findRegion().text()).toBe('');

    await setRuleEnd('2030-05-01T23:59');
    const filled = findRegion();
    expect(filled.element).toBe(node);
    expect(filled.text()).toContain(NO_DATES);
    expect(filled.classes()).toContain('recurrence-warning--active');

    // Save stays enabled while the warning shows: an owner may save on purpose.
    const save = wrapper.find('button[type="submit"]');
    expect(save.exists()).toBe(true);
    expect(save.attributes('disabled')).toBeUndefined();

    await setRuleEnd('2030-07-01T23:59');
    const emptied = findRegion();
    expect(emptied.element).toBe(node);
    expect(emptied.text()).toBe('');
    expect(emptied.classes()).not.toContain('recurrence-warning--active');
  });

  it('stays in the accessibility tree while idle', async () => {
    wrapper = await mountEditor();
    expect(findRegion().exists()).toBe(true);
    const node = findRegion().element as HTMLElement;

    expect(node.hasAttribute('hidden')).toBe(false);
    expect(node.style.display).not.toBe('none');
    expect(node.getAttribute('aria-hidden')).toBeNull();
  });
});
