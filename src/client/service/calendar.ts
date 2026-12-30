import axios from 'axios';
import { Calendar, DefaultDateRange } from '@/common/model/calendar';
import { CalendarEvent, type EventAudience } from '@/common/model/events';
import { CalendarEditor } from '@/common/model/calendar_editor';
import { CalendarInfo } from '@/common/model/calendar_info';
import { WidgetConfig } from '@/common/model/widget_config';
import ModelService from '@/client/service/models';
import {
  UrlNameAlreadyExistsError,
  InvalidUrlNameError,
  CalendarNotFoundError,
  CalendarExportError,
} from '@/common/exceptions/calendar';
import { CalendarEditorPermissionError, EditorAlreadyExistsError, EditorNotFoundError } from '@/common/exceptions/editor';
import {
  UnauthenticatedError,
  UnknownError,
  EmptyValueError,
  AccountInviteAlreadyExistsError,
  AccountInvitationPermissionError,
} from '@/common/exceptions';
import { ValidationError } from '@/common/exceptions/base';
import { RateLimitError } from '@/common/exceptions/report';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { validateAndEncodeId, handleApiError } from '@/client/service/utils';
import { currentAccountId } from '@/client/service/authn';

import {
  BulkEventsNotFoundError,
  CategoriesNotFoundError,
  MixedCalendarEventsError,
  InsufficientCalendarPermissionsError,
} from '@/common/exceptions/calendar';

/**
 * Reads the saved filename from a Content-Disposition header value, preferring
 * the RFC 5987 `filename*` form. Returns null unless the name is a bare
 * `*.ics` file name (no path separator or control character), since it feeds
 * a download link.
 */
function filenameFromDisposition(header: unknown): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  let name: string | null = null;
  const extended = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(header);
  if (extended) {
    try {
      name = decodeURIComponent(extended[1]);
    }
    catch {
      name = null;
    }
  }
  if (name === null) {
    const quoted = /(?:^|[;\s])filename\s*=\s*"([^"]*)"/i.exec(header);
    name = quoted ? quoted[1] : null;
  }
  // eslint-disable-next-line no-control-regex
  return name !== null && /^[^\\/\x00-\x1f]+\.ics$/.test(name) ? name : null;
}

const errorMap = {
  UrlNameAlreadyExistsError,
  InvalidUrlNameError,
  CalendarNotFoundError,
  CalendarEditorPermissionError,
  CalendarExportError,
  ValidationError,
  RateLimitError,
  EditorAlreadyExistsError,
  EditorNotFoundError,
  BulkEventsNotFoundError,
  CategoriesNotFoundError,
  MixedCalendarEventsError,
  InsufficientCalendarPermissionsError,
  UnauthenticatedError,
  UnknownError,
  AccountInviteAlreadyExistsError,
  AccountInvitationPermissionError,
};

/**
 * In-flight loads keyed by store instance, so concurrent callers for the same
 * account share one request. A load for another account is never shared.
 */
const inFlightLoads = new WeakMap<object, { accountId: string | null; promise: Promise<CalendarInfo[]> }>();

export default class CalendarService {
  store: ReturnType<typeof useCalendarStore>;

  constructor(store: ReturnType<typeof useCalendarStore> = useCalendarStore()) {
    this.store = store;
  }

  /**
   * Load every calendar the account owns or edits into the store, once.
   * Concurrent callers share the same request. Pass `forceLoad` after a
   * change the store cannot apply locally. A store loaded for a different
   * account (another account signed in through the session-expired modal,
   * with no logout between) is reset, list and selection, before refetching,
   * so a failed refetch leaves nothing of the previous account behind. An
   * expired or absent token keeps the store as loaded (list, account and
   * selection) until a signed-in account differs.
   * @returns Promise<Array<CalendarInfo>> The calendars with relationship info
   */
  async ensureCalendarsLoaded(forceLoad = false): Promise<CalendarInfo[]> {
    const accountId = currentAccountId();
    if (accountId !== null && this.store.loaded && (this.store.accountId ?? null) !== accountId) {
      this.store.resetCalendars();
    }
    if (!forceLoad && this.store.loaded) {
      return this.store.calendarInfos;
    }
    const existing = inFlightLoads.get(this.store);
    if (existing && !forceLoad && existing.accountId === accountId) {
      return existing.promise;
    }
    const pending: Promise<CalendarInfo[]> = this.fetchCalendarInfos(accountId).finally(() => {
      // A forced or other-account load may have replaced this entry; only clear our own.
      if (inFlightLoads.get(this.store)?.promise === pending) {
        inFlightLoads.delete(this.store);
      }
    });
    inFlightLoads.set(this.store, { accountId, promise: pending });
    return pending;
  }

