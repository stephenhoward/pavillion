/**
 * Federation Test API Helpers
 *
 * This file provides helper functions for programmatic test data setup
 * via direct API calls. These bypass the UI to quickly set up test scenarios.
 *
 * All functions use fetch() to make HTTP requests to the Pavillion API.
 * They require an authentication token obtained via getToken().
 *
 * Usage pattern:
 *   1. Get a token: const token = await getToken(INSTANCE_ALICE, email, password)
 *   2. Create test data: const calendar = await createCalendar(INSTANCE_ALICE, token, {...})
 *   3. Perform federation action: await followCalendar(INSTANCE_BOB, token, ...)
 */

import { InstanceConfig } from './instances';
import https from 'https';

// Create an HTTPS agent that accepts self-signed certificates for local testing
const httpsAgent = new https.Agent({
  rejectUnauthorized: false,
});

/**
 * Calendar data for API creation
 */
export interface CalendarData {
  /** URL-friendly name for the calendar (e.g., 'community_events') */
  urlName: string;
  /** Display content with language-specific names */
  content?: {
    en?: {
      name: string;
    };
  };
}

/**
 * Event data for API creation
 */
export interface EventData {
  /** ID of the calendar this event belongs to */
  calendarId: string;
  /** Event content with language-specific details */
  content?: {
    en?: {
      title: string;
      description?: string;
    };
  };
  /** Start time in ISO 8601 format */
  startTime: string;
  /** End time in ISO 8601 format */
  endTime: string;
  /** Location information */
  location?: {
    name?: string;
    address?: string;
  };
}

/**
 * Start and end times for a one-off event a whole number of days from now,
 * at a fixed UTC hour. A negative `daysFromNow` gives an event that has
 * already ended.
 *
 * Use this instead of a literal date: auto-repost skips an event whose every
 * occurrence has ended, so a fixed date turns a repost test into a skip test
 * once the calendar passes it.
 *
 * @param daysFromNow - Days from today; negative for the past
 * @param startHourUtc - Hour of day (UTC) the event starts
 * @param durationHours - How long the event lasts
 * @returns The `startTime` / `endTime` pair for {@link EventData}
 */
export function eventTimes(
  daysFromNow: number,
  startHourUtc: number,
  durationHours = 2,
): Pick<EventData, 'startTime' | 'endTime'> {
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + daysFromNow);
  start.setUTCHours(startHourUtc, 0, 0, 0);
  const end = new Date(start.getTime() + durationHours * 60 * 60 * 1000);
  return { startTime: start.toISOString(), endTime: end.toISOString() };
}

/**
 * Calendar response from the API
 */
export interface CalendarResponse {
  id: string;
  urlName: string;
  content: Record<string, { name: string }>;
}

/**
 * Event response from the API
 */
export interface EventResponse {
  id: string;
  calendarId: string;
  content: Record<string, { title: string; description?: string }>;
  startTime: string;
  endTime: string;
}

/**
 * Follow relationship - represents a calendar the local calendar is following
 * The calendarActorId is in format: calendar_name@domain
 */
export interface FollowResponse {
  id: string;
  calendarActorId: string;
  calendarId: string;
  repostPolicy: string;
}

/**
 * Follower relationship - represents a calendar following the local calendar
 * The calendarActorId is in format: calendar_name@domain
 */
export interface FollowerResponse {
  id: string;
  calendarActorId: string;
  calendarId: string;
}

/**
 * Data for creating an admin-initiated moderation report
 */
export interface AdminReportData {
  /** Local event UUID on the reporting instance (NOT the remote event IRI) */
  eventId: string;
  /** Report category (e.g. 'spam', 'inappropriate', 'misleading', 'harassment') */
  category: string;
  /** Free-text explanation of the report */
  description?: string;
  /** Triage priority — required by the admin report API ('low' | 'medium' | 'high') */
  priority: string;
}

