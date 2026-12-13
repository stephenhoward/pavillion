import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, Router, RouteRecordRaw } from 'vue-router';
import { nextTick } from 'vue';
import { setActivePinia, createPinia, Pinia } from 'pinia';

import { mountComponent } from '@/client/test/lib/vue';
import EventsTab from '@/client/components/logged_in/calendar-content/events-tab.vue';
import ShareLink from '@/common/ui/components/ShareLink.vue';
import { useEventStore } from '@/client/stores/eventStore';
import { CalendarEvent, CalendarEventContent } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';
import { eventPath } from '@/common/routing/public-paths';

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

const createEvent = (id: string, name: string, repostStatus: 'none' | 'manual' | 'auto' = 'none') => {
  const event = new CalendarEvent();
  event.id = id;
  event.calendarId = 'calendar-123';
  event.addContent(CalendarEventContent.fromObject({
    language: 'en',
    name,
    description: 'Test description',
  }));
  event.repostStatus = repostStatus;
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
let router: Router;

const mountEventsTab = async (events: CalendarEvent[]) => {
  router = createRouter({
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

describe('EventsTab - share control', () => {
  let originalUrl: string;

  beforeEach(() => {
    activePinia = createPinia();
    setActivePinia(activePinia);
    originalUrl = window.location.href;
    window.history.replaceState({}, '', '/calendar/x/events?q=1#x');
  });

  afterEach(() => {
    window.history.replaceState({}, '', originalUrl);
    vi.restoreAllMocks();
  });

  it('offers each card a compact share control for the event\'s unprefixed public URL', async () => {
    const wrapper = await mountEventsTab([
      createEvent('event-own', 'Own Event'),
      createEvent('event-repost', 'Reposted Event', 'manual'),
    ]);

    const controls = wrapper.findAllComponents(ShareLink);
    expect(controls).toHaveLength(2);

    const byEvent = new Map(controls.map(control => [
      control.element.closest('li')?.querySelector('h3')?.id,
      control,
    ]));

    for (const [id, name] of [['event-own', 'Own Event'], ['event-repost', 'Reposted Event']]) {
      const control = byEvent.get(`event-title-${id}`);
      expect(control).toBeDefined();
      expect(control!.props('url')).toBe(`${window.location.origin}${eventPath('test-calendar', id)}`);
      expect(control!.props('url')).not.toMatch(/[?#]/);
      expect(control!.props('title')).toBe(name);
      expect(control!.props('compact')).toBe(true);

      const button = control.find('button');
      expect(button.classes()).toEqual(expect.arrayContaining(['btn', 'btn--icon', 'btn--subtle']));
    }
  });

  it('styles no ShareLink class but its documented failure hook', async () => {
    const { readFileSync } = await import('fs');
    const source = readFileSync(
      'src/client/components/logged_in/calendar-content/events-tab.vue',
      'utf-8',
    );
    const style = source.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
    const referenced = new Set(style.match(/\.ui-share-link[\w-]*/g) ?? []);

    expect([...referenced]).toEqual(['.ui-share-link__status--failed']);
  });

  it('places the share control first in the card\'s action row', async () => {
    const wrapper = await mountEventsTab([createEvent('event-own', 'Own Event')]);

    const firstAction = wrapper.find('.event-actions').element.querySelector('button');
    expect(firstAction?.classList.contains('ui-share-link__button')).toBe(true);
  });

  it('does not open the editor when the share control is clicked or activated by keyboard', async () => {
    const wrapper = await mountEventsTab([createEvent('event-own', 'Own Event')]);
    const pushSpy = vi.spyOn(router, 'push');

    const button = wrapper.findComponent(ShareLink).find('button');
    await button.trigger('click');
    await button.trigger('keydown', { key: 'Enter' });
    await button.trigger('keydown', { key: ' ' });
    await nextTick();

    expect(pushSpy).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'event_edit' }));
    expect(router.currentRoute.value.name).toBe('calendar-events');
  });

  it('names the card, its actions and the share title from the language the event has when it has no English', async () => {
    const event = new CalendarEvent();
    event.id = 'event-es';
    event.calendarId = 'calendar-123';
    event.addContent(CalendarEventContent.fromObject({ language: 'es', name: 'Fiesta', description: '' }));
    event.repostStatus = 'none';

    const wrapper = await mountEventsTab([event]);

    expect(wrapper.find('h3').text()).toBe('Fiesta');
    expect(wrapper.findComponent(ShareLink).props('title')).toBe('Fiesta');
    expect(wrapper.find('.edit-btn').attributes('aria-label')).toContain('Fiesta');
    expect(wrapper.find('.event-description').exists()).toBe(false);
    expect(event.getLanguages()).toEqual(['es']);
  });

  it('renders an event with no content at all without a description', async () => {
    const event = new CalendarEvent();
    event.id = 'event-empty';
    event.calendarId = 'calendar-123';
    event.repostStatus = 'none';

    const wrapper = await mountEventsTab([event]);

    expect(wrapper.find('h3').text()).toBe('');
    expect(wrapper.find('.event-description').exists()).toBe(false);
  });
});
