# DEC-028: A Blocked Actor's Follow Is Rejected

> Date: 2026-12-29
> Status: Accepted
> Category: Technical
> Stakeholders: Tech Lead, Calendar Owners, Instance Administrators

## Decision

A calendar can block an actor from following it, and an administrator can block an actor from following any calendar on the instance. A block ends the actor's existing follows, sends a `Reject(Follow)` for each, and answers every later Follow from that actor with a `Reject` until the block is undone.

**1. A block takes precedence over [DEC-025](dec-025-repeat-follow-reaccept.md)'s re-Accept.** `processFollowAccount` checks `isActorBlocked` before anything else. A blocked actor's Follow gets one `Reject` on the calendar's outbox, never an `Accept`; it writes no follower row and emits no `activitypub:calendar:followed`. DEC-025 governs every Follow that passes this gate.

**2. The gate is a deny-list keyed on the claimed, canonicalised actor URI.** `isActorBlocked` (`src/server/activitypub/helper/blocked-actor.ts`) looks up the Follow's `actor`. [DEC-013](dec-013-inbox-authenticated-activity-log.md) makes `auth_origin` the policy key for gates on the sender's identity, but `auth_origin` names a server and this block names one actor on it. The claim is admitted under DEC-013's rule for deny-lists: a self-asserted claim may add a rejection, never feed an allow or an exemption. A blocked actor cannot pass the gate by claiming another actor's URI: on a signed POST, `verifyActorPermission` (`src/server/activitypub/helper/http_signature.ts`) requires the activity's `actor` to equal the actor that the signing key's `keyId` names. A same-instance Follow is written by this server, which sets its `actor`. An actor URI with no canonical form counts as not blocked; inbound validation has already refused such an actor.

**3. Two URIs are the same actor when their canonical forms are equal.** `canonicalActorUri` lowercases the scheme and host and drops one trailing dot on the host, the default port and the fragment. It keeps the path, its case included, and the query. URL parsing also resolves dot segments in the path and percent-encodes its non-ASCII characters. It refuses a URI that carries credentials. Blocks store only this form, and both sides of a comparison go through it. Follower actors are stored as received, so one actor can hold several follower rows; a block ends every follow whose stored URI has the blocked form, with one `Reject` per calendar and stored URI. An administrator's block refuses a URI with a query, because no inbound actor with one is accepted. A block whose canonical URI is longer than 255 characters, the width of the column, is refused on either path.

**4. One table, two scopes.** An `ap_blocked_actor` row names a calendar or, with a null `calendar_id`, the whole instance, calendars created later included. The gate matches either scope. Listing and undoing stay within one scope: a calendar never sees or lifts an instance-wide block, and undoing one scope's block leaves the other's in force. No blocking account is stored. A row lasts until it is undone or its calendar is deleted. The calendar's owner, any of its editors, or an instance administrator may block, list and undo for a calendar: `blockFollower`, `listBlockedFollowers` and `unblockFollower` each check `userCanModifyCalendar`. The instance-wide methods (`blockActorInstanceWide`, `listInstanceBlockedActors`, `unblockActorInstanceWide`) take no account and check no role: `adminOnly` on Moderation's routes is the only check, so any new caller must make its own.

**5. The table lives in ActivityPub, although instance blocks live in Moderation.** This block governs the follow relationship, which ActivityPub owns, and one gate reads both scopes. An instance block gates every inbound activity by origin, which is moderation policy. The administrator's routes are Moderation's and reach the block through `ActivityPubInterface` ([DEC-003](dec-003-domain-driven-architecture.md)). "Instance block" keeps its Moderation meaning; an actor blocked everywhere here is an instance-wide block *of an actor from following*.

**6. The scope is the follow relationship only.** A blocked actor's other activities still arrive and are handled as before. It still receives the `Update` and `Delete` of an event it reposted, as an observer of that event. Undoing a block sends nothing and restores no follow: the actor has to follow again.

