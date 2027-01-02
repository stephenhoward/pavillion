# Labels and note blocks

The state vocabulary and the notes contract every pass writes against. Read
this when setting, clearing or interpreting a `spec:*` label, or when writing
or parsing a `Decisions made for you`, `Advisory Review` or `Maintainer check`
block.

## Labels

A root carries at most one `spec:*` label after any write this mode makes;
every state write enforces it, clearing a label the maintainer left behind.
The planner writes through `spec.ts state-write <label>`. The build labels
are written only through `build.ts write`, which also checks the run's lock,
the kill switch and the notes block; `build.ts state-write` only prints the
flags for inspection and is never a write path. The table is shared: `/plan --scheduled` owns the first six rows,
`/spawn-bead-workers --scheduled` (the
[`build-scheduled`](../build-scheduled/SKILL.md) skill) owns the three build
rows, and each script accepts only its own labels as a write target.

| Label | Meaning | Set by |
|---|---|---|
| `spec:drafted` | Description, design and acceptance written; advisors reviewed (or none applied — then without `advised`). Waiting for the maintainer to approve or revise, or for tooling outside this repo to approve (the `spec:approved` row). | this mode |
| `spec:blocked` | Drafting or revising was refused in whole or part, an advisor still requested changes after one refinement, a revise reached an already-decomposed root, decomposition missed its gate three times, or a fix-route root needs more than one pull request. Waiting for the maintainer, who restarts it by setting a label, never by removing one: `spec:approved` if its notes hold a Planned hierarchy heading (the approved pass resumes it), otherwise `spec:revise` with a note. Exception: a stopped fix-route root needs a new Planned hierarchy block with a row per leaf before `spec:approved`, or it stops again (the `route:fix` paragraph below). | this mode |
| `spec:revise` | The maintainer sent the spec back with a note in the notes field. The next run re-drafts it and ends it on an *Outcome labels* row (`spec:drafted`, or `spec:blocked` on a refusal). | maintainer only |
| `spec:approved` | The maintainer approved the spec. The next run decomposes it, unless the ready hold (below) keeps it at this label while its lane has eight ready. | the maintainer, or tooling outside this repo, under the maintainer's rule for bug fixes whose Maintainer check needs nothing; never by this mode |
| `spec:decomposing` | Decomposition or analysis is in progress, or was interrupted. The next run completes it rather than starting over. | this mode |
| `spec:ready` | Every leaf except `decision`-type `Decide:` leaves has an Implementation Context block; for a single-bead root, the root's own notes hold it. An open `Decide:` leaf awaits the maintainer and blocks its dependents. This mode is finished with the root. | this mode |
| `spec:building` | A scheduled build is under way, was cut between firings, or is parked: it can only wait for a PR to merge or a bead to close. A later scheduled build resumes it once it is neither held nor parked. | build-scheduled |
| `spec:built` | Every chain's levels are submitted and the sweep passed. Waiting for the maintainer to merge, then close the root. | build-scheduled |
| `spec:stalled` | The build hit a failure its retries could not clear. Waiting for the maintainer, who resumes it by setting `spec:building`. | build-scheduled |

`build:hold` is not a state label and no state write removes it: the
maintainer sets it to keep a root out of scheduled builds, and only the
maintainer removes it. The `## Build state` and `## Build stall` note blocks
the build labels travel with are written and parsed only by
[`build-scheduled`](../build-scheduled/SKILL.md)'s script
(`formatBuildState`, `formatStallBlock` and `parseBuildState` in
`scripts/lib/build.ts`); `build.ts build-state <root>` prints a root's last
block as JSON.

`rank:N` is not a state label and no state write removes it. It belongs on
roots only, with N from 1 to 5. Within one priority, the approved and revise
passes and the build's selection of a `spec:ready` root take the lowest N
first and unranked roots last; equal ranks fall to the oldest in the passes
and to the earliest ready in the build. If a root carries several, the lowest
counts; a malformed one (`rank:9`) is ignored. A rank never gates a root, with
one exception: a valid one exempts the root from the approved pass's hold
(below). It does not order drafting. `rankOf` in `scripts/lib/spec.ts` is the one
reader of the label.

`plan:N` is not a state label either; this mode reads it and never writes or
removes it. The maintainer, or tooling outside this repo, sets it on a root,
with N from 1 to 3, to name the root for drafting. If a root carries several,
the lowest counts; any other form (`plan:4`) is ignored. `plan:N` alone
chooses what is drafted, apart from P0 roots and the one bug slot
(drafting-pass.md, *Select*); `rank:N` orders only the approved and revise
passes and the build. A valid `plan:N` also exempts the root from the approved
pass's hold. `planRank` in `scripts/lib/spec.ts` is the one reader of the
label.

