/**
 * Unit tests for .agents/skills/plan-scheduled/scripts/lib/spec.ts
 *
 * Pure functions take parsed `bd ... --json` rows or a notes string. The
 * CLI-calling wrappers inject a fake spawnFn that returns canned JSON.
 */

import { describe, it, expect } from 'vitest';
import type { SpawnSyncReturns } from 'node:child_process';
import {
  type Bead,
  STATE_LABELS,
  STATE_LABEL_OWNERS,
  labelsOwnedBy,
  hasHeading,
  lastBlock,
  stateWriteArgs,
  stateWriteNotes,
  rankOf,
  compareRank,
  planRank,
  draftingCandidates,
  selectDrafting,
  notTakenDrafting,
  selectApproved,
  selectRevise,
  unanalysedLeaves,
  reviseNote,
  maintainerCheck,
  revisionNumber,
  gateMisses,
  inspect,
  bdSelect,
  bdNotTakenDrafting,
  bdInspect,
} from '../lib/spec.js';

// =============================================================================
// Helpers
// =============================================================================

function fakeSpawn(stdout: string, stderr = '', status = 0): SpawnSyncReturns<Buffer> {
  return {
    stdout: Buffer.from(stdout, 'utf-8'),
    stderr: Buffer.from(stderr, 'utf-8'),
    status,
    signal: null,
    pid: 1234,
    output: [null, Buffer.from(stdout), Buffer.from(stderr)],
  };
}

function bead(overrides: Partial<Bead> & { id: string }): Bead {
  return {
    title: `Title ${overrides.id}`,
    status: 'open',
    priority: 2,
    issue_type: 'task',
    created_at: '2026-10-01T00:00:00Z',
    labels: [],
    parent: null,
    ...overrides,
  };
}

// =============================================================================
// Heading test and last block
// =============================================================================

describe('hasHeading', () => {
  it('matches any level and case, at start or after a newline', () => {
    expect(hasHeading('# Advisory Review\n- x', 'Advisory Review')).toBe(true);
    expect(hasHeading('intro\n###advisory review (revision 2)\n', 'Advisory Review')).toBe(true);
  });

  it('never matches prose or a substring', () => {
    expect(hasHeading('advisory review passed', 'Advisory Review')).toBe(false);
    expect(hasHeading('## Advisory Reviews', 'Advisory Review')).toBe(false);
    expect(hasHeading('## Implementation Context', 'Implementation Contex')).toBe(false);
  });

  it('treats undefined notes as empty', () => {
    expect(hasHeading(undefined, 'Planned hierarchy')).toBe(false);
  });
});

describe('lastBlock', () => {
  const notes = [
    '## Planned hierarchy',
    '',
    '| Title | Type |',
    '| a | task |',
    '',
    '## Decomposition notes',
    'shape',
    '## Planned hierarchy',
    '- none: single bead',
    '',
    '## Other',
    'tail',
  ].join('\n');

  it('returns the body of the last block with that heading, up to the next heading', () => {
    expect(lastBlock(notes, 'Planned hierarchy')).toBe('- none: single bead');
    expect(lastBlock(notes, 'Decomposition notes')).toBe('shape');
  });

  it('returns null when the heading is absent', () => {
    expect(lastBlock(notes, 'Bead Analysis')).toBeNull();
  });

  it('runs to the end of the notes when nothing follows', () => {
    expect(lastBlock(notes, 'Other')).toBe('tail');
  });
});

// =============================================================================
// State write
// =============================================================================

describe('stateWriteArgs', () => {
  it('removes every other state label and adds the target', () => {
    const args = stateWriteArgs('spec:drafted');
    expect(args).toEqual([
      '--remove-label', 'spec:blocked',
      '--remove-label', 'spec:revise',
      '--remove-label', 'spec:approved',
      '--remove-label', 'spec:decomposing',
      '--remove-label', 'spec:ready',
      '--remove-label', 'spec:building',
      '--remove-label', 'spec:built',
      '--remove-label', 'spec:stalled',
      '--add-label', 'spec:drafted',
    ]);
  });

  it('covers all nine labels', () => {
    expect(STATE_LABELS).toHaveLength(9);
    for (const label of STATE_LABELS) {
      const args = stateWriteArgs(label);
      expect(args.filter(a => a === '--remove-label')).toHaveLength(8);
      expect(args.slice(-2)).toEqual(['--add-label', label]);
    }
  });

  it('never removes a label outside the state table', () => {
    for (const label of STATE_LABELS) {
      const args = stateWriteArgs(label);
      expect(args).not.toContain('needs-human');
      expect(args).not.toContain('build:hold');
    }
  });

  it('gives every label one owner: the planner six, the builder three', () => {
    expect(Object.keys(STATE_LABEL_OWNERS).sort()).toEqual([...STATE_LABELS].sort());
    expect(labelsOwnedBy('plan-scheduled')).toEqual([
      'spec:drafted', 'spec:blocked', 'spec:revise',
      'spec:approved', 'spec:decomposing', 'spec:ready',
    ]);
    expect(labelsOwnedBy('build-scheduled')).toEqual([
      'spec:building', 'spec:built', 'spec:stalled',
    ]);
  });

  it('rejects an unknown label', () => {
    expect(() => stateWriteArgs('spec:nope' as never)).toThrow();
  });
});

describe('stateWriteNotes', () => {
  const now = new Date('2026-11-17T22:41:24.567Z');

  it('appends a Spec state block with the dated line on a write to spec:ready', () => {
    expect(stateWriteNotes('spec:ready', now)).toBe('## Spec state\n- spec:ready 2026-11-17T22:41:24Z');
  });

  it('puts the block after what the same call appends, under its own heading', () => {
    expect(stateWriteNotes('spec:ready', now, '# Bead Analysis\n\nwaves\n')).toBe(
      '# Bead Analysis\n\nwaves\n\n## Spec state\n- spec:ready 2026-11-17T22:41:24Z',
    );
  });

  it.each(STATE_LABELS.filter(l => l !== 'spec:ready'))('appends nothing on a write to %s', label => {
    expect(stateWriteNotes(label, now)).toBe('');
    expect(stateWriteNotes(label, now, '## Advisory Review\n- x')).toBe('## Advisory Review\n- x');
  });

  it('rejects an unknown label', () => {
    expect(() => stateWriteNotes('spec:nope' as never, now)).toThrow();
  });
});

