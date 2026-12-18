---
name: epic-bead-workflow
description: Patterns for working with epics and beads via the bd CLI. Use this skill when mapping bead dependencies, creating or splitting an epic, or driving any multi-bead workflow through the bd task-management system.
---

# Epic and Bead Workflow Skill

This skill documents the patterns for working with epics and beads in this codebase. Follow these patterns whenever working with the `bd` CLI task management system.

## Core Principles

### 1. Always Map Dependencies First

Before starting ANY work on an epic:
1. Run `bd show <epic-id>` to see all blocking beads
2. Build a mental model of the dependency graph
3. Identify which beads are READY (no unresolved blockers)
4. Only work on READY beads - never skip ahead

**Wrong approach:**
```
User: "Work on epic beads-042"
Claude: *immediately starts implementing the epic directly*
```

**Correct approach:**
```
User: "Work on epic beads-042"
Claude: "Let me first analyze the dependency structure..."
*runs bd show beads-042*
*identifies blocking beads and their dependencies*
*reports which beads are ready to start*
```

### 2. Process Beads in Dependency Order

Beads form a directed acyclic graph (DAG). Work must flow through this graph:

```
Epic (beads-001)
    │
    ├── Child A (beads-002) ──blocks──▶ Child B (beads-003)
    │       │
    │       └── Leaf (beads-004) ◀── START HERE (no blockers)
    │
    └── Child C (beads-005)
            │
            └── Leaf (beads-006) ◀── CAN ALSO START (no blockers)
```

- Start with leaves that have no blockers
- When a bead completes, check what it unblocks
- Never work on a bead while its blockers are incomplete

**Branches and PRs follow the dependency graph.** In autonomous
orchestration, a dependency chain among sibling beads becomes a stacked
branch chain with one PR per bead (scheduling: the `bead-wave-orchestration`
skill; stacking conventions: `git-workflow/stacking.md`). Independent beads
stay as parallel branches off `main`.

### 3. Beads Are Self-Contained Work Packages

Each leaf bead should contain everything a subagent needs to implement it. The `/analyze-bead` command enriches bead notes with implementation context so subagents can work from the bead alone.

**What belongs in the bead's notes (added by `/analyze-bead`):**
- Files to modify (with reasons)
- Relevant existing tests
- Skills to apply
- Standards to follow
- Acceptance criteria
- Estimated complexity

**Delegating to a subagent is then minimal:**

```markdown
# Implement Bead: beads-XXX - [Title]

You are implementing a specific, scoped task as part of a larger epic.

Read your bead for full implementation context:
`bd show beads-XXX`

Your notes contain files to modify, skills, standards, and acceptance criteria.

On completion: `npm run lint`, then the targeted tests in your notes' Relevant Tests, then `bd close beads-XXX`. Do not run the full suite.
```

This is a sketch; the canonical prompt, including how to run server integration files, is `.agents/skills/implementer-prompt-template/SKILL.md`.

**Implementers must refuse unenriched beads.** If an implementer runs `bd show` and the bead has no notes with implementation context, it must stop immediately and report back to the orchestrator. The implementer should not attempt to enrich the bead itself — that wastes implementation context on research work.

The orchestrator is responsible for ensuring beads are enriched before spawning implementers. If a bead lacks notes, the orchestrator should spawn an enrichment agent (or run `/analyze-bead`) to populate the notes, then retry with an implementer.

### 4. Proper Bead Sizing

Leaf beads should be sized for single-agent completion without context overflow:

**Good leaf size (30-60 min agent work):**
- Single API endpoint with tests
- Single Vue component
- Single service method with tests
- Database migration + entity update
- Bug fix with clear, bounded scope

**Too large (split into children):**
- "Implement authentication" → split into session, login, logout, reset beads
- "Add filtering feature" → split into backend API, frontend UI, URL persistence
- "Refactor domain X" → split by file or concern