The **hold** keeps a `spec:approved` root at that label while its lane already
has eight open roots at `spec:ready` (approved-pass.md, *Select*). The lane is
the root's `office:*` label; a root with none counts as engineering, and one
with two is in no lane, so it is never held and never counted. `route:fix`
roots count. Never held: a P0 root, a bug, a `route:fix` root, a root with a
valid `plan:N` or `rank:N`, a root already at `spec:decomposing`, and a root
that also carries `spec:revise`, which the revise pass takes.

`route:fix` is not a state label and no pass writes or removes it: the
maintainer, or tooling outside this repo, sets it on a root whose approval is
its design review. A **sweep-owned fix root** is a root (no parent) that is
open, carries `route:fix` and `spec:ready`, has no child of any status and no
open `blocks` dependency. The label has three readers:

- the approved pass (approved-pass.md) analyses a childless `route:fix` root
  as a single bead, whatever the sizing check says;
- the build lanes ([`build-scheduled`](../build-scheduled/SKILL.md)) skip a
  sweep-owned fix root;
- the fix tier of `/clear-backlog --scheduled` ships a sweep-owned fix root,
  subject to that tier's own checks.

`/clear-backlog` Phase 0b is the one writer of `needs-human` on fix-route
beads, when a fix's pull request closes unmerged.

A fix-route root the approved pass stopped for needing more than one pull
request is decomposed by hand: the maintainer appends a new
`## Planned hierarchy` block with a row per leaf (approved-pass.md, *Plan*
step 2), then sets `spec:approved`, and the approved pass creates any child
that does not exist yet. Setting `spec:approved` alone repeats the
single-bead analysis, because the last block is still the `- none` line, and
the revise pass refuses `spec:revise` on any root with that heading.

## Outcome labels

The drafting and revise passes end each root on one row:

| Outcome | Labels |
|---|---|
| advisors ran, none still requests changes | `shaped`, `advised`, state write `spec:drafted` |
| no advisor plausibly applies | `shaped`, state write `spec:drafted` |
| REQUEST CHANGES persisted after the refinement | `shaped`, state write `spec:blocked` |
| any refusal, whole or partial | `shaped`, state write `spec:blocked` |

Drop `shaped` while description, design or acceptance is empty, and end on
`spec:blocked` (as a refusal) rather than `spec:drafted` if any of the three
is still empty. In the revise pass a row without `advised` adds
`--remove-label advised` only when a field was re-drafted: the label
describes the current spec, and a refusal that changes nothing leaves the
reviewed spec in place.

## Note blocks

Tooling outside this repo parses *Decisions made for you*, *Advisory Review*
and *Maintainer check* in the root's notes, whatever their suffix, so their
shape is a contract; build-scheduled parses *Spec state*. Nothing else goes
under a *Decisions made for you* heading: status, how a note was addressed and
hierarchy notes go in their own blocks (`## Revision notes`,
`## Decomposition notes`, `## Decomposition gate`).

**`## Decisions made for you`** holds only questions the attended command
would have put to the maintainer that no design ruling settles, each on one
unwrapped line, refusals first:

```
- **Q:** <question attended mode would have asked> — **A:** <answer> — <why>
- **Q:** <what was asked or attempted> — **A:** refused — <reason>
```

`spec.ts revise-note` finds a plain-text note by skipping these lines. An
empty block is exactly `none`. Below-the-line choices are ordinary design, in
the design field: implementation details, visuals skipped, how an advisor's
condition was met.

**`## Advisory Review`** has one line per advisor with its **final** verdict
only, in the Phase ADVISE format, and per adjustment a verdict-free line
`- adjusted for <advisor>: <change>`. Consumers scan for `REQUEST CHANGES`,
so it appears only as a final verdict. With no advisor applicable, the block
is `- none applicable — <why>`.

**`## Maintainer check`** records whether anything in a bug fix is the
maintainer's to decide. Every drafting or revise write to a root of type
`bug`, or whose title starts `fix:` or `fix(`, carries a new one, including a
write that refuses or re-drafts nothing. It is either

```
## Maintainer check
pull requests: 1
needs: none
```

or, in place of `needs: none`, one or more question lines:

```
- **Q:** <question> — **Recommended:** <answer> — **Because:** <reason>
```

- The first line is `pull requests: 1` or `pull requests: more than 1`; write
  `more than 1` when the number cannot be told.
- Each question is one unwrapped line, and `<reason>` is exactly one of the
  four words below. Any other line that is not blank makes the whole block
  unreadable, and the spec then waits for approval.
