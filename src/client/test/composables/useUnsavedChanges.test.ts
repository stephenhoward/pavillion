import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { defineComponent, effectScope, nextTick } from 'vue';
import { flushPromises, mount, VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, onBeforeRouteLeave, RouterView } from 'vue-router';
import { createEventSnapshot, useUnsavedChanges } from '@/client/composables/useUnsavedChanges';
import { CalendarEvent, CalendarEventContent, CalendarEventSchedule } from '@/common/model/events';
import { EventLocation } from '@/common/model/location';
import { DateTime } from 'luxon';
import type { Router } from 'vue-router';
import type { EventSnapshotInput } from '@/client/composables/useUnsavedChanges';

/** Snapshot input for an event, with the editor-only state left at its defaults. */
const snapshotInput = (
  event: CalendarEvent | null,
  selectedCategories: string[] = [],
  mediaId: string | null = null,
): EventSnapshotInput => ({
  event,
  selectedCategories,
  mediaId,
  focalPoint: { x: 0.5, y: 0.5 },
  zoom: 1,
  seriesId: null,
  eventZone: null,
});

/** An event with every toObject() key, content field and schedule field set. */
const populatedEvent = (): Record<string, any> => ({
  id: 'event-1',
  date: '2026-03-15',
  calendarId: 'calendar-1',
  repostStatus: 'manual',
  sourceCalendar: { urlName: 'source', host: 'peer.example', url: 'https://peer.example/source' },
  locationId: 'location-1',
  location: new EventLocation('location-1', 'Test Venue', '123 Main St', 'Springfield', 'IL', '62701', 'USA').toObject(),
  space: { id: 'space-1', placeId: 'location-1', content: { en: { language: 'en', name: 'Room 1', accessibilityInfo: 'Lift' } } },
  spaceId: 'space-1',
  media: {
    id: 'media-1',
    calendarId: 'calendar-1',
    sha256: 'abc',
    originalFilename: 'poster.png',
    mimeType: 'image/png',
    fileSize: 10,
    status: 'approved',
  },
  mediaId: 'media-1',
  mediaFocalPointX: 0.2,
  mediaFocalPointY: 0.3,
  mediaZoom: 1.5,
  eventSourceUrl: 'https://peer.example/events/1',
  externalUrl: 'https://tickets.example',
  urlPrompt: 'tickets',
  status: 'cancelled',
  audience: 'not_open',
  isRecurring: true,
  recurrenceSummary: { key: 'weekly', params: { count: 4 } },
  content: {
    en: {
      language: 'en',
      title: 'Test Event',
      name: 'Test Event',
      description: 'Test Description',
      accessibilityInfo: 'Step-free',
      imageAlt: 'A poster',
    },
  },
  schedules: [{
    id: 'schedule-1',
    start: '2026-03-15T10:00:00.000-04:00',
    end: '2026-06-15T12:00:00.000-04:00',
    eventEndTime: '2026-03-15T12:00:00.000-04:00',
    timezone: 'America/New_York',
    frequency: 'weekly',
    interval: 2,
    count: 4,
    byDay: ['SU'],
    isException: false,
    hideFromPublic: true,
  }],
  categories: [{ id: 'cat-1', calendarId: 'calendar-1', eventCount: 1, content: { en: { language: 'en', name: 'Music' } } }],
  series: { id: 'series-1', calendarId: 'calendar-1', urlName: 'series', content: { en: { language: 'en', name: 'Series' } } },
});

const populatedInput = (event: Record<string, any> = populatedEvent()): EventSnapshotInput => ({
  event: CalendarEvent.fromObject(event),
  selectedCategories: ['cat-1'],
  mediaId: 'media-1',
  focalPoint: { x: 0.2, y: 0.3 },
  zoom: 1.5,
  seriesId: 'series-1',
  eventZone: 'America/New_York',
});

/** Another value for a key whose values are constrained. */
const OTHER_VALUES: Record<string, unknown> = {
  repostStatus: 'auto',
  urlPrompt: 'rsvp',
  audience: 'open',
  start: '2026-03-15T11:00:00.000-04:00',
  end: '2026-06-22T12:00:00.000-04:00',
  eventEndTime: '2026-03-15T13:00:00.000-04:00',
  timezone: 'America/Chicago',
  frequency: 'daily',
  focalPoint: { x: 0.9, y: 0.3 },
};

