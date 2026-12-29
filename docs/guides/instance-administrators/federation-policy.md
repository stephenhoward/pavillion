---
description: Decide who your Pavillion instance federates with — allowlist, blocklist, and the harder question of what to do when another admin asks you to defederate from somewhere.
---

# Federation policy

> Status: placeholder. This guide will be written before launch.

The hardest social judgment in this section. Federation is by default open — your instance will accept activity from any other Pavillion or other ActivityPub event platform that asks. Most admins want some control over that. The shape of the control is a choice, and the consequences of getting it wrong cut both ways.

## Planned scope

- The two postures: blocklist (open-by-default, refuse specific instances by name) and allowlist (closed-by-default, accept only specific instances by name). Hybrid postures and when they make sense
- When a blocklist is the right call: most community instances, most regional instances, anywhere "we federate with the network and handle bad actors by exception"
- When an allowlist is the right call: org-internal instances that federate only with sister instances, high-risk or sensitive communities, instances that want a curated network experience
- The mechanics: where the lists live, what blocking actually does (refuses inbound activities, doesn't send outbound, displays accordingly), how to add and remove entries
- How far a block reaches: blocking `events.example.org` covers every host under `example.org`, because the block is stored as the registrable domain. Tenants of a shared host that isn't on the Public Suffix List are blocked together. The list and the confirmation show what was stored
- Inbound and outbound asymmetry — your calendars' new events, changes and deletions are no longer sent to a blocked server. It may therefore go on showing an event you have since deleted, and it can still read whatever is public
- The conversation that comes up sooner than you expect: another admin asks you to defederate from a third instance. How to handle it without becoming a clearinghouse. What to ask them, what counts as evidence, what isn't your job to evaluate
- Documenting your policy publicly. A "who we federate with and why" page does more for trust than a long CoC does