**7. Rows first, then the outbox.** The block row and the follower deletions commit in one transaction, and the Rejects are queued after it. A crash between the commit and the outbox write leaves the block in force with no `Reject` sent: the peer believes it still follows, receives none of the calendar's new events, and gets a `Reject` at its next Follow. This is accepted. A `Reject` that cannot be queued is logged and not retried, and the block still succeeds.

**8. A block and an inbound Follow run one after the other.** Both take `lockActorFollows`, a PostgreSQL transaction-level advisory lock keyed on the canonical actor URI, and the Follow checks for a block again under it before it stores a follower. Either the block sees the new follower or the Follow sees the block. The lock is not on the stored actor row, because a blocked actor may have no row yet or several. It relies on READ COMMITTED, PostgreSQL's default, so that the second check sees what committed while it waited. On SQLite it does nothing.

**9. The `Reject` goes only to the Follow's actor.** The outbox's `Reject` case mirrors `Accept`: its one recipient is the embedded Follow's `actor`, never the followers. The `Reject` for a follow that a block ended carries no Follow id, because follower rows store none, so another server has to match it by the Follow's actor and object. Pavillion's `processRejectActivity` does not read the embedded Follow's actor. It requires the Reject's sender to equal the Follow's object, then removes the receiving calendar's follow of that sender. `Reject` is not a type the public outbox serves ([DEC-024](dec-024-outbox-contract.md)). A follower on this instance is reached through local dispatch, where `processRejectActivity` finds the followed calendar whether its actor is remote or local; ending a same-instance follow on the follower's side depends on that.

**10. A stranded `Reject` may arrive after a later `Accept`.** DEC-024's supersession check does not cover `Reject`. If a restart strands one, and the block is undone and a new Follow accepted before the outbox drain delivers it, the peer drops a follow this instance still holds. This is accepted, as DEC-024 accepts other stale deliveries. A new Follow repairs it, through DEC-025's re-Accept.

## Context

Follows are accepted automatically, so removing a follower without a block achieves nothing: the actor follows again and is accepted. A calendar with a hostile follower had only the instance block, which an administrator applies and which cuts off a whole server.

## Alternatives Considered

1. **Remove the follower without a block.** The next Follow is accepted.
2. **Refuse the Follow silently.** The peer keeps a follow that is pending or that it believes is active. A `Reject` is honest, and other servers show it as a removed follower.
3. **Key the gate on `auth_origin`.** It cannot tell one actor on a server from another, so it would block every calendar there. That is the instance block.
4. **Keep instance-wide actor blocks in Moderation.** The gate would read two tables in two domains to answer one question.
5. **Queue the `Reject` before the block commits.** If the block rolled back, the peer would drop a follow this instance keeps.
6. **Lock the stored actor row.** It misses an actor with no row yet, and one stored under several forms of its URI.

## Rationale

The block is an explicit "no" from someone who may act for the calendar or the instance, so it has to outlast the next inbound activity. [DEC-008](dec-008-unpost-dismissals.md) is the other sticky per-calendar "no", for a reposted event. Checking the block first keeps DEC-025 whole for everyone else: a repeat Follow still means one thing unless someone has said no to that actor. Each residual above fails on the side the blocker chose, or is repaired by an ordinary Follow.

## Consequences

**Positive:**
- A calendar's owner or editors can end one follow for good without an administrator, and a mistaken block can be undone.
- A refused actor is told, on every attempt.

**Negative:**
- Each refused Follow writes one unserved outbox row. The limits are those on DEC-025's Accepts. `rateLimit.activitypub.actor` and `rateLimit.activitypub.calendar` bound Follows that arrive at the HTTP inbox. `rateLimit.calendarFollow` bounds same-instance Follows, which never reach that inbox. No per-pair cap is added.
- A block names one actor. The same person can follow from another actor; stopping a whole server takes an instance block.
- Every writer of follower rows must take the lock and run the check itself. `processFollowAccount` does. `addFollower`, exposed on `ActivityPubInterface`, does neither; it has no caller in the application today and must not gain one without them.
- The block and unblock log lines name the block and calendar, not the actor, above debug level. Other federation log lines, such as inbox arrival and outbox delivery, can still name it.
