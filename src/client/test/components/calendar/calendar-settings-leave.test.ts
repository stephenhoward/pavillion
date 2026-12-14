import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { flushPromises, VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia, Pinia } from 'pinia';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { mountComponent } from '@/client/test/lib/vue';
import { installMatchMedia, type FakeMatchMedia } from '@/client/test/lib/match-media';
import { resetShellLayoutForTesting } from '@/client/composables/useShellLayout';
import SettingsRoot from '@/client/components/logged_in/settings/root.vue';
import SettingsListPage from '@/client/components/logged_in/settings/list-page.vue';
import CalendarManagementRoot from '@/client/components/logged_in/calendar-management/root.vue';
import CalendarSettings from '@/client/components/logged_in/calendar-management/settings.vue';
import CalendarService from '@/client/service/calendar';
import FundingService from '@/client/service/funding';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { Calendar } from '@/common/model/calendar';
import { CalendarInfo } from '@/common/model/calendar_info';
import enCalendars from '@/client/locales/en/calendars.json';
import enEventEditor from '@/client/locales/en/event_editor.json';

/**
 * Leaving calendar General with unsaved changes asks first.
 *
 * Mounted in the real settings layout and calendar management root, because
 * what Stay and Leave must do to the URL, the heading and the calendar switcher
 * is decided there.
 */

const GENERAL = '/settings/calendar/riverside/general';
const OTHER_GENERAL = '/settings/calendar/harbour/general';
const EDITORS = '/settings/calendar/riverside/editors';
const PROFILE = '/settings/account/profile';

const STATUS_UNSAVED = enCalendars.settings.status_unsaved;

const Pane = { template: '<div data-testid="pane" />' };

function calendar(id: string, urlName: string, name: string): Calendar {
  const cal = new Calendar(id, urlName);
  cal.content('en').name = name;
  cal.content('en').description = `About ${name}`;
  return cal;
}

const calendars = () => ({
  o1: calendar('o1', 'riverside', 'Riverside Arts'),
  o2: calendar('o2', 'harbour', 'Harbour Hall'),
});

// The settings tree resolves every leaf by name, so each one is registered.
function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', component: SettingsRoot, children: [
        { path: '', component: SettingsListPage, name: 'settings', meta: { settingsGroup: 'root' } },
        { path: 'calendar/:calendar', component: CalendarManagementRoot, children: [
          { path: '', component: SettingsListPage, name: 'calendar_management', meta: { settingsGroup: 'calendar' } },
          { path: 'general', component: CalendarSettings, name: 'calendar_general' },
          { path: 'editors', component: Pane, name: 'calendar_editors' },
          { path: 'reports', component: Pane, name: 'calendar_reports' },
          { path: 'reports/:reportId', component: Pane, name: 'calendar_report_detail' },
          { path: 'import', component: Pane, name: 'calendar_import' },
          { path: 'export', component: Pane, name: 'calendar_export' },
          { path: 'widget', component: Pane, name: 'calendar_widget' },
        ] },
        { path: 'account', component: SettingsListPage, name: 'account', meta: { settingsGroup: 'account' } },
        { path: 'account/profile', component: Pane, name: 'profile' },
        { path: 'account/security', component: Pane, name: 'security' },
        { path: 'account/calendars', component: Pane, name: 'account_calendars' },
        { path: 'account/funding', component: Pane, name: 'funding_plan' },
      ] },
      { path: '/policy', component: Pane, name: 'instance-policy' },
      { path: '/auth/logout', component: Pane, name: 'logout' },
    ],
  });
}

