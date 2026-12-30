---
description: Understand the boundary between calendar-owner moderation and instance-administrator moderation — when to act, when to escalate, when to stay out.
---

# Moderation boundaries

> Status: placeholder. This guide will be written before launch.

Calendar owners moderate their own calendars — they handle visitor reports on their events, decide who their editors are, set the tone for what they publish. Instance admins handle things calendar owners can't: instance-wide issues, problems with a calendar owner themselves, escalations. The boundary matters, and reaching across it carelessly is one of the fastest ways to lose calendar owners' trust.

## Block one follower across the instance

A calendar's owner or editors can [remove and block a follower](/guides/calendar-owners/follow-and-repost#remove-and-block-a-follower) of their own calendar. When one calendar has the problem, leave the decision to them. When the same follower is troubling several calendars, you can block it from following any calendar on your instance, including calendars created later.

Open **Settings → Instance → Federation**, click <Btn>Manage Blocked Instances</Btn>, and find the **Blocked from following** section of the **Federation blocks** page. Fill in **Handle or actor URI** and click <Btn>Block from following</Btn>:

- **Enter the handle first**, in the form `name@domain.example`. Pavillion looks up the actor, which is the calendar or person the handle belongs to. If the handle leads to a different server, you are asked to confirm the actor before it is blocked.
- **A name without `@domain` means a calendar on your own instance.** You are asked to confirm that too.
- **If the handle is refused, enter the actor URI**, the address servers use to identify that calendar or person to each other. The address of a profile or calendar page is not an actor URI. The form can accept a page address, but a block on one refuses nothing.

The actor's current follows on your instance end, and it is told. Any later attempt to follow is refused. Calendar owners don't see your block in their own **Removed followers** list, so tell the owners whose calendars lose a follower.

To undo the block, click <Btn>Unblock</Btn> beside the actor and confirm. The actor can then follow calendars on your instance again, except any calendar that has blocked it separately. The follows that your block ended are not restored.

### Choose between this and an instance block

The quick test: is the problem one follower, or the instance it comes from? For one follower, use **Blocked from following**. For a whole instance, use the **Block New Instance** form on the same page. It also cuts off every other calendar on that instance, including ones your calendar owners follow.

| | **Blocked from following** | Instance block |
|---|---|---|
| Who it applies to | One calendar or person | A whole domain, even if you enter [one of its subdomains](./federation-policy) |
| What it stops | Following calendars on your instance | Following calendars on your instance, and events sent in either direction |
| Follows already in place | They end, and the actor is told | They stay on record, and the instance isn't told |
| What still arrives | The actor's other activity, and everything from the rest of its instance | Nothing that instance sends to your calendars |
| Events it already reposted from yours | It can keep listing them, but its copy may go out of date | The same |

## Planned scope

- The default rule: calendar owners handle their own calendars. Admins don't reach in over an owner's head except in specific cases
- The "specific cases" that justify admin reach-in: the calendar owner is unresponsive and the issue is time-sensitive, the calendar owner is themselves the problem, legal requirements (the rare-but-real category)
- The escalation path the other direction: when a calendar owner asks for admin help. What you can do for them (suspend an external follower, defederate an instance, take action on a local user reporting their calendars maliciously), what you can't do for them (moderate their own events for them — that's the whole point of giving them a calendar)
- The conversation that has to happen before action: even when you're going to override a calendar owner, talk to them first if you can. The five-minute conversation prevents the six-month resentment
- The distinction between "the calendar is doing something I disagree with" and "the calendar is violating policy." The first is a conversation; the second is an action. Confusing them erodes the policy
- Documenting admin moderation actions. Not for performance — for consistency. The fourth time you make a call, you'll want to know how you made the first three