/**
 * A moderation report as returned by the admin and calendar-owner report APIs.
 *
 * Fields common to `Report.toAdminObject()` and `Report.toOwnerObject()`;
 * the calendar-owner queue is the surface a federated (inbound Flag) report
 * lands on, so both serializations are covered by this shape.
 */
export interface ReportResponse {
  id: string;
  eventId: string;
  calendarId: string | null;
  category: string;
  description: string;
  status: string;
  reporterType: string;
  forwardedFromInstance: string | null;
  forwardedToActorUri: string | null;
  forwardStatus: string | null;
}

/**
 * Get an authentication token for API calls
 *
 * Authenticates with the Pavillion API and returns a JWT token that
 * can be used for subsequent authenticated API calls.
 *
 * Note: The Pavillion API uses /api/auth/v1/login for authentication,
 * which is separate from the /api/v1/ prefix used for other API routes.
 *
 * @param instance - The instance configuration to authenticate against
 * @param email - Email address of the user
 * @param password - Password of the user
 * @returns JWT token string
 * @throws Error if authentication fails
 *
 * @example
 * const token = await getToken(INSTANCE_ALICE, 'admin@pavillion.dev', 'admin');
 */
export async function getToken(
  instance: InstanceConfig,
  email: string,
  password: string,
): Promise<string> {
  // Pavillion uses /api/auth/v1/login for authentication
  const response = await fetch(`${instance.baseUrl}/api/auth/v1/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email, password }),
    // @ts-ignore - agent is not in the TypeScript types but works at runtime
    agent: httpsAgent,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to authenticate: ${response.status} ${errorText}`);
  }

  const token = await response.text();
  return token;
}

/**
 * Create a calendar on the specified instance
 *
 * Creates a new calendar using the Pavillion API. The calendar will
 * have an ActivityPub actor that can be discovered via WebFinger.
 *
 * @param instance - The instance to create the calendar on
 * @param token - Authentication token from getToken()
 * @param calendarData - Calendar configuration
 * @returns The created calendar data
 * @throws Error if creation fails
 *
 * @example
 * const calendar = await createCalendar(INSTANCE_ALICE, token, {
 *   urlName: 'community_events',
 *   content: { en: { name: 'Community Events' } }
 * });
 */
export async function createCalendar(
  instance: InstanceConfig,
  token: string,
  calendarData: CalendarData,
): Promise<CalendarResponse> {
  const response = await fetch(`${instance.baseUrl}/api/v1/calendars`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify(calendarData),
    // @ts-ignore - agent is not in the TypeScript types but works at runtime
    agent: httpsAgent,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to create calendar: ${response.status} ${errorText}`);
  }

  const calendar = await response.json();

  // Wait for CalendarActor to be created asynchronously
  // The calendar.created event triggers CalendarActorEntity creation via event bus
  // CalendarActor creation includes RSA keypair generation which can take time
  // In real usage, there's enough time between calendar creation and federation operations
  // In tests, we need to wait for the async event handler to complete
  await new Promise(resolve => setTimeout(resolve, 2000));

  return calendar;
}

/**
 * Create an event on the specified calendar
 *
 * Creates a new event using the Pavillion API. When the calendar has
 * followers, this will trigger federation of the event to those followers.
 *
 * @param instance - The instance to create the event on
 * @param token - Authentication token from getToken()
 * @param eventData - Event configuration including calendarId
 * @returns The created event data
 * @throws Error if creation fails
 *
 * @example
 * const event = await createEvent(INSTANCE_ALICE, token, {
 *   calendarId: calendar.id,
 *   content: { en: { title: 'Community Meetup' } },
 *   startTime: '2025-02-01T18:00:00Z',
 *   endTime: '2025-02-01T20:00:00Z'
 * });
 */
export async function createEvent(
  instance: InstanceConfig,
  token: string,
  eventData: EventData,
): Promise<EventResponse> {
  // The API only materializes event_schedule (and downstream event_instance)
  // rows when the payload carries a `schedules` array — a top-level
  // startTime/endTime pair is ignored by EventService.createEvent. Real
  // Pavillion clients (web frontend) send `schedules` for this reason.
  // Synthesize a single non-recurring schedule from the helper's
  // startTime/endTime so federated copies on follower instances also
  // receive the schedule and can materialize event_instance rows.
  const { startTime, endTime, ...rest } = eventData;
  const requestBody = {
    ...rest,
    schedules: [
      {
        start: startTime,
        eventEndTime: endTime,
      },
    ],
  };

  const response = await fetch(`${instance.baseUrl}/api/v1/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to create event: ${response.status} ${errorText}`);
  }

  return await response.json();
}

/**
 * Follow a remote calendar
 *
 * Makes the local calendar follow a remote calendar via ActivityPub.
 * This sends a Follow activity to the remote instance's inbox.
 *
 * @param instance - The local instance (the one doing the following)
 * @param token - Authentication token for the local instance
 * @param localCalendarId - ID of the local calendar that will follow
 * @param remoteCalendarId - Remote calendar identifier in format calendar@domain (e.g., 'community_events@alice.federation.local')
 * @throws Error if the follow operation fails
 *
 * @example
 * await followCalendar(
 *   INSTANCE_BOB,
 *   bobToken,
 *   bobCalendar.id,
 *   'community_events@alice.federation.local'
 * );
 */
export async function followCalendar(
  instance: InstanceConfig,
  token: string,
  localCalendarId: string,
  remoteCalendarId: string,
): Promise<void> {
  const response = await fetch(`${instance.baseUrl}/api/v1/social/follows`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify({
      calendarId: localCalendarId,
      remoteCalendar: remoteCalendarId,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to follow calendar: ${response.status} ${errorText}`);
  }
}