  /**
   * Fetch the account's calendars with relationship and replace the store's list.
   */
  private async fetchCalendarInfos(accountId: string | null): Promise<CalendarInfo[]> {
    try {
      const calendarsData = await ModelService.listModels('/api/v1/calendars');
      const infos = calendarsData.items.map((data) => CalendarInfo.fromObject(data));
      // A load that finishes after another account signed in must not overwrite the store.
      // A request started with no session can only complete through the
      // session-expired modal's same-account replay (a different account
      // aborts the queue), so the account signed in when it resolves owns it.
      const owner = currentAccountId();
      if (accountId === null || owner === accountId) {
        this.store.setCalendarInfos(infos, owner);
      }
      return infos;
    }
    catch (error) {
      console.error('Error loading calendars:', error);
      throw error;
    }
  }

  /**
   * Bare calendars, loading if needed. Kept for existing callers.
   * @returns Promise<Array<Calendar>> The list of calendars
   */
  async loadCalendars(forceLoad?: boolean): Promise<Array<Calendar>> {
    await this.ensureCalendarsLoaded(forceLoad ?? false);
    return this.store.calendars;
  }

  /**
   * Create a new calendar with the given name, optional title and optional description
   * @param urlName The URL name for the calendar
   * @param title Optional display title for the calendar
   * @param description Optional description, sent beside the title; blank is not sent
   * @returns Promise<Calendar> The newly created calendar
   */
  async createCalendar(urlName: string, title?: string, description?: string): Promise<Calendar> {
    if (!urlName || urlName.trim() === '') {
      throw new EmptyValueError('urlName is empty');
    }

    try {
      const calendar = new Calendar(undefined, urlName.trim());

      // Set calendar title in content if provided
      if (title && title.trim()) {
        const content = calendar.content('en');
        content.name = title.trim();
      }

      // Set calendar description in the same content as the title if provided
      if (description && description.trim()) {
        const content = calendar.content('en');
        content.description = description.trim();
      }

      const createdCalendar = await ModelService.createModel(
        calendar,
        '/api/v1/calendars',
      );
      const newCalendar = Calendar.fromObject(createdCalendar);

      // Add the new calendar to the store
      this.store.addCalendar(newCalendar);

      return newCalendar;
    }
    catch (error: unknown) {
      console.error('Error creating calendar:', error);
      handleApiError(error, errorMap);
    }
  }

  /**
   * Get a calendar by its URL name
   * @param urlName The URL name of the calendar
   * @returns Promise<Calendar|null> The calendar or null if not found
   */
  async getCalendarByUrlName(urlName: string): Promise<Calendar | null> {

    // Ensure calendars are loaded
    await this.loadCalendars();

    return this.store.getCalendarByUrlName(urlName);
  }
  /**
   * Get a calendar by its ID
   * @param calendarId The ID of the calendar
   * @returns Promise<Calendar|null> The calendar or null if not found
   */
  async getCalendarById(calendarId: string): Promise<Calendar | null> {
    // Ensure calendars are loaded
    await this.loadCalendars();

    return this.store.getCalendarById(calendarId);
  }

  /**
   * Updates a calendar on the server and in the store
   * @param calendar The calendar to update
   * @returns Promise<Calendar> The updated calendar
   */
  async updateCalendar(calendar: Calendar): Promise<Calendar> {
    try {
      const updatedCalendarData = await ModelService.updateModel(
        calendar,
        '/api/v1/calendars',
      );
      const updatedCalendar = Calendar.fromObject(updatedCalendarData);

      // Update the store
      this.store.updateCalendar(updatedCalendar);

      return updatedCalendar;
    }
    catch (error) {
      console.error('Error updating calendar:', error);
      throw error;
    }
  }

