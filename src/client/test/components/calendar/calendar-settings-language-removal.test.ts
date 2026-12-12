import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mount, flushPromises, VueWrapper } from '@vue/test-utils';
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
import enCalendars from '@/client/locales/en/calendars.json';
import enSystem from '@/client/locales/en/system.json';

/**
 * Removing a language on calendar General.
 *
 * The removal is staged like any other edit: Save sends the language as null,
 * which is what tells the server to delete its row. The removed tab and its
 * Remove link leave the page, so focus has to be placed.
 */

const STATUS_UNSAVED = enCalendars.settings.status_unsaved;
const STATUS_SAVED = enCalendars.settings.status_saved;

const sandbox = sinon.createSandbox();

/**
 * A calendar with a title and description in each language given.
 *
 * @param {string[]} languages - Language codes, in the order they are stored
 * @returns {Calendar} The calendar the screen loads
 */
function createCalendar(languages: string[]): Calendar {
  const calendar = new Calendar('calendar-123', 'test-calendar');
  for (const language of languages) {
    calendar.addContent(new CalendarContent(language, `Title ${language}`, `Description ${language}`));
  }
  return calendar;
}

/**
 * Answers the screen's reads on mount and returns the settings stub.
 *
 * @param {Calendar} calendar - The calendar the screen loads
 * @returns {sinon.SinonStub} The updateCalendarSettings stub
 */
function stubScreenLoads(calendar: Calendar): sinon.SinonStub {
  sandbox.stub(CalendarService.prototype, 'getCalendarById').resolves(calendar);
  sandbox.stub(FundingService.prototype, 'getFundingStatus').resolves({
    status: 'not_covered',
    features: { widget_embedding: false },
  } as never);
  sandbox.stub(Config, 'init').resolves({
    settings: () => ({ siteTitle: 'Test Instance' }),
  } as never);
  return sandbox.stub(CalendarService.prototype, 'updateCalendarSettings').resolves(calendar);
}

/**
 * Mounts the settings screen. LanguageTabSelector is deliberately left
 * unstubbed: it owns the tabs that focus moves between.
 */
const mountSettings = async (): Promise<VueWrapper> => {
  const wrapper = mount(CalendarSettings, {
    attachTo: document.body,
    global: {
      plugins: [
        // The screen is a routed leaf: it reads the route on mount.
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
      },
    },
    props: { calendarId: 'calendar-123' },
  });
  await flushPromises();
  return wrapper;
};

const statusText = (wrapper: VueWrapper) => wrapper.find('.save-bar__status').text();

const tabLabels = (wrapper: VueWrapper) => wrapper.findAll('[role="tab"]').map((tab) => tab.text());

const removeCurrentLanguage = async (wrapper: VueWrapper) => {
  const link = wrapper.find('.remove-translation-link');
  (link.element as HTMLButtonElement).focus();
  await link.trigger('click');
  await flushPromises();
};

beforeAll(async () => {
  await i18next.init({
    lng: 'en',
    resources: { en: { calendars: enCalendars, system: enSystem } },
  });
});

afterEach(() => {
  sandbox.restore();
  document.body.innerHTML = '';
});

describe('CalendarSettings — language removal', () => {
  it('sends nothing and shows unsaved changes when a saved language is removed', async () => {
    const update = stubScreenLoads(createCalendar(['en', 'es']));
    const wrapper = await mountSettings();
    expect(tabLabels(wrapper)).toEqual(['English', 'Spanish']);

    await removeCurrentLanguage(wrapper);

    expect(tabLabels(wrapper)).toEqual(['Spanish']);
    expect(update.called).toBe(false);
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);

    wrapper.unmount();
  });

  it('sends the removed language as null on Save and is clean afterwards', async () => {
    const update = stubScreenLoads(createCalendar(['en', 'es']));
    const wrapper = await mountSettings();

    await removeCurrentLanguage(wrapper);
    await wrapper.find('.save-bar button').trigger('click');
    await flushPromises();

    expect(update.calledOnce).toBe(true);
    expect(update.firstCall.args).toEqual(['calendar-123', {
      content: {
        en: null,
        es: { name: 'Title es', description: 'Description es', imageAlt: '' },
      },
    }]);
    expect(statusText(wrapper)).toBe(STATUS_SAVED);

    wrapper.unmount();
  });

  it.each([
    { languages: ['en', 'es'], selected: 'Spanish' },
    // English is the instance default but not one of this calendar's languages.
    { languages: ['es', 'fr'], selected: 'French' },
  ])('moves focus to the tab that becomes selected when $languages loses its first', async ({ languages, selected }) => {
    stubScreenLoads(createCalendar(languages));
    const wrapper = await mountSettings();

    await removeCurrentLanguage(wrapper);

    const tab = wrapper.find('[role="tab"][aria-selected="true"]');
    expect(tabLabels(wrapper)).toEqual([selected]);
    expect(tab.text()).toBe(selected);
    expect(document.activeElement).toBe(tab.element);

    wrapper.unmount();
  });
});