/**
 * Unfollow a remote calendar
 *
 * Makes the local calendar unfollow a remote calendar via ActivityPub.
 * This sends an Undo(Follow) activity to the remote instance's inbox.
 *
 * @param instance - The local instance (the one doing the unfollowing)
 * @param token - Authentication token for the local instance
 * @param followId - ID of the follow relationship to delete
 * @param localCalendarId - ID of the local calendar that is following
 * @param remoteCalendarId - Remote calendar identifier (calendar@domain format)
 * @throws Error if the unfollow operation fails
 *
 * @example
 * await unfollowCalendar(
 *   INSTANCE_BOB,
 *   bobToken,
 *   follow.id,
 *   bobCalendar.id,
 *   'community_events@alice.federation.local'
 * );
 */
export async function unfollowCalendar(
  instance: InstanceConfig,
  token: string,
  followId: string,
  localCalendarId: string,
  remoteCalendarId: string,
): Promise<void> {
  const response = await fetch(`${instance.baseUrl}/api/v1/social/follows/${encodeURIComponent(followId)}?calendarId=${encodeURIComponent(localCalendarId)}`, {
    method: 'DELETE',
    headers: {
      'Authorization': `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to unfollow calendar: ${response.status} ${errorText}`);
  }
}

/**
 * Get the list of calendars the local calendar is following
 *
 * @param instance - The instance to query
 * @param token - Authentication token
 * @param calendarId - ID of the calendar to get follows for
 * @returns Array of follow objects with calendarActorId in format calendar@domain
 * @throws Error if the request fails
 */
export async function getFollows(
  instance: InstanceConfig,
  token: string,
  calendarId: string,
): Promise<FollowResponse[]> {
  const response = await fetch(
    `${instance.baseUrl}/api/v1/social/follows?calendarId=${calendarId}`,
    {
      headers: {
        'Authorization': `Bearer ${token}`,
      },
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get follows: ${response.status} ${errorText}`);
  }

  return await response.json();
}

/**
 * Get the list of calendars following the local calendar
 *
 * @param instance - The instance to query
 * @param token - Authentication token
 * @param calendarId - ID of the calendar to get followers for
 * @returns Array of follower objects with calendarActorId in format calendar@domain
 * @throws Error if the request fails
 */
export async function getFollowers(
  instance: InstanceConfig,
  token: string,
  calendarId: string,
): Promise<FollowerResponse[]> {
  const response = await fetch(
    `${instance.baseUrl}/api/v1/social/followers?calendarId=${calendarId}`,
    {
      headers: {
        'Authorization': `Bearer ${token}`,
      },
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get followers: ${response.status} ${errorText}`);
  }

  return await response.json();
}

/**
 * Get the feed of events from followed calendars
 *
 * @param instance - The instance to query
 * @param token - Authentication token
 * @param calendarId - ID of the calendar to get the feed for
 * @returns Feed response with events array
 * @throws Error if the request fails
 */
export async function getFeed(
  instance: InstanceConfig,
  token: string,
  calendarId: string,
): Promise<{
  events: Array<{
    id: string;
    eventSourceUrl?: string;
    content: Record<string, { title: string }>;
    schedules: Array<{ start: string | null; isException: boolean }>;
  }>;
  hasMore: boolean;
}> {
  const response = await fetch(
    `${instance.baseUrl}/api/v1/social/feed?calendarId=${calendarId}`,
    {
      headers: {
        'Authorization': `Bearer ${token}`,
      },
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get feed: ${response.status} ${errorText}`);
  }

  return await response.json();
}

/**
 * Update an event on the specified calendar
 *
 * Updates an existing event using the Pavillion API. When the calendar
 * has followers, this will trigger federation of the update to those followers.
 *
 * @param instance - The instance where the event exists
 * @param token - Authentication token from getToken()
 * @param eventId - ID of the event to update
 * @param eventData - Updated event data, sent as is. The API ignores
 *   startTime/endTime, so send `schedules` to change the event's times.
 * @returns The updated event data
 * @throws Error if update fails
 */
export async function updateEvent(
  instance: InstanceConfig,
  token: string,
  eventId: string,
  eventData: Partial<EventData> & { schedules?: Array<{ start: string; eventEndTime: string }> },
): Promise<EventResponse> {
  const response = await fetch(`${instance.baseUrl}/api/v1/events/${encodeURIComponent(eventId)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify(eventData),
    // @ts-ignore - agent is not in the TypeScript types but works at runtime
    agent: httpsAgent,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to update event: ${response.status} ${errorText}`);
  }

  return await response.json();
}

/**
 * Delete an event by id
 *
 * Deletes an event using the Pavillion API. When the calendar
 * has followers, this will trigger a Delete (Tombstone) activity
 * to those followers.
 *
 * @param instance - The instance where the event exists
 * @param token - Authentication token from getToken()
 * @param eventId - ID of the event to delete
 * @param calendarId - ID of the calendar (required for cross-instance deletes; optional otherwise)
 * @throws Error if delete fails (response is not 204)
 */
export async function deleteEvent(
  instance: InstanceConfig,
  token: string,
  eventId: string,
  calendarId?: string,
): Promise<void> {
  const url = calendarId
    ? `${instance.baseUrl}/api/v1/events/${encodeURIComponent(eventId)}?calendarId=${encodeURIComponent(calendarId)}`
    : `${instance.baseUrl}/api/v1/events/${encodeURIComponent(eventId)}`;

  const response = await fetch(url, {
    method: 'DELETE',
    headers: {
      'Authorization': `Bearer ${token}`,
    },
    // @ts-ignore - agent is not in the TypeScript types but works at runtime
    agent: httpsAgent,
  });

  if (response.status !== 204) {
    const errorText = await response.text();
    throw new Error(`Failed to delete event: ${response.status} ${errorText}`);
  }
}

/**
 * Get list of calendars for the authenticated user
 *
 * @param instance - The instance to query
 * @param token - Authentication token
 * @returns Array of calendar objects
 * @throws Error if the request fails
 */
export async function getCalendars(
  instance: InstanceConfig,
  token: string,
): Promise<CalendarResponse[]> {
  const response = await fetch(`${instance.baseUrl}/api/v1/calendars`, {
    headers: {
      'Authorization': `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get calendars: ${response.status} ${errorText}`);
  }

  return await response.json();
}

/**
 * Get events for a specific calendar
 *
 * @param instance - The instance to query
 * @param token - Authentication token
 * @param calendarId - ID of the calendar to get events for
 * @returns Response object (use .json() to get events array)
 * @throws Error if the request fails
 */
export async function getCalendarEvents(
  instance: InstanceConfig,
  token: string,
  calendarId: string,
): Promise<Response> {
  return await fetch(
    `${instance.baseUrl}/api/v1/calendars/${calendarId}/events`,
    {
      headers: {
        'Authorization': `Bearer ${token}`,
      },
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    },
  );
}

/**
 * Get events for a specific calendar via the public (unauthenticated) endpoint.
 *
 * This endpoint is backed by the `event_instance` table via
 * `PublicCalendarService.getCalendarEvents` -> `listEventInstancesForCalendar`,
 * which is a different code path than the authenticated `getCalendarEvents`
 * helper above (that one reads the `events` table). Use this when you need to
 * verify that event_instance materialization happened — e.g. after an inbound
 * federation Create activity is processed.
 *
 * @param instance - The instance to query
 * @param calendarUrlName - URL name of the calendar to get events for
 * @returns Response object (use .json() to get events array)
 * @throws Error if the request fails
 */
export async function getPublicCalendarEvents(
  instance: InstanceConfig,
  calendarUrlName: string,
): Promise<Response> {
  return await fetch(
    `${instance.baseUrl}/api/public/v1/calendar/${calendarUrlName}/events`,
    {
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    },
  );
}

/**
 * Create a new account on the instance
 *
 * @param instance - The instance to create the account on
 * @param username - Username for the account
 * @param email - Email for the account
 * @returns Account data with generated password
 * @throws Error if account creation fails
 */
export async function createAccount(
  instance: InstanceConfig,
  username: string,
  email: string,
): Promise<{ id: string; username: string; email: string; password: string }> {
  // Generate a random password for the test account
  const password = `test-${Math.random().toString(36).substring(7)}`;

  const response = await fetch(`${instance.baseUrl}/api/v1/accounts`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      username,
      email,
      password,
    }),
    // @ts-ignore - agent is not in the TypeScript types but works at runtime
    agent: httpsAgent,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to create account: ${response.status} ${errorText}`);
  }

  const account = await response.json();
  return { ...account, password };
}

/**
 * Grant editor access to a user by email
 *
 * @param instance - The instance where the calendar exists
 * @param token - Authentication token for the calendar owner
 * @param calendarId - ID of the calendar to grant access to
 * @param editorEmail - Email of the user to grant editor access (can be federated email like user@instance.domain)
 * @returns Response object
 * @throws Error if granting access fails
 */
export async function grantEditorAccessByEmail(
  instance: InstanceConfig,
  token: string,
  calendarId: string,
  editorEmail: string,
): Promise<Response> {
  return await fetch(
    `${instance.baseUrl}/api/v1/calendars/${calendarId}/editors`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        email: editorEmail,
      }),
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    },
  );
}