// =============================================================================
// Selections
// =============================================================================

describe('rankOf', () => {
  it.each([1, 2, 3, 4, 5])('reads rank:%i', n => {
    expect(rankOf(['spec:approved', `rank:${n}`])).toBe(n);
  });

  it('takes the lowest of several', () => {
    expect(rankOf(['rank:4', 'rank:2', 'rank:3'])).toBe(2);
  });

  it.each(['rank:0', 'rank:6', 'rank:9', 'rank:12', 'rank:x', 'rank:', 'rank:1 ', 'Rank:1', 'xrank:1'])(
    'ignores the malformed label "%s"', label => {
      expect(rankOf([label])).toBeNull();
      expect(rankOf([label, 'rank:3'])).toBe(3);
    },
  );

  it('is null without a rank label', () => {
    expect(rankOf(['spec:approved'])).toBeNull();
    expect(rankOf([])).toBeNull();
    expect(rankOf(undefined)).toBeNull();
  });
});

describe('compareRank', () => {
  it('sorts lower numbers first and null last', () => {
    expect([null, 3, 1, null, 2].sort(compareRank)).toEqual([1, 2, 3, null, null]);
  });

  it('is 0 for equal ranks and for two nulls', () => {
    expect(compareRank(2, 2)).toBe(0);
    expect(compareRank(null, null)).toBe(0);
  });
});

describe('planRank', () => {
  it.each([1, 2, 3])('reads plan:%i', n => {
    expect(planRank(['office:product', `plan:${n}`])).toBe(n);
  });

  it('takes the lowest of several', () => {
    expect(planRank(['plan:3', 'plan:2'])).toBe(2);
  });

  it.each(['plan:0', 'plan:4', 'plan:12', 'plan:x', 'plan:', 'plan:1 ', 'Plan:1', 'rank:1'])(
    'ignores "%s"', label => {
      expect(planRank([label])).toBeNull();
      expect(planRank([label, 'plan:3'])).toBe(3);
    },
  );

  it('is null without a plan label', () => {
    expect(planRank([])).toBeNull();
    expect(planRank(undefined)).toBeNull();
  });
});

describe('draftingCandidates', () => {
  const rows: Bead[] = [
    bead({ id: 'root-a', labels: ['office:engineering'], priority: 2, created_at: '2026-10-02T00:00:00Z' }),
    bead({ id: 'root-b', labels: ['office:product'], priority: 1 }),
    bead({ id: 'root-c', labels: ['office:product', 'spec:drafted'] }),
    bead({ id: 'root-d', labels: ['office:product'], notes: 'x\n## Advisory Review\n- ok' }),
    bead({ id: 'root-e', labels: ['office:product'], notes: 'advisory review passed' }),
    bead({ id: 'root-f', labels: ['office:product'], status: 'in_progress' }),
    bead({ id: 'root-g', labels: ['office:product', 'needs-human'], priority: 0 }),
    bead({ id: 'root-h', labels: ['office:operations'] }),
    bead({ id: 'root-h.1', parent: 'root-h', status: 'closed' }),
    bead({ id: 'root-i', labels: ['office:operations'] }),
    bead({ id: 'root-i.1', parent: 'root-i', status: 'open' }),
    bead({ id: 'root-j', labels: ['misc'] }),
    bead({ id: 'child-k', parent: 'root-a', labels: ['office:product'] }),
  ];

  it('selects open office roots with no spec label, no Advisory Review heading and no started children', () => {
    const ids = draftingCandidates(rows).map(r => r.id);
    expect(ids).toEqual(['root-g', 'root-b', 'root-e', 'root-i', 'root-a']);
  });

  it('orders by priority then oldest first and keeps needs-human roots', () => {
    const out = draftingCandidates(rows);
    expect(out[0]).toMatchObject({ id: 'root-g', priority: 0 });
    expect(out.map(r => r.id).indexOf('root-e')).toBeLessThan(out.map(r => r.id).indexOf('root-a'));
  });
});

