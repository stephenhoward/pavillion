# DEC-025: A Repeat Follow Is Re-Accepted

> Date: 2026-11-22
> Status: Accepted
> Category: Technical
> Stakeholders: Tech Lead

## Decision

A `Follow` from an actor already recorded as a follower of the calendar gets one fresh `Accept`, for every peer, local and remote. No second follower row is written and no second notification is emitted. The inbound Follow means one thing on this path whatever state the calendar holds.

The re-accept is bounded by the inbound limiters already in place (`rateLimit.activitypub.actor`, per verified peer origin, and `rateLimit.activitypub.calendar`); no per-pair cap is added. On the local path the follow API limiter (`rateLimit.calendarFollow`) bounds it. A same-instance follower's catch-up runs on each Accept (see [DEC-024](dec-024-outbox-contract.md) rule 3) and brings in only activities never delivered to that follower (rule 8) when repeat Accepts are handled one after another; concurrent Accepts can overlap their catch-ups and deliver an activity twice.

## Context

A follow can be left pending on the follower's side, for example by a stale row from before an earlier fix. Skipping a Follow from an existing follower leaves it stuck; answering it with a fresh Accept is the fediverse norm for recovering a pending follow. The ruling changes which activities are emitted in reply to an inbound Follow for every peer, so it is a federation-semantics decision, not an implementation detail.

## Alternatives Considered

1. **Skip a Follow from an existing follower.** Leaves a follow stuck pending with no recovery path, and answers the same inbound activity differently depending on stored state.
2. **Re-accept for local actors only.** Splits the behavior by peer type for no safety gain; a remote refollow is as safe as a local one.
3. **Refuse a Follow whose object is not this calendar's actor.** Changes which Follows are accepted, first Follows included. Not taken on here; delivery already goes only to the signature-pinned sender, so a mismatched object cannot redirect an Accept.

## Rationale

An Accept is idempotent on the follower side. A Pavillion peer re-runs its backfill, which the `ap_inbox` key makes idempotent ([DEC-013](dec-013-inbox-authenticated-activity-log.md): safe by construction), and other servers treat it as a confirmation. Repeat Follows at most double an existing ceiling, since Follow/Undo churn already yields one Accept per two inbound activities.

## Consequences

**Positive:**
- A follow stuck pending recovers when the follower re-sends the Follow.
- One rule for every peer.

**Negative:**
- Each repeat Follow writes one more outbox row (an unserved Accept) and, for Pavillion peers, triggers a backfill that finds nothing new. Retention of those rows falls under the general outbox retention work.
