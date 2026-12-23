import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, Router, RouteRecordRaw } from 'vue-router';
import { nextTick } from 'vue';
import { setActivePinia, createPinia, Pinia } from 'pinia';
import { DateTime, Settings } from 'luxon';

import { mountComponent } from '@/client/test/lib/vue';
import EventsTab from '@/client/components/logged_in/calendar-content/events-tab.vue';
import { useEventStore } from '@/client/stores/eventStore';
import { CalendarEvent, CalendarEventContent, CalendarEventSchedule } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';

vi.mock('@/client/composables/useToast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('@/client/service/calendar', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      loadCalendars: vi.fn().mockResolvedValue([]),
      replaceEventCategories: vi.fn(),
    };
  }),
}));

vi.mock('@/client/service/event', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      deleteEvent: vi.fn(),
      unshareReposted: vi.fn(),
    };
  }),
}));

vi.mock('@/client/stores/categoryStore', () => ({
  useCategoryStore: () => ({
    categories: {},
  }),
}));

vi.mock('@/client/stores/calendarStore', () => ({
  useCalendarStore: () => ({
    selectedCalendar: null,
    setSelectedCalendar: vi.fn(),
    calendars: [],
  }),
}));

const routes: RouteRecordRaw[] = [
  {
    path: '/calendar/:calendar/events',
    component: {},
    name: 'calendar-events',
  },
  {
    path: '/event/new',
    component: {},
    name: 'event_new',
  },
  {
    path: '/event/:eventId',
    component: {},
    name: 'event_edit',
  },
];

type ScheduleSpec = {
  start: string;
  end?: string;
  timezone: string;
  frequency?: string;
  count?: number;
  byDay?: string[];
  isException?: boolean;
  hideFromPublic?: boolean;
};

/**
 * Builds a CalendarEvent whose schedules are parsed from their wire shape, so
 * each carries the zone, rule and exclusion fields the list reads.
 */
const createEvent = (id: string, name: string, schedules: ScheduleSpec[]) => {
  const event = new CalendarEvent();
  event.id = id;
  event.calendarId = 'calendar-123';
  event.addContent(CalendarEventContent.fromObject({
    language: 'en',
    name,
    description: 'Test description',
  }));
  event.schedules = schedules.map((spec, idx) => CalendarEventSchedule.fromObject({
    id: `${id}-schedule-${idx}`,
    interval: 1,
    count: 0,
    byDay: [],
    isException: false,
    ...spec,
  }));
  return event;
};

const createCalendar = () => {
  const calendar = new Calendar('calendar-123', 'test-calendar');
  calendar.addContent({
    language: 'en',
    name: 'Test Calendar',
    description: '',
  } as any);
  return calendar;
};

let activePinia: Pinia;

const mountEventsTab = async (events: CalendarEvent[]) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });
  router.push({ name: 'calendar-events', params: { calendar: 'test-calendar' } });
  await router.isReady();

  const store = useEventStore(activePinia);
  store.setEventsForCalendar('calendar-123', events);

  const wrapper = mountComponent(EventsTab, router, {
    pinia: activePinia,
    props: {
      calendar: createCalendar(),
      isLoading: false,
    },
    stubs: {
      SearchFilter: true,
      BulkOperationsMenu: true,
      CategorySelectionDialog: true,
      ReportEvent: true,
      RepostCategoriesModal: true,
      ModalLayout: true,
      EventImage: true,
    },
  });

  await nextTick();
  return wrapper;
};

describe('EventsTab - recurrence end and no dates', () => {
  let savedDefaultZone: typeof Settings.defaultZone;
  let savedDefaultLocale: string;

  beforeEach(() => {
    activePinia = createPinia();
    setActivePinia(activePinia);
    savedDefaultZone = Settings.defaultZone;
    savedDefaultLocale = Settings.defaultLocale;
    Settings.defaultZone = 'America/New_York';
    Settings.defaultLocale = 'en-US';
  });

  afterEach(() => {
    Settings.defaultZone = savedDefaultZone;
    Settings.defaultLocale = savedDefaultLocale;
    vi.restoreAllMocks();
  });

  it('an event whose rule ends before its first date shows No dates', async () => {
    // Weekly from Wednesday 2026-06-03 10:00 in Los Angeles, ending 2026-06-01.
    const event = createEvent('event-1', 'Ends Before It Starts', [{
      start: '2026-06-03T17:00:00.000Z',
      end: '2026-06-01T07:00:00.000Z',
      timezone: 'America/Los_Angeles',
      frequency: 'weekly',
    }]);

    const wrapper = await mountEventsTab([event]);

    expect(wrapper.find('#event-title-event-1').exists()).toBe(true);
    const dateLine = wrapper.find('.event-date');
    expect(dateLine.find('.date-text').text()).toBe('No dates');
    expect(dateLine.find('.date-icon').attributes('aria-hidden')).toBe('true');
    expect(dateLine.find('.recurrence-badge').exists()).toBe(false);
  });

  it('states the series end date in the viewer zone', async () => {
    Settings.defaultZone = 'Europe/Paris';
    // Weekly on Wednesdays at 22:00 in Los Angeles; the stored end, 00:00 on
    // Thursday 2026-06-25, makes Wednesday 2026-06-24 22:00 the last
    // occurrence, which is already 2026-06-25 in Paris.
    const event = createEvent('event-1', 'Weekly Until', [{
      start: '2026-06-04T05:00:00.000Z',
      end: '2026-06-25T07:00:00.000Z',
      timezone: 'America/Los_Angeles',
      frequency: 'weekly',
    }]);

    const wrapper = await mountEventsTab([event]);

    expect(wrapper.find('.recurrence-badge').text()).toBe('Repeats weekly until June 25, 2026');
  });

  it('states the series occurrence count', async () => {
    const event = createEvent('event-1', 'Weekly Five Times', [{
      start: '2026-06-03T17:00:00.000Z',
      timezone: 'America/Los_Angeles',
      frequency: 'weekly',
      count: 5,
    }]);

    const wrapper = await mountEventsTab([event]);

    expect(wrapper.find('.recurrence-badge').text()).toBe('Repeats weekly, 5 times');
  });

  it('a one-off event whose only date is hidden-cancelled shows No dates', async () => {
    const event = createEvent('event-1', 'Hidden One-Off', [
      { start: '2026-06-03T17:00:00.000Z', timezone: 'America/Los_Angeles' },
      { start: '2026-06-03T17:00:00.000Z', timezone: 'UTC', isException: true, hideFromPublic: true },
    ]);

    const wrapper = await mountEventsTab([event]);

    expect(wrapper.find('#event-title-event-1').exists()).toBe(true);
    expect(wrapper.find('.event-date .date-text').text()).toBe('No dates');
  });

  it('a one-off event whose only date is cancelled but shown keeps its date', async () => {
    const event = createEvent('event-1', 'Shown Cancellation', [
      { start: '2026-06-03T17:00:00.000Z', timezone: 'America/Los_Angeles' },
      { start: '2026-06-03T17:00:00.000Z', timezone: 'UTC', isException: true, hideFromPublic: false },
    ]);

    const wrapper = await mountEventsTab([event]);

    const expected = DateTime.fromISO('2026-06-03T17:00:00.000Z')
      .setZone('America/New_York')
      .toLocaleString(DateTime.DATETIME_MED);
    expect(wrapper.find('.event-date .date-text').text()).toBe(expected);
  });
});
