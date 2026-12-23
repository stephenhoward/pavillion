import { expect, describe, it, afterEach, beforeEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, RouteRecordRaw } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import sinon from 'sinon';
import { nextTick } from 'vue';
import { flushPromises } from '@vue/test-utils';

import { Calendar } from '@/common/model/calendar';
import { mountComponent } from '@/client/test/lib/vue';
import EditEvent from '@/client/components/logged_in/calendar/edit_event.vue';
import CalendarService from '@/client/service/calendar';
import EventService from '@/client/service/event';
import enEventEditor from '@/client/locales/en/event_editor.json';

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

  // Attached to the live document: the assertions read document.activeElement.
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

describe('Save error focus', () => {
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
    document.body.innerHTML = '';
  });

  const submitRejectedSave = async (rejection: unknown) => {
    sinon.stub(EventService.prototype, 'saveEvent').rejects(rejection);
    wrapper = await mountEditor();

    await wrapper.find('#event-name-en').setValue('Titled event');
    const [startDate, endDate] = wrapper.findAll('.schedule-list input[type="date"]');
    const [startTime, endTime] = wrapper.findAll('.schedule-list input[type="time"]');
    await startDate.setValue('2030-06-01');
    await startTime.setValue('10:00');
    await endDate.setValue('2030-06-01');
    await endTime.setValue('11:00');

    await wrapper.find('form').trigger('submit');
    await flushPromises();
    await nextTick();
    await nextTick();
  };

  it('focuses the first invalid field when the rejection carries field errors', async () => {
    await submitRejectedSave({
      response: { data: { error: 'only http and https allowed', fields: { externalUrl: ['invalid'] } } },
    });

    const link = wrapper.find('#event-external-url');
    const alert = document.querySelector('[role="alert"]') as HTMLElement;
    expect(document.activeElement).toBe(link.element);
    expect(link.attributes('aria-invalid')).toBe('true');
    expect(link.attributes('aria-describedby')).toBe('event-externalUrl-error');
    expect(document.getElementById('event-externalUrl-error')?.textContent)
      .toContain(enEventEditor.external_link.error_invalid_url);
    expect(alert.textContent).toContain(enEventEditor.editor.error_saving_event);
    expect(alert.textContent).not.toContain('only http and https allowed');
    expect(document.activeElement).not.toBe(alert);
  });

  it('focuses the error box when the rejection has no field errors', async () => {
    await submitRejectedSave(new Error('boom'));

    const alert = document.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain('boom');
    expect(document.activeElement).toBe(alert);
  });

  it('focuses the error box when no rendered control matches the field key', async () => {
    await submitRejectedSave({
      response: { data: { error: 'Validation failed', fields: { imageAlt: ['too long'] } } },
    });

    const alert = document.querySelector('[role="alert"]') as HTMLElement;
    expect(document.activeElement).toBe(alert);
  });
});
