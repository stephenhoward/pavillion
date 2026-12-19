import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mount, flushPromises, VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import I18NextVue from 'i18next-vue';
import i18next from 'i18next';
import sinon from 'sinon';
import CalendarSettings from '@/client/components/logged_in/calendar-management/settings.vue';
import LanguageTabSelector from '@/client/components/common/language-tab-selector.vue';
import LanguagePicker from '@/client/components/common/language-picker.vue';
import ImageUpload from '@/client/components/common/media/image-upload.vue';
import EventImage from '@/client/components/common/media/event-image.vue';
import CalendarService from '@/client/service/calendar';
import FundingService from '@/client/service/funding';
import { UploadErrorCode } from '@/client/service/media';
import type { UploadResult } from '@/client/service/media';
import Config from '@/client/service/config';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { Media } from '@/common/model/media';
import enCalendars from '@/client/locales/en/calendars.json';
import enMedia from '@/client/locales/en/media.json';

/**
 * Calendar General saves only when the owner taps Save.
 *
 * Every control edits local state; one request carries it all, and the bar's
 * status says whether the screen matches what the server last accepted.
 */

const STATUS_UNSAVED = enCalendars.settings.status_unsaved;
const STATUS_SAVING = enCalendars.settings.status_saving;
const STATUS_SAVED = enCalendars.settings.status_saved;

const sandbox = sinon.createSandbox();

/**
 * A bilingual calendar, by default with an image and alt text for it in English.
 *
 * @param {object} options - What the calendar should carry
 * @param {boolean} options.withImage - Whether a default image is set
 * @returns {Calendar} The calendar the screen loads
 */
function createCalendar({ withImage = true } = {}): Calendar {
  const calendar = new Calendar('calendar-123', 'test-calendar');
  calendar.addContent(new CalendarContent('en', 'My Calendar', 'A calendar', withImage ? 'A street fair' : ''));
  calendar.addContent(new CalendarContent('es', 'Mi Calendario', 'Un calendario'));
  if (withImage) {
    calendar.defaultEventImageId = 'media-1';
    calendar.defaultEventImage = new Media(
      'media-1', 'calendar-123', 'abc123', 'poster.jpg', 'image/jpeg', 1024, 'approved',
    );
  }
  return calendar;
}

/**
 * A successful upload, as ImageUpload reports it.
 *
 * @param {string} mediaId - The id the server gave the stored file
 * @returns {UploadResult} The result, with its blob preview
 */
const uploaded = (mediaId: string): UploadResult => ({
  success: true,
  media: new Media(mediaId, 'calendar-123', `sha-${mediaId}`, 'fair.jpg', 'image/jpeg', 2048, 'pending'),
  previewUrl: `blob:${mediaId}`,
  fileId: `file-${mediaId}`,
  filename: 'fair.jpg',
});

const completeUpload = async (wrapper: VueWrapper, result: UploadResult) => {
  wrapper.findComponent(ImageUpload).vm.$emit('uploadComplete', [result]);
  await flushPromises();
};

/**
 * Answers the screen's reads on mount and returns the settings stub.
 *
 * @param {Calendar} calendar - The calendar the screen loads
 * @returns {sinon.SinonStub} The updateCalendarSettings stub
 */
