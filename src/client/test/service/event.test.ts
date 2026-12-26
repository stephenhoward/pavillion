import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import axios from 'axios';
import { createPinia, setActivePinia } from 'pinia';
import EventService from '@/client/service/event';
import ModelService from '@/client/service/models';
import ListResult from '@/client/service/list-result';
import { CalendarEvent } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';
import { useEventStore } from '@/client/stores/eventStore';

describe('initEvent', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useEventStore>;
  let service: EventService;

  beforeEach(() => {
    // Create a mock store before each test
    mockStore = {
      setEventsForCalendar: sandbox.stub(),
      loaded: false,
    } as any;
    // Stub the useCalendarStore function to always return our mock
    service = new EventService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should initialize a new event for a calendar', () => {
    // Arrange
    const calendar = new Calendar();
    calendar.id = 'cal123';

    // Act
    const result = service.initEvent(calendar);

    // Assert
    expect(result).toBeInstanceOf(CalendarEvent);
    expect(result.calendarId).toBe('cal123');
    expect(result.location).toBeDefined();
    expect(result.schedules.length).toBeGreaterThan(0);
  });
});

describe('loadCalendarEvents', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useEventStore>;
  let service: EventService;
  let mockListModels: sinon.SinonStub;

  beforeEach(() => {
    // Create a mock store before each test
    mockStore = {
      events: {},
      setEventsForCalendar: sandbox.stub(),
    } as any;

    // Stub the listModels method
    mockListModels = sandbox.stub(ModelService, 'listModels');

    // Create service with our mock store
    service = new EventService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should load events for a calendar and update the store', async () => {
    // Arrange
    const mockEvents = [
      { calendarId: 'c1', id: 'evt1', date: '2023-01-01' },
      { calendarId: 'c1', id: 'evt2', date: '2023-01-02' },
    ];
    mockListModels.resolves(ListResult.fromArray(mockEvents));

    // Act
    const result = await service.loadCalendarEvents('test-calendar');

    // Assert
    expect(mockListModels.calledWith('/api/v1/calendars/test-calendar/events')).toBe(true);
    expect(result.length).toBe(2);
    // Verify setEventsForCalendar was called with the calendar ID and events
    expect((mockStore.setEventsForCalendar as sinon.SinonStub).calledWith('c1')).toBe(true);
  });

  it('should clear the store when API returns empty results and calendarId is provided', async () => {
    // Arrange: API returns zero events (e.g. all filtered out by category)
    mockListModels.resolves(ListResult.fromArray([]));

    // Act
    const result = await service.loadCalendarEvents('test-calendar', undefined, 'cal-uuid-123');

    // Assert
    expect(result.length).toBe(0);
    // Verify setEventsForCalendar was called with the explicit calendarId and an empty array
    const stub = mockStore.setEventsForCalendar as sinon.SinonStub;
    expect(stub.calledOnce).toBe(true);
    expect(stub.calledWith('cal-uuid-123', sinon.match((arr: unknown[]) => arr.length === 0))).toBe(true);
  });

  it('should not update the store when API returns empty results and no calendarId is provided', async () => {
    // Arrange: API returns zero events without an explicit calendarId
    mockListModels.resolves(ListResult.fromArray([]));

    // Act
    const result = await service.loadCalendarEvents('test-calendar');

    // Assert
    expect(result.length).toBe(0);
    // Verify setEventsForCalendar was NOT called (no way to know which calendar to clear)
    expect((mockStore.setEventsForCalendar as sinon.SinonStub).called).toBe(false);
  });

  it('should prefer explicit calendarId parameter over calendarId from results', async () => {
    // Arrange: API returns events with calendarId (e.g. original owner for reposts),
    // and an explicit calendarId is also passed (the requesting calendar's UUID).
    // The explicit parameter must win so reposted events appear in the correct calendar.
    const mockEvents = [
      { calendarId: 'from-result', id: 'evt1', date: '2023-01-01' },
    ];
    mockListModels.resolves(ListResult.fromArray(mockEvents));

    // Act
    await service.loadCalendarEvents('test-calendar', undefined, 'explicit-param');

    // Assert: the explicit calendarId should take precedence over the result's calendarId
    const stub = mockStore.setEventsForCalendar as sinon.SinonStub;
    expect(stub.calledOnce).toBe(true);
    expect(stub.firstCall.args[0]).toBe('explicit-param');
  });

  it('should throw an error when loading events fails', async () => {
    // Arrange
    mockListModels.rejects(new Error('API Error'));

    // Act & Assert
    await expect(service.loadCalendarEvents('test-calendar')).rejects.toThrow('API Error');
  });
});

