import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';
import { createPinia, setActivePinia, Pinia } from 'pinia';
import { nextTick } from 'vue';
import { flushPromises } from '@vue/test-utils';
import sinon from 'sinon';

import { Calendar } from '@/common/model/calendar';
import { mountComponent } from '@/client/test/lib/vue';
import EditEvent from '@/client/components/logged_in/calendar/edit_event.vue';
import CategorySelector from '@/client/components/logged_in/calendar/category-selector.vue';
import LanguagePicker from '@/client/components/common/language-picker.vue';
import LanguageTabSelector from '@/client/components/common/language-tab-selector.vue';
import CalendarService from '@/client/service/calendar';
import ModelService from '@/client/service/models';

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

const mountEditorOnRoute = async (routePath: string, calendars: Calendar[] = []) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: routes,
  });

  // Navigate to the specified route first
  await router.push(routePath);
  await router.isReady();

  // Stub loadCalendars
  sinon.stub(CalendarService.prototype, 'loadCalendars').resolves(calendars);

  const pinia = createPinia();
  setActivePinia(pinia);

  const wrapper = mountComponent(EditEvent, router, {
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
      ModalLayout: true,
    },
  });

  // Wait for async initialization
  await flushPromises();
  await nextTick();
  await nextTick();
  await nextTick(); // Extra wait for snapshot initialization in onBeforeMount
  await nextTick();
  await nextTick();

  return {
    wrapper,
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
  let currentWrapper: any = null;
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
    if (currentWrapper) {
      currentWrapper.unmount();
      currentWrapper = null;
      await nextTick();
    }
  });

  describe('isDirty flag detection', () => {
    it('isDirty should be false on initial load', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);
      currentWrapper = wrapper;

      // The component should expose isDirty
      const vm = wrapper.vm as any;
      expect(vm.isDirty).toBe(false);
    });

    it('isDirty should become true when event name changes via vm', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);
      currentWrapper = wrapper;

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
      currentWrapper = wrapper;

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
      currentWrapper = wrapper;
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
      currentWrapper = wrapper;

      const vm = wrapper.vm as any;
      expect(vm.showUnsavedChangesDialog).toBe(false);
    });

    it('should set showUnsavedChangesDialog to true when isDirty and trying to leave', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper} = await mountEditorOnRoute('/event', [calendar]);
      currentWrapper = wrapper;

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
      await nextTick();

      expect(vm.showUnsavedChangesDialog).toBe(true);
    });

    it('confirmLeave should close dialog and reset isDirty', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);
      currentWrapper = wrapper;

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

      // In real usage, navigation would occur here and component would unmount
      // Unmount to simulate post-navigation state
      wrapper.unmount();
      currentWrapper = null;
    });

    it('cancelLeave should close dialog but keep isDirty true', async () => {
      const calendar = new Calendar('testCalendarId', 'testName');
      calendar.addContent({ language: 'en', name: 'Test Calendar', description: '' });

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);
      currentWrapper = wrapper;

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

      const { wrapper } = await mountEditorOnRoute('/event', [calendar]);
      currentWrapper = wrapper;

      const vm = wrapper.vm as any;
      expect(vm.isDirty).toBe(false);

      // Click the back button - should not show dialog
      const backButton = wrapper.find('.back-button');
      await backButton.trigger('click');
      await nextTick();

      // No dialog should be shown because isDirty is false
      expect(vm.showUnsavedChangesDialog).toBe(false);
    });
  });

  describe('what counts as unsaved', () => {
    const mountReady = async (path: string, event?: Record<string, unknown>) => {
      if (event) {
        sinon.stub(ModelService, 'getModel').resolves(event);
      }
      const { wrapper } = await mountEditorOnRoute(path, [testCalendar()]);
      currentWrapper = wrapper;
      await waitForSnapshotReady(wrapper.vm);
      return wrapper;
    };

    /** Clicks Back and reports whether the editor asked first. */
    const asksOnBack = async (wrapper: any): Promise<boolean> => {
      await wrapper.find('.back-button').trigger('click');
      await nextTick();
      return wrapper.vm.showUnsavedChangesDialog;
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

    it('should leave without asking after a change is saved', async () => {
      const wrapper = await mountReady('/event/event-1', storedEvent());
      const vm = wrapper.vm as any;

      await wrapper.find('#event-name-en').setValue('Renamed Event');
      expect(vm.isDirty).toBe(true);

      await wrapper.find('form').trigger('submit');
      await flushPromises();
      expect(mockSaveEvent).toHaveBeenCalledOnce();
      expect(vm.state.err).toBe('');

      expect(vm.isDirty).toBe(false);
      expect(await asksOnBack(wrapper)).toBe(false);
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
});