  /**
   * Deletes a calendar from the server and removes it from the store
   * @param calendar The calendar to delete
   * @returns Promise<void>
   */
  async deleteCalendar(calendar: Calendar): Promise<void> {
    try {
      await ModelService.deleteModel(calendar, '/api/v1/calendars');

      // Remove from the store
      this.store.removeCalendar(calendar);
    }
    catch (error) {
      console.error('Error deleting calendar:', error);
      throw error;
    }
  }

  /**
   * List all editors and pending invitations for a calendar
   * @param calendarId The ID of the calendar
   * @returns Promise<{activeEditors: CalendarEditor[], pendingInvitations: any[]}> Enhanced editors data
   */
  async listCalendarEditors(calendarId: string): Promise<{activeEditors: CalendarEditor[], pendingInvitations: any[]}> {
    try {
      const encodedId = validateAndEncodeId(calendarId, 'Calendar ID');
      const response = await axios.get(`/api/v1/calendars/${encodedId}/editors`);
      return {
        activeEditors: response.data.activeEditors.map((editor: Record<string, any>) => CalendarEditor.fromObject(editor)),
        pendingInvitations: response.data.pendingInvitations || [],
      };
    }
    catch (error: unknown) {
      console.error('Error listing calendar editors:', error);
      handleApiError(error, errorMap);
    }
  }

  /**
   * Grant edit access to a user for a calendar
   * @param calendarId The ID of the calendar
   * @param email The email address of the person to add
   * @returns Promise<CalendarEditor> The created editor relationship
   */
  async grantEditAccess(calendarId: string, email: string): Promise<CalendarEditor> {
    if (!email || email.trim() === '') {
      throw new EmptyValueError('email is empty');
    }

    try {
      const encodedId = validateAndEncodeId(calendarId, 'Calendar ID');
      const response = await axios.post(`/api/v1/calendars/${encodedId}/editors`, {
        email: email.trim(),
      });
      return CalendarEditor.fromObject(response.data);
    }
    catch (error: unknown) {
      console.error('Error granting edit access:', error);
      handleApiError(error, errorMap);
    }
  }

  /**
   * Revoke edit access from a user for a calendar
   * @param calendarId The ID of the calendar
   * @param editorId The ID of the editor record to revoke access from
   * @returns Promise<void>
   */
  async revokeEditAccess(calendarId: string, editorId: string): Promise<void> {
    // Validate editorId first with the expected error message
    if (!editorId || !editorId.trim()) {
      throw new EmptyValueError('editorId is empty');
    }

    try {
      const encodedCalendarId = validateAndEncodeId(calendarId, 'Calendar ID');
      const encodedEditorId = validateAndEncodeId(editorId, 'Editor ID');
      await axios.delete(`/api/v1/calendars/${encodedCalendarId}/editors/${encodedEditorId}`);
    }
    catch (error: unknown) {
      console.error('Error revoking edit access:', error);
      handleApiError(error, errorMap);
    }
  }

  /**
   * Leave a calendar the signed-in account edits: revoke the account's own
   * edit access, then drop the calendar from the store and, if it was the
   * current calendar, forget that selection. Needs only the account's own ID,
   * not the editor list, which the server shows to the owner alone. The
   * store is changed only after the server has agreed.
   * @param calendar The calendar to leave
   * @returns Promise<void>
   */
  async leaveCalendar(calendar: Calendar): Promise<void> {
    const accountId = currentAccountId();
    if (!accountId) {
      throw new EmptyValueError('no signed-in account');
    }
    await this.revokeEditAccess(calendar.id, accountId);
    this.store.removeCalendar(calendar);
    if (this.store.selectedCalendarId === calendar.id) {
      this.store.setSelectedCalendar(null);
    }
  }

