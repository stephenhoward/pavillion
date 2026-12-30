import { EventEmitter } from 'events';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import type { Transaction } from 'sequelize';

import ActivityPubEventHandlers from '@/server/activitypub/events';
import ActivityPubInterface from '@/server/activitypub/interface';
import CalendarInterface from '@/server/calendar/interface';
import { ActivityPubInboxMessageEntity, ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { EventObject } from '@/server/activitypub/model/object/event';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent, CalendarEventContent } from '@/common/model/events';
import { EventLocation, EventLocationContent, EventLocationSpace, EventLocationSpaceContent } from '@/common/model/location';
import db from '@/server/common/entity/db';
import type { HandlerOutcome } from '@/server/common/helper/guard-event-handler';

/**
 * Emit `event` on the bus, then await the handlers' serialized dispatch chain.
 *
 * `ActivityPubEventHandlers.serialize` chains each handler onto the private
 * `dispatchQueue` (SQLite serialized dispatch — the dialect tests run under).
 * `emit` discards the listener's promise, so awaiting the queue tail after the
 * emit is what settles the full handler chain (errors are caught inside
 * `serialize`), which is deterministic for positive and negative assertions
 * alike — replacing the fixed 100ms sleeps that read stale state on
 * contended runners.
 */
async function emitAndAwaitDispatch(
  eventBus: EventEmitter,
  handlers: ActivityPubEventHandlers,
  event: string,
  payload: unknown,
): Promise<void> {
  eventBus.emit(event, payload);
  await (handlers as any)['dispatchQueue'];
}

describe('inbox event listener', () => {
  let service: ActivityPubInterface;
  let eventHandler: ActivityPubEventHandlers;
  let eventBus: EventEmitter;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach (() => {
    eventBus = new EventEmitter();
    service = new ActivityPubInterface(eventBus);
    eventHandler = new ActivityPubEventHandlers(service, new CalendarInterface(eventBus), { publishJob: async () => {} } as any);
    eventHandler.install(eventBus);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should process message found in database', async () => {

    let processorStub = sandbox.stub(service,'processInboxMessage');
    let entityStub = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne');
    entityStub.resolves(
      ActivityPubInboxMessageEntity.build({
        calendar_id: 'testid', type: 'Create', message: { object: { id: 'testid' } },
      }),
    );

    await emitAndAwaitDispatch(eventBus, eventHandler, 'inboxMessageAdded', { calendar_id: 'testcal', id: 'testid' });

    expect(entityStub.firstCall.args[0], 'the row is loaded by its recipient as well as its id')
      .toEqual({ where: { calendar_id: 'testcal', id: 'testid' } });
    expect(processorStub.calledOnce).toBe(true);
  });

  it('should ignore message not found in database', async () => {

    let processorStub = sandbox.stub(service,'processInboxMessage');
    let entityStub = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne');
    entityStub.resolves(undefined);

    await emitAndAwaitDispatch(eventBus, eventHandler, 'inboxMessageAdded', { calendar_id: 'testcal', id: 'testid' });

    expect(processorStub.calledOnce).toBe(false);
  });
});

