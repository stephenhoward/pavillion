# DEC-023: Recurrence Time Zone Conventions

> Date: 2026-11-06
> Status: Accepted
> Category: Technical
> Stakeholders: Tech Lead, Calendar Owners

## Decision

A recurring event keeps its local time across daylight-saving changes. Seven rules govern how zones are used and what happens to cancellations when schedules change, and two accepted exposures are recorded.

**1. Recurrence expands in the base schedule's zone.** Each occurrence steps in wall-clock time in the IANA zone of the event's base schedule. Expansion uses a floating wall-clock frame (`WallClockFrame` in `src/server/calendar/service/event_instance.ts`), not rrule's `tzid` option, because `tzid` takes offsets from the process zone and results would differ between machines. A schedule stored with zone `UTC` expands as a plain UTC series.

**2. The base schedule is the earliest non-exclusion schedule, ties broken by id.** `CalendarEvent.baseSchedule()` (using `compareSchedulesByStart`) picks it. Schedules load in no fixed order, so the choice must never depend on load order, and every caller (expansion, ActivityPub serialization) uses this one method.

**3. Exclusion rows are stored as UTC instants.** Cancellations are `timezone = 'UTC'` rows holding the true instant of the occurrence they cancel. They are converted into the event's frame when expansion runs. A cancellation is a single instant: an inbound exclusion that recurs, and an inbound recurring schedule starting before 1900, are dropped rather than stored (`filterInboundSchedules`, `src/server/calendar/service/inbound_schedules.ts`).

**4. List and calendar views show the viewer's zone.** Occurrences are rendered in the zone of whoever is looking. This is an interim convention; showing an event's own zone, labelled, is tracked separately. A context with no viewer, such as a link preview, formats its date in the base schedule's zone and never the process zone (`buildDatePrefix` in `src/server/common/helper/meta-tags.ts`). An anonymous link preview never expands a recurrence: it states only a stored occurrence (`findNextStoredOccurrence`), so it names no date beyond the stored window, and it skips cancelled starts, hidden or shown. A date range on the public page or the widget covers whole days in the zone the page groups events by, today the viewer's, and the two change together. The browser sends the first and last instants of those days with their offset (`dayStartInstant` and `dayEndInstant` in `src/common/utils/datePresets.ts`), which the server uses for that request only and never stores or writes to the application log. A plain date in the page URL is a day for whoever opens the link; a plain date sent to the API is a UTC day.