  /**
   * Cancel a pending invitation for a calendar
   * @param calendarId The ID of the calendar
   * @param invitationId The ID of the invitation to cancel
   * @returns Promise<void>
   */
  async cancelInvitation(calendarId: string, invitationId: string): Promise<void> {
    try {
      const encodedCalendarId = validateAndEncodeId(calendarId, 'Calendar ID');
      const encodedInvitationId = validateAndEncodeId(invitationId, 'Invitation ID');
      await axios.delete(`/api/v1/calendars/${encodedCalendarId}/invitations/${encodedInvitationId}`);
    }
    catch (error: unknown) {
      console.error('Error canceling invitation:', error);
      handleApiError(error, errorMap);
    }
  }

  /**
   * Resend a pending invitation for a calendar
   * @param calendarId The ID of the calendar
   * @param invitationId The ID of the invitation to resend
   * @returns Promise<void>
   */
  async resendInvitation(calendarId: string, invitationId: string): Promise<void> {
    try {
      const encodedCalendarId = validateAndEncodeId(calendarId, 'Calendar ID');
      const encodedInvitationId = validateAndEncodeId(invitationId, 'Invitation ID');
      await axios.post(`/api/v1/calendars/${encodedCalendarId}/invitations/${encodedInvitationId}/resend`);
    }
    catch (error: unknown) {
      console.error('Error resending invitation:', error);
      handleApiError(error, errorMap);
    }
  }


  /**
   * Assign categories to multiple events in bulk
   * @param eventIds Array of event IDs to assign categories to
   * @param categoryIds Array of category IDs to assign
   * @param calendarId The calendar being managed (needed for reposted events)
   * @returns Promise<CalendarEvent[]> Array of updated events with their categories
   */
  async bulkAssignCategories(eventIds: string[], categoryIds: string[], calendarId?: string): Promise<CalendarEvent[]> {
    if (!Array.isArray(eventIds) || eventIds.length === 0) {
      throw new EmptyValueError('eventIds must be a non-empty array');
    }

    if (!Array.isArray(categoryIds) || categoryIds.length === 0) {
      throw new EmptyValueError('categoryIds must be a non-empty array');
    }

    try {
      const response = await axios.post('/api/v1/events/bulk-assign-categories', {
        eventIds,
        categoryIds,
        ...(calendarId ? { calendarId } : {}),
      });

      return response.data.map((eventData: Record<string, any>) => CalendarEvent.fromObject(eventData));
    }
    catch (error: unknown) {
      console.error('Error in bulk category assignment:', error);
      handleApiError(error, errorMap);
    }
  }

  /**
   * Replace all category assignments for a single event
   * @param eventId The ID of the event to update
   * @param categoryIds Array of category IDs to assign (empty array clears all)
   * @param calendarId Optional calendar context for disambiguating repost edits
   *   when the user owns both the event's source calendar and a repost-target calendar.
   * @returns Promise<CalendarEvent> The updated event with its categories
   */
  async replaceEventCategories(
    eventId: string,
    categoryIds: string[],
    calendarId?: string,
  ): Promise<CalendarEvent> {
    try {
      const body: { categoryIds: string[]; calendarId?: string } = { categoryIds };
      if (calendarId) {
        body.calendarId = calendarId;
      }
      const response = await axios.put(`/api/v1/events/${eventId}/categories`, body);
      return CalendarEvent.fromObject(response.data);
    }
    catch (error: unknown) {
      console.error('Error replacing event categories:', error);
      handleApiError(error, errorMap);
    }
  }

