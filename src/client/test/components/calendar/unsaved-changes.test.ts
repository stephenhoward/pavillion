import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, createWebHistory, Router, RouterView } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';
import { createPinia, setActivePinia, Pinia } from 'pinia';
import { nextTick } from 'vue';
import { flushPromises } from '@vue/test-utils';
import sinon from 'sinon';
import { DateTime } from 'luxon';

import { Calendar } from '@/common/model/calendar';
import { EventLocation } from '@/common/model/location';
import { mountComponent } from '@/client/test/lib/vue';
import EditEvent from '@/client/components/logged_in/calendar/edit_event.vue';
import CategorySelector from '@/client/components/logged_in/calendar/category-selector.vue';
import LanguagePicker from '@/client/components/common/language-picker.vue';
import LanguageTabSelector from '@/client/components/common/language-tab-selector.vue';
import CalendarService from '@/client/service/calendar';
import ModelService from '@/client/service/models';
import enEventEditor from '@/client/locales/en/event_editor.json';

// Mock useCalendarStore
vi.mock('@/client/stores/calendarStore', () => ({
  useCalendarStore: () => ({

    selectedCalendar: null,
    setSelectedCalendar: vi.fn(),
    calendars: [],
    addCalendar: vi.fn(),
  }),
}));

// Mock CategoryService
vi.mock('@/client/service/category', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      getEventCategories: vi.fn().mockResolvedValue([]),
      assignCategoriesToEvent: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

// Mock useEventDuplication composable
vi.mock('@/client/composables/useEventDuplication', () => ({
  useEventDuplication: () => ({
    stripEventForDuplication: vi.fn((event) => {
      const cloned = event.clone();
      cloned.id = '';
      return cloned;
    }),
  }),
}));

const { mockSaveEvent } = vi.hoisted(() => ({ mockSaveEvent: vi.fn() }));

// Mock EventService
vi.mock('@/client/service/event', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      saveEvent: mockSaveEvent,
    };
  }),
}));

// Stub component for other routes
const StubComponent = { template: '<div>Stub</div>' };

// Helper to wait for snapshot initialization
const waitForSnapshotReady = async (vm: any, timeout = 2000) => {
  const startTime = Date.now();
  while (!vm.snapshotReady && (Date.now() - startTime < timeout)) {
    await new Promise(resolve => setTimeout(resolve, 50));
    await nextTick();
  }
  if (!vm.snapshotReady) {
    throw new Error('Snapshot did not become ready within timeout');
  }
};

const routes: RouteRecordRaw[] = [
  { path: '/login', component: StubComponent, name: 'login', props: true },
  { path: '/logout', component: StubComponent, name: 'logout' },
  { path: '/calendar', component: StubComponent, name: 'calendars' },
  { path: '/calendar/:calendar', component: StubComponent, name: 'calendar' },
  { path: '/event', component: EditEvent, name: 'event_new' },
  { path: '/event/:eventId', component: EditEvent, name: 'event_edit', props: true },
];

// What the current test mounted, for afterEach to take down.
let mountedRoot: ReturnType<typeof mountComponent> | null = null;
let mountedRouter: Router | null = null;

interface MountOptions {
  /** Browser history records the entry behind each one; memory history does not. */
  webHistory?: boolean;
  /** In-app pages visited before the editor. */
  visited?: string[];
  /** Render the leave dialog, in the document so that it can move focus. */
  realDialog?: boolean;
}

