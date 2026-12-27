---
description: Cancel vs. delete an event in Pavillion — what changes for visitors, when to use which, and what calendars that follow yours see.
---

# Cancel an event the right way

When an event won't happen as planned, you have two ways to handle it: cancel it, or delete it. Nearly always the right call is to cancel — that tells anyone who was planning to attend that the event isn't happening, and calendars that follow yours are told too. Deletion is useful for a smaller, more specific set of cases.

## Why cancellation is usually the right call

Three things happen when you cancel rather than delete.

**Visitors and attendees still see the listing.** The event stays on your public calendar, marked **Cancelled**, on the same date and at the same time. Anyone who was planning to attend — whether they had it on their personal calendar, told a friend about it, or just remembered seeing it — will clearly see the change in status. They can avoid showing up at the venue wondering where everyone is.

**Calendars that follow yours are told.** If they repost the event, their visitors see the same **Cancelled** badge, whether the calendar is on your instance or another one. [What other calendars see](#what-other-calendars-see) covers the cases a cancellation doesn't reach.

**The history is preserved.** Past events that were cancelled are part of your calendar's record. Six months from now, if someone asks "what happened with the May 3rd workshop?", the answer is right there on the calendar, instead of being a hole in the archive that nobody can explain.

Deletion does none of these things. A deleted event is gone from your calendar and its archive, and from the calendars that follow yours and reposted it. It can't be restored. Visitors who were planning around it have no way to find out what happened; they just don't see it anymore. That's the right move for an event that *shouldn't* have existed in the first place, and the wrong move for an event that genuinely won't happen.

## How to cancel an event

You cancel an event from its editor. Which control you want depends on whether you're calling off the whole event or one of its dates.

**The whole event.** Every saved event has a <Btn>Cancel event</Btn> button below its dates, whether it happens once or repeats. Click it, and confirm with <Btn>Cancel event</Btn>, or click <Btn>Keep event</Btn> to back out. Every date on your public calendar is then marked **Cancelled**. Dates you had hidden from the public stay hidden. The change takes effect right away, even if you leave the editor without saving.

The button changes to <Btn>Restore event</Btn>. If plans change again, click it and the event is back on, with no confirmation to go through. Any single dates you had cancelled separately stay cancelled.

**One date of an event that has several**, such as one week of a Tuesday-night open mic. The editor shows a <Btn>Manage cancellations</Btn> button. Click it and a panel opens with a card for each upcoming date. Each card has a <Btn>Cancel</Btn> button that cancels just that one date.

When you cancel a single date, the confirmation that opens has one decision worth thinking about — a **Hide from public** toggle:

- **Off (the default): show as cancelled.** The occurrence stays on the calendar. Visitors to your calendar, and to calendars that follow yours and reposted the event, still see the listing, but it's marked **Cancelled**. Use this when the event *was* announced and people might be planning to attend — cancelling-but-showing tells them the meeting they had on their calendar isn't happening.
- **On: hide from public.** The occurrence is removed from your public page and from calendars that follow yours and reposted the event. Use this when the occurrence hasn't been visible long enough for anyone to be planning around it — for example, a brand-new recurring event where you want to skip a holiday week before the public page has had time to surface those occurrences.

After you confirm, the card shows a **Cancelled** or **Hidden** badge, and its button changes to <Btn>Restore</Btn>. Restoring is immediate and needs no confirmation — useful if you changed your mind, or if a cancellation was made in error.

Cancelling the whole event has no **Hide from public** option. If the event shouldn't be on the page at all, [delete it](#when-deletion-is-the-right-tool).

**A one-time event you cancelled in an earlier version of Pavillion** needs cancelling once more. Its date is still marked **Cancelled** in your public calendar's listings, but a series page that includes the event, and a link to the event that doesn't name a date, show it without the badge. Open the event in the editor, where the button still reads <Btn>Cancel event</Btn>, and click it. The badge then shows in all of those places, calendars that follow yours are told, and <Btn>Restore event</Btn> reverses the cancellation if you need it to.

## What other calendars see

**Calendars on your instance** that reposted the event show it as **Cancelled** as soon as you cancel it.

**Calendars on other instances** that follow yours are told, and show the same **Cancelled** badge. There are three exceptions:

- An instance running an older version of Pavillion may go on showing the event as if it were happening.
- An instance that is offline when you cancel may miss the change.
- A calendar on another instance that has the event only through someone else's repost isn't told. If the regional arts calendar follows you and reposts your concert, and a calendar on a third instance picks the concert up from there without following you, that third calendar goes on showing it as scheduled.

If a lot of people find an event through one of those calendars, message its owner.

Restoring or deleting an event also reaches the calendars that follow yours. An instance that is offline at the time, or a calendar that has the event only through someone else's repost, can miss that change too.

**Events you reposted** work the same way in the other direction. When the calendar that owns an event cancels it and your calendar is told, the event shows the same **Cancelled** badge on your public page. Only the calendar that owns an event can cancel or restore it. If you'd rather not list a cancelled event, [unpublish it](./follow-and-repost#unpublish-an-event).

## When deletion is the right tool

Deletion is for events that shouldn't exist on the calendar at all, not for events that won't happen.

**Created in error.** An event you posted and immediately realized you didn't want, before anyone had a chance to see it. There's no attendee to inform, no reposting calendar to keep in sync, no history worth preserving. Deletion is appropriately quiet.

**Test events on a fresh calendar.** While you're learning Pavillion, you'll publish a few experiments — a placeholder title, a dummy date, a venue you made up. Delete those once you're done; they're not part of the calendar you actually want.

To delete events, open the calendar's **Events** tab, select the events you want to remove with the checkbox on each row, and click <Btn>Delete</Btn> in the bulk-action bar. A confirmation dialog asks once; confirming deletes the selected events.

::: tip <Lightbulb /> A note on what deletion can't undo.
A deleted event is gone from your calendar and from the calendars that follow yours and reposted it — but if you're deleting it because someone else has already seen it on a *different* platform (a Facebook share, a screenshot, a flier), the deletion in Pavillion doesn't reach those copies. For an event that's been out in the world, cancellation is almost always a better tool than deletion: the listing stays at the URL people may have bookmarked, and "Cancelled" is a clearer answer than a missing page.
:::

## End a recurring event entirely

When a recurring program runs its course — the eight-week class wraps up, the seasonal series ends, the Tuesday meeting becomes a Wednesday meeting permanently — wind it down by ending the recurrence rather than cancelling or deleting the event. If it's called off before it runs, [cancel the whole event](#how-to-cancel-an-event) instead.

Open the event editor, click <Btn>Edit recurrence</Btn> on the schedule, and in the **ends** section switch from *never* to either *after [N] occurrences* (a finite count) or *on [date]* (a specific end date). Click <Btn>Done</Btn> and save the event.

Past occurrences stay on the calendar as history. No new dates appear after the end. The recurring event itself remains in your editor in case you ever want to revive the program, but the public-facing schedule simply stops.

Deleting the recurring event instead would wipe every occurrence, past and future, from your calendar and from the calendars that follow yours and reposted it. For a program that actually happened, that's the wrong outcome. The history is what tells your community "this used to run here, on these dates" — useful information, even after the program has ended.

::: tip <Lightbulb /> A note on shortening a recurrence after the fact.
If you end the recurrence at a date *earlier* than what's already been published, the occurrences past that new end date disappear from your public page and from calendars that follow yours and reposted the event. People who had those occurrences on their personal calendar may end up confused — the event quietly vanished rather than being marked cancelled. If the program is being cut short because plans changed, cancel the affected occurrences with **show as cancelled** instead of shortening the recurrence. Visitors get a visible "this date was dropped" rather than a hole where the date used to be.
:::

## Things that trip people up

A short list of some non-obvious stumbles.

**Cancelling silently when it'll cost trust.** Hiding an occurrence from public has its place (see above), but it's the wrong tool for an event a real audience was planning around. Visitors arriving to find the event has *quietly vanished* read that as the calendar being unreliable. **Show as cancelled** is the honest move for an event with real attendees, even though the badge looks louder.

**Cancelling a series by cancelling every occurrence one at a time.** If a series is called off before it runs, use <Btn>Cancel event</Btn>, which marks every date at once and can be reversed with one click. If a program has run its course, end the recurrence so its past dates stay as they were. Cancelling the whole event would mark those past dates **Cancelled** too.

**Forgetting to cancel the original when adding a one-off replacement.** If you add a Friday schedule because Tuesday is moved, but you don't cancel the Tuesday occurrence, the public page now shows *both* — a Tuesday event that won't happen and a Friday event that will. The pair is the point: add the new occurrence *and* cancel the old.
