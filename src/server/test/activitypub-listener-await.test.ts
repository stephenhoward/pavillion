/**
 * Nothing running inside an ActivityPub limiter slot may await another
 * listener's promise: that listener may be queued behind the slot doing the
 * waiting, and the two would deadlock.
 *
 * This is the structural tripwire for that rule (see the `serialize()` JSDoc in
 * `src/server/activitypub/events/index.ts`). ActivityPub non-test code may use
 * `emitAfterTx` from the `emit-after-tx` module but nothing else from it
 * (`invokeListeners`, `DispatchTally`, `trackDispatch`), and may not call the
 * three `CalendarInterface` entry points that end in `DispatchTally.settled()`.
 *
 * Standard: `.agents/skills/backend-domain-events/domain-events.md`, section
 * "Exception: Bounded Wait for a Dispatch Count".
 *
 * The scan is textual: a new `CalendarInterface` method that waits on a tally
 * must be added to TALLY_WAITING_METHODS by hand.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

const REPO_ROOT = process.cwd();
const SCAN_ROOT = 'src/server/activitypub';
const STANDARD = '.agents/skills/backend-domain-events/domain-events.md';
const SECTION = 'Exception: Bounded Wait for a Dispatch Count';
const CALENDAR_INTERFACE = 'src/server/calendar/interface/index.ts';

const TALLY_WAITING_METHODS = ['syncImportSource', 'createImportSourceFromFile', 'createSyncService'];

/** `import … from '…emit-after-tx'` / `export … from`, clause may span lines. */
const FROM_CLAUSE = /^\s*(?:import|export)\s+(?:type\s+)?([^'";=()]*?)\bfrom\s*['"][^'"]*emit-after-tx(?:\.[jt]s)?['"]/gm;
const CALL_FORM = /(?<![\w$.'"-])(?:import|require)\s*\(\s*['"][^'"]*emit-after-tx(?:\.[jt]s)?['"]\s*\)/;
const MEMBER_CALL = new RegExp(`\\.(?:${TALLY_WAITING_METHODS.join('|')})\\b`);

/** True when the source can reach anything from emit-after-tx other than emitAfterTx. */
function reachesForbiddenExport(source: string): boolean {
  if (CALL_FORM.test(source)) {
    return true;
  }
  for (const match of source.matchAll(FROM_CLAUSE)) {
    const clause = match[1];
    if (clause.includes('*')) {
      return true;
    }
    const names = clause
      .replace(/[{}]/g, ' ')
      .split(',')
      .map((part) => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
      .filter((name) => name.length > 0);
    if (names.some((name) => name !== 'emitAfterTx')) {
      return true;
    }
  }
  return false;
}

function callsTallyWaitingMethod(source: string): boolean {
  return MEMBER_CALL.test(source);
}

function isTestFile(file: string): boolean {
  return file.includes('/test/') || file.endsWith('.test.ts');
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

describe('ActivityPub never awaits a listener promise', () => {
  it('detects forbidden emit-after-tx imports in every form', () => {
    // The module path is assembled so these fixtures do not read as real
    // imports to the textual scan in track-dispatch-callers.test.ts.
    const mod = '@/server/common/helper/emit-' + 'after-tx';
    const forbidden = [
      `import { invokeListeners } from '${mod}';`,
      `import { invokeListeners as x } from '${mod}';`,
      `import {\n  emitAfterTx,\n  type DispatchTally,\n} from '${mod}';`,
      `import * as tx from '${mod}';`,
      `export * from '${mod}';`,
      `const m = await import('${mod}');`,
    ];
    for (const form of forbidden) {
      expect(reachesForbiddenExport(form), form).toBe(true);
    }
    expect(reachesForbiddenExport(`import { emitAfterTx } from '${mod}';`)).toBe(false);
  });

  it('detects calls to CalendarInterface methods that wait on a dispatch tally', () => {
    expect(callsTallyWaitingMethod('await this.calendarInterface.syncImportSource(id);')).toBe(true);
    expect(callsTallyWaitingMethod('await calendarInterface.createImportSourceFromFile(f);')).toBe(true);
    expect(callsTallyWaitingMethod('const s = x.createSyncService();')).toBe(true);
    expect(callsTallyWaitingMethod('await this.calendarInterface.listImportSources(id);')).toBe(false);
  });

  it('has no offending non-test file under src/server/activitypub', () => {
    const offenders = sourceFiles(SCAN_ROOT)
      .filter((file) => !isTestFile(file))
      .filter((file) => {
        const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
        return reachesForbiddenExport(source) || callsTallyWaitingMethod(source);
      });

    expect(
      offenders,
      `ActivityPub code must not await a listener promise inside a limiter slot: ${offenders.join(', ')}. `
      + `Only emitAfterTx may be taken from emit-after-tx, and ${TALLY_WAITING_METHODS.join(', ')} must not be called. `
      + `See the serialize() doc in src/server/activitypub/events/index.ts and "${SECTION}" in ${STANDARD}.`,
    ).toEqual([]);
  });

  it('anchors the tally-waiting method names to CalendarInterface declarations', () => {
    const source = readFileSync(path.join(REPO_ROOT, CALENDAR_INTERFACE), 'utf8');
    for (const method of TALLY_WAITING_METHODS) {
      expect(source, method).toMatch(new RegExp(`^\\s*(?:async\\s+)?${method}\\s*\\(`, 'm'));
    }
  });
});
