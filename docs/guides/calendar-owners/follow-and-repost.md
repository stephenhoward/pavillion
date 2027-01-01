---
description: Connect your Pavillion calendar to others, review incoming events in a private feed, and repost what fits onto your public calendar.
---

# Bring in events from other calendars

The neighborhood association down the street already runs a calendar. So does the music venue across town and the regional climate-action group. This guide is about bringing some of *their* events onto *your* calendar — finding the calendars that matter to your community, and choosing what to share.

## Two steps

Sharing events happens in two stages:

**Connect and Follow.** You point your calendar at another one — say, the music venue's — and from then on, their events arrive in a stream visible only to you. Nothing about *your* calendar has changed yet; your visitors still see exactly what they saw before. Following a calendar provides you with a private feed of their events to look through.

**Publish.** When an event in that private feed is worth surfacing on your calendar, you repost it. *Now* visitors see it. Reposting can happen by hand — one event at a time, deliberately — or by rule, where you've told Pavillion to publish certain incoming events automatically.

This separation is what gives you editorial control. Connecting to a calendar doesn't commit you to publishing anything from it; it just opens the door so you can decide.

## Find calendars worth connecting to

There's no central directory of Pavillion calendars. Federation works the same way email does: to connect to someone's calendar, you need its address, and the way you get its address is the same way you'd get someone's email — ask, or look at their website.

A few starting places:

- **Calendars listed on the websites of organizations you already work with.** A neighborhood association, a music venue, an arts council, a coworking space, a climate or mutual-aid group. Their site menu or events page often points at their calendar.
- **The sources behind events you already like.** On a calendar you trust, reposted events link back to the calendar they came from — a small calendar-name link beneath the event title. If a particular source keeps showing up on calendars you respect with events that fit your own calendar, that's a good signal it's worth connecting to yourself.
- **Word of mouth.** Other calendar owners will tell you which calendars to follow. The federated network tends to grow through introductions, not directory listings.