/**
 * Update auto-repost policy for an existing follow relationship
 *
 * @param instance - The instance where the follow relationship exists
 * @param token - Authentication token for the calendar owner
 * @param followId - ID of the follow relationship to update (full ActivityPub URL)
 * @param calendarId - ID of the local calendar
 * @param autoRepostOriginals - Whether to auto-repost original events
 * @param autoRepostReposts - Whether to auto-repost reposts
 * @returns Response object
 */
export async function updateFollowPolicy(
  instance: InstanceConfig,
  token: string,
  followId: string,
  calendarId: string,
  autoRepostOriginals: boolean,
  autoRepostReposts: boolean
): Promise<FollowResponse> {
  const response = await fetch(
    `${instance.baseUrl}/api/v1/social/follows/${encodeURIComponent(followId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        calendarId,
        autoRepostOriginals,
        autoRepostReposts,
      }),
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to update follow policy: ${response.status} ${errorText}`);
  }

  return await response.json();
}

/**
 * Share an event to a calendar (creates an Announce activity)
 *
 * Makes the local calendar share/repost an event from the feed to its own calendar.
 * This is used to manually share events, similar to how auto-repost works automatically.
 *
 * @param instance - The instance where the calendar exists
 * @param token - Authentication token for the calendar owner
 * @param calendarId - ID of the calendar to share the event to
 * @param eventId - ID of the event to share (from feed)
 * @returns Response object
 * @throws Error if the share operation fails
 *
 * @example
 * const event = feed.events.find(e => e.content?.en?.title === 'Event Title');
 * await shareEvent(INSTANCE_ALPHA, token, calendar.id, event!.id);
 */
