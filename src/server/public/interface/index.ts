import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { EventCategory } from '@/common/model/event_category';
import { EventSeries } from '@/common/model/event_series';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import CalendarEventInstance from '@/common/model/event_instance';
import CalendarInterface, { type UpcomingOccurrencesResult } from '@/server/calendar/interface';
import PublicCalendarService from '@/server/public/service/calendar';

/**
 * Public interface for calendar operations
 *
 * This interface provides public access to calendar functionality
 * while respecting domain boundaries through dependency injection.
 */
export default class PublicCalendarInterface {
  private calendarInterface: CalendarInterface;
  private publicCalendarService: PublicCalendarService;

  constructor(
    private eventBus: EventEmitter,
    calendarInterface: CalendarInterface,
  ) {
    this.calendarInterface = calendarInterface;
    this.publicCalendarService = new PublicCalendarService(calendarInterface);
  }

  async getCalendarByName(name: string): Promise<Calendar|null> {
    return this.calendarInterface.getCalendarByName(name);
  }

  /** Proxy — see WidgetDomainService.getFrameAncestors for semantics. */
  async getWidgetFrameAncestors(urlName: string): Promise<string> {
    return this.calendarInterface.getWidgetFrameAncestors(urlName);
  }

  /** Proxy — see CalendarService.listPublicCalendars for semantics. */
  async listPublicCalendars(): Promise<Array<{ calendar: Calendar; lastEventActivity: Date | null }>> {
    return this.calendarInterface.listPublicCalendars();
  }

  async listEventInstances(calendar: Calendar): Promise<CalendarEventInstance[]> {
    return this.publicCalendarService.listEventInstances(calendar);
  }

  async getEventById(eventId: string, displayCalendarId?: string): Promise<CalendarEvent> {
    return this.calendarInterface.getEventById(eventId, displayCalendarId);
  }

  /** Proxy — see EventService.isEventVisibleOnCalendar for semantics. */
  async isEventVisibleOnCalendar(eventId: string, calendarId: string): Promise<boolean> {
    return this.calendarInterface.isEventVisibleOnCalendar(eventId, calendarId);
  }

  /**
   * Get a single event instance with full schedule and location content data.
   * Returns schedule data with human-readable recurrence text and
   * location content with accessibilityInfo for the public detail page.
   */
  async getEventInstanceById(instanceId: string): Promise<CalendarEventInstance|null> {
    return this.publicCalendarService.getEventInstanceById(instanceId);
  }

  /**
   * Find or materialize an event instance by (eventId, startTime) for the
   * public detail page. Delegates to the calendar domain via its interface;
   * Public domain does not import calendar services directly.
   *
   * @param displayCalendarId - Optional display calendar id (resolved from a
   *   `?calendar=urlName` query param by the handler). Forwarded so reposted
   *   events show the display calendar's category mappings.
   */
  async findOrMaterializeInstanceWithDetails(
    eventId: string,
    startTime: DateTime,
    displayCalendarId?: string,
  ): Promise<CalendarEventInstance | null> {
    return this.publicCalendarService.findOrMaterializeInstanceWithDetails(eventId, startTime, displayCalendarId);
  }

  /**
   * Proxy — see EventInstanceService.findSameDayOccurrence. Lets the public
   * event page send an outdated dated link to the occurrence that replaced it.
   */
  async findSameDayOccurrence(event: CalendarEvent, startTime: DateTime): Promise<DateTime | null> {
    return this.calendarInterface.findSameDayOccurrence(event, startTime);
  }

  /**
   * Proxy — see EventInstanceService.listUpcomingOccurrences. A pass-through:
   * no filtering or defaulting here, so every state (active, cancelled-shown,
   * hidden) comes back. Callers filter `result.occurrences` themselves; the
   * meta-tag code reads only `.start` of the first entry whose
   * `state === 'active'`.
   */
  async listUpcomingOccurrences(
    event: CalendarEvent,
    afterDate: DateTime,
    limit: number,
  ): Promise<UpcomingOccurrencesResult> {
    return this.calendarInterface.listUpcomingOccurrences(event, afterDate, limit);
  }

  async listCategoriesForCalendar(
    calendar: Calendar,
    options?: { startDate?: string; endDate?: string; search?: string },
  ): Promise<Array<{category: EventCategory, eventCount: number}>> {
    return this.publicCalendarService.listCategoriesForCalendar(calendar, options);
  }

  async listEventInstancesWithCategoryFilter(calendar: Calendar, categoryIds: string[]): Promise<CalendarEventInstance[]> {
    return this.publicCalendarService.listEventInstancesWithCategoryFilter(calendar, categoryIds);
  }

  async listEventInstancesWithFilters(calendar: Calendar, options: {
    search?: string;
    categories?: string[];
    startDate?: string;
    endDate?: string;
  }): Promise<CalendarEventInstance[]> {
    return this.publicCalendarService.listEventInstancesWithFilters(calendar, options);
  }

  // Series operations

  /**
   * Get all series for a calendar with their event counts.
   *
   * @param calendar - The calendar to retrieve series for
   * @returns Array of objects with series and eventCount
   */
  async listSeriesForCalendar(calendar: Calendar): Promise<Array<{series: EventSeries, eventCount: number}>> {
    const [seriesList, statsMap] = await Promise.all([
      this.calendarInterface.getSeriesForCalendar(calendar.id),
      this.calendarInterface.getSeriesStats(calendar.id),
    ]);

    return seriesList.map(series => ({
      series,
      eventCount: statsMap.get(series.id) ?? 0,
    }));
  }

  /**
   * Get a series by its URL name within a calendar.
   *
   * @param calendarId - The calendar ID to search within
   * @param urlName - The URL name of the series
   * @returns The EventSeries
   */
  async getSeriesByUrlName(calendarId: string, urlName: string): Promise<EventSeries> {
    return this.calendarInterface.getSeriesByUrlName(calendarId, urlName);
  }

  /**
   * Get all events belonging to a series, with optional pagination.
   *
   * @param seriesId - The ID of the series
   * @param calendarId - Optional calendar ID to verify scope
   * @param limit - Maximum number of events to return (default 20, max 100)
   * @param offset - Number of events to skip (default 0)
   * @returns Paginated array of CalendarEvent
   */
  async getSeriesEvents(
    seriesId: string,
    calendarId?: string,
    limit: number = 20,
    offset: number = 0,
  ): Promise<{events: CalendarEvent[], total: number}> {
    const allEvents = await this.calendarInterface.getSeriesEvents(seriesId, calendarId);
    const total = allEvents.length;
    const events = allEvents.slice(offset, offset + limit);
    return { events, total };
  }

}
