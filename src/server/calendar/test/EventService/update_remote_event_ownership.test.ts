/**
 * Tests for EventService.updateRemoteEvent's calendar-ownership guard and its
 * audience write, and for which schedules of an owned event a limit leaves out.
 *
 * updateRemoteEvent is reached from the inbox Update handler on two paths:
 *
 *   - calendar actor (federation): the event is a remote copy with no owning
 *     calendar (calendar_id null), and `calendar` is whichever local calendar
 *     received the activity.
 *   - Person actor (remote editor): the event is owned by a local calendar,
 *     and `calendar` is the calendar whose editor membership was checked.
 *
 * A locally-owned event must therefore only be written when `calendar` is
 * its owner. The inbox enforces that before calling in; this guard is the
 * service-layer backstop.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';

import { Calendar } from '@/common/model/calendar';
import { EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventNotFoundError, InsufficientCalendarPermissionsError } from '@/common/exceptions/calendar';
import EventService from '@/server/calendar/service/events';

const { warnMock } = vi.hoisted(() => ({ warnMock: vi.fn() }));

vi.mock('@/server/common/helper/logger', () => {
  const stub: Record<string, unknown> = { info: vi.fn(), error: vi.fn(), warn: warnMock, debug: vi.fn() };
  stub.child = () => stub;
  return { createLogger: () => stub, default: stub };
});

describe('EventService.updateRemoteEvent — calendar ownership', () => {
  const EVENT_ID = '44444444-4444-4444-8444-444444444444';
  const receivingCalendar = new Calendar('cal-a', 'calendara');

  let service: EventService;
  let sandbox: sinon.SinonSandbox;
  let saveStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventService(new EventEmitter());
    saveStub = sandbox.stub(EventEntity.prototype, 'save').resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('refuses to write an event owned by a different local calendar', async () => {
    sandbox.stub(EventEntity, 'findByPk').resolves(EventEntity.build({ id: EVENT_ID, calendar_id: 'cal-b' }));

    await expect(service.updateRemoteEvent(receivingCalendar, { id: EVENT_ID }))
      .rejects.toBeInstanceOf(InsufficientCalendarPermissionsError);
    expect(saveStub.called).toBe(false);
  });

  it('writes an event owned by the calendar passed in', async () => {
    sandbox.stub(EventEntity, 'findByPk').resolves(EventEntity.build({ id: EVENT_ID, calendar_id: 'cal-a' }));

    await service.updateRemoteEvent(receivingCalendar, { id: EVENT_ID });

    expect(saveStub.calledOnce).toBe(true);
  });

  it('refuses to write an event deleted before its row could be locked', async () => {
    const findByPk = sandbox.stub(EventEntity, 'findByPk');
    findByPk.onFirstCall().resolves(EventEntity.build({ id: EVENT_ID, calendar_id: null }));
    findByPk.onSecondCall().resolves(null);

    await expect(service.updateRemoteEvent(receivingCalendar, { id: EVENT_ID }))
      .rejects.toBeInstanceOf(EventNotFoundError);
    expect(findByPk.callCount).toBe(2);
    expect(saveStub.called).toBe(false);
  });

  it('writes a remote copy with no owning calendar', async () => {
    sandbox.stub(EventEntity, 'findByPk').resolves(EventEntity.build({ id: EVENT_ID, calendar_id: null }));

    await service.updateRemoteEvent(receivingCalendar, { id: EVENT_ID });

    expect(saveStub.calledOnce).toBe(true);
  });
});

describe('EventService.updateRemoteEvent — audience', () => {
  const EVENT_ID = '55555555-5555-4555-8555-555555555555';
  const receivingCalendar = new Calendar('cal-a', 'calendara');

  let service: EventService;
  let sandbox: sinon.SinonSandbox;
  let entity: EventEntity;
  let savedAudience: string | undefined;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventService(new EventEmitter());
    entity = EventEntity.build({ id: EVENT_ID, calendar_id: null });
    savedAudience = undefined;
    sandbox.stub(EventEntity, 'findByPk').resolves(entity);
    sandbox.stub(EventEntity.prototype, 'save').callsFake(async function (this: EventEntity) {
      savedAudience = this.audience;
      return this;
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it.each([
    ['open', 'not_open'],
    ['not_open', 'open'],
  ] as const)('writes a change from %s to %s and returns it', async (before, after) => {
    entity.audience = before;

    const event = await service.updateRemoteEvent(receivingCalendar, { id: EVENT_ID, audience: after });

    expect(savedAudience).toBe(after);
    expect(event.audience).toBe(after);
  });

  it.each([
    ['missing', {}],
    ['undefined', { audience: undefined }],
    ['null', { audience: null }],
    ['unknown', { audience: 'members' }],
    ['non-string', { audience: ['open'] }],
  ])('keeps the stored value when the audience is %s', async (_label, params) => {
    entity.audience = 'not_open';

    const event = await service.updateRemoteEvent(receivingCalendar, { id: EVENT_ID, ...params });

    expect(savedAudience).toBe('not_open');
    expect(event.audience).toBe('not_open');
  });
});

describe('EventService.updateRemoteEvent — an owned event past the schedule limits', () => {
  const EVENT_ID = '66666666-6666-4666-8666-666666666666';
  const owner = new Calendar('cal-a', 'calendara');

  let service: EventService;
  let sandbox: sinon.SinonSandbox;
  let update: sinon.SinonStub;
  let destroy: sinon.SinonStub;
  let bulkCreate: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventService(new EventEmitter());
    sandbox.stub(EventEntity, 'findByPk').resolves(EventEntity.build({ id: EVENT_ID, calendar_id: 'cal-a' }));
    sandbox.stub(EventEntity.prototype, 'save').resolves();
    update = sandbox.stub(EventScheduleEntity.prototype, 'update').resolves();
    destroy = sandbox.stub(EventScheduleEntity, 'destroy').resolves(0);
    bulkCreate = sandbox.stub(EventScheduleEntity, 'bulkCreate').resolves([]);
  });

  afterEach(() => {
    sandbox.restore();
  });

  /** Stores `count` rows on successive days, and returns the entries that name them. */
  function storeRows(count: number, isException: boolean): Record<string, any>[] {
    const starts = Array.from({ length: count }, (_, i) => new Date(Date.UTC(2090, 0, 1 + i, 10)));
    sandbox.stub(EventScheduleEntity, 'findAll').resolves(starts.map((start, i) => EventScheduleEntity.build({
      id: `row-${i}`, event_id: EVENT_ID, timezone: 'UTC', start_date: start, is_exclusion: isException,
    })));
    return starts.map((start, i) => ({ id: `row-${i}`, start: start.toISOString(), timezone: 'UTC', isException }));
  }

  it.each([
    ['1,001 cancellations', 1001, true],
    ['150 schedules', 150, false],
  ])('keeps all of its %s and leaves out only a new one', async (_label, count, isException) => {
    const entries = storeRows(count, isException);
    const added = { start: '2089-01-01T10:00:00Z', timezone: 'UTC', isException };
    warnMock.mockClear();

    const event = await service.updateRemoteEvent(owner, { id: EVENT_ID, schedules: [added, ...entries] });

    expect(event.schedules.map(s => s.id)).toEqual(entries.map(e => e.id));
    expect(update.callCount).toBe(count);
    expect(destroy.called).toBe(false);
    expect(bulkCreate.called).toBe(false);
    expect(warnMock.mock.calls).toEqual([[
      { eventId: EVENT_ID, droppedSchedules: isException ? 0 : 1, droppedExclusions: isException ? 1 : 0 },
      expect.any(String),
    ]]);
  });

  it('refuses, before writing, an entry whose row was deleted before the event could be locked', async () => {
    const [entry] = storeRows(1, false);
    const findAll = EventScheduleEntity.findAll as unknown as sinon.SinonStub;
    findAll.onSecondCall().resolves([]);
    const added = { start: '2089-01-01T10:00:00Z', timezone: 'UTC', isException: false };

    await expect(service.updateRemoteEvent(owner, { id: EVENT_ID, schedules: [added, entry] }))
      .rejects.toThrow('Schedule not found for event');

    expect(findAll.callCount).toBe(2);
    expect(bulkCreate.called).toBe(false);
    expect(update.called).toBe(false);
  });

  it('writes the new schedules in one call and returns every one in the order sent', async () => {
    const [first, second] = storeRows(2, false);
    const added = [3, 4].map(day => ({ start: `2089-01-0${day}T10:00:00.000Z`, timezone: 'UTC', isException: false }));

    const event = await service.updateRemoteEvent(owner, { id: EVENT_ID, schedules: [added[0], first, added[1], second] });

    expect(bulkCreate.callCount).toBe(1);
    expect(bulkCreate.firstCall.args[0]).toHaveLength(2);
    const { transaction } = bulkCreate.firstCall.args[1];
    expect(transaction).toBeTruthy();
    expect(transaction).toBe(update.firstCall.args[1].transaction);
    expect(event.schedules.map(s => s.startDate!.toUTC().toISO()).filter((_, i) => i % 2 === 0)).toEqual(added.map(a => a.start));
    expect([event.schedules[1].id, event.schedules[3].id]).toEqual([first.id, second.id]);
  });
});
