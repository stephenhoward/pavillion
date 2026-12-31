# DEC-026: An Event Says Who It Is For

> Date: 2026-12-30
> Status: Accepted
> Category: Technical
> Stakeholders: Tech Lead, Calendar Owners

## Decision

> **Status on main:** rules 1 to 7 and the *Create* case of rule 8 are in force. The *Update* case of rule 8, and rule 9's guard and the label shown before a manual repost, are decided and not yet built. The follow's switch is already stored and settable.

Every event has an **audience**, `open` or `not_open` (`EventAudience`, `src/common/model/events.ts`). The owning calendar sets it. It federates as a label and as quiet addressing, and a calendar that follows another does not auto-repost a not-open event unless that follow says to.

**1. The audience is the owner's preference, never access control.** `not_open` means "not open to the public": the event is for a narrower group than anyone who sees it. The event stays as publicly visible as any other, on the calendar's page, in the public API and in the public outbox ([DEC-004](dec-004-privacy-first-public-access.md)). To another server it is a request, not a guarantee. No code may use it to decide who can read an event.

**2. Each calendar has a default for new events.** It applies when a new event is created without an audience, imports included, except a remote editor's (rule 8). Changing it leaves existing events as they are.

**3. The label is public; the default and the follow switch are not.** The label is served to anyone, over federation and in the public API. A calendar's default audience and a follow's switch (rule 9) are local settings and are never federated.

**4. The label is a schema.org term.** Every Event object that the owning calendar sends or serves carries it, open events included:

```json
"sc:audience": { "type": "sc:Audience", "sc:audienceType": "not_open" }
```

`sc:audienceType` is the stored value, `open` or `not_open`. `AP_CONTEXT` declares the prefix in the same term object as Pavillion's own:

```json
{
  "pavillion": "https://pavillion.social/ns/activitypub#",
  "sc": "http://schema.org#"
}
```

`http` and the trailing `#` are deliberate: that is the IRI Mobilizon and Gancio declare for `sc`. The bare `audience` key is never emitted or read as the label, because in ActivityStreams it is an addressing field. The paired Note carries no label, only the addressing. The `sc:` prefix departs from the `pavillion:` convention for Pavillion's own terms on purpose: the vocabulary already exists outside Pavillion, and an external protocol's convention takes precedence over an internal one where the two meet.

**5. A not-open event goes out quiet.** This covers the activities the owning calendar sends and those of a calendar that reposts the event. A Pavillion remote editor's `Create`, `Update` and `Delete` go only to the owning calendar's actor and carry no label. Quiet addressing is `to: [followers]`, `cc: [as:Public]`; an open event has the two the other way round. `quietAddressing` is its one definition.

| Activity | Addressing follows the audience |
|---|---|
| `Create`, `Update` and `Delete` of the Event | yes |
| `Create`, `Update` and `Delete` of its paired Note | yes |
| A repost's `Announce` | yes |
| `Create`, `Update` and `Delete` of a repost's Note | yes |
| `Undo(Announce)` | no; it stays unaddressed |

The embedded Event and Note carry the same `to` and `cc` as their activity. An owner's `Create` and `Update` read the audience from the stored row when they are written, not from the payload that triggered them. A manual repost whose event cannot be read goes out quiet, since public addressing could reach further than the owner chose. Quiet activities are still public: `as:Public` is named, so [DEC-024](dec-024-outbox-contract.md)'s membership rule holds and the outbox serves them.

**6. The calendar's own followers collection in `to` means fan-out.** An `Update` or `Delete` whose `to` names a delivery target goes only there. `as:Public` and the anchoring calendar's own followers collection are not targets; when `to` names nothing else, the activity goes to the followers. Any other entry, another actor's followers collection included, keeps the activity targeted (`explicitRecipients` in the outbox service).

**7. Either signal makes an inbound event not open.** `parseInboundEvent` stores `not_open` when the label says `not_open` or when the event is quietly addressed, whichever arrives, and `open` otherwise. An `open` label does not override quiet addressing. Of an array of labels only the first is read, and a label with any other value or shape is ignored. A stored `open` on a remote event therefore means "not marked not open", not that its owner said it is open.

Two checks read an inbound activity's addressing. They stand side by side in `helper/addressing.ts` and are never merged, because they answer different questions:

| | `isPubliclyAddressed` | `isQuietlyAddressed` |
|---|---|---|
| Question | May this delivery be treated as public? | How did the owner address this event? |
| True when | `as:Public` is in `to` or `cc` | `as:Public` is in `cc` and not in `to` |
| Object and envelope both carry addressing | both must be public | the object decides |
| Only one carries addressing | that one decides | that one decides |
| Neither does | false | false |
| Used for | the auto-repost addressing guard | the stored audience |

