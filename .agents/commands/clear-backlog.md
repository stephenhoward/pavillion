# Clear Backlog

Easy-win-first backlog sweep. Surveys open beads, triages them into tiers,
preflights the candidates to drop stale/blocked work, and ships the **Tier A
easy wins** autonomously — one branch/PR per bead — regardless of priority
(a scheduled run orders each tier first, and ships small docs or test fixes
together as one PR, the bundle; see Phase 3).
Reports what shipped and surfaces the beads that need a human decision.

Use it to drain the long tail of small, well-scoped chores quickly.

Tier B runs only with `--include-b` (or `--scheduled`, which implies it), and
**every Tier-B judgment is made by the advisor agent** — see "The Tier-B
advisor" below. The orchestrator never makes a Tier-B call itself. The medium
tier runs only with `--scheduled`, after Tier B, and its residual calls go to
the same advisor.

Beads that are **not** small leaf chores (decision-spikes, features, large
rippling refactors, structured epics) are explicitly **excluded** here and left
for the `/plan` → `/analyze-bead` → `/spawn-bead-workers` pipeline or
human-in-loop work. Do not force them through this command. One exception:
under `--scheduled`, the fix tier ships approved fix-route roots (Phase 1).

## Arguments

- *(no args)* — default: survey → triage → preflight → **auto-run Tier A** →
  report. No confirmation gate; Tier B, medium and C are not touched.
- `--confirm` — present the Tier A/B/medium/C triage and ask which batch to run before
  dispatching anything (human-in-loop mode).
- `--triage-only` / `--dry-run` — run the settle step (Phase 0b), produce the
  tiered triage report, and stop. No changes beyond what settle makes. With
  `--scheduled` it is the **scheduled dry read** (see "Scheduled mode").
- `--include-b` — after Tier A completes, also run Tier B (small + one
  decision). Implies the same per-bead dispatch flow, with the advisor gate:
  each Tier-B bead's decision is made by the advisor agent, the PR title
  carries a `[Tier B]` prefix, and at most **3 Tier-B PRs** ship per run.
- `--scheduled` — unattended mode, run several times a week. Implies `--include-b`; asks no
  questions and never waits on a human (anything that would have been a
  confirmation or a "needs your decision" prompt goes into the report
  instead); runs the **queue gate** before dispatching anything, ships the
  **fix tier** (approved fix-route roots) first at up to **3 PRs**, then at most
  **8 Tier-A PRs** and **2 medium PRs**, holds every tier to the **sweep stop**
  (9 open PRs, its own included), and writes the per-run **report file** as it
  goes — see "Scheduled mode" below. Mutually exclusive with `--confirm`. The
  queue gate and the sweep stop apply ONLY in this mode: a manual invocation
  (any other argument combination) never checks the queue.
- `--bead-ids <id>[,<id>...]` — skip selection/triage; run exactly these beads
  through preflight + dispatch. Use for a curated set you already chose.
- `--parallel` — dispatch up to **3** implementers concurrently (default:
  serial). Only safe when the targeted beads touch **disjoint files** — see the
  same-file overlap warning in Phase 3.
- `--analyze <id>` — route a single design-fork bead to the analysis subagent
  (Phase 4) instead of an implementer.

## Skill dependencies (source of truth — do NOT re-inline)

- [`git-workflow`](../skills/git-workflow/SKILL.md) — branch/commit/PR
  conventions. **No bead IDs** in any GitHub-facing artifact; conventional
  commits; no invented scopes. Every implementer loads this before committing.
- [`implementer-prompt-template`](../skills/implementer-prompt-template/SKILL.md)
  — the canonical implementer contract. **This command uses a documented
  *lightweight variant*** (see "The lightweight implementer" below): the
  refusal-on-unenriched protocol is intentionally bypassed because the triage +
  preflight steps replace formal enrichment for small leaf chores. Everything
  else (bead-first read, scoped edits, TDD, pre-close checklist, never run the
  full suite) is preserved.
- [`standards-routing`](../skills/standards-routing/SKILL.md) — each implementer
  discovers the relevant project standards skills for its change.
- [`bead-state-assessment`](../skills/bead-state-assessment/SKILL.md) /
  [`epic-bead-workflow`](../skills/epic-bead-workflow/SKILL.md) — the
  lifecycle-state and needs-human escalation concepts this command's preflight
  and needs-decision handling are built on. Escalate unworkable beads with
  `npx tsx .agents/tools/bead.ts escalate <id> "<reason>"`, except `route:fix`
  beads: only list those under *Needs your decision*, because Phase 0b is the
  one writer of `needs-human` on them.

## Process

### PHASE 0: Preflight the environment

Run every `bd` command from the **workspace root** — `bd`'s database
resolution is cwd-dependent; `cd`-ing into a scratch/tmp dir makes it report
"no beads database found". Then:

```bash
git fetch origin
```

- `main` is often checked out in another worktree, so you may not be able to
  `git checkout main` here. That's fine — **every implementer branches off
  `origin/main`**, not local `main`.
- Run in a worktree that has `node_modules` (lint/tests need it). Do **not**
  give implementers isolated git worktrees — a fresh worktree lacks
  `node_modules` and breaks `npm run lint` / vitest.

### PHASE 0b: Settle shipped beads

Runs at the start of **every** run, in every mode (`--triage-only`,
`--bead-ids` and `--scheduled` included), before candidate selection and
before the scheduled queue gate. A bead this command ships is held
`in_progress` with a `PR: <url>` note rather than closed (see "Ship it"); this
step is what closes it once the pull request merges.

List every `in_progress` bead whose notes carry a
`PR: https://github.com/.../pull/<n>` line written by this command:

```bash
bd list --status=in_progress --limit 0 --json --no-pager \
  | jq -r '.[] | (.notes // "") as $n
      | ($n | [scan("PR: https://github\\.com/[^\\s]+/pull/([0-9]+)")] | last) as $m
      | select($m != null) | "\(.id) \($m[0])"'
```

For each `<id> <n>` pair, read `gh pr view <n> --json state,mergedAt`:

