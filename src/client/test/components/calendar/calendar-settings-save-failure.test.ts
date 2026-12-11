import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mount, flushPromises, VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import I18NextVue from 'i18next-vue';
import i18next from 'i18next';
import sinon from 'sinon';
import CalendarSettings from '@/client/components/logged_in/calendar-management/settings.vue';
import CalendarService from '@/client/service/calendar';
import FundingService from '@/client/service/funding';
import Config from '@/client/service/config';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { UnknownError, ValidationError } from '@/common/exceptions/base';
import enCalendars from '@/client/locales/en/calendars.json';

/**
 * Calendar General's Save when the request is slow or fails.
 *
 * What is saved is what was sent, not what is on screen when the reply
 * arrives, and a failure reverts nothing: the owner's edits stay, the screen
 * stays unsaved, and the error stays until they act.
 */

const STATUS_UNSAVED = enCalendars.settings.status_unsaved;
const STATUS_SAVED = enCalendars.settings.status_saved;
const ERROR_CONTENT = enCalendars.settings.error_saving_content;
const ERROR_INVALID = enCalendars.settings.error_saving_invalid;

const sandbox = sinon.createSandbox();

/**
 * A calendar with one language and no default image.
 *
 * @returns {Calendar} The calendar the screen loads
 */
function createCalendar(): Calendar {
  const calendar = new Calendar('calendar-123', 'test-calendar');
  calendar.addContent(new CalendarContent('en', 'My Calendar', 'A calendar'));
  return calendar;
}

/**
 * Answers the screen's reads on mount and returns the settings stub.
 *
 * @returns {sinon.SinonStub} The updateCalendarSettings stub
 */
function stubScreenLoads(): sinon.SinonStub {
  sandbox.stub(CalendarService.prototype, 'getCalendarById').resolves(createCalendar());
  sandbox.stub(FundingService.prototype, 'getFundingStatus').resolves({
    status: 'not_covered',
    features: { widget_embedding: false },
  } as never);
  sandbox.stub(Config, 'init').resolves({
    settings: () => ({ siteTitle: 'Test Instance' }),
  } as never);
  sandbox.stub(console, 'error');
  return sandbox.stub(CalendarService.prototype, 'updateCalendarSettings').resolves(createCalendar());
}

const mountSettings = async (): Promise<VueWrapper> => {
  const wrapper = mount(CalendarSettings, {
    attachTo: document.body,
    global: {
      plugins: [
        createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: {} }] }),
        [I18NextVue, { i18next }],
        createPinia(),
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

const statusText = (wrapper: VueWrapper) => wrapper.find('.save-bar__status').text();
const errorText = (wrapper: VueWrapper) => wrapper.find('.save-bar__error').text();

const clickSave = async (wrapper: VueWrapper) => {
  await wrapper.find('.save-bar button').trigger('click');
  await flushPromises();
};

beforeAll(async () => {
  await i18next.init({
    lng: 'en',
    resources: { en: { calendars: enCalendars } },
  });
});

afterEach(() => {
  sandbox.restore();
  document.body.innerHTML = '';
});

describe('CalendarSettings — Save in flight and failing', () => {
  it('keeps a change made while a Save is in flight unsaved', async () => {
    const update = stubScreenLoads();
    let finish: (calendar: Calendar) => void = () => {};
    update.onFirstCall().returns(new Promise<Calendar>((resolve) => { finish = resolve; }));
    const wrapper = await mountSettings();

    await wrapper.find('#calendarTitle-en').setValue('Renamed');
    await clickSave(wrapper);
    await wrapper.find('#listed').setValue(false);

    finish(createCalendar());
    await flushPromises();

    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);

    await clickSave(wrapper);
    expect(update.secondCall.args[1]).toHaveProperty('listed', false);

    wrapper.unmount();
  });

  it('ignores a tap on Save while a Save is in flight', async () => {
    const update = stubScreenLoads();
    update.returns(new Promise<Calendar>(() => {}));
    const wrapper = await mountSettings();

    await wrapper.find('#calendarTitle-en').setValue('Renamed');
    await clickSave(wrapper);
    await clickSave(wrapper);

    expect(update.callCount).toBe(1);
    expect((wrapper.find('.save-bar button').element as HTMLButtonElement).disabled).toBe(false);

    wrapper.unmount();
  });

  it('reports a failed request in the bar and keeps every edit', async () => {
    const update = stubScreenLoads();
    update.rejects(new UnknownError());
    const wrapper = await mountSettings();

    await wrapper.find('#calendarTitle-en').setValue('Renamed');
    await wrapper.find('#listed').setValue(false);
    const button = wrapper.find('.save-bar button').element as HTMLButtonElement;
    button.focus();
    await clickSave(wrapper);

    expect(errorText(wrapper)).toBe(ERROR_CONTENT);
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);
    expect((wrapper.find('#calendarTitle-en').element as HTMLInputElement).value).toBe('Renamed');
    expect((wrapper.find('#listed').element as HTMLInputElement).checked).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(wrapper.find('.alert--error').exists()).toBe(false);

    wrapper.unmount();
  });

  it('reports a rejected value as not accepted', async () => {
    const update = stubScreenLoads();
    update.rejects(new ValidationError('Invalid default date range'));
    const wrapper = await mountSettings();

    await wrapper.find('#defaultDateRange').setValue('1week');
    await clickSave(wrapper);

    expect(errorText(wrapper)).toBe(ERROR_INVALID);

    wrapper.unmount();
  });

  it('clears the error on the next change and never on a timer', async () => {
    const update = stubScreenLoads();
    update.rejects(new UnknownError());
    const wrapper = await mountSettings();

    await wrapper.find('#calendarTitle-en').setValue('Renamed');
    await clickSave(wrapper);

    const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    clock.tick(60_000);
    await nextTick();
    clock.restore();
    expect(errorText(wrapper)).toBe(ERROR_CONTENT);
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);

    await wrapper.find('#calendarTitle-en').setValue('Renamed again');
    expect(errorText(wrapper)).toBe('');

    wrapper.unmount();
  });

  it('saves every changed field on a retry after a failure', async () => {
    const update = stubScreenLoads();
    update.onFirstCall().rejects(new UnknownError());
    const wrapper = await mountSettings();

    await wrapper.find('#calendarTitle-en').setValue('Renamed');
    await wrapper.find('#listed').setValue(false);
    await wrapper.find('#defaultDateRange').setValue('1month');
    await clickSave(wrapper);
    expect(errorText(wrapper)).toBe(ERROR_CONTENT);

    await clickSave(wrapper);

    expect(errorText(wrapper)).toBe('');
    expect(statusText(wrapper)).toBe(STATUS_SAVED);
    expect(update.secondCall.args[1]).toEqual({
      content: { en: { name: 'Renamed', description: 'A calendar', imageAlt: '' } },
      defaultDateRange: '1month',
      listed: false,
    });

    wrapper.unmount();
  });
});