/** Mounts the editor through a RouterView, so its route guards are registered. */
const mountEditorOnRoute = async (
  routePath: string,
  calendars: Calendar[] = [],
  { webHistory = false, visited = [], realDialog = false }: MountOptions = {},
) => {
  if (webHistory) {
    // A null state is a fresh page load: vue-router starts its own record.
    window.history.replaceState(null, '', '/event');
  }
  const router: Router = createRouter({
    history: webHistory ? createWebHistory() : createMemoryHistory(),
    routes: routes,
  });
  mountedRouter = router;

  for (const path of visited) {
    await router.push(path);
  }
  await router.push(routePath);
  await router.isReady();

  // Stub loadCalendars
  sinon.stub(CalendarService.prototype, 'loadCalendars').resolves(calendars);

  const pinia = createPinia();
  setActivePinia(pinia);

  mountedRoot = mountComponent(RouterView, router, {
    pinia,
    provide: {
      site_config: {
        settings: () => ({}),
      },
    },
    stubs: {
      EventRecurrenceView: true,
      languagePicker: true,
      ImageUpload: true,
      CategorySelector: true,
      ModalLayout: !realDialog,
    },
    ...(realDialog ? { attachTo: document.body } : {}),
  });

  // Wait for async initialization
  await flushPromises();
  await nextTick();
  await nextTick();
  await nextTick(); // Extra wait for snapshot initialization in onBeforeMount
  await nextTick();
  await nextTick();

  return {
    wrapper: mountedRoot.findComponent(EditEvent),
    router,
    pinia,
  };
};

const testCalendar = () => {
  const calendar = new Calendar('testCalendarId', 'testName');
  calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });
  return calendar;
};

/** A stored event as the API returns it. */
const storedEvent = (overrides: Record<string, unknown> = {}) => ({
  id: 'event-1',
  calendarId: 'testCalendarId',
  content: { en: { language: 'en', name: 'Stored Event', description: 'Stored' } },
  schedules: [{
    id: 'schedule-1',
    start: '2030-06-01T10:00:00.000-07:00',
    eventEndTime: '2030-06-01T12:00:00.000-07:00',
    timezone: 'America/Los_Angeles',
  }],
  location: {},
  categories: [],
  ...overrides,
});