- **MERGED**: `bd close <id> --reason "PR #<n> merged"`.
- **CLOSED** without a merge: `bd update <id> --status open --append-notes
  "PR #<n> closed unmerged on <date>"`, and list the bead in the report's
  **needs your decision** section with that reason. For a bead labelled
  `route:fix`, add `--add-label needs-human` to the same call, so the fix tier
  does not ship it again until the maintainer removes the label. This step is
  the only writer of `needs-human` on fix-route beads.
- **OPEN**: leave it alone.

The beads of a bundle (Phase 3) share one pull request. The query prints one pair
for each and each is settled alone, so all close when it merges and all reopen if
it closes unmerged. If review removes one bead's commit from an open bundle, set
that bead back to `open`; otherwise this step closes it when the rest merges.

A bead that is `in_progress` without such a note (for example the run's own
tracking bead) is never touched by this step. Record every bead closed or
reopened here, with its pull request number, for the report's **settled**
list.

### PHASE 1: Survey & tier

Pull the full open set (default JSON cap is 50 — use `--limit 0`) and build a
compact digest:

```bash
bd list --status=open --limit 0 --json --no-pager > /tmp/clear-backlog-open.json
```

**Fix tier — approved fix-route roots.** Runs only under `--scheduled`, ahead of
Tier A. It is selected by query, not judgment: the maintainer has already
approved the named change. The query prints every childless fix root with its
disposition:

```bash
# Sweep-owned fix root: the `route:fix` paragraph in
# .agents/skills/plan-scheduled/labels-and-blocks.md. `take` rows meet it.
bd list --all --limit 0 --json --no-pager | jq -r '
  . as $all
  | .[] | select(.parent == null and .status != "closed")
  | select((.labels // []) | (any(. == "route:fix") and any(. == "spec:ready")))
  | .id as $id
  | select(([$all[] | select(.parent == $id)] | length) == 0)
  | ([(.dependencies // [])[] | select(.type == "blocks") | .depends_on_id as $d
      | $all[] | select(.id == $d and .status != "closed") | .id] | first) as $blk
  | (if .status != "open" then "in-progress"
     elif $blk then "blocked:\($blk)" else "take" end) as $disp
  | [$disp, .priority, .created_at, .id, .title] | @tsv' | sort -t$'\t' -k2,2n -k3,3
```

- `take`: the tier, already in dispatch order (priority, then age).
- `in-progress`: with a `PR:` note (the Phase 0b pattern) it is the sweep's own;
  leave it to Phase 0b. Without one, list it under *Needs your decision* as
  "fix-route root in progress outside the sweep".
- `blocked:<id>`: list it under *Fix route* as "waiting: blocked by `<id>`".

Leave every bead this query prints out of the tiers below, so no bead is tiered
twice. A manual run has no fix tier: its *Spec in flight* check drops these
roots like any other `spec:*` bead.

Read each remaining bead's title + description and sort into tiers. Judgment,
not regex:

- **Tier A — true easy wins.** Settled design, ≤1–2 files, no real
  decision, low risk. Typical shapes: a type/annotation fix; a doc-comment
  addition; **additive** test coverage that mirrors an established pattern; a
  mechanical dedup with one clear target; a config-only change; a single-
  component sanitization/markup fix; consolidating split test files.
- **Tier B — small + one decision.** Contained refactor with a prescribed
  pattern but a real caller migration or one naming/scoping call: DDD interface
  extractions (make a property private; route a cross-domain import through an
  interface), helper extractions across 3–4 sites, deps-object constructor
  migrations, voluminous-but-mechanical stylesheet/token migrations.
- **Medium — analysed leaf, no open decision.** Runs only under `--scheduled`.
  A leaf qualifies only when **all** of these hold:
  1. its notes carry an Implementation Context block from `/analyze-bead`;
  2. it has no `needs-human` or `needs-decision` label;
  3. it carries no `spec:*` label (those belong to the spec pipeline and the
     epic-build slot);
  4. it has no open design question;
  5. it touches no excluded surface: the federation wire shape or ActivityPub
     invariants, slugs or URLs, payments or authentication, or a migration.

  A leaf that fails any check is not dispatched. It goes under *Needs your
  decision* with its route: the spec pipeline (the root needs an `office:*`
  label for `/plan --scheduled` to draft it) or a sitting. A bead that fits
  Tier A or Tier B is tiered there; the medium tier is for analysed leaves
  larger than either.
- **Tier C — exclude.** Decision-spikes (titles/bodies that say *consider*,
  *decide*, *design*, *NOT ready to implement*), features, large/rippling
  refactors (anything that changes a **public API contract** or cross-cuts many
  domains), and structured multi-bead epics. These are **not** for this command.
- **Design-fork (special).** A bead with a genuine a-vs-b choice whose answer
  needs a consumer/impact audit. Not executed — routed to Phase 4.

Title heuristics lie. "Remove the X shim" can be an 8-call-site public-API
migration; "add Promise<T> typing" can be blocked on a missing dependency.
Tier from the body, and confirm in Phase 2.

### PHASE 2: Preflight the candidates (dud + design-fork detection)

**This is the step that earns its keep.** For every Tier A (and, if running,
fix-tier, Tier B or medium) candidate, read the FULL bead — description **and** NOTES **and**
labels — and drop/flag duds before spending an implementer on them:

```bash
for id in <candidate-ids>; do
  echo "=== $id ==="
  bd show "$id" | grep -iE 'needs-human|SKIP|SKIPPED|BLOCK|blocked by|depends on|once pv-|requires pv-|stale|reverted|obsolete|superseded|deferred|not actionable|gitignored|local-only|do not'
done
```

Pull a candidate OUT of the executable batch if any of these hold:

1. It carries a `needs-human` label or a prior SKIP/blocked note.
2. Its premise references a production change, file, or symbol that is **not
   present in `origin/main`** (verify with a quick grep — backlog beads drift;
   the feature it tests/edits may have been reverted or never landed).
3. Its target is **not shippable via PR** (e.g. a gitignored / local-only file).
4. It has a genuine **design fork** where the right answer depends on a
   consumer/impact audit — route to Phase 4, do not guess.