describe('createEvent', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useEventStore>;
  let service: EventService;
  let mockCreateModel: sinon.SinonStub;
  let mockUpdateModel: sinon.SinonStub;

  beforeEach(() => {
    // Create a mock store before each test
    mockStore = {
      addEvent: sandbox.stub(),
      updateEvent: sandbox.stub(),
    } as any;

    // Stub the ModelService methods
    mockCreateModel = sandbox.stub(ModelService, 'createModel');
    mockUpdateModel = sandbox.stub(ModelService, 'updateModel');

    // Create service with our mock store
    service = new EventService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should create a new event when the event has no ID', async () => {
    // Arrange
    const event = new CalendarEvent();
    event.calendarId = 'cal123';
    // Set name in the event content
    const content = event.content('en');
    content.name = 'New Event';

    const mockCreatedEvent = {
      id: 'evt1',
      calendarId: 'cal123',
      content: {
        en: { name: 'New Event', description: '' },
      },
    };
    mockCreateModel.resolves(mockCreatedEvent);

    // Act
    const result = await service.saveEvent(event);

    // Assert
    expect(mockCreateModel.calledWith(event, '/api/v1/events')).toBe(true);
    expect(result).toBeInstanceOf(CalendarEvent);
    expect(result.id).toBe('evt1');
    // Verify addEvent was called with calendarId and event
    expect((mockStore.addEvent as sinon.SinonStub).calledWith('cal123', sinon.match.instanceOf(CalendarEvent))).toBe(true);
  });

  it('should update an existing event when the event has an ID', async () => {
    // Arrange
    const event = new CalendarEvent();
    event.id = 'evt1';
    event.calendarId = 'cal123';
    // Set name in the event content
    const content = event.content('en');
    content.name = 'Updated Event';

    const mockUpdatedEvent = {
      id: 'evt1',
      calendarId: 'cal123',
      content: {
        en: { name: 'Updated Event', description: '' },
      },
    };
    mockUpdateModel.resolves(mockUpdatedEvent);

    // Act
    const result = await service.saveEvent(event);

    // Assert
    expect(mockUpdateModel.calledWith(event, '/api/v1/events')).toBe(true);
    expect(result).toBeInstanceOf(CalendarEvent);
    expect(result.id).toBe('evt1');
    // Verify updateEvent was called with calendarId and event
    expect((mockStore.updateEvent as sinon.SinonStub).calledWith('cal123', sinon.match.instanceOf(CalendarEvent))).toBe(true);
  });

  it('should throw an error when the event has no calendarId', async () => {
    // Arrange
    const event = new CalendarEvent();
    // Set name in the event content
    const content = event.content('en');
    content.name = 'New Event';

    // Act & Assert
    await expect(service.saveEvent(event))
      .rejects.toThrow('Event must have a calendarId');
  });

  it('should throw an error when saving the event fails', async () => {
    // Arrange
    const event = new CalendarEvent();
    event.calendarId = 'cal123';

    mockCreateModel.rejects(new Error('API Error'));

    // Act & Assert
    await expect(service.saveEvent(event)).rejects.toThrow('API Error');
  });
});

describe('cancelEvent and restoreEvent', () => {
  const sandbox = sinon.createSandbox();
  let store: ReturnType<typeof useEventStore>;
  let service: EventService;

  const storedEvent = (status: 'scheduled' | 'cancelled') =>
    CalendarEvent.fromObject({ id: 'evt1', calendarId: 'cal123', status });

  beforeEach(() => {
    setActivePinia(createPinia());
    store = useEventStore();
    service = new EventService(store);
    sandbox.stub(console, 'error');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('cancelEvent posts, stores the returned event and returns it', async () => {
    store.addEvent('cal123', storedEvent('scheduled'));
    const post = sandbox.stub(axios, 'post').resolves({ data: storedEvent('cancelled').toObject() });

    const result = await service.cancelEvent('evt1');

    expect(post.calledOnceWithExactly('/api/v1/events/evt1/cancel')).toBe(true);
    expect(result).toBeInstanceOf(CalendarEvent);
    expect(result.status).toBe('cancelled');
    expect(store.events['cal123'].map(e => [e.id, e.status])).toEqual([['evt1', 'cancelled']]);
  });

  it('restoreEvent deletes the cancellation, stores the returned event and returns it', async () => {
    store.addEvent('cal123', storedEvent('cancelled'));
    const del = sandbox.stub(axios, 'delete').resolves({ data: storedEvent('scheduled').toObject() });

    const result = await service.restoreEvent('evt1');

    expect(del.calledOnceWithExactly('/api/v1/events/evt1/cancel')).toBe(true);
    expect(result).toBeInstanceOf(CalendarEvent);
    expect(result.status).toBe('scheduled');
    expect(store.events['cal123'].map(e => [e.id, e.status])).toEqual([['evt1', 'scheduled']]);
  });

  it('cancelEvent rejects and leaves the store unchanged when the request fails', async () => {
    store.addEvent('cal123', storedEvent('scheduled'));
    sandbox.stub(axios, 'post').rejects(new Error('API Error'));

    await expect(service.cancelEvent('evt1')).rejects.toThrow('API Error');

    expect(store.events['cal123'].map(e => e.status)).toEqual(['scheduled']);
  });

  it('restoreEvent rejects and leaves the store unchanged when the request fails', async () => {
    store.addEvent('cal123', storedEvent('cancelled'));
    sandbox.stub(axios, 'delete').rejects(new Error('API Error'));

    await expect(service.restoreEvent('evt1')).rejects.toThrow('API Error');

    expect(store.events['cal123'].map(e => e.status)).toEqual(['cancelled']);
  });

  it('encodes the event id in the URL', async () => {
    const post = sandbox.stub(axios, 'post').resolves({ data: storedEvent('cancelled').toObject() });
    const del = sandbox.stub(axios, 'delete').resolves({ data: storedEvent('scheduled').toObject() });

    await service.cancelEvent('a/b');
    await service.restoreEvent('a/b');

    expect(post.firstCall.args[0]).toBe('/api/v1/events/a%2Fb/cancel');
    expect(del.firstCall.args[0]).toBe('/api/v1/events/a%2Fb/cancel');
  });
});