describe('CalendarSettings — leaving with unsaved changes', () => {
  const sandbox = sinon.createSandbox();
  let pinia: Pinia;
  let media: FakeMatchMedia;
  let router: Router;
  let wrapper: VueWrapper;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    resetShellLayoutForTesting();
    // Phone width: each page replaces the last, and the heading takes focus
    // after a path change.
    media = installMatchMedia(false);

    const loaded = calendars();
    useCalendarStore().setCalendarInfos([
      new CalendarInfo(loaded.o1, 'owner'),
      new CalendarInfo(loaded.o2, 'owner'),
    ]);
    sandbox.stub(CalendarService.prototype, 'ensureCalendarsLoaded')
      .callsFake(async () => useCalendarStore().calendarInfos);
    sandbox.stub(CalendarService.prototype, 'getCalendarById')
      .callsFake(async (id: string) => calendars()[id as 'o1' | 'o2']);
    sandbox.stub(CalendarService.prototype, 'updateCalendarSettings').resolves(loaded.o1);
    sandbox.stub(FundingService.prototype, 'ensureInstanceFundingLoaded').resolves(false);
    sandbox.stub(FundingService.prototype, 'getFundingStatus').resolves({
      status: 'not_covered',
      features: { widget_embedding: false },
    } as never);

    router = makeRouter();
    await router.push(PROFILE);
    await router.push(GENERAL);
    wrapper = mountComponent({ template: '<RouterView />' }, router, {
      pinia,
      attachTo: document.body,
      stubs: { ImageUpload: { template: '<div />' } },
    });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    sandbox.restore();
    resetShellLayoutForTesting();
    media.restore();
    document.body.innerHTML = '';
  });

  const currentUrl = () => router.currentRoute.value.fullPath;
  const dialog = () => wrapper.find('dialog[open]');
  const description = () => wrapper.find<HTMLTextAreaElement>('#calendarDescription-en');
  const statusText = () => wrapper.find('.save-bar__status').text();
  const switcher = () => wrapper.find<HTMLButtonElement>('.calendar-switcher');

  const typeDescription = async () => {
    description().element.focus();
    await description().setValue('Music by the river');
  };

  /** Starts a navigation without waiting for it: the guard holds it open. */
  const tryToLeave = async (path = EDITORS) => {
    router.push(path);
    await flushPromises();
  };

  const clickInDialog = async (label: string) => {
    const button = dialog().findAll('button').find((b) => b.text() === label);
    expect(button, `the "${label}" button`).toBeDefined();
    await button!.trigger('click');
    await flushPromises();
  };
  const stay = () => clickInDialog(enEventEditor.editor.unsaved_changes_cancel);
  const leave = () => clickInDialog(enEventEditor.editor.unsaved_changes_confirm);

  it('leaves without asking when nothing has changed', async () => {
    await tryToLeave();

    expect(dialog().exists()).toBe(false);
    expect(currentUrl()).toBe(EDITORS);
  });

  it.each([
    { change: 'typed text', act: typeDescription },
    { change: 'only Listed toggled', act: () => wrapper.find('#listed').setValue(false) },
  ])('asks before leaving with $change', async ({ act }) => {
    await act();
    await tryToLeave();

    expect(dialog().exists()).toBe(true);
    expect(currentUrl()).toBe(GENERAL);
  });

  it('labels the dialog, links its message and opens it on Stay', async () => {
    await typeDescription();
    await tryToLeave();

    // A native <dialog> carries role="dialog" implicitly.
    expect(dialog().element.tagName).toBe('DIALOG');
    expect(dialog().attributes('aria-modal')).toBe('true');
    const title = document.getElementById(dialog().attributes('aria-labelledby')!);
    expect(title?.textContent).toBe(enEventEditor.editor.unsaved_changes_title);
    const message = document.getElementById(dialog().attributes('aria-describedby')!);
    expect(message?.textContent?.trim()).toBe(enEventEditor.editor.unsaved_changes_message);
    const initialFocus = dialog().findAll('[autofocus]');
    expect(initialFocus.map((el) => el.text())).toEqual([enEventEditor.editor.unsaved_changes_cancel]);
  });

  it('completes the navigation on Leave and focuses the new page heading', async () => {
    await typeDescription();
    await tryToLeave();
    await leave();

    expect(currentUrl()).toBe(EDITORS);
    expect(dialog().exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.find('h1').element);
  });

  it.each([
    { choice: 'Stay', choose: stay },
    { choice: 'Escape', choose: () => dialog().trigger('keydown', { key: 'Escape' }).then(flushPromises) },
  ])('keeps the page, the changes and the focused field on $choice', async ({ choose }) => {
    await typeDescription();
    await tryToLeave();
    await choose();

    expect(dialog().exists()).toBe(false);
    expect(currentUrl()).toBe(GENERAL);
    expect(description().element.value).toBe('Music by the river');
    expect(statusText()).toBe(STATUS_UNSAVED);
    expect(document.activeElement).toBe(description().element);
  });

  it('focuses Save on Stay when nothing was focused', async () => {
    await typeDescription();
    description().element.blur();
    await tryToLeave();
    await stay();

    expect(document.activeElement).toBe(wrapper.find('.save-bar button').element);
  });

  it('holds Back, and asks again after Stay', async () => {
    await typeDescription();
    router.back();
    await flushPromises();
    expect(dialog().exists()).toBe(true);
    await stay();
    expect(currentUrl()).toBe(GENERAL);

    router.back();
    await flushPromises();
    await leave();
    expect(currentUrl()).toBe(PROFILE);
  });

  describe('switching calendar', () => {
    const pickOtherCalendar = async () => {
      await switcher().trigger('click');
      await flushPromises();
      await wrapper.find('[data-url-name="harbour"] a').trigger('click');
      await flushPromises();
    };

    it('asks first, and stays on the current calendar on Stay', async () => {
      await typeDescription();
      await pickOtherCalendar();
      expect(dialog().text()).toContain(enEventEditor.editor.unsaved_changes_message);
      await stay();

      expect(currentUrl()).toBe(GENERAL);
      expect(switcher().text()).toBe('Riverside Arts');
      expect(description().element.value).toBe('Music by the river');
    });

    it('shows the other calendar on Leave', async () => {
      await typeDescription();
      await pickOtherCalendar();
      await leave();

      expect(currentUrl()).toBe(OTHER_GENERAL);
      expect(switcher().text()).toBe('Harbour Hall');
      expect(description().element.value).toBe('About Harbour Hall');
      expect(statusText()).toBe('');
    });
  });

  it('completes the redirect off the page when ownership is lost', async () => {
    await typeDescription();

    useCalendarStore().setCalendarInfos([new CalendarInfo(calendars().o1, 'editor')]);
    await flushPromises();

    expect(currentUrl()).toBe('/settings/calendar/riverside/widget');
    expect(wrapper.find('[data-testid="pane"]').exists()).toBe(true);
  });

  describe('reloading or closing the tab', () => {
    const reloadIsWarned = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    it('warns only while there are unsaved changes', async () => {
      expect(reloadIsWarned()).toBe(false);

      await typeDescription();
      expect(reloadIsWarned()).toBe(true);

      await wrapper.find('.save-bar button').trigger('click');
      await flushPromises();
      expect(reloadIsWarned()).toBe(false);
    });

    it('does not warn after a calendar switch discarded the changes', async () => {
      await typeDescription();
      await tryToLeave(OTHER_GENERAL);
      await leave();

      expect(currentUrl()).toBe(OTHER_GENERAL);
      expect(reloadIsWarned()).toBe(false);
    });
  });
});