**Fix tier.** Checks 1–3 apply. Check 2 also fails a root whose notes have no
`# Implementation Context` heading, or whose Implementation Context cites a path
that is not on `origin/main` (a file it says the change creates does not count).
Check 4 and the medium tier's excluded surfaces do not apply, because the
maintainer approved the named change. A failure goes under *Needs your decision*
with the reason.

A root also fails if it carries `build:hold`, `security` or `cve-watch`, or any
`spec:*` label besides `spec:ready`; name the label as the reason. The epic
build honours `build:hold` and never publishes `security` or `cve-watch` work
unattended (`HOLD` and `SECURITY_LABELS` in
`.agents/skills/build-scheduled/scripts/lib/build.ts`), and this tier must not
be a way round that. Read the labels again just before each dispatch, and apply
this check and check 1 to what they say then.

If a preflight call is genuinely borderline — dud-vs-viable, or Tier B vs
Tier C — consult the Tier-B advisor rather than guessing. Misclassifying into
Tier C silently parks work, which the run's own report cannot surface.

Everything pulled goes into the **"needs your decision"** list for the final
report (with the reason). Do not silently skip — surface it.

**Spec in flight.** Separately, drop any candidate that carries a `spec:*`
label, or whose parent does. Those labels mean the spec pipeline owns the
root: `/plan --scheduled` is drafting, awaiting approval or decomposing it,
or `/spawn-bead-workers --scheduled` is building it (`spec:building`), has
built it (`spec:built`) or stalled on it (`spec:stalled`). Shipping a leaf
now would bypass the reviewed design or race the epic build. The parent's labels are embedded in the
child's JSON, so one call per candidate prints any hit:

```bash
for id in <candidate-ids>; do
  bd show "$id" --json | jq -r --arg id "$id" '.[0]
    | [((.labels // [])[] | "self " + .),
       ((.dependencies // [])[] | select(.dependency_type == "parent-child")
         | .id as $p | (.labels // [])[] | "parent \($p) " + .)]
    | map(select(test(" spec:"))) | select(length > 0)
    | "\($id): " + join(", ")'
done
```

These are not duds and need no decision: list them under **"spec in
flight"** (bead + the label that matched), never under "needs your decision",
and do not tag them `needs-human`. This check runs in every mode,
`--triage-only` included. One exception: under `--scheduled`, a fix-tier bead is
not dropped for its own `spec:ready` label; any other `spec:*` label on it is
handled by the **Fix tier** check above.

**Duplicate of a spec leaf.** A candidate can carry no `spec:*` label and
still repeat work a spec tree already plans. Run the survivors of the label
check through one search (it reads `bd list` once for all of them):

```bash
npx tsx .agents/tools/clear-backlog.ts spec-overlap <candidate-ids>
```

For each candidate it takes the backticked symbols and file paths from the
title, description and design, and prints up to five beads, not yet closed
and in a spec tree (a `spec:*` label on the bead or any ancestor), that
mention two or more of them. Read each hit before deciding; a shared file is
a lead, not a verdict:

- the hit covers the candidate's change: list the candidate under **"spec in
  flight"**, naming the hit and its label (a fix-tier bead goes under **"needs
  your decision"** instead). In a run that dispatches (never `--triage-only`),
  also append `Planned work overlap: covered by <hit>` to the candidate's
  notes with `bd update <id> --append-notes`, unless its notes already name
  that hit. Do not tag it `needs-human`: the spec pipeline owns the work;
- the hit covers part of it, or changes the same code another way: **"needs
  your decision"**, naming the hit;
- the hit only works nearby: keep the candidate.

Empty `terms` means the bead names no symbol or path, so nothing was
searched. This check runs in every mode, `--triage-only` included.

### PHASE 3: Execute Tier A (default)

**Sweep stop (`--scheduled` only).** Check the running count before every
dispatch, in every tier, and dispatch nothing while it is at the stop (see
"Scheduled mode"). The per-tier caps below still apply; whichever limit is
reached first holds.

**Fix tier first (`--scheduled` only).** Before Tier A, dispatch the fix-tier
beads that passed Phase 2, in the query's order. The serial default,
`--parallel` and the same-file overlap warning below apply as for Tier A, with
these differences:

1. **No advisor.** The maintainer already made the call. Use the lightweight
   implementer on Sonnet with its fix-tier variant, whose scope paragraph points
   at the root's `# Implementation Context`.
2. **PR convention.** No title prefix. The choices already recorded on the bead
   go under `## Decision made on your behalf`, as the implementer's *Scheduled
   run: choices* bullet describes.
3. **Hard cap: 3 fix-route PRs per run.** Beads beyond the cap are not
   dispatched; list them in the report as *deferred (fix-route cap)*.

Then run Tier A.

**Order within a tier (`--scheduled` only).** In Tier A, Tier B and medium,
before the tier's cap is applied, beads of type `bug` (`issue_type` in the JSON)
come first, by priority (0 is highest), then by age (`created_at`, oldest
first); then every other bead in the same order. Dispatch in that order. The fix
tier keeps its query's order.

**The bundle (`--scheduled` only).** Standalone docs fixes, or standalone test
and CI fixes, ship together as one pull request. Form it from the Tier-A beads
that passed Phase 2, before the Tier-A cap is applied:

- **Which night.** Run `date +%u` on the host once, when the run starts. `4`
  (Thursday) bundles tests and CI; any other day bundles docs. The tests bundle
  therefore needs a run on a Thursday: if the schedule stops including one,
  change this rule too. A run opens at most one bundle, and docs and tests from
  separate beads never share a pull request. A bead of the other night's kind is
  not shipped alone; list it as *deferred (bundle night)*.
- **What goes in.** What the bead changes decides, before its type, so a
  docs-only bug goes in the bundle.
  - *Docs*: changes only under `docs/`, but not `docs/.vitepress/`, which is code
    the docs build runs. `AGENTS.md`, `README.md` and `.agents/**/*.md` are not
    docs here either.
  - *Tests and CI*: changes only test files or workflow files, with no production
    source.

  Take up to **5** beads of the night's kind, in the order above; list the rest
  as *deferred (bundle full)*.