**Splitting heuristic:**
- Touches 1-3 related files → LEAF
- Touches 4+ files or unrelated concerns → SPLIT
- Requires research before implementation → SPLIT into research bead + implementation bead(s)

### 5. Closing Beads Properly

Only close a bead when ALL of these are true:
- Implementation complete per acceptance criteria
- Lint passes (`npm run lint`)
- The bead's targeted tests pass (files under "Relevant Tests"; server integration files with `npx vitest run --config vitest.integration.config.ts <file>`)
- No regressions introduced

```bash
# Verify before closing
npm run lint && npx vitest run <relevant test files> && bd close beads-XXX
```

Closing a bead does not prove the suite passes. The full suite is the build-guardian's gate, once per stack level before submit: `npm run test:unit` and `npm run test:integration`. `npm test` alone never covers server code, because it excludes the server integration tests. A session working without an orchestrator runs both itself before opening a PR when the change touches `src/server`.

If tests fail or verification fails:
- Do NOT close the bead
- Fix the issues first
- Re-verify, then close

## Common Patterns

### Starting Work on an Epic

```bash
# 1. Get the full picture
bd show <epic-id>

# 2. Check what's ready
bd ready

# 3. Start with a ready leaf
bd update <ready-bead-id> --status=in_progress
```

### Completing a Bead and Cascading

```bash
# 1. Verify work (lint + the bead's targeted tests; full suite is the build-guardian's)
npm run lint
npx vitest run <relevant test files>

# 2. Close the bead
bd close <bead-id>

# 3. Check what's now unblocked
bd ready

# 4. Continue with next ready bead
```

### Creating Child Beads During Work

If you discover a bead is too large during implementation:

```bash
# 1. Create child beads
bd create --title="Part 1: Backend API" --type=task
bd create --title="Part 2: Frontend UI" --type=task

# 2. Set up dependencies
bd dep add <part2-id> <part1-id>  # Part 2 depends on Part 1

# 3. Link to parent
bd dep add <parent-id> <part1-id>
bd dep add <parent-id> <part2-id>
```

### Escalating a Bead That Can't Be Automated (needs-human protocol)

When autonomous or orchestrated work decides a bead can't proceed without a
human (premise doesn't match the current code, advisors keep requesting
changes, retries exhausted, genuine design fork), mark it durably so future
runs skip it instead of retrying forever:

```bash
npx tsx .agents/tools/bead.ts escalate <bead-id> "<reason>" [phase]
```

The tool does two things, idempotently:

1. Adds the `needs-human` label (bd's label store is a set, so re-adding is
   free). Orchestrating agents filter this label out of their candidate
   sets.
2. Appends an `## Escalation (<date>)` section to the bead's notes with the
   phase and reason — skipped if today's section already exists.

Escalation is reversible: the human reads the Escalation section, fixes the
underlying issue (reshape, add context, narrow scope), then removes the
label with `bd label remove <id> needs-human`. The bead is then eligible
again.

## Anti-Patterns to Avoid

### 1. Jumping Into Epic Work Directly
**Wrong:** Starting implementation without mapping dependencies
**Right:** Always run `bd show` first, identify the dependency graph

### 2. Working on Blocked Beads
**Wrong:** "I'll just start on beads-005 even though beads-003 isn't done"
**Right:** Only work on beads with no unresolved blockers

### 3. Unenriched Beads
**Wrong:** Spawning a subagent for a bead that has no implementation context in its notes
**Right:** Run `/analyze-bead` first so each bead's notes contain files, tests, skills, and acceptance criteria. The subagent reads its own bead.

### 4. Closing Before Verification
**Wrong:** `bd close` immediately after writing code
**Right:** Lint → Test → Verify acceptance criteria → Then close

### 5. Oversized Beads
**Wrong:** Single bead for "implement entire feature"
**Right:** Break into leaf beads sized for single-agent completion

## Where the Spec Lives

The spec lives on the epic's own fields (description, design, acceptance) — there is no separate spec file to link.
