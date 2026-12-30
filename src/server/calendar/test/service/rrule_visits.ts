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

/** Replaces rrule's iterator with one that yields `date` for as long as it is asked to. */
export function yieldWithoutEnd(sandbox: sinon.SinonSandbox, date: Date): void {
  sandbox.stub(prototype, '_iter').callsFake((result: IterResult) => {
    while (result.accept(date));
    return result.getValue();
  });
}
