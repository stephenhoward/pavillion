import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { DateTime } from 'luxon';
import i18next from 'i18next';
import { createPinia, setActivePinia } from 'pinia';
import { normalizeEventForSave, useEventEditor } from '@/client/composables/useEventEditor';
import { CalendarEvent, CalendarEventSchedule, EVENT_AUDIENCE_VALUES, EventFrequency } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';
import { EventCategory } from '@/common/model/event_category';
import { EventLocation } from '@/common/model/location';
import CalendarService from '@/client/service/calendar';
import EventService from '@/client/service/event';
import CategoryService from '@/client/service/category';
import ModelService from '@/client/service/models';
import { MAX_COUNT, MAX_COUNTED_STEPS, MAX_INTERVAL, MAX_SCHEDULES_PER_EVENT } from '@/server/calendar/service/schedule_limits';
import enEventEditor from '@/client/locales/en/event_editor.json';
import esEventEditor from '@/client/locales/es/event_editor.json';
import frEventEditor from '@/client/locales/fr/event_editor.json';

// Create mock instances
const mockRoute = {
  params: {},
  query: {},
};

const mockRouter = {
  push: vi.fn(),
};

const mockCalendarStore = {
  selectedCalendar: null,
  setSelectedCalendar: vi.fn(),
};

const mockStripEventForDuplication = vi.fn((event) => {
  const stripped = new CalendarEvent('', event.calendarId);
  stripped.content('en').name = event.content('en').name;
  if (event.categories) {
    stripped.categories = event.categories;
  }
  if (event.mediaId) {
    stripped.mediaId = event.mediaId;
  }
  return stripped;
});

const mockToast = {
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
};

// Mock modules
vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => mockRouter,
}));

vi.mock('@/client/stores/calendarStore', () => ({
  useCalendarStore: () => mockCalendarStore,
}));

vi.mock('@/client/composables/useEventDuplication', () => ({
  useEventDuplication: () => ({
    stripEventForDuplication: mockStripEventForDuplication,
  }),
}));

vi.mock('@/client/composables/useToast', () => ({
  useToast: () => mockToast,
}));