- **What does not.** These are ordinary Tier-A beads, on any night, each with its
  own pull request and its ordinary place:
  - a bead that changes docs and tests together, or also changes anything else;
  - an edit to `docs/decisions.md` or anything under `docs/decisions/`;
  - an edit to anything under `docs/.vitepress/`;
  - a bead labelled `security` or `cve-watch`, or any watch or escalation bead;
  - a bead whose notes hold a `## Decisions made for you` block;
  - a workflow change to permissions, triggers, secrets or action pins.

  Fix-tier, Tier-B and medium beads never go in a bundle.
- **Place in the order.** After the Tier-A bugs outside the bundle and before the
  other Tier-A beads. The bundle takes one Tier-A place and counts as one pull
  request against every cap and stop, in flight or opened; its beads take none.
  If those bugs fill the cap there is no bundle that night, and its beads are
  *deferred (Tier-A cap)*.
- **How it is built.** One lightweight implementer, with the bundle variant of
  its prompt, takes the beads in order on one branch, one commit a bead. A bead
  that fails is *dropped from bundle* and does not stop the others; it stays
  `open` with no `PR:` note. If none is left, no pull request opens and the
  bundle gives its place back.

Dispatch one **lightweight implementer** subagent per surviving Tier A bead
(one for the whole bundle), on Sonnet (Agent tool `model: "sonnet"`; see "Model
rule" below).

- **Default: serial**, one branch/PR per bead (the bundle is the one exception,
  and is dispatched as if it were one bead). Wait for each to finish, confirm
  it shipped (or handle its blocker), then dispatch the next.
- `--parallel`: up to **3** concurrent (HARD CAP). **Same-file overlap
  warning:** two beads that edit the same file produce branches that may
  conflict at merge time. Serial is safer; if parallelizing, group only
  disjoint-file beads in a batch and note any same-file pair so the user knows
  the merge order is non-trivial.
- **`--scheduled` only — hard cap: 8 Tier-A PRs per run.** Tier-A beads
  beyond the cap are not dispatched; list them in the report as *deferred
  (Tier-A cap)* with the reason each was a Tier-A candidate, so a future run or
  a human can pick them up. Manual runs have no Tier-A cap.

Render the lightweight-implementer prompt below for each bead, substituting the
bead id and a one-paragraph scope summary drawn from the bead.

**Conflict found after shipping (every tier).** An implementer or reviewer may
find, after the pull request is open, that it overlaps planned work. The pull
request stays ready. Write a **needs-decision** line naming the PR and the
matching bead, and append the same to the shipped bead's notes. Write it as
`PR #<n>`, never `PR: <url>`: Phase 0b settles the last `PR:` URL in the notes.
The bead stays `in_progress`, so Phase 0b still settles it. The sweep never
runs `gh pr ready --undo` and never opens a draft (see "No draft PRs" in
[`pull-requests.md`](../skills/git-workflow/pull-requests.md), and
`stackSubmit` in `.agents/skills/bead-branch-and-pr/scripts/lib/stack.ts`). In
the case behind this rule (PR #1577, 2026-12-19) the sweep converted the PR to
draft, and the maintainer marked it ready and adopted it as the first step of
the planned work.

After all Tier A beads resolve, if `--include-b` (or `--scheduled`) was
passed, repeat Phase 2 + Phase 3 for the Tier B set, with three additions:

1. **Advisor first.** Before dispatching a Tier-B implementer, send the bead's
   real decision (the naming/scoping call, caller-migration pattern, or
   interface shape) to the Tier-B advisor. The Tier-B implementer is the
   lightweight implementer, dispatched on Sonnet (`model: "sonnet"`) like
   Tier A, and receives the advisor's decision baked into its scope — it
   executes the choice, it does not re-open it.
2. **`[Tier B]` PR convention.** The PR title carries a `[Tier B]` prefix, and
   the PR description includes the advisor's rationale **verbatim** under a
   `## Decision made on your behalf` heading, so the reviewer can re-derive
   the call at merge time. Under `--scheduled`, check the rationale first as
   "Public text" says; that is the one exception to copying it verbatim.
3. **Hard cap: 3 Tier-B PRs per run.** Tier-B beads beyond the cap are not
   dispatched; list them in the report as *deferred (Tier-B cap)* with their
   advisor verdicts if already obtained, so a future run or a human can pick
   them up.

After Tier B resolves, in `--scheduled` mode only, repeat Phase 2 + Phase 3 for
the medium set, one PR per leaf, with the Tier-B additions applied:

1. **Advisor first.** The advisor makes any residual call the Implementation
   Context leaves open, and the implementer (the lightweight implementer, on
   Sonnet) executes it without re-opening it.
2. **`[Medium]` PR convention.** The PR title carries a `[Medium]` prefix and
   the description includes the advisor's rationale **verbatim** under a
   `## Decision made on your behalf` heading, parallel to Tier B and with the
   same "Public text" check.
3. **Hard cap: 2 medium PRs per run.** Qualifying leaves beyond the cap are not
   dispatched; list them in the report as *deferred (medium cap)*.

The queue gate, the sweep stop, the run-level stop rule and the merge rule are
unchanged: the run opens PRs and never merges one.

### PHASE 4: Design-fork analysis path

For a design-fork bead (or `--analyze <id>`), dispatch an **analysis subagent**
(read-only + bead write; NO code change, NO branch, NO PR). It must:

1. Do the consumer/impact audit the bead asks for (trace producers and every
   consumer; determine whether the concern is a real, reproducible bug or only
   latent).
2. Recommend the resolution with rationale tied to `file:line` findings.
3. Write the analysis + recommendation to the bead: `bd update <id> --design
   "<findings + recommendation>"`. Leave the bead **OPEN** (not in_progress) —
   it awaits the human's go-ahead.
4. Report the producer/consumer map, the real-vs-latent verdict, and the
   recommendation.

If the human approves the recommendation and it turns out to be a small change
(e.g. "document it" → a doc-comment edit), it re-enters Phase 3 as a normal
Tier A implementer with the chosen option baked into its scope.

### PHASE 5: Report & surface decisions

Emit a final report with the sections below. In `--scheduled` mode the report
file already holds every line except the tally and suggested-next — each was
appended when it happened (see "Scheduled mode") — so Phase 5 appends only
those two and records the number of PRs opened under the gate reading:

- **Shipped** table: `bead | PR # | one-line what`. A bundle has one row for each
  bead it shipped, marked *bundle*, all with the same PR number. Each bead is held
  `in_progress` with its PR noted; a later run's settle step closes it once
  the pull request merges.
- **Fix route** (`--scheduled` only): every fix-tier bead that shipped (PR number
  and a one-line what; not repeated in the Shipped table), was deferred
  (fix-route cap or sweep stop), or is waiting (blocked by `<id>`).
- **Settled** list: each bead Phase 0b closed (PR merged) or reopened (PR
  closed unmerged), with its pull request number.
- **Needs your decision** list: every dud/blocked/needs-human bead (with the
  reason) and every design-fork (with its written recommendation). For
  `needs-human`-class blockers, tag the bead so a future run skips it:
  `bd update <id> --add-label needs-human --append-notes "<why>"`. Never
  tag a `route:fix` bead here; only Phase 0b does. Fix-route roots in progress
  outside the sweep are listed here too, as is every conflict found after
  shipping (PR number and matching bead).
- **Spec in flight** list: every bead Phase 2 dropped for a `spec:*` label on
  itself or its parent, with the matching label. Also every
  candidate dropped as a duplicate of a spec-tree bead, with that bead. No
  tagging — the spec pipeline owns them.
- **Tally**: open beads before → after; PRs opened this run, fix-route PRs
  included and a bundle counted once; beads closed by merge in Phase 0b, counted
  separately from PRs opened.
- **Suggested next**: what's left and why it's not for this command.

## The Tier-B advisor

A dedicated subagent that makes every judgment call the orchestrator is not
allowed to make itself. Dispatch it on the **strongest available model**
(Agent tool `model: "fable"`, currently Fable 5.1, `claude-fable-5-1`).
Isolating the advisor moments produces a discrete, auditable decision artifact
instead of an orchestrator grading its own homework.

**Model rule.** The advisor decides on the strongest model; implementers
produce on Sonnet (`model: "sonnet"`); the orchestrator stays on its lead
model. Orchestration is procedural and the implementers execute decisions
already made, so the advisor moments are the only genuine judgment in the
sweep and the only place the strongest model is spent.

Consulted at exactly two points:

1. **Each Tier-B bead's real decision** (Phase 3, `--include-b`): the
   naming/scoping call, caller-migration pattern, or interface shape the bead
   leaves open.
2. **Borderline Phase 2 preflight calls**: dud-vs-viable, or Tier B vs Tier C.
3. **Each medium leaf's residual call** (Phase 3, `--scheduled`), as for Tier B.

Contract:

- **Read-only plus bead-read.** No code changes, no branch, no PR, no bead
  writes. It reads the bead (`bd show <id>`) and the code on `origin/main`.
- Returns a **decision plus a compact rationale tied to `file:line`
  findings** — written to be pasted verbatim into a PR description, so it must
  stand alone for a reviewer who has not seen the bead.
- The orchestrator applies the decision (bakes it into the implementer's
  scope, or re-tiers the bead) and carries the rationale into the `[Tier B]`
  or `[Medium]` PR. It does not edit, soften, or summarize the advisor's rationale.
  The one exception is a scheduled run's "Public text" check, which replaces a
  rationale whole or leaves it out, and never rewords it.
- **In a scheduled run**, the advisor's prompt says so and carries the
  public-text rule below, pasted whole. The advisor writes the rationale to meet
  it, and returns anything it had to leave out separately, marked for the local
  report only.

## Public text (`--scheduled` only)

What a scheduled run publishes is public before anyone has read it. This is the
one statement of the rule; it follows the reasoning of
[DEC-016](../../docs/decisions/dec-016-health-report-disclosure-boundary.md).
Paste the block whole into every implementer and advisor prompt of a scheduled
run: a subagent sees only its prompt, so a pointer to this section does not
reach it.

> **Public-text rule (this is a scheduled run).** It covers branch names, commit
> messages, everything the diff adds (code comments, test names, docs), PR
> titles, bodies and comments, and everything copied into them: recorded choices
> and advisor rationale, rejected alternatives included.
>
> - No bead id, no office name, and no reference from outside the repo.
> - Nothing about a security fault this PR does not itself fix: not the fault,
>   where it is, whether it can be reached, or that it has no mitigation.
> - A bead labelled `security` or `cve-watch`, or any watch or escalation bead,
>   carries no recorded choices and no advisor rationale in its PR.
> - When unsure, leave it out. Do not say in public that something was left out,
>   except by the fixed line `Rationale withheld; see the run report`. Report
>   each omission back to the orchestrator.

Before dispatching a Tier-B or medium implementer, the orchestrator checks the
advisor's rationale against the rule. The first of these that applies decides:

1. the bead is a security, watch or escalation bead: pass no rationale and no
   withheld line, and tell the implementer to leave the section out;
2. the rationale breaks the rule: pass `Rationale withheld; see the run report`
   in place of the whole rationale;
3. otherwise: pass the rationale to the implementer verbatim.

The advisor's decision and the scope paragraph written for any implementer get
the same check: take out what the rule forbids before they go into the prompt.
When a rationale is withheld or dropped (1 or 2), give the implementer only what
to do, not why, and tell it not to explain the choice anywhere in the PR.

The implementer never receives a rationale that failed the check. The full
rationale, and every omission the orchestrator makes or a subagent reports, is
recorded only in the local report.

## Run-level stop rule (all modes)

Per-worker budgets do not bound the run, so the orchestrator bounds it. This
rule binds the orchestrator, not the implementers, and adds to the `[budget]`
signals in `AGENTS.md` ("Budget Signals") without replacing them: it acts on
their readings and never contradicts their bands.

Once roughly three quarters of the budget is used (the 75% context reading
for the orchestrator, or the session-window readings as `AGENTS.md` defines
them):

1. **Start no new items.** Dispatch nothing further, including items already
   surveyed and tiered. Undispatched items are not failures.
2. **Finish in-flight work.** Let dispatched implementers return and record
   their results as usual.
3. **Run the gate on anything pushed** (the existing build/lint gate for
   each PR opened this run) before reporting.
4. **End with a handoff block** in the final report listing, forward-only:
   - **Not started**: each item surveyed but not dispatched, with its tier.
   - **CI pending**: each PR whose checks had not finished, with its number.
   - **Unknown state**: anything whose outcome could not be confirmed (an
     implementer that did not report, a push with no PR, a bead whose status
     is unclear), with what to check first.

   In `--scheduled` mode the block is appended to the per-run report file
   alongside the Phase 5 tally and suggested-next lines. The next run reads
   it during Phase 0b and Phase 1 instead of rediscovering state.

## Scheduled mode (`--scheduled`)

Unattended run, several times a week. Everything above applies, plus:

**Queue gate — before any dispatch.** Using `gh pr list`, count open non-draft
PRs that are passing CI and have no unresolved change request. The gate fails at
**10 or more**, or when the **oldest** such PR is **older than 7 days**. This
sweep also stands down at **9 or more**, its own sweep stop (below). To stand
down, dispatch nothing and write a short report recording the gate reading.

**Scheduled dry read (`--scheduled --triage-only`).** Shows what a scheduled run
would do, in the order it would do it. It differs from a scheduled run as follows:

- it prints the queue-gate reading and the start count, then goes on whatever
  they say; neither the gate nor the sweep stop ends it;
- it prints the fix tier, Tier A, Tier B and medium, each in its scheduled order
  (Phase 3), with each bead's type and priority;
- it prints the bundle for both nights, docs and tests and CI, whatever the day
  is, and marks tonight's, which also shows its place in the Tier-A order;
- it dispatches nothing and consults no advisor: a call that would go to the
  advisor is printed as such;
- it writes no report file, and writes to no bead outside Phase 0b: no label, no
  note, no status change.

Phase 0b still runs, as in every mode, so the dry read can close or reopen
beads whose pull requests have merged or closed.

**Sweep stop — before every dispatch.** The sweep stops at **9** open PRs,
counting its own. The running count, across every tier, is:

- the start reading from the queue gate, plus
- the PRs this run has opened, whatever their CI says, plus
- the implementers dispatched and not yet heard back from.

A bundle is one pull request and one implementer, so it counts once.

When it reaches 9, stop dispatching. In-flight work counts because implementers
can run in parallel, so counting opened PRs alone would overshoot. An implementer
that reports no PR gives its place back, and dispatching may resume. Advisors and
Phase 4 analysis subagents open no PR and take no place. Do not re-read
`gh pr list` mid-run: it would miss this run's PRs whose CI is still pending.
Once nothing is in flight and the count is still at the stop, list the beads left
over in the report as *deferred (sweep stop)*.

The stop is one short of the queue gate's limit, which the scheduled builds share,
so a sweep alone never closes that gate. Before it existed, the scheduled runs of
2026-12-17 and 2026-12-19 each opened 11 PRs and left the queue above 10.

<!-- queue-gate: open=10 age-days=7 -->
<!-- sweep-stop: open=9 -->
<!-- The queue-gate marker pins its thresholds to QUEUE_GATE in
     .agents/skills/build-scheduled/scripts/lib/build.ts; change both together.
     The sweep-stop marker is pinned by build.test.ts to one below
     QUEUE_GATE.open; no code reads it. -->

**Fix-route cap.** At most **3 fix-route PRs** per scheduled run (Phase 3),
dispatched before Tier A.

**Tier-A cap.** At most **8 Tier-A PRs** per scheduled run (Phase 3), the bundle
counting as one. At most one bundle per run, of up to **5** beads. The
3-PR Tier-B cap applies as in every `--include-b` run.

**Medium cap.** At most **2 medium PRs** per scheduled run (Phase 3), dispatched
after Tier B.

The queue-gate values, the sweep stop, the bundle size and the fix-route,
Tier-A, Tier-B and medium caps are fixed constants sized to the maintainer's
review capacity — they change only by a deliberate edit to this command, never
inline by a running agent. The gate, the stop and the caps exist so an
unattended run cannot pile PRs onto an already-full review queue; a human
running this command by hand is making that call themselves, which is why manual
invocations skip the gate and the stop, have no Tier-A cap, and run no fix or
medium tier.

**Per-run report, written as the run goes.** The report lives at
`reports/clear-backlog/<YYYY-MM-DD>.md` in the workspace (`reports/` is
gitignored — verify, and add the pattern if missing). It is written
incrementally so a run cut off mid-sweep still leaves a record of what it did:

1. **Create it before the first dispatch** — after the queue gate and Phase
   0b — with the queue-gate reading (counts and verdict), under it the start
   count and the sweep stop, and the **settled** list (each bead Phase 0b closed
   or reopened, with its pull request number). A stand-down run writes the gate
   reading, start count and stop, records 0 PRs opened, and ends there.
2. **Append each line when it happens**, not at the end:
   - a **needs-decision** line (with the reason) as Phase 1 or Phase 2 drops
     the bead, and a **spec in flight** line (with the matching label or bead)
     as Phase 2 does;
   - a **needs-decision** line naming the PR and the matching bead when a
     conflict is found after shipping;
   - a **deferred (fix-route cap)**, **deferred (Tier-A cap)**, **deferred
     (Tier-B cap)** or **deferred (medium cap)** line, with reasons, when the cap
     leaves the bead undispatched, and a **waiting** line for a blocked fix root;
   - a **deferred (sweep stop)** line, with the bead's tier, when the sweep stop
     leaves it undispatched;
   - a **deferred (bundle night)** or **deferred (bundle full)** line when the
     bundle is formed;
   - a **bundle** line naming its kind and its beads, when it is dispatched;
   - a **dropped from bundle** line, with the reason, for each bead the bundle's
     implementer reports dropped;
   - on every **deferred** line above, the bead's type and priority;
   - each **Tier-B** or **medium decision**, with the advisor's rationale, when the advisor
     returns, in full even if the pull request withholds it;
   - a **withheld** line naming the bead, what was left out of its public text
     and why, when the orchestrator withholds it or a subagent reports it;
   - a **shipped** line (PR number and a one-line what) when the implementer
     reports its PR, or a needs-decision line if it refused on a blocker. For a
     bundle, one shipped line for each bead with a commit in the PR.

   Fix-tier shipped, deferred and waiting lines go under *Fix route*.
3. **Phase 5 appends only** the before/after open-bead tally (PRs opened and
   beads closed by merge counted separately) and the suggested-next summary, and
   adds the number of PRs the run opened under the gate reading, beside the start
   count and the stop.

The report is local and gitignored, so bead IDs are allowed there — they
remain forbidden in branches, commits, and PRs.

## The lightweight implementer (variant of `implementer-prompt-template`)

Dispatch a **general-purpose** subagent per bead (one for a whole bundle) on
Sonnet (`model: "sonnet"`), for the fix tier, Tier A, Tier B and medium alike.
The prompt MUST include:

- **Read the bead first** (`bd show <id>`), including its NOTES/DESIGN. The bead
  is the source of truth; do not paste its body into the prompt — summarize the
  scope in one paragraph and let the agent read the live version.
- **Self-scope, don't refuse.** State explicitly: this is a small, low-decision
  leaf chore that has NOT been through the formal analyze/enrich pipeline — that
  is expected for this command — so do your own lightweight scoping and do NOT
  refuse for a missing "Implementation Context" block. Stay tightly scoped to
  what the bead describes.
- **Fix-tier variant.** For a fix-tier bead, replace the self-scope instruction
  above with these, written out in the prompt:
  - The maintainer approved this change and it has been analysed. Read the
    `# Implementation Context` in the bead's notes and implement that; do not
    re-open its design or widen it.
  - Refuse and report only if that block is missing, the change needs more than
    one PR, the premise does not match current code, or a needed dependency is
    missing. These replace the triggers in the "Refuse-and-report on blockers"
    bullet below; what to do on a refusal is unchanged. Size or an excluded
    surface alone is not a reason to refuse.
- **Bundle variant.** For a bundle, the prompt gives the bead ids in order, a
  scope paragraph for each bead, the bundle's kind, and Phase 3's list of what a
  bundle does not take. It also carries the instructions below, written out.
  Where these instructions differ from the later bullets of this section, these
  instructions win, with one exception: the public-text rule always wins over
  them.
  - Create one branch for the bundle and take the beads in order, one commit a
    bead. Commit each bead before starting the next.
  - Just before starting each bead, re-read its labels and notes (`bd show <id>`).
    Drop it if they now exclude it from a bundle.
  - Then note what `git status --porcelain --untracked-files=all` shows. The
    checkout is shared, and what is already there belongs to others. If the bead
    needs a file already listed there, drop the bead without touching the file.
  - Make the change, then run lint and the bead's targeted tests, if it has any.
  - Commit by explicit path: `git add -- <paths>`, then
    `git commit -m "<message>" -- <paths>`, naming every file the bead changed or
    created and no other. The `git add` is needed for created files; the paths on
    `git commit` keep out anything else that is staged. Never `git add -A`, and
    never commit without paths.
  - A bead fails if its lint or tests cannot be made to pass, if it meets a
    blocker in the "Refuse-and-report on blockers" bullet, or if it needs a change
    that is outside the bundle's kind or that a bundle does not take. Do not stop:
    drop that bead and go on to the next.
  - To drop a bead, discard only its own uncommitted changes. For each tracked
    file it changed: `git restore --staged --worktree -- <path>`. For each file it
    created: `git restore --staged -- <path>` if it was staged, then delete it by
    name. Never `git clean`, `git checkout .`, `git restore .`,
    `git reset --hard` or `git stash`. Write nothing to the dropped bead.
  - If a budget band stops you part-way through a bead, discard that bead's
    changes as for a drop. Ship what is committed, and report that bead and the
    beads not reached as dropped, with that reason.
  - When every bead is done or dropped and the branch has no commit, push nothing
    and open no PR. Otherwise check that
    `git diff --name-only origin/main...HEAD` lists only the shipped beads' files;
    if it lists any other, do not push, and report it. Then push and open one PR.
  - One title covers the bundle: `docs:` for docs, `test:` for tests, `ci:` if
    only workflow files change. The body keeps the three sections of
    `pull-requests.md`. Under *Approach*, write one line for each bead with a
    commit in the PR, saying what changed and where. No bead ids. Dropped beads
    and their reasons go only in the report back, never in the PR.
  - Write the `PR: <url>` note and `in_progress` on every bead with a commit in
    the PR, each with its own `bd update`, and on no other.
  - Report a result for each bead: shipped, or dropped with the reason.
- **Say whether the run is scheduled.** If it is, paste in the whole public-text
  rule (see "Public text") and the *Scheduled run: choices* bullet below. Leave
  both out of a manual run's prompt.
- **Load skills before editing/committing**: `git-workflow` (NO bead IDs in
  branch/commit/PR; conventional commits; no invented scope) and
  `standards-routing` (find and follow the relevant project standards). Follow
  TDD where it applies.
- **Branch off `main`**: `git fetch origin`, then create the branch (name per
  `git-workflow` `branches.md`). This command's beads are independent leaf
  chores, not a dependency chain, so branching is the plain `git checkout -b`
  path in `git-workflow` `stacking.md` — no `gh stack` involved.
- **Pre-close checklist (in order), NEVER the full suite**:
  1. Do NOT `pkill` vitest — implementers run in parallel worktrees and a
     machine-wide kill ends their test runs too
  2. `npm run lint`
  3. Targeted tests only: `npx vitest run <files>` — **no `--maxThreads` flag**
     (unsupported in the repo's current vitest). For integration files, run the
     single file rather than the whole `test:integration` suite.
- **Ship it**: commit (conventional, no bead ID), push, and open the PR per
  `git-workflow` `pull-requests.md`/`stacking.md` (this command's beads are
  independent, so the single-branch path applies, not `gh stack`), then
  `gh pr edit <num> --title --body` (concise title/body, no bead ID), then
  `bd update <id> --status in_progress --append-notes "PR: <url>"` — **only if
  lint + targeted tests passed.** Do not close the bead: Phase 0b of a later
  run closes it once the pull request merges. Candidate selection reads only
  `--status=open`, so an in-progress bead is not picked up again.
  - **Scheduled run: choices.** Whatever the bead's tier, if its notes hold
    `## Decisions made for you` blocks (the heading may carry a suffix such as
    `(revision 2)`), read every block in order and carry their lines, with their
    alternatives, in the PR body under `## Decision made on your behalf`. A bead
    labelled `security` or `cve-watch`, or any watch or escalation bead, carries
    none: the public-text rule bars it. Leave out refusals, stops
    (`**A:** stopped — …` records a halt, not a choice), `none`, and answers a
    later block changed. The lines were
    written for the maintainer, so apply the public-text rule to each: remove
    what it forbids, and leave the line out if it makes no sense without that.
    If the prompt also gives an advisor's rationale or the fixed withheld line,
    copy it verbatim under the same heading, ahead of these lines; never open a
    second heading. Omit the section if nothing is left. Write the PR body to a
    file and, in the `gh pr edit` call above and any other `gh pr` call that
    takes a body, use `--body-file <file>` in place of `--body`.
- **Refuse-and-report on blockers.** If the bead turns out NOT to be a small
  leaf chore (real ripples, ambiguous scope, premise doesn't match current
  code, a needed dependency is missing), STOP: leave the bead open with no PR
  note, leave the tree recoverable, and report the blocker. Do not expand scope to make it work.
- **Budget bands and the STATUS block**: inherited unchanged from
  `implementer-prompt-template` rule 8 — the prompt carries its `[budget]`
  lines and ends the report with the STATUS block (here `DONE` means the PR is
  open and noted, since this variant never closes the bead).
- **Report back**: PR URL, branch, files changed, lint/test results, and
  confirmation the bead is `in_progress` with the PR noted (not closed); for
  stylesheet/token beads, flag any intentional hue/contrast shift and any
  `@media`-only vs `[data-theme]` token-pattern drift, and recommend a visual QA
  pass in both themes before merge. If you find, after the PR is open, that it
  overlaps planned work, leave the PR ready (never `gh pr ready --undo`, never
  a draft) and report the matching bead. In a scheduled run, also list what the
  public-text rule made you leave out, and why, or say nothing was.

## Operational gotchas (verified)

- `bd` is cwd-sensitive — always run it from the workspace root.
- `bd list --status=open --json` caps at 50; use `--limit 0` for the full set.
- `bd show --json`'s `status` is not a simple field in all builds; grep the
  human output (`· OPEN` / `· CLOSED`) when scripting status checks.
- Branch every implementer off freshly-fetched `origin/main` (local `main` may
  be held by another worktree).
- Don't use per-agent isolated worktrees — they lack `node_modules`.
- `--maxThreads` is unsupported in the current vitest; use plain `npx vitest run`.
- Backlog beads drift: a non-trivial fraction have stale premises, `needs-human`
  flags, or unshippable targets. The Phase 2 preflight exists precisely to catch
  these before an implementer is spent on them.

## Acceptance / manual verification

This command has no automated tests. To sanity-check after an edit:

1. `/clear-backlog --triage-only` on the live backlog — confirm it produces the
   three tiers + a design-fork/dud list and makes **zero** changes.
2. `/clear-backlog --bead-ids <one-known-easy-win>` — confirm one branch/PR is
   produced off `origin/main`, the bead is `in_progress` (not closed) with the
   PR noted, and the commit/branch/PR carry **no bead ID**.
3. Confirm a deliberately-stale or `needs-human` bead is pulled by Phase 2 into
   the "needs your decision" list rather than dispatched.
4. `/clear-backlog --include-b --triage-only` — confirm the triage names which
   Tier-B beads would go to the advisor and what each one's open decision is,
   with zero changes made.
5. Dry-read Phase 0b against three `in_progress` beads carrying `PR:` notes —
   one whose PR is open, one merged, one closed unmerged — and confirm the
   outcomes are in progress, closed, and reopened (listed under needs your
   decision), each recorded in the **settled** list except the open one. A
   `route:fix` bead whose PR closed unmerged also gains `needs-human`; other
   beads do not.
6. For `--scheduled`: with 9 or more qualifying PRs open (or a stale one), confirm the
   run stands down and writes a gate-reading report with zero dispatches; and
   confirm a normal run writes `reports/clear-backlog/<date>.md` and that the
   path is gitignored (`git check-ignore reports/clear-backlog/x.md`).
7. For `--scheduled`: confirm the medium tier dispatches after Tier B, stops at
   2 PRs, titles each `[Medium]`, and lists a leaf that fails any of the five
   checks under *Needs your decision* with its route rather than dispatching it.
8. For `--scheduled`: dry-read the live backlog and confirm every `take` root from
   the Phase 1 fix-tier query is listed under the fix tier and none under *spec in
   flight*, except that a root labelled `build:hold`, `needs-human`, `security` or
   `cve-watch` is listed under *Needs your decision* and not dispatched; roots
   with children, closed roots and child beads are not printed; blocked and
   in-progress roots are printed but not dispatched; and no more than 3 would
   ship.
9. `/clear-backlog --scheduled --triage-only` — confirm it prints the queue-gate
   reading and then the tiers whatever that reading is, lists every Tier-A bug
   outside the bundle ahead of every other Tier-A bead (in Tier B and medium,
   every bug ahead of every other bead), dispatches nothing, consults no advisor
   and writes no report file. It cannot show a withheld rationale or a cap
   deferral: check those in the next run reports.
10. For the bundle, in the same dry read: confirm it prints the docs bundle and
    the tests and CI bundle and marks tonight's; that no bead is in both; that no
    bundled bead is labelled `security` or `cve-watch`, is a watch or escalation
    bead, has a `## Decisions made for you` block, or makes an excluded workflow
    change; and that tonight's comes after the Tier-A bugs outside the bundle and
    before the other Tier-A beads. Run the Phase 0b query on a fixture of two
    beads noting one pull request and confirm it prints one pair for each. A
    dropped bead is first seen in a run report. Confirm a manual `--triage-only`
    mentions no bundle.