describe('selectDrafting', () => {
  const product = (id: string, ...labels: string[]) => bead({ id, labels: ['office:product', ...labels] });
  const health = (id: string, ...labels: string[]) => bead({ id, labels: ['office:engineering', ...labels] });
  const bug = (id: string, priority: number, ...labels: string[]) =>
    bead({ id, priority, issue_type: 'bug', labels: ['office:engineering', ...labels] });
  const slots = (rows: Bead[]) => selectDrafting(rows).map(r => [r.id, r.slot]);

  it('takes a new planned P2 root and leaves an old unnamed P1 root', () => {
    expect(slots([
      { ...product('old-unnamed'), priority: 1, created_at: '2026-01-01T00:00:00Z' },
      { ...product('new-planned', 'plan:1'), created_at: '2026-12-01T00:00:00Z' },
    ])).toEqual([['new-planned', 'product']]);
  });

  it('fills every slot in order: all P0 roots, two product, one health, one bug', () => {
    expect(slots([
      bug('bug-2', 2),
      bug('bug-1', 1),
      health('health-2', 'plan:2'),
      { ...health('health-1', 'plan:1'), labels: ['office:operations', 'plan:1'] },
      product('product-3', 'plan:3'),
      product('product-2', 'plan:2'),
      product('product-1', 'plan:1'),
      { ...product('urgent-1'), priority: 0 },
      { ...health('urgent-2'), priority: 0 },
    ])).toEqual([
      ['urgent-1', 'p0'],
      ['urgent-2', 'p0'],
      ['product-1', 'product'],
      ['product-2', 'product'],
      ['health-1', 'health'],
      ['bug-1', 'bug'],
    ]);
  });

  it('leaves a slot with no candidate empty', () => {
    expect(slots([
      product('product-1', 'plan:1'),
      product('product-2', 'plan:1'),
      product('product-3', 'plan:1'),
      health('unnamed'),
    ])).toEqual([['product-1', 'product'], ['product-2', 'product']]);
    expect(slots([])).toEqual([]);
  });

  it('orders product by plan number, then priority, then oldest', () => {
    expect(slots([
      { ...product('p1-second', 'plan:2'), priority: 1 },
      product('p2-first', 'plan:1'),
      product('p2-second', 'plan:2'),
    ])).toEqual([['p2-first', 'product'], ['p1-second', 'product']]);
    expect(slots([
      product('p2', 'plan:1'),
      { ...product('p1-newer', 'plan:1'), priority: 1, created_at: '2026-10-02T00:00:00Z' },
      { ...product('p1-older', 'plan:1'), priority: 1 },
    ])).toEqual([['p1-older', 'product'], ['p1-newer', 'product']]);
  });

  it('orders health by priority, then plan number, then oldest', () => {
    const p1Third = { ...health('p1-third', 'plan:3'), priority: 1 };
    const p1Second = { ...health('p1-second', 'plan:2'), priority: 1, created_at: '2026-10-02T00:00:00Z' };
    const p1SecondOlder = { ...health('p1-second-older', 'plan:2'), priority: 1 };
    const p2First = health('p2-first', 'plan:1');
    expect(slots([p2First, p1Third])).toEqual([['p1-third', 'health']]);
    expect(slots([p2First, p1Third, p1Second])).toEqual([['p1-second', 'health']]);
    expect(slots([p2First, p1Third, p1Second, p1SecondOlder])).toEqual([['p1-second-older', 'health']]);
  });

  it('takes the oldest bug of the highest priority, and never a P3 bug', () => {
    expect(slots([
      { ...bug('p1-newer', 1), created_at: '2026-10-02T00:00:00Z' },
      bug('p1-older', 1),
      { ...bug('p2-oldest', 2), created_at: '2026-01-01T00:00:00Z' },
    ])).toEqual([['p1-older', 'bug']]);
    expect(slots([bug('p3', 3)])).toEqual([]);
  });

  it('leaves the bug slot to the next bug when a planned bug fills the health slot', () => {
    expect(slots([bug('planned', 1, 'plan:1'), bug('next', 2)]))
      .toEqual([['planned', 'health'], ['next', 'bug']]);
  });

  it('gives the bug slot to a planned bug that found its own slot full', () => {
    expect(slots([bug('first', 1, 'plan:1'), bug('second', 1, 'plan:2'), bug('unnamed', 2)]))
      .toEqual([['first', 'health'], ['second', 'bug']]);
  });

  it('charges no other slot for a P0 root, planned or a bug', () => {
    expect(slots([
      { ...product('urgent-planned', 'plan:1'), priority: 0 },
      bug('urgent-bug', 0),
      product('product-1', 'plan:1'),
      product('product-2', 'plan:2'),
      bug('bug-1', 1),
    ])).toEqual([
      ['urgent-planned', 'p0'],
      ['urgent-bug', 'p0'],
      ['product-1', 'product'],
      ['product-2', 'product'],
      ['bug-1', 'bug'],
    ]);
  });

  it('returns a root of two offices once', () => {
    expect(slots([product('both', 'office:engineering', 'plan:1')])).toEqual([['both', 'product']]);
  });

  it('ignores plan:4 and uses the lowest of several plan labels', () => {
    expect(slots([
      product('four', 'plan:4'),
      product('second', 'plan:2'),
      product('lowest', 'plan:3', 'plan:1'),
    ])).toEqual([['lowest', 'product'], ['second', 'product']]);
  });

  it('gives the slot of a needs-human root to the next root and returns it last with no slot', () => {
    const out = selectDrafting([
      { ...product('held-urgent', 'needs-human'), priority: 0 },
      bug('held-bug', 1, 'needs-human'),
      health('held-health', 'plan:1', 'needs-human'),
      health('next-health', 'plan:2'),
      bug('next-bug', 2),
    ]);
    expect(out.map(r => [r.id, r.slot, r.needs_human])).toEqual([
      ['next-health', 'health', false],
      ['next-bug', 'bug', false],
      ['held-urgent', null, true],
      ['held-bug', null, true],
      ['held-health', null, true],
    ]);
  });

  it('leaves out a needs-human root that competes for no slot', () => {
    expect(slots([product('task', 'needs-human'), bug('p3', 3, 'needs-human')])).toEqual([]);
  });

  it('takes the same roots whatever their rank', () => {
    expect(slots([
      { ...product('newest', 'plan:1', 'rank:1'), created_at: '2026-10-03T00:00:00Z' },
      { ...product('middle', 'plan:1', 'rank:4'), created_at: '2026-10-02T00:00:00Z' },
      { ...product('oldest', 'plan:1', 'rank:5'), created_at: '2026-10-01T00:00:00Z' },
    ])).toEqual([['oldest', 'product'], ['middle', 'product']]);
  });
});

