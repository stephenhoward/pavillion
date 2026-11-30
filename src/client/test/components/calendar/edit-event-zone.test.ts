/**
 * The event editor's single time zone select (DEC-023).
 *
 * One select per event, opening in the base schedule's zone; the browser's
 * zone is used only when no schedule has a start. The loaded zone is always
 * offered, even when the browser's list lacks it (UTC on older events), and
 * every schedule is shown, re-zoned and saved in the selected zone.
 *
 * The browser zone is stubbed through the editor's zone module, so the real
 * Intl.DateTimeFormat (which Luxon and zone parsing rely on) stays untouched.
 */
import { expect, describe, it, afterEach, beforeEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, RouteRecordRaw } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import sinon from 'sinon';
import { nextTick } from 'vue';
import { flushPromises } from '@vue/test-utils';
import { DateTime } from 'luxon';

import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { mountComponent } from '@/client/test/lib/vue';
import EditEvent from '@/client/components/logged_in/calendar/edit_event.vue';
import CalendarService from '@/client/service/calendar';
import EventService from '@/client/service/event';

const BROWSER_ZONE = 'America/New_York';

vi.mock('@/client/components/logged_in/calendar/event-zones', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/client/components/logged_in/calendar/event-zones')>(),
  browserTimezone: () => BROWSER_ZONE,
}));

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

const mockGetModel = vi.fn();
vi.mock('@/client/service/models', () => ({
  default: {
    getModel: (...args: any[]) => mockGetModel(...args),
  },
}));

const EVENT_ID = 'event-zone-1';

const routes: RouteRecordRaw[] = [
  { path: '/calendar', component: {}, name: 'calendars' },
  { path: '/calendar/:calendar', component: {}, name: 'calendar' },
  { path: '/event', component: EditEvent, name: 'event_new' },
  { path: '/event/:eventId', component: EditEvent, name: 'event_edit', props: true },
];

/** A schedule stored in Los Angeles, the earliest of the fixtures (the base). */
const LA_SCHEDULE = {
  id: 'sched-la',
  start: '2030-06-01T10:15:00-07:00',
  eventEndTime: '2030-06-01T12:00:00-07:00',
  timezone: 'America/Los_Angeles',
};

/** A later schedule stored in Berlin: 19:00 there is 10:00 in Los Angeles. */
const BERLIN_SCHEDULE = {
  id: 'sched-berlin',
  start: '2030-07-01T19:00:00+02:00',
  timezone: 'Europe/Berlin',
};

const eventPayload = (schedules: Array<Record<string, unknown>>) => ({
  id: EVENT_ID,
  calendarId: 'testId',
  content: { en: { language: 'en', name: 'Zoned event' } },
  schedules,
  location: {},
  categories: [],
});

const mountEditor = async (schedules?: Array<Record<string, unknown>>) => {
  const router = createRouter({ history: createMemoryHistory(), routes });
  const path = schedules ? `/event/${EVENT_ID}` : '/event';
  await router.push(path);
  await router.isReady();

  const calendar = new Calendar('testId', 'testName');
  calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });
  sinon.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
  if (schedules) {
    mockGetModel.mockResolvedValue(eventPayload(schedules));
  }

  const pinia = createPinia();
  setActivePinia(pinia);

  const wrapper = mountComponent(EditEvent, router, {
    pinia,
    props: schedules ? { eventId: EVENT_ID } : {},
    provide: { site_config: { settings: () => ({}) } },
    stubs: {
      languagePicker: true,
      ImageUpload: true,
      CategorySelector: true,
      SeriesSelector: true,
      EventCancellationsPanel: true,
      SingleEventCancelControl: true,
    },
  });

  await flushPromises();
  await nextTick();
  await nextTick();

  return wrapper;
};

const zoneSelect = (wrapper: any) => wrapper.find('#event-timezone');

/** The start date and time inputs of each schedule, in schedule order. */
const scheduleStarts = (wrapper: any) => {
  const dates = wrapper.findAll('.schedule-list input[type="date"]');
  const times = wrapper.findAll('.schedule-list input[type="time"]');
  // Each schedule renders [start, end] date and time inputs.
  return Array.from({ length: dates.length / 2 }, (_, i) => ({
    date: (dates[i * 2].element as HTMLInputElement).value,
    time: (times[i * 2].element as HTMLInputElement).value,
  }));
};

const editorEvent = (wrapper: any): CalendarEvent => wrapper.vm.state.event;

