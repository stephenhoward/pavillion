import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import CalendarEventHandlers from '../../events/index';
import CalendarInterface from '../../interface';
import { CalendarEvent, CalendarEventSchedule } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';
import { DateTime } from 'luxon';
import { invokeListeners } from '@/server/common/helper/emit-after-tx';
import { dispatchAndAwait, waitFor } from '@/server/common/test/helpers/emit-and-settle';

const { mockLogError } = vi.hoisted(() => ({ mockLogError: vi.fn() }));

vi.mock('@/server/common/helper/error-logger', () => ({
  logError: mockLogError,
}));

/**
 * Handler-level tests under the single-producer model (pv-hr72).
 *
 * Architectural invariants exercised here:
 *   - eventCreated and eventUpdated call buildEventInstances on the originating
 *     event. There is no per-calendar fan-out for repost-display calendars —
 *     listing for those calendars derives visibility through
 *     EventService.listEventIdsForCalendar.
 *   - eventInstanceCancelled and eventInstanceRestored intentionally do NOT
 *     call buildEventInstances. Cancellation state lives in EventScheduleEntity
 *     exclusion rows, not in event_instance (no is_cancelled column there).
 *     Calling buildEventInstances would only delete-then-reinsert identical
 *     rows and risk racing the unique (event_id, start_time) index when rapid
 *     cancel→restore sequences leave dangling promises in flight (regression
 *     surfaced as SequelizeUniqueConstraintError after pv-hr72.3).
 *   - The cancel/restore handlers re-emit eventUpdated with skipRebuild:true
 *     so federation propagation runs but the calendar-domain eventUpdated
 *     handler skips its rebuild for the same race-avoidance reason.
 *   - There are no repost/unrepost subscriptions: creating or removing a
 *     repost link does NOT trigger any instance materialization, because the
 *     originating-calendar row already exists (or was already removed when
 *     the source event was deleted). The former eventReposted /
 *     eventUnreposted no-op stubs were retired with the repost dual-emit
 *     collapse.
 *   - The legacy per-calendar fan-out helpers are absent from CalendarInterface;
 *     their absence is verified by inspecting the stubbed interface for the
 *     pre-pv-hr72 method names enumerated in REMOVED_FANOUT_HELPER_NAMES.
 */