- The heading is exactly `## Maintainer check`, or that with ` (revision N)`.
  Readers take the last heading that starts with the name; any other form of
  it, such as `(outdated)`, makes the check unreadable, and an earlier block
  never counts in its place.
- It stands directly before `## Decisions made for you`, in the same
  `bd update`, so every write that carries a check also writes a new Decisions
  block after it, `none` if there is nothing to say. After that block, the
  check would hide a plain-text revise note.
- The two blocks end the notes. After the check's own lines the next line that
  starts with `#` is the Decisions heading, and after that come only its
  items, or `none`, and blank lines. Anything else makes the check
  unreadable: a missing Decisions block, a sub-heading, a line such as
  `#1844 …`, or the code fence or comment that closes around the blocks.
- The Decisions heading carries the check's suffix: none when the check has
  none, otherwise the same ` (revision N)`.
- Each Decisions item has the form `- **Q:** <question> — **A:** <answer>…`. A
  question without an answer makes the check unreadable.
- `needs: none` beside an item whose answer starts `refused` contradicts
  itself, and is unreadable too.

So any note added after the check makes it unreadable, and the spec waits for
the maintainer: a revise note, an office's note, a design ruling, or what an
attended command appends, such as the `## Advisory Review` of
`/plan <id> --readvise` or of `/plan <id>` on a `shaped` root, and the notes of
an attended analysis.

The reasons:

- `visible`: more than one reasonable answer for what a user sees or does.
- `sensitive`: changes stored data, federation, a public URL, payments,
  sign-in, privacy or security; or workflow permissions, triggers, secrets or
  action pins; or agent hooks or permissions; or anything under `.agents/` or
  in `AGENTS.md` that decides what runs, is approved or is published without a
  person; or removes or weakens a CI check or a guard script; or adds or
  changes a dependency; or the root is labelled `security`.
- `decision`: adds to, changes or contradicts a record in `docs/decisions/`.
- `unsure`: the planner cannot tell whether one of these holds.

Stored data is wider than database rows. It includes anything a fix makes
`bin/deploy.sh`, `bin/provision.sh`, `bin/entrypoint.sh`, the backup and
restore commands or `docker-compose.yml` delete, overwrite, regenerate or move
on a host that is already running: the database, backups, uploads, volumes,
`.env` and secrets.
Operators install by cloning `main`, so such a fix can reach them at merge,
before any release. A fix to these files that only changes a message, an exit
code, or a check that refuses earlier is not `sensitive` for this reason. If
the planner cannot tell which it is, the reason is `unsure`.

Past cases where a question line must appear:

- autosave or an explicit Save on a settings screen (`visible`);
- whether an instance block covers subdomains (`sensitive`);
- a change that amends a decision record (`decision`);
- a change to how a restore runs over a live database (`sensitive`).

A refusal is always a question line here as well as a *Decisions made for you*
item. From the refuse list (drafting-pass.md), a public URL, federation or a
destructive migration is `sensitive` and a decision record is `decision`; a
root blocked because a field is still empty, and a refusal in step 0 or 1 of
the revise pass, is `unsure`. A root labelled `security` always gets a
`sensitive` line, and waits even when its block lacks one. A routine choice
goes only under *Decisions made for you*, with the alternatives named.

A check counts only while the root is `spec:drafted`, so a root blocked on an
advisor never counts as clear. It judges the spec it was written with: whoever
changes the description, design or acceptance by hand marks it outdated, as
attended `/plan` does (`.agents/commands/plan.md`, CONFIRM-AND-WRITE).
`maintainerCheck` in `scripts/lib/spec.ts` parses the block, and
`spec.ts inspect` prints it as `maintainer_check`: `null` when it is missing,
unreadable or followed by a later note, or lacks the `sensitive` line of a
`security` root.

**`## Spec state`** records when a root reached `spec:ready`. The state
write to `spec:ready` appends it in the same `bd update`, always under a
heading of its own so the line never falls inside another block, holding one
dated line:

```
## Spec state
- spec:ready <YYYY-MM-DDTHH:MM:SSZ>
```

`spec.ts state-notes spec:ready [<file>]` prints that call's
`--append-notes` value: the file's text, then the block. A write to any other
label appends no such block. build-scheduled orders roots of equal priority
and rank by the last such line (`parseSpecState` in `scripts/lib/build.ts`),
falling back to `updated_at`.

**Design rulings.** Maintainer rulings on design forks, made before drafting,
live in notes blocks with a Design ruling heading (singular) and in a
`## Design rulings` description block, kept verbatim. Each is settled: never
re-ask, contradict or list it under *Decisions made for you*. It also settles
a *Refuse rather than guess* fork (drafting-pass.md): the maintainer's call
in advance.