describe('Event editor time zone select', () => {
  let wrapper: any = null;

  beforeEach(() => {
    sinon.restore();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (wrapper) {
      wrapper.unmount();
      wrapper = null;
      await nextTick();
    }
    sinon.restore();
  });

  it('renders exactly one zone select for the event, labelled Timezone', async () => {
    wrapper = await mountEditor([LA_SCHEDULE, BERLIN_SCHEDULE]);

    // Two schedules, one zone select: the only select offering zones.
    const zoneSelects = wrapper.findAll('select')
      .filter((s: any) => s.find('option[value="America/Los_Angeles"]').exists());
    expect(zoneSelects).toHaveLength(1);
    expect(wrapper.find('.schedule-list select').exists()).toBe(false);

    const label = wrapper.find('label[for="event-timezone"]');
    expect(label.text()).toBe('Timezone');
    expect(zoneSelect(wrapper).element.tagName).toBe('SELECT');
  });

  it('uses the browser zone for a new event', async () => {
    wrapper = await mountEditor();

    expect(zoneSelect(wrapper).element.value).toBe(BROWSER_ZONE);
  });

  it('opens in the base schedule\'s zone, not the browser zone, showing its digits', async () => {
    wrapper = await mountEditor([LA_SCHEDULE]);

    expect(zoneSelect(wrapper).element.value).toBe('America/Los_Angeles');
    expect(scheduleStarts(wrapper)).toEqual([{ date: '2030-06-01', time: '10:15' }]);
  });

  it('offers a stored UTC zone first and selects it, showing UTC digits', async () => {
    // Current engines omit 'UTC' from Intl.supportedValuesOf('timeZone').
    wrapper = await mountEditor([{ id: 'sched-utc', start: '2030-06-01T17:15:00Z', timezone: 'UTC' }]);

    const options = zoneSelect(wrapper).findAll('option');
    expect(options[0].attributes('value')).toBe('UTC');
    expect(options[0].text()).toBe('UTC');
    expect(options.filter((o: any) => o.attributes('value') === 'UTC')).toHaveLength(1);
    expect(zoneSelect(wrapper).element.value).toBe('UTC');
    expect(scheduleStarts(wrapper)).toEqual([{ date: '2030-06-01', time: '17:15' }]);
  });

  it('shows a schedule stored in another zone at its own instant in the base zone', async () => {
    // Loaded in reverse so the base is chosen by start, not by order.
    wrapper = await mountEditor([BERLIN_SCHEDULE, LA_SCHEDULE]);

    expect(zoneSelect(wrapper).element.value).toBe('America/Los_Angeles');
    expect(scheduleStarts(wrapper)).toEqual([
      { date: '2030-07-01', time: '10:00' },
      { date: '2030-06-01', time: '10:15' },
    ]);
  });

  it('re-zones every schedule when the zone changes: digits kept, instants moved', async () => {
    wrapper = await mountEditor([LA_SCHEDULE, BERLIN_SCHEDULE]);

    await zoneSelect(wrapper).setValue('America/Chicago');

    expect(scheduleStarts(wrapper)).toEqual([
      { date: '2030-06-01', time: '10:15' },
      { date: '2030-07-01', time: '10:00' },
    ]);
    const [la, berlin] = editorEvent(wrapper).schedules;
    expect(la.startDate!.zoneName).toBe('America/Chicago');
    expect(la.startDate!.toISO()).toBe('2030-06-01T10:15:00.000-05:00');
    expect(la.eventEndTime!.toISO()).toBe('2030-06-01T12:00:00.000-05:00');
    expect(berlin.startDate!.zoneName).toBe('America/Chicago');
    expect(berlin.startDate!.toISO()).toBe('2030-07-01T10:00:00.000-05:00');
  });

  it('builds a newly added schedule in the event\'s zone, not the browser\'s', async () => {
    wrapper = await mountEditor([LA_SCHEDULE]);

    await wrapper.find('.add-schedule-btn').trigger('click');
    const dates = wrapper.findAll('.schedule-list input[type="date"]');
    const times = wrapper.findAll('.schedule-list input[type="time"]');
    await dates[2].setValue('2030-08-01');
    await times[2].setValue('09:30');

    const added = editorEvent(wrapper).schedules[1];
    expect(added.startDate!.zoneName).toBe('America/Los_Angeles');
    expect(added.startDate!.toISO()).toBe('2030-08-01T09:30:00.000-07:00');
  });

  it('saves every positive schedule in the event\'s zone at its own instant', async () => {
    const saveStub = sinon.stub(EventService.prototype, 'saveEvent')
      .callsFake(async (event: CalendarEvent) => event);
    wrapper = await mountEditor([LA_SCHEDULE, BERLIN_SCHEDULE]);

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(saveStub.calledOnce).toBe(true);
    const saved = (saveStub.firstCall.args[0] as CalendarEvent).schedules.map(s => s.toObject());
    expect(saved.map(s => s.timezone)).toEqual(['America/Los_Angeles', 'America/Los_Angeles']);
    expect(saved.map(s => DateTime.fromISO(s.start).toMillis())).toEqual([
      DateTime.fromISO(LA_SCHEDULE.start).toMillis(),
      DateTime.fromISO(BERLIN_SCHEDULE.start).toMillis(),
    ]);
  });
});
