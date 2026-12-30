import { EventEmitter } from 'events';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import config from 'config';
import type { Transaction } from 'sequelize';

const { warnMock, mockLogError } = vi.hoisted(() => ({ warnMock: vi.fn(), mockLogError: vi.fn() }));

// The events module's logger is created at module scope and not exported, so
// its warnings are observed by wrapping the 'activitypub' child logger.
vi.mock('@/server/common/helper/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/common/helper/logger')>();
  return {
    ...actual,
    createLogger: (domain: string) => {
      const real = actual.createLogger(domain);
      if (domain !== 'activitypub') {
        return real;
      }
      const wrapped = Object.create(real);
      wrapped.warn = warnMock;
      return wrapped;
    },
  };
});

vi.mock('@/server/common/helper/error-logger', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/server/common/helper/error-logger')>(),
  logError: mockLogError,
}));

import ActivityPubEventHandlers from '@/server/activitypub/events';
import ActivityPubInterface from '@/server/activitypub/interface';
import CalendarInterface from '@/server/calendar/interface';
import { ActivityPubInboxMessageEntity, ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import db from '@/server/common/entity/db';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';

const LIFECYCLE_EVENTS = ['eventCreated', 'eventUpdated', 'eventDeleted'] as const;
const BOUND = 4;

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

const lifecyclePayload = (i: number) => ({
  calendar: Calendar.fromObject({ id: 'limit-calendar', urlName: 'limit_test' }),
  event: CalendarEvent.fromObject({ id: `limit-event-${i}` }),
});

describe('event-lifecycle handler concurrency', () => {
  let sandbox: sinon.SinonSandbox;
  let eventBus: EventEmitter;
  let service: ActivityPubInterface;
  let handlers: ActivityPubEventHandlers;
  /** Stands in for all three recorder methods. */
  let recordStub: sinon.SinonStub;
  /** Ids emitted for delivery, two per handler that ran to completion. */
  let deliveredIds: string[];
  let calendarInterface: CalendarInterface;
  let storedStateStub: sinon.SinonStub;
  /** Event ids the calendar store reports missing, as if deleted after emit. */
  let deletedEventIds: Set<string>;
  /** One release function per lifecycle handler blocked while recording, in start order. */
  let gates: Array<() => void>;

  /** Build handlers, optionally as if running on PostgreSQL, and install them. */
  const buildHandlers = (dialect: 'postgres' | 'sqlite'): void => {
    const getStub = sandbox.stub(config, 'get').callThrough();
    getStub.withArgs('database.dialect').returns(dialect);
    handlers = new ActivityPubEventHandlers(service, calendarInterface, { publishJob: async () => {} } as any);
    getStub.restore();
    handlers.install(eventBus);
  };

  /** Release every handler currently blocked, and keep going until none remain. */
  const releaseAll = async (): Promise<void> => {
    while (gates.length > 0) {
      gates.splice(0).forEach(release => release());
      await flush();
    }
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    warnMock.mockClear();
    mockLogError.mockClear();
    gates = [];
    eventBus = new EventEmitter();
    service = new ActivityPubInterface(eventBus);
    calendarInterface = new CalendarInterface(eventBus);
    deletedEventIds = new Set();
    storedStateStub = sandbox.stub(calendarInterface, 'getStoredEventState').callsFake(
      async (eventId: string) => deletedEventIds.has(eventId) ? null : { status: 'scheduled', audience: 'open' },
    );

    // SQLite's one connection cannot hold the concurrent transactions these
    // cases need, and nothing is written.
    sandbox.stub(db, 'transaction').callsFake((async (work: (t: Transaction) => Promise<unknown>) => work({} as Transaction)) as any);

    // Every handler for an existing local event records once, so a call marks
    // a handler as started and its gate holds it in flight.
    recordStub = sandbox.stub().callsFake((_calendar: Calendar, event: CalendarEvent) =>
      new Promise<string[]>((resolve) => { gates.push(() => resolve([`${event.id}/event`, `${event.id}/note`])); }),
    );
    for (const method of ['recordEventCreated', 'recordEventUpdated', 'recordEventDeleted'] as const) {
      sandbox.stub(service, method).callsFake(recordStub);
    }
    deliveredIds = [];
    sandbox.stub(ActivityPubOutboxMessageEntity, 'findByPk').callsFake((async (id: string) => {
      deliveredIds.push(id);
      return null;
    }) as any);
  });

  afterEach(async () => {
    (handlers as any)?.lifecycleLimit.clearQueue();
    await releaseAll();
    sandbox.restore();
  });

  describe.each(LIFECYCLE_EVENTS)('on PostgreSQL, %s', (eventName) => {
    beforeEach(() => buildHandlers('postgres'));

    it(`has at most ${BOUND} handlers in flight and runs all 20 to completion`, async () => {
      for (let i = 0; i < 20; i++) {
        eventBus.emit(eventName, lifecyclePayload(i));
      }
      await flush();

      expect(recordStub.callCount, 'handlers in flight').toBe(BOUND);
      expect(handlers.pendingDispatchCount, 'handlers queued').toBe(16);

      gates.shift()!();
      await flush();
      expect(recordStub.callCount, 'releasing one handler starts exactly one more').toBe(BOUND + 1);
      expect(handlers.pendingDispatchCount).toBe(15);

      await releaseAll();
      expect(recordStub.callCount).toBe(20);
      // Each handler delivers a paired Event and Note row.
      expect(deliveredIds.length, 'every handler completed').toBe(40);
      expect(handlers.pendingDispatchCount).toBe(0);
    });
  });

  describe.each(['eventCreated', 'eventUpdated'] as const)('on PostgreSQL, a queued %s', (eventName) => {
    beforeEach(() => buildHandlers('postgres'));

    /** Saturate the limiter, then queue one more handler for `queued`. */
    const queueBehindSaturatedLimiter = async (queued: ReturnType<typeof lifecyclePayload>): Promise<void> => {
      for (let i = 0; i < BOUND; i++) {
        eventBus.emit(eventName, lifecyclePayload(i));
      }
      eventBus.emit(eventName, queued);
      await flush();
      expect(recordStub.callCount, 'limiter saturated').toBe(BOUND);
      expect(handlers.pendingDispatchCount, 'the extra handler is queued').toBe(1);
    };

    /** Rows delivered for `payload`'s event, in emission order. */
    const deliveredFor = (payload: ReturnType<typeof lifecyclePayload>): string[] =>
      deliveredIds.filter(id => id.startsWith(`${payload.event.id}/`));

    it('delivers nothing when its event was deleted before its slot freed', async () => {
      const queued = lifecyclePayload(BOUND);
      await queueBehindSaturatedLimiter(queued);

      // The owner deletes the event while its handler waits in the queue.
      deletedEventIds.add(queued.event.id);
      await releaseAll();

      expect(storedStateStub.calledWith(queued.event.id), 'existence was checked when the slot freed').toBe(true);
      expect(deliveredIds.length, 'only the four in-flight handlers delivered their paired rows').toBe(BOUND * 2);
      expect(deliveredFor(queued), 'nothing federated for the deleted event').toEqual([]);
    });

    it('delivers the paired Event and Note rows when its event still exists', async () => {
      const queued = lifecyclePayload(BOUND);
      await queueBehindSaturatedLimiter(queued);

      await releaseAll();

      expect(deliveredFor(queued)).toEqual([`${queued.event.id}/event`, `${queued.event.id}/note`]);
      expect(deliveredIds.length).toBe((BOUND + 1) * 2);
    });

    it('delivers nothing when its calendar is null', async () => {
      await queueBehindSaturatedLimiter({ ...lifecyclePayload(BOUND), calendar: null as any });

      await releaseAll();

      expect(deliveredIds.length, 'only the four in-flight handlers delivered').toBe(BOUND * 2);
      expect(recordStub.callCount, 'the null-calendar handler never recorded').toBe(BOUND);
    });
  });

  describe('on PostgreSQL', () => {
    beforeEach(() => buildHandlers('postgres'));

    it('frees the slot of a rejecting handler, logs it, and raises no unhandled rejection', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const failure = new Error('outbox write failed');
        recordStub.onFirstCall().callsFake(() => new Promise((_resolve, reject) => { gates.push(() => reject(failure)); }));

        for (let i = 0; i <= BOUND; i++) {
          eventBus.emit('eventDeleted', lifecyclePayload(i));
        }
        await flush();
        expect(recordStub.callCount).toBe(BOUND);

        gates.shift()!();
        await flush();

        expect(mockLogError).toHaveBeenCalledWith(failure, '[ActivityPub] Domain-event handler failed');
        expect(recordStub.callCount, 'the queued handler takes the freed slot').toBe(BOUND + 1);
        expect(unhandled).not.toHaveBeenCalled();
      }
      finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('leaves outbox, inbox, calendar-created and runSerialized dispatch outside the limiter', async () => {
      for (let i = 0; i < BOUND + 3; i++) {
        eventBus.emit('eventCreated', lifecyclePayload(i));
      }
      await flush();
      expect(recordStub.callCount).toBe(BOUND);
      expect(handlers.pendingDispatchCount).toBe(3);

      const inboxLookup = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne').resolves(null);
      const createActor = sandbox.stub((handlers as any).calendarActorService, 'createActor').resolves();
      const task = sandbox.stub().resolves();

      eventBus.emit('outboxMessageAdded', { id: 'outbox-row' });
      eventBus.emit('inboxMessageAdded', { calendar_id: 'testcal', id: 'inbox-row' });
      eventBus.emit('calendar.created', { calendarId: 'new-calendar', urlName: 'new_calendar', domain: 'local.example' });
      const run = handlers.runSerialized(task);
      await flush();

      expect(deliveredIds, 'outboxMessageAdded started').toEqual(['outbox-row']);
      expect(inboxLookup.calledOnce, 'inboxMessageAdded started').toBe(true);
      expect(createActor.calledOnce, 'calendar.created started').toBe(true);
      expect(task.calledOnce, 'runSerialized task started').toBe(true);
      await run;
      expect(handlers.pendingDispatchCount, 'none of them joined the lifecycle queue').toBe(3);
    });

    it('invalidates the authorization cache on remoteEditorRevoked while the limiter is saturated', async () => {
      for (let i = 0; i < BOUND + 3; i++) {
        eventBus.emit('eventCreated', lifecyclePayload(i));
      }
      await flush();
      expect(recordStub.callCount, 'limiter saturated').toBe(BOUND);
      expect(handlers.pendingDispatchCount).toBe(3);

      const invalidate = sandbox.stub(service, 'invalidateAuthorizationCache');
      eventBus.emit('remoteEditorRevoked', { calendarId: 'limit-calendar', actorUri: 'https://remote.example/users/editor' });
      await flush();

      expect(invalidate.calledOnceWithExactly('limit-calendar', 'https://remote.example/users/editor'), 'ran before any gate was released').toBe(true);
      expect(gates, 'no lifecycle gate was released').toHaveLength(BOUND);
      expect(handlers.pendingDispatchCount, 'did not join the lifecycle queue').toBe(3);
    });

    it('logs one count-only warning when the backlog reaches the threshold', async () => {
      const threshold = 1000;
      for (let i = 0; i < BOUND + threshold + 5; i++) {
        eventBus.emit('eventDeleted', lifecyclePayload(i));
      }

      const backlogWarnings = warnMock.mock.calls.filter(([, message]) => /backlog/.test(String(message)));
      expect(backlogWarnings).toHaveLength(1);
      expect(backlogWarnings[0][0], 'the warning carries the count and nothing from the payload').toEqual({ pendingCount: threshold });
      expect(handlers.pendingDispatchCount).toBe(threshold + 5);
    });
  });

  describe('on SQLite', () => {
    beforeEach(() => buildHandlers('sqlite'));

    it.each(LIFECYCLE_EVENTS)('keeps %s strictly serialized and reports no limiter backlog', async (eventName) => {
      for (let i = 0; i < 20; i++) {
        eventBus.emit(eventName, lifecyclePayload(i));
      }
      await flush();

      expect(recordStub.callCount, 'handlers in flight').toBe(1);
      expect(handlers.pendingDispatchCount).toBe(0);

      await releaseAll();
      await (handlers as any)['dispatchQueue'];
      expect(recordStub.callCount).toBe(20);
    });
  });
});
