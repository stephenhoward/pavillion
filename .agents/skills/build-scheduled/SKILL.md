---
name: build-scheduled
description: Use when running `/spawn-bead-workers --scheduled` (the unattended epic build), when reading or writing a `spec:building`, `spec:built`, `spec:stalled` or `build:hold` label, a `## Build state` or `## Build stall` notes block, or the `reports/spawn-bead-workers/` run report, or when another command needs to know which roots the scheduled builder holds.
---

# Build, scheduled

The unattended mode of `/spawn-bead-workers`, modelled on `/plan
--scheduled`: one root at a time, no human, a report. A run goes on to
another root only as "Going on to the next root" below says. Chain
mechanics stay [`bead-wave-orchestration`](../bead-wave-orchestration/SKILL.md)'s;
this skill adds what goes around them. `build.ts` means
`npx tsx .agents/skills/build-scheduled/scripts/build.ts` (no command: usage).

## Overrides of the attended flow

The attended phases apply as written, except:

- **No questions.** Phase 2 proceeds with every enriched chain.
- **Missing epic analysis** (no Bead Analysis heading): skip the root with a
  report line; never offer `/analyze-bead`.
- **Phase 1's `spec:ready` removal** becomes the `spec:building` write, so a
  `spec:*` label holds mid-chain leaves away from `/clear-backlog`.
- **Root status.** Never change it or `bd close` the root; the sweep's close
  step is skipped. The maintainer closes it after merging.
- **Escalation.** An implementation blocker gets one counted retry with an
  adjusted approach, then leaf escalation and chain truncation as the wave
  skill defines them. Never escalate the root: it goes to `spec:stalled`.
- **Stalling with other chains in flight.** In-flight levels run to their
  verdict and green ones are submitted and recorded; then `spec:stalled`,
  and stop without starting another root.
- **Never merges.** The run ends at PR creation; implementers get the
  canonical `implementer-prompt-template` prompt with nothing appended.
- **Phase 6 submit and PR text, and Phase 7's report**: see Publication
  guards and Completion; never `gh pr edit` directly.

Never: run `gh pr merge`, set auto-merge (`enablePullRequestAutoMerge`, `gh pr merge --auto`), run `git push --force`, `gh repo edit` or any `gh api` write; pushing happens only inside `stack.ts submit` and `stack.ts sync`, each right after `still-ours`; sync's restack push is the only rewrite of remote history, and runs only when `validate-prs` reports `sync_first`.

Nothing in the repo stops a token with merge rights: give the scheduler
slot one with no merge or admin rights. [`slot-settings.json`](slot-settings.json)
is a deny list against accidents, not enforcement: shell wrappers, `env`,
gh aliases, `npx tsx -e`, `git -C` and MCP merge tools reach around it.

## Preflight, gates and selection

`validate-flags`, then `preflight --owner-pid $PPID`, then `gates`; each
prints its readings and fails closed, and a failure ends the run with one
report line. On `dryRun: true` run `build.ts dry-run` alone: no preflight,
no lock, no write. Its `selected` line is the root's id, `none`, or
`none (parked: <id>, …)`; a failed gate shows only in `gates`. Its
`chain_plan` is the selected root's `stack.ts plan` output as printed,
`stackedOn` included: per chain, the blocker leaf it may be stacked on, or
null. The lock is one run per clone, its worktrees included; no repository
setting is read. Preflight prints this run's own id (`run`): `write` and
`release` take `--run <id>` and refuse another run's lock. Every exit after
preflight, a failed gate included, ends with `release --run <id>`.

`gates` prints the selection, with each skipped root and its reason. The
`spec:building` root with the lowest id that is neither held (`build:hold`,
`needs-human`) nor parked resumes, ahead of every `spec:ready` root. With
none to resume, the highest-priority `spec:ready` root starts; within one
priority, the lowest `rank:N` first and unranked roots last, then the
earliest ready. Time ready is a label-event time when bd supplies one,
else the root's last `## Spec state` line (written by the planner's
`spec:ready` write), else its `updated_at`; the selection and the gate
reading name the pick's priority, its rank when it has one, and which source
its time came from. An open `spec:ready` root that carries `route:fix`, has
no child of any status and no open `blocks` dependency is skipped as
`fix route: the backlog sweep ships it` (the `route:fix` paragraph in
[`labels-and-blocks.md`](../plan-scheduled/labels-and-blocks.md)).

**Parked.** A `spec:building` root is parked when no unfinished chain can
build its next leaf and at least one waits on something only the maintainer
can clear: another chain's recorded PR that is still open, or an open bead
outside the chain plan, such as a `Decide:` leaf. `gates` works this out
afresh each time; there is no label for it. A parked root is skipped as
`parked: waiting on #<pr>, <bead-id>`, is listed in `selection.parked`, and
takes no firings. Once a PR merges or a bead closes and a chain can build
again, the root is no longer parked and resumes as above. A root the
maintainer has moved back from `spec:stalled` is not parked until a run
writes its next block, whatever it waits on.