function stubScreenLoads(calendar: Calendar = createCalendar()): sinon.SinonStub {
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
        EventImage: { props: ['media'], template: '<div :media-id="media.id" />' },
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

describe('CalendarSettings — explicit Save', () => {
  it.each([
    {
      trigger: 'blur on the title after typing',
      act: async (w: VueWrapper) => {
        await w.find('#calendarTitle-en').setValue('Renamed');
        await w.find('#calendarTitle-en').trigger('blur');
      },
    },
    {
      trigger: 'blur on the description after typing',
      act: async (w: VueWrapper) => {
        await w.find('#calendarDescription-en').setValue('Changed');
        await w.find('#calendarDescription-en').trigger('blur');
      },
    },
    {
      trigger: 'focusout on the image description editor',
      act: async (w: VueWrapper) => {
        const textarea = w.find('.image-alt-editor textarea');
        await textarea.setValue('A market at dusk');
        textarea.element.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
      },
    },
    {
      trigger: 'change on the date range select',
      act: async (w: VueWrapper) => {
        await w.find('#defaultDateRange').setValue('1month');
      },
    },
    {
      trigger: 'change on the Listed checkbox',
      act: async (w: VueWrapper) => {
        await w.find('#listed').setValue(false);
      },
    },
    {
      trigger: 'a completed default image upload',
      withImage: false,
      act: async (w: VueWrapper) => {
        await completeUpload(w, uploaded('media-2'));
      },
    },
    {
      trigger: 'Remove on the default image',
      act: async (w: VueWrapper) => {
        await w.find('.remove-image-btn').trigger('click');
      },
    },
  ])('sends nothing and shows unsaved changes on $trigger', async ({ act, withImage }) => {
    const update = stubScreenLoads(createCalendar({ withImage }));
    const wrapper = await mountSettings();

    await act(wrapper);
    await flushPromises();

    expect(update.called).toBe(false);
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);

    wrapper.unmount();
  });

  it('renders the save bar as the last part of the pane with a sibling status and alert', async () => {
    stubScreenLoads();
    const wrapper = await mountSettings();

    const bar = wrapper.find('.settings-content > .save-bar');
    expect(bar.exists()).toBe(true);
    expect(bar.element.parentElement?.lastElementChild).toBe(bar.element);

    const status = bar.find('.save-bar__status');
    const error = bar.find('.save-bar__error');
    expect(status.attributes('role')).toBe('status');
    expect(error.attributes('role')).toBe('alert');
    expect(error.element.parentElement).toBe(status.element.parentElement);
    expect(status.text()).toBe('');
    expect(error.text()).toBe('');

    const button = bar.find('button');
    expect(button.classes()).toEqual(expect.arrayContaining(['btn', 'btn--primary']));
    expect(button.text()).toBe(enCalendars.settings.save_button);

    wrapper.unmount();
  });

  it('loads sparse content as saved, and stays saved after a Save', async () => {
    const calendar = Calendar.fromObject({
      id: 'calendar-123',
      urlName: 'test-calendar',
      content: {
        en: { name: 'My Calendar', description: 'A calendar' },
        es: { name: 'Mi Calendario' },
        fr: null,
      },
    });
    const update = stubScreenLoads(calendar);
    const wrapper = await mountSettings();

    expect(statusText(wrapper)).toBe('');

    await wrapper.find('#calendarTitle-en').setValue('Renamed');
    await clickSave(wrapper);

    expect(update.calledOnce).toBe(true);
    expect(statusText(wrapper)).toBe(STATUS_SAVED);

    wrapper.unmount();
  });

  it('returns to saved when a control is changed back by hand', async () => {
    const update = stubScreenLoads();
    const wrapper = await mountSettings();

    await wrapper.find('#listed').setValue(false);
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);

    await wrapper.find('#listed').setValue(true);
    await flushPromises();

    expect(statusText(wrapper)).toBe('');
    expect(update.called).toBe(false);

    wrapper.unmount();
  });

  it('sends only content after typing, with every language and its image description', async () => {
    const update = stubScreenLoads();
    const wrapper = await mountSettings();

    await wrapper.find('#calendarDescription-en').setValue('A new description');
    await clickSave(wrapper);

    expect(update.calledOnce).toBe(true);
    expect(update.firstCall.args).toEqual(['calendar-123', {
      content: {
        en: { name: 'My Calendar', description: 'A new description', imageAlt: 'A street fair' },
        es: { name: 'Mi Calendario', description: 'Un calendario', imageAlt: '' },
      },
    }]);

    wrapper.unmount();
  });

  it('sends the date range and Listed alongside content when each has changed', async () => {
    const update = stubScreenLoads();
    const wrapper = await mountSettings();

    await wrapper.find('#defaultDateRange').setValue('2weeks');
    await wrapper.find('#listed').setValue(false);
    await clickSave(wrapper);

    const [, settings] = update.firstCall.args;
    expect(settings).toEqual({
      content: expect.any(Object),
      defaultDateRange: '2weeks',
      listed: false,
    });

    wrapper.unmount();
  });

  it('previews an upload from the local file until Save attaches it', async () => {
    const update = stubScreenLoads(createCalendar({ withImage: false }));
    const wrapper = await mountSettings();

    await completeUpload(wrapper, uploaded('media-2'));

    // The server does not serve the media until a Save attaches it.
    expect(wrapper.find('.default-image-preview img').attributes('src')).toBe('blob:media-2');
    expect(wrapper.findComponent(EventImage).exists()).toBe(false);

    await clickSave(wrapper);

    expect(update.calledOnce).toBe(true);
    expect(update.firstCall.args[1]).toEqual({
      content: expect.any(Object),
      defaultEventImageId: 'media-2',
    });
    expect(statusText(wrapper)).toBe(STATUS_SAVED);
    expect(wrapper.find('img[src="blob:media-2"]').exists()).toBe(false);
    expect(wrapper.findComponent(EventImage).attributes('media-id')).toBe('media-2');

    wrapper.unmount();
  });

  it('moves focus to the Remove button when an upload replaces the upload control', async () => {
    stubScreenLoads(createCalendar({ withImage: false }));
    const wrapper = await mountSettings();

    await completeUpload(wrapper, uploaded('media-2'));

    expect(document.activeElement).toBe(wrapper.find('.remove-image-btn').element);

    wrapper.unmount();
  });

  it('keeps the preview and the unsaved state when a Save with a staged upload fails', async () => {
    const update = stubScreenLoads(createCalendar({ withImage: false }));
    update.rejects(new Error('boom'));
    const wrapper = await mountSettings();

    await completeUpload(wrapper, uploaded('media-2'));
    await clickSave(wrapper);

    expect(wrapper.find('.default-image-preview img').attributes('src')).toBe('blob:media-2');
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);

    wrapper.unmount();
  });

  it('returns to saved when an upload that was never saved is removed', async () => {
    const update = stubScreenLoads(createCalendar({ withImage: false }));
    const wrapper = await mountSettings();

    await completeUpload(wrapper, uploaded('media-2'));
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);
    await wrapper.find('.remove-image-btn').trigger('click');
    await flushPromises();

    expect(statusText(wrapper)).toBe('');
    expect(wrapper.find('.default-image-preview').exists()).toBe(false);
    expect(update.called).toBe(false);

    wrapper.unmount();
  });

  it('keeps an image uploaded while a Save is in flight staged', async () => {
    const update = stubScreenLoads(createCalendar({ withImage: false }));
    let finish: (calendar: Calendar) => void = () => {};
    update.onFirstCall().returns(new Promise<Calendar>((resolve) => { finish = resolve; }));
    const wrapper = await mountSettings();

    await wrapper.find('#listed').setValue(false);
    await clickSave(wrapper);
    await completeUpload(wrapper, uploaded('media-2'));
    finish(createCalendar({ withImage: false }));
    await flushPromises();

    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);
    expect(wrapper.find('.default-image-preview img').attributes('src')).toBe('blob:media-2');

    await clickSave(wrapper);
    expect(update.secondCall.args[1]).toHaveProperty('defaultEventImageId', 'media-2');

    wrapper.unmount();
  });

  it('sends a removed image as null with no description in any language', async () => {
    const calendar = createCalendar();
    calendar.content('es').imageAlt = 'Una feria';
    const update = stubScreenLoads(calendar);
    const wrapper = await mountSettings();

    await wrapper.find('.remove-image-btn').trigger('click');
    await clickSave(wrapper);

    expect(update.calledOnce).toBe(true);
    expect(update.firstCall.args[1]).toEqual({
      defaultEventImageId: null,
      content: {
        en: { name: 'My Calendar', description: 'A calendar', imageAlt: '' },
        es: { name: 'Mi Calendario', description: 'Un calendario', imageAlt: '' },
      },
    });
    expect(statusText(wrapper)).toBe(STATUS_SAVED);

    wrapper.unmount();
  });

  it('stages nothing when an upload fails', async () => {
    const update = stubScreenLoads(createCalendar({ withImage: false }));
    const wrapper = await mountSettings();

    await completeUpload(wrapper, {
      success: false,
      error: { code: UploadErrorCode.NETWORK_ERROR },
      fileId: 'file-1',
      filename: 'fair.jpg',
    });

    expect(update.called).toBe(false);
    expect(statusText(wrapper)).toBe('');
    // The upload control stays: its own alert reports the failure.
    expect(wrapper.findComponent(ImageUpload).exists()).toBe(true);
    expect(wrapper.find('.default-image-preview').exists()).toBe(false);

    wrapper.unmount();
  });

  it('measures the next Save against what the last Save sent', async () => {
    const update = stubScreenLoads();
    const wrapper = await mountSettings();

    await wrapper.find('#listed').setValue(false);
    await clickSave(wrapper);
    await wrapper.find('#defaultDateRange').setValue('1week');
    await clickSave(wrapper);

    expect(update.callCount).toBe(2);
    const [, second] = update.secondCall.args;
    expect(second).toHaveProperty('defaultDateRange', '1week');
    expect(second).not.toHaveProperty('listed');

    wrapper.unmount();
  });

  it('sends nothing and confirms saved when nothing has changed, re-announcing on a repeat', async () => {
    const update = stubScreenLoads();
    const frames: FrameRequestCallback[] = [];
    sandbox.stub(window, 'requestAnimationFrame').callsFake((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    const wrapper = await mountSettings();

    await clickSave(wrapper);
    expect(update.called).toBe(false);
    expect(statusText(wrapper)).toBe(STATUS_SAVED);

    // Same text again: the polite region is blanked for one frame so it speaks.
    await clickSave(wrapper);
    expect(statusText(wrapper)).toBe('');

    frames.forEach((callback) => callback(0));
    await nextTick();
    expect(statusText(wrapper)).toBe(STATUS_SAVED);
    expect(update.called).toBe(false);

    wrapper.unmount();
  });

  it('shows unsaved changes from the first keystroke in an added language', async () => {
    stubScreenLoads();
    const wrapper = await mountSettings();

    wrapper.findComponent(LanguageTabSelector).vm.$emit('add-language');
    await nextTick();
    wrapper.findComponent(LanguagePicker).vm.$emit('select', 'fr');
    await nextTick();

    const description = wrapper.find('#calendarDescription-fr');
    (description.element as HTMLTextAreaElement).value = 'U';
    await description.trigger('input');
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);

    await clickSave(wrapper);
    expect(statusText(wrapper)).toBe(STATUS_SAVED);

    (description.element as HTMLTextAreaElement).value = 'Un';
    await description.trigger('input');
    expect(statusText(wrapper)).toBe(STATUS_UNSAVED);

    wrapper.unmount();
  });

  it('reads "Saving…" while the request is pending and saved once it resolves', async () => {
    const update = stubScreenLoads();
    let finish: (calendar: Calendar) => void = () => {};
    update.returns(new Promise<Calendar>((resolve) => { finish = resolve; }));
    const wrapper = await mountSettings();

    await wrapper.find('#calendarTitle-en').setValue('Renamed');
    await clickSave(wrapper);
    expect(statusText(wrapper)).toBe(STATUS_SAVING);

    finish(createCalendar());
    await flushPromises();
    expect(statusText(wrapper)).toBe(STATUS_SAVED);

    wrapper.unmount();
  });

  it('keeps focus on Save after a successful Save', async () => {
    stubScreenLoads();
    const wrapper = await mountSettings();

    await wrapper.find('#calendarTitle-en').setValue('Renamed');
    const button = wrapper.find('.save-bar button').element as HTMLButtonElement;
    button.focus();
    await clickSave(wrapper);

    expect(document.activeElement).toBe(button);
    expect(button.disabled).toBe(false);

    wrapper.unmount();
  });

  it('sends nothing when Enter is pressed in the title', async () => {
    const update = stubScreenLoads();
    const wrapper = await mountSettings();

    const title = wrapper.find('#calendarTitle-en');
    await title.setValue('Renamed');
    await title.trigger('keydown', { key: 'Enter' });
    await flushPromises();

    expect(wrapper.find('form').exists()).toBe(false);
    expect(update.called).toBe(false);

    wrapper.unmount();
  });
});