describe('notTakenDrafting', () => {
  it('counts by type the eligible roots that were not returned', () => {
    const out = notTakenDrafting([
      bead({ id: 'taken', issue_type: 'bug', labels: ['office:product'] }),
      bead({ id: 'bug', issue_type: 'bug', labels: ['office:product'], created_at: '2026-10-02T00:00:00Z' }),
      bead({ id: 'task-1', labels: ['office:product'] }),
      bead({ id: 'task-held', labels: ['office:product', 'needs-human'] }),
      bead({ id: 'bug-held', issue_type: 'bug', labels: ['office:product', 'needs-human'] }),
      bead({ id: 'feature', issue_type: 'feature', labels: ['office:operations'] }),
      bead({ id: 'no-office' }),
      bead({ id: 'drafted', labels: ['office:product', 'spec:drafted'] }),
    ]);
    expect(out).toEqual({ by_type: { bug: 1, task: 2, feature: 1 }, plan_labelled: [] });
  });

  it('gives each leftover planned root the first reason that applies', () => {
    const advised = '## Advisory Review\n- ok';
    const out = notTakenDrafting([
      bead({ id: 'taken-1', labels: ['office:product', 'plan:1'] }),
      bead({ id: 'taken-2', labels: ['office:product', 'plan:1'] }),
      bead({ id: 'full', labels: ['office:product', 'plan:1'] }),
      bead({ id: 'no-office', labels: ['plan:1'], notes: advised }),
      bead({ id: 'no-office.1', parent: 'no-office', status: 'closed' }),
      bead({ id: 'started', labels: ['office:product', 'plan:1'], notes: advised }),
      bead({ id: 'started.1', parent: 'started', status: 'in_progress' }),
      bead({ id: 'advised', labels: ['office:product', 'plan:1'], notes: advised }),
    ]);
    expect(out.plan_labelled).toEqual([
      { id: 'full', reason: 'slots full' },
      { id: 'no-office', reason: 'no office label' },
      { id: 'started', reason: 'children started' },
      { id: 'advised', reason: 'already advised' },
    ]);
  });

  it('lists no planned root that was returned, is in the pipeline, is not open, is a child or has an invalid label', () => {
    const out = notTakenDrafting([
      bead({ id: 'held', labels: ['office:product', 'plan:1', 'needs-human'] }),
      bead({ id: 'drafted', labels: ['office:product', 'plan:1', 'spec:drafted'] }),
      bead({ id: 'closed', labels: ['plan:1'], status: 'closed' }),
      bead({ id: 'child', labels: ['plan:1'], parent: 'drafted' }),
      bead({ id: 'invalid', labels: ['plan:4'] }),
    ]);
    expect(out.plan_labelled).toEqual([]);
  });
});

describe('selectApproved', () => {
  const rows: Bead[] = [
    bead({ id: 'a', labels: ['spec:approved'], priority: 2 }),
    bead({ id: 'b', labels: ['spec:decomposing', 'needs-human'], priority: 1 }),
    bead({ id: 'c', labels: ['spec:approved', 'spec:revise'], priority: 1, created_at: '2026-09-01T00:00:00Z' }),
    bead({ id: 'd', labels: ['spec:ready'] }),
    bead({ id: 'e', labels: ['spec:approved'], status: 'closed' }),
    bead({ id: 'f', labels: ['spec:approved'], parent: 'a' }),
  ];

  it('takes open approved or decomposing roots, with their spec and needs-human labels', () => {
    const out = selectApproved(rows);
    expect(out.map(r => r.id)).toEqual(['c', 'b', 'a']);
    expect(out[0].labels).toEqual(['spec:approved', 'spec:revise']);
    expect(out[1]).toMatchObject({ needs_human: true, labels: ['spec:decomposing', 'needs-human'] });
    expect(out[1].also_revise).toBe(false);
    expect(out[0].also_revise).toBe(true);
  });

  it('takes a newer ranked root before an older unranked one of the same priority', () => {
    const out = selectApproved([
      bead({ id: 'old', labels: ['spec:approved'], created_at: '2026-09-01T00:00:00Z' }),
      bead({ id: 'ranked', labels: ['spec:approved', 'rank:1'], created_at: '2026-10-01T00:00:00Z' }),
    ]);
    expect(out.map(r => r.id)).toEqual(['ranked', 'old']);
  });

  it('puts priority before rank', () => {
    const out = selectApproved([
      bead({ id: 'p2-ranked', labels: ['spec:approved', 'rank:1'], priority: 2 }),
      bead({ id: 'p1', labels: ['spec:approved'], priority: 1 }),
    ]);
    expect(out.map(r => r.id)).toEqual(['p1', 'p2-ranked']);
  });

  it('takes the lower rank first, and the older root when ranks are equal', () => {
    const out = selectApproved([
      bead({ id: 'third', labels: ['spec:approved', 'rank:3'], created_at: '2026-09-01T00:00:00Z' }),
      bead({ id: 'first-newer', labels: ['spec:approved', 'rank:1'], created_at: '2026-10-02T00:00:00Z' }),
      bead({ id: 'first-older', labels: ['spec:approved', 'rank:1'], created_at: '2026-10-01T00:00:00Z' }),
    ]);
    expect(out.map(r => r.id)).toEqual(['first-older', 'first-newer', 'third']);
  });

  describe('the ready hold', () => {
    const ENGINEERING_HELD = 'engineering lane has 8 ready (hold at 8)';

    const readyRoots = (count: number, overrides: Partial<Bead> = {}): Bead[] =>
      Array.from({ length: count }, (_, i) =>
        bead({ id: `ready-${i}`, labels: ['spec:ready', 'office:engineering'], ...overrides }));

    const approved = (overrides: Partial<Bead> = {}): Bead =>
      bead({ id: 'root', labels: ['spec:approved', 'office:engineering'], ...overrides });

    /** The `held` value of the one approved root among `beads`. */
    const heldOf = (...beads: Bead[]): string | null => {
      const out = selectApproved(beads);
      expect(out.map(r => r.id)).toEqual(['root']);
      return out[0].held;
    };

    it('holds nothing while the lane has seven ready', () => {
      expect(heldOf(...readyRoots(7), approved())).toBeNull();
    });

    it('holds an unplanned, unranked task once the lane has eight ready', () => {
      expect(heldOf(...readyRoots(8), approved())).toBe(ENGINEERING_HELD);
    });

    it('holds a feature as it holds a task', () => {
      expect(heldOf(...readyRoots(8), approved({ issue_type: 'feature' }))).toBe(ENGINEERING_HELD);
    });

    it('names the lane and its full count in the reason', () => {
      const ready = readyRoots(9, { labels: ['spec:ready', 'office:product'] });
      expect(heldOf(...ready, approved({ labels: ['spec:approved', 'office:product'] })))
        .toBe('product lane has 9 ready (hold at 8)');
    });

    it.each<[string, Partial<Bead>]>([
      ['a P0 root', { priority: 0 }],
      ['a bug', { issue_type: 'bug' }],
      ['a route:fix root', { labels: ['spec:approved', 'office:engineering', 'route:fix'] }],
      ['a plan:N root', { labels: ['spec:approved', 'office:engineering', 'plan:3'] }],
      ['a rank:N root', { labels: ['spec:approved', 'office:engineering', 'rank:5'] }],
      ['a spec:decomposing root', { labels: ['spec:decomposing', 'office:engineering'] }],
    ])('never holds %s', (_kind, overrides) => {
      expect(heldOf(...readyRoots(8), approved(overrides))).toBeNull();
    });

    it.each(['plan:4', 'rank:9'])('holds a root whose only exemption is the malformed %s', label => {
      const root = approved({ labels: ['spec:approved', 'office:engineering', label] });
      expect(heldOf(...readyRoots(8), root)).toBe(ENGINEERING_HELD);
    });

    it('leaves a root that also carries spec:revise to the revise pass, not held', () => {
      const root = approved({ labels: ['spec:approved', 'spec:revise', 'office:engineering'] });
      expect(heldOf(...readyRoots(8), root)).toBeNull();
    });

    it('does not hold one lane for the count of another', () => {
      expect(heldOf(...readyRoots(8), approved({ labels: ['spec:approved', 'office:product'] }))).toBeNull();
    });

    it('counts ready route:fix roots', () => {
      const ready = readyRoots(8, { labels: ['spec:ready', 'office:engineering', 'route:fix'] });
      expect(heldOf(...ready, approved())).toBe(ENGINEERING_HELD);
    });

    it.each<[string, Partial<Bead>]>([
      ['closed ready roots', { status: 'closed' }],
      ['ready children', { parent: 'epic' }],
      ['ready roots with two office labels', { labels: ['spec:ready', 'office:engineering', 'office:product'] }],
    ])('does not count %s', (_kind, overrides) => {
      expect(heldOf(...readyRoots(8, overrides), approved())).toBeNull();
    });

    it('counts and holds a root with no office label as engineering', () => {
      expect(heldOf(...readyRoots(8, { labels: ['spec:ready'] }), approved())).toBe(ENGINEERING_HELD);
      expect(heldOf(...readyRoots(8), approved({ labels: ['spec:approved'] }))).toBe(ENGINEERING_HELD);
    });

    it('does not hold a root with two office labels', () => {
      const root = approved({ labels: ['spec:approved', 'office:engineering', 'office:product'] });
      expect(heldOf(...readyRoots(8), root)).toBeNull();
    });
  });
});