export async function shareEvent(
  instance: InstanceConfig,
  token: string,
  calendarId: string,
  eventId: string,
): Promise<Response> {
  const response = await fetch(
    `${instance.baseUrl}/api/v1/social/shares`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        calendarId,
        eventId,
      }),
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to share event: ${response.status} ${errorText}`);
  }

  return response;
}

/**
 * Unshare (unpost) a reposted event from a calendar
 *
 * The inverse of shareEvent: removes a shared/reposted event from the
 * calendar's event list. This is the endpoint the unpost button in the
 * calendar event list invokes via `calendarService.unshareReposted`. It
 * sends an Undo(Announce) activity and writes a sticky per-calendar
 * dismissal row, so the auto-repost handler will not re-create the share
 * when the origin calendar re-broadcasts the event.
 *
 * @param instance - The instance where the calendar exists
 * @param token - Authentication token for the calendar owner
 * @param eventId - ID of the shared event to unpost
 * @param calendarId - ID of the calendar to remove the share from
 * @throws Error if the unshare operation fails
 *
 * @example
 * await unshareEvent(INSTANCE_BETA, bobToken, repostedEvent.id, bobCalendar.id);
 */
export async function unshareEvent(
  instance: InstanceConfig,
  token: string,
  eventId: string,
  calendarId: string,
): Promise<void> {
  const response = await fetch(
    `${instance.baseUrl}/api/v1/social/shares/${encodeURIComponent(eventId)}?calendarId=${encodeURIComponent(calendarId)}`,
    {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${token}`,
      },
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to unshare event: ${response.status} ${errorText}`);
  }
}

/**
 * Create an admin-initiated moderation report against an event
 *
 * Admin reports skip reporter email verification and are created directly in
 * `submitted` status. When the reported event is remote on this instance the
 * report is stored with `calendarId: null` — there is no local owning
 * calendar — and only this admin path accepts it.
 *
 * @param instance - The instance filing the report
 * @param token - Authentication token for an account with the admin role
 * @param data - Report fields; `eventId` is the instance's LOCAL event UUID
 * @returns The created report
 * @throws Error if the request fails (404 unknown event, 409 duplicate report)
 *
 * @example
 * const report = await submitAdminReport(INSTANCE_BETA, betaToken, {
 *   eventId: remoteEventInBetaFeed.id,
 *   category: 'spam',
 *   description: 'Federated moderation report',
 * });
 */
export async function submitAdminReport(
  instance: InstanceConfig,
  token: string,
  data: AdminReportData,
): Promise<ReportResponse> {
  const response = await fetch(
    `${instance.baseUrl}/api/v1/admin/reports`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify(data),
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to submit admin report: ${response.status} ${errorText}`);
  }

  const body = await response.json();
  return body.report;
}

