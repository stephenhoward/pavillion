/**
 * Deterministic parsing for `/plan --scheduled`: pass selections, the notes
 * heading test, note-block extraction and the state-label write.
 *
 * Exports:
 *   State table: STATE_LABELS, STATE_LABEL_OWNERS, labelsOwnedBy
 *   Spec state block: SPEC_STATE_HEADING, specReadyLine
 *   Rank label: rankOf, compareRank
 *   Plan label: planRank
 *   Lanes: LANES, Lane, UNLABELLED_LANE, laneOf
 *   Ready hold: READY_HOLD_PER_LANE
 *   Pure helpers: hasHeading, lastBlock, stateWriteArgs, stateWriteNotes,
 *     draftingCandidates, selectDrafting, notTakenDrafting, selectApproved,
 *     selectRevise, unanalysedLeaves, reviseNote, maintainerCheck,
 *     revisionNumber, gateMisses, inspect
 *   CLI helpers: bdSelect, bdNotTakenDrafting, bdInspect, bdLeaves, bdNotes
 *
 * Operator-facing flow: .agents/skills/plan-scheduled/SKILL.md
 */

import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { run, type SpawnDeps } from './run.js';

/** The subset of a `bd ... --json` row this skill reads. */
export interface Bead {
  id: string;
  title: string;
  status: string;
  priority: number;
  issue_type?: string;
  created_at: string;
  labels?: string[];
  parent?: string | null;
  notes?: string;
  description?: string;
  design?: string;
  acceptance_criteria?: string;
}

export interface Row {
  id: string;
  priority: number;
  created_at: string;
  needs_human: boolean;
  title: string;
}

export type DraftingSlot = 'p0' | 'product' | 'health' | 'bug';

export interface DraftingRow extends Row {
  /** The slot the root fills; null for a `needs_human` root, reported but never taken. */
  slot: DraftingSlot | null;
}

/** What the drafting pass leaves behind, for the report. */
export interface NotTakenDrafting {
  /** Eligible roots `selectDrafting` did not return, counted by issue type. */
  by_type: Record<string, number>;
  /** Open `plan:N` roots outside the spec pipeline that were not returned. */
  plan_labelled: { id: string; reason: NotTakenReason }[];
}

export type NotTakenReason = 'no office label' | 'children started' | 'already advised' | 'slots full';

export interface ApprovedRow extends Row {
  /** The root's `spec:*` and `needs-human` labels, for the report. */
  labels: string[];
  /** Also carries `spec:revise`: the revise pass takes it instead. */
  also_revise: boolean;
  /** Why the ready hold keeps the pass from taking the root, or null when it may. */
  held: string | null;
}

/**
 * The one `spec:*` state table, shared with build-scheduled's `build.ts`:
 * a root carries at most one of these, and every state write — by either
 * skill — clears the other eight.
 */
export const STATE_LABELS = [
  'spec:drafted',
  'spec:blocked',
  'spec:revise',
  'spec:approved',
  'spec:decomposing',
  'spec:ready',
  'spec:building',
  'spec:built',
  'spec:stalled',
] as const;

export type StateLabel = (typeof STATE_LABELS)[number];

export type StateLabelOwner = 'plan-scheduled' | 'build-scheduled';

/**
 * Which skill's script may write each label. `spec:revise` is set only by the
 * maintainer. `spec:approved` is set by the maintainer, or by tooling outside
 * this repo, under the maintainer's rule for bug fixes whose Maintainer check
 * needs nothing; never by this mode. plan-scheduled owns both because its
 * passes consume them.
 */
export const STATE_LABEL_OWNERS: Record<StateLabel, StateLabelOwner> = {
  'spec:drafted': 'plan-scheduled',
  'spec:blocked': 'plan-scheduled',
  'spec:revise': 'plan-scheduled',
  'spec:approved': 'plan-scheduled',
  'spec:decomposing': 'plan-scheduled',
  'spec:ready': 'plan-scheduled',
  'spec:building': 'build-scheduled',
  'spec:built': 'build-scheduled',
  'spec:stalled': 'build-scheduled',
};

