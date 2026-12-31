---
description: Post a recurring event on Pavillion — set the schedule, handle exceptions and skipped weeks, and decide when an event has outgrown recurrence for a series.
---

# Post a recurring event

Most calendars have at least one event that repeats — a weekly board meeting, a monthly meetup, a Tuesday-night open mic. This guide covers how to express those patterns in Pavillion, how to handle the inevitable exceptions ("we're skipping the week of Thanksgiving"), and how to tell when an event has outgrown recurrence and wants to be a series of distinct events instead.

## When recurrence is the right tool

Use recurrence when the same event happens on a predictable schedule, with mostly the same details each time: the board meeting on the third Wednesday at 7pm in the same room, or the Tuesday-night open mic at the same coffee shop, for example.

If the events you're planning vary in ways that matter — different topics, different presenters, different titles — the right tool is probably a series, not recurrence. There's a short decision aid further down this page.

## Set up a schedule

Open the event editor — either by creating a new event or by editing an existing one. Find the **Date & Time** section, where each event has at least one **Schedule** block with date, time, end date and time, and timezone fields. Fill those in for the *first* occurrence of the event. Then click <Btn>Add recurrence</Btn> below the timezone field.

A panel slides in titled **Recurrence**.

**Repeats.** A dropdown that starts at *Never*. Pick *Daily*, *Weekly*, *Monthly*, or *Yearly*. As soon as you do, the rest of the controls appear.

**Every [N] weeks/months/days/years.** Most events are "every 1" of the chosen unit — that's just *weekly*, *monthly*, etc. The number is there for the cases that aren't: "every 2 weeks" for biweekly, "every 3 months" for quarterly.

**On.** For *Weekly* recurrence, a row of weekday pills — Sunday through Saturday. The first time you choose *Weekly*, the weekday of the schedule's start date is already ticked, so a Tuesday start comes with Tuesday selected. Click other days to add them, or untick one to remove it. (For a class that meets twice a week, click both days.) For *Monthly* recurrence, a grid of positional days — *1st Sunday*, *1st Monday*, all the way through *5th Saturday* — so you can pick "the 3rd Wednesday of the month" rather than a fixed calendar date. (If you want a fixed calendar date — "the 15th of every month" — leave this grid alone; the schedule's start date already sets the day.)

**Ends.** Three options:
- **never** — the event repeats indefinitely.
- **after [N] occurrences** — a finite count. Right for an eight-week course or a six-session series.
- **on [date]** — a specific end date. Right for a program that runs through the end of a season.

If the rule you've set would produce fewer than two dates — an end after 1 occurrence, say, or an end date that falls before the second date — the panel shows *This rule makes fewer than two occurrences, so the event will not repeat.* It's a heads-up only; <Btn>Done</Btn> stays available. Adjust the rule, or leave **Repeats** at *Never* if you meant a one-off.

Click <Btn>Done</Btn> to close the panel. Back in the editor, the schedule now shows a plain-language summary: *Every Tuesday*, *Monthly*, *Yearly*. If something doesn't look right, the <Btn>Edit recurrence</Btn> button next to the summary reopens the panel.

Save the event. Pavillion fills in the repeating dates from the schedule — you don't enter each one.

::: tip <Lightbulb /> A note on the start date.
The schedule's **Date** field — the one outside the recurrence panel — is the *first* occurrence, not just a "starting from" reference. A weekly schedule with a start date of Tuesday January 7th will repeat on January 7th, 14th, 21st, and so on. Pavillion ticks the start date's weekday for you when you first choose *Weekly*, so the two start out consistent. If you later untick that day and check only Monday, the first occurrence won't be until the *following* Monday, January 13th — the Tuesday is skipped.
:::

## Add a one-off exception

Sometimes a recurring event has a one-off exception that doesn't fit the pattern — the weekly Tuesday meeting moves to Friday for one week because of a holiday, or a monthly board meeting adds an extra session before the annual meeting.

In Pavillion, an event can have more than one schedule. Below the first schedule block, click <Btn>+ Add another schedule</Btn>. A second schedule appears — *Schedule 2*, with its own date, time, timezone, and recurrence button. Set the date and time for the one-off occurrence and leave its recurrence at *Never*. That's a one-off date sitting alongside the recurring schedule.

If the exception *replaces* a regular occurrence (the Tuesday is moved to Friday, not added on top of it), you'll also want to cancel the original Tuesday occurrence — see the next section.

::: tip <Lightbulb /> A note on multiple schedules.
Multiple schedules are also the way to express "the same meeting at two different times each week" — a Monday morning and a Wednesday evening session, say. Add two schedules, each weekly, each with their own day and time. One event behind both rhythms.
:::

## Cancel a single occurrence

For a recurring event, the editor shows a <Btn>Manage cancellations</Btn> button below the schedule blocks. Click it to expand a **Cancellations** panel — a horizontal row of cards for the upcoming dates, each showing date and time. Later dates live further along the row; <Btn>Show more</Btn> appends the next batch, and <Btn>Jump to month</Btn> lets you skip ahead to a specific month.

