import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mount, flushPromises, VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import I18NextVue from 'i18next-vue';
import i18next from 'i18next';
import sinon from 'sinon';
import CalendarSettings from '@/client/components/logged_in/calendar-management/settings.vue';
import ImageUpload from '@/client/components/common/media/image-upload.vue';
import CalendarService from '@/client/service/calendar';
import FundingService from '@/client/service/funding';
import Config from '@/client/service/config';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { Media } from '@/common/model/media';
import enCalendars from '@/client/locales/en/calendars.json';
import enMedia from '@/client/locales/en/media.json';

/**
 * Alt text for the calendar's default event image.
 *
 * The description is translated content on the calendar, not part of the image,
 * so this screen has to keep the two together: no description is offered without
 * an image, and none outlives the image it was written for. How the image and
 * its description are staged and sent is calendar-settings-save.test.ts's.
 */

const sandbox = sinon.createSandbox();

/**
 * Builds a bilingual calendar, optionally carrying a default event image and
 * alt text for it in both languages.
 *
 * @param {object} options - What the calendar should carry
 * @param {boolean} options.withImage - Whether a default event image is set
 * @param {string} options.altEn - English alt text for that image
 * @param {string} options.altEs - Spanish alt text for that image
 * @returns {Calendar} The calendar the settings screen will load
 */