/** The state labels one skill's CLI accepts as a state-write target. */
export function labelsOwnedBy(owner: StateLabelOwner): StateLabel[] {
  return STATE_LABELS.filter(l => STATE_LABEL_OWNERS[l] === owner);
}

const NEEDS_HUMAN = 'needs-human';

// =============================================================================
// Heading test and blocks
// =============================================================================

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The heading test: `name` appears as a markdown heading of any level, any
 * case, at the start of the notes or after a newline. `\b` closes the name,
 * so prose such as "advisory review passed" never matches.
 */
export function hasHeading(notes: string | undefined, name: string): boolean {
  return headingRegex(name).test(notes ?? '');
}

function headingRegex(namePattern: string, flags = 'i'): RegExp {
  // `\b` closes a name ending in a word character; a name ending in `)` is
  // already closed, and `\b` before a newline would never match there.
  const close = namePattern.endsWith('\\)') ? '' : '\\b';
  return new RegExp(`(?:^|\\n)#{1,6}[ \\t]*${namePattern}${close}`, flags);
}

const ANY_HEADING = /^#{1,6}[ \t]*/;

/**
 * The body of the last block whose heading is `name` (any suffix allowed),
 * cut at the next heading, or null when there is no such heading.
 */
export function lastBlock(notes: string | undefined, name: string): string | null {
  const parts = (notes ?? '').split(headingRegex(escape(name)));
  if (parts.length < 2) return null;
  const lines = parts[parts.length - 1].split('\n').slice(1);
  const next = lines.findIndex(l => ANY_HEADING.test(l));
  return trimBlank(next === -1 ? lines : lines.slice(0, next)).join('\n');
}

/** The last markdown heading line in the notes, trimmed, or null. */
export function lastHeading(notes: string | undefined): string | null {
  const headings = (notes ?? '').split('\n').filter(l => ANY_HEADING.test(l));
  return headings.length ? headings[headings.length - 1].trim() : null;
}

function trimBlank(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && /^[ \t]*$/.test(lines[start])) start++;
  while (end > start && /^[ \t]*$/.test(lines[end - 1])) end--;
  return lines.slice(start, end);
}

// =============================================================================
// State write
// =============================================================================

/**
 * The `bd update` flags of a state write: remove every other state label,
 * add the target. bd accepts removing an absent label.
 */
export function stateWriteArgs(target: StateLabel): string[] {
  if (!STATE_LABELS.includes(target)) {
    throw new Error(`not a state label: ${target}`);
  }
  const args: string[] = [];
  for (const label of STATE_LABELS) {
    if (label !== target) args.push('--remove-label', label);
  }
  args.push('--add-label', target);
  return args;
}

/**
 * The `## Spec state` block a state write to `spec:ready` appends: the
 * heading and one dated line. build-scheduled's `parseSpecState` reads the
 * last such line as the root's time ready.
 */
export const SPEC_STATE_HEADING = '## Spec state';