describe('selectRevise', () => {
  it('takes open spec:revise roots only', () => {
    const rows: Bead[] = [
      bead({ id: 'a', labels: ['spec:revise'] }),
      bead({ id: 'b', labels: ['spec:revise'], parent: 'a' }),
      bead({ id: 'c', labels: ['spec:drafted'] }),
      bead({ id: 'd', labels: ['spec:revise', 'needs-human'], priority: 0 }),
    ];
    const out = selectRevise(rows);
    expect(out.map(r => r.id)).toEqual(['d', 'a']);
    expect(out[0].needs_human).toBe(true);
  });

  it('takes a newer ranked root before an older unranked one of the same priority', () => {
    const out = selectRevise([
      bead({ id: 'old', labels: ['spec:revise'], created_at: '2026-09-01T00:00:00Z' }),
      bead({ id: 'ranked', labels: ['spec:revise', 'rank:1'], created_at: '2026-10-01T00:00:00Z' }),
    ]);
    expect(out.map(r => r.id)).toEqual(['ranked', 'old']);
  });
});

// =============================================================================
// Leaves
// =============================================================================

describe('unanalysedLeaves', () => {
  const rows: Bead[] = [
    bead({ id: 'root' }),
    bead({ id: 'root.1', parent: 'root' }),
    bead({ id: 'root.2', parent: 'root', notes: '## Implementation Context\n- files' }),
    bead({ id: 'root.3', parent: 'root', status: 'closed' }),
    bead({ id: 'root.4', parent: 'root', issue_type: 'decision', title: 'Decide: x' }),
    bead({ id: 'root.5', parent: 'root' }),
    bead({ id: 'root.5.1', parent: 'root.5' }),
    bead({ id: 'root.5.2', parent: 'root.5', notes: 'see implementation context later' }),
    bead({ id: 'other' }),
    bead({ id: 'other.1', parent: 'other' }),
  ];

  it('lists open non-decision leaves under the root at any depth without an Implementation Context heading', () => {
    expect(unanalysedLeaves(rows, 'root')).toEqual([
      { id: 'root.1', title: 'Title root.1' },
      { id: 'root.5.1', title: 'Title root.5.1' },
      { id: 'root.5.2', title: 'Title root.5.2' },
    ]);
  });

  it('returns nothing for a root with no children', () => {
    expect(unanalysedLeaves(rows, 'other.1')).toEqual([]);
  });
});

// =============================================================================
// Revise note, revision number, gate misses
// =============================================================================

