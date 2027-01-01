import rrule from 'rrule';
import type sinon from 'sinon';

/** The accumulator rrule hands to its iterator; `total` counts every date it visited. */
interface IterResult {
  total: number;
  accept(date: Date): boolean;
  getValue(): Date[];
}

type Iterate = (this: unknown, result: IterResult) => unknown;

/** Every rrule walk goes through this one method, whichever public call started it. */
const prototype = rrule.RRule.prototype as unknown as { _iter: Iterate };

/** Records how many dates each rrule call visits. The array fills as calls are made. */
export function spyOnRRuleVisits(sandbox: sinon.SinonSandbox): number[] {
  const visits: number[] = [];
  const original = prototype._iter;
  sandbox.stub(prototype, '_iter').callsFake(function (this: unknown, result: IterResult) {
    const value = original.call(this, result);
    visits.push(result.total);
    return value;
  });
  return visits;
}

/** Records the name of every option the walked rules were built with. The set fills as calls are made. */
export function spyOnRRuleOptions(sandbox: sinon.SinonSandbox): Set<string> {
  const names = new Set<string>();
  const original = prototype._iter;
  sandbox.stub(prototype, '_iter').callsFake(function (this: unknown, result: IterResult) {
    Object.keys((this as { origOptions: object }).origOptions).forEach(name => names.add(name));
    return original.call(this, result);
  });
  return names;
}

/** Far past any bound under test, so that a missing one fails rather than hangs. */
const YIELD_LIMIT = 1_000_000;

/** Replaces rrule's iterator with one that yields `date` for as long as it is asked to. */
export function yieldWithoutEnd(sandbox: sinon.SinonSandbox, date: Date): void {
  sandbox.stub(prototype, '_iter').callsFake((result: IterResult) => {
    for (let i = 0; i < YIELD_LIMIT; i++) {
      if (!result.accept(date)) return result.getValue();
    }
    throw new Error(`the walk was not stopped within ${YIELD_LIMIT} dates`);
  });
}