/** `- spec:ready <YYYY-MM-DDTHH:MM:SSZ>`, the line under SPEC_STATE_HEADING. */
export function specReadyLine(now: Date): string {
  return `- spec:ready ${now.toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
}

/**
 * The `--append-notes` text of a state write to `target`: `notes` (what the
 * same call already appends, possibly empty), followed, for `spec:ready`
 * only, by a `## Spec state` block of its own heading, so the dated line
 * never falls inside another block. Any other target appends nothing.
 */
export function stateWriteNotes(target: StateLabel, now: Date, notes = ''): string {
  if (!STATE_LABELS.includes(target)) {
    throw new Error(`not a state label: ${target}`);
  }
  if (target !== 'spec:ready') return notes;
  const block = `${SPEC_STATE_HEADING}\n${specReadyLine(now)}`;
  const body = notes.trimEnd();
  return body ? `${body}\n\n${block}` : block;
}

// =============================================================================
// Lanes
// =============================================================================

function labelsOf(b: Bead): string[] {
  return b.labels ?? [];
}

/** The offices a scheduled run can be restricted to, one lane each. */
export const LANES = ['product', 'engineering', 'operations'] as const;
export type Lane = typeof LANES[number];

/** The lane of a root that carries no office label. */
export const UNLABELLED_LANE: Lane = 'engineering';

const OFFICE_LABELS = LANES.map(lane => `office:${lane}`);

/**
 * A root's lane, from its own office labels only: exactly one names it,
 * none puts it in UNLABELLED_LANE, two or more put it in no lane at all.
 */
export function laneOf(b: Bead): { lane: Lane; unlabelled: boolean } | { conflict: string[] } {
  const offices = labelsOf(b).filter(l => OFFICE_LABELS.includes(l));
  if (offices.length > 1) return { conflict: offices };
  if (offices.length === 0) return { lane: UNLABELLED_LANE, unlabelled: true };
  return { lane: offices[0].slice('office:'.length) as Lane, unlabelled: false };
}

// =============================================================================
// Selections
// =============================================================================

/** The lowest N among the labels `pattern` matches, N being its first group, or null. */
function lowestLabelNumber(labels: string[] | undefined, pattern: RegExp): number | null {
  const numbers = (labels ?? []).flatMap(l => {
    const match = pattern.exec(l);
    return match ? [Number(match[1])] : [];
  });
  return numbers.length ? Math.min(...numbers) : null;
}

/**
 * The rank a root's `rank:N` label gives it, N from 1 to 5: the lowest when
 * there are several, null when there is none. A malformed label is ignored, so
 * a typing slip neither stops a root nor moves it to the front.
 */
export function rankOf(labels: string[] | undefined): number | null {
  return lowestLabelNumber(labels, /^rank:([1-5])$/);
}

/**
 * The N of a root's `plan:N` label, N from 1 to 3, read as `rankOf` reads
 * `rank:N`. It names the root for drafting and orders it within its slot.
 */
export function planRank(labels: string[] | undefined): number | null {
  return lowestLabelNumber(labels, /^plan:([1-3])$/);
}

/** Sort order of two `rankOf` or two `planRank` results: lower number first, null last. */
export function compareRank(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function byPriorityThenOldest(a: Bead, b: Bead): number {
  return a.priority - b.priority || a.created_at.localeCompare(b.created_at);
}

function byPriorityThenRankThenOldest(a: Bead, b: Bead): number {
  return a.priority - b.priority
    || compareRank(rankOf(a.labels), rankOf(b.labels))
    || a.created_at.localeCompare(b.created_at);
}

function toRow(b: Bead): Row {
  return {
    id: b.id,
    priority: b.priority,
    created_at: b.created_at,
    needs_human: labelsOf(b).includes(NEEDS_HUMAN),
    title: b.title,
  };
}

function openRoots(beads: Bead[]): Bead[] {
  return beads.filter(b => b.parent == null && b.status === 'open');
}

function hasOffice(b: Bead): boolean {
  return labelsOf(b).some(l => l.startsWith('office:'));
}

function inPipeline(b: Bead): boolean {
  return labelsOf(b).some(l => l.startsWith('spec:'));
}

function isAdvised(b: Bead): boolean {
  return hasHeading(b.notes, 'Advisory Review');
}

/** Ids of beads with a child that has started or closed. */
function startedParents(beads: Bead[]): Set<string> {
  return new Set(
    beads
      .filter(b => b.parent != null && (b.status === 'in_progress' || b.status === 'closed'))
      .map(b => b.parent as string),
  );
}

/**
 * Roots eligible for drafting, by priority then oldest: open `office:*` roots
 * carrying no `spec:*` label and no Advisory Review heading, none of whose
 * children has started or closed. `selectDrafting` picks from these.
 */
export function draftingCandidates(beads: Bead[]): Bead[] {
  const started = startedParents(beads);
  return openRoots(beads)
    .filter(b => hasOffice(b) && !inPipeline(b) && !isAdvised(b) && !started.has(b.id))
    .sort(byPriorityThenOldest);
}

function isSlotBug(b: Bead): boolean {
  return b.issue_type === 'bug' && (b.priority === 1 || b.priority === 2);
}

function byPlan(a: Bead, b: Bead): number {
  return compareRank(planRank(a.labels), planRank(b.labels));
}

/**
 * The drafting pass's roots, each with the slot it fills: every P0 root, then
 * two planned product roots, one planned engineering or operations root, and
 * one P1 or P2 bug. A slot with no candidate stays empty. The `needs_human`
 * roots that would have competed follow with a null slot: reported, never
 * taken.
 */
export function selectDrafting(beads: Bead[]): DraftingRow[] {
  const candidates = draftingCandidates(beads);
  const needsHuman = (b: Bead) => labelsOf(b).includes(NEEDS_HUMAN);
  const planned = (b: Bead) => planRank(b.labels) !== null;
  const free = candidates.filter(b => !needsHuman(b));
  const taken = new Map<Bead, DraftingSlot>();

  // Array sorts are stable, so each order falls back to candidate order.
  const fill = (
    slot: DraftingSlot,
    count: number,
    fits: (b: Bead) => boolean,
    order: (a: Bead, b: Bead) => number = () => 0,
  ) => {
    free
      .filter(b => !taken.has(b) && fits(b))
      .sort(order)
      .slice(0, count)
      .forEach(b => taken.set(b, slot));
  };

  fill('p0', Infinity, b => b.priority === 0);
  fill('product', 2, b => planned(b) && labelsOf(b).includes('office:product'), byPlan);
  fill(
    'health',
    1,
    b => planned(b) && labelsOf(b).some(l => l === 'office:engineering' || l === 'office:operations'),
    (a, b) => a.priority - b.priority || byPlan(a, b),
  );
  fill('bug', 1, isSlotBug);

  const held = candidates.filter(b => needsHuman(b) && (b.priority === 0 || planned(b) || isSlotBug(b)));
  return [
    ...[...taken].map(([b, slot]) => ({ ...toRow(b), slot })),
    ...held.map(b => ({ ...toRow(b), slot: null })),
  ];
}

/**
 * What `selectDrafting` leaves: a count by type of the eligible roots, and
 * each `plan:N` root with the first reason that applies, so a root the
 * maintainer named never drops out of the report unexplained.
 */
export function notTakenDrafting(beads: Bead[]): NotTakenDrafting {
  const returned = new Set(selectDrafting(beads).map(r => r.id));
  const started = startedParents(beads);

  const byType: Record<string, number> = {};
  for (const b of draftingCandidates(beads)) {
    if (returned.has(b.id)) continue;
    const type = b.issue_type ?? 'unknown';
    byType[type] = (byType[type] ?? 0) + 1;
  }

  const reasonFor = (b: Bead): NotTakenReason => {
    if (!hasOffice(b)) return 'no office label';
    if (started.has(b.id)) return 'children started';
    if (isAdvised(b)) return 'already advised';
    return 'slots full';
  };
  const planLabelled = openRoots(beads)
    .filter(b => planRank(b.labels) !== null && !inPipeline(b) && !returned.has(b.id))
    .map(b => ({ id: b.id, reason: reasonFor(b) }));

  return { by_type: byType, plan_labelled: planLabelled };
}

/**
 * How many open `spec:ready` roots a lane may have before the approved pass
 * holds its other roots. Changed only by a deliberate edit here: no flag or
 * environment variable sets it.
 */
export const READY_HOLD_PER_LANE = 8;

/** Open `spec:ready` roots per lane, `route:fix` roots included on purpose. */
function readyPerLane(beads: Bead[]): Map<Lane, number> {
  const counts = new Map<Lane, number>();
  for (const b of openRoots(beads)) {
    const own = laneOf(b);
    if (!labelsOf(b).includes('spec:ready') || 'conflict' in own) continue;
    counts.set(own.lane, (counts.get(own.lane) ?? 0) + 1);
  }
  return counts;
}

/**
 * Roots the ready hold never applies to: urgent work, fixes, roots the
 * maintainer named or ranked, roots already being decomposed (they must be
 * finished), and roots the revise pass takes instead.
 */
function isHoldExempt(b: Bead): boolean {
  const labels = labelsOf(b);
  return b.priority === 0
    || b.issue_type === 'bug'
    || planRank(labels) !== null
    || rankOf(labels) !== null
    || ['route:fix', 'spec:decomposing', 'spec:revise'].some(l => labels.includes(l));
}

function heldReason(b: Bead, ready: Map<Lane, number>): string | null {
  const own = laneOf(b);
  if ('conflict' in own || isHoldExempt(b)) return null;
  const count = ready.get(own.lane) ?? 0;
  if (count < READY_HOLD_PER_LANE) return null;
  return `${own.lane} lane has ${count} ready (hold at ${READY_HOLD_PER_LANE})`;
}

/**
 * Approved-pass roots: open roots carrying `spec:approved` or
 * `spec:decomposing`. A root the ready hold stops stays in the rows with its
 * reason in `held`.
 */
export function selectApproved(beads: Bead[]): ApprovedRow[] {
  const ready = readyPerLane(beads);
  return openRoots(beads)
    .filter(b => labelsOf(b).some(l => l === 'spec:approved' || l === 'spec:decomposing'))
    .sort(byPriorityThenRankThenOldest)
    .map(b => ({
      ...toRow(b),
      labels: labelsOf(b).filter(l => l.startsWith('spec:') || l === NEEDS_HUMAN),
      also_revise: labelsOf(b).includes('spec:revise'),
      held: heldReason(b, ready),
    }));
}

/** Revise-pass roots: open roots carrying `spec:revise`. */
export function selectRevise(beads: Bead[]): Row[] {
  return openRoots(beads)
    .filter(b => labelsOf(b).includes('spec:revise'))
    .sort(byPriorityThenRankThenOldest)
    .map(toRow);
}

// =============================================================================
// Leaves
// =============================================================================

/**
 * Leaves under `rootId` still to analyse: not closed, no children, not a
 * `decision`, no Implementation Context heading — at any depth, because an
 * adopted child may have children of its own.
 */
export function unanalysedLeaves(beads: Bead[], rootId: string): { id: string; title: string }[] {
  const parentOf = new Map(beads.map(b => [b.id, b.parent ?? null]));
  const parents = new Set(beads.map(b => b.parent).filter((p): p is string => p != null));
  const under = (id: string): boolean => {
    const seen = new Set<string>();
    let p = parentOf.get(id) ?? null;
    while (p != null && !seen.has(p)) {
      if (p === rootId) return true;
      seen.add(p);
      p = parentOf.get(p) ?? null;
    }
    return false;
  };
  return beads
    .filter(b => under(b.id))
    .filter(b => !parents.has(b.id))
    .filter(b => b.status !== 'closed')
    .filter(b => b.issue_type !== 'decision')
    .filter(b => !hasHeading(b.notes, 'Implementation Context'))
    .map(b => ({ id: b.id, title: b.title }));
}

// =============================================================================
// Revise note, maintainer check, revision number, gate misses
// =============================================================================

const DECISIONS = 'Decisions made for you';
const DATED_REVISION = /^#{1,6}[ \t]*[^\n]*\brevision \([0-9]{4}-[0-9]{2}-[0-9]{2}\)/i;
const ITEM_OR_FILLER = /^[ \t]*$|^[ \t]+|^- \*\*|^(- )?none[ \t]*$/;

/**
 * The maintainer's revise note: the body of the last dated `revision (<date>)`
 * heading after the last Decisions block, or else the plain text that follows
 * that block's items. Either runs to the next heading. Empty when there is
 * no Decisions block or nothing follows it.
 */
export function reviseNote(notes: string | undefined): string {
  const parts = (notes ?? '').split(headingRegex(DECISIONS));
  if (parts.length < 2) return '';
  let lines = parts[parts.length - 1].split('\n').slice(1);

  let dated = -1;
  lines.forEach((l, i) => {
    if (DATED_REVISION.test(l)) dated = i;
  });

  if (dated >= 0) {
    lines = lines.slice(dated + 1);
    while (lines.length && /^[ \t]*$/.test(lines[0])) lines.shift();
  }
  else {
    while (lines.length && ITEM_OR_FILLER.test(lines[0])) lines.shift();
  }

  const next = lines.findIndex(l => ANY_HEADING.test(l));
  if (next !== -1) lines = lines.slice(0, next);
  return trimBlank(lines).join('\n');
}

const MAINTAINER_CHECK = 'Maintainer check';
const CHECK_HEADING = /^## Maintainer check( \(revision [0-9]+\))?$/;
const DECISIONS_HEADING = new RegExp(`^## ${DECISIONS}( \\(revision [0-9]+\\))?$`);
const DECISION_ITEM = /^- \*\*Q:\*\* \S.*? — \*\*A:\*\* \S.*$/;
const REFUSED_ITEM = / — \*\*A:\*\* refused\b/i;
const PULL_REQUESTS = /^pull requests: (1|more than 1)$/;
const NEEDS_NONE = 'needs: none';
const NEEDS_QUESTION =
  /^- \*\*Q:\*\* (\S.*?) — \*\*Recommended:\*\* (\S.*?) — \*\*Because:\*\* (visible|sensitive|decision|unsure)$/;

export interface MaintainerCheck {
  pull_requests: '1' | 'more than 1';
  /** What the maintainer has to decide; empty for `needs: none`. */
  needs: {
    question: string;
    recommended: string;
    reason: 'visible' | 'sensitive' | 'decision' | 'unsure';
  }[];
}

/**
 * The Maintainer check the notes end on, or null. Null makes the spec wait for
 * approval, so anything unexpected gives null rather than "nothing needed":
 * every line from the last check heading to the end of the notes must be the
 * check's own, its Decisions block's, or blank. A later note therefore voids
 * the check, and so does a refusal beside `needs: none`.
 */
export function maintainerCheck(notes: string | undefined): MaintainerCheck | null {
  const lines = (notes ?? '').split('\n');
  const start = lines.map(l => hasHeading(l, MAINTAINER_CHECK)).lastIndexOf(true);
  const heading = start === -1 ? null : CHECK_HEADING.exec(lines[start]);
  if (!heading) return null;

  const tail = lines.slice(start + 1).filter(l => !/^[ \t]*$/.test(l));
  const next = tail.findIndex(l => l.startsWith('#'));
  const decisionsHeading = next === -1 ? null : DECISIONS_HEADING.exec(tail[next]);
  if (!decisionsHeading || decisionsHeading[1] !== heading[1]) return null;
  const decisions = tail.slice(next + 1);
  const empty = decisions.length === 1 && decisions[0] === 'none';
  if (!empty && !(decisions.length > 0 && decisions.every(l => DECISION_ITEM.test(l)))) return null;

  const [first, ...rest] = tail.slice(0, next);
  const count = PULL_REQUESTS.exec(first ?? '');
  if (!count || rest.length === 0) return null;
  const pull_requests = count[1] as MaintainerCheck['pull_requests'];
  if (rest.length === 1 && rest[0] === NEEDS_NONE) {
    return decisions.some(l => REFUSED_ITEM.test(l)) ? null : { pull_requests, needs: [] };
  }

  const needs: MaintainerCheck['needs'] = [];
  for (const line of rest) {
    const match = NEEDS_QUESTION.exec(line);
    if (!match) return null;
    const [, question, recommended, reason] = match;
    needs.push({ question, recommended, reason: reason as MaintainerCheck['needs'][number]['reason'] });
  }
  return { pull_requests, needs };
}

/** 1 + the count of `Decisions made for you (revision K)` headings. */
export function revisionNumber(notes: string | undefined): number {
  const re = headingRegex(`${DECISIONS} \\(revision [0-9]+\\)`, 'gi');
  return ((notes ?? '').match(re) ?? []).length + 1;
}

/** Gate misses since the last `Decisions made for you (decomposition gate)` heading. */
export function gateMisses(notes: string | undefined): number {
  const parts = (notes ?? '').split(headingRegex(`${DECISIONS} \\(decomposition gate\\)`));
  const tail = parts[parts.length - 1];
  return (tail.match(/(?:^|\n)- gate not met [0-9]{4}-[0-9]{2}-[0-9]{2}:/g) ?? []).length;
}

// =============================================================================
// inspect
// =============================================================================

export interface Inspection {
  id: string;
  status: string;
  labels: string[];
  state_labels: string[];
  needs_human: boolean;
  fields: { description: boolean; design: boolean; acceptance: boolean };
  /** The last markdown heading line in the notes, or null. */
  last_heading: string | null;
  headings: {
    planned_hierarchy: boolean;
    implementation_context: boolean;
    bead_analysis: boolean;
    advisory_review: boolean;
    decisions: boolean;
  };
  /** The last Maintainer check, or null when there is none a reader may act on. */
  maintainer_check: MaintainerCheck | null;
}

/**
 * `maintainerCheck` with the label rule: a `security` root always needs the
 * maintainer, so a block without a `sensitive` line cannot be right for it.
 */
function maintainerCheckOf(b: Bead): MaintainerCheck | null {
  const check = maintainerCheck(b.notes);
  if (labelsOf(b).includes('security') && !check?.needs.some(n => n.reason === 'sensitive')) return null;
  return check;
}

/** What the passes route on, from one `bd show --json` row. */
export function inspect(b: Bead): Inspection {
  const labels = labelsOf(b);
  const filled = (s: string | undefined): boolean => (s ?? '').trim().length > 0;
  return {
    id: b.id,
    status: b.status,
    labels,
    state_labels: labels.filter(l => (STATE_LABELS as readonly string[]).includes(l)),
    needs_human: labels.includes(NEEDS_HUMAN),
    fields: {
      description: filled(b.description),
      design: filled(b.design),
      acceptance: filled(b.acceptance_criteria),
    },
    last_heading: lastHeading(b.notes),
    headings: {
      planned_hierarchy: hasHeading(b.notes, 'Planned hierarchy'),
      implementation_context: hasHeading(b.notes, 'Implementation Context'),
      bead_analysis: hasHeading(b.notes, 'Bead Analysis'),
      advisory_review: hasHeading(b.notes, 'Advisory Review'),
      decisions: hasHeading(b.notes, DECISIONS),
    },
    maintainer_check: maintainerCheckOf(b),
  };
}

// =============================================================================
// CLI helpers
// =============================================================================

export type Selection = 'drafting' | 'approved' | 'revise';

function bdList(deps: SpawnDeps): Bead[] {
  const spawn = deps.spawnFn ?? nodeSpawnSync;
  // --limit 0 is mandatory on bd 1.2.2: `bd list --json` otherwise stops at 50 rows.
  const result = run('bd', ['list', '--all', '--limit', '0', '--json'], spawn, { cwd: deps.cwd });
  if (result.exitCode !== 0) {
    throw new Error(`bd list failed (${result.exitCode}): ${result.stderr}`);
  }
  return JSON.parse(result.stdout || '[]') as Bead[];
}

function bdShow(beadId: string, deps: SpawnDeps): Bead {
  const spawn = deps.spawnFn ?? nodeSpawnSync;
  const result = run('bd', ['show', beadId, '--json'], spawn, { cwd: deps.cwd });
  if (result.exitCode !== 0) {
    throw new Error(`bd show ${beadId} failed (${result.exitCode}): ${result.stderr}`);
  }
  const rows = JSON.parse(result.stdout || '[]') as Bead[];
  if (rows.length !== 1) throw new Error(`bd show ${beadId}: expected one row, got ${rows.length}`);
  return rows[0];
}

export function bdSelect(which: Selection, deps: SpawnDeps = {}): Row[] | DraftingRow[] | ApprovedRow[] {
  const beads = bdList(deps);
  switch (which) {
    case 'drafting': return selectDrafting(beads);
    case 'approved': return selectApproved(beads);
    case 'revise': return selectRevise(beads);
  }
}

export function bdNotTakenDrafting(deps: SpawnDeps = {}): NotTakenDrafting {
  return notTakenDrafting(bdList(deps));
}

export function bdLeaves(rootId: string, deps: SpawnDeps = {}): { id: string; title: string }[] {
  return unanalysedLeaves(bdList(deps), rootId);
}

export function bdInspect(beadId: string, deps: SpawnDeps = {}): Inspection {
  return inspect(bdShow(beadId, deps));
}

export function bdNotes(beadId: string, deps: SpawnDeps = {}): string {
  return bdShow(beadId, deps).notes ?? '';
}