**5. The editor shows one zone per event, the base schedule's.** The zone select opens in the base schedule's zone (the browser's zone only when no schedule has a start yet), so editing from a different browser zone does not move the instant. The stored zone is always offered, even when the browser's zone list lacks it (current engines omit `UTC`), so opening and saving an older event never changes its zone. Changing the select keeps the wall-clock digits shown and moves the instants to that time in the new zone.

**6. The wire format carries the zone per schedule.** The schedule's `timezone` is carried on the wire and stored per schedule, but every write path (create, update and the inbound and import paths that replace schedules) passes the schedules through `normalizeScheduleZones` (`src/server/calendar/service/schedule_zones.ts`), which re-expresses each positive schedule in the base schedule's zone at unchanged instants, so an event written since normalization was introduced has one zone. Normalization runs only on write and no backfill migration was run, so an older event may still hold mixed zones until it is next written. It normalizes rather than rejects, so a peer or API client that sends mixed zones is never refused; no occurrence moves and no cancellation stops matching. Exclusion rows stay UTC instants (rule 3).

**7. Cancellations follow an edit to the event's schedules where it is clear which occurrence they now belong to; the rest are removed.** This rule applies only on the instance that owns the event; a remote copy follows its origin instead (below). One path on the owning instance does not follow it: a remote editor's Update to an event owned here goes through `updateRemoteEvent`, which does not run `remapCancellations` and, when the Update carries schedules, deletes the stored cancellation rows it leaves out. When an event's positive schedules are edited, each single-date cancellation row is settled by `remapCancellations` (`src/server/calendar/service/cancellation_remap.ts`), with each side expanded in its own base schedule's frame (rule 1):

- A row whose instant is still an occurrence of the edited schedules is kept.
- A row that matched no occurrence before the edit is left alone. It is not deleted, so it becomes live again if a later edit puts an occurrence on its instant.
- A row on a one-off schedule that still exists moves to that schedule's new start.
- A row on a recurring schedule moves by position when it passes the **shift gate**: the schedule still exists, its frequency, interval and weekdays are unchanged, and either its start keeps the same wall date (the old start in the old frame's zone, the new start in the new frame's zone) or its start instant is unchanged. The row moves to the new schedule's occurrence at the same position in its raw expansion (no exclusions applied); past the new series' end it is removed.
- Any other row is removed.

A schedule still exists when the edited event has a schedule with its id. A lone schedule also pairs across an id change: when the event has exactly one positive schedule before the edit and exactly one after, and both are one-off or both recurring, they are the same schedule whatever their ids. Imports replace the schedule rather than editing it (an ICS sync sends a schedule with no id on every run), so without the pairing a time change in the feed would delete the owner's cancellations. A pattern change on a lone schedule still removes them.

Collisions resolve the same way whatever the row order: rows that stay claim their instants first, a row moving onto a claimed instant is removed, and of several rows moving onto one free instant the one with the lowest id survives. The surviving row is hidden if any row in the collision was, so a collision never publishes a date the owner hid. A moved row is written as the occurrence's UTC instant (rule 3). Rows beyond the remap's walk limits are left untouched, as are recurring cancellation rows, which only legacy data holds because inbound recurring exclusions are no longer stored (rule 3).

**A remote copy mirrors its origin's schedules.** The origin settles cancellations before it sends an Update, so a follower does not settle them again. When an inbound Update carries schedules, the remote copy (an event whose `calendar_id` is null) has all its schedule rows, cancellations included, replaced by the ones sent. The payload's schedule ids are never stored or matched: `updateRemoteEvent` (`src/server/calendar/service/events.ts`) removes them with `withoutScheduleIds` (`src/server/calendar/service/inbound_schedules.ts`), and each entry is written as a new row. It is not an exact copy of what was sent: the entries rule 3 drops are left out, and positive schedules are normalized to one zone (rule 6).

**Accepted exposure: hidden cancellations federate.** A cancellation that is hidden from the public stays in `pavillion:schedules` on the ActivityPub object so that peers can honour it. The public API strips schedules (`toPublicEventObject` in `src/server/public/api/v1/calendar.ts` drops them), but the ActivityPub object is fetchable by anyone, so a hidden date is readable by anyone who fetches that object. This exposure is accepted by the owner (2026-11-06). It is an owner-configuration disclosure, not a [DEC-004](dec-004-privacy-first-public-access.md) matter: no attendee or visitor data is involved.

**Accepted exposure: a recurring cancellation does not follow an edit.** Rule 7 never moves an exclusion row that has a frequency. When an owner changes the start time or zone of an event that has one, the occurrences move and the row does not, so the dates it hid become public again on this instance. A follower does not store such a row (rule 3), so those dates already show there. This exposure is accepted by the owner (2026-12-12).

## Context

The zone-aware recurrence work made the schedule's IANA zone survive from the editor to the database and made expansion step in that zone. The rules above were settled during that work and lived only in bead notes while further changes to this code were pending. The follow-up work on a single zone per event builds on them. Rule 7 was settled when unblocking the editor for events with cancelled dates: without it, a change to a recurring event's start time or zone silently un-cancelled dates, publicly and over federation.

## Alternatives Considered

- **rrule `tzid`:** rejected; its offset arithmetic depends on the process zone.
- **Storing exclusion rows in the event's zone:** rejected; a true instant stays correct when the zone changes and is what cancellation matching compares.
- **Stripping hidden cancellations from `pavillion:schedules`:** rejected by the owner; peers could then not honour them.
- **Sending the visitor's zone name for a date range:** rejected; it tells the server more than an offset does ([DEC-004](dec-004-privacy-first-public-access.md)), and the server's zone data can disagree with the browser that groups the events.
- **Fetching an extra day on each side of a range and trimming in the browser:** rejected; category counts are worked out on the server and would be wrong.

## Rationale

Wall-clock stepping in a named zone is the only behaviour that matches what organizers mean by "every Tuesday at 10:15". Keeping expansion independent of the process zone makes results reproducible across development machines, CI and production. Keeping hidden cancellations in the federated object preserves peers' ability to honour them, at the cost of the accepted exposure.

## Consequences

- Code that picks a schedule for an event must use `baseSchedule()`.
- A change to a schedule's time or zone moves its cancellations to the new instants of the occurrences they cancel; a change to its pattern (weekdays, interval, frequency) or a replaced schedule removes the cancellations that no longer line up.
- The editor shows no notice when cancellations are removed: a removed row matched no occurrence of the edited event, so nothing it cancelled reappears.
- A row that already matched no occurrence is left alone (rule 7), so it becomes live again if a later edit puts an occurrence on its instant.
- An import that replaces an event's only schedule keeps its cancellations on a time or zone change, as an edit by id does.
- Nothing on a follower may reference or annotate a remote copy's schedule rows, because the next Update that carries schedules replaces them all under new ids. A feature that needs to (a follower-local cancellation, hiding a remote occurrence, anything keyed on a schedule id) must first revisit the remote-copy branch of `updateRemoteEvent`.
- Anyone fetching an event's ActivityPub object can read hidden cancellation dates.
- Deployments run in UTC and do not set `TZ` (see `docs/deployment.md`).