**Two roots a lane.** A `spec:ready` root starts only while its own lane
holds fewer than two open `spec:building` roots, held and parked ones
included. When nothing resumes, a root kept out this way is skipped as
`lane <office> holds <n> spec:building roots (the cap)`. Selection never
starts a third. A maintainer who moves a `spec:stalled` root back to
`spec:building` can exceed the cap: those roots still resume, and no new one
starts until fewer than two are left.

**Open PRs.** The prior-epic gate (`prior-epic-in-review`) passes on a
`spec:built` root whose recorded PRs are still open and names them, so an
epic waiting for review does not hold its lane. It fails when the
root has no Build state block. It also fails when the last block is malformed
and either no PR can be read from it or a PR read from it is still open. The review-queue gate (`queue`) is the only limit on open
PRs; it also runs on a resume and before each new level.

**Lanes.** `--scheduled --lane=<office>` (`product`, `engineering` or
`operations`, at most once) restricts the run to one office's roots:
`validate-flags` returns it as `lane`; pass the same `--lane=<office>` to
`gates`, or to `dry-run` on `dryRun: true` (`gates --queue-only` takes
none). Resume, the prior-epic gate and the ready order
then see only that lane's roots, and the gates result, the selection and
the report name the lane. A root's lane comes from its own labels: exactly
one `office:` label names it; none puts it in the engineering lane, and the
selection and gate reading say it was taken as unlabelled; two or more put
it in no lane, skipped with a reason naming the labels. A root's children
are never filtered by lane: resume, chain planning and the completion sweep
read all of them. The queue gate stays global, the same in every lane, and
the lock stays one run per clone, so lanes run one after another, not side
by side. No lane is the whole queue, as before. The dry run is how an
outside runner names the firing's worktree: `dry-run --lane=<office>`
selects exactly what `gates --lane=<office>` would. The worktree belongs to
the firing, not to the root: the dry run's root is where the firing starts,
and a root it goes on to is built in the same worktree.

`build:hold` is maintainer-only. Never dispatch a `decision`-type
`Decide:` leaf: it is outside the chain plan and the maintainer closes it. A
root whose only open leaves are blocked on one is parked, like any other wait.

## Labels and the kill switch

Every write to the root is `build.ts write <root> --run <id>`: a re-read,
the write guard, then **one** `bd update` with the label flags and
`--append-notes`, argv only, never `--notes`. Its inputs are scratchpad files.

- **`spec:building`** is written over `spec:ready` with the first block
  before the first implementer spawns; **`spec:built`** by the completion
  sweep's flow; **`spec:stalled`** on any failure the retries cannot clear.
  Only the maintainer moves a root out of `spec:built` or `spec:stalled`.
- A stall takes `--stall-step`, a closed vocabulary the script checks, and
  the investigator's report as `--stall-file`. A stall no investigator
  looked at (`firing-limit`, for one) still needs the file: put the script's
  own refusal or reading in it. No failure text is ever typed on a command
  line. If a stall `write` is refused, report it and stop.

**Kill switch.** Run `still-ours <root>` before every level start. It refuses
`spec:ready`, so for such a root run it first right after the `spec:building`
write. `submit-check`, `publish-pr` and `write` apply the same check
themselves, except that a `write` over `spec:ready` (the first
`spec:building`, or a stall before it) checks that the root is still
`spec:ready` and not held. On exit 1, stop there, write nothing more, and add one report line.

## Build state

`## Build state` is append-only; readers take the last one outside fenced
text, and a malformed last block stalls the root with no fallback. A block
ends at its `stopped:` line: text appended to a root's notes after it, with or
without a heading, is not part of the block. It is
written with `spec:building`, after each level is submitted, and at every
stop, from a `--state-file`: the `next_state` that `build-state` prints,
with `chains` and `stopped` edited. `write` derives `firings`, `restart`
and the `firing:` line (the run id) from the notes, so every block of one
firing carries its count: never count.

`build-state <root>` prints `start.action`: `start` writes the first block
(set each chain's `next` to its `first_leaf`'s branch); `continue` resumes;
`restart` resumes a stalled root moved back (`write` resets the count);
`stall` stalls with step `build-state`. There is no start-over.

## Resume and stop points

Resume follows the wave skill's "Resuming an interrupted run", from the
last block, never the local checkout. On top of it:

1. `validate-prs <root>` before any checkout, push or edit of a recorded
   PR. Exit 1 stalls the root (step `validate-prs`) and touches no PR. This
   includes a `next` branch already on origin: a cut between submit and the
   block write. A recorded PR may be merged at any level; a closed one
   stalls, and so does a merged top above an open level. `start` in each
   `next` entry is where that chain's next level begins: the top's branch
   while the top is open, `origin/main` once every recorded PR merged, or
   null for a chain with no recorded level. `sync_first` means a recorded
   PR merged: run `stack.ts sync` first, except for the chains item 2
   leaves out.