When an `Announce` brings an event in for the first time, only the fetched event is read: the Announce's addressing is the reposter's, not the owner's. Events addressed to followers only, with `as:Public` nowhere, are outside this decision. Without a label one is stored as `open`, and the addressing guard keeps its owner's own `Create` from being auto-reposted.

**8. Only the owner changes a stored audience.**
- *Create.* A remote editor's `Create` (a Person actor) is read like any other sender's: its label and its quiet addressing count, and the receiving calendar's default is not applied. Pavillion's own remote-editor path sends neither signal, so an event created that way is stored `open` whatever that default is. `eventStatus` differs, since it needs the verified origin even on a `Create` ([DEC-014](dec-014-create-original-announce-repost.md)).
- *Update.* An `Update` changes the audience only when two things hold: its actor is the calendar stored as the event's author (`attributed_to`), and `verifiedOriginMatchesEvent` holds on the inbox row's `auth_origin` ([DEC-013](dec-013-inbox-authenticated-activity-log.md)), never on a host taken from `actor`. Another calendar's `Update` is refused whole. An authorized remote editor's `Update`, or the owner's own without a matching verified origin, applies without the audience.
- *Every such Update restates the audience.* One with no label and no quiet addressing makes a not-open event open again. `eventStatus` differs here too: when absent, the stored status stays.
- *A change withdraws nothing.* Existing reposts stay and no `Undo` is sent. Later activities for the repost's Note follow the new audience.

**9. Auto-repost skips a not-open event unless the follow takes them.** The switch is `auto_repost_not_open`, one per follow and off by default. It narrows the originals and reposts policies and never replaces them. The guard reads the stored event, not the activity that arrived, so each calendar in a chain of reposts decides for itself. An event that cannot be read is skipped. A skip writes nothing: no share, no outbox row and no dismissal. Unlike [DEC-008](dec-008-unpost-dismissals.md)'s dismissal it is not sticky, so a later delivery is decided afresh. Manual repost stays possible, and shows the label before the person reposts.

## Context

Some events belong on a calendar's public page without being meant for everyone who might see them, such as a members' meeting. Community calendars that follow the organizer can repost automatically, which carries the event to a wider public than the organizer meant. An owner had no way to say so, on the page or to another server.

[DEC-014](dec-014-create-original-announce-repost.md) decides which activity type means what, and DEC-024 decides what the outbox serves. Neither decides who an event is for.

## Alternatives Considered

1. **Amend DEC-014 or DEC-024.** The rules span the wire, storage, delivery and repost policy. Split across those records, no file would state them whole.
2. **Deliver to followers only.** Leaving out `as:Public` suggests a confidentiality the product does not offer, since anyone can follow and the event's page is public. It would also change what other servers show for an event that is meant to be seen.
3. **A `pavillion:`-prefixed label.** Only Pavillion would understand it. schema.org already has the term, and other event platforms already declare the prefix.
4. **Let the Announce's own addressing decide.** That is the reposter's statement, not the owner's. A server that does not address quietly would clear the owner's choice at the first hop.
5. **One addressing check for both guards.** Requiring both copies to agree is right for "may this be treated as public" and wrong for "what did the owner say", which the event's own copy answers alone.

## Rationale

A label states the owner's intent exactly, and quiet addressing carries it to servers that read addressing but not the label. Reading either as enough errs toward reposting less, which a person can correct with a manual repost. Storing the result on the event gives the badge, the repost guard and outbound addressing one source.

Because the audience decides what other calendars repost, only the event's stored author at its verified origin may change it once stored. Restating it on every owner `Update` lets the owner change it in either direction without a separate signal.

## Consequences

**Positive:**
- An owner can publish an event and ask that it not be spread automatically.
- A calendar that wants a source's not-open events, such as a parent organization's, can turn them on for that follow.
- The choice travels with the event across any number of hops.

**Negative:**
- Other servers may list or repost a not-open event. By DEC-014's version-skew rule, a Pavillion server that predates this decision ignores the label too. The label is a request, not a guarantee.
- An event another server addresses quietly for its own reasons is stored as not open.
- An owner who marks an event not open after it was reposted has to ask the reposting calendars to take it down.
- A quiet `Update` or `Delete` stores the followers URL in `to`, and delivery compares it with one built from the calendar's current URL name. If a calendar rename is ever added, a quiet row still waiting would match no longer and would miss the followers. `setUrlName` has no caller in the application; adding one must handle this along with DEC-024 rule 5.
