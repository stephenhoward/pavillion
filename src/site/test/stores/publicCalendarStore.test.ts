import { expect, describe, it, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { DateTime, Settings } from 'luxon';
import { usePublicCalendarStore } from '@/site/stores/publicCalendarStore';
import CalendarEventInstance from '@/common/model/event_instance';
import { EventCategory } from '@/common/model/event_category';
import { CalendarEvent } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';
import { Media } from '@/common/model/media';
import ModelService from '@/client/service/models';
import CalendarService from '@/site/service/calendar';

// Mock ModelService
vi.mock('@/client/service/models', () => ({
  default: {
    listModels: vi.fn(),
    getModel: vi.fn(),
  },
}));

describe('publicCalendarStore - Search and Date Filter Extensions', () => {
  let store: ReturnType<typeof usePublicCalendarStore>;
  let savedDefaultZone: typeof Settings.defaultZone;

  beforeEach(() => {
    savedDefaultZone = Settings.defaultZone;
    Settings.defaultZone = 'Europe/Berlin';
    setActivePinia(createPinia());
    store = usePublicCalendarStore();
  });

  afterEach(() => {
    Settings.defaultZone = savedDefaultZone;
    vi.clearAllMocks();
  });

  describe('setSearchQuery action', () => {
    it('updates searchQuery state when called', () => {
      expect(store.searchQuery).toBe('');

      store.setSearchQuery('yoga');

      expect(store.searchQuery).toBe('yoga');
    });

    it('trims whitespace from search query', () => {
      store.setSearchQuery('  yoga class  ');

      expect(store.searchQuery).toBe('yoga class');
    });

    it('handles empty string correctly', () => {
      store.setSearchQuery('yoga');
      expect(store.searchQuery).toBe('yoga');

      store.setSearchQuery('');
      expect(store.searchQuery).toBe('');
    });
  });

  describe('setDateRange action', () => {
    it('updates startDate and endDate when both provided', () => {
      expect(store.startDate).toBeNull();
      expect(store.endDate).toBeNull();

      store.setDateRange('2025-11-15', '2025-11-21');

      expect(store.startDate).toBe('2025-11-15');
      expect(store.endDate).toBe('2025-11-21');
    });

    it('handles null values for clearing date range', () => {
      store.setDateRange('2025-11-15', '2025-11-21');
      expect(store.startDate).toBe('2025-11-15');
      expect(store.endDate).toBe('2025-11-21');

      store.setDateRange(null, null);

      expect(store.startDate).toBeNull();
      expect(store.endDate).toBeNull();
    });

    it('allows setting only startDate', () => {
      store.setDateRange('2025-11-15', null);

      expect(store.startDate).toBe('2025-11-15');
      expect(store.endDate).toBeNull();
    });

    it('allows setting only endDate', () => {
      store.setDateRange(null, '2025-11-21');

      expect(store.startDate).toBeNull();
      expect(store.endDate).toBe('2025-11-21');
    });
  });

  describe('clearAllFilters action', () => {
    it('resets search query to empty string', () => {
      store.setSearchQuery('yoga');
      expect(store.searchQuery).toBe('yoga');

      store.clearAllFilters();

      expect(store.searchQuery).toBe('');
    });

    it('resets date range to null values', () => {
      store.setDateRange('2025-11-15', '2025-11-21');
      expect(store.startDate).toBe('2025-11-15');
      expect(store.endDate).toBe('2025-11-21');

      store.clearAllFilters();

      expect(store.startDate).toBeNull();
      expect(store.endDate).toBeNull();
    });

    it('resets selected categories to empty array', () => {
      store.setSelectedCategories(['Arts', 'Sports']);
      expect(store.selectedCategoryIds).toEqual(['Arts', 'Sports']);

      store.clearAllFilters();

      expect(store.selectedCategoryIds).toEqual([]);
    });

    it('resets all filters simultaneously', () => {
      store.setSearchQuery('yoga');
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setSelectedCategories(['Arts']);

      store.clearAllFilters();

      expect(store.searchQuery).toBe('');
      expect(store.startDate).toBeNull();
      expect(store.endDate).toBeNull();
      expect(store.selectedCategoryIds).toEqual([]);
    });
  });

  describe('hasActiveFilters getter', () => {
    it('returns false when no filters are active', () => {
      expect(store.hasActiveFilters).toBe(false);
    });

    it('returns true when search query is set', () => {
      store.setSearchQuery('yoga');

      expect(store.hasActiveFilters).toBe(true);
    });

    it('returns true when categories are selected', () => {
      store.setSelectedCategories(['Arts']);

      expect(store.hasActiveFilters).toBe(true);
    });

    it('returns true when date range is set', () => {
      store.setDateRange('2025-11-15', '2025-11-21');

      expect(store.hasActiveFilters).toBe(true);
    });

    it('returns true when only startDate is set', () => {
      store.setDateRange('2025-11-15', null);

      expect(store.hasActiveFilters).toBe(true);
    });

    it('returns true when only endDate is set', () => {
      store.setDateRange(null, '2025-11-21');

      expect(store.hasActiveFilters).toBe(true);
    });

    it('returns false after clearing all filters', () => {
      store.setSearchQuery('yoga');
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setSelectedCategories(['Arts']);

      store.clearAllFilters();

      expect(store.hasActiveFilters).toBe(false);
    });
  });

  describe('hasNonDateFilters getter', () => {
    it('should return false when no filters are active', () => {
      expect(store.hasNonDateFilters).toBe(false);
    });

    it('should return false when only a start date is set', () => {
      store.setDateRange('2025-11-15', null);

      expect(store.hasNonDateFilters).toBe(false);
    });

    it('should return false when only an end date is set', () => {
      store.setDateRange(null, '2025-11-21');

      expect(store.hasNonDateFilters).toBe(false);
    });

    it('should return false when both start and end dates are set but no other filters', () => {
      store.setDateRange('2025-11-15', '2025-11-21');

      expect(store.hasNonDateFilters).toBe(false);
    });

    it('should return true when a search query is set', () => {
      store.setSearchQuery('yoga');

      expect(store.hasNonDateFilters).toBe(true);
    });

    it('should return true when search query is set alongside a date range', () => {
      store.setSearchQuery('yoga');
      store.setDateRange('2025-11-15', '2025-11-21');

      expect(store.hasNonDateFilters).toBe(true);
    });

    it('should return true when categories are selected', () => {
      store.setSelectedCategories(['cat-1']);

      expect(store.hasNonDateFilters).toBe(true);
    });

    it('should return true when categories are selected alongside a date range', () => {
      store.setSelectedCategories(['cat-1']);
      store.setDateRange('2025-11-15', '2025-11-21');

      expect(store.hasNonDateFilters).toBe(true);
    });

    it('should return true when both search query and categories are set', () => {
      store.setSearchQuery('music');
      store.setSelectedCategories(['cat-1', 'cat-2']);

      expect(store.hasNonDateFilters).toBe(true);
    });

    it('should return false after clearing all filters', () => {
      store.setSearchQuery('yoga');
      store.setSelectedCategories(['cat-1']);

      store.clearAllFilters();

      expect(store.hasNonDateFilters).toBe(false);
    });

    it('should return false when search query is whitespace only', () => {
      // setSearchQuery trims, so setting whitespace results in empty string
      store.setSearchQuery('   ');

      expect(store.hasNonDateFilters).toBe(false);
    });
  });

  describe('hasOnlyDateFilters getter', () => {
    it('should return false when no filters are active', () => {
      expect(store.hasOnlyDateFilters).toBe(false);
    });

    it('should return true when only start date is set', () => {
      store.setDateRange('2025-11-15', null);

      expect(store.hasOnlyDateFilters).toBe(true);
    });

    it('should return true when only end date is set', () => {
      store.setDateRange(null, '2025-11-21');

      expect(store.hasOnlyDateFilters).toBe(true);
    });

    it('should return true when both start and end dates are set and no other filters exist', () => {
      store.setDateRange('2025-11-15', '2025-11-21');

      expect(store.hasOnlyDateFilters).toBe(true);
    });

    it('should return false when only a search query is set (no date range)', () => {
      store.setSearchQuery('yoga');

      expect(store.hasOnlyDateFilters).toBe(false);
    });

    it('should return false when only categories are selected (no date range)', () => {
      store.setSelectedCategories(['cat-1']);

      expect(store.hasOnlyDateFilters).toBe(false);
    });

    it('should return false when date range is set AND search query is also set', () => {
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setSearchQuery('yoga');

      expect(store.hasOnlyDateFilters).toBe(false);
    });

    it('should return false when date range is set AND categories are also selected', () => {
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setSelectedCategories(['cat-1']);

      expect(store.hasOnlyDateFilters).toBe(false);
    });

    it('should return false when date range, search query, and categories are all set', () => {
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setSearchQuery('yoga');
      store.setSelectedCategories(['cat-1']);

      expect(store.hasOnlyDateFilters).toBe(false);
    });

    it('should return false after clearing all filters', () => {
      store.setDateRange('2025-11-15', '2025-11-21');

      store.clearAllFilters();

      expect(store.hasOnlyDateFilters).toBe(false);
    });

    it('should return true when date is set and search is whitespace only', () => {
      // setSearchQuery trims, so whitespace-only input becomes empty string
      store.setSearchQuery('   ');
      store.setDateRange('2025-11-15', null);

      expect(store.hasOnlyDateFilters).toBe(true);
    });
  });

  describe('hasLoadedEvents state', () => {
    it('starts as false', () => {
      expect(store.hasLoadedEvents).toBe(false);
    });

    it('becomes true after loadEvents completes successfully', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });

      store.currentCalendarUrlName = 'test-calendar';
      await store.loadEvents('test-calendar');

      expect(store.hasLoadedEvents).toBe(true);
    });

    it('becomes true after loadEvents fails', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockRejectedValue(new Error('Network error'));

      store.currentCalendarUrlName = 'test-calendar';
      await store.loadEvents('test-calendar');

      expect(store.hasLoadedEvents).toBe(true);
    });

    it('resets to false when clearAll is called', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });

      store.currentCalendarUrlName = 'test-calendar';
      await store.loadEvents('test-calendar');
      expect(store.hasLoadedEvents).toBe(true);

      store.clearAll();

      expect(store.hasLoadedEvents).toBe(false);
    });
  });

  describe('reloadWithFilters action', () => {
    it('calls loadEvents with current filter state', async () => {
      store.currentCalendarUrlName = 'test-calendar';
      store.setSearchQuery('yoga');
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setSelectedCategories(['Arts']);

      const loadEventsSpy = vi.spyOn(store, 'loadEvents');
      vi.spyOn(store, 'loadCategories').mockResolvedValue();

      await store.reloadWithFilters();

      expect(loadEventsSpy).toHaveBeenCalledWith('test-calendar', {
        search: 'yoga',
        categories: ['Arts'],
        startDate: '2025-11-15',
        endDate: '2025-11-21',
      });
    });

    it('does not include empty search query in API call', async () => {
      store.currentCalendarUrlName = 'test-calendar';
      store.setDateRange('2025-11-15', '2025-11-21');

      const loadEventsSpy = vi.spyOn(store, 'loadEvents');
      vi.spyOn(store, 'loadCategories').mockResolvedValue();

      await store.reloadWithFilters();

      expect(loadEventsSpy).toHaveBeenCalledWith('test-calendar', {
        startDate: '2025-11-15',
        endDate: '2025-11-21',
      });
    });

    it('does not call loadEvents if no calendar is set', async () => {
      store.currentCalendarUrlName = null;

      const loadEventsSpy = vi.spyOn(store, 'loadEvents');
      const loadCategoriesSpy = vi.spyOn(store, 'loadCategories');

      await store.reloadWithFilters();

      expect(loadEventsSpy).not.toHaveBeenCalled();
      expect(loadCategoriesSpy).not.toHaveBeenCalled();
    });
  });

  describe('view window', () => {
    beforeEach(() => {
      store.currentCalendarUrlName = 'test-calendar';
      vi.mocked(ModelService.listModels).mockResolvedValue({ items: [] } as any);
    });

    it('fetches the view window in preference to the list filter dates', async () => {
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setViewWindow('2025-12-01', '2025-12-31');

      const loadEventsSpy = vi.spyOn(store, 'loadEvents');
      const loadCategoriesSpy = vi.spyOn(store, 'loadCategories');

      await store.reloadWithFilters();

      expect(loadEventsSpy).toHaveBeenCalledWith('test-calendar', {
        startDate: '2025-12-01',
        endDate: '2025-12-31',
      });
      expect(loadCategoriesSpy).toHaveBeenCalledWith('test-calendar', {
        startDate: '2025-12-01',
        endDate: '2025-12-31',
      });
    });

    it('never writes the view window into the list filter dates', () => {
      store.setDateRange('2025-11-15', '2025-11-21');

      store.setViewWindow('2025-12-01', '2025-12-31');

      expect(store.startDate).toBe('2025-11-15');
      expect(store.endDate).toBe('2025-11-21');
      expect(store.hasOnlyDateFilters).toBe(true);
    });

    it('returns to the list filter dates once the view window is cleared', async () => {
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setViewWindow('2025-12-01', '2025-12-31');
      store.setViewWindow(null, null);

      const loadEventsSpy = vi.spyOn(store, 'loadEvents');

      await store.reloadWithFilters();

      expect(store.viewWindow).toBeNull();
      expect(loadEventsSpy).toHaveBeenCalledWith('test-calendar', {
        startDate: '2025-11-15',
        endDate: '2025-11-21',
      });
    });

    it('survives clearing filters and switching calendars', () => {
      store.setViewWindow('2025-12-01', '2025-12-31');

      store.clearAllFilters();
      store.setCurrentCalendar('another-calendar');

      expect(store.viewWindow).toEqual({ startDate: '2025-12-01', endDate: '2025-12-31' });
    });
  });

  describe('overlapping reloads', () => {
    const instanceData = (id: string) => ({
      id,
      start: DateTime.fromISO('2025-12-01T10:00:00').toISO(),
      end: DateTime.fromISO('2025-12-01T11:00:00').toISO(),
      event: { id: `event-${id}`, calendarId: 'calendar-1', content: {} },
    });

    it('keeps the events of the most recently started reload when an earlier one resolves last', async () => {
      store.currentCalendarUrlName = 'test-calendar';

      const resolvers: Array<(value: any) => void> = [];
      vi.mocked(ModelService.listModels).mockImplementation((url: string) => {
        if (url.includes('/categories')) {
          return Promise.resolve({ items: [] } as any);
        }
        return new Promise(resolve => resolvers.push(resolve));
      });

      const first = store.reloadWithFilters();
      const second = store.reloadWithFilters();

      resolvers[1]({ items: [instanceData('newer')] });
      await second;
      resolvers[0]({ items: [instanceData('older')] });
      await first;

      expect(store.allEvents.map(instance => instance.id)).toEqual(['newer']);
      expect(store.isLoadingEvents).toBe(false);
    });

    it('ignores an earlier reload that fails after a later one succeeded', async () => {
      store.currentCalendarUrlName = 'test-calendar';

      const pending: Array<{ resolve: (value: any) => void; reject: (error: Error) => void }> = [];
      vi.mocked(ModelService.listModels).mockImplementation((url: string) => {
        if (url.includes('/categories')) {
          return Promise.resolve({ items: [] } as any);
        }
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      });

      const first = store.reloadWithFilters();
      const second = store.reloadWithFilters();

      pending[1].resolve({ items: [instanceData('newer')] });
      await second;
      pending[0].reject(new Error('Network error'));
      await first;

      expect(store.eventError).toBeNull();
      expect(store.allEvents.map(instance => instance.id)).toEqual(['newer']);
    });

    it('drops a response that arrives after switching to another calendar', async () => {
      store.currentCalendarUrlName = 'calendar-a';

      let resolveEvents: (value: any) => void = () => {};
      vi.mocked(ModelService.listModels).mockImplementation((url: string) => {
        if (url.includes('/categories')) {
          return Promise.resolve({ items: [] } as any);
        }
        return new Promise(resolve => {
          resolveEvents = resolve;
        });
      });

      const reload = store.reloadWithFilters();
      store.setCurrentCalendar('calendar-b');

      resolveEvents({ items: [instanceData('from-a')] });
      await reload;

      expect(store.allEvents).toEqual([]);
    });
  });

  describe('loadNextEventDate action', () => {
    const instanceData = (id: string, start: string) => ({
      id,
      start,
      end: DateTime.fromISO(start).plus({ hours: 1 }).toISO(),
      event: { id: `event-${id}`, calendarId: 'calendar-1', content: {} },
    });

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-10T20:00:00Z'));
      store.currentCalendarUrlName = 'test-calendar';
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('queries from the day after the default window to the longest horizon, without filters', async () => {
      vi.mocked(ModelService.listModels).mockResolvedValue({ items: [] } as any);

      await store.loadNextEventDate();

      const url = vi.mocked(ModelService.listModels).mock.calls[0][0] as string;
      const params = new URL(url, 'http://localhost').searchParams;
      expect(params.get('startDate')).toBe('2026-11-25T00:00:00.000+01:00');
      expect(params.get('endDate')).toBe('2027-11-10T23:59:59.999+01:00');
      expect(params.has('search')).toBe(false);
      expect(params.has('categories')).toBe(false);
    });

    it('starts one millisecond after the default range ends', async () => {
      vi.mocked(ModelService.listModels).mockResolvedValue({ items: [] } as any);

      await store.loadEvents('test-calendar');
      await store.loadNextEventDate();

      const [events, nextEvent] = vi.mocked(ModelService.listModels).mock.calls
        .map(([url]) => new URL(url as string, 'http://localhost').searchParams);
      const defaultRangeEnd = DateTime.fromISO(events.get('endDate')!).toMillis();
      const searchStart = DateTime.fromISO(nextEvent.get('startDate')!).toMillis();
      expect(searchStart - defaultRangeEnd).toBe(1);
    });

    it('takes the earliest instance date and leaves allEvents alone', async () => {
      const later = DateTime.now().plus({ days: 60 });
      const sooner = DateTime.now().plus({ days: 30 });
      vi.mocked(ModelService.listModels).mockResolvedValue({
        items: [instanceData('b', later.toISO()!), instanceData('a', sooner.toISO()!)],
      } as any);

      await store.loadNextEventDate();

      expect(store.nextEventDate).toBe(sooner.toISODate());
      expect(store.allEvents).toEqual([]);
    });

    it('stays null when nothing follows the default window', async () => {
      vi.mocked(ModelService.listModels).mockResolvedValue({ items: [] } as any);

      await store.loadNextEventDate();

      expect(store.nextEventDate).toBeNull();
    });

    it('makes no request when the default window already reaches the horizon', async () => {
      store.calendarDefaultDateRange = '12months';

      await store.loadNextEventDate();

      expect(ModelService.listModels).not.toHaveBeenCalled();
      expect(store.nextEventDate).toBeNull();
    });

    it('records no date and logs when the lookup fails', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(ModelService.listModels).mockRejectedValue(new Error('Network error'));

      await store.loadNextEventDate();

      expect(store.nextEventDate).toBeNull();
      expect(errorSpy).toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it('clears the date when events reload and when the calendar changes', async () => {
      store.nextEventDate = '2026-12-25';
      vi.mocked(ModelService.listModels).mockResolvedValue({ items: [] } as any);

      await store.loadEvents('test-calendar');
      expect(store.nextEventDate).toBeNull();

      store.nextEventDate = '2026-12-25';
      store.setCurrentCalendar('other-calendar');
      expect(store.nextEventDate).toBeNull();
    });

    it('drops a lookup response that a later reload has superseded', async () => {
      let resolveLookup: (value: any) => void = () => {};
      vi.mocked(ModelService.listModels).mockImplementationOnce(() => new Promise(resolve => {
        resolveLookup = resolve;
      }));

      const lookup = store.loadNextEventDate();
      vi.mocked(ModelService.listModels).mockResolvedValue({ items: [] } as any);
      await store.loadEvents('test-calendar');

      resolveLookup({ items: [instanceData('late', DateTime.now().plus({ days: 30 }).toISO()!)] });
      await lookup;

      expect(store.nextEventDate).toBeNull();
    });
  });

  describe('getFilteredEventsByDay', () => {
    /**
     * Build a minimal CalendarEventInstance with a Luxon DateTime that carries
     * an explicit UTC offset, so toLocal() may produce a different calendar date
     * than toISODate() would on the raw (UTC) value.
     */
    const makeInstance = (isoWithOffset: string): CalendarEventInstance => {
      const event = new CalendarEvent();
      event.calendarId = 'test-cal';
      const dt = DateTime.fromISO(isoWithOffset);
      return new CalendarEventInstance('evt-' + isoWithOffset, event, dt, null);
    };

    beforeEach(() => {
      setActivePinia(createPinia());
      store = usePublicCalendarStore();
    });

    it('should group events by their local calendar date', () => {
      // An event starting at 2025-11-15T10:00:00Z — verify the key format and
      // that the event is accessible via the grouped result.
      const instance = makeInstance('2025-11-15T10:00:00Z');
      store.allEvents = [instance];

      const byDay = store.getFilteredEventsByDay;
      const keys = Object.keys(byDay);

      expect(keys.length).toBe(1);
      // The key must be a valid ISO date string
      expect(keys[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(byDay[keys[0]]).toHaveLength(1);
      // Use toStrictEqual because Pinia wraps stored objects in reactive proxies,
      // so reference equality (toBe) would fail even though the data is identical.
      expect(byDay[keys[0]][0]).toStrictEqual(instance);
    });

    it('should use toLocal() so the date key reflects the viewer timezone', () => {
      // Create a DateTime at UTC midnight on 2025-11-16.
      // In a timezone behind UTC (e.g. UTC-5) this is still 2025-11-15 locally.
      // We simulate this by constructing a DateTime that, after toLocal(), yields
      // a different date than its raw UTC ISO string.
      //
      // We use a fixed-offset zone so the test is deterministic regardless of
      // where the test runner is executing.

      // 2025-11-15T21:00:00-05:00 is 2025-11-16T02:00:00Z in UTC,
      // but the local date in the -05:00 zone is 2025-11-15.
      const dtUtcMinus5 = DateTime.fromISO('2025-11-15T21:00:00-05:00');
      const event = new CalendarEvent();
      event.calendarId = 'test-cal';
      const instance = new CalendarEventInstance('evt-tz', event, dtUtcMinus5, null);

      store.allEvents = [instance];

      const byDay = store.getFilteredEventsByDay;
      // The date key must be the LOCAL date produced by toLocal()
      const localDate = dtUtcMinus5.toLocal().toISODate();
      expect(Object.keys(byDay)).toContain(localDate);
      expect(byDay[localDate!]).toHaveLength(1);
    });

    it('should group multiple events on the same local date under one key', () => {
      const event = new CalendarEvent();
      event.calendarId = 'test-cal';

      const dt1 = DateTime.fromISO('2025-11-15T09:00:00Z');
      const dt2 = DateTime.fromISO('2025-11-15T17:30:00Z');

      const instance1 = new CalendarEventInstance('evt-1', event, dt1, null);
      const instance2 = new CalendarEventInstance('evt-2', event, dt2, null);

      store.allEvents = [instance1, instance2];

      const byDay = store.getFilteredEventsByDay;
      const keys = Object.keys(byDay);

      expect(keys.length).toBe(1);
      expect(byDay[keys[0]]).toHaveLength(2);
    });

    it('should place events on different local dates under separate keys', () => {
      const event = new CalendarEvent();
      event.calendarId = 'test-cal';

      const dt1 = DateTime.fromISO('2025-11-15T10:00:00Z');
      const dt2 = DateTime.fromISO('2025-11-16T10:00:00Z');

      const instance1 = new CalendarEventInstance('evt-1', event, dt1, null);
      const instance2 = new CalendarEventInstance('evt-2', event, dt2, null);

      store.allEvents = [instance1, instance2];

      const byDay = store.getFilteredEventsByDay;
      const keys = Object.keys(byDay);

      expect(keys.length).toBe(2);
      expect(keys).toContain(dt1.toLocal().toISODate());
      expect(keys).toContain(dt2.toLocal().toISODate());
    });

    it('should return empty object when there are no events', () => {
      store.allEvents = [];

      const byDay = store.getFilteredEventsByDay;

      expect(Object.keys(byDay).length).toBe(0);
    });
  });

  describe('loadCategories action', () => {
    /**
     * Build a minimal category wire payload with optional eventCount.
     */
    const makeCategoryPayload = (id: string, eventCount?: number) => ({
      id,
      calendarId: 'cal-1',
      ...(eventCount !== undefined ? { eventCount } : {}),
      content: {
        en: { language: 'en', name: `Category ${id}` },
      },
    });

    it('appends no query params when called without filters', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });

      await store.loadCategories('test-calendar');

      expect(ModelService.default.listModels).toHaveBeenCalledWith(
        '/api/public/v1/calendar/test-calendar/categories',
      );
    });

    it('sends the first and last instants of the days, percent-encoded', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });

      await store.loadCategories('test-calendar', {
        startDate: '2025-11-15',
        endDate: '2025-11-21',
      });

      expect(ModelService.default.listModels).toHaveBeenCalledWith(
        '/api/public/v1/calendar/test-calendar/categories'
        + '?startDate=2025-11-15T00%3A00%3A00.000%2B01%3A00&endDate=2025-11-21T23%3A59%3A59.999%2B01%3A00',
      );
    });

    it('sends the same bounds as the events request for the same range', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });
      const range = { startDate: '2026-03-29', endDate: '2026-03-29' };

      await store.loadEvents('test-calendar', range);
      await store.loadCategories('test-calendar', range);

      const query = '?startDate=2026-03-29T00%3A00%3A00.000%2B01%3A00&endDate=2026-03-29T23%3A59%3A59.999%2B02%3A00';
      expect((ModelService.default.listModels as any).mock.calls).toEqual([
        [`/api/public/v1/calendar/test-calendar/events${query}`],
        [`/api/public/v1/calendar/test-calendar/categories${query}`],
      ]);
    });

    it('appends search query param when provided (>= 3 chars)', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });

      await store.loadCategories('test-calendar', { search: 'yoga' });

      expect(ModelService.default.listModels).toHaveBeenCalledWith(
        '/api/public/v1/calendar/test-calendar/categories?search=yoga',
      );
    });

    it('does not append search when shorter than 3 chars', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });

      await store.loadCategories('test-calendar', { search: 'yo' });

      expect(ModelService.default.listModels).toHaveBeenCalledWith(
        '/api/public/v1/calendar/test-calendar/categories',
      );
    });

    it('appends all filters together when provided', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });

      await store.loadCategories('test-calendar', {
        search: 'yoga class',
        startDate: '2025-11-15',
        endDate: '2025-11-21',
      });

      const callArg = (ModelService.default.listModels as any).mock.calls[0][0] as string;
      const url = new URL(callArg, 'http://localhost');
      expect(url.pathname).toBe('/api/public/v1/calendar/test-calendar/categories');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        search: 'yoga class',
        startDate: '2025-11-15T00:00:00.000+01:00',
        endDate: '2025-11-21T23:59:59.999+01:00',
      });
    });

    it('sets hasLoadedCategories to true after a successful fetch', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({ items: [] });

      expect(store.hasLoadedCategories).toBe(false);
      await store.loadCategories('test-calendar');
      expect(store.hasLoadedCategories).toBe(true);
    });

    it('does NOT set hasLoadedCategories to true when fetch fails', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockRejectedValue(new Error('boom'));

      // Suppress noisy error log
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await store.loadCategories('test-calendar');

      expect(store.hasLoadedCategories).toBe(false);
      expect(store.categoryError).toBe('Failed to load categories');

      errSpy.mockRestore();
    });

    it('parses eventCount from wire payload onto availableCategories', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({
        items: [
          makeCategoryPayload('cat-a', 5),
          makeCategoryPayload('cat-b', 0),
          makeCategoryPayload('cat-c'), // no eventCount field — defaults to 0
        ],
      });

      await store.loadCategories('test-calendar');

      expect(store.availableCategories).toHaveLength(3);
      expect(store.availableCategories[0].eventCount).toBe(5);
      expect(store.availableCategories[1].eventCount).toBe(0);
      expect(store.availableCategories[2].eventCount).toBe(0);
    });
  });

  describe('presentCategoryIds getter', () => {
    it('returns undefined before any fetch has occurred (first-fetch invariant)', () => {
      // Default state: hasLoadedCategories=false, isLoadingCategories=false
      expect(store.hasLoadedCategories).toBe(false);
      expect(store.isLoadingCategories).toBe(false);
      expect(store.presentCategoryIds).toBeUndefined();
    });

    it('returns undefined while categories are loading', () => {
      // Simulate mid-flight: isLoadingCategories=true (regardless of hasLoadedCategories)
      store.isLoadingCategories = true;
      store.hasLoadedCategories = true;
      // Even if some stale categories are sitting in state, the getter must hide them
      const cat = new EventCategory('cat-1', 'cal-1');
      cat.eventCount = 3;
      store.availableCategories = [cat];

      expect(store.presentCategoryIds).toBeUndefined();
    });

    it('returns ids of categories with eventCount > 0 after a successful fetch', () => {
      const present = new EventCategory('cat-present', 'cal-1');
      present.eventCount = 4;
      const absent = new EventCategory('cat-absent', 'cal-1');
      absent.eventCount = 0;
      const alsoPresent = new EventCategory('cat-also', 'cal-1');
      alsoPresent.eventCount = 1;

      store.hasLoadedCategories = true;
      store.isLoadingCategories = false;
      store.availableCategories = [present, absent, alsoPresent];

      expect(store.presentCategoryIds).toEqual(['cat-present', 'cat-also']);
    });

    it('treats missing eventCount as zero (excludes from present list)', () => {
      const cat = new EventCategory('cat-no-count', 'cal-1');
      // eventCount defaults to 0 on the model — explicitly verify
      expect(cat.eventCount).toBe(0);

      store.hasLoadedCategories = true;
      store.isLoadingCategories = false;
      store.availableCategories = [cat];

      expect(store.presentCategoryIds).toEqual([]);
    });

    it('returns empty array (not undefined) when fetch loaded zero categories', () => {
      store.hasLoadedCategories = true;
      store.isLoadingCategories = false;
      store.availableCategories = [];

      // Empty array is correct here: fetch completed and the answer is "no categories present"
      expect(store.presentCategoryIds).toEqual([]);
    });

    it('integrates end-to-end: undefined → ids after loadCategories resolves', async () => {
      const ModelService = await import('@/client/service/models');
      (ModelService.default.listModels as any).mockResolvedValue({
        items: [
          {
            id: 'cat-1',
            calendarId: 'cal-1',
            eventCount: 2,
            content: { en: { language: 'en', name: 'Music' } },
          },
          {
            id: 'cat-2',
            calendarId: 'cal-1',
            eventCount: 0,
            content: { en: { language: 'en', name: 'Sports' } },
          },
        ],
      });

      expect(store.presentCategoryIds).toBeUndefined();

      await store.loadCategories('test-calendar');

      expect(store.presentCategoryIds).toEqual(['cat-1']);
    });
  });

  describe('reloadWithFilters reloads categories', () => {
    it('reloads categories with the same date/search context as events', async () => {
      store.currentCalendarUrlName = 'test-calendar';
      store.setSearchQuery('yoga');
      store.setDateRange('2025-11-15', '2025-11-21');
      store.setSelectedCategories(['cat-selected']);

      const loadCategoriesSpy = vi.spyOn(store, 'loadCategories').mockResolvedValue();
      const loadEventsSpy = vi.spyOn(store, 'loadEvents').mockResolvedValue();

      await store.reloadWithFilters();

      expect(loadEventsSpy).toHaveBeenCalledWith('test-calendar', {
        search: 'yoga',
        categories: ['cat-selected'],
        startDate: '2025-11-15',
        endDate: '2025-11-21',
      });
      expect(loadCategoriesSpy).toHaveBeenCalledWith('test-calendar', {
        search: 'yoga',
        startDate: '2025-11-15',
        endDate: '2025-11-21',
      });
    });

    it('does NOT pass selectedCategoryIds to the categories endpoint', async () => {
      store.currentCalendarUrlName = 'test-calendar';
      store.setSelectedCategories(['cat-selected-a', 'cat-selected-b']);

      const loadCategoriesSpy = vi.spyOn(store, 'loadCategories').mockResolvedValue();
      vi.spyOn(store, 'loadEvents').mockResolvedValue();

      await store.reloadWithFilters();

      const passedFilters = loadCategoriesSpy.mock.calls[0][1] as Record<string, unknown> | undefined;
      expect(passedFilters).toBeDefined();
      expect(passedFilters).not.toHaveProperty('categories');
    });

    it('falls back to the calendar default date window when no dates are set', async () => {
      // Regression: without this fallback the categories endpoint counted
      // events across all time on initial load, so every pill rendered as
      // active even when the default window had no events for some categories.
      store.currentCalendarUrlName = 'test-calendar';
      store.calendarDefaultDateRange = '2weeks';

      const loadCategoriesSpy = vi.spyOn(store, 'loadCategories').mockResolvedValue();
      const loadEventsSpy = vi.spyOn(store, 'loadEvents').mockResolvedValue();

      await store.reloadWithFilters();

      const eventsFilters = loadEventsSpy.mock.calls[0][1] as Record<string, unknown>;
      const categoryFilters = loadCategoriesSpy.mock.calls[0][1] as Record<string, unknown>;

      expect(eventsFilters.startDate).toBeDefined();
      expect(eventsFilters.endDate).toBeDefined();
      expect(categoryFilters.startDate).toBe(eventsFilters.startDate);
      expect(categoryFilters.endDate).toBe(eventsFilters.endDate);
    });

    it('omits search from category filters when shorter than 3 chars', async () => {
      store.currentCalendarUrlName = 'test-calendar';
      store.setSearchQuery('yo');
      store.setDateRange('2025-11-15', '2025-11-21');

      const loadCategoriesSpy = vi.spyOn(store, 'loadCategories').mockResolvedValue();
      vi.spyOn(store, 'loadEvents').mockResolvedValue();

      await store.reloadWithFilters();

      expect(loadCategoriesSpy).toHaveBeenCalledWith('test-calendar', {
        startDate: '2025-11-15',
        endDate: '2025-11-21',
      });
    });

    it('does not call loadCategories if no calendar is set', async () => {
      store.currentCalendarUrlName = null;

      const loadCategoriesSpy = vi.spyOn(store, 'loadCategories').mockResolvedValue();

      await store.reloadWithFilters();

      expect(loadCategoriesSpy).not.toHaveBeenCalled();
    });
  });

  describe('loadCalendar action', () => {
    const calendarPayload = {
      id: 'cal-1',
      urlName: 'test-calendar',
      defaultDateRange: '1month',
      defaultEventImage: { id: 'media-1', mimeType: 'image/jpeg' },
      content: {
        en: { name: 'Test Calendar', description: 'Desc', imageAlt: 'A packed room' },
        fr: { name: 'Calendrier', description: 'Desc', imageAlt: 'Une salle comble' },
      },
    };

    it('retains the loaded calendar as a hydrated model carrying translated alt text', async () => {
      vi.mocked(ModelService.getModel).mockResolvedValue(calendarPayload);

      await store.loadCalendar('test-calendar');

      expect(store.currentCalendar).toBeInstanceOf(Calendar);
      expect(store.currentCalendar?.urlName).toBe('test-calendar');
      expect(store.currentCalendar?.content('en').imageAlt).toBe('A packed room');
      expect(store.currentCalendar?.content('fr').imageAlt).toBe('Une salle comble');
    });

    it('still extracts the default event image and date range', async () => {
      vi.mocked(ModelService.getModel).mockResolvedValue(calendarPayload);

      await store.loadCalendar('test-calendar');

      expect(store.defaultEventImage).toBeInstanceOf(Media);
      expect(store.defaultEventImage?.id).toBe('media-1');
      expect(store.defaultEventImage?.mimeType).toBe('image/jpeg');
      expect(store.calendarDefaultDateRange).toBe('1month');
    });

    it('exposes the default event image as the loaded calendar\'s own image', async () => {
      // Regression: the image was once stored beside the calendar as the raw
      // public projection while the calendar carried a hydrated Media. Two
      // representations of one value meant the image could drift from the
      // calendar whose alt text describes it.
      vi.mocked(ModelService.getModel).mockResolvedValue(calendarPayload);

      await store.loadCalendar('test-calendar');

      expect(store.defaultEventImage).toBe(store.currentCalendar?.defaultEventImage);
    });

    it('does not re-fetch a calendar the service has already loaded', async () => {
      // The page fetches the calendar before asking the store to load its
      // settings; both must end up with one fetch and one Calendar instance.
      vi.mocked(ModelService.getModel).mockResolvedValue(calendarPayload);

      const calendar = await new CalendarService().getCalendarByUrlName('test-calendar');
      await store.loadCalendar('test-calendar');

      expect(ModelService.getModel).toHaveBeenCalledTimes(1);

      // Same underlying Calendar, not a second hydration of the same payload.
      // Identity is asserted by mutation rather than toBe, because the store
      // hands back a reactive proxy of the object the service returned.
      calendar!.description = 'edited through the service instance';
      expect(store.currentCalendar?.description).toBe('edited through the service instance');
    });

    it('clears the retained calendar when the load fails', async () => {
      vi.mocked(ModelService.getModel).mockResolvedValue(calendarPayload);
      await store.loadCalendar('test-calendar');
      expect(store.currentCalendar).not.toBeNull();

      vi.mocked(ModelService.getModel).mockRejectedValue(new Error('network down'));
      vi.spyOn(console, 'error').mockImplementation(() => {});

      // A different calendar, because the service caches by url name: a repeat
      // load of one already in hand cannot fail. What must never happen is the
      // previous calendar staying behind as the current one — that is how
      // calendar A's alt text would end up describing calendar B's image.
      await store.loadCalendar('other-calendar');

      expect(store.currentCalendar).toBeNull();
      expect(store.defaultEventImage).toBeNull();
    });

    it('clears the retained calendar on clearAll', async () => {
      vi.mocked(ModelService.getModel).mockResolvedValue(calendarPayload);
      await store.loadCalendar('test-calendar');

      store.clearAll();

      expect(store.currentCalendar).toBeNull();
      expect(store.defaultEventImage).toBeNull();
    });

    it('drops the retained calendar when the url name changes', async () => {
      vi.mocked(ModelService.getModel).mockResolvedValue(calendarPayload);
      store.setCurrentCalendar('test-calendar');
      await store.loadCalendar('test-calendar');
      expect(store.currentCalendar).not.toBeNull();

      store.setCurrentCalendar('another-calendar');

      expect(store.currentCalendar).toBeNull();
      expect(store.defaultEventImage).toBeNull();
    });
  });
});