describe('useEventEditor', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();

    // Set up Pinia for services that use stores
    setActivePinia(createPinia());

    // Reset mocks
    mockRoute.params = {};
    mockRoute.query = {};
    mockRouter.push.mockClear();
    mockCalendarStore.selectedCalendar = null;
    mockCalendarStore.setSelectedCalendar.mockClear();
    mockStripEventForDuplication.mockClear();
    mockToast.success.mockClear();
    mockToast.error.mockClear();
    mockToast.warning.mockClear();
    mockToast.info.mockClear();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('Initialization and Default State', () => {
    it('should initialize with correct default state', () => {
      const { state } = useEventEditor();

      expect(state.isLoading).toBe(true);
      expect(state.err).toBe('');
      expect(state.event).toBeNull();
      expect(state.calendar).toBeNull();
      expect(state.availableCalendars).toEqual([]);
      expect(state.mode).toBe('create');
      expect(state.isDuplicationMode).toBe(false);
    });

    it('should initialize selectedCategories as empty array', () => {
      const { selectedCategories } = useEventEditor();

      expect(selectedCategories.value).toEqual([]);
    });

    it('should initialize mediaId as null', () => {
      const { mediaId } = useEventEditor();

      expect(mediaId.value).toBeNull();
    });
  });

  describe('Mode Determination', () => {
    it('should determine edit mode from route params', async () => {
      mockRoute.params.eventId = 'event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const event = new CalendarEvent('event-123', 'cal-1');
      event.content('en').name = 'Test Event';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(state.mode).toBe('edit');
      expect(state.isDuplicationMode).toBe(false);
    });

    it('should determine duplicate mode from query params', async () => {
      mockRoute.query.from = 'source-event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const sourceEvent = new CalendarEvent('source-event-123', 'cal-1');
      sourceEvent.content('en').name = 'Source Event';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(sourceEvent.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.mode).toBe('duplicate');
      expect(state.isDuplicationMode).toBe(true);
    });

    it('should default to create mode when no params', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.mode).toBe('create');
      expect(state.isDuplicationMode).toBe(false);
    });

    it('should prioritize eventId over from query param', async () => {
      mockRoute.params.eventId = 'event-123';
      mockRoute.query.from = 'source-event-456';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const event = new CalendarEvent('event-123', 'cal-1');
      event.content('en').name = 'Test Event';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(state.mode).toBe('edit');
    });
  });

  describe('Event Initialization - Create Mode', () => {
    it('should initialize new event with single calendar', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.event).not.toBeNull();
      expect(state.event?.calendarId).toBe('cal-1');
      expect(state.event?.id).toBe('');
      expect(state.event?.location).toBeDefined();
      expect(state.event?.schedules).toHaveLength(1);
    });

    it('should use preselected calendar from store', async () => {
      const calendar1 = new Calendar('cal-1', 'calendar-1');
      const calendar2 = new Calendar('cal-2', 'calendar-2');
      mockCalendarStore.selectedCalendar = calendar2;

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar1, calendar2]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.event?.calendarId).toBe('cal-2');
    });

    it('should use first calendar when multiple available and no preselection', async () => {
      const calendar1 = new Calendar('cal-1', 'calendar-1');
      const calendar2 = new Calendar('cal-2', 'calendar-2');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar1, calendar2]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.event?.calendarId).toBe('cal-1');
    });

    it('should pre-populate default language content', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, initializeEvent } = useEventEditor('fr');

      await initializeEvent();

      expect(state.event?.content('fr')).toBeDefined();
    });

    it.each(EVENT_AUDIENCE_VALUES)('should start a new event on the calendar default audience %s', async (audience) => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      calendar.defaultEventAudience = audience;

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.event?.audience).toBe(audience);
    });

    it('should keep the audience when the calendar changes later, and save it', async () => {
      const calendar1 = new Calendar('cal-1', 'calendar-1');
      calendar1.defaultEventAudience = 'not_open';
      const calendar2 = new Calendar('cal-2', 'calendar-2');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar1, calendar2]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent').resolves(new CalendarEvent('event-123', 'cal-2'));

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();
      state.event!.calendarId = 'cal-2';
      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      await saveEvent((key: string) => key);

      expect(saveStub.firstCall.args[0].calendarId).toBe('cal-2');
      expect(saveStub.firstCall.args[0].audience).toBe('not_open');
    });

    it('should redirect to calendars when no calendars available', async () => {
      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([]);

      const { initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(mockRouter.push).toHaveBeenCalledWith({ name: 'calendars' });
    });
  });

  describe('Event Initialization - Edit Mode', () => {
    it('should load existing event in edit mode', async () => {
      mockRoute.params.eventId = 'event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const event = new CalendarEvent('event-123', 'cal-1');
      event.content('en').name = 'Test Event';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(state.event).not.toBeNull();
      expect(state.event?.id).toBe('event-123');
      expect(state.event?.content('en').name).toBe('Test Event');
    });

    it.each(EVENT_AUDIENCE_VALUES)('should keep the stored audience %s whatever the calendar default', async (audience) => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      calendar.defaultEventAudience = audience === 'open' ? 'not_open' : 'open';
      const event = new CalendarEvent('event-123', 'cal-1');
      event.audience = audience;

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(state.event?.audience).toBe(audience);
    });

    it('should load event categories in edit mode', async () => {
      mockRoute.params.eventId = 'event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const event = new CalendarEvent('event-123', 'cal-1');
      const category1 = new EventCategory('cat-1', 'cal-1');
      const category2 = new EventCategory('cat-2', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([category1, category2]);

      const { selectedCategories, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(selectedCategories.value).toEqual(['cat-1', 'cat-2']);
    });

    it('should handle category loading errors gracefully', async () => {
      mockRoute.params.eventId = 'event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const event = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').rejects(new Error('Category API error'));

      const { selectedCategories, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(selectedCategories.value).toEqual([]);
      // Should not throw error
    });

    it('should redirect to calendars when event not found', async () => {
      mockRoute.params.eventId = 'nonexistent';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([new Calendar('cal-1', 'test')]);
      sandbox.stub(ModelService, 'getModel').resolves(null);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent('nonexistent');

      // The composable stores a translation key; edit_event.vue resolves it
      expect(state.err).toBe('error_event_not_found');
      expect(mockRouter.push).toHaveBeenCalledWith({ name: 'calendars' });
    });
  });

  describe('Event Initialization - Duplicate Mode', () => {
    it('should duplicate event and strip IDs', async () => {
      mockRoute.query.from = 'source-event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const sourceEvent = new CalendarEvent('source-event-123', 'cal-1');
      sourceEvent.content('en').name = 'Source Event';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(sourceEvent.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(mockStripEventForDuplication).toHaveBeenCalled();
      expect(state.event?.id).toBe('');
      expect(state.event?.content('en').name).toBe('Source Event');
    });

    it('should preserve categories in duplicate mode via getEventCategories', async () => {
      mockRoute.query.from = 'source-event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const sourceEvent = new CalendarEvent('source-event-123', 'cal-1');
      const category1 = new EventCategory('cat-1', 'cal-1');
      const category2 = new EventCategory('cat-2', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(sourceEvent.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([category1, category2]);

      const { selectedCategories, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(selectedCategories.value).toEqual(['cat-1', 'cat-2']);
    });

    it('should fall back to sourceEvent.categories when getEventCategories fails in duplicate mode', async () => {
      mockRoute.query.from = 'source-event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const sourceEvent = new CalendarEvent('source-event-123', 'cal-1');
      sourceEvent.categories = [
        new EventCategory('cat-1', 'cal-1'),
        new EventCategory('cat-2', 'cal-1'),
      ];

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(sourceEvent.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').rejects(new Error('Category API error'));

      const { selectedCategories, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(selectedCategories.value).toEqual(['cat-1', 'cat-2']);
    });

    it('should preserve media reference in duplicate mode', async () => {
      mockRoute.query.from = 'source-event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const sourceEvent = new CalendarEvent('source-event-123', 'cal-1');
      sourceEvent.mediaId = 'media-123';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(sourceEvent.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { mediaId, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(mediaId.value).toBe('media-123');
    });

    it('should redirect when source event not found', async () => {
      mockRoute.query.from = 'nonexistent';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([new Calendar('cal-1', 'test')]);
      sandbox.stub(ModelService, 'getModel').resolves(null);

      const { initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(mockRouter.push).toHaveBeenCalledWith({ name: 'calendars' });
    });
  });

  describe('Cancelled dates', () => {
    /** The GET /events/:id wire shape of a weekly event with one cancelled date. */
    function eventWithCancellation(id: string): Record<string, any> {
      const event = new CalendarEvent(id, 'cal-1');
      event.content('en').name = 'Weekly Standup';
      const positive = new CalendarEventSchedule('pos-1', DateTime.fromISO('2040-10-01T10:00:00', { zone: 'America/Los_Angeles' }));
      positive.frequency = EventFrequency.WEEKLY;
      positive.interval = 1;
      const cancellation = new CalendarEventSchedule('exc-1', DateTime.fromISO('2040-10-15T17:00:00Z', { zone: 'UTC' }));
      cancellation.isExclusion = true;
      event.addSchedule(positive);
      event.addSchedule(cancellation);
      return event.toObject();
    }

    it('should drop cancellations at load in edit mode, so a save sends only the positive schedule', async () => {
      mockRoute.params.eventId = 'event-123';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([new Calendar('cal-1', 'test-calendar')]);
      sandbox.stub(ModelService, 'getModel').resolves(eventWithCancellation('event-123'));
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent').resolves(new CalendarEvent('event-123', 'cal-1'));

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(state.event!.schedules.map(s => s.id)).toEqual(['pos-1']);

      await saveEvent(vi.fn((key) => key));

      const saved = saveStub.firstCall.args[0];
      expect(saved.schedules.some(s => s.isExclusion)).toBe(false);
      expect(saved.schedules.map(s => s.id)).toEqual(['pos-1']);
    });

    it('should give a duplicate no cancelled dates', async () => {
      mockRoute.query.from = 'source-event-123';
      const actual = await vi.importActual<typeof import('@/client/composables/useEventDuplication')>('@/client/composables/useEventDuplication');
      mockStripEventForDuplication.mockImplementationOnce(actual.useEventDuplication().stripEventForDuplication);

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([new Calendar('cal-1', 'test-calendar')]);
      sandbox.stub(ModelService, 'getModel').resolves(eventWithCancellation('source-event-123'));
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.event!.schedules).toHaveLength(1);
      expect(state.event!.schedules.every(s => !s.isExclusion)).toBe(true);
    });
  });

  describe('Audience of a duplicate', () => {
    it('should keep the source event audience over the calendar default', async () => {
      mockRoute.query.from = 'source-event-123';
      const actual = await vi.importActual<typeof import('@/client/composables/useEventDuplication')>('@/client/composables/useEventDuplication');
      mockStripEventForDuplication.mockImplementationOnce(actual.useEventDuplication().stripEventForDuplication);

      const calendar = new Calendar('cal-1', 'test-calendar');
      calendar.defaultEventAudience = 'open';
      const sourceEvent = new CalendarEvent('source-event-123', 'cal-1');
      sourceEvent.content('en').name = 'Members Meeting';
      sourceEvent.audience = 'not_open';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(sourceEvent.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.event!.id).not.toBe('source-event-123');
      expect(state.event!.audience).toBe('not_open');
    });
  });

  describe('Event Loading from API', () => {
    it('should load event successfully', async () => {
      const event = new CalendarEvent('event-123', 'cal-1');
      event.content('en').name = 'Test Event';

      const getModelStub = sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([new Calendar('cal-1', 'test')]);
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      sinon.assert.calledWith(getModelStub, '/api/v1/events/event-123');
    });

    it('should handle 403 forbidden error', async () => {
      const error = {
        response: {
          status: 403,
        },
      };

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([new Calendar('cal-1', 'test')]);
      sandbox.stub(ModelService, 'getModel').rejects(error);

      const { initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(mockRouter.push).toHaveBeenCalledWith({ name: 'calendars' });
    });

    it('should handle generic API error', async () => {
      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([new Calendar('cal-1', 'test')]);
      sandbox.stub(ModelService, 'getModel').rejects(new Error('Network error'));

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(state.err).toBe('error_loading_event');
    });
  });

  describe('Save Event', () => {
    it('should save event successfully', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      const savedEvent = new CalendarEvent('event-123', 'cal-1');
      savedEvent.content('en').name = 'New Event';

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const saveEventStub = sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      sinon.assert.called(saveEventStub);
      expect(mockCalendarStore.setSelectedCalendar).toHaveBeenCalledWith('cal-1');
      expect(mockRouter.push).toHaveBeenCalledWith({
        name: 'calendar',
        params: { calendar: 'test-calendar' },
      });
    });

    it('should show a success toast after saving event in create mode', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockToast.success).toHaveBeenCalledWith(
        'event_saved_public',
        expect.objectContaining({
          link: {
            href: `${window.location.origin}/test-calendar/events/event-123`,
            text: 'event_saved_public_link',
          },
        }),
      );
      expect(mockToast.success).not.toHaveBeenCalledWith('event_saved_success');
    });

    it('should show a success toast after saving event in duplicate mode', async () => {
      mockRoute.query.from = 'source-event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const sourceEvent = new CalendarEvent('source-event-123', 'cal-1');
      const savedEvent = new CalendarEvent('new-event-456', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(sourceEvent.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      // Duplicate mode strips event, so add a schedule with startDate
      state.event!.addSchedule();
      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockToast.success).toHaveBeenCalledWith('event_saved_public', expect.anything());
    });

    it('should show a success toast after saving event in edit mode', async () => {
      mockRoute.params.eventId = 'event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const event = new CalendarEvent('event-123', 'cal-1');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent('event-123');

      state.event!.addSchedule();
      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockToast.success).toHaveBeenCalledWith('event_saved_success');
    });

    it('should not show a success toast when save fails', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').rejects(new Error('Save failed'));

      const { initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockToast.success).not.toHaveBeenCalled();
    });

    it('should save event with categories', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);
      const assignCategoriesStub = sandbox.stub(CategoryService.prototype, 'assignCategoriesToEvent').resolves();

      const { state, selectedCategories, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      selectedCategories.value = ['cat-1', 'cat-2'];

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      sinon.assert.calledWith(assignCategoriesStub, 'event-123', ['cat-1', 'cat-2']);
    });

    it('should handle category save errors gracefully', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);
      sandbox.stub(CategoryService.prototype, 'assignCategoriesToEvent').rejects(new Error('Category error'));

      const { state, selectedCategories, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      selectedCategories.value = ['cat-1'];

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      // Should still redirect even if categories fail
      expect(mockRouter.push).toHaveBeenCalled();
    });

    it('should save event with media', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, mediaId, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      mediaId.value = 'media-123';

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      const savedModel = saveStub.firstCall.args[0];
      expect(savedModel.mediaId).toBe('media-123');
    });

    it('should return error when event is null', async () => {
      const { state, saveEvent } = useEventEditor();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockT).toHaveBeenCalledWith('error_no_event');
      expect(state.err).toBe('error_no_event');
    });

    it('should return error when no calendar selected', async () => {
      const { state, saveEvent } = useEventEditor();

      // Initialize with no calendars
      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([]);

      // Force create an event
      state.event = new CalendarEvent();
      state.event.calendarId = '';

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockT).toHaveBeenCalledWith('error_no_calendar');
      expect(state.err).toBe('error_no_calendar');
    });

    it('should return field error when no date set on schedule', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, fieldErrors, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      // Set title but do not set startDate - schedule has null startDate by default
      state.event!.content('en').name = 'Test Event';

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockT).toHaveBeenCalledWith('error_date_required');
      expect(fieldErrors.schedule).toBe('error_date_required');
    });

    it('should handle save API error', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').rejects(new Error('Save failed'));

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockT).toHaveBeenCalledWith('error_saving_event');
      expect(state.err).toBe('error_saving_event');
    });

    it('should call onDirtyReset callback after successful save', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      const mockOnDirtyReset = vi.fn();
      await saveEvent(mockT, mockOnDirtyReset);

      expect(mockOnDirtyReset).toHaveBeenCalled();
    });

    it('should redirect to calendars if calendar not found after save', async () => {
      const calendar1 = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-2'); // Different calendar

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar1]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      // Force the event to have a different calendar ID that doesn't exist
      state.event!.calendarId = 'cal-2';

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(mockRouter.push).toHaveBeenCalledWith({ name: 'calendars' });
    });

    it('should set locationId if location is selected', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      state.event!.locationId = 'location-123';

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      const savedModel = saveStub.firstCall.args[0];
      expect(savedModel.locationId).toBe('location-123');
    });

    it('should nullify empty location before saving to prevent server 500', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      // Verify initial state: new event has an empty EventLocation from initializeNewEvent
      expect(state.event!.location).not.toBeNull();
      expect(state.event!.location!.id).toBe('');
      expect(state.event!.location!.name).toBe('');

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      // The empty location should be nullified before saving
      const savedModel = saveStub.firstCall.args[0];
      expect(savedModel.location).toBeNull();
    });

    it('should preserve location with valid data when saving', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      // Set a valid location with a name
      state.event!.location = new EventLocation('loc-1', 'Community Center', '123 Main St');
      state.event!.locationId = 'loc-1';

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      const savedModel = saveStub.firstCall.args[0];
      expect(savedModel.location).not.toBeNull();
      expect(savedModel.location!.name).toBe('Community Center');
    });

    it('should nullify location with only empty strings', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      // Explicitly set an empty location (simulates form with no location input)
      state.event!.location = new EventLocation('', '', '', '', '', '', '');

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      const savedModel = saveStub.firstCall.args[0];
      expect(savedModel.location).toBeNull();
    });
  });

  describe('Normalization Before Save', () => {
    const createFilledEvent = (location: EventLocation): CalendarEvent => {
      const event = new CalendarEvent('event-123', 'cal-1');
      event.content('en').name = 'Test Event';
      event.content('fr'); // a language with nothing entered
      event.addSchedule();
      event.schedules[0].startDate = DateTime.fromISO('2026-06-01T18:00:00', { zone: 'utc' });
      event.mediaId = 'media-123';
      event.locationId = 'location-123';
      event.externalUrl = 'https://example.com/tickets';
      event.location = location;
      return event;
    };

    it('should turn an empty location into null', () => {
      const event = createFilledEvent(new EventLocation());

      normalizeEventForSave(event);

      expect(event.location).toBeNull();
    });

    it.each([
      ['only an id', new EventLocation('location-123')],
      ['only a name', new EventLocation('', 'Town Hall')],
    ])('should keep a location with %s', (_description, location) => {
      const event = createFilledEvent(location);
      const before = event.toObject();

      normalizeEventForSave(event);

      expect(event.location).toBe(location);
      expect(event.toObject()).toEqual(before);
    });

    it('should leave every field other than the location unchanged', () => {
      const event = createFilledEvent(new EventLocation());
      const { location: _before, ...fieldsBefore } = event.toObject();

      normalizeEventForSave(event);

      const { location: _after, ...fieldsAfter } = event.toObject();
      expect(fieldsAfter).toEqual(fieldsBefore);
    });
  });

  describe('Page Title', () => {
    it('should return edit_event for edit mode', async () => {
      mockRoute.params.eventId = 'event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const event = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { pageTitle, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(pageTitle.value).toBe('edit_event');
    });

    it('should return duplicate_event for duplicate mode', async () => {
      mockRoute.query.from = 'source-event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const sourceEvent = new CalendarEvent('source-event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(sourceEvent.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { pageTitle, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(pageTitle.value).toBe('duplicate_event');
    });

    it('should return create_event for create mode', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { pageTitle, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(pageTitle.value).toBe('create_event');
    });
  });

  describe('Language Management', () => {
    it('should call onLanguagesUpdate with event languages', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const mockOnLanguagesUpdate = vi.fn();
      const { initializeEvent } = useEventEditor('en');

      await initializeEvent(null, mockOnLanguagesUpdate);

      expect(mockOnLanguagesUpdate).toHaveBeenCalled();
      const languages = mockOnLanguagesUpdate.mock.calls[0][0];
      expect(languages).toContain('en');
    });

    it('should call onLocationsFetch with calendar ID', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const mockOnLocationsFetch = vi.fn().mockResolvedValue(undefined);
      const { initializeEvent } = useEventEditor();

      await initializeEvent(null, undefined, mockOnLocationsFetch);

      expect(mockOnLocationsFetch).toHaveBeenCalledWith('cal-1');
    });
  });

  describe('State Management', () => {
    it('should set isLoading to false after initialization', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, initializeEvent } = useEventEditor();

      expect(state.isLoading).toBe(true);

      await initializeEvent();

      expect(state.isLoading).toBe(false);
    });

    it('should set isLoading to false even on error', async () => {
      sandbox.stub(CalendarService.prototype, 'loadCalendars').rejects(new Error('API error'));

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.isLoading).toBe(false);
    });

    it('should set error on calendar loading failure', async () => {
      sandbox.stub(CalendarService.prototype, 'loadCalendars').rejects(new Error('API error'));

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.err).toBe('error_loading_calendars');
    });

    it('should set translated error text when initialization fails after the event loaded', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const t = (key: string) => `translated:${key}`;

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent(
        null,
        undefined,
        async () => { throw new Error('locations failed'); },
        t,
      );

      // The form (not the load-error view) renders here, and it shows err as text
      expect(state.event).not.toBeNull();
      expect(state.err).toBe('translated:error_loading_calendars');
    });

    it('should update available calendars', async () => {
      const calendar1 = new Calendar('cal-1', 'calendar-1');
      const calendar2 = new Calendar('cal-2', 'calendar-2');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar1, calendar2]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      expect(state.availableCalendars).toHaveLength(2);
      expect(state.availableCalendars[0].id).toBe('cal-1');
      expect(state.availableCalendars[1].id).toBe('cal-2');
    });

    it('should set current calendar based on event', async () => {
      const calendar1 = new Calendar('cal-1', 'calendar-1');
      const calendar2 = new Calendar('cal-2', 'calendar-2');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar1, calendar2]);

      const { state, initializeEvent } = useEventEditor();

      mockCalendarStore.selectedCalendar = calendar2;

      await initializeEvent();

      expect(state.calendar?.id).toBe('cal-2');
    });

    it('should clear previous validation errors on save', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = DateTime.now();
      state.err = 'Previous error';

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      // Error should be cleared before save attempt (and save succeeds, navigating away)
      expect(state.err).toBe('');
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty categories array', async () => {
      mockRoute.params.eventId = 'event-123';

      const calendar = new Calendar('cal-1', 'test-calendar');
      const event = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(ModelService, 'getModel').resolves(event.toObject());
      sandbox.stub(CategoryService.prototype, 'getEventCategories').resolves([]);

      const { selectedCategories, initializeEvent } = useEventEditor();

      await initializeEvent('event-123');

      expect(selectedCategories.value).toEqual([]);
    });

    it('should handle missing event content gracefully', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, initializeEvent } = useEventEditor('de');

      await initializeEvent();

      expect(state.event).not.toBeNull();
      expect(state.event?.content('de')).toBeDefined();
    });

    it('should handle null calendar in event', async () => {
      const calendar1 = new Calendar('cal-1', 'calendar-1');
      const calendar2 = new Calendar('cal-2', 'calendar-2');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar1, calendar2]);

      const { state, initializeEvent } = useEventEditor();

      await initializeEvent();

      // Force nonexistent calendarId
      state.event!.calendarId = 'nonexistent-id';

      // Re-initialization in create mode will create a new event with first available calendar
      // So we expect the calendar to be set, not null
      const mockOnLanguagesUpdate = vi.fn();
      await initializeEvent(null, mockOnLanguagesUpdate);

      // After re-initialization, a new event is created with the first available calendar
      expect(state.calendar?.id).toBe('cal-1');
    });
  });

  describe('Field-Level Validation', () => {
    it('should initialize fieldErrors as empty object', () => {
      const { fieldErrors } = useEventEditor();

      expect(Object.keys(fieldErrors)).toEqual([]);
    });

    it('should set title field error when no language has a title', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, fieldErrors, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      // Event has default language content but title is empty
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(fieldErrors.title).toBe('error_title_required');
      expect(mockT).toHaveBeenCalledWith('error_title_required');
    });

    it('should set schedule field error when no schedule has a start date', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { state, fieldErrors, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      // Set a title but no schedule date
      state.event!.content('en').name = 'Test Event';

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(fieldErrors.schedule).toBe('error_date_required');
    });

    it('should set both title and schedule errors when both are missing', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { fieldErrors, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      // No title, no schedule date

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(fieldErrors.title).toBe('error_title_required');
      expect(fieldErrors.schedule).toBe('error_date_required');
    });

    it('should not set field errors when title and schedule are valid', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, fieldErrors, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      state.event!.content('en').name = 'Valid Title';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(Object.keys(fieldErrors).length).toBe(0);
    });

    it('should not call saveEvent API when validation fails', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent');

      const { initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      // No title, no schedule date - validation should fail
      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      sinon.assert.notCalled(saveStub);
    });

    it('should accept title in any language as valid', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, fieldErrors, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      // Leave default language empty, set title in French
      state.event!.content('fr').name = 'Titre en francais';
      state.event!.schedules[0].startDate = DateTime.now();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(fieldErrors.title).toBeUndefined();
    });

    it('should clear field errors on next save attempt', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');
      const savedEvent = new CalendarEvent('event-123', 'cal-1');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').resolves(savedEvent);

      const { state, fieldErrors, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      const mockT = vi.fn((key) => key);

      // First save with missing title - should produce field error
      state.event!.schedules[0].startDate = DateTime.now();
      await saveEvent(mockT);
      expect(fieldErrors.title).toBe('error_title_required');

      // Second save with title filled - field error should be cleared
      state.event!.content('en').name = 'Now has title';
      await saveEvent(mockT);
      expect(fieldErrors.title).toBeUndefined();
    });

    it('should clear individual field error via clearFieldError', async () => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);

      const { fieldErrors, clearFieldError, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      const mockT = vi.fn((key) => key);
      await saveEvent(mockT);

      expect(fieldErrors.title).toBeDefined();

      clearFieldError('title');
      expect(fieldErrors.title).toBeUndefined();
    });
  });

  describe('Schedule Error Messages', () => {
    it.each([
      ['en', enEventEditor],
      ['es', esEventEditor],
      ['fr', frEventEditor],
    ])('should show the %s message when the end is before the start', async (language, messages) => {
      const translator = i18next.createInstance();
      await translator.init({
        lng: language,
        fallbackLng: false,
        ns: ['event_editor'],
        resources: { [language]: { event_editor: messages } },
      });
      sandbox.stub(i18next, 't').callsFake(translator.t.bind(translator) as any);

      const calendar = new Calendar('cal-1', 'test-calendar');
      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      const saveStub = sandbox.stub(EventService.prototype, 'saveEvent');

      const { state, fieldErrors, initializeEvent, saveEvent } = useEventEditor();

      await initializeEvent();

      const start = DateTime.now();
      state.event!.content('en').name = 'Test Event';
      state.event!.schedules[0].startDate = start;
      state.event!.schedules[0].eventEndTime = start.minus({ hours: 1 });

      // The component hands saveEvent a translator prefixed with `editor`.
      await saveEvent(translator.getFixedT(language, 'event_editor', 'editor'));

      expect(fieldErrors.schedule).toBe(messages.recurrence.error_end_before_start);
      sinon.assert.notCalled(saveStub);
    });
  });

  describe('Server Field Error Parsing', () => {
    // The server sends each field's messages as a list of developer wording.
    const saveRejectedWith = async (error: unknown) => {
      const calendar = new Calendar('cal-1', 'test-calendar');

      sandbox.stub(CalendarService.prototype, 'loadCalendars').resolves([calendar]);
      sandbox.stub(EventService.prototype, 'saveEvent').rejects(error);
      const translate = sandbox.stub(i18next, 't').callsFake(((key: string) => key) as any);

      const editor = useEventEditor();

      await editor.initializeEvent();

      editor.state.event!.content('en').name = 'Some Title';
      editor.state.event!.schedules[0].startDate = DateTime.now();

      await editor.saveEvent(vi.fn((key) => key));

      return { ...editor, translate };
    };

    const serverError = (error: string, fields: Record<string, string[]>) => ({
      response: { data: { error, errorName: 'ValidationError', fields } },
    });

    it('should mark the link field with its own message and hide the server text', async () => {
      const { state, fieldErrors, translate } = await saveRejectedWith(
        serverError('only http and https allowed', { externalUrl: ['invalid'] }),
      );

      expect({ ...fieldErrors }).toEqual({ externalUrl: 'external_link.error_invalid_url' });
      expect(translate.calledWith('external_link.error_invalid_url', { ns: 'event_editor' })).toBe(true);
      expect(state.err).toBe('error_saving_event');
      expect(state.errDetail).toBe('');
    });

    it('should mark both the link and button label fields', async () => {
      const { state, fieldErrors } = await saveRejectedWith(
        serverError('externalUrl and urlPrompt must be set together', {
          externalUrl: ['required when urlPrompt is set'],
          urlPrompt: ['required when externalUrl is set'],
        }),
      );

      expect({ ...fieldErrors }).toEqual({
        externalUrl: 'external_link.error_invalid_url',
        urlPrompt: 'external_link.error_prompt_required',
      });
      expect(state.errDetail).toBe('');
    });

    it('should mark the schedule section and state the limits the server enforces', async () => {
      const { state, fieldErrors, translate } = await saveRejectedWith(
        serverError('schedules: an event can have at most 100 schedules', { schedules: ['too many'] }),
      );

      expect({ ...fieldErrors }).toEqual({ schedule: 'recurrence.error_schedules_refused' });
      expect(translate.calledWith('recurrence.error_schedules_refused', {
        ns: 'event_editor',
        maxSchedules: MAX_SCHEDULES_PER_EVENT,
        maxInterval: MAX_INTERVAL,
        maxCount: MAX_COUNT,
        maxCountedOccurrences: MAX_COUNTED_STEPS,
      })).toBe(true);
      expect(state.err).toBe('error_saving_event');
      expect(state.errDetail).toBe('');
    });

    it.each([
      ['en', enEventEditor],
      ['es', esEventEditor],
      ['fr', frEventEditor],
    ])('should state every schedule limit in %s', (_language, messages) => {
      for (const name of ['maxSchedules', 'maxInterval', 'maxCount', 'maxCountedOccurrences']) {
        expect(messages.recurrence.error_schedules_refused).toContain(`{{${name}}}`);
      }
    });

    it('should fall back to the save error banner for a field the editor cannot mark', async () => {
      const { state, fieldErrors } = await saveRejectedWith(
        serverError('imageAlt is too long', { imageAlt: ['too long'] }),
      );

      expect(Object.keys(fieldErrors).length).toBe(0);
      expect(state.err).toBe('error_saving_event');
      expect(state.errDetail).toBe('');
    });

    it('should still show generic error when server returns no field errors', async () => {
      const { state, fieldErrors } = await saveRejectedWith(new Error('Network error'));

      expect(state.err).toBe('error_saving_event');
      expect(state.errDetail).toBe('Network error');
      expect(Object.keys(fieldErrors).length).toBe(0);
    });

    it.each([
      ['en', enEventEditor],
      ['es', esEventEditor],
      ['fr', frEventEditor],
    ])('should have the link field messages in %s', (_language, messages) => {
      expect(messages.external_link.error_invalid_url).toEqual(expect.any(String));
      expect(messages.external_link.error_invalid_url).not.toBe('');
      expect(messages.external_link.error_prompt_required).toEqual(expect.any(String));
      expect(messages.external_link.error_prompt_required).not.toBe('');
    });
  });
});