describe('reviseNote', () => {
  it('returns empty when there is no Decisions block', () => {
    expect(reviseNote('## Advisory Review\n- ok')).toBe('');
    expect(reviseNote(undefined)).toBe('');
  });

  it('reads plain text appended after the last block items, skipping wrapped item lines', () => {
    const notes = [
      '## Decisions made for you',
      '- **Q:** a? — **A:** b — because',
      '  wrapped continuation',
      '',
      'Please tighten the scope to the widget only.',
      'Second line of the note.',
      '',
    ].join('\n');
    expect(reviseNote(notes)).toBe('Please tighten the scope to the widget only.\nSecond line of the note.');
  });

  it('skips a bare none block', () => {
    expect(reviseNote('## Decisions made for you\nnone\n\nDo it differently.')).toBe('Do it differently.');
    expect(reviseNote('## Decisions made for you\n- none')).toBe('');
  });

  it('cuts at the next heading, so a following Design ruling is not the note', () => {
    const notes = [
      '## Decisions made for you (revision 1)',
      '- **Q:** a? — **A:** refused — reason',
      'Note text.',
      '## Design ruling — slug (2026-11-01)',
      'ruling body',
    ].join('\n');
    expect(reviseNote(notes)).toBe('Note text.');
  });

  it('prefers a dated revision heading written after the last Decisions block', () => {
    const notes = [
      '## Decisions made for you (revision 1)',
      '- **Q:** a? — **A:** b — c',
      'stale plain note',
      "## Maintainer's revision (2026-11-02)",
      '',
      'Drop the admin page.',
      '',
      '## Design ruling — x (2026-11-02)',
      'settled',
    ].join('\n');
    expect(reviseNote(notes)).toBe('Drop the admin page.');
  });

  it('reads only after the last Decisions block', () => {
    const notes = [
      '## Decisions made for you',
      'old note',
      '## Advisory Review (revision 1)',
      '- a: APPROVE',
      '## Decisions made for you (revision 1)',
      'none',
    ].join('\n');
    expect(reviseNote(notes)).toBe('');
  });
});