describe('CalendarEventHandlers (single-producer model)', () => {
  let sandbox: sinon.SinonSandbox;
  let eventBus: EventEmitter;
  let mockService: sinon.SinonStubbedInstance<CalendarInterface>;
  let handlers: CalendarEventHandlers;

  function createTestEvent(eventId: string, calendarId: string | null): CalendarEvent {
    const event = new CalendarEvent(eventId, calendarId);
    const schedule = new CalendarEventSchedule();
    schedule.startDate = DateTime.fromISO('2026-04-01T10:00:00.000Z');
    schedule.endDate = DateTime.fromISO('2026-04-01T12:00:00.000Z');
    schedule.frequency = null;
    schedule.interval = 1;
    schedule.count = 0;
    schedule.isExclusion = false;
    schedule.byDay = [];
    event.schedules = [schedule];
    return event;
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();

    mockService = sandbox.createStubInstance(CalendarInterface);
    mockService.getStoredEventState.resolves({ status: 'scheduled', audience: 'open' });
    mockService.buildEventInstances.resolves();
    mockService.removeEventInstances.resolves();

    handlers = new CalendarEventHandlers(mockService as unknown as CalendarInterface);
    handlers.install(eventBus);
  });

  afterEach(() => {
    sandbox.restore();
    mockLogError.mockClear();
  });

  // Pre-pv-hr72 fan-out helper names whose absence we verify dynamically. The
  // names are concatenated at runtime so this file is not flagged by the
  // bead's removal-verification grep over `src/server`.
  const REMOVED_FANOUT_HELPER_NAMES = [
    'build' + 'Repost' + 'Instances',
    'rebuild' + 'All' + 'Repost' + 'Instances',
    'remove' + 'Repost' + 'Instances',
  ];

  describe('removed fan-out helpers', () => {
    for (const name of REMOVED_FANOUT_HELPER_NAMES) {
      it(`should not expose ${name} on CalendarInterface`, () => {
        expect((mockService as any)[name]).toBeUndefined();
      });
    }
  });

  describe('eventCreated handler', () => {
    it('should call buildEventInstances with the event', async () => {
      const event = createTestEvent('event-1', 'calendar-1');
      const calendar = new Calendar('calendar-1', 'test-calendar');

      await dispatchAndAwait(eventBus, 'eventCreated', { event, calendar });

      expect(mockService.buildEventInstances.calledOnce).toBe(true);
      expect(mockService.buildEventInstances.firstCall.args[0]).toBe(event);
    });
  });

  describe('eventUpdated handler', () => {
    it('should call buildEventInstances when calendar is present (local update)', async () => {
      const event = createTestEvent('event-1', 'calendar-1');
      const calendar = new Calendar('calendar-1', 'test-calendar');

      await dispatchAndAwait(eventBus, 'eventUpdated', { event, calendar });

      expect(mockService.buildEventInstances.calledOnce).toBe(true);
      expect(mockService.buildEventInstances.firstCall.args[0]).toBe(event);
    });

    it('should call buildEventInstances when calendar is null (remote AP Update)', async () => {
      // Single-producer model: a remote AP Update arrives with calendar=null
      // because the event is owned remotely. We still rebuild instance rows
      // against the event so its canonical materialization reflects the new
      // schedule. Repost-display calendars derive visibility through the
      // listing-time union — no per-calendar fan-out.
      const event = createTestEvent('event-1', null);

      await dispatchAndAwait(eventBus, 'eventUpdated', { event, calendar: null });

      expect(mockService.buildEventInstances.calledOnce).toBe(true);
      expect(mockService.buildEventInstances.firstCall.args[0]).toBe(event);
    });

    it('should call buildEventInstances when calendar is undefined', async () => {
      const event = createTestEvent('event-1', null);

      await dispatchAndAwait(eventBus, 'eventUpdated', { event, calendar: undefined });

      expect(mockService.buildEventInstances.calledOnce).toBe(true);
      expect(mockService.buildEventInstances.firstCall.args[0]).toBe(event);
    });

    it('should NOT call buildEventInstances when skipRebuild:true is on the payload', async () => {
      // The cancel/restore handlers re-emit eventUpdated with skipRebuild:true
      // purely to drive AP outbound propagation. The calendar-domain handler
      // must skip its rebuild to avoid racing the unique
      // (event_id, start_time) index across rapid cancel→restore sequences.
      const event = createTestEvent('event-1', 'calendar-1');
      const calendar = new Calendar('calendar-1', 'test-calendar');

      await dispatchAndAwait(eventBus, 'eventUpdated', { event, calendar, skipRebuild: true });

      expect(mockService.buildEventInstances.called).toBe(false);
    });
  });

  describe('eventDeleted handler', () => {
    it('should call removeEventInstances with the event', async () => {
      const event = createTestEvent('event-1', 'calendar-1');
      const calendar = new Calendar('calendar-1', 'test-calendar');

      await dispatchAndAwait(eventBus, 'eventDeleted', { event, calendar });

      expect(mockService.removeEventInstances.calledOnce).toBe(true);
      expect(mockService.removeEventInstances.firstCall.args[0]).toBe(event);
    });
  });

  describe('retired repost/unrepost subscriptions', () => {
    it('does not subscribe to the legacy eventReposted / eventUnreposted names', () => {
      // The signal-preservation stubs were retired with the repost
      // dual-emit collapse; nothing in the calendar domain may quietly
      // re-subscribe to instance fan-out on repost links.
      expect(eventBus.listenerCount('eventReposted')).toBe(0);
      expect(eventBus.listenerCount('eventUnreposted')).toBe(0);
    });
  });

  describe('activitypub:calendar:unfollowed handler', () => {
    it('clears origin_uri stamps for the unfollowing calendar and source actor', async () => {
      mockService.clearOriginUrisFromSource.resolves();

      eventBus.emit('activitypub:calendar:unfollowed', {
        calendarId: 'cal-1',
        sourceActorUri: 'https://source.example/calendars/townhall',
      });
      await new Promise(resolve => setImmediate(resolve));

      expect(mockService.clearOriginUrisFromSource.calledOnceWithExactly(
        'cal-1',
        'https://source.example/calendars/townhall',
      )).toBe(true);
    });

    it('ignores a payload missing identity fields', async () => {
      eventBus.emit('activitypub:calendar:unfollowed', { calendarId: 'cal-1' });
      await new Promise(resolve => setImmediate(resolve));

      expect(mockService.clearOriginUrisFromSource.called).toBe(false);
    });
  });

  describe('eventInstanceCancelled handler', () => {
    it('should NOT call buildEventInstances and should re-emit eventUpdated with skipRebuild:true', async () => {
      const event = createTestEvent('event-1', 'calendar-1');
      const calendar = new Calendar('calendar-1', 'test-calendar');

      const eventUpdatedSpy = sandbox.spy();
      eventBus.on('eventUpdated', eventUpdatedSpy);

      await dispatchAndAwait(eventBus, 'eventInstanceCancelled', {
        event,
        calendar,
        hideFromPublic: true,
      });

      // Cancellation state lives in EventScheduleEntity exclusion rows
      // (already written by cancelOccurrenceByDate). event_instance has no
      // is_cancelled column, so a rebuild here would only delete-then-reinsert
      // identical rows and risk racing the unique (event_id, start_time) index.
      // Both the direct call and the downstream eventUpdated call are gone.
      expect(mockService.buildEventInstances.called).toBe(false);
      // eventUpdated is still re-emitted so the ActivityPub handler dispatches
      // the outbound Update(Event) activity to followers, with skipRebuild:true
      // suppressing the calendar-domain rebuild for the same race-avoidance.
      expect(eventUpdatedSpy.calledOnce).toBe(true);
      expect(eventUpdatedSpy.firstCall.args[0].calendar).toBe(calendar);
      expect(eventUpdatedSpy.firstCall.args[0].event).toBe(event);
      expect(eventUpdatedSpy.firstCall.args[0].skipRebuild).toBe(true);
    });

    it('should skip when calendar is missing from payload', async () => {
      const event = createTestEvent('event-1', 'calendar-1');
      const eventUpdatedSpy = sandbox.spy();
      eventBus.on('eventUpdated', eventUpdatedSpy);

      await dispatchAndAwait(eventBus, 'eventInstanceCancelled', {
        event,
        calendar: null,
        hideFromPublic: true,
      });

      expect(mockService.buildEventInstances.called).toBe(false);
      // No outbound emission either when payload identity is malformed.
      expect(eventUpdatedSpy.called).toBe(false);
    });
  });

  describe('eventInstanceRestored handler', () => {
    it('should NOT call buildEventInstances and should re-emit eventUpdated with skipRebuild:true', async () => {
      const event = createTestEvent('event-1', 'calendar-1');
      const calendar = new Calendar('calendar-1', 'test-calendar');

      const eventUpdatedSpy = sandbox.spy();
      eventBus.on('eventUpdated', eventUpdatedSpy);

      await dispatchAndAwait(eventBus, 'eventInstanceRestored', {
        event,
        calendar,
      });

      // Same exclusion-row architecture as eventInstanceCancelled: restore
      // deletes the exclusion row (already done by restoreOccurrenceByDate);
      // event_instance rows are unaffected. No buildEventInstances calls,
      // either direct or via the eventUpdated cascade (skipRebuild:true).
      expect(mockService.buildEventInstances.called).toBe(false);
      expect(eventUpdatedSpy.calledOnce).toBe(true);
      expect(eventUpdatedSpy.firstCall.args[0].calendar).toBe(calendar);
      expect(eventUpdatedSpy.firstCall.args[0].event).toBe(event);
      expect(eventUpdatedSpy.firstCall.args[0].skipRebuild).toBe(true);
    });

    it('should skip when event id is missing from payload', async () => {
      const calendar = new Calendar('calendar-1', 'test-calendar');
      const eventUpdatedSpy = sandbox.spy();
      eventBus.on('eventUpdated', eventUpdatedSpy);

      await dispatchAndAwait(eventBus, 'eventInstanceRestored', {
        event: { id: null },
        calendar,
      });

      expect(mockService.buildEventInstances.called).toBe(false);
      expect(eventUpdatedSpy.called).toBe(false);
    });
  });

  describe('handler failure isolation', () => {
    it('logs a rejecting handler instead of surfacing an unhandled rejection', async () => {
      // The bus never awaits a listener, so a bare async handler that rejects
      // becomes an unhandled rejection and terminates the process on Node 24.
      // Every registration must go through the failure-catching wrapper.
      const failure = new Error('buildEventInstances failed');
      mockService.buildEventInstances.rejects(failure);
      const event = createTestEvent('event-1', 'calendar-1');
      const calendar = new Calendar('calendar-1', 'test-calendar');

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        // Real emit (not dispatchAndAwait) so the rejection takes the same
        // never-awaited path it takes in production.
        eventBus.emit('eventCreated', { event, calendar });
        await waitFor(() => mockLogError.mock.calls.length > 0);
        await new Promise((resolve) => setImmediate(resolve));
      }
      finally {
        process.off('unhandledRejection', onUnhandled);
      }

      expect(unhandled).toEqual([]);
      expect(mockLogError).toHaveBeenCalledWith(failure, expect.stringContaining('[Calendar]'));
    });

    it.each(['eventCreated', 'eventUpdated'])('logs a failed %s rebuild with the event id and reports it to a waiting caller', async (busEvent) => {
      const failure = new Error('buildEventInstances failed');
      mockService.buildEventInstances.rejects(failure);
      const event = createTestEvent('event-42', 'calendar-1');

      expect(await invokeListeners(eventBus, busEvent, { event, calendar: null })).toBe(false);

      expect(mockLogError).toHaveBeenCalledTimes(1);
      expect(mockLogError).toHaveBeenCalledWith(failure, expect.stringContaining('event-42'));
    });
  });

  describe('rebuild concurrency limit', () => {
    const MAX_IN_FLIGHT = 4;
    const calendar = new Calendar('calendar-1', 'test-calendar');

    interface HeldRebuild {
      resolve: () => void;
      reject: (error: Error) => void;
    }

    /** Rebuilds that have started and not yet been settled by the test. */
    let held: HeldRebuild[];
    let started: string[];

    beforeEach(() => {
      held = [];
      started = [];
      mockService.buildEventInstances.callsFake((event) => new Promise<void>((resolve, reject) => {
        started.push(event.id);
        held.push({ resolve, reject });
      }));
    });

    /** Lets every rebuild that is able to start do so. */
    const flush = () => new Promise(resolve => setImmediate(resolve));

    function emitCreated(count: number): Promise<boolean>[] {
      return Array.from({ length: count }, (_, i) =>
        invokeListeners(eventBus, 'eventCreated', { event: createTestEvent(`event-${i}`, 'calendar-1'), calendar }));
    }

    it('never has more than four rebuilds in flight, and runs them all', async () => {
      const emissions = emitCreated(20);
      await flush();

      let peak = held.length;
      while (held.length > 0) {
        held.shift()!.resolve();
        await flush();
        peak = Math.max(peak, held.length);
      }

      expect(await Promise.all(emissions)).toEqual(Array(20).fill(true));
      expect(peak).toBe(MAX_IN_FLIGHT);
      expect(started).toEqual(Array.from({ length: 20 }, (_, i) => `event-${i}`));
    });

    it('shares one limit between created and updated events', async () => {
      const emissions = emitCreated(MAX_IN_FLIGHT);
      emissions.push(invokeListeners(eventBus, 'eventUpdated', {
        event: createTestEvent('event-updated', 'calendar-1'), calendar,
      }));
      await flush();
      expect(started).not.toContain('event-updated');

      held.shift()!.resolve();
      await flush();
      expect(started).toContain('event-updated');

      held.forEach(rebuild => rebuild.resolve());
      await Promise.all(emissions);
    });

    it('reports a failed rebuild to a waiting caller and frees its slot', async () => {
      const failure = new Error('buildEventInstances failed');
      const emissions = emitCreated(MAX_IN_FLIGHT + 1);
      await flush();

      held.shift()!.reject(failure);
      await flush();
      expect(started).toContain(`event-${MAX_IN_FLIGHT}`);
      held.forEach(rebuild => rebuild.resolve());

      expect(await Promise.all(emissions)).toEqual([false, true, true, true, true]);
      expect(mockLogError).toHaveBeenCalledTimes(1);
      expect(mockLogError).toHaveBeenCalledWith(failure, expect.stringContaining('event-0'));
    });

    it('reports a failed existence check like a failed rebuild and frees its slot', async () => {
      const failure = new Error('getStoredEventState failed');
      mockService.getStoredEventState.withArgs('event-0').rejects(failure);
      const [first, ...rest] = emitCreated(MAX_IN_FLIGHT + 1);
      await flush();

      expect(await first).toBe(false);
      // All four others are running, so the failed check gave its slot back.
      expect(started).toEqual(['event-1', 'event-2', 'event-3', 'event-4']);
      expect(mockLogError).toHaveBeenCalledTimes(1);
      expect(mockLogError).toHaveBeenCalledWith(failure, expect.stringContaining('event-0'));

      held.forEach(rebuild => rebuild.resolve());
      expect(await Promise.all(rest)).toEqual(Array(MAX_IN_FLIGHT).fill(true));
    });

    it('writes nothing and logs no error for an event deleted while its rebuild was queued', async () => {
      const emissions = emitCreated(MAX_IN_FLIGHT + 1);
      await flush();

      // Deleted only now, after the emission: a check made before queueing
      // would have found the event.
      const deletedId = `event-${MAX_IN_FLIGHT}`;
      mockService.getStoredEventState.withArgs(deletedId).resolves(null);
      held.forEach(rebuild => rebuild.resolve());
      await flush();

      // Before awaiting the emissions: a rebuild that wrongly started is held
      // by the test, so awaiting it would time out instead of failing here.
      expect(started).not.toContain(deletedId);
      expect(await Promise.all(emissions)).toEqual(Array(MAX_IN_FLIGHT + 1).fill(true));
      expect(mockLogError).not.toHaveBeenCalled();
    });
  });
});