/**
 * Forward a report about a remote event to the instance that hosts it
 *
 * Emits a Flag activity addressed to the origin calendar's actor (DEC-015).
 * The report must target an event that is remote on this instance, and the
 * forwarding admin must own at least one calendar to act as the signing
 * courier — otherwise the API responds 422 NoSigningCalendarError.
 *
 * @param instance - The instance holding the report
 * @param token - Authentication token for an account with the admin role
 * @param reportId - UUID of the report to forward
 * @throws Error if the request fails
 */
export async function forwardReportToAdmin(
  instance: InstanceConfig,
  token: string,
  reportId: string,
): Promise<void> {
  const response = await fetch(
    `${instance.baseUrl}/api/v1/admin/reports/${encodeURIComponent(reportId)}/forward-to-admin`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
      },
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to forward report: ${response.status} ${errorText}`);
  }
}

/**
 * List the moderation reports filed against a calendar's events
 *
 * This is the calendar-owner queue, which is where an inbound federated Flag
 * lands: `receiveRemoteReport` scopes the report to the calendar that owns
 * the reported event. The instance-admin queue (`GET /api/v1/admin/reports`)
 * only surfaces escalated or admin-initiated reports, so a freshly received
 * `reporterType: 'federation'` report is not visible there.
 *
 * Note: `source` is deliberately absent from the filter options. The API
 * validates it against `['anonymous', 'authenticated', 'administrator']` and
 * rejects `federation` with 400, even though `federation` is a valid
 * ReporterType on the stored report. Filter client-side instead.
 *
 * @param instance - The instance to query
 * @param token - Authentication token for an account that can review the
 *   calendar's reports (owner, editor with moderation rights, or admin)
 * @param calendarId - UUID of the calendar whose report queue to read
 * @param filters - Optional query filters
 * @returns The matching reports
 * @throws Error if the request fails
 */
export async function getCalendarReports(
  instance: InstanceConfig,
  token: string,
  calendarId: string,
  filters: { status?: string; category?: string; eventId?: string } = {},
): Promise<{ reports: ReportResponse[] }> {
  const query = new URLSearchParams(filters).toString();
  const response = await fetch(
    `${instance.baseUrl}/api/v1/calendars/${encodeURIComponent(calendarId)}/reports${query ? `?${query}` : ''}`,
    {
      headers: {
        'Authorization': `Bearer ${token}`,
      },
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to list calendar reports: ${response.status} ${errorText}`);
  }

  return await response.json();
}

