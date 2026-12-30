import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { Transaction } from 'sequelize';

const { errorMock } = vi.hoisted(() => ({ errorMock: vi.fn() }));

// The service's logger is created at module scope and not exported, so its
// errors are observed by wrapping the 'calendar' child logger.
vi.mock('@/server/common/helper/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/common/helper/logger')>();
  return {
    ...actual,
    createLogger: (domain: string) => {
      const real = actual.createLogger(domain);
      if (domain !== 'calendar') {
        return real;
      }
      const wrapped = Object.create(real);
      wrapped.error = errorMock;
      return wrapped;
    },
  };
});

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import EventLifecyclePublisherService from '@/server/activitypub/service/event_lifecycle_publisher';
import db from '@/server/common/entity/db';
import { EventContentEntity, EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventCategoryAssignmentEntity } from '@/server/calendar/entity/event_category_assignment';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import EventService from '@/server/calendar/service/events';

const EVENT_ID = '33333333-3333-4333-8333-333333333333';
const CALENDAR_ID = 'recording-calendar';

describe('EventService lifecycle recording', () => {
  const account = new Account('account-id', 'editor', 'editor@example.com');
  const calendar = new Calendar(CALENDAR_ID, 'recording');
  const tx = { afterCommit: () => {} } as unknown as Transaction;

  let sandbox: sinon.SinonSandbox;
  let service: EventService;
  let recorder: sinon.SinonStubbedInstance<EventLifecyclePublisherService>;
  let openTransaction: sinon.SinonStub;
  let writes: sinon.SinonStub[];
  let findByPk: sinon.SinonStub;
  let storedStatus: string;

  const CHANGES = [
    {
      change: 'create', method: 'recordEventCreated' as const,
      make: () => service.createEvent(account, {
        calendarId: CALENDAR_ID, content: { en: { name: 'Private Supper' } }, location: { name: 'Clay House' },
      }),
    },
    { change: 'edit', method: 'recordEventUpdated' as const, make: () => service.updateEvent(account, EVENT_ID, {}) },
    { change: 'delete', method: 'recordEventDeleted' as const, make: () => service.deleteEvent(account, EVENT_ID) },
    { change: 'cancel', method: 'recordEventUpdated' as const, make: () => service.cancelEvent(account, EVENT_ID) },
    {
      change: 'restore', method: 'recordEventUpdated' as const,
      make: () => {
        storedStatus = 'cancelled';
        return service.restoreEvent(account, EVENT_ID);
      },
    },
  ];

  beforeEach(() => {
    errorMock.mockClear();
    sandbox = sinon.createSandbox();
    service = new EventService(new EventEmitter());
    recorder = sandbox.createStubInstance(EventLifecyclePublisherService);
    sandbox.stub(service['calendarService'], 'getCalendar').resolves(calendar);
    sandbox.stub(service['calendarService'], 'editableCalendarsForUser').resolves([calendar]);
    sandbox.stub(service['calendarService'], 'userCanModifyCalendar').resolves(true);
    openTransaction = sandbox.stub(db, 'transaction').callsFake((async (run: (t: Transaction) => unknown) => run(tx)) as never);

    storedStatus = 'scheduled';
    const stored = () => EventEntity.build({ id: EVENT_ID, calendar_id: CALENDAR_ID, status: storedStatus });
    findByPk = sandbox.stub(EventEntity, 'findByPk').callsFake(async () => stored());
    sandbox.stub(EventEntity, 'findOne').callsFake(async () => stored());
    sandbox.stub(EventImportOriginEntity, 'findOne').resolves(null);
    sandbox.stub(EventScheduleEntity, 'findAll').resolves([]);
    sandbox.stub(EventCategoryAssignmentEntity, 'findAll').resolves([]);
    writes = [
      sandbox.stub(service['locationService'], 'findOrCreateLocation').resolves({ id: 'place-id' } as never),
      sandbox.stub(EventEntity.prototype, 'save').resolves(),
      sandbox.stub(EventEntity.prototype, 'update').resolves(),
      sandbox.stub(EventEntity.prototype, 'destroy').resolves(),
      sandbox.stub(EventContentEntity.prototype, 'save').resolves(),
      ...[EventContentEntity, EventScheduleEntity, EventInstanceEntity, EventCategoryAssignmentEntity]
        .map(entity => sandbox.stub(entity as typeof EventContentEntity, 'destroy').resolves(0)),
    ];
  });

  afterEach(() => {
    sandbox.restore();
  });

  it.each(CHANGES)('$change: records once, last, in the transaction that makes the change', async ({ method, make }) => {
    service.setEventLifecycleRecorder(recorder);
    const writeCount = () => writes.reduce((count, write) => count + write.callCount, 0);
    let writesWhenRecorded = 0;
    recorder[method].callsFake(async () => {
      writesWhenRecorded = writeCount();
      return [];
    });

    await make();

    expect(recorder[method].callCount).toBe(1);
    const [givenCalendar, givenEvent, givenTx] = recorder[method].firstCall.args;
    expect(givenCalendar).toBe(calendar);
    expect(givenEvent.calendarId).toBe(CALENDAR_ID);
    expect(givenTx).toBe(tx);
    expect(writesWhenRecorded).toBeGreaterThan(0);
    expect(writeCount()).toBe(writesWhenRecorded);
  });

  it('locks and records in the caller\'s transaction when it is given one', async () => {
    service.setEventLifecycleRecorder(recorder);
    recorder.recordEventCreated.resolves([]);
    recorder.recordEventUpdated.resolves([]);
    const callersTx = { afterCommit: () => {} } as unknown as Transaction;

    await service.createEvent(account, { calendarId: CALENDAR_ID }, { source: 'import' }, callersTx);
    await service.updateEvent(account, EVENT_ID, {}, { source: 'import' }, callersTx);

    expect(recorder.recordEventCreated.firstCall.args[2]).toBe(callersTx);
    expect(recorder.recordEventUpdated.firstCall.args[2]).toBe(callersTx);
    const lockingReads = findByPk.getCalls().map(call => call.args[1]).filter(options => options?.lock);
    expect(lockingReads).toHaveLength(1);
    expect(lockingReads[0].lock).toBe(Transaction.LOCK.NO_KEY_UPDATE);
    expect(lockingReads[0].transaction).toBe(callersTx);
    expect(openTransaction.callCount).toBe(0);
  });

  it.each(CHANGES)('$change: without a recorder, throws before any write', async ({ make }) => {
    await expect(make()).rejects.toThrow('no lifecycle recorder');

    expect(openTransaction.callCount).toBe(0);
    expect(writes.filter(write => write.called)).toEqual([]);
  });

  it.each(CHANGES)('$change: logs a recording failure by id only and rethrows it', async ({ method, make }) => {
    service.setEventLifecycleRecorder(recorder);
    const failure = new Error('insert failed');
    recorder[method].rejects(failure);

    await expect(make()).rejects.toBe(failure);

    expect(errorMock).toHaveBeenCalledTimes(1);
    const [fields, message] = errorMock.mock.calls[0];
    expect(Object.keys(fields).sort()).toEqual(['calendarId', 'err', 'eventId']);
    expect(fields.calendarId).toBe(CALENDAR_ID);
    expect(fields.eventId).toBe(recorder[method].firstCall.args[1].id);
    // Under this key the shared serializer drops SQL text and bind values.
    expect(fields.err).toBe(failure);
    expect(message).not.toContain('Private Supper');
  });
});