To cancel one occurrence, find its card and click <Btn>Cancel</Btn>. A confirmation titled with the date (**Cancel {date}?**, with the occurrence's date filled in) opens, with one decision to consider — a **Hide from public** toggle:

- **Off (the default): show as cancelled.** The occurrence stays on the calendar. Visitors to your calendar, and to calendars that follow yours and reposted the event, still see it, but it's marked **Cancelled**. This is the right choice for an event that *was* announced and that people might be planning to attend — this lets them know the meeting they had on their calendar isn't happening.
- **On: hide from public.** The occurrence is removed from your public page and from calendars that follow yours and reposted the event. This is the right choice for occurrences that haven't been visible long enough for anyone to be planning around them — for example, a brand-new recurring event where you want to skip an upcoming holiday week before the public page has had time to surface the schedule.

Confirm with <Btn>Cancel this date</Btn>, or click <Btn>Keep it</Btn> to back out. The cancellation takes effect right away, even if you leave the editor without saving. The card now shows a **Cancelled** or **Hidden** badge, and its button changes to <Btn>Restore</Btn>. If you change your mind, click <Btn>Restore</Btn> to bring the occurrence back; that's immediate, no confirmation needed.

::: tip <Lightbulb /> Cancellation is for an occurrence that won't happen.
If the event will happen but at a different time or place, you don't want a bare cancellation — you want a one-off exception (see above) *plus* a cancellation of the original occurrence. The pair tells visitors "the regular Tuesday is off, but we're meeting Friday instead." A bare cancellation just says "no meeting."
:::

## End the recurrence

When a recurring program runs its course — the eight-week class wraps, the seasonal series ends — wind it down by setting an end on the schedule rather than deleting the event. Click <Btn>Edit recurrence</Btn> on the schedule. In the **ends** section, switch from *never* to either *after [N] occurrences* or *on [date]*. Click <Btn>Done</Btn> and save the event.

Past occurrences stay on the calendar as history. No new dates appear after the end. People who attended in the past, and calendars that follow yours and reposted the event, see the same record they always did.

::: tip <Lightbulb /> A note on shortening the end of a recurrence.
If you set the end date earlier than what's already been published, occurrences past that new end date disappear from your public page and from calendars that follow yours and reposted the event. People who had those occurrences on their personal calendar may end up confused. If the recurrence is being shortened because plans changed, consider cancelling the affected occurrences with a "show as cancelled" instead — visitors get to see *that* the dates were dropped rather than have them quietly vanish.
:::

## Limits on a schedule

Most events never come near these limits:

- An event can have up to 100 schedules, counting each one-off date as a schedule.
- A schedule can repeat every 1 to 1,000 days, weeks, months, or years.
- A schedule can end after up to 10,000 occurrences. A schedule that often skips a turn has a lower maximum: an event that repeats every month on the 5th Friday can end after up to 2,500. If several schedules on one event end after a number of occurrences, they share one total of 10,000, and the ones that often skip a turn use it up faster. A schedule that ends on a date, or never ends, doesn't count toward it.
- An event imported from an ICS file or feed keeps up to 1,000 of its skipped dates. Any skipped dates past that number show on your calendar as taking place.

Pavillion won't save a new event that goes past one of the first three limits, or an edit that takes an event past one.

If an older event is already past a limit, you can still edit the rest of it. You can remove schedules a few at a time, or bring down the shared total of occurrences in steps. If you change how often a schedule repeats, or the number of occurrences it ends after, the new number has to be within the limit. You can't duplicate an event that's past a limit, because the copy is a new event.

An imported event whose schedule has too many occurrences is saved as it came, but its dates stop showing on your calendar at the limit.

If you edit an event on a calendar that lives on another server, these limits aren't checked when you save. The other server may leave out new schedules past 100 and new cancelled dates past 1,000, and you won't see a message about it.

For events on this server's calendars, you can cancel as many single dates as you need to.

If you're running out of schedules because you're adding every date by hand, look for a repeating pattern that covers most of them, or split the event into a series.

## When recurrence isn't the right tool

A short decision aid: if the events you're planning share an *identity* — the same name, the same place, the same time, the same audience — and differ mostly in *date*, recurrence fits. If they share a *program* but differ in their substance — different speakers, different topics, different titles — a series is the better tool. A "Fall Lecture Series" with a different speaker each Thursday isn't one recurring event; it's seven distinct events grouped under a series name.

The quick test: would the title field be the same on every occurrence? If yes, use recurrence. If you'd want to change the title — even slightly — for each occurrence, the recurrence editor will fight you, and a series is what you actually want.

## Things that trip people up

A short list of the most common stumbles.

**Changing the start time of an already-published recurring event.** If your Tuesday meeting was 7pm and you change the schedule's time to 8pm, *every* future occurrence shifts to 8pm — including ones that were already on the public page. A visitor who added an occurrence to their own calendar app saved a copy of that one date, and it keeps the old time until they download it again. For a one-time time change, use a one-off exception schedule and cancel the original. For a permanent time change, accept that anyone who saved the old time has a stale entry, and announce the change visibly somewhere visitors will see it.

**Unticking the start date's weekday.** Choosing *Weekly* pre-ticks the start date's weekday, but if you untick it and check only Monday, a schedule that starts on a Tuesday skips that first Tuesday entirely — the first occurrence won't be until the following Monday. Either set the start date to a Monday, or keep Tuesday ticked if you want the first Tuesday to count.

**"Show as cancelled" on an event nobody was attending yet.** If you skip an occurrence on a brand-new recurring event before anyone's seen the public page, the **Cancelled** badge is just noise. Use **Hide from public** instead so the occurrence quietly drops out.