describe('maintainerCheck', () => {
  const question = (reason: string, text = 'Which one?'): string =>
    `- **Q:** ${text} — **Recommended:** the first — **Because:** ${reason}`;
  const decisions = '\n## Decisions made for you\nnone';
  const body = ['pull requests: 1', 'needs: none'];
  /** A check with these lines and the Decisions block the contract puts after it. */
  const check = (...lines: string[]): string => ['## Maintainer check', ...lines, decisions].join('\n');
  const headed = (heading: string): string => [heading, ...body, decisions].join('\n');
  const clear = check(...body);
  /** A check that needs nothing, over a Decisions block of these lines. */
  const decided = (...lines: string[]): string =>
    ['## Maintainer check', ...body, '', '## Decisions made for you', ...lines].join('\n');
  const item = '- **Q:** a? — **A:** b — c';
  const clearWithItem = decided(item);
  const nothingNeeded = { pull_requests: '1', needs: [] };
  const revision = "## Maintainer's revision (2026-11-02)\n\nDrop the admin page.";

  it('parses needs: none as an empty list', () => {
    expect(maintainerCheck(clear)).toEqual(nothingNeeded);
  });

  it('parses more than 1 pull request', () => {
    expect(maintainerCheck(check('pull requests: more than 1', 'needs: none')))
      .toEqual({ pull_requests: 'more than 1', needs: [] });
  });

  it.each(['visible', 'sensitive', 'decision', 'unsure'])('parses a question with the reason %s', (reason) => {
    expect(maintainerCheck(check('pull requests: 1', question(reason)))).toEqual({
      pull_requests: '1',
      needs: [{ question: 'Which one?', recommended: 'the first', reason }],
    });
  });

  it('parses two questions in order and ignores blank lines', () => {
    const notes = check('', 'pull requests: 1', '', question('visible', 'A?'), '  ', question('unsure', 'B?'), '');
    expect(maintainerCheck(notes)?.needs.map(n => [n.question, n.reason])).toEqual([['A?', 'visible'], ['B?', 'unsure']]);
  });

  it('accepts a revision suffix on both headings', () => {
    expect(maintainerCheck([
      '## Maintainer check (revision 2)', ...body, '', '## Decisions made for you (revision 2)', 'none',
    ].join('\n'))).toEqual(nothingNeeded);
  });

  it('accepts item lines and blank lines in the Decisions block', () => {
    expect(maintainerCheck([
      '## Maintainer check', ...body, '## Decisions made for you', '',
      '- **Q:** a? — **A:** b — c', '', '- **Q:** d? — **A:** e — f', '', '',
    ].join('\n'))).toEqual(nothingNeeded);
  });

  it.each([
    ['undefined notes', undefined],
    ['no block', '## Advisory Review\n- ok'],
    ['an empty block', check('')],
    ['a missing first line', check('needs: none')],
    ['an unknown pull request count', check('pull requests: 2', 'needs: none')],
    ['text after the pull request count', check('pull requests: 1 or 2', 'needs: none')],
    ['text before the pull request count', check('about pull requests: 1', 'needs: none')],
    ['a first line with nothing after it', check('pull requests: 1')],
    ['an unknown reason', check('pull requests: 1', question('risky'))],
    ['a reason with text after it', check('pull requests: 1', question('visible, mostly'))],
    ['an empty question', check('pull requests: 1', question('visible', ''))],
    ['an empty recommendation', check('pull requests: 1', '- **Q:** Which one? — **Recommended:**  — **Because:** visible')],
    ['text before the question', check('pull requests: 1', `maybe ${question('visible')}`)],
    ['a valid question beside one with an unknown reason', check('pull requests: 1', question('visible'), question('risky'))],
    ['needs: none followed by a question', check(...body, question('visible'))],
    ['needs: none after a question', check('pull requests: 1', question('visible'), 'needs: none')],
    ['needs: none followed by prose', check(...body, 'but ask about the copy')],
    ['a question wrapped before its reason', check('pull requests: 1', '- **Q:** Which', '  one? — **Recommended:** the first — **Because:** visible')],
    ['a complete question followed by a continuation line', check('pull requests: 1', question('visible'), '  and more')],
    ['a sub-heading in the block', check(...body, '### But', 'ask about the copy')],
    ['a line starting with a pull request number', check(...body, '#1844 changes the copy too')],
  ])('is null for %s', (_name, notes) => {
    expect(maintainerCheck(notes)).toBeNull();
  });

  it.each([
    ['an office note', '## Note — office:engineering (2026-12-23)\n\nAsk about the copy.'],
    ['a design ruling', '## Design ruling — copy (2026-12-23)\nKeep it.'],
    ['an advisory review', '## Advisory Review\n- **privacy-advisor:** REQUEST CHANGES — logs an address'],
    ['another Decisions block', '## Decisions made for you (fix route)\n- **Q:** a? — **A:** stopped — b'],
    ['plain text', 'Ask about the copy.'],
    ['an indented line', '  Ask about the copy.'],
    ['a dated revision', revision],
    ['a sub-heading', '### Also'],
    ['a line starting with a pull request number', '#1844 changes the copy too'],
    ['a closing code fence', '```'],
    ['a closing comment', '-->'],
  ])('is null when the Decisions block is followed by %s', (_name, added) => {
    for (const base of [clear, clearWithItem]) {
      expect(maintainerCheck(base)).toEqual(nothingNeeded);
      expect(maintainerCheck(`${base}\n${added}`)).toBeNull();
      expect(maintainerCheck(`${base}\n\n${added}`)).toBeNull();
    }
  });

  it.each([
    ['none twice', ['none', 'none']],
    ['none before an item', ['none', item]],
    ['none after an item', [item, 'none']],
    ['a sentence that starts with none', ['none of this is settled']],
    ['a plain bullet after an item', [item, '- ask about the copy']],
    ['an indented line after an item', [item, '  ask about the copy']],
    ['an empty question marker after an item', [item, '- **Q:**']],
    ['text before the question marker after an item', [item, `see ${item}`]],
    ['a bad line between two items', [item, 'ask about the copy', item]],
    ['a question with no answer', ['- **Q:** a?']],
    ['a question with no answer after an item', [item, '- **Q:** should the copy change?']],
    ['a question with an empty answer', ['- **Q:** a? — **A:** ']],
    ['an answer with no question', ['- **Q:**  — **A:** b — c']],
    ['a refusal under needs: none', ['- **Q:** a? — **A:** refused — c']],
    ['a refusal after an item under needs: none', [item, '- **Q:** a? — **A:** refused — c']],
    ['a refusal before an item under needs: none', ['- **Q:** a? — **A:** refused — c', item]],
    ['a capitalised refusal under needs: none', ['- **Q:** a? — **A:** Refused — c']],
  ])('is null for a Decisions block with %s', (_name, lines) => {
    expect(maintainerCheck(decided(...lines))).toBeNull();
  });

  it('parses a refusal beside a question line', () => {
    expect(maintainerCheck([
      '## Maintainer check', 'pull requests: 1', question('sensitive'),
      '## Decisions made for you', '- **Q:** a? — **A:** refused — c',
    ].join('\n'))?.needs).toHaveLength(1);
  });

  it.each([
    ['## Maintainer check', '## Decisions made for you (revision 1)'],
    ['## Maintainer check (revision 1)', '## Decisions made for you'],
    ['## Maintainer check (revision 1)', '## Decisions made for you (revision 2)'],
    ['## Maintainer check', '## Decisions made for you (fix route)'],
    ['## Maintainer check', '### Decisions made for you'],
  ])('is null for "%s" over "%s"', (checkHeading, decisionsHeading) => {
    expect(maintainerCheck([checkHeading, ...body, '', decisionsHeading, 'none'].join('\n'))).toBeNull();
  });

  it.each([
    ['no Decisions block', ['## Maintainer check', ...body].join('\n')],
    ['an empty Decisions block', ['## Maintainer check', ...body, '## Decisions made for you'].join('\n')],
    ['a block between the check and the Decisions block', ['## Maintainer check', ...body, '## Revision notes', 'x', decisions].join('\n')],
    ['a near-miss Decisions heading', ['## Maintainer check', ...body, '## Decisions made for you to review', 'none'].join('\n')],
    ['a fenced block', `\`\`\`\n${clear}\n\`\`\``],
    ['a fence closed before the Decisions block', ['```', '## Maintainer check', ...body, '```', decisions].join('\n')],
    ['a commented block', `<!--\n${clear}\n-->`],
  ])('is null for %s', (_name, notes) => {
    expect(maintainerCheck(notes)).toBeNull();
  });

  it.each([
    '## Maintainer check (outdated)',
    '## Maintainer check-list for the reviewer',
    '## Maintainer check is NOT clear',
    '## Maintainer check (revision 2) (outdated)',
    '## Maintainer checks',
    '### Maintainer check',
  ])('is null under the heading "%s", alone or after a clear block', (heading) => {
    expect(maintainerCheck(headed(heading))).toBeNull();
    expect(maintainerCheck(`${clear}\n\n${headed(heading)}`)).toBeNull();
  });

  it('reads the last block', () => {
    expect(maintainerCheck(`${clear}\n\n${check('pull requests: more than 1', question('decision'))}`))
      .toMatchObject({ pull_requests: 'more than 1', needs: [{ reason: 'decision' }] });
  });

  it('is null when a malformed block follows a valid one', () => {
    expect(maintainerCheck(`${clear}\n\n${check('pull requests: 1')}`)).toBeNull();
  });

  it('is null when a dated revision follows two clear blocks, and parses a clear block after one', () => {
    expect(maintainerCheck([clear, clear, revision].join('\n\n'))).toBeNull();
    expect(maintainerCheck([clear, revision, clear].join('\n\n'))).toEqual(nothingNeeded);
  });

  it('is null after the outdated pair, and reviseNote still finds a plain-text note after it', () => {
    const pair = [
      clear,
      '',
      '## Maintainer check (outdated)',
      'outdated: the spec changed',
      '',
      '## Decisions made for you',
      '- **Q:** a? — **A:** b — c',
    ].join('\n');
    expect(maintainerCheck(pair)).toBeNull();
    const noted = `${pair}\n\nKeep the old wording.`;
    expect(maintainerCheck(noted)).toBeNull();
    expect(reviseNote(noted)).toBe('Keep the old wording.');
  });
});

