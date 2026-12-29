import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, VueWrapper } from '@vue/test-utils';
import axios from 'axios';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import I18NextVue from 'i18next-vue';
import i18next from 'i18next';
import sinon from 'sinon';
import CalendarSettings from '@/client/components/logged_in/calendar-management/settings.vue';
import CalendarService from '@/client/service/calendar';
import FundingService from '@/client/service/funding';
import Config from '@/client/service/config';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { CalendarInfo } from '@/common/model/calendar_info';
import type { EventAudience } from '@/common/model/events';
import enCalendars from '@/client/locales/en/calendars.json';
import enEventEditor from '@/client/locales/en/event_editor.json';

/**
 * The audience a calendar's new events start on.
 *
 * The request is stubbed at axios, so a Save here also runs the service and
 * the store the event editor reads its starting audience from.
 */

const SETTINGS = enCalendars.settings;

const sandbox = sinon.createSandbox();
let pinia: Pinia;
let patch: sinon.SinonStub;

function createCalendar(audience: EventAudience): Calendar {
  const calendar = new Calendar('calendar-123', 'test-calendar');
  calendar.addContent(new CalendarContent('en', 'My Calendar', 'A calendar'));
  calendar.defaultEventAudience = audience;
  return calendar;
}

const mountSettings = async (audience: EventAudience): Promise<VueWrapper> => {
  const calendar = createCalendar(audience);
  useCalendarStore().setCalendarInfos([new CalendarInfo(calendar, 'owner')]);
  sandbox.stub(CalendarService.prototype, 'getCalendarById').resolves(calendar);

  const wrapper = mount(CalendarSettings, {
    attachTo: document.body,
    global: {
      plugins: [
        createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: {} }] }),
        [I18NextVue, { i18next }],
        pinia,
      ],
      stubs: {
        LoadingMessage: { template: '<div />' },
        ImageUpload: { template: '<div />' },
        EventImage: { template: '<div />' },
        LanguagePicker: { template: '<div />' },
        FundingSheet: { template: '<div />' },
        LanguageTabSelector: {
          template: '<div />',
          methods: {
            panelId: (lang: string) => `panel-${lang}`,
            tabId: (lang: string) => `tab-${lang}`,
          },
        },
      },
    },
    props: { calendarId: 'calendar-123' },
  });
  await flushPromises();
  return wrapper;
};

const group = (wrapper: VueWrapper) => wrapper.find('.audience-radio-group');
const radio = (wrapper: VueWrapper, audience: EventAudience) =>
  group(wrapper).find<HTMLInputElement>(`input[type="radio"][value="${audience}"]`);
const statusText = (wrapper: VueWrapper) => wrapper.find('.save-bar [role="status"]').text();
const errorText = (wrapper: VueWrapper) => wrapper.find('.save-bar [role="alert"]').text();

const clickSave = async (wrapper: VueWrapper) => {
  await wrapper.find('.save-bar button').trigger('click');
  await flushPromises();
};

beforeAll(async () => {
  await i18next.init({
    lng: 'en',
    resources: { en: { calendars: enCalendars, event_editor: enEventEditor } },
  });
});

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  patch = sandbox.stub(axios, 'patch');
  sandbox.stub(FundingService.prototype, 'getFundingStatus').resolves({
    status: 'not_covered',
    features: { widget_embedding: false },
  } as never);
  sandbox.stub(Config, 'init').resolves({
    settings: () => ({ siteTitle: 'Test Instance' }),
  } as never);
});

afterEach(() => {
  sandbox.restore();
  document.body.innerHTML = '';
});

describe('CalendarSettings — who can attend new events', () => {
  it('asks once, in a group described as a label and not a privacy control', async () => {
    const wrapper = await mountSettings('open');

    expect(group(wrapper).find('legend').text()).toBe('Who can attend new events?');
    expect(wrapper.text().split('Who can attend new events?')).toHaveLength(2);

    const helpId = group(wrapper).attributes('aria-describedby');
    expect(wrapper.find(`#${helpId}`).text()).toBe(
      'Applies to events you create from now on. Events you already have keep their setting. '
      + 'This is a label, not a way to keep an event private.',
    );

    wrapper.unmount();
  });

  it('follows the default date range card', async () => {
    const wrapper = await mountSettings('open');

    const cards = wrapper.findAll('.setting-card');
    const dateRangeIndex = cards.findIndex((card) => card.find('#defaultDateRange').exists());
    expect(cards[dateRangeIndex + 1].find('.audience-radio-group').exists()).toBe(true);

    wrapper.unmount();
  });

  it.each<EventAudience>(['open', 'not_open'])('loads a stored default of %s as saved', async (audience) => {
    const wrapper = await mountSettings(audience);

    expect(radio(wrapper, 'open').element.checked).toBe(audience === 'open');
    expect(radio(wrapper, 'not_open').element.checked).toBe(audience === 'not_open');
    expect(statusText(wrapper)).toBe('');

    wrapper.unmount();
  });

  it('waits for Save, then sends the choice and updates the calendar new events start from', async () => {
    patch.resolves({ data: createCalendar('not_open').toObject() });
    const wrapper = await mountSettings('open');

    await radio(wrapper, 'not_open').setValue();
    expect(patch.called).toBe(false);
    expect(statusText(wrapper)).toBe(SETTINGS.status_unsaved);

    await clickSave(wrapper);

    expect(patch.calledOnce).toBe(true);
    expect(patch.firstCall.args).toEqual(['/api/v1/calendars/calendar-123/settings', {
      content: expect.any(Object),
      defaultEventAudience: 'not_open',
    }]);
    expect(statusText(wrapper)).toBe(SETTINGS.status_saved);
    expect(useCalendarStore().getCalendarById('calendar-123')?.defaultEventAudience).toBe('not_open');

    wrapper.unmount();
  });

  it('is left out of a Save that did not change it', async () => {
    patch.resolves({ data: createCalendar('not_open').toObject() });
    const wrapper = await mountSettings('not_open');

    await wrapper.find('#listed').setValue(false);
    await clickSave(wrapper);

    expect(patch.firstCall.args[1]).toEqual({ content: expect.any(Object), listed: false });

    wrapper.unmount();
  });

  it('keeps the choice when the Save fails, and sends it again on the next one', async () => {
    sandbox.stub(console, 'error');
    patch.onFirstCall().rejects(new Error('Network Error'));
    patch.onSecondCall().resolves({ data: createCalendar('not_open').toObject() });
    const wrapper = await mountSettings('open');

    await radio(wrapper, 'not_open').setValue();
    await clickSave(wrapper);

    expect(errorText(wrapper)).toBe(SETTINGS.error_saving_content);
    expect(statusText(wrapper)).toBe(SETTINGS.status_unsaved);
    expect(radio(wrapper, 'not_open').element.checked).toBe(true);

    await clickSave(wrapper);

    expect(patch.secondCall.args[1]).toHaveProperty('defaultEventAudience', 'not_open');
    expect(errorText(wrapper)).toBe('');
    expect(statusText(wrapper)).toBe(SETTINGS.status_saved);

    wrapper.unmount();
  });
});