Calendar handles take the shape `calendar-name@domain.example`. The part before the `@` is the calendar's URL handle on its instance; the part after is the instance's domain. *`riverbend-folk@arts.example`* points at the `riverbend-folk` calendar on `arts.example`. (Calendars on your *own* instance can be referenced by just their URL handle — `riverbend-folk` is enough if you're both hosted on the same instance.)

## Connect to a calendar

Connecting lives in **Feed > Following**. If you run more than one calendar, the name at the top of the page shows which calendar's feed you're looking at; click it to switch calendars. Connections are *per-calendar*, not per-account; each of your calendars has its own list, its own feed, and its own followers.

Click <Btn>Follow a Calendar</Btn> and type the identifier — `name@domain.example` for a remote calendar, or just `name` for one on your own instance. Pavillion looks it up and shows a preview matching the calendar's public page; use it to confirm you've got the right one. The auto-repost toggles below the preview control what gets published automatically from this connection — see [Let rules publish for you](#let-rules-publish-for-you) below for what each one does. If you're not sure what to pick, leave both off; you can publish any individual event by hand, and you can change these toggles for any connection at any time.

Click <Btn>Follow</Btn>. Once the source server accepts the request (usually immediate), their events start arriving in your feed.

To disconnect entirely, find the row in the **Following** tab and click <Btn>Unfollow</Btn>. This removes their events from your feed and forgets any auto-repost rules you chose.

::: tip <Lightbulb /> A note on the optional category-matching step.
Right after a successful connection, a second step in the dialog offers to match the source calendar's categories to your own — *their* `Live Music` to *your* `Concerts`, for example. Setting these up now means any event you repost from this calendar — by hand or by rule — lands in the right category on yours without re-tagging. Saving matching rules also updates the events you have already reposted from this calendar, so it's okay if the first batch of events repost before you finish this step. You can skip the step and configure it later from the **Category mappings** link on the calendar's row in your Following tab; the category-matching guide covers the details.
:::

## What lands in your feed

The feed is your editorial space; the calendar is your public face. A visitor to your public page never sees what's in your feed — they see only what you've already published. In the **Events** tab, each incoming event is something you *could* publish, not something that already is.

Alongside <Btn>Repost</Btn> and <Btn>Details</Btn>, each row has a <Btn>Report</Btn> button. Report is for genuinely problematic content — spam, harassment, misleading information, or content that violates your instance's policies. If an event just isn't a fit for your calendar, just pass it by.

## Repost an event by hand

In the **Feed > Events** tab, find an event you want on your public calendar and click <Btn>Repost</Btn>. If the source event has categories that aren't yet matched to one of yours, a small dialog opens letting you pick the right local categories — or pull the source's category names onto your calendar in one click, if you'd like to adopt them as new categories of your own. Confirm, and the event lands on your public calendar.

The button on that event in your feed now reads **Reposted**, in green. To unpublish, click the **Reposted** label — see [Unpublish an event](#unpublish-an-event) below.

Some events carry a **Not open to the public** label, which means their owner has said they are [for a narrower group](./who-can-attend). The label appears in the event's details, which you open with <Btn>Details</Btn>, and in the category dialog when one opens. You can still repost the event. If you aren't sure whether an event suits your calendar, open its details before you click <Btn>Repost</Btn>.

Publishing by hand is the right pace when you want editorial control over what lands on your calendar. You see a steady stream of incoming events, you decide which ones serve your community, and pick those.

If the calendar that owns an event you reposted cancels it, the event shows as **Cancelled** on your public page too. A calendar on another instance that has the event only through a repost, without following the calendar that owns it, isn't told about the cancellation. [What other calendars see](./cancel-event#what-other-calendars-see) has the details.

## Let rules publish for you

If the calendar you're connected to posts the kind of events you'd publish almost every time anyway, you can let a rule do it for you. From the **Following** tab, find the connection's row and use the toggles in its right-hand column. There are three, and the second and third are only available when the first is on:

- **Auto-repost original events.** From now on, when the source calendar posts an event of their own, repost it on yours automatically.
- **Also repost events that are not open to the public.** Off by default. While it's off, your rules skip events their owners marked **Not open to the public**. Turn it on and your rules repost those events too, both the source's own events and, if you use the third toggle, the ones it shares from other calendars. An umbrella organization that lists members' meetings from its chapters would turn this on; a community calendar for the general public would leave it off. It doesn't affect what you can repost by hand.
- **Also auto-repost shared events.** From now on, when the source calendar *itself* publishes an event from another calendar, publish their repost too. This is how an event from a third calendar two hops away can end up on yours; turn it on if you trust the source's editorial taste, off if you only want the events they originate themselves.

When you first connect with a rule on, Pavillion catches up on the source's existing events: the ones that haven't ended yet are reposted, and past events stay in your feed only — a new following connection never republishes someone's history. This catch-up also skips events marked **Not open to the public**, because you can only turn on the toggle for them after you connect. Repost the ones you want by hand. The exception is an event from a calendar on another instance that was first published as open to the public and marked not open later: the catch-up can still repost it, so [unpublish it](#unpublish-an-event) if you don't want it. After the catch-up, the rules are forward-only. Turning a toggle on later doesn't reach back and publish events already sitting in your feed — only events that arrive from the source *after* the toggle is on get auto-published. To put already-arrived events on your calendar, repost them by hand from the **Events** tab.

Rule-published events show up on your calendar like any other published event, with one small visible difference *in your feed*: the button reads **Auto-posted** in muted gray rather than **Reposted** in green. That's so you can tell at a glance which events you chose by hand and which arrived through a rule. Visitors to your public calendar see the same thing either way.

::: tip <Lightbulb /> A note on auto-repost and category matching.
Rule-driven publishing works best when category matching is set up first. Without matchings, a rule-published event can land on your calendar with no categories — it'll publish, but it won't show up under any of your filters. The category-matching guide walks through the rules; if you're enabling auto-repost on a connection you didn't pre-map, take a minute to set the mappings up afterwards — saving them tags the events the rules already reposted, too.
:::

## Unpublish an event

In the **Feed > Events** tab, click the **Reposted** or **Auto-posted** label on any event currently on your calendar. The event is removed from your calendar immediately — visitors no longer see it there.

The unpublish *sticks*. If the source calendar later edits and re-broadcasts that same event — a name change, a venue update, a re-share — your calendar does **not** pick it up again. Once you've said no to a particular event, your decision is durable; the source can't accidentally undo your decision by republishing.

Two clarifications about the stickiness:

- **It's per-calendar, not per-account.** If you run two calendars and you've unpublished an event on one, the other is unaffected. Each calendar's editorial decisions belong to that calendar alone.
- **It applies to that one event, not to the whole connection.** Unpublishing a single concert doesn't mean you've disconnected from that venue or stopped getting their other events. Future events from the same source still flow through the same way.

If you change your mind, click <Btn>Repost</Btn> on the same event in your feed; that publishes it again, overriding the prior unpublish.

## When other calendars connect to yours

If you want your events on your town's community calendar, that calendar has to follow yours. You can't push events to another calendar: its curator picks what to repost from the calendars it follows. Once it follows you, its curator reposts your events by hand, or has set the follow to repost them automatically.

So send the curator your calendar's public address, in the form `calendar-name@domain.example`, and ask them to follow it. See [Find calendars worth connecting to](#find-calendars-worth-connecting-to) for how addresses work.

The <Btn>Inbox</Btn> in the main navigation tells you when a calendar follows yours and when one of your events is reposted. A change you make to an event, including cancelling it, reaches the calendars that follow yours and reposted it. The curator decides what their calendar lists, and if they unpost one of your events, it stays unposted.

### Remove and block a follower

Follows are accepted automatically, so a calendar or a person you don't want can start following yours without asking. To end that, open **Feed > Followers**, find the follower, click <Btn>Remove and block</Btn>, and confirm. The calendar's owner and its editors can all do this.

The follow ends, and the follower is told that it was removed. If it tries to follow your calendar again while the block is in place, it is refused, and told so.

The block covers following only. Your public page stays open to everyone, and a calendar that already reposted one of your events can keep listing it. If that calendar is on another instance, its copy may go out of date, because your later changes may no longer reach it. That includes cancelling or deleting the event, so if a cancellation matters to its visitors, message its owner.

A block names a single follower, and the same person can follow you from another calendar or account. If the trouble comes from a whole instance, ask your own instance's administrator, who can block that instance.

To undo a block, find the follower under **Removed followers** on the same tab and click <Btn>Undo</Btn>. This doesn't bring the old follow back. The follower can follow your calendar again, unless your instance's administrator has blocked it too.

The **Removed followers** list keeps the follower's address until the block is undone. Your instance's records of its exchanges with other servers can still contain the address after that.

## Aggregation vs. curation: a framing decision

Most calendar owners who repost events face this choice within their first few weeks of running a calendar. It's a question you'll probably revisit a few times as your calendar grows.

**An aggregator calendar connects broadly and lets rules publish most of what comes in.** The bias is toward inclusion: anyone running events relevant to your community gets surfaced on your calendar, with category-matching rules doing most of the editorial work. The result is a busy calendar that functions as a regional or topical clearinghouse — *the* place to look up "what's happening this weekend in our town" or "all climate-action events in the region this month." A municipality's all-events calendar, a coworking space's tech-meetup roundup, or a regional arts council page tend to be aggregators.

**A curated calendar connects selectively and publishes deliberately, mostly by hand.** The bias is toward editorial fit: a smaller list of events that meet a higher bar, individually picked, each placed in your own categories. The result is a calendar that earns visitors' trust through what it leaves *out* as much as what it includes — *the* place to look up "the events the editor of this calendar personally vouches for." A neighborhood association's "what we recommend this week" or a single venue's hand-picked partner-event list tend to be curated.

Two things about this choice:

**It isn't binary.** Auto-repost rules are per-connection. You can be an aggregator for some sources (the city's parks-and-rec calendar, where you trust everything they post) and curated for others (a peer venue, where their events are interesting but you want the final say).

**You can change your mind later.** Switching from curated to aggregator is straightforward — flip the toggles on existing connections, set up category matchings, accept the increased throughput. Switching the other way is harder; once visitors associate your calendar with a particular flow, dropping a stream of auto-published events they were used to seeing is a noticeable change. Lean toward starting curated and opening up later, rather than starting open and tightening down.

The right starting posture depends on your calendar's purpose and your editorial bandwidth. A small volunteer group with one editor and a few hours a week probably can't sustain a curated calendar of fifty connected sources; an aggregator mindset lets the rules carry the load. A neighborhood newsletter run by a single careful editor probably *should* be curated; visitors come to it for the editor's judgment, and an unfiltered firehose loses that.

::: tip <Lightbulb /> A note on the first month.
Like the category list, your aggregator-vs-curated posture is a choice, not a commitment. Watch what kinds of events actually flow through your feed for a month or two before tuning the toggles. The connections that consistently surface things worth publishing are obvious by then — and the ones that mostly add noise are obvious too.
:::