describe('revisionNumber', () => {
  it('is 1 with no revision headings', () => {
    expect(revisionNumber('## Decisions made for you\nnone')).toBe(1);
  });

  it('counts only Decisions revision headings', () => {
    const notes = [
      '## Advisory Review (revision 1)',
      '## Decisions made for you (revision 1)',
      '### decisions made for you (Revision 2)',
      "## Maintainer's revision (2026-11-02)",
    ].join('\n');
    expect(revisionNumber(notes)).toBe(3);
  });
});

describe('gateMisses', () => {
  it('counts miss lines since the last decomposition-gate restart', () => {
    const notes = [
      '## Decomposition gate',
      '- gate not met 2026-10-01: a',
      '- gate not met 2026-10-02: b',
      '- gate not met 2026-10-03: c',
      '## Decisions made for you (decomposition gate)',
      '- **Q:** Finish? — **A:** stopped — c',
      '## Decomposition gate',
      '- gate not met 2026-10-10: d',
    ].join('\n');
    expect(gateMisses(notes)).toBe(1);
  });

  it('counts every miss when there was no restart', () => {
    expect(gateMisses('- gate not met 2026-10-01: a\n- gate not met 2026-10-02: b')).toBe(2);
    expect(gateMisses(undefined)).toBe(0);
  });
});

// =============================================================================
// inspect
// =============================================================================

describe('inspect', () => {
  it('summarises status, labels and the headings the passes route on', () => {
    const out = inspect(bead({
      id: 'r',
      labels: ['office:product', 'spec:decomposing', 'needs-human'],
      notes: '## Planned hierarchy\n| t |\n## Implementation Context\nx',
      description: 'd',
      design: '',
    }));
    expect(out).toEqual({
      id: 'r',
      status: 'open',
      labels: ['office:product', 'spec:decomposing', 'needs-human'],
      state_labels: ['spec:decomposing'],
      needs_human: true,
      fields: { description: true, design: false, acceptance: false },
      last_heading: '## Implementation Context',
      headings: {
        planned_hierarchy: true,
        implementation_context: true,
        bead_analysis: false,
        advisory_review: false,
        decisions: false,
      },
      maintainer_check: null,
    });
  });
});

describe('inspect maintainer_check', () => {
  const decisions = '\n\n## Decisions made for you\nnone';
  const clear = `## Maintainer check\npull requests: 1\nneeds: none${decisions}`;
  const asking = (reason: string): string =>
    `## Maintainer check\npull requests: 1\n- **Q:** a? — **Recommended:** b — **Because:** ${reason}${decisions}`;
  const checkOf = (notes: string, labels: string[]) => inspect(bead({ id: 'r', labels, notes })).maintainer_check;

  it('prints the parsed block', () => {
    expect(checkOf(clear, ['office:product'])).toEqual({ pull_requests: '1', needs: [] });
  });

  it('is null for a security root whose block has no sensitive line', () => {
    expect(checkOf(clear, ['security'])).toBeNull();
    expect(checkOf(asking('visible'), ['security'])).toBeNull();
  });

  it('prints the block of a security root that has a sensitive line', () => {
    expect(checkOf(asking('sensitive'), ['security'])).toEqual({
      pull_requests: '1',
      needs: [{ question: 'a?', recommended: 'b', reason: 'sensitive' }],
    });
  });
});

describe('inspect last_heading', () => {
  it('is null without headings and ignores prose', () => {
    expect(inspect(bead({ id: 'r', notes: 'no headings here\n- item' })).last_heading).toBeNull();
    expect(inspect(bead({ id: 'r' })).last_heading).toBeNull();
    expect(inspect(bead({ id: 'r', notes: '## A\nx\n## Decomposition gate\n- gate not met 2026-10-01: a' })).last_heading)
      .toBe('## Decomposition gate');
  });
});

// =============================================================================
// CLI wrappers
// =============================================================================

describe('bdSelect', () => {
  it('runs bd list --all --limit 0 --json and applies the named selection', () => {
    const calls: string[][] = [];
    const spawn = (_cmd: string, args: string[]) => {
      calls.push(args);
      return fakeSpawn(JSON.stringify([
        bead({ id: 'a', labels: ['spec:revise'] }),
        bead({ id: 'b', labels: ['office:product'] }),
      ]));
    };
    const out = bdSelect('revise', { spawnFn: spawn as never });
    expect(out.map(r => r.id)).toEqual(['a']);
    expect(calls[0]).toEqual(['list', '--all', '--limit', '0', '--json']);
  });

  it('throws when bd fails', () => {
    const spawn = () => fakeSpawn('', 'boom', 1);
    expect(() => bdSelect('drafting', { spawnFn: spawn as never })).toThrow(/bd list/);
  });
});

describe('bdNotTakenDrafting', () => {
  it('reads the whole store and reports what the drafting pass leaves', () => {
    const spawn = (_cmd: string, args: string[]) => {
      expect(args).toEqual(['list', '--all', '--limit', '0', '--json']);
      return fakeSpawn(JSON.stringify([bead({ id: 'a', labels: ['office:product'] })]));
    };
    expect(bdNotTakenDrafting({ spawnFn: spawn as never })).toEqual({ by_type: { task: 1 }, plan_labelled: [] });
  });
});

describe('bdInspect', () => {
  it('reads bd show <id> --json', () => {
    const spawn = (_cmd: string, args: string[]) => {
      expect(args).toEqual(['show', 'r', '--json']);
      return fakeSpawn(JSON.stringify([bead({ id: 'r', labels: ['spec:revise'] })]));
    };
    expect(bdInspect('r', { spawnFn: spawn as never }).state_labels).toEqual(['spec:revise']);
  });
});
