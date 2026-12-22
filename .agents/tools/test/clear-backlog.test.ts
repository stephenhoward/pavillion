/**
 * Unit tests for .agents/tools/lib/clear-backlog.ts
 *
 * Fixtures are literal beads; `bd` is never run.
 */

import { describe, it, expect } from 'vitest';
import { extractTerms, findSpecOverlaps, readAllBeads, type Bead } from '../lib/clear-backlog.js';

const FILE = 'src/server/widgets/service/gadget.ts';
const SYMBOL = 'resetGadget';
const TEXT = `Fix \`${SYMBOL}\` in ${FILE}.`;

function bead(id: string, extra: Partial<Bead> = {}): Bead {
  return { id, title: id, status: 'open', ...extra };
}

/** A parentless bead labelled into the spec pipeline, mentioning both terms. */
function planned(id: string, extra: Partial<Bead> = {}): Bead {
  return bead(id, { labels: ['spec:ready'], description: TEXT, ...extra });
}

const candidate = bead('xx-cand', { description: TEXT });

function overlapsFor(beads: Bead[], subject: Bead = candidate) {
  return findSpecOverlaps([subject, ...beads], [subject.id]).candidates[0];
}

function hitIds(beads: Bead[]): string[] {
  return overlapsFor(beads).hits.map(h => h.id);
}

describe('extractTerms', () => {
  it('keeps backticked identifiers and paths, without (), line suffixes or duplicates', () => {
    const terms = extractTerms(bead('xx-a', {
      title: 'Harden `resetGadget()`',
      description: '`resetGadget` and `Gadget.prototype.spin` but not `short` or `two words here`. '
        + 'See src/server/widgets/service/gadget.ts:646 and `src/server/widgets/service/gadget.ts`.',
      design: 'Also `GadgetError`.',
      notes: '`ignoredFromNotes` src/ignored/from_notes.ts',
    }));

    expect(terms.sort()).toEqual([
      'Gadget.prototype.spin',
      'GadgetError',
      'resetGadget',
      'src/server/widgets/service/gadget.ts',
    ]);
  });
});

describe('findSpecOverlaps', () => {
  it('returns a leaf whose only spec label sits on its grandparent', () => {
    const hits = overlapsFor([
      bead('xx-root', { labels: ['office:x', 'spec:ready'] }),
      bead('xx-root.1', { parent: 'xx-root' }),
      bead('xx-root.1.1', { parent: 'xx-root.1', description: TEXT }),
    ]).hits;

    expect(hits).toEqual([{
      id: 'xx-root.1.1',
      title: 'xx-root.1.1',
      status: 'open',
      label: 'spec:ready',
      labelOn: 'xx-root',
      terms: [SYMBOL, FILE].sort(),
    }]);
  });

  it('searches every status except closed', () => {
    expect(hitIds([
      planned('xx-closed', { status: 'closed' }),
      planned('xx-doing', { status: 'in_progress' }),
      planned('xx-later', { status: 'deferred' }),
    ])).toEqual(['xx-doing', 'xx-later']);
  });

  it('ignores beads outside any spec tree', () => {
    expect(hitIds([bead('xx-loose', { description: TEXT, labels: ['office:x'] })])).toEqual([]);
  });

  it('needs two distinct terms', () => {
    expect(hitIds([planned('xx-one', { description: `Only ${SYMBOL} here.` })])).toEqual([]);
  });

  it('does not count a basename separately from the full path of the same file', () => {
    const subject = bead('xx-cand', { description: `\`gadget.ts\` at ${FILE}` });
    const result = overlapsFor([planned('xx-one', { description: `See ${FILE}.` })], subject);

    expect(result.terms.sort()).toEqual(['gadget.ts', FILE]);
    expect(result.hits).toEqual([]);
  });

  it('reports a term found in more than three trees as common and does not count it', () => {
    const others = ['xx-a', 'xx-b', 'xx-c'].map(id => planned(id, { description: `${SYMBOL} only` }));
    const result = overlapsFor([...others, planned('xx-d')]);

    expect(result.commonTerms).toEqual([SYMBOL]);
    expect(result.hits).toEqual([]);
  });

  it('counts trees rather than beads when judging a term common', () => {
    const leaves = [1, 2, 3, 4].map(n => bead(`xx-root.${n}`, { parent: 'xx-root', description: TEXT }));
    const result = overlapsFor([bead('xx-root', { labels: ['spec:ready'] }), ...leaves]);

    expect(result.commonTerms).toEqual([]);
    expect(result.totalHits).toBe(4);
  });

  it.each(['notes', 'design', 'acceptance_criteria'] as const)('matches terms found in %s', (field) => {
    expect(hitIds([planned('xx-one', { description: '', [field]: TEXT })])).toEqual(['xx-one']);
  });

  it('returns the five hits with the most terms and the uncut total', () => {
    const subject = bead('xx-cand', { description: `${TEXT} Throws \`GadgetError\`.` });
    const beads = [
      bead('xx-root', { labels: ['spec:ready'] }),
      ...[1, 2, 3, 4, 5].map(n => bead(`xx-root.${n}`, { parent: 'xx-root', description: TEXT })),
      bead('xx-root.6', { parent: 'xx-root', description: `${TEXT} GadgetError` }),
    ];
    const result = overlapsFor(beads, subject);

    expect(result.totalHits).toBe(6);
    expect(result.hits.map(h => h.id)).toEqual(['xx-root.6', 'xx-root.1', 'xx-root.2', 'xx-root.3', 'xx-root.4']);
  });

  it('excludes beads under the candidate\'s own root', () => {
    const subject = bead('xx-root.1', { parent: 'xx-root', description: TEXT });

    expect(overlapsFor([
      planned('xx-root'),
      bead('xx-root.2', { parent: 'xx-root', description: TEXT }),
    ], subject).hits).toEqual([]);
  });

  it('counts the non-closed spec-tree beads', () => {
    const result = findSpecOverlaps([candidate, planned('xx-a'), planned('xx-b', { status: 'closed' })], ['xx-cand']);

    expect(result.specTreeBeads).toBe(1);
  });

  it('throws on a candidate id that is not in the list', () => {
    expect(() => findSpecOverlaps([candidate], ['xx-typo'])).toThrow('xx-typo');
  });
});

describe('readAllBeads', () => {
  it('lists every bead with a single bd call', () => {
    const calls: string[][] = [];
    const beads = readAllBeads((args) => {
      calls.push(args);
      return JSON.stringify([candidate]);
    });

    expect(beads).toEqual([candidate]);
    expect(calls).toEqual([['list', '--all', '--limit', '0', '--json', '--no-pager']]);
  });
});