2. `gh stack checkout <pr>` on each chain's `top` PR, each chain in its own
   checkout (`git-workflow/stacking.md` "Worktree mode"). A chain whose
   recorded PRs all merged gets neither checkout nor sync: `start` is
   `origin/main` or, at `next: done`, each of its PRs is `merged` in
   `prs`. Follow the wave skill's "A chain whose every submitted level has
   merged"; its new head's `submit-check` takes `--base main`. A stacked
   pair is one checkout for two chains, restored from the stacked
   chain's PR alone (the wave skill's "Resuming an interrupted run"). To
   find one, look for a `top` PR whose base is another chain's recorded
   branch (`gh pr view <pr> --json baseRefName`).
3. Redo each leaf in `redo`, except the head of a chain whose blocker in
   another chain has an open PR: discard its `next` branch, set the leaf
   back to `open` and do not redo it. The root then parks on that PR if
   nothing else can be built. The only discard is a local reset or delete
   of that chain's `next` branch; a submitted branch is only ever reset to
   `origin/<branch>`. The budget-cut `wip: <bead-id> …` commit goes with
   the discard; if this rule ever keeps branch work, it stalls every cut.

Never stop between a level's implementer closing its bead and that level's
build-guardian verdict. Before each new level run `still-ours`, `gates
--queue-only`, then AGENTS.md's Budget Signals bands and `/clear-backlog`'s
run-level stop rule; start it only if it can reach its verdict in the
session left (no `[budget]` signals: go on). Every stop writes its block
and adds its report line; the lock is released when the firing ends.

**Going on to the next root.** After a root parks or reaches `spec:built`,
the firing may build the lane's next root. `gates` decides that, not the run:

1. Write the root's stop block, or its `spec:built` write.
2. `git fetch origin main`: a PR that merged during the firing can unpark
   the next root, whose branches must start from that merge. Return the
   checkout to detached `origin/main`, remove the chain worktrees, then run
   `stack.ts safe-to-start`.
3. Re-run `gates --lane=<office>` (plain `gates` in a whole-queue run). Go
   on only if all of these hold:
   - the gates pass;
   - the stopped root is listed in `selection.parked`, or its stop was the
     `spec:built` write;
   - `selection.root` is a root this firing has not stopped on;
   - the check before each new level, above, allows a level. For a
     `spec:ready` root leave out `still-ours`, which refuses that label, and
     run it right after the `spec:building` write instead.
4. Run that root through the normal flow, under the same run id and lock.

If any step fails or any condition does not hold, the firing ends. At the
firing limit `write` refuses a stop block: write the stall instead (step
`firing-limit`). A stall, a kill switch, a budget stop or any other refused
write always ends the firing; do not re-run `gates`.

## Completion

Once every chain is at `next: done`, run the wave skill's completion sweep
over every chain. A FAIL follows its failure path; one the retries cannot
clear, a conflicting integration merge (no level owns it) or a security
finding stalls the root (step `sweep`, finding in the stall file). On a pass:

1. Append the completion report to the end of each chain's top PR's
   Validation section (body from `gh pr view <n> --json body`) and publish
   it with `publish-pr`: verifier names with verdicts (`security-auditor`
   and `privacy-auditor` pass or fail only), chain and changed-file counts,
   and the sibling chains' top PRs as `#<n>` (not a "Stacked on" line).
   Both chains of a stacked pair get the report, each on its own PR.
2. `validate-prs <root> --text`: every recorded PR's published title, body
   and branch; exit 1 stalls the root (step `text-check`).
3. `write` with `--label spec:built --state-file <file> --firing ended`.
   Then see "Going on to the next root" under Resume and stop points.

## Publication guards

PR titles and bodies are composed from structured facts: the
`git-workflow/pull-requests.md` template written from the level's diff,
verifier names with pass or fail, file counts, sibling top-PR numbers.
Nothing comes from bead text, investigator output, verifier findings or
the epic description; findings stay in the notes and the report
([DEC-016](../../../docs/decisions/dec-016-health-report-disclosure-boundary.md)).

A level is published, in its checkout, by `submit-check <root> --leaf
<id> --base <branch>`, then `stack.ts submit`, then `publish-pr <root>
<pr> --leaf <id> --title-file <f> --body-file <f>`, the only way the run
sets a PR's title or body. On `"hold": true` (a `security` or `cve-watch`
leaf) the level stays unsubmitted and the root stalls at `chain <k> level
<n> submit`; any other rejection publishes nothing and stalls it at
`text-check`. History is never amended unattended. A stall after any
submit also runs `validate-prs <root> --text`, for the report only.

## Report

`reports/spawn-bead-workers/<YYYY-MM-DD>.md`, only once the report-path
check passes (a later run appends `## Run <HH:MM>`), created before the
first dispatch with the lane (or "whole queue"), the preflight, gate and
selection readings. Append as
it happens: each submit (PR number), red gate (one-line finding), retry,
label change, kill-switch stop, the stop and why, and the readings of each
re-run of `gates` after a stop. One firing keeps one report, which names
every root it touched; each line goes under the id of the root it is about,
never under another root's, and a re-run's readings go under the root that
just stopped. Bead ids are allowed
here, never in GitHub text, and so are `office:` labels; PR text names a
lane by its name alone (`prTextCheck` refuses the label form).
