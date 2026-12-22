/**
 * Logic behind .agents/tools/clear-backlog.ts: find spec-tree beads that may
 * already plan a candidate's work. The results are leads for the caller to
 * read, not verdicts.
 */

import { execFileSync } from 'node:child_process';

/** A term found in more trees than this says nothing about duplication. */
const MAX_TREES_PER_TERM = 3;
/** Distinct matched terms a bead needs to count as a hit. */
const MIN_TERMS = 2;
/** Hits printed per candidate. */
const MAX_HITS = 5;

const BACKTICKED = /`([^`\n]+)`/g;
const IDENTIFIER = /^[A-Za-z_$][\w$.]*$/;
const MIN_IDENTIFIER_LENGTH = 6;
const FILE_PATH = /(?:[\w.@-]+\/)+[\w.-]+\.[A-Za-z]{1,5}\b/g;

export interface Bead {
  id: string;
  title?: string;
  description?: string;
  design?: string;
  notes?: string;
  acceptance_criteria?: string;
  status?: string;
  labels?: string[];
  parent?: string;
}

export interface Hit {
  id: string;
  title: string;
  status: string;
  label: string;
  labelOn: string;
  terms: string[];
}

export interface CandidateOverlap {
  id: string;
  terms: string[];
  commonTerms: string[];
  totalHits: number;
  hits: Hit[];
}

export interface SpecOverlaps {
  specTreeBeads: number;
  candidates: CandidateOverlap[];
}

export type BdExec = (args: string[]) => string;

const bd: BdExec = args => execFileSync('bd', args, { encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 });

export function readAllBeads(exec: BdExec = bd): Bead[] {
  return JSON.parse(exec(['list', '--all', '--limit', '0', '--json', '--no-pager'])) as Bead[];
}

/** Backticked symbols and file paths from the fields that describe the work. */
export function extractTerms(bead: Bead): string[] {
  const text = [bead.title, bead.description, bead.design].filter(Boolean).join('\n');
  const symbols = [...text.matchAll(BACKTICKED)]
    .map(match => match[1].trim().replace(/\(\)$/, ''))
    .filter(span => span.length >= MIN_IDENTIFIER_LENGTH && IDENTIFIER.test(span));
  return [...new Set([...symbols, ...(text.match(FILE_PATH) ?? [])])];
}

/** The bead followed by its ancestors, nearest first. */
function lineage(bead: Bead, byId: Map<string, Bead>): Bead[] {
  const chain: Bead[] = [];
  const seen = new Set<string>();
  let current: Bead | undefined = bead;
  while (current && !seen.has(current.id)) {
    chain.push(current);
    seen.add(current.id);
    current = current.parent ? byId.get(current.parent) : undefined;
  }
  return chain;
}

function rootId(bead: Bead, byId: Map<string, Bead>): string {
  const chain = lineage(bead, byId);
  return chain[chain.length - 1].id;
}

/** The nearest `spec:*` label on the bead or an ancestor. */
function specLabel(bead: Bead, byId: Map<string, Bead>): { label: string; labelOn: string } | undefined {
  for (const node of lineage(bead, byId)) {
    const label = node.labels?.find(l => l.startsWith('spec:'));
    if (label) return { label, labelOn: node.id };
  }
  return undefined;
}

export function findSpecOverlaps(beads: Bead[], candidateIds: string[]): SpecOverlaps {
  const byId = new Map(beads.map(b => [b.id, b]));
  const searched = beads.flatMap((bead) => {
    const spec = bead.status === 'closed' ? undefined : specLabel(bead, byId);
    if (!spec) return [];
    const text = [bead.title, bead.description, bead.design, bead.notes, bead.acceptance_criteria]
      .filter(Boolean)
      .join('\n');
    return [{ bead, spec, text, root: rootId(bead, byId) }];
  });

  const candidates = candidateIds.map((id): CandidateOverlap => {
    const candidate = byId.get(id);
    if (!candidate) throw new Error(`no such bead: ${id}`);

    const ownRoot = rootId(candidate, byId);
    const others = searched.filter(s => s.root !== ownRoot);
    const terms = extractTerms(candidate);
    const commonTerms = terms.filter(term =>
      new Set(others.filter(s => s.text.includes(term)).map(s => s.root)).size > MAX_TREES_PER_TERM);
    const counted = terms.filter(term => !commonTerms.includes(term));

    const hits = others.flatMap(({ bead, spec, text }): Hit[] => {
      const found = counted.filter(term => text.includes(term));
      const distinct = found.filter(term => !found.some(other => other !== term && other.includes(term)));
      if (distinct.length < MIN_TERMS) return [];
      return [{
        id: bead.id,
        title: bead.title ?? '',
        status: bead.status ?? '',
        ...spec,
        terms: distinct.sort(),
      }];
    });
    hits.sort((a, b) => b.terms.length - a.terms.length || a.id.localeCompare(b.id));

    return { id, terms, commonTerms, totalHits: hits.length, hits: hits.slice(0, MAX_HITS) };
  });

  return { specTreeBeads: searched.length, candidates };
}