  /**
   * Update calendar settings including content translations
   *
   * The three content fields are not symmetric on the server: `name` and
   * `description` are left alone when absent, while `imageAlt` is replaced —
   * an omitted value clears the stored column. A caller that sends content at
   * all must therefore send `imageAlt` for every language it sends, or it
   * erases alt text it never meant to touch.
   *
   * A `null` entry deletes that language's stored translation; a language
   * left out of `content` is not touched.
   *
   * @param calendarId The ID of the calendar
   * @param settings The settings to update
   * @returns Promise<Calendar> The updated calendar
   */
  async updateCalendarSettings(
    calendarId: string,
    settings: {
      defaultDateRange?: DefaultDateRange;
      defaultEventImageId?: string | null;
      listed?: boolean;
      defaultEventAudience?: EventAudience;
      content?: Record<string, { name?: string; description?: string; imageAlt?: string } | null>;
    },
  ): Promise<Calendar> {
    try {
      const encodedId = validateAndEncodeId(calendarId, 'Calendar ID');
      const response = await axios.patch(`/api/v1/calendars/${encodedId}/settings`, settings);
      const updatedCalendar = Calendar.fromObject(response.data);

      // Update the store
      this.store.updateCalendar(updatedCalendar);

      return updatedCalendar;
    }
    catch (error: unknown) {
      console.error('Error updating calendar settings:', error);
      handleApiError(error, errorMap);
    }
  }

  /**
   * Fetch the widget display configuration for a calendar.
   * Returns defaults if no stored configuration exists.
   *
   * @param calendarId - The ID of the calendar
   * @returns The widget configuration
   */
  async getWidgetConfig(calendarId: string): Promise<WidgetConfig> {
    const encodedId = validateAndEncodeId(calendarId, 'Calendar ID');
    const response = await axios.get(`/api/v1/calendars/${encodedId}/widget/config`);
    return WidgetConfig.fromObject(response.data);
  }

  /**
   * Save the widget display configuration for a calendar.
   *
   * @param calendarId - The ID of the calendar
   * @param config - The widget configuration to save
   * @returns The saved widget configuration
   */
  async setWidgetConfig(calendarId: string, config: WidgetConfig): Promise<WidgetConfig> {
    const encodedId = validateAndEncodeId(calendarId, 'Calendar ID');
    const response = await axios.put(`/api/v1/calendars/${encodedId}/widget/config`, config.toObject());
    return WidgetConfig.fromObject(response.data);
  }

  /**
   * The languages a calendar can be exported in, in the server's order.
   * Owner only. Never empty: a body that is not a non-empty list of strings
   * throws UnknownError, so a caller never renders an empty picker.
   *
   * @param calendarId - The ID of the calendar
   * @returns The language codes
   */
  async getExportLanguages(calendarId: string): Promise<string[]> {
    const encodedId = validateAndEncodeId(calendarId, 'Calendar ID');
    let data: unknown;
    try {
      const response = await axios.get(`/api/v1/calendars/${encodedId}/export/languages`);
      data = response.data;
    }
    catch (error: unknown) {
      handleApiError(error, errorMap);
    }
    const languages = (data as { languages?: unknown } | null)?.languages;
    if (!Array.isArray(languages) || languages.length === 0
      || !languages.every((code) => typeof code === 'string')) {
      throw new UnknownError();
    }
    return languages;
  }

  /**
   * Fetch a calendar's own events as one iCalendar file in `lang`. Owner only.
   *
   * No `responseType` is set on purpose: axios then tries JSON.parse on every
   * body and keeps the string when that fails, so a 200 yields the .ics text
   * while an error body arrives parsed for handleApiError to read.
   *
   * @param calendarId - The ID of the calendar
   * @param lang - The language to export in; one of getExportLanguages' codes
   * @returns The file's text, the number of events in it (null when the
   *   server did not say), and the filename the server named in
   *   Content-Disposition (`calendar-<lang>.ics` when absent or unusable)
   */
  async exportCalendar(calendarId: string, lang: string): Promise<{ ics: string; eventCount: number | null; filename: string }> {
    const encodedId = validateAndEncodeId(calendarId, 'Calendar ID');
    try {
      const response = await axios.get(`/api/v1/calendars/${encodedId}/export`, { params: { lang } });
      const header = response.headers?.['x-pavillion-event-count'];
      const count = typeof header === 'string' && /^\d+$/.test(header.trim()) ? Number(header) : null;
      const filename = filenameFromDisposition(response.headers?.['content-disposition']) ?? `calendar-${lang}.ics`;
      return { ics: String(response.data), eventCount: count, filename };
    }
    catch (error: unknown) {
      handleApiError(error, errorMap);
    }
  }
}