describe('Unsaved Changes Detection', () => {
  let pinia: Pinia;

  beforeEach(() => {
    sinon.restore();
    pinia = createPinia();
    setActivePinia(pinia);
    vi.clearAllMocks();
    mockSaveEvent.mockResolvedValue({ id: 'saved-event-id', calendarId: 'testCalendarId' });
  });

  afterEach(async () => {
    sinon.restore();
    mountedRoot?.unmount();
    mountedRoot = null;
    mountedRouter?.options.history.destroy();
    mountedRouter = null;
    window.history.replaceState(null, '', '/');
    await nextTick();
  });

  describe('isDirty flag detection', () => {
    it('isDirty should be false on initial load', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);

      // The component should expose isDirty
      const vm = wrapper.vm as any;
      expect(vm.isDirty).toBe(false);
    });

    it('isDirty should become true when event name changes via vm', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);

      const vm = wrapper.vm as any;

      // Wait for snapshot to be ready
      await waitForSnapshotReady(vm);

      expect(vm.isDirty).toBe(false);

      // Directly modify the event content through the vm
      if (vm.state.event) {
        vm.state.event.content('en').name = 'Changed Event Name';
      }

      // Manually trigger dirty state check (watchers don't fire in test environment for direct mutations)
      vm.checkDirtyState();

      expect(vm.isDirty).toBe(true);
    });

    it('isDirty should become true when location field changes', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);

      const vm = wrapper.vm as any;

      // Wait for snapshot to be ready
      await waitForSnapshotReady(vm);

      expect(vm.isDirty).toBe(false);

      // Directly modify the location through the vm
      if (vm.state.event && vm.state.event.location) {
        vm.state.event.location.name = 'New Location Name';
      }

      // Manually trigger dirty state check (watchers don't fire in test environment for direct mutations)
      vm.checkDirtyState();

      expect(vm.isDirty).toBe(true);
    });
  });

  describe('audience question', () => {
    it('should start on the calendar default, and set isDirty when only the answer changes', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });
      calendar.defaultEventAudience = 'not_open';

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);
      const vm = wrapper.vm as any;
      await waitForSnapshotReady(vm);

      const openRadio = wrapper.find<HTMLInputElement>('input[type="radio"][value="open"]');
      const notOpenRadio = wrapper.find<HTMLInputElement>('input[type="radio"][value="not_open"]');
      expect(notOpenRadio.element.closest('fieldset')!.querySelector('legend')!.textContent).toContain('Who can attend?');
      expect(notOpenRadio.element.checked).toBe(true);
      expect(vm.isDirty).toBe(false);

      // No manual checkDirtyState() here: the editor's own watcher must notice.
      await openRadio.setValue();
      await nextTick();

      expect(vm.state.event.audience).toBe('open');
      expect(vm.isDirty).toBe(true);
    });
  });

  describe('Confirmation dialog behavior', () => {
    it('showUnsavedChangesDialog should be false initially', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);

      const vm = wrapper.vm as any;
      expect(vm.showUnsavedChangesDialog).toBe(false);
    });

    it('should set showUnsavedChangesDialog to true when isDirty and trying to leave', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper} = await mountEditorOnRoute('/event', [calendar]);

      const vm = wrapper.vm as any;

      // Wait for snapshot to be ready
      await waitForSnapshotReady(vm);

      // Make a change to set dirty state
      if (vm.state.event) {
        vm.state.event.content('en').name = 'Changed Event Name';
      }

      // Manually trigger dirty state check (watchers don't fire in test environment for direct mutations)
      vm.checkDirtyState();

      expect(vm.isDirty).toBe(true);

      // Click the back button - should show dialog instead of navigating
      const backButton = wrapper.find('.back-button');
      await backButton.trigger('click');
      await flushPromises();

      expect(vm.showUnsavedChangesDialog).toBe(true);
    });

    it('confirmLeave should close dialog and reset isDirty', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);

      const vm = wrapper.vm as any;

      // Wait for snapshot to be ready
      await waitForSnapshotReady(vm);

      // Make a change
      if (vm.state.event) {
        vm.state.event.content('en').name = 'Changed Event Name';
      }

      // Manually trigger dirty state check (watchers don't fire in test environment for direct mutations)
      vm.checkDirtyState();

      // Open dialog
      vm.showUnsavedChangesDialog = true;
      expect(vm.isDirty).toBe(true);

      // Confirm leave - this should reset isDirty
      vm.confirmLeave();

      // Check immediately after confirmLeave(), before watchers can re-run
      expect(vm.showUnsavedChangesDialog).toBe(false);
      expect(vm.isDirty).toBe(false);
    });

    it('cancelLeave should close dialog but keep isDirty true', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);

      const vm = wrapper.vm as any;

      // Wait for snapshot to be ready
      await waitForSnapshotReady(vm);

      // Make a change
      if (vm.state.event) {
        vm.state.event.content('en').name = 'Changed Event Name';
      }

      // Manually trigger dirty state check (watchers don't fire in test environment for direct mutations)
      vm.checkDirtyState();

      // Open dialog
      vm.showUnsavedChangesDialog = true;
      expect(vm.isDirty).toBe(true);

      // Cancel leave
      vm.cancelLeave();
      await nextTick();

      expect(vm.showUnsavedChangesDialog).toBe(false);
      expect(vm.isDirty).toBe(true);
    });
  });

  describe('Navigation without unsaved changes', () => {
    it('should not show dialog when navigating without changes', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper, router } = await mountEditorOnRoute('/event', [calendar]);

      const vm = wrapper.vm as any;
      expect(vm.isDirty).toBe(false);

      // Click the back button - should not show dialog
      const backButton = wrapper.find('.back-button');
      await backButton.trigger('click');
      await flushPromises();

      // No dialog should be shown because isDirty is false
      expect(vm.showUnsavedChangesDialog).toBe(false);
      expect(router.currentRoute.value.fullPath).toBe('/calendar');
    });
  });

  describe('what counts as unsaved', () => {
    const mountReady = async (path: string, event?: Record<string, unknown>) => {
      if (event) {
        sinon.stub(ModelService, 'getModel').resolves(event);
      }
      const { wrapper } = await mountEditorOnRoute(path, [testCalendar()]);
      await waitForSnapshotReady(wrapper.vm);
      return wrapper;
    };

    /** Clicks Back and reports whether the editor asked first. */
    const asksOnBack = async (wrapper: any): Promise<boolean> => {
      const url = mountedRouter!.currentRoute.value.fullPath;
      await wrapper.find('.back-button').trigger('click');
      await flushPromises();
      const asked = wrapper.vm.showUnsavedChangesDialog;
      expect(mountedRouter!.currentRoute.value.fullPath).toBe(asked ? url : '/calendar');
      return asked;
    };

    const failSave = async (wrapper: any) => {
      sinon.stub(console, 'error');
      mockSaveEvent.mockRejectedValueOnce(new Error('Network Error'));
      await wrapper.find('form').trigger('submit');
      await flushPromises();
      expect(mockSaveEvent).toHaveBeenCalledOnce();
    };

    it('should ask before leaving when only an existing event\'s end time changes', async () => {
      const wrapper = await mountReady('/event/event-1', storedEvent());
      const schedule = (wrapper.vm as any).state.event.schedules[0];

      schedule.eventEndTime = schedule.eventEndTime.plus({ hours: 1 });
      await nextTick();

      expect(await asksOnBack(wrapper)).toBe(true);
    });

    it.each([
      ['new', '/event', undefined, ''],
      ['duplicated', '/event?from=event-1', storedEvent(), 'Stored Event'],
      ['existing', '/event/event-1', storedEvent(), 'Stored Event'],
    ])('should leave an untouched %s event without asking', async (_kind, path, event, name) => {
      const wrapper = await mountReady(path, event);
      expect((wrapper.vm as any).state.event.content('en').name).toBe(name);
      (wrapper.vm as any).checkDirtyState();

      expect(await asksOnBack(wrapper)).toBe(false);
    });

    it('should leave without asking when only an empty language tab was added', async () => {
      const wrapper = await mountReady('/event/event-1', storedEvent());

      wrapper.findComponent(LanguageTabSelector).vm.$emit('add-language');
      await nextTick();
      wrapper.findComponent(LanguagePicker).vm.$emit('select', 'es');
      await nextTick();
      expect((wrapper.vm as any).state.event.getLanguages()).toContain('es');

      expect(await asksOnBack(wrapper)).toBe(false);
    });

    it('should ask before leaving when the selected categories change', async () => {
      const wrapper = await mountReady('/event/event-1', storedEvent());

      wrapper.findComponent(CategorySelector).vm.$emit('categories-changed', ['cat-1']);
      await nextTick();

      expect(await asksOnBack(wrapper)).toBe(true);
    });

    it('should have the browser ask on reload only while there are unsaved changes', async () => {
      const reloadIsWarned = () => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      };
      const wrapper = await mountReady('/event/event-1', storedEvent());
      expect(reloadIsWarned()).toBe(false);

      await wrapper.find('#event-name-en').setValue('Renamed Event');
      expect(reloadIsWarned()).toBe(true);

      await wrapper.find('form').trigger('submit');
      await flushPromises();
      expect(reloadIsWarned()).toBe(false);
    });

    it('should navigate without asking after a change is saved', async () => {
      const wrapper = await mountReady('/event/event-1', storedEvent());
      const vm = wrapper.vm as any;

      await wrapper.find('#event-name-en').setValue('Renamed Event');
      expect(vm.isDirty).toBe(true);

      await wrapper.find('form').trigger('submit');
      await flushPromises();
      expect(mockSaveEvent).toHaveBeenCalledOnce();
      expect(vm.state.err).toBe('');

      expect(vm.showUnsavedChangesDialog).toBe(false);
      expect(mountedRouter!.currentRoute.value.fullPath).toBe('/calendar/testName');
    });

    it('should leave without asking after a failed save that normalized an empty location', async () => {
      const wrapper = await mountReady('/event/event-1', storedEvent());

      await failSave(wrapper);
      expect((wrapper.vm as any).state.event.location).toBeNull();

      expect(await asksOnBack(wrapper)).toBe(false);
    });

    it('should leave without asking after a failed save of an event with an image', async () => {
      const wrapper = await mountReady('/event/event-1', storedEvent({
        media: { id: 'media-1', calendarId: 'testCalendarId', originalFilename: 'poster.png', status: 'approved' },
      }));

      await failSave(wrapper);
      expect((wrapper.vm as any).state.event.mediaId).toBe('media-1');

      expect(await asksOnBack(wrapper)).toBe(false);
    });
  });

  describe('one leave path', () => {
    const START = DateTime.fromISO('2030-06-01T10:00:00', { zone: 'America/Los_Angeles' });

    const currentUrl = () => mountedRouter!.currentRoute.value.fullPath;
    const dialog = () => mountedRoot!.find('.unsaved-changes-confirmation');

    /** Opens the editor with the real dialog and fills in a title, a date and a place. */
    const mountFilled = async (options: MountOptions = {}) => {
      const { wrapper, router } = await mountEditorOnRoute('/event', [testCalendar()], { realDialog: true, ...options });
      const vm = wrapper.vm as any;
      await waitForSnapshotReady(vm);

      await wrapper.find('#event-name-en').setValue('Spring Fair');
      vm.state.event.schedules[0].startDate = START;
      vm.state.event.location = new EventLocation('place-1', 'Town Hall', '1 Main St');
      await nextTick();
      return { wrapper, router };
    };

    const clickButton = async (within: string, label: string) => {
      const button = mountedRoot!.findAll(`${within} button`).find(b => b.text() === label);
      expect(button, `the "${label}" button`).toBeDefined();
      await button!.trigger('click');
      await flushPromises();
    };
    const pressCancel = () => clickButton('.header-actions', enEventEditor.editor.cancel_button);
    const stay = () => clickButton('.unsaved-changes-confirmation', enEventEditor.editor.unsaved_changes_cancel);
    const confirmLeaving = () => clickButton('.unsaved-changes-confirmation', enEventEditor.editor.unsaved_changes_confirm);

    /**
     * Runs an action that moves through browser history and waits for the move.
     * It waits for popstate, not for the navigation, which the guard may hold open.
     */
    const traverse = async (act: () => unknown) => {
      const moved = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
      await act();
      await moved;
      await flushPromises();
    };

    const expectFieldsKept = (wrapper: any) => {
      expect(wrapper.find('#event-name-en').element.value).toBe('Spring Fair');
      expect(wrapper.vm.state.event.schedules[0].startDate.toISO()).toBe(START.toISO());
      expect(wrapper.vm.state.event.location.name).toBe('Town Hall');
    };

    it('should ask before leaving when Cancel is pressed on a new event with a title, a date and a place', async () => {
      await mountFilled();

      await pressCancel();

      expect(dialog().exists()).toBe(true);
      expect(currentUrl()).toBe('/event');
    });

    it.each([
      ['Cancel', pressCancel],
      ['the back arrow', () => mountedRoot!.find('.back-button').trigger('click')],
      ['browser Back', () => mountedRouter!.back()],
    ])('should ask once and honour the answer when leaving by %s', async (_trigger, leave) => {
      const { wrapper, router } = await mountFilled({
        webHistory: true,
        visited: ['/calendar', '/calendar/testName'],
      });

      await traverse(leave);
      expect(dialog().exists()).toBe(true);
      expect(currentUrl()).toBe('/event');

      // vue-router moves forward again to undo the held Back.
      await traverse(stay);
      expect(dialog().exists()).toBe(false);
      expect(currentUrl()).toBe('/event');
      expect(window.location.pathname).toBe('/event');
      expectFieldsKept(wrapper);

      await traverse(leave);
      expect(dialog().exists()).toBe(true);
      await confirmLeaving();
      expect(dialog().exists()).toBe(false);
      expect(currentUrl()).toBe('/calendar/testName');
      expect(window.location.pathname).toBe('/calendar/testName');

      await traverse(() => router.back());
      expect(currentUrl()).toBe('/calendar');
    });

    it('should ask and then go to the calendar when no in-app page is behind the editor', async () => {
      // The tab showed another site's page first; the editor loads on top of it.
      window.history.pushState(null, '', '/');
      const { router } = await mountFilled({ webHistory: true });
      expect(router.options.history.state.back).toBeNull();

      await pressCancel();
      expect(dialog().exists()).toBe(true);
      expect(currentUrl()).toBe('/event');

      await confirmLeaving();
      expect(currentUrl()).toBe('/calendar');
      // Pushed from the editor, not a step back out of the app.
      expect(router.options.history.state.back).toBe('/event');
    });

    it('should ask when only the event to duplicate changes in the URL', async () => {
      const { wrapper, router } = await mountFilled();

      router.push('/event?from=event-1');
      await flushPromises();
      expect(dialog().exists()).toBe(true);
      expect(currentUrl()).toBe('/event');

      await stay();
      expect(currentUrl()).toBe('/event');
      expectFieldsKept(wrapper);
    });

    describe('focus', () => {
      const VISITED = ['/calendar/testName'];
      const cancelButton = () => mountedRoot!.findAll('.header-actions button')
        .find(b => b.text() === enEventEditor.editor.cancel_button)!;
      const modal = () => mountedRoot!.find('dialog[open]');

      const pressEscape = async () => {
        await modal().trigger('keydown', { key: 'Escape' });
        await flushPromises();
      };
      const pressClose = async () => {
        await modal().find('header button').trigger('click');
        await flushPromises();
      };
      const goBack = async () => {
        mountedRouter!.back();
        await flushPromises();
      };
      /** A real click focuses the button; happy-dom's does not. */
      const clickFocused = async (element: HTMLElement) => {
        element.focus();
        element.click();
        await flushPromises();
      };

      const expectHeadingFocused = () => {
        const heading = mountedRoot!.find('h1');
        // A browser needs this to focus a heading; happy-dom focuses any element.
        expect(heading.attributes('tabindex')).toBe('-1');
        expect(document.activeElement).toBe(heading.element);
      };

      const waysToStay = [
        { way: 'Stay', dismiss: stay },
        { way: 'Escape', dismiss: pressEscape },
        { way: 'the close button', dismiss: pressClose },
      ];

      it('should put the autofocus attribute on Stay and label the dialog with its title and message', async () => {
        await mountFilled({ visited: VISITED });

        await clickFocused(cancelButton().element as HTMLElement);

        const initialFocus = modal().findAll('[autofocus]');
        expect(initialFocus.map(el => el.element.tagName)).toEqual(['BUTTON']);
        expect(initialFocus[0].text()).toBe(enEventEditor.editor.unsaved_changes_cancel);
        const title = document.getElementById(modal().attributes('aria-labelledby')!);
        expect(title?.textContent).toBe(enEventEditor.editor.unsaved_changes_title);
        const message = document.getElementById(modal().attributes('aria-describedby')!);
        expect(message?.textContent).toBe(enEventEditor.editor.unsaved_changes_message);
      });

      describe.each(waysToStay)('after $way', ({ dismiss }) => {
        it.each([
          {
            trigger: 'Cancel',
            element: () => cancelButton().element as HTMLElement,
            leave: clickFocused,
          },
          {
            trigger: 'the back arrow',
            element: () => mountedRoot!.find('.back-button').element as HTMLElement,
            leave: clickFocused,
          },
          {
            trigger: 'the field focused before browser Back',
            element: () => mountedRoot!.find('#event-name-en').element as HTMLElement,
            leave: async (element: HTMLElement) => {
              element.focus();
              await goBack();
            },
          },
        ])('should return focus to $trigger', async ({ element, leave }) => {
          const { wrapper } = await mountFilled({ visited: VISITED });
          const trigger = element();
          await leave(trigger);
          expect(modal().exists()).toBe(true);
          // Where the browser puts focus on open; happy-dom ignores autofocus.
          modal().find<HTMLElement>('[autofocus]').element.focus();

          await dismiss();

          expect(modal().exists()).toBe(false);
          expect(currentUrl()).toBe('/event');
          expectFieldsKept(wrapper);
          expect(document.activeElement).toBe(trigger);
        });

        it('should focus the page heading when the trigger has left the page', async () => {
          await mountFilled({ visited: VISITED });
          const trigger = document.body.appendChild(document.createElement('button'));
          trigger.focus();
          await goBack();
          expect(modal().exists()).toBe(true);
          trigger.remove();

          await dismiss();

          expect(modal().exists()).toBe(false);
          expectHeadingFocused();
        });
      });

      it('should focus the page heading after Stay when nothing held focus', async () => {
        await mountFilled({ visited: VISITED });
        (document.activeElement as HTMLElement | null)?.blur();
        await goBack();

        await stay();

        expectHeadingFocused();
      });
    });
  });
});