describe('runSerialized', () => {
  let service: ActivityPubInterface;
  let eventHandler: ActivityPubEventHandlers;
  let eventBus: EventEmitter;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  /**
   * Queue an `inboxMessageAdded` handler that stays in flight until the
   * returned `release` is called.
   */
  const queueBlockedHandler = (): { release: () => void } => {
    let release!: () => void;
    const gate = new Promise<null>((resolve) => { release = () => resolve(null); });
    sandbox.stub(ActivityPubInboxMessageEntity, 'findOne').returns(gate as any);
    eventBus.emit('inboxMessageAdded', { calendar_id: 'testcal', id: 'blocked' });
    return { release };
  };

  beforeEach(() => {
    eventBus = new EventEmitter();
    service = new ActivityPubInterface(eventBus);
    eventHandler = new ActivityPubEventHandlers(service, new CalendarInterface(eventBus), { publishJob: async () => {} } as any);
    eventHandler.install(eventBus);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('on SQLite, waits for a handler already on the dispatch chain before running the task', async () => {
    const { release } = queueBlockedHandler();
    const task = sandbox.stub().resolves();

    const run = eventHandler.runSerialized(task);
    await new Promise(resolve => setImmediate(resolve));
    expect(task.called, 'task must not start while a handler is in flight').toBe(false);

    release();
    await run;
    expect(task.calledOnce).toBe(true);
  });

  it('on SQLite, holds handlers queued after the task until the task settles', async () => {
    let finishTask!: () => void;
    const task = () => new Promise<void>((resolve) => { finishTask = resolve; });
    const processorStub = sandbox.stub(service, 'processInboxMessage').resolves();
    sandbox.stub(ActivityPubInboxMessageEntity, 'findOne').resolves(
      ActivityPubInboxMessageEntity.build({ calendar_id: 'testid', type: 'Create', message: {} }),
    );

    const run = eventHandler.runSerialized(task);
    eventBus.emit('inboxMessageAdded', { calendar_id: 'testcal', id: 'later' });
    await new Promise(resolve => setImmediate(resolve));
    expect(processorStub.called, 'a later handler must wait for the task').toBe(false);

    finishTask();
    await run;
    await (eventHandler as any)['dispatchQueue'];
    expect(processorStub.calledOnce).toBe(true);
  });

  it('rejects to the caller and leaves the chain usable for later handlers', async () => {
    const failure = new Error('drain failed');
    const processorStub = sandbox.stub(service, 'processInboxMessage').resolves();
    sandbox.stub(ActivityPubInboxMessageEntity, 'findOne').resolves(
      ActivityPubInboxMessageEntity.build({ calendar_id: 'testid', type: 'Create', message: {} }),
    );

    await expect(eventHandler.runSerialized(async () => { throw failure; })).rejects.toBe(failure);

    await emitAndAwaitDispatch(eventBus, eventHandler, 'inboxMessageAdded', { calendar_id: 'testcal', id: 'after' });
    expect(processorStub.calledOnce).toBe(true);
  });

  it('on PostgreSQL, runs the task at once without waiting for in-flight handlers', async () => {
    (eventHandler as any)['serializeDispatch'] = false;
    const { release } = queueBlockedHandler();
    const task = sandbox.stub().resolves();

    await eventHandler.runSerialized(task);

    expect(task.calledOnce).toBe(true);
    release();
  });
});

describe('installed listener outcome', () => {
  let service: ActivityPubInterface;
  let eventBus: EventEmitter;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  const inboxRow = () => ActivityPubInboxMessageEntity.build({ calendar_id: 'testid', type: 'Create', message: {} });

  /** Install handlers on a fresh bus, as on SQLite (serialized) or PostgreSQL. */
  const install = (dialect: 'sqlite' | 'postgres'): ActivityPubEventHandlers => {
    const handlers = new ActivityPubEventHandlers(service, new CalendarInterface(eventBus), { publishJob: async () => {} } as any);
    (handlers as any)['serializeDispatch'] = dialect === 'sqlite';
    handlers.install(eventBus);
    return handlers;
  };

  /** The listener installed for `event`, called as `invokeListeners` calls it. */
  const listenerFor = (event: string) => {
    const [listener] = eventBus.listeners(event);
    return (payload: unknown): Promise<HandlerOutcome> => listener.call(eventBus, payload);
  };

  beforeEach(() => {
    eventBus = new EventEmitter();
    service = new ActivityPubInterface(eventBus);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('on SQLite, a failing handler resolves failed and the next queued handler still runs', async () => {
    install('sqlite');
    const processorStub = sandbox.stub(service, 'processInboxMessage').resolves();
    const findOne = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne');
    findOne.onFirstCall().rejects(new Error('inbox read failed'));
    findOne.onSecondCall().resolves(inboxRow());
    const listener = listenerFor('inboxMessageAdded');

    const first = listener({ calendar_id: 'testcal', id: 'fails' });
    const second = listener({ calendar_id: 'testcal', id: 'runs' });

    expect(await first).toBe('failed');
    expect(await second).toBe('completed');
    expect(processorStub.calledOnce, 'the handler queued after the failure ran').toBe(true);
  });

  it('on SQLite, resolves each handler\'s own outcome, not that of handlers queued after it', async () => {
    install('sqlite');
    let release!: () => void;
    const gate = new Promise<null>((resolve) => { release = () => resolve(null); });
    const findOne = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne');
    findOne.onFirstCall().rejects(new Error('inbox read failed'));
    findOne.onSecondCall().returns(gate as any);
    const listener = listenerFor('inboxMessageAdded');

    const first = listener({ calendar_id: 'testcal', id: 'fails' });
    const second = listener({ calendar_id: 'testcal', id: 'blocked' });
    let secondSettled = false;
    void second.then(() => { secondSettled = true; });

    expect(await first).toBe('failed');
    expect(secondSettled, 'the first outcome must not wait for the later handler').toBe(false);

    release();
    expect(await second).toBe('completed');
  });

  it('on PostgreSQL, resolves the outcome of an unbounded handler', async () => {
    install('postgres');
    sandbox.stub(service, 'processInboxMessage').resolves();
    const findOne = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne');
    findOne.onFirstCall().rejects(new Error('inbox read failed'));
    findOne.onSecondCall().resolves(inboxRow());
    const listener = listenerFor('inboxMessageAdded');

    expect(await listener({ calendar_id: 'testcal', id: 'fails' })).toBe('failed');
    expect(await listener({ calendar_id: 'testcal', id: 'runs' })).toBe('completed');
  });

  it('on PostgreSQL, resolves the outcome of a lifecycle handler run through the limiter', async () => {
    install('postgres');
    // In-memory SQLite has one connection, so it cannot hold the two
    // transactions PostgreSQL would run side by side.
    sandbox.stub(db, 'transaction').callsFake((async (work: (t: Transaction) => Promise<unknown>) => work({} as Transaction)) as any);
    const record = sandbox.stub(service, 'recordEventDeleted');
    record.onFirstCall().rejects(new Error('outbox write failed'));
    record.onSecondCall().resolves([]);
    const listener = listenerFor('eventDeleted');
    const payload = (id: string) => ({
      calendar: Calendar.fromObject({ id: 'outcome-calendar', urlName: 'outcome_test' }),
      event: CalendarEvent.fromObject({ id }),
    });

    const first = listener(payload('fails'));
    const second = listener(payload('runs'));

    expect(await first).toBe('failed');
    expect(await second).toBe('completed');
    expect(record.callCount).toBe(2);
  });
});

describe('outbox event listener', () => {
  let service: ActivityPubInterface;
  let eventHandler: ActivityPubEventHandlers;
  let eventBus: EventEmitter;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach (() => {
    eventBus = new EventEmitter();
    service = new ActivityPubInterface(eventBus);
    eventHandler = new ActivityPubEventHandlers(service, new CalendarInterface(eventBus), { publishJob: async () => {} } as any);
    eventHandler.install(eventBus);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should process message found in database', async () => {

    let processorStub = sandbox.stub(service,'processOutboxMessage');
    let entityStub = sandbox.stub(ActivityPubOutboxMessageEntity,'findByPk');
    entityStub.resolves(
      ActivityPubOutboxMessageEntity.build({
        calendar_id: 'testid', type: 'Create', message: { object: { id: 'testid' } },
      }),
    );

    await emitAndAwaitDispatch(eventBus, eventHandler, 'outboxMessageAdded', {
      calendar_id: 'testid',
      type: 'Create',
      message: { object: { id: 'testid' } },
    });

    expect(processorStub.calledOnce).toBe(true);
  });

  it('marks the row failed when processing it rejects', async () => {
    const failure = new Error('Failed to parse Create activity');
    sandbox.stub(service, 'processOutboxMessage').rejects(failure);
    const markFailed = sandbox.stub(service, 'markOutboxMessageFailed').resolves();
    const row = ActivityPubOutboxMessageEntity.build({
      id: 'https://local.example/activities/failing',
      calendar_id: 'testid', type: 'Create', message: { object: { id: 'testid' } },
    });
    sandbox.stub(ActivityPubOutboxMessageEntity, 'findByPk').resolves(row);

    await emitAndAwaitDispatch(eventBus, eventHandler, 'outboxMessageAdded', { id: row.id });

    expect(markFailed.calledOnceWithExactly(row, failure)).toBe(true);
  });

  it('should ignore message not found in database', async () => {

    let processorStub = sandbox.stub(service,'processOutboxMessage');
    let entityStub = sandbox.stub(ActivityPubOutboxMessageEntity,'findByPk');
    entityStub.resolves(undefined);

    await emitAndAwaitDispatch(eventBus, eventHandler, 'outboxMessageAdded', {
      calendar_id: 'testid',
      type: 'Create',
      message: { object: { id: 'testid' } },
    });

    expect(processorStub.calledOnce).toBe(false);
  });

  it('delivers nothing for a row that is already processed', async () => {
    const processorStub = sandbox.stub(service, 'processOutboxMessage');
    const markFailed = sandbox.stub(service, 'markOutboxMessageFailed');
    sandbox.stub(ActivityPubOutboxMessageEntity, 'findByPk').resolves(
      ActivityPubOutboxMessageEntity.build({
        id: 'https://local.example/activities/drained',
        calendar_id: 'testid', type: 'Create', message: {}, processed_time: new Date(), processed_status: 'ok',
      }),
    );

    await emitAndAwaitDispatch(eventBus, eventHandler, 'outboxMessageAdded', { id: 'https://local.example/activities/drained' });

    expect(processorStub.called).toBe(false);
    expect(markFailed.called).toBe(false);
  });
});

describe('follow accepted listener', () => {
  let service: ActivityPubInterface;
  let eventHandler: ActivityPubEventHandlers;
  let eventBus: EventEmitter;
  let publishJob: sinon.SinonStub;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    eventBus = new EventEmitter();
    service = new ActivityPubInterface(eventBus);
    publishJob = sinon.stub().resolves();
    eventHandler = new ActivityPubEventHandlers(service, new CalendarInterface(eventBus), { publishJob } as any);
    eventHandler.install(eventBus);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('publishes a backfill job for a follow of a remote calendar', async () => {
    const catchUp = sandbox.stub(service, 'catchUpLocalFollower').resolves();
    const payload = {
      followingCalendarId: 'follower-calendar-id',
      calendarActorId: 'remote-actor-id',
      sourceActorUri: 'https://remote.example/calendars/source',
    };

    await emitAndAwaitDispatch(eventBus, eventHandler, 'activitypub:follow:accepted', payload);

    expect(publishJob.calledOnce).toBe(true);
    expect(publishJob.firstCall.args[0]).toBe('activitypub:follow:backfill');
    expect(publishJob.firstCall.args[1]).toEqual(payload);
    expect(catchUp.called).toBe(false);
  });

  it('catches the follower up in process, with no backfill job, for a follow of a calendar on this instance', async () => {
    const catchUp = sandbox.stub(service, 'catchUpLocalFollower').resolves();

    await emitAndAwaitDispatch(eventBus, eventHandler, 'activitypub:follow:accepted', {
      followingCalendarId: 'follower-calendar-id',
      calendarActorId: 'local-actor-id',
      sourceActorUri: 'https://pavillion.dev/calendars/organizer',
      followedCalendarId: 'organizer-calendar-id',
    });

    expect(catchUp.calledOnceWithExactly('follower-calendar-id', 'organizer-calendar-id')).toBe(true);
    expect(publishJob.called).toBe(false);
  });
});

describe('lifecycle listeners', () => {
  const RECORDERS = {
    eventCreated: 'recordEventCreated',
    eventUpdated: 'recordEventUpdated',
    eventDeleted: 'recordEventDeleted',
  } as const;
  const LIFECYCLE_EVENTS = ['eventCreated', 'eventUpdated', 'eventDeleted'] as const;
  const EXISTENCE_CHECKED = ['eventCreated', 'eventUpdated'] as const;

  const tx = {} as Transaction;
  let sandbox: sinon.SinonSandbox;
  let eventBus: EventEmitter;
  let service: sinon.SinonStubbedInstance<ActivityPubInterface>;
  let handlers: ActivityPubEventHandlers;
  let storedStateStub: sinon.SinonStub;
  let transactionStub: sinon.SinonStub;
  let committed: boolean;
  /** Each `outboxMessageAdded` id, with whether the fallback transaction had committed. */
  let emitted: Array<{ id: string; committed: boolean }>;
  let calendar: Calendar;
  let event: CalendarEvent;

  const emittedIds = () => emitted.map(({ id }) => id);

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    service = sandbox.createStubInstance(ActivityPubInterface);
    const calendarInterface = sandbox.createStubInstance(CalendarInterface);
    storedStateStub = calendarInterface.getStoredEventState;
    storedStateStub.resolves({ status: 'scheduled', audience: 'open' });
    committed = false;
    transactionStub = sandbox.stub(db, 'transaction').callsFake((async (work: (t: Transaction) => Promise<unknown>) => {
      const result = await work(tx);
      committed = true;
      return result;
    }) as any);

    // The installed delivery listener looks up every emitted id. Unstubbed, that
    // query can outlive the test and abort the process inside sqlite3.
    sandbox.stub(ActivityPubOutboxMessageEntity, 'findByPk').resolves(null);

    handlers = new ActivityPubEventHandlers(service, calendarInterface, { publishJob: async () => {} } as any);
    handlers.install(eventBus);
    emitted = [];
    eventBus.on('outboxMessageAdded', ({ id }) => emitted.push({ id, committed }));

    calendar = Calendar.fromObject({ id: uuidv4(), urlName: 'my_calendar' });
    event = CalendarEvent.fromObject({ id: uuidv4(), calendarId: calendar.id });
  });

  afterEach(async () => {
    // Delivery handlers queued while the lifecycle handler ran must finish before findByPk is unstubbed.
    await (handlers as any)['dispatchQueue'];
    sandbox.restore();
  });

  describe.each(LIFECYCLE_EVENTS)('%s', (eventName) => {
    it('with outboxIds, emits each id once in order and records nothing', async () => {
      await emitAndAwaitDispatch(eventBus, handlers, eventName, { calendar, event, outboxIds: ['row-b', 'row-a'] });

      expect(emittedIds()).toEqual(['row-b', 'row-a']);
      expect(service[RECORDERS[eventName]].called).toBe(false);
      expect(transactionStub.called).toBe(false);
    });

    it('with empty outboxIds, neither records nor emits', async () => {
      await emitAndAwaitDispatch(eventBus, handlers, eventName, { calendar, event, outboxIds: [] });

      expect(emitted).toEqual([]);
      expect(service[RECORDERS[eventName]].called).toBe(false);
      expect(transactionStub.called).toBe(false);
    });

    it('without outboxIds, records in a transaction and emits each id once after the commit', async () => {
      const record = service[RECORDERS[eventName]].resolves(['row-1', 'row-2']);

      await emitAndAwaitDispatch(eventBus, handlers, eventName, { calendar, event });

      expect(record.calledOnce).toBe(true);
      expect(record.firstCall.args[0]).toBe(calendar);
      expect(record.firstCall.args[1].id).toBe(event.id);
      expect(record.firstCall.args[2]).toBe(tx);
      expect(emitted).toEqual([
        { id: 'row-1', committed: true },
        { id: 'row-2', committed: true },
      ]);
    });

    it('without outboxIds, emits nothing when recording fails', async () => {
      service[RECORDERS[eventName]].rejects(new Error('outbox write failed'));

      await emitAndAwaitDispatch(eventBus, handlers, eventName, { calendar, event });

      expect(emitted).toEqual([]);
    });
  });

  // A deleted event has no stored row, so the check that stops a Create or
  // Update must never stop a Delete.
  it.each([
    ['with outboxIds', { outboxIds: ['row-1', 'row-2'] }, 0],
    ['without outboxIds', {}, 1],
  ])('eventDeleted %s, still delivers when the event is gone', async (_name, ids, recordings) => {
    storedStateStub.resolves(null);
    service.recordEventDeleted.resolves(['row-1', 'row-2']);

    await emitAndAwaitDispatch(eventBus, handlers, 'eventDeleted', { calendar, event, ...ids });

    expect(service.recordEventDeleted.callCount).toBe(recordings);
    expect(emittedIds()).toEqual(['row-1', 'row-2']);
  });

  describe.each(EXISTENCE_CHECKED)('%s', (eventName) => {
    it.each([
      ['with outboxIds', { outboxIds: ['row-1', 'row-2'] }],
      ['without outboxIds', {}],
    ])('%s, neither records nor emits when the event is gone', async (_name, ids) => {
      storedStateStub.resolves(null);

      await emitAndAwaitDispatch(eventBus, handlers, eventName, { calendar, event, ...ids });

      expect(storedStateStub.calledOnceWithExactly(event.id)).toBe(true);
      expect(emitted).toEqual([]);
      expect(service[RECORDERS[eventName]].called).toBe(false);
    });

    // A null calendar marks an event that came from another instance;
    // announcing it would loop it back to federation.
    it.each([null, undefined])('does nothing when payload.calendar is %s (remote-origin event)', async (noCalendar) => {
      await emitAndAwaitDispatch(eventBus, handlers, eventName, { calendar: noCalendar, event });

      expect(storedStateStub.called).toBe(false);
      expect(service[RECORDERS[eventName]].called).toBe(false);
      expect(transactionStub.called).toBe(false);
      expect(emitted).toEqual([]);
    });

    it('records the stored status and audience when the emitted copy is older, leaving the payload unchanged', async () => {
      event.createdAt = new Date('2026-05-08T18:00:00Z');
      storedStateStub.resolves({ status: 'cancelled', audience: 'not_open' });
      const record = service[RECORDERS[eventName]].resolves([]);

      await emitAndAwaitDispatch(eventBus, handlers, eventName, { calendar, event });

      const recorded = record.firstCall.args[1];
      expect(recorded).toBeInstanceOf(CalendarEvent);
      expect(recorded.status).toBe('cancelled');
      expect(recorded.audience).toBe('not_open');
      expect(recorded.createdAt, 'federates as published').toEqual(event.createdAt);
      expect(event.status, 'other listeners share the payload').toBe('scheduled');
      expect(event.audience).toBe('open');
    });
  });
});

describe('AP serialize → parse round-trip (Place + Space + multilingual content)', () => {
  // Integration test for the Place + Spaces federation surface.
  //
  // This test exercises both the outbound emit path (toActivityPubObject) and
  // the inbound priority-consumption path (parseInboundEvent) together. It
  // is the structural guard against drift between the two surfaces: when emit
  // changes shape but consume does not (or vice versa), this test fails.
  //
  // Per the Option B wire shape, content[lang] entries on both pavillion:place
  // and pavillion:space carry BOTH name and accessibilityInfo. The inbound
  // parser uses the structured pavillion:place content[lang].name to populate
  // restored.location.name (NOT the concatenated flat as:Place.name, which is
  // a non-Pavillion-peer fallback only).

  it('round-trips Place + Space + multilingual content via AP serialization', () => {
    // Build a fully-populated event with a Place (with address + per-language
    // accessibility content) and a Space (with per-language name +
    // accessibility content), in two languages.
    const calendar = new Calendar(uuidv4(), 'mycal');
    const event = new CalendarEvent(uuidv4(), calendar.id);
    event.addContent(new CalendarEventContent('en', 'My Event', 'Description'));
    event.addContent(new CalendarEventContent('fr', 'Mon Évènement', 'La description'));

    const location = new EventLocation(
      uuidv4(),
      'Convention Center',
      '100 Main St',
      'Springfield',
      'OR',
      '97477',
      'US',
    );
    location.addContent(new EventLocationContent('en', 'Accessible parking'));
    location.addContent(new EventLocationContent('fr', 'Stationnement accessible'));
    event.location = location;

    const space = new EventLocationSpace(uuidv4(), location.id);
    space.addContent(new EventLocationSpaceContent('en', 'Pacific Room', 'Hearing loop'));
    space.addContent(new EventLocationSpaceContent('fr', 'Salle Pacifique', 'Boucle auditive'));
    event.space = space;

    // Serialize → parse round trip.
    const apObject = new EventObject(calendar, event).toActivityPubObject();
    const restored = EventObject.parseInboundEvent(apObject);

    // --- Place restoration ---
    // restored.location must be populated. Guarded with not.toBeNull() so a
    // structural failure here gives a clear error, not a TypeError on the
    // following property accesses.
    expect(restored.location, 'restored.location must be present after round-trip').not.toBeNull();
    expect(restored.location, 'restored.location must be present after round-trip').toBeDefined();

    // restored.location.name comes from the structured pavillion:place
    // content[lang].name (priority-consumed by parseInboundEvent), NOT
    // from the concatenated flat as:Place.name (which would be
    // 'Convention Center — Pacific Room' for this event). The inbound parser
    // picks the first available content[lang].name, which today carries the
    // single-string Place name in every language slot.
    expect(restored.location.name).toBe('Convention Center');

    // Address fields round-trip via the flat top-level keys on pavillion:place.
    expect(restored.location.address).toBe('100 Main St');
    expect(restored.location.city).toBe('Springfield');
    expect(restored.location.state).toBe('OR');
    expect(restored.location.postalCode).toBe('97477');
    expect(restored.location.country).toBe('US');

    // Per-language accessibility content survives. The local model's
    // EventLocation content stores accessibilityInfo only (Place names are
    // not yet translatable), so the inbound parser strips the per-language
    // name from content[lang] when shaping for EventLocation.fromObject.
    expect(restored.location.content, 'restored.location.content must be present').not.toBeNull();
    expect(restored.location.content).toBeDefined();
    expect(restored.location.content.en).toBeDefined();
    expect(restored.location.content.fr).toBeDefined();
    expect(restored.location.content.en.accessibilityInfo).toBe('Accessible parking');
    expect(restored.location.content.fr.accessibilityInfo).toBe('Stationnement accessible');

    // --- Wire-shape assertion: Option B content carries name in every entry ---
    // Distinct from the EventLocation-shaped restored.location: the AP wire
    // object itself MUST carry name alongside accessibilityInfo per language
    // on pavillion:place.content. This is the Option B contract — when Place
    // names later become translatable, only the local-model storage changes;
    // the wire format stays identical.
    expect(apObject['pavillion:place'], 'pavillion:place must be present on the wire').toBeDefined();
    expect(apObject['pavillion:place'].content.en).toEqual({
      name: 'Convention Center',
      accessibilityInfo: 'Accessible parking',
    });
    expect(apObject['pavillion:place'].content.fr).toEqual({
      name: 'Convention Center',
      accessibilityInfo: 'Stationnement accessible',
    });

    // --- Wire-shape assertion: flat as:Place.name is the concatenated label ---
    // Non-Pavillion peers (Mobilizon, Mastodon, Gancio) read the flat
    // as:Place.name. With a Space present, that flat surface MUST carry the
    // concatenated 'Place — Space' label so the non-aware-peer rendering is
    // still useful. The inbound parser does NOT consume this — it consumes
    // the structured pavillion:place content[lang].name instead — so the
    // restored.location.name above must stay 'Convention Center', not the
    // concatenation. This pair of assertions guards against a regression
    // where the inbound parser starts reading the flat name (which would
    // pollute restored Place names with the Space name on every round trip).
    expect(apObject.location.type).toBe('Place');
    expect(apObject.location.name).toBe('Convention Center — Pacific Room');

    // --- Space restoration ---
    expect(restored.space, 'restored.space must be present after round-trip').not.toBeNull();
    expect(restored.space, 'restored.space must be present after round-trip').toBeDefined();
    expect(restored.space.content, 'restored.space.content must be present').toBeDefined();

    // Per-language Space content survives. Unlike Place names, Space names
    // are translatable today, so each language entry carries its own name
    // alongside its own accessibilityInfo.
    expect(restored.space.content.en).toBeDefined();
    expect(restored.space.content.fr).toBeDefined();
    expect(restored.space.content.en.name).toBe('Pacific Room');
    expect(restored.space.content.en.accessibilityInfo).toBe('Hearing loop');
    expect(restored.space.content.fr.name).toBe('Salle Pacifique');
    expect(restored.space.content.fr.accessibilityInfo).toBe('Boucle auditive');

    // --- Identity preservation across the round trip ---
    // The pavillion:place and pavillion:space ids on the wire become
    // originUri stamps on the restored entries (dedup-by-origin_uri path).
    // The space id MUST be anchored under the place id segment so the
    // inbound parent-path prefix check (`${placeId}/spaces/`) passes; if the
    // outbound emitter ever drifts away from that nesting, the inbound
    // parser drops the Space and this assertion fails.
    expect(restored.location.originUri).toBe(apObject['pavillion:place'].id);
    expect(restored.space.originUri).toBe(apObject['pavillion:space'].id);
    expect(restored.space.originUri.startsWith(`${restored.location.originUri}/spaces/`)).toBe(true);
  });
});