/**
 * POST a raw ActivityPub activity to a calendar's federation inbox.
 *
 * Unlike every other helper in this file, this one bypasses the Pavillion
 * product API and speaks server-to-server ActivityPub directly. It exists for
 * activity types Pavillion never originates — a peer that implements event
 * attendance (Mobilizon, Gancio) sends a `Join`, but no Pavillion UI can
 * produce one, so the only way to exercise the inbound path end to end is to
 * hand-build the activity and post it.
 *
 * The federation instances run with `SKIP_SIGNATURES=true`
 * (docker-compose.federation.yml), so the Signature header attached here is
 * never verified. It is still required: the inbox derives the verified origin
 * from its keyId and refuses an activity whose id is not on that origin, so
 * the keyId names the activity's own actor. Signature enforcement has its own
 * coverage in `signature_strict_receive.spec.ts` and must not be duplicated
 * here.
 *
 * The raw `Response` is returned rather than a parsed body: a 400 from the
 * inbox's per-type validation switch is a meaningful protocol outcome the
 * caller may want to assert, not a transport failure to throw on.
 *
 * @param instance - The instance whose inbox to post to
 * @param calendarUrlName - URL name of the calendar that owns the inbox
 * @param activity - The complete activity document to deliver
 * @returns The raw fetch Response
 */
export async function postActivityToInbox(
  instance: InstanceConfig,
  calendarUrlName: string,
  activity: Record<string, unknown>,
): Promise<Response> {
  return await fetch(
    `${instance.baseUrl}/calendars/${encodeURIComponent(calendarUrlName)}/inbox`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/activity+json',
        // The keyId parser requires a signed, present, in-window Date.
        'Date': new Date().toUTCString(),
        'Signature':
          `keyId="${String(activity.actor)}#main-key",algorithm="rsa-sha256",` +
          'headers="(request-target) host date",signature="unverified"',
      },
      body: JSON.stringify(activity),
      // @ts-ignore - agent is not in the TypeScript types but works at runtime
      agent: httpsAgent,
    },
  );
}