function createCalendar({ withImage = true, altEn = '', altEs = '' } = {}): Calendar {
  const calendar = new Calendar('calendar-123', 'test-calendar');
  calendar.addContent(new CalendarContent('en', 'My Calendar', 'A calendar', altEn));
  calendar.addContent(new CalendarContent('es', 'Mi Calendario', 'Un calendario', altEs));

  if (withImage) {
    calendar.defaultEventImageId = 'media-1';
    calendar.defaultEventImage = new Media(
      'media-1', 'calendar-123', 'abc123', 'poster.jpg', 'image/jpeg', 1024, 'approved',
    );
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
 * Mounts the settings screen. ImageAltEditor and ImageUpload are deliberately
 * left unstubbed: the first is the component under test at this seam, and the
 * second owns the control that focus moves to.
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

const uploadImage = async (wrapper: VueWrapper) => {
  wrapper.findComponent(ImageUpload).vm.$emit('uploadComplete', [{
    success: true,
    media: new Media('media-2', 'calendar-123', 'def456', 'fair.jpg', 'image/jpeg', 2048, 'pending'),
    previewUrl: 'blob:media-2',
    fileId: 'file-1',
    filename: 'fair.jpg',
  }]);
  await flushPromises();
};

const clickSave = async (wrapper: VueWrapper) => {
  await wrapper.find('.save-bar button').trigger('click');
  await flushPromises();
};

beforeAll(async () => {
  await i18next.init({
    lng: 'en',
    resources: { en: { calendars: enCalendars, media: enMedia } },
  });
});

afterEach(() => {
  sandbox.restore();
  document.body.innerHTML = '';
});

describe('CalendarSettings — default image alt text', () => {
  it('offers the alt editor only once an image is staged', async () => {
    stubScreenLoads(createCalendar({ withImage: false }));
    const wrapper = await mountSettings();

    expect(wrapper.find('.image-alt-editor').exists()).toBe(false);

    await uploadImage(wrapper);

    expect(wrapper.find('.image-alt-editor').exists()).toBe(true);

    wrapper.unmount();
  });

  it('offers the alt editor for the current language once a default image is set', async () => {
    stubScreenLoads(createCalendar({ altEn: 'A crowded street fair' }));
    const wrapper = await mountSettings();

    // Seeded from the stored alt text, and labelled with the language the
    // content card's tabs are showing — the editor carries no selector of its
    // own, so that label is what disambiguates it this far from the tabs.
    const editor = wrapper.find('.image-alt-editor');
    expect((editor.find('textarea').element as HTMLTextAreaElement).value).toBe('A crowded street fair');
    expect(editor.text()).toContain('Image description (English)');

    wrapper.unmount();
  });

  it('sends the edited description with the next Save', async () => {
    const update = stubScreenLoads(createCalendar({ altEn: 'A crowded street fair' }));
    const wrapper = await mountSettings();

    await wrapper.find('.image-alt-editor textarea').setValue('A market at dusk');
    await clickSave(wrapper);

    expect(update.firstCall.args[1].content.en.imageAlt).toBe('A market at dusk');

    wrapper.unmount();
  });

  it('sends an empty description for every language when the owner chooses Decorative', async () => {
    const update = stubScreenLoads(createCalendar({ altEn: 'A crowded street fair', altEs: 'Una feria concurrida' }));
    const wrapper = await mountSettings();

    await wrapper.find('.image-alt-editor input[value="decorative"]').trigger('change');
    await clickSave(wrapper);

    expect(update.calledOnce).toBe(true);
    expect(update.firstCall.args[1]).toEqual({
      content: {
        en: { name: 'My Calendar', description: 'A calendar', imageAlt: '' },
        es: { name: 'Mi Calendario', description: 'Un calendario', imageAlt: '' },
      },
    });

    wrapper.unmount();
  });

  it('does not carry a removed image\'s description over to the next image', async () => {
    const update = stubScreenLoads(createCalendar({ altEn: 'A crowded street fair', altEs: 'Una feria concurrida' }));
    const wrapper = await mountSettings();

    await wrapper.find('.remove-image-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('.image-alt-editor').exists()).toBe(false);

    await uploadImage(wrapper);
    expect(wrapper.find('.image-alt-editor textarea').exists()).toBe(false);

    await clickSave(wrapper);
    const { content, defaultEventImageId } = update.firstCall.args[1];
    expect(defaultEventImageId).toBe('media-2');
    expect(content.en.imageAlt).toBe('');
    expect(content.es.imageAlt).toBe('');

    wrapper.unmount();
  });

  it('moves focus to the upload control when the image is removed', async () => {
    stubScreenLoads(createCalendar());
    const wrapper = await mountSettings();

    const remove = wrapper.find('.remove-image-btn');
    (remove.element as HTMLButtonElement).focus();
    await remove.trigger('click');
    await flushPromises();

    const uploadControl = wrapper.findComponent(ImageUpload).find('[role="button"]');
    expect(document.activeElement).toBe(uploadControl.element);

    wrapper.unmount();
  });

  it('moves focus to Remove Image when an upload lands with focus in the upload control', async () => {
    stubScreenLoads(createCalendar({ withImage: false }));
    const wrapper = await mountSettings();

    const uploadControl = wrapper.findComponent(ImageUpload).find('[role="button"]').element as HTMLElement;
    uploadControl.focus();
    expect(document.activeElement).toBe(uploadControl);
    await uploadImage(wrapper);

    expect(document.activeElement).toBe(wrapper.find('.remove-image-btn').element);

    wrapper.unmount();
  });

  it('moves focus to Remove Image when an upload lands with focus on the page body', async () => {
    stubScreenLoads(createCalendar({ withImage: false }));
    const wrapper = await mountSettings();

    expect(document.activeElement).toBe(document.body);
    await uploadImage(wrapper);

    expect(document.activeElement).toBe(wrapper.find('.remove-image-btn').element);

    wrapper.unmount();
  });

  it('leaves focus on Save when an upload lands after the user has moved on', async () => {
    stubScreenLoads(createCalendar({ withImage: false }));
    const wrapper = await mountSettings();

    const save = wrapper.find('.save-bar button').element as HTMLButtonElement;
    save.focus();
    expect(document.activeElement).toBe(save);
    await uploadImage(wrapper);

    expect(wrapper.find('.remove-image-btn').exists()).toBe(true);
    expect(document.activeElement).toBe(save);

    wrapper.unmount();
  });
});