const otherValue = (key: string, value: unknown): unknown => {
  if (key in OTHER_VALUES) return OTHER_VALUES[key];
  if (typeof value === 'boolean') return !value;
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'string') return `${value}-changed`;
  return Array.isArray(value) ? [] : null;
};

// Keys whose change is not an unsaved change of their own:
const EXCLUDED_EVENT_KEYS = [
  'spaceId', // derived from space.id; fromObject ignores it
  'mediaId', // Save overwrites it with the input's mediaId, which has its own case
  'status', // saved at once by EventStatusControl; has its own test
];
const EXCLUDED_CONTENT_KEYS = [
  'title', // mirror of name; fromObject reads name first
  'language', // fromObject takes it from the content map's key
];

const keysExcept = (obj: object, excluded: string[] = []) =>
  Object.keys(obj).filter(key => !excluded.includes(key));

describe('useUnsavedChanges', () => {
  const sandbox = sinon.createSandbox();
  let composable: ReturnType<typeof useUnsavedChanges>;
  let mockEvent: CalendarEvent;
  let mockRouter: Router;

  beforeEach(() => {
    composable = useUnsavedChanges();

    // Create a test event with content
    mockEvent = new CalendarEvent('event-1', 'calendar-1');
    const content = new CalendarEventContent('en', 'Test Event', 'Test Description');
    mockEvent.addContent(content);

    // Add a schedule
    const schedule = new CalendarEventSchedule(
      'schedule-1',
      DateTime.fromISO('2026-03-15T10:00:00'),
      DateTime.fromISO('2026-03-15T12:00:00'),
    );
    mockEvent.addSchedule(schedule);

    // Add a location
    mockEvent.location = new EventLocation(
      'location-1',
      'Test Venue',
      '123 Main St',
      'Springfield',
      'IL',
      '62701',
      'USA',
    );

    // Create mock router with basic methods
    mockRouter = {
      back: sandbox.stub(),
      push: sandbox.stub(),
    } as unknown as Router;

    // Mock window.history.length
    Object.defineProperty(window, 'history', {
      value: { length: 2 },
      writable: true,
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('initialization', () => {
    it('should initialize with default state', () => {
      expect(composable.isDirty.value).toBe(false);
      expect(composable.snapshotReady.value).toBe(false);
      expect(composable.showUnsavedChangesDialog.value).toBe(false);
    });
  });

  describe('snapshot creation', () => {
    it('should create snapshot with event content', async () => {
      const selectedCategories = ['cat-1', 'cat-2'];
      const mediaId = 'media-1';

      await composable.initializeSnapshot(snapshotInput(mockEvent, selectedCategories, mediaId));

      // Wait for nextTick cycles
      await nextTick();
      await nextTick();

      expect(composable.snapshotReady.value).toBe(true);
    });

    it('should serialize event data correctly', async () => {
      const selectedCategories = ['cat-1', 'cat-2'];
      const mediaId = 'media-1';

      await composable.initializeSnapshot(snapshotInput(mockEvent, selectedCategories, mediaId));
      await nextTick();
      await nextTick();

      // Trigger dirty check to ensure snapshot was created
      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, selectedCategories, mediaId));
      expect(isDirty).toBe(false); // Should not be dirty immediately after snapshot
    });

    it('should handle event with multiple language content', async () => {
      const spanishContent = new CalendarEventContent('es', 'Evento de Prueba', 'Descripción de Prueba');
      mockEvent.addContent(spanishContent);

      await composable.initializeSnapshot(snapshotInput(mockEvent, [], null));
      await nextTick();
      await nextTick();

      // Change content
      mockEvent.content('en').name = 'Changed Event';

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, [], null));
      expect(isDirty).toBe(true);
    });

    it('should include location data in snapshot', async () => {
      await composable.initializeSnapshot(snapshotInput(mockEvent, [], null));
      await nextTick();
      await nextTick();

      // Change location
      mockEvent.location!.name = 'New Venue';

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, [], null));
      expect(isDirty).toBe(true);
    });

    it('should include schedules in snapshot', async () => {
      await composable.initializeSnapshot(snapshotInput(mockEvent, [], null));
      await nextTick();
      await nextTick();

      // Change schedule
      mockEvent.schedules[0].eventEndTime = DateTime.fromISO('2026-03-15T13:00:00');

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, [], null));
      expect(isDirty).toBe(true);
    });

    it('should include audience in snapshot', async () => {
      await composable.initializeSnapshot(snapshotInput(mockEvent, [], null));

      mockEvent.audience = 'not_open';
      expect(composable.checkDirtyState(snapshotInput(mockEvent, [], null))).toBe(true);

      mockEvent.audience = 'open';
      expect(composable.checkDirtyState(snapshotInput(mockEvent, [], null))).toBe(false);
    });

    it('should include categories in snapshot (sorted)', async () => {
      const selectedCategories = ['cat-3', 'cat-1', 'cat-2'];

      await composable.initializeSnapshot(snapshotInput(mockEvent, selectedCategories, null));
      await nextTick();
      await nextTick();

      // Categories should be sorted in snapshot, so changing order shouldn't trigger dirty
      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1', 'cat-2', 'cat-3'], null));
      expect(isDirty).toBe(false);
    });

    it('should include mediaId in snapshot', async () => {
      const mediaId = 'media-1';

      await composable.initializeSnapshot(snapshotInput(mockEvent, [], mediaId));
      await nextTick();
      await nextTick();

      // Change media
      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, [], 'media-2'));
      expect(isDirty).toBe(true);
    });

    it('should handle null event gracefully', async () => {
      await composable.initializeSnapshot(snapshotInput(null, [], null));
      await nextTick();
      await nextTick();

      expect(composable.snapshotReady.value).toBe(true);
    });

    it('should handle event without location', async () => {
      mockEvent.location = null;

      await composable.initializeSnapshot(snapshotInput(mockEvent, [], null));
      await nextTick();
      await nextTick();

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, [], null));
      expect(isDirty).toBe(false);
    });
  });

  describe('snapshot coverage', () => {
    const serialized = CalendarEvent.fromObject(populatedEvent()).toObject();
    const baseline = createEventSnapshot(populatedInput());

    it('should start from a fixture with every key set', () => {
      const groups = {
        event: serialized,
        content: serialized.content.en,
        schedule: serialized.schedules[0],
        input: populatedInput(),
      };
      for (const [group, values] of Object.entries(groups)) {
        for (const [key, value] of Object.entries(values)) {
          const label = `${group}.${key}`;
          expect(value, label).not.toBeUndefined();
          expect(value, label).not.toBeNull();
          expect(value, label).not.toBe('');
          expect(value, label).not.toEqual([]);
          expect(value, label).not.toEqual({});
        }
      }
    });

    it('should equal the snapshot of a serialized copy', () => {
      const input = populatedInput();
      const copy = CalendarEvent.fromObject(input.event!.toObject());

      expect(createEventSnapshot({ ...input, event: copy })).toBe(baseline);
    });

    it('should not change when an empty language is added', () => {
      const input = populatedInput();
      input.event!.content('es');

      expect(createEventSnapshot(input)).toBe(baseline);
    });

    it('should change when a language with content is removed', () => {
      const input = populatedInput();
      input.event!.dropContent('en');

      expect(createEventSnapshot(input)).not.toBe(baseline);
    });

    it('should not change with the status, which its own control saves at once', () => {
      expect(createEventSnapshot(populatedInput({ ...populatedEvent(), status: 'scheduled' }))).toBe(baseline);
    });

    it('should ignore exclusion schedules', () => {
      const event = populatedEvent();
      event.schedules.push({ ...event.schedules[0], id: 'schedule-2', isException: true });

      expect(createEventSnapshot(populatedInput(event))).toBe(baseline);
    });

    it('should treat an emptied external link as no link', () => {
      const withoutLink = { ...populatedEvent(), externalUrl: null, urlPrompt: null };
      const emptiedLink = { ...populatedEvent(), externalUrl: '' };

      expect(createEventSnapshot(populatedInput(emptiedLink)))
        .toBe(createEventSnapshot(populatedInput(withoutLink)));
    });

    it('should leave the event it serializes as it is', () => {
      const input = snapshotInput(new CalendarEvent('event-1', 'calendar-1'));
      const location = new EventLocation();
      input.event!.location = location;

      createEventSnapshot(input);

      expect(input.event!.location).toBe(location);
    });

    it.each(keysExcept(serialized, EXCLUDED_EVENT_KEYS))('should change with the event\'s %s', (key) => {
      const event = populatedEvent();
      event[key] = otherValue(key, event[key]);

      expect(createEventSnapshot(populatedInput(event))).not.toBe(baseline);
    });

    it.each(keysExcept(serialized.content.en, EXCLUDED_CONTENT_KEYS))('should change with the content\'s %s', (key) => {
      const event = populatedEvent();
      event.content.en[key] = otherValue(key, event.content.en[key]);

      expect(createEventSnapshot(populatedInput(event))).not.toBe(baseline);
    });

    it.each(keysExcept(serialized.schedules[0]))('should change with the schedule\'s %s', (key) => {
      const event = populatedEvent();
      event.schedules[0][key] = otherValue(key, event.schedules[0][key]);

      expect(createEventSnapshot(populatedInput(event))).not.toBe(baseline);
    });

    it.each(keysExcept(populatedInput()))('should change with the input\'s %s', (key) => {
      const input = populatedInput();
      const changed = { ...input, [key]: otherValue(key, input[key as keyof EventSnapshotInput]) };

      expect(createEventSnapshot(changed as EventSnapshotInput)).not.toBe(baseline);
    });
  });

  describe('dirty state detection', () => {
    beforeEach(async () => {
      await composable.initializeSnapshot(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      await nextTick();
      await nextTick();
      await nextTick();
    });

    it('should detect changes to event name', () => {
      mockEvent.content('en').name = 'Changed Event Name';

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      expect(isDirty).toBe(true);
    });

    it('should detect changes to event description', () => {
      mockEvent.content('en').description = 'Changed Description';

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      expect(isDirty).toBe(true);
    });

    it('should detect changes to categories', () => {
      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1', 'cat-2'], 'media-1'));
      expect(isDirty).toBe(true);
    });

    it('should detect changes to mediaId', () => {
      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-2'));
      expect(isDirty).toBe(true);
    });

    it('should detect removal of mediaId', () => {
      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], null));
      expect(isDirty).toBe(true);
    });

    it('should detect changes to location name', () => {
      mockEvent.location!.name = 'New Venue Name';

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      expect(isDirty).toBe(true);
    });

    it('should detect changes to location address', () => {
      mockEvent.location!.address = '456 Oak Ave';

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      expect(isDirty).toBe(true);
    });

    it('should detect changes to schedule dates', () => {
      mockEvent.schedules[0].startDate = DateTime.fromISO('2026-03-16T10:00:00');

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      expect(isDirty).toBe(true);
    });

    it('should not be dirty when nothing changes', () => {
      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      expect(isDirty).toBe(false);
    });

    it('should return false when snapshot not ready', async () => {
      const freshComposable = useUnsavedChanges();

      const isDirty = freshComposable.checkDirtyState(snapshotInput(mockEvent, [], null));
      expect(isDirty).toBe(false);
    });

    it('should return false when event is null', () => {
      const isDirty = composable.checkDirtyState(snapshotInput(null, [], null));
      expect(isDirty).toBe(false);
    });
  });

  describe('navigation guard behavior', () => {
    let router: Router;
    let wrapper: VueWrapper;

    const GuardedPage = defineComponent({
      setup() {
        onBeforeRouteLeave((to, from) => composable.setupNavigationGuard(to, from));
      },
      template: '<div>Guarded</div>',
    });
    const PlainPage = defineComponent({ template: '<div>Plain</div>' });

    const currentUrl = () => router.currentRoute.value.fullPath;

    // Start on the guarded page, with two entries behind it in history.
    beforeEach(async () => {
      router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: '/first', component: PlainPage },
          { path: '/second', component: PlainPage },
          { path: '/guarded', component: GuardedPage },
          { path: '/away', component: PlainPage },
          { path: '/elsewhere', component: PlainPage },
        ],
      });
      await router.push('/first');
      await router.push('/second');
      await router.push('/guarded');
      wrapper = mount(RouterView, { global: { plugins: [router] } });
      await flushPromises();
    });

    afterEach(() => {
      wrapper.unmount();
    });

    it('should navigate without a dialog when not dirty', async () => {
      await router.push('/away');

      expect(currentUrl()).toBe('/away');
      expect(composable.showUnsavedChangesDialog.value).toBe(false);
    });

    it('should show the dialog and hold the navigation when dirty', async () => {
      composable.isDirty.value = true;

      router.push('/away');
      await flushPromises();

      expect(composable.showUnsavedChangesDialog.value).toBe(true);
      expect(currentUrl()).toBe('/guarded');
    });

    it('should complete the navigation without a second prompt on confirmLeave', async () => {
      composable.isDirty.value = true;
      router.push('/away');
      await flushPromises();

      composable.confirmLeave();
      await flushPromises();

      expect(currentUrl()).toBe('/away');
      expect(composable.showUnsavedChangesDialog.value).toBe(false);

      // A push stays a push: the guarded page is still the entry behind.
      router.back();
      await flushPromises();
      expect(currentUrl()).toBe('/guarded');
    });

    it('should keep a replace a replace on confirmLeave', async () => {
      composable.isDirty.value = true;
      router.replace('/away');
      await flushPromises();

      composable.confirmLeave();
      await flushPromises();
      expect(currentUrl()).toBe('/away');

      router.back();
      await flushPromises();
      expect(currentUrl()).toBe('/second');
    });

    it('should stay on the page and stay dirty on cancelLeave', async () => {
      composable.isDirty.value = true;
      router.push('/away');
      await flushPromises();

      composable.cancelLeave();
      await flushPromises();

      expect(currentUrl()).toBe('/guarded');
      expect(composable.isDirty.value).toBe(true);
      expect(composable.showUnsavedChangesDialog.value).toBe(false);
    });

    it('should prompt again for a navigation after cancelLeave', async () => {
      composable.isDirty.value = true;
      router.push('/away');
      await flushPromises();
      composable.cancelLeave();
      await flushPromises();

      router.push('/away');
      await flushPromises();
      expect(composable.showUnsavedChangesDialog.value).toBe(true);

      composable.confirmLeave();
      await flushPromises();
      expect(currentUrl()).toBe('/away');
    });

    it('should complete Back as a traversal on confirmLeave', async () => {
      composable.isDirty.value = true;
      router.back();
      await flushPromises();
      expect(composable.showUnsavedChangesDialog.value).toBe(true);
      expect(currentUrl()).toBe('/guarded');

      composable.confirmLeave();
      await flushPromises();
      expect(currentUrl()).toBe('/second');

      router.back();
      await flushPromises();
      expect(currentUrl()).toBe('/first');
    });

    it('should restore the history position when Back is cancelled', async () => {
      composable.isDirty.value = true;
      router.back();
      await flushPromises();

      composable.cancelLeave();
      await flushPromises();
      expect(currentUrl()).toBe('/guarded');

      composable.isDirty.value = false;
      router.back();
      await flushPromises();
      expect(currentUrl()).toBe('/second');
    });

    it('should let navigation through once the page has unmounted', async () => {
      const scope = effectScope();
      const page = scope.run(() => useUnsavedChanges())!;
      const route = router.currentRoute.value;
      page.isDirty.value = true;
      const pending = page.setupNavigationGuard(route, route);

      scope.stop();

      await expect(pending).resolves.toBe(true);
      expect(page.setupNavigationGuard(route, route)).toBe(true);
    });

    it('should complete the newer navigation when one arrives while the dialog is open', async () => {
      composable.isDirty.value = true;
      router.push('/away');
      await flushPromises();
      router.push('/elsewhere');
      await flushPromises();
      expect(composable.showUnsavedChangesDialog.value).toBe(true);
      expect(currentUrl()).toBe('/guarded');

      composable.confirmLeave();
      await flushPromises();

      expect(currentUrl()).toBe('/elsewhere');
    });

    it('should go back without a second prompt when handleBack is confirmed', async () => {
      composable.isDirty.value = true;
      composable.handleBack(router);
      expect(composable.showUnsavedChangesDialog.value).toBe(true);

      composable.confirmLeave();
      await flushPromises();

      expect(currentUrl()).toBe('/second');
      expect(composable.showUnsavedChangesDialog.value).toBe(false);
    });

    it('should block other navigations while the handleBack dialog is open', async () => {
      composable.isDirty.value = true;
      composable.handleBack(router);

      await router.push('/away');

      expect(currentUrl()).toBe('/guarded');
      expect(composable.showUnsavedChangesDialog.value).toBe(true);

      composable.confirmLeave();
      await flushPromises();
      expect(currentUrl()).toBe('/second');
    });
  });

  describe('confirmation dialog state management', () => {
    it('should show dialog when navigating with unsaved changes', () => {
      composable.isDirty.value = true;

      composable.handleBack(mockRouter);

      expect(composable.showUnsavedChangesDialog.value).toBe(true);
    });

    it('should hide dialog on confirmLeave', () => {
      composable.showUnsavedChangesDialog.value = true;

      composable.confirmLeave();

      expect(composable.showUnsavedChangesDialog.value).toBe(false);
    });

    it('should hide dialog on cancelLeave', () => {
      composable.showUnsavedChangesDialog.value = true;

      composable.cancelLeave();

      expect(composable.showUnsavedChangesDialog.value).toBe(false);
    });
  });

  describe('leave confirmation and cancellation', () => {
    it('should reset dirty state on confirmLeave', () => {
      composable.isDirty.value = true;

      composable.confirmLeave();

      expect(composable.isDirty.value).toBe(false);
    });

    it('should execute pending navigation on confirmLeave', () => {
      composable.isDirty.value = true;
      composable.showUnsavedChangesDialog.value = true;

      // Manually set pending navigation
      composable.handleBack(mockRouter);
      expect(composable.showUnsavedChangesDialog.value).toBe(true);

      composable.confirmLeave();

      sinon.assert.calledOnce(mockRouter.back as sinon.SinonStub);
    });

    it('should clear pending navigation on confirmLeave', () => {
      composable.isDirty.value = true;
      composable.handleBack(mockRouter);

      composable.confirmLeave();

      // Confirming again should not execute navigation
      sandbox.resetHistory();
      composable.confirmLeave();
      sinon.assert.notCalled(mockRouter.back as sinon.SinonStub);
    });

    it('should clear pending navigation on cancelLeave', () => {
      composable.isDirty.value = true;
      composable.handleBack(mockRouter);

      composable.cancelLeave();

      // After cancel, confirming should not execute original navigation
      sandbox.resetHistory();
      composable.confirmLeave();
      sinon.assert.notCalled(mockRouter.back as sinon.SinonStub);
    });

    it('should maintain dirty state on cancelLeave', () => {
      composable.isDirty.value = true;

      composable.cancelLeave();

      expect(composable.isDirty.value).toBe(true);
    });
  });

  describe('snapshot reset after save', () => {
    beforeEach(async () => {
      await composable.initializeSnapshot(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      await nextTick();
      await nextTick();
      await nextTick();
    });

    it('should update snapshot to current state on resetSnapshot', () => {
      // Make changes
      mockEvent.content('en').name = 'Changed Name';
      composable.isDirty.value = true;

      // Reset snapshot
      composable.resetSnapshot(snapshotInput(mockEvent, ['cat-1'], 'media-1'));

      // Should no longer be dirty
      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      expect(isDirty).toBe(false);
    });

    it('should reset dirty flag on resetSnapshot', () => {
      composable.isDirty.value = true;

      composable.resetSnapshot(snapshotInput(mockEvent, ['cat-1'], 'media-1'));

      expect(composable.isDirty.value).toBe(false);
    });

    it('should allow new dirty detection after reset', () => {
      // Reset to current state
      composable.resetSnapshot(snapshotInput(mockEvent, ['cat-1'], 'media-1'));

      // Make new changes
      mockEvent.content('en').name = 'New Change';

      const isDirty = composable.checkDirtyState(snapshotInput(mockEvent, ['cat-1'], 'media-1'));
      expect(isDirty).toBe(true);
    });
  });

  describe('handleBack navigation', () => {
    it('should navigate back when not dirty', () => {
      composable.handleBack(mockRouter);

      sinon.assert.calledOnce(mockRouter.back as sinon.SinonStub);
      expect(composable.showUnsavedChangesDialog.value).toBe(false);
    });

    it('should show dialog when dirty', () => {
      composable.isDirty.value = true;

      composable.handleBack(mockRouter);

      expect(composable.showUnsavedChangesDialog.value).toBe(true);
      sinon.assert.notCalled(mockRouter.back as sinon.SinonStub);
    });

    it('should navigate to calendars when history length is 1', () => {
      Object.defineProperty(window, 'history', {
        value: { length: 1 },
        writable: true,
      });

      composable.handleBack(mockRouter);

      sinon.assert.calledOnceWithExactly(mockRouter.push as sinon.SinonStub, { name: 'calendars' });
      sinon.assert.notCalled(mockRouter.back as sinon.SinonStub);
    });

    it('should store correct navigation callback for history.length > 1', () => {
      composable.isDirty.value = true;

      composable.handleBack(mockRouter);
      composable.confirmLeave();

      sinon.assert.calledOnce(mockRouter.back as sinon.SinonStub);
    });

    it('should store correct navigation callback for history.length = 1', () => {
      Object.defineProperty(window, 'history', {
        value: { length: 1 },
        writable: true,
      });

      composable.isDirty.value = true;

      composable.handleBack(mockRouter);
      composable.confirmLeave();

      sinon.assert.calledOnceWithExactly(mockRouter.push as sinon.SinonStub, { name: 'calendars' });
    });
  });
});
