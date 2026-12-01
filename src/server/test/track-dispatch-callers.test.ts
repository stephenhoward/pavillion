/**
 * `trackDispatch` has one sanctioned caller: the calendar domain's ICS import.
 *
 * The domain-events standard allows a bounded wait on listener dispatches in
 * exactly that shape, and says a second caller should prompt a DEC rather than
 * widen the exception. The helper lives in `common/`, so the import system
 * would let any domain take it; this test is what fails when one does.
 *
 * Standard: `.agents/skills/backend-domain-events/domain-events.md`, section
 * "Exception: Bounded Wait for a Dispatch Count".
 *
 * The scan is textual. A file is a caller when it imports or re-exports from
 * the `emit-after-tx` module and the clause names `trackDispatch`, uses a
 * namespace or `export *` form (which can reach it), or loads the module with a
 * dynamic `import()` / `require()`. Aliases and multi-line lists are covered.
 * The ICS import directory, the helper itself and the helper's own test are
 * allowed.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

const REPO_ROOT = process.cwd();
const SCAN_ROOT = 'src/server';
const STANDARD = '.agents/skills/backend-domain-events/domain-events.md';
const SECTION = 'Exception: Bounded Wait for a Dispatch Count';

const ALLOWED_DIRECTORY = 'src/server/calendar/service/import/';
const ALLOWED_FILES = new Set([
  'src/server/common/helper/emit-after-tx.ts',
  'src/server/common/test/helper/emit-after-tx.test.ts',
  'src/server/test/track-dispatch-callers.test.ts',
]);

/** `import … from '…emit-after-tx'` / `export … from`, clause may span lines. */
const FROM_CLAUSE = /^\s*(?:import|export)\s+(?:type\s+)?([^'";=()]*?)\bfrom\s*['"][^'"]*emit-after-tx(?:\.[jt]s)?['"]/gm;
const CALL_FORM = /(?<![\w$.'"-])(?:import|require)\s*\(\s*['"][^'"]*emit-after-tx(?:\.[jt]s)?['"]\s*\)/;

function reachesTrackDispatch(source: string): boolean {
  if (CALL_FORM.test(source)) {
    return true;
  }
  for (const match of source.matchAll(FROM_CLAUSE)) {
    const clause = match[1];
    if (/\btrackDispatch\b/.test(clause) || clause.includes('*')) {
      return true;
    }
  }
  return false;
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true })) {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') {
        files.push(...sourceFiles(relative));
      }
    }
    else if (/\.(ts|js)$/.test(entry.name)) {
      files.push(relative);
    }
  }
  return files;
}

describe('trackDispatch callers', () => {
  it('detects named, aliased, multi-line, namespace and dynamic forms', () => {
    const forms = [
      `import { trackDispatch } from '@/server/common/helper/emit-after-tx';`,
      `import { trackDispatch as track } from '../helper/emit-after-tx';`,
      `import {\n  type DispatchTally,\n  trackDispatch,\n} from '@/server/common/helper/emit-after-tx';`,
      `import * as tx from '@/server/common/helper/emit-after-tx';`,
      `export * from '@/server/common/helper/emit-after-tx';`,
      `const m = await import('@/server/common/helper/emit-after-tx');`,
    ];
    for (const form of forms) {
      expect(reachesTrackDispatch(form), form).toBe(true);
    }
    expect(reachesTrackDispatch(`import { emitAfterTx } from '@/server/common/helper/emit-after-tx';`)).toBe(false);
  });

  it('is imported only by the ICS import', () => {
    const offenders = sourceFiles(SCAN_ROOT)
      .filter((file) => !file.startsWith(ALLOWED_DIRECTORY) && !ALLOWED_FILES.has(file))
      .filter((file) => reachesTrackDispatch(readFileSync(path.join(REPO_ROOT, file), 'utf8')));

    expect(
      offenders,
      `trackDispatch is imported outside ${ALLOWED_DIRECTORY}: ${offenders.join(', ')}. `
      + `It is the domain-events standard's one bounded-wait exception; a second caller should prompt a DEC `
      + `rather than widen it. See "${SECTION}" in ${STANDARD}.`,
    ).toEqual([]);
  });
});
