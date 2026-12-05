import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';

import { CalendarEvent } from '@/common/model/events';
import CalendarInterface, { type UpcomingOccurrencesResult } from '@/server/calendar/interface';
import PublicCalendarInterface from '@/server/public/interface';

describe('PublicCalendarInterface', () => {
  let sandbox: sinon.SinonSandbox;
  let calendarInterface: CalendarInterface;
  let publicInterface: PublicCalendarInterface;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    calendarInterface = new CalendarInterface(new EventEmitter());
    publicInterface = new PublicCalendarInterface(new EventEmitter(), calendarInterface);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('listUpcomingOccurrences', () => {
    it('forwards its arguments to the calendar interface and returns its result unchanged', async () => {
      const event = new CalendarEvent('event-id', 'calendar-id');
      const afterDate = DateTime.fromISO('2026-12-04T12:00:00Z');
      const result: UpcomingOccurrencesResult = {
        occurrences: [
          { start: DateTime.fromISO('2026-12-05T18:00:00Z'), state: 'cancelled-shown', scheduleId: 'schedule-id' },
          { start: DateTime.fromISO('2026-12-12T18:00:00Z'), state: 'active', scheduleId: null },
        ],
        hasMore: true,
      };
      const stub = sandbox.stub(calendarInterface, 'listUpcomingOccurrences').resolves(result);

      const returned = await publicInterface.listUpcomingOccurrences(event, afterDate, 10);

      expect(stub.calledOnceWithExactly(event, afterDate, 10)).toBe(true);
      expect(returned).toBe(result);
    });
  });
});
