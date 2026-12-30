import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { Transaction } from 'sequelize';
import EventService from '../../service/events';
import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { EventEntity, EventContentEntity, EventScheduleEntity } from '../../entity/event';
import { EventInstanceEntity } from '../../entity/event_instance';
import { LocationEntity } from '../../entity/location';
import { MediaEntity } from '../../../media/entity/media';
import { EventCategoryAssignmentEntity } from '../../entity/event_category_assignment';
import { CalendarMemberEntity } from '../../entity/calendar_member';
import { EventNotFoundError, InsufficientCalendarPermissionsError, CalendarNotFoundError } from '@/common/exceptions/calendar';
import db from '@/server/common/entity/db';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import { silentLifecycleRecorder } from '@/server/calendar/test/helpers/lifecycle-recorder';

describe('EventService.deleteEvent', () => {
  let sandbox: sinon.SinonSandbox;
  let eventService: EventService;
  let mockTransaction: any;
  let transactionStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventService = new EventService(new EventEmitter());
    eventService.setEventLifecycleRecorder(silentLifecycleRecorder);

    // Mock transaction handed to the managed-transaction callback
    mockTransaction = { afterCommit: (callback: () => void) => callback() };
    transactionStub = sandbox.stub(db, 'transaction');
    transactionStub.callsFake(async (callback: any) => callback(mockTransaction));

    // Stub destroy methods on the prototype to prevent database writes
    sandbox.stub(EventInstanceEntity, 'destroy').resolves();
    sandbox.stub(EventContentEntity, 'destroy').resolves();
    sandbox.stub(EventScheduleEntity, 'destroy').resolves();
    sandbox.stub(EventCategoryAssignmentEntity, 'destroy').resolves();
    sandbox.stub(EventEntity.prototype, 'destroy').resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  /**
   * Helper to create a mock event entity with a toModel stub.
   */
  function createMockEventEntity(calendarId: string, eventId?: string) {
    const mockEvent = new CalendarEvent(eventId || '11111111-1111-4111-8111-111111111111');
    mockEvent.calendarId = calendarId;
    return {
      calendar_id: calendarId,
      destroy: sandbox.stub().resolves(),
      toModel: sandbox.stub().returns(mockEvent),
    };
  }

  it('should successfully delete an event with all related data', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const calendar = new Calendar('calendar-123', 'test-calendar');
    const eventId = '11111111-1111-4111-8111-111111111111'; // Valid UUID

    // Mock the event entity with toModel for pre-deletion capture
    const mockEventEntity = createMockEventEntity('calendar-123', eventId);

    sandbox.stub(EventEntity, 'findByPk').resolves(mockEventEntity as any);
    sandbox.stub(eventService['calendarService'], 'getCalendar').resolves(calendar);
    sandbox.stub(eventService['calendarService'], 'userCanModifyCalendar').resolves(true);
    const eventBusEmitSpy = sandbox.spy(eventService['eventBus'], 'emit');

    await eventService.deleteEvent(account, eventId);

    // Verify all related data is deleted using sinon assertions
    expect((EventInstanceEntity.destroy as sinon.SinonStub).calledWith({
      where: { event_id: eventId },
      transaction: mockTransaction,
    })).toBe(true);

    expect((EventCategoryAssignmentEntity.destroy as sinon.SinonStub).calledWith({
      where: { event_id: eventId },
      transaction: mockTransaction,
    })).toBe(true);

    expect((EventScheduleEntity.destroy as sinon.SinonStub).calledWith({
      where: { event_id: eventId },
      transaction: mockTransaction,
    })).toBe(true);

    expect((EventContentEntity.destroy as sinon.SinonStub).calledWith({
      where: { event_id: eventId },
      transaction: mockTransaction,
    })).toBe(true);

    expect(mockEventEntity.destroy.calledWith({ transaction: mockTransaction })).toBe(true);
    expect(transactionStub.calledOnce).toBe(true);

    // Verify event bus emission uses camelCase name and correct payload
    await waitFor(() => eventBusEmitSpy.called);
    expect(eventBusEmitSpy.calledOnce).toBe(true);
    expect(eventBusEmitSpy.firstCall.args[0]).toBe('eventDeleted');
    const payload = eventBusEmitSpy.firstCall.args[1];
    expect(payload.calendar).toBe(calendar);
    expect(payload.event).toEqual(mockEventEntity.toModel());
  });

  it('locks the event for deletion before it deletes anything', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const eventId = '11111111-1111-4111-8111-111111111111';
    const findByPk = sandbox.stub(EventEntity, 'findByPk')
      .resolves(createMockEventEntity('calendar-123', eventId) as any);
    sandbox.stub(eventService['calendarService'], 'getCalendar').resolves(new Calendar('calendar-123', 'test-calendar'));
    sandbox.stub(eventService['calendarService'], 'userCanModifyCalendar').resolves(true);

    await eventService.deleteEvent(account, eventId);

    // SQLite takes no row locks, so the request for one is what can be checked.
    expect(findByPk.secondCall.args[1]).toMatchObject({
      transaction: mockTransaction,
      lock: Transaction.LOCK.UPDATE,
    });
    expect(findByPk.secondCall.calledBefore((EventInstanceEntity.destroy as sinon.SinonStub).firstCall)).toBe(true);
  });

  it('should capture CalendarEvent model before deletion transaction', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const calendar = new Calendar('calendar-123', 'test-calendar');
    const eventId = '11111111-1111-4111-8111-111111111111';

    const mockEventEntity = createMockEventEntity('calendar-123', eventId);

    sandbox.stub(EventEntity, 'findByPk').resolves(mockEventEntity as any);
    sandbox.stub(eventService['calendarService'], 'getCalendar').resolves(calendar);
    sandbox.stub(eventService['calendarService'], 'userCanModifyCalendar').resolves(true);

    await eventService.deleteEvent(account, eventId);

    // toModel should be called to capture the event before deletion
    expect(mockEventEntity.toModel.calledOnce).toBe(true);
  });

  it('should throw EventNotFoundError when event does not exist', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const eventId = '00000000-0000-4000-8000-000000000000'; // Valid UUID but doesn't exist

    sandbox.stub(EventEntity, 'findByPk').resolves(null);

    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow(EventNotFoundError);
    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow(`Event with ID ${eventId} not found`);
  });

  it('should throw EventNotFoundError when event not found and calendarId provided but no remote membership', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const eventId = '22222222-2222-4222-8222-222222222222'; // Valid UUID for remote event
    const calendarId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // Valid UUID for remote calendar

    // Mock event not found locally
    sandbox.stub(EventEntity, 'findByPk').resolves(null);

    // Mock AP interface returning null (no calendar actor found)
    eventService.setActivityPubInterface({
      ...silentLifecycleRecorder,
      findCalendarActorByCalendarId: sinon.stub().resolves(null),
    } as any);

    await expect(eventService.deleteEvent(account, eventId, calendarId))
      .rejects.toThrow(EventNotFoundError);
    await expect(eventService.deleteEvent(account, eventId, calendarId))
      .rejects.toThrow(`Event with ID ${eventId} not found`);
  });

  it('should throw CalendarNotFoundError when calendar does not exist', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const eventId = '11111111-1111-4111-8111-111111111111'; // Valid UUID

    const mockEventEntity = {
      calendar_id: 'nonexistent-calendar',
      toModel: sandbox.stub().returns(new CalendarEvent(eventId)),
    };

    sandbox.stub(EventEntity, 'findByPk').resolves(mockEventEntity as any);
    sandbox.stub(eventService['calendarService'], 'getCalendar').resolves(null);

    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow(CalendarNotFoundError);
    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow(`Calendar not found for event ${eventId}`);
  });

  it('should throw InsufficientCalendarPermissionsError when user cannot modify calendar', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const calendar = new Calendar('calendar-123', 'test-calendar');
    const eventId = '11111111-1111-4111-8111-111111111111'; // Valid UUID

    const mockEventEntity = {
      calendar_id: 'calendar-123',
      toModel: sandbox.stub().returns(new CalendarEvent(eventId)),
    };

    sandbox.stub(EventEntity, 'findByPk').resolves(mockEventEntity as any);
    sandbox.stub(eventService['calendarService'], 'getCalendar').resolves(calendar);
    sandbox.stub(eventService['calendarService'], 'userCanModifyCalendar').resolves(false);

    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow(InsufficientCalendarPermissionsError);
    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow(`User does not have permission to delete events in calendar ${calendar.urlName}`);
  });

  it('should throw InsufficientCalendarPermissionsError when trying to delete remote event', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const eventId = '22222222-2222-4222-8222-222222222222'; // Valid UUID for remote event

    // Mock a remote event (calendar_id is null for remote events stored locally)
    const mockEventEntity = {
      calendar_id: null,
    };

    sandbox.stub(EventEntity, 'findByPk').resolves(mockEventEntity as any);

    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow(InsufficientCalendarPermissionsError);
    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow('Cannot delete remote events through this method - use deleteRemoteEvent');
  });

  it('should propagate database errors thrown inside the transaction', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const calendar = new Calendar('calendar-123', 'test-calendar');
    const eventId = '11111111-1111-4111-8111-111111111111'; // Valid UUID

    const mockEventEntity = {
      calendar_id: 'calendar-123',
      destroy: sandbox.stub().rejects(new Error('Database error')),
      toModel: sandbox.stub().returns(new CalendarEvent(eventId)),
    };

    sandbox.stub(EventEntity, 'findByPk').resolves(mockEventEntity as any);
    sandbox.stub(eventService['calendarService'], 'getCalendar').resolves(calendar);
    sandbox.stub(eventService['calendarService'], 'userCanModifyCalendar').resolves(true);

    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow('Database error');

    expect(transactionStub.calledOnce).toBe(true);
  });

  it('should include all related entities when finding the event', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const eventId = '11111111-1111-4111-8111-111111111111'; // Valid UUID

    const findByPkStub = sandbox.stub(EventEntity, 'findByPk').resolves(null);

    await expect(eventService.deleteEvent(account, eventId))
      .rejects.toThrow(EventNotFoundError);

    expect(findByPkStub.calledWith(eventId, {
      include: [EventContentEntity, LocationEntity, EventScheduleEntity, MediaEntity],
    })).toBe(true);
  });

  it('should handle deletion of event with no related data', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const calendar = new Calendar('calendar-123', 'test-calendar');
    const eventId = '11111111-1111-4111-8111-111111111111'; // Valid UUID

    const mockEventEntity = createMockEventEntity('calendar-123', eventId);

    sandbox.stub(EventEntity, 'findByPk').resolves(mockEventEntity as any);
    sandbox.stub(eventService['calendarService'], 'getCalendar').resolves(calendar);
    sandbox.stub(eventService['calendarService'], 'userCanModifyCalendar').resolves(true);

    // Make related entity deletions resolve to 0 (no records deleted)
    (EventContentEntity.destroy as sinon.SinonStub).resolves(0);
    (EventScheduleEntity.destroy as sinon.SinonStub).resolves(0);
    (EventCategoryAssignmentEntity.destroy as sinon.SinonStub).resolves(0);

    await eventService.deleteEvent(account, eventId);

    // Should still proceed with main event deletion
    expect(mockEventEntity.destroy.calledWith({ transaction: mockTransaction })).toBe(true);
    expect(transactionStub.calledOnce).toBe(true);
  });

  it('should verify calendar service calls with correct parameters', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const calendar = new Calendar('calendar-123', 'test-calendar');
    const eventId = '11111111-1111-4111-8111-111111111111'; // Valid UUID

    const mockEventEntity = createMockEventEntity('calendar-123', eventId);

    sandbox.stub(EventEntity, 'findByPk').resolves(mockEventEntity as any);
    const getCalendarStub = sandbox.stub(eventService['calendarService'], 'getCalendar').resolves(calendar);
    const userCanModifyStub = sandbox.stub(eventService['calendarService'], 'userCanModifyCalendar').resolves(true);

    await eventService.deleteEvent(account, eventId);

    expect(getCalendarStub.calledWith('calendar-123')).toBe(true);
    expect(userCanModifyStub.calledWith(account, calendar)).toBe(true);
  });

  it('should call deleteRemoteEventViaActivityPub when event not found locally but valid remote membership exists', async () => {
    const account = new Account('account-123', 'test@example.com', 'test@example.com');
    const eventId = '22222222-2222-4222-8222-222222222222'; // Valid UUID for remote event
    // calendarId is the remote calendar's UUID (e.g., Alpha's CalendarEntity.id)
    const calendarId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    // Mock event not found locally
    sandbox.stub(EventEntity, 'findByPk').resolves(null);

    // Mock CalendarActor returned by AP interface
    const mockCalendarActorModel = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      actorType: 'remote' as const,
      calendarId: null,
      remoteCalendarId: calendarId,
      actorUri: 'https://remote.example.com/calendars/test-calendar',
      remoteDisplayName: 'Test Remote Calendar',
      remoteDomain: 'remote.example.com',
      inboxUrl: 'https://remote.example.com/inbox',
      sharedInboxUrl: null,
      lastFetched: new Date(),
      publicKey: 'mock-public-key',
      privateKey: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    // Inject mock AP interface that returns the CalendarActor model
    const findCalendarActorStub = sinon.stub().resolves(mockCalendarActorModel);
    eventService.setActivityPubInterface({
      ...silentLifecycleRecorder,
      findCalendarActorByCalendarId: findCalendarActorStub,
    } as any);

    // Mock the calendarActor entity on the membership (loaded via Sequelize association)
    const mockCalendarActorEntity = {
      ...mockCalendarActorModel,
      toModel: sandbox.stub().returns(mockCalendarActorModel),
    };

    // Mock remote membership found using the CalendarActor's id (not calendarId directly)
    const mockRemoteMembership = {
      account_id: 'account-123',
      calendar_actor_id: mockCalendarActorModel.id,
      calendar_id: null,
      role: 'editor',
      calendarActor: mockCalendarActorEntity,
    };

    sandbox.stub(CalendarMemberEntity, 'findOne').resolves(mockRemoteMembership as any);

    // Stub the private deleteRemoteEventViaActivityPub method
    const deleteRemoteStub = sandbox.stub(eventService as unknown as { deleteRemoteEventViaActivityPub: EventService['deleteRemoteEventViaActivityPub'] }, 'deleteRemoteEventViaActivityPub').resolves();

    // Call deleteEvent with calendarId (the remote calendar's UUID)
    await eventService.deleteEvent(account, eventId, calendarId);

    // Verify AP interface was called with the calendarId
    expect(findCalendarActorStub.calledWith(calendarId)).toBe(true);

    // Verify CalendarMemberEntity.findOne was called with the CalendarActor's id
    // (not calendarId directly, which was the old buggy behavior)
    expect((CalendarMemberEntity.findOne as sinon.SinonStub).calledWith({
      where: {
        account_id: account.id,
        calendar_actor_id: mockCalendarActorModel.id,
        calendar_id: null,
      },
      include: [{ association: 'calendarActor' }],
    })).toBe(true);

    // Verify deleteRemoteEventViaActivityPub was called with correct parameters
    expect(deleteRemoteStub.calledOnce).toBe(true);
    expect(deleteRemoteStub.firstCall.args[0]).toEqual(account);
    expect(deleteRemoteStub.firstCall.args[1]).toEqual(mockCalendarActorModel);
    expect(deleteRemoteStub.firstCall.args[2]).toEqual(eventId);
  });
});
