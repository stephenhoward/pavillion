// filepath: /Users/stephen/dev/pavillion/src/client/test/service/calendar.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import axios from 'axios';
import CalendarService from '@/client/service/calendar';
import ModelService from '@/client/service/models';
import { Calendar } from '@/common/model/calendar';
import { EmptyValueError, UnknownError, AccountInviteAlreadyExistsError, AccountInvitationPermissionError } from '@/common/exceptions';
import { ValidationError } from '@/common/exceptions/base';
import { RateLimitError } from '@/common/exceptions/report';
import {
  UrlNameAlreadyExistsError,
  InvalidUrlNameError,
  CalendarNotFoundError,
  CalendarExportError,
} from '@/common/exceptions/calendar';
import { CalendarEditorPermissionError, EditorAlreadyExistsError, EditorNotFoundError } from '@/common/exceptions/editor';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { createPinia, setActivePinia } from 'pinia';
import { CalendarInfo } from '@/common/model/calendar_info';

// Mock axios
vi.mock('axios');

describe('ensureCalendarsLoaded', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;

  beforeEach(() => {
    mockStore = {
      setCalendarInfos: sandbox.stub(),
      calendarInfos: [],
      calendars: [],
      loaded: false,
    };
    service = new CalendarService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should fetch once, store CalendarInfo and dedupe concurrent calls', async () => {
    const listStub = sandbox.stub(ModelService, 'listModels').resolves({
      items: [
        { id: 'o1', urlName: 'owned-one', userRelationship: 'owner' },
        { id: 'e1', urlName: 'edited-one', userRelationship: 'editor' },
      ],
    });
    const [a, b] = await Promise.all([service.ensureCalendarsLoaded(), service.ensureCalendarsLoaded()]);
    expect(a).toBe(b);
    sinon.assert.calledOnce(listStub);
    sinon.assert.calledOnce(mockStore.setCalendarInfos);
    expect(mockStore.setCalendarInfos.firstCall.args[0][1].isEditor).toBe(true);
  });

  it('should return the store when already loaded', async () => {
    mockStore.loaded = true;
    mockStore.calendarInfos = [];
    const listStub = sandbox.stub(ModelService, 'listModels');
    const result = await service.ensureCalendarsLoaded();
    sinon.assert.notCalled(listStub);
    expect(result).toBe(mockStore.calendarInfos);
  });

  it('should refetch on forceLoad', async () => {
    mockStore.loaded = true;
    const listStub = sandbox.stub(ModelService, 'listModels').resolves({ items: [] });
    await service.ensureCalendarsLoaded(true);
    sinon.assert.calledOnce(listStub);
  });

  it('should rethrow when loading calendars fails and not cache the failure', async () => {
    const listStub = sandbox.stub(ModelService, 'listModels');
    listStub.onFirstCall().rejects(new Error('API Error'));
    listStub.onSecondCall().resolves({ items: [] });

    await expect(service.ensureCalendarsLoaded()).rejects.toThrow('API Error');
    sinon.assert.notCalled(mockStore.setCalendarInfos);

    await service.ensureCalendarsLoaded();
    sinon.assert.calledTwice(listStub);
  });

  it('should return bare calendars from loadCalendars', async () => {
    mockStore.loaded = true;
    mockStore.calendars = [new Calendar('o1', 'owned-one')];
    const result = await service.loadCalendars();
    expect(result[0].id).toBe('o1');
  });
});

describe('createCalendar', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;
  let mockCreateModel: sinon.SinonStub;

  beforeEach(() => {
    // Create a mock store before each test
    mockStore = {
      addCalendar: sandbox.stub(),
    };
    // Stub the useCalendarStore function to always return our mock
    service = new CalendarService(mockStore);
    mockCreateModel = sandbox.stub(ModelService, 'createModel');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should create a calendar with valid url name', async () => {
    // Arrange
    const urlName = 'test-calendar';
    mockCreateModel.resolves({ id: 'cal1', urlName });

    // Act
    const result = await service.createCalendar(urlName);

    // Assert
    expect(mockCreateModel.calledOnce).toBe(true);
    const calendarArg = mockCreateModel.firstCall.args[0];
    expect(calendarArg.urlName).toBe(urlName);
    expect(mockCreateModel.firstCall.args[1]).toBe('/api/v1/calendars');
    expect(result.urlName).toBe(urlName);
    expect(mockStore.addCalendar.called).toBe(true);
  });

  it('should send title as content when provided', async () => {
    // Arrange
    const urlName = 'test-calendar';
    const title = 'My Test Calendar';
    mockCreateModel.resolves({ id: 'cal1', urlName });

    // Act
    await service.createCalendar(urlName, title);

    // Assert
    expect(mockCreateModel.calledOnce).toBe(true);
    const calendarArg = mockCreateModel.firstCall.args[0];
    expect(calendarArg.urlName).toBe(urlName);
    // Verify that content was set on the Calendar model
    expect(calendarArg.content('en').name).toBe(title);
  });

  it('should send trimmed description beside the title in English content', async () => {
    mockCreateModel.resolves({ id: 'cal1', urlName: 'test-calendar' });

    await service.createCalendar('test-calendar', 'My Test Calendar', '  Events in the park  ');

    const body = mockCreateModel.firstCall.args[0].toObject();
    expect(body.content.en.name).toBe('My Test Calendar');
    expect(body.content.en.description).toBe('Events in the park');
  });

  it('should send the same body as without a description when the description is blank', async () => {
    mockCreateModel.resolves({ id: 'cal1', urlName: 'test-calendar' });

    await service.createCalendar('test-calendar', 'My Test Calendar');
    await service.createCalendar('test-calendar', 'My Test Calendar', '   ');
    await service.createCalendar('test-calendar', undefined, '');

    const withoutDescription = mockCreateModel.firstCall.args[0].toObject();
    const blankDescription = mockCreateModel.secondCall.args[0].toObject();
    const noTitleBlankDescription = mockCreateModel.thirdCall.args[0].toObject();
    expect(blankDescription).toEqual(withoutDescription);
    expect(blankDescription.content.en.description).toBe('');
    expect(noTitleBlankDescription.content).toEqual({});
  });

  it('should throw EmptyValueError when url name is empty', async () => {
    // Act & Assert
    await expect(service.createCalendar('')).rejects.toThrow(EmptyValueError);
    expect(mockCreateModel.called).toBe(false);
  });

  it('should throw EmptyValueError when url name is only whitespace', async () => {
    // Act & Assert
    await expect(service.createCalendar('   ')).rejects.toThrow(EmptyValueError);
    expect(mockCreateModel.called).toBe(false);
  });

  it('should handle UrlNameAlreadyExistsError from API', async () => {
    // Arrange
    const urlName = 'existing-calendar';
    mockCreateModel.rejects({
      response: { data: { errorName: 'UrlNameAlreadyExistsError' } },
    });

    // Act & Assert
    await expect(service.createCalendar(urlName)).rejects.toThrow(UrlNameAlreadyExistsError);
    expect(mockCreateModel.called).toBe(true);
  });

  it('should handle InvalidUrlNameError from API', async () => {
    // Arrange
    mockCreateModel.rejects({
      response: { data: { errorName: 'InvalidUrlNameError' } },
    });

    // Act & Assert
    await expect(service.createCalendar('invalid-name')).rejects.toThrow(InvalidUrlNameError);
    expect(mockCreateModel.called).toBe(true);
  });

  it('should throw UnknownError for unexpected errors', async () => {
    // Arrange
    mockCreateModel.rejects(new Error('Unexpected error'));

    // Act & Assert
    await expect(service.createCalendar('test-calendar')).rejects.toThrow(UnknownError);
    expect(mockCreateModel.called).toBe(true);
  });
});

describe('getCalendarByUrlName', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;

  beforeEach(() => {
    // Create a mock store before each test
    mockStore = {
      getCalendarByUrlName: sandbox.stub(),
    };
    service = new CalendarService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should return calendar from store if found', async () => {
    // Arrange
    const urlName = 'test-calendar';
    const mockCalendar = new Calendar('cal1', urlName);
    mockStore.getCalendarByUrlName.returns(mockCalendar);
    const loadCalendarsStub = sandbox.stub(service, 'loadCalendars').resolves([mockCalendar]);

    // Act
    const result = await service.getCalendarByUrlName(urlName);

    // Assert
    sinon.assert.called(loadCalendarsStub);
    sinon.assert.calledWith(mockStore.getCalendarByUrlName, urlName);
    expect(result).toBe(mockCalendar);
  });

  it('should return null if calendar not found', async () => {
    // Arrange
    const urlName = 'non-existent-calendar';
    mockStore.getCalendarByUrlName.returns(null);
    const loadCalendarsStub = sandbox.stub(service, 'loadCalendars').resolves([]);

    // Act
    const result = await service.getCalendarByUrlName(urlName);

    // Assert
    sinon.assert.called(loadCalendarsStub);
    sinon.assert.calledWith(mockStore.getCalendarByUrlName, urlName);
    expect(result).toBeNull();
  });
});

describe('updateCalendar', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;
  let mockUpdate: sinon.SinonStub;

  beforeEach(() => {
    // Create a mock store before each test
    mockStore = {
      updateCalendar: sandbox.stub(),
    };
    // Stub the useCalendarStore function to always return our mock
    service = new CalendarService(mockStore);
    mockUpdate = sandbox.stub(ModelService,'updateModel');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should update an existing calendar', async () => {
    // Arrange
    const calendar = new Calendar('cal1', 'updated-calendar');
    const mockUpdatedCalendar = { id: 'cal1', urlName: 'updated-calendar' };
    mockUpdate.resolves(mockUpdatedCalendar);

    // Act
    const result = await service.updateCalendar(calendar);

    // Assert
    sinon.assert.calledWith(
      ModelService.updateModel as sinon.SinonStub,
      calendar,
      '/api/v1/calendars',
    );
    expect(result.id).toBe('cal1');
    expect(mockStore.updateCalendar.called).toBe(true);
  });

  it('should throw an error when updating calendar fails', async () => {
    // Arrange
    mockUpdate.rejects(new Error('API Error'));

    // Act & Assert
    await expect(service.updateCalendar(new Calendar('cal1', 'updated-calendar'))).rejects.toThrow('API Error');
  });
});

describe('deleteCalendar', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;
  let deleteModel: sinon.SinonStub;

  beforeEach(() => {
    // Create a mock store before each test
    mockStore = {
      removeCalendar: sandbox.stub(),
    };
    // Stub the useCalendarStore function to always return our mock
    service = new CalendarService(mockStore);
    deleteModel = sandbox.stub(ModelService,'deleteModel');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should delete a calendar', async () => {
    // Arrange
    deleteModel.resolves({ success: true });

    // Act
    await service.deleteCalendar(new Calendar('cal1', 'delete-me'));

    // Assert
    expect(deleteModel.called).toBe(true);
    expect(mockStore.removeCalendar.called).toBe(true);
  });

  it('should throw an error when deleting calendar fails', async () => {
    // Arrange
    deleteModel.rejects(new Error('API Error'));

    // Act & Assert
    await expect(service.deleteCalendar(new Calendar('cal1', 'delete-me'))).rejects.toThrow('API Error');
  });
});

describe('listCalendarEditors', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;

  beforeEach(() => {
    mockStore = {};
    service = new CalendarService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
    vi.clearAllMocks();
  });



  it('should handle enhanced response format with active editors and pending invitations', async () => {
    // Arrange
    const calendarId = 'cal1';
    const enhancedData = {
      activeEditors: [
        { id: 'editor1', calendarId, email: 'user1' },
        { id: 'editor2', calendarId, email: 'user2' },
      ],
      pendingInvitations: [
        { id: 'inv1', accountId: 'user3@example.com', email: 'user3@example.com', status: 'pending' },
        { id: 'inv2', accountId: 'user4@example.com', email: 'user4@example.com', status: 'pending' },
      ],
    };
    const axiosGet = vi.mocked(axios.get);
    axiosGet.mockResolvedValue({ data: enhancedData });

    // Act
    const result = await service.listCalendarEditors(calendarId);

    // Assert
    expect(axiosGet).toHaveBeenCalledWith(`/api/v1/calendars/${calendarId}/editors`);
    expect(result.activeEditors).toHaveLength(2);
    expect(result.activeEditors[0].email).toBe('user1');
    expect(result.activeEditors[1].email).toBe('user2');
    expect(result.pendingInvitations).toHaveLength(2);
    expect(result.pendingInvitations[0].email).toBe('user3@example.com');
    expect(result.pendingInvitations[1].email).toBe('user4@example.com');
  });

  it('should handle enhanced response format with only active editors', async () => {
    // Arrange
    const calendarId = 'cal1';
    const enhancedData = {
      activeEditors: [
        { id: 'editor1', calendarId, email: 'user1' },
      ],
      pendingInvitations: [],
    };
    const axiosGet = vi.mocked(axios.get);
    axiosGet.mockResolvedValue({ data: enhancedData });

    // Act
    const result = await service.listCalendarEditors(calendarId);

    // Assert
    expect(result.activeEditors).toHaveLength(1);
    expect(result.activeEditors[0].email).toBe('user1');
    expect(result.pendingInvitations).toEqual([]);
  });

  it('should handle enhanced response format with only pending invitations', async () => {
    // Arrange
    const calendarId = 'cal1';
    const enhancedData = {
      activeEditors: [],
      pendingInvitations: [
        { id: 'inv1', accountId: 'user3@example.com', email: 'user3@example.com', status: 'pending' },
      ],
    };
    const axiosGet = vi.mocked(axios.get);
    axiosGet.mockResolvedValue({ data: enhancedData });

    // Act
    const result = await service.listCalendarEditors(calendarId);

    // Assert
    expect(result.activeEditors).toEqual([]);
    expect(result.pendingInvitations).toHaveLength(1);
    expect(result.pendingInvitations[0].email).toBe('user3@example.com');
  });

  it('should handle permission error when listing editors', async () => {
    // Arrange
    const calendarId = 'cal1';
    const axiosGet = vi.mocked(axios.get);
    axiosGet.mockRejectedValue({
      response: {
        data: { errorName: 'CalendarEditorPermissionError' },
      },
    });

    // Act & Assert
    await expect(service.listCalendarEditors(calendarId))
      .rejects.toThrow(CalendarEditorPermissionError);
  });

  it('should handle calendar not found error when listing editors', async () => {
    // Arrange
    const calendarId = 'nonexistent';
    const axiosGet = vi.mocked(axios.get);
    axiosGet.mockRejectedValue({
      response: {
        data: { errorName: 'CalendarNotFoundError' },
      },
    });

    // Act & Assert
    await expect(service.listCalendarEditors(calendarId))
      .rejects.toThrow(CalendarNotFoundError);
  });
});

describe('grantEditAccess', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;

  beforeEach(() => {
    mockStore = {};
    service = new CalendarService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
    vi.clearAllMocks();
  });

  it('should grant edit access successfully', async () => {
    // Arrange
    const calendarId = 'cal1';
    const email = 'user1';
    const editorData = { id: 'editor1', calendarId, email };
    const axiosPost = vi.mocked(axios.post);
    axiosPost.mockResolvedValue({ data: editorData });

    // Act
    const result = await service.grantEditAccess(calendarId, email);

    // Assert
    expect(axiosPost).toHaveBeenCalledWith(`/api/v1/calendars/${calendarId}/editors`, { email });
    expect(result.email).toBe(email);
    expect(result.calendarId).toBe(calendarId);
  });

  it('should throw EmptyValueError when email is empty', async () => {
    // Act & Assert
    await expect(service.grantEditAccess('cal1', '')).rejects.toThrow('email is empty');
  });

  it('should throw EmptyValueError when email is only whitespace', async () => {
    // Act & Assert
    await expect(service.grantEditAccess('cal1', '   ')).rejects.toThrow('email is empty');
  });

  it('should handle editor already exists error', async () => {
    // Arrange
    const calendarId = 'cal1';
    const accountId = 'user1';
    const axiosPost = vi.mocked(axios.post);
    axiosPost.mockRejectedValue({
      response: {
        data: { errorName: 'EditorAlreadyExistsError' },
      },
    });

    // Act & Assert
    await expect(service.grantEditAccess(calendarId, accountId))
      .rejects.toThrow(EditorAlreadyExistsError);
  });

  it('should handle duplicate invitation error', async () => {
    // Arrange: backend now returns errorName: 'AccountInviteAlreadyExistsError'
    const calendarId = 'cal1';
    const email = 'pending@example.com';
    const axiosPost = vi.mocked(axios.post);
    axiosPost.mockRejectedValue({
      response: {
        data: {
          error: 'An invitation has already been sent to this email address',
          errorName: 'AccountInviteAlreadyExistsError',
        },
      },
    });

    // Act & Assert
    await expect(service.grantEditAccess(calendarId, email))
      .rejects.toThrow(AccountInviteAlreadyExistsError);
  });

  it.each([
    { status: 403, errorName: 'AccountInvitationPermissionError', expected: AccountInvitationPermissionError },
    { status: 400, errorName: 'ValidationError', expected: ValidationError },
    { status: 403, errorName: 'CalendarEditorPermissionError', expected: CalendarEditorPermissionError },
    { status: 404, errorName: 'CalendarNotFoundError', expected: CalendarNotFoundError },
    { status: 429, errorName: 'RateLimitError', expected: RateLimitError },
    { status: 409, errorName: 'EditorAlreadyExistsError', expected: EditorAlreadyExistsError },
  ])('maps an $errorName response to its own error class', async ({ status, errorName, expected }) => {
    // Arrange: the status is what the server sends; the mapping keys on errorName alone
    const axiosPost = vi.mocked(axios.post);
    axiosPost.mockRejectedValue({
      response: {
        status,
        data: { error: 'refused', errorName },
      },
    });

    // Act
    const error = await service.grantEditAccess('cal1', 'new@example.com').catch((e: unknown) => e);

    // Assert: the name check fails on an assertion even if the class itself is missing
    expect(error).toMatchObject({ name: errorName });
    expect(error).toBeInstanceOf(expected);
  });

  it('does not alias a generic ForbiddenError to an editor error', async () => {
    // Pins the decision to fix the wire name on the server rather than alias it here
    vi.mocked(axios.post).mockRejectedValue({
      response: { status: 403, data: { error: 'refused', errorName: 'ForbiddenError' } },
    });

    const error = await service.grantEditAccess('cal1', 'new@example.com').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnknownError);
  });

  it('should handle permission error when granting access', async () => {
    // Arrange
    const calendarId = 'cal1';
    const email = 'user1';
    const axiosPost = vi.mocked(axios.post);
    axiosPost.mockRejectedValue({
      response: {
        data: { errorName: 'CalendarEditorPermissionError' },
      },
    });

    // Act & Assert
    await expect(service.grantEditAccess(calendarId, email))
      .rejects.toThrow(CalendarEditorPermissionError);
  });
});

describe('revokeEditAccess', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;

  beforeEach(() => {
    mockStore = {};
    service = new CalendarService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
    vi.clearAllMocks();
  });

  it('should revoke edit access successfully', async () => {
    // Arrange
    const calendarId = 'cal1';
    const editorId = 'editor1';
    const axiosDelete = vi.mocked(axios.delete);
    axiosDelete.mockResolvedValue({});

    // Act
    await service.revokeEditAccess(calendarId, editorId);

    // Assert
    expect(axiosDelete).toHaveBeenCalledWith(`/api/v1/calendars/${calendarId}/editors/${editorId}`);
  });

  it('should throw EmptyValueError when editorId is empty', async () => {
    // Act & Assert
    await expect(service.revokeEditAccess('cal1', '')).rejects.toThrow('editorId is empty');
  });

  it('should throw EmptyValueError when editorId is only whitespace', async () => {
    // Act & Assert
    await expect(service.revokeEditAccess('cal1', '   ')).rejects.toThrow('editorId is empty');
  });

  it('should handle editor not found error', async () => {
    // Arrange
    const calendarId = 'cal1';
    const email = 'user1';
    const axiosDelete = vi.mocked(axios.delete);
    axiosDelete.mockRejectedValue({
      response: {
        data: { errorName: 'EditorNotFoundError' },
      },
    });

    // Act & Assert
    await expect(service.revokeEditAccess(calendarId, email))
      .rejects.toThrow(EditorNotFoundError);
  });

  it('should handle permission error when revoking access', async () => {
    // Arrange
    const calendarId = 'cal1';
    const editorId = 'user1';
    const axiosDelete = vi.mocked(axios.delete);
    axiosDelete.mockRejectedValue({
      response: {
        data: { errorName: 'CalendarEditorPermissionError' },
      },
    });

    // Act & Assert
    await expect(service.revokeEditAccess(calendarId, editorId))
      .rejects.toThrow(CalendarEditorPermissionError);
  });
});

describe('leaveCalendar', () => {
  const art = new Calendar('cal-art', 'art');
  const river = new Calendar('cal-river', 'river');
  let store: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;

  function signInAs(id: string) {
    localStorage.setItem('jw_token', JSON.stringify({
      id, email: `${id}@example.com`, isAdmin: false, exp: Math.floor(Date.now() / 1000) + 3600,
    }));
  }

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    store = useCalendarStore();
    store.setCalendarInfos([new CalendarInfo(art, 'editor'), new CalendarInfo(river, 'owner')], 'acct-1');
    service = new CalendarService(store);
  });

  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('revokes the signed-in account\'s own edit access, without listing editors', async () => {
    signInAs('acct-1');
    vi.mocked(axios.delete).mockResolvedValue({});

    await service.leaveCalendar(art);

    expect(axios.delete).toHaveBeenCalledWith('/api/v1/calendars/cal-art/editors/acct-1');
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('drops the calendar from the store and forgets it as the current calendar', async () => {
    signInAs('acct-1');
    store.setSelectedCalendar('cal-art');
    vi.mocked(axios.delete).mockResolvedValue({});

    await service.leaveCalendar(art);

    expect(store.calendarInfos.map((info) => info.calendar.id)).toEqual(['cal-river']);
    expect(store.selectedCalendarId).toBeNull();
  });

  it('keeps another current calendar selected', async () => {
    signInAs('acct-1');
    store.setSelectedCalendar('cal-river');
    vi.mocked(axios.delete).mockResolvedValue({});

    await service.leaveCalendar(art);

    expect(store.selectedCalendarId).toBe('cal-river');
  });

  it('leaves the store untouched when the server refuses', async () => {
    signInAs('acct-1');
    store.setSelectedCalendar('cal-art');
    vi.mocked(axios.delete).mockRejectedValue({
      response: { data: { errorName: 'CalendarEditorPermissionError' } },
    });

    await expect(service.leaveCalendar(art)).rejects.toThrow(CalendarEditorPermissionError);
    expect(store.calendarInfos).toHaveLength(2);
    expect(store.selectedCalendarId).toBe('cal-art');
  });

  it('sends nothing when no account is signed in', async () => {
    await expect(service.leaveCalendar(art)).rejects.toThrow(EmptyValueError);
    expect(axios.delete).not.toHaveBeenCalled();
    expect(store.calendarInfos).toHaveLength(2);
  });
});

describe('cancelInvitation', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;

  beforeEach(() => {
    mockStore = {};
    service = new CalendarService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
    vi.clearAllMocks();
  });

  it('should cancel invitation successfully', async () => {
    // Arrange
    const calendarId = 'cal1';
    const invitationId = 'inv1';
    const axiosDelete = vi.mocked(axios.delete);
    axiosDelete.mockResolvedValue({});

    // Act
    await service.cancelInvitation(calendarId, invitationId);

    // Assert
    expect(axiosDelete).toHaveBeenCalledWith(`/api/v1/calendars/${calendarId}/invitations/${invitationId}`);
  });

  it('should handle errors when canceling invitation', async () => {
    // Arrange
    const calendarId = 'cal1';
    const invitationId = 'inv1';
    const axiosDelete = vi.mocked(axios.delete);
    axiosDelete.mockRejectedValue({
      response: {
        data: { errorName: 'CalendarEditorPermissionError' },
      },
    });

    // Act & Assert
    await expect(service.cancelInvitation(calendarId, invitationId))
      .rejects.toThrow(CalendarEditorPermissionError);
  });

  it('should handle network errors when canceling invitation', async () => {
    // Arrange
    const calendarId = 'cal1';
    const invitationId = 'inv1';
    const axiosDelete = vi.mocked(axios.delete);
    axiosDelete.mockRejectedValue(new Error('Network error'));

    // Act & Assert
    await expect(service.cancelInvitation(calendarId, invitationId))
      .rejects.toThrow(UnknownError);
  });
});

describe('resendInvitation', () => {
  const sandbox = sinon.createSandbox();
  let mockStore: ReturnType<typeof useCalendarStore>;
  let service: CalendarService;

  beforeEach(() => {
    mockStore = {};
    service = new CalendarService(mockStore);
  });

  afterEach(() => {
    sandbox.restore();
    vi.clearAllMocks();
  });

  it('should resend invitation successfully', async () => {
    // Arrange
    const calendarId = 'cal1';
    const invitationId = 'inv1';
    const axiosPost = vi.mocked(axios.post);
    axiosPost.mockResolvedValue({});

    // Act
    await service.resendInvitation(calendarId, invitationId);

    // Assert
    expect(axiosPost).toHaveBeenCalledWith(`/api/v1/calendars/${calendarId}/invitations/${invitationId}/resend`);
  });

  it('should handle errors when resending invitation', async () => {
    // Arrange
    const calendarId = 'cal1';
    const invitationId = 'inv1';
    const axiosPost = vi.mocked(axios.post);
    axiosPost.mockRejectedValue({
      response: {
        data: { errorName: 'CalendarEditorPermissionError' },
      },
    });

    // Act & Assert
    await expect(service.resendInvitation(calendarId, invitationId))
      .rejects.toThrow(CalendarEditorPermissionError);
  });

  it('should handle network errors when resending invitation', async () => {
    // Arrange
    const calendarId = 'cal1';
    const invitationId = 'inv1';
    const axiosPost = vi.mocked(axios.post);
    axiosPost.mockRejectedValue(new Error('Network error'));

    // Act & Assert
    await expect(service.resendInvitation(calendarId, invitationId))
      .rejects.toThrow(UnknownError);
  });
});

describe('getExportLanguages', () => {
  let service: CalendarService;

  beforeEach(() => {
    service = new CalendarService({} as ReturnType<typeof useCalendarStore>);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should request the calendar\'s export languages and return them in order', async () => {
    const axiosGet = vi.mocked(axios.get);
    axiosGet.mockResolvedValue({ data: { languages: ['en', 'es', 'fr'] } });

    const languages = await service.getExportLanguages('cal1');

    expect(axiosGet).toHaveBeenCalledWith('/api/v1/calendars/cal1/export/languages');
    expect(languages).toEqual(['en', 'es', 'fr']);
  });

  it.each([
    ['an empty list', { languages: [] }],
    ['a missing list', {}],
    ['a list with a non-string entry', { languages: ['en', 4] }],
    ['a body that is not an object', 'oops'],
  ])('should throw UnknownError for %s', async (_label, data) => {
    vi.mocked(axios.get).mockResolvedValue({ data });

    await expect(service.getExportLanguages('cal1')).rejects.toThrow(UnknownError);
  });

  it.each([
    ['ValidationError', ValidationError],
    ['CalendarEditorPermissionError', CalendarEditorPermissionError],
    ['CalendarNotFoundError', CalendarNotFoundError],
    ['RateLimitError', RateLimitError],
  ])('should map %s to its typed exception', async (errorName, ErrorClass) => {
    vi.mocked(axios.get).mockRejectedValue({ response: { data: { errorName } } });

    await expect(service.getExportLanguages('cal1')).rejects.toThrow(ErrorClass);
  });

  it('should throw UnknownError for a failure with no known errorName', async () => {
    vi.mocked(axios.get).mockRejectedValue(new Error('Network error'));

    await expect(service.getExportLanguages('cal1')).rejects.toThrow(UnknownError);
  });
});

describe('exportCalendar', () => {
  let service: CalendarService;

  beforeEach(() => {
    service = new CalendarService({} as ReturnType<typeof useCalendarStore>);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should request the export in the chosen language and return the body and event count', async () => {
    const axiosGet = vi.mocked(axios.get);
    axiosGet.mockResolvedValue({
      data: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      headers: { 'x-pavillion-event-count': '3' },
    });

    const result = await service.exportCalendar('cal1', 'es');

    expect(axiosGet).toHaveBeenCalledWith('/api/v1/calendars/cal1/export', { params: { lang: 'es' } });
    expect(result).toEqual({ ics: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', eventCount: 3, filename: 'calendar-es.ics' });
  });

  it('should report a zero event count as 0', async () => {
    vi.mocked(axios.get).mockResolvedValue({ data: 'BEGIN:VCALENDAR', headers: { 'x-pavillion-event-count': '0' } });

    const result = await service.exportCalendar('cal1', 'en');

    expect(result.eventCount).toBe(0);
  });

  it.each([
    ['missing', {}],
    ['not a number', { 'x-pavillion-event-count': 'many' }],
    ['empty', { 'x-pavillion-event-count': '' }],
  ])('should report a %s event count header as null', async (_label, headers) => {
    vi.mocked(axios.get).mockResolvedValue({ data: 'BEGIN:VCALENDAR', headers });

    const result = await service.exportCalendar('cal1', 'en');

    expect(result.eventCount).toBeNull();
  });

  it.each([
    ['quoted filename', 'attachment; filename="my-cal-fr.ics"', 'my-cal-fr.ics'],
    ['filename* over filename', 'attachment; filename="my-cal-fr.ics"; filename*=UTF-8\'\'caf%C3%A9-fr.ics', 'café-fr.ics'],
  ])('should take the saved name from Content-Disposition: %s', async (_label, disposition, expected) => {
    vi.mocked(axios.get).mockResolvedValue({ data: 'BEGIN:VCALENDAR', headers: { 'content-disposition': disposition } });

    const result = await service.exportCalendar('cal1', 'fr');

    expect(result.filename).toBe(expected);
  });

  it.each([
    ['header missing', undefined],
    ['malformed pct-encoding', "attachment; filename*=UTF-8''%E0%A4%A.ics"],
    ['a path separator', 'attachment; filename="../evil.ics"'],
    ['a backslash', 'attachment; filename="a\\b.ics"'],
    ['not .ics', 'attachment; filename="calendar.txt"'],
  ])('should fall back to calendar-<lang>.ics when the name is unusable: %s', async (_label, disposition) => {
    vi.mocked(axios.get).mockResolvedValue({
      data: 'BEGIN:VCALENDAR',
      headers: disposition === undefined ? {} : { 'content-disposition': disposition },
    });

    const result = await service.exportCalendar('cal1', 'de');

    expect(result.filename).toBe('calendar-de.ics');
  });

  it.each([
    ['ValidationError', ValidationError],
    ['CalendarEditorPermissionError', CalendarEditorPermissionError],
    ['CalendarNotFoundError', CalendarNotFoundError],
    ['CalendarExportError', CalendarExportError],
    ['RateLimitError', RateLimitError],
  ])('should map %s to its typed exception', async (errorName, ErrorClass) => {
    vi.mocked(axios.get).mockRejectedValue({ response: { data: { errorName } } });

    await expect(service.exportCalendar('cal1', 'en')).rejects.toThrow(ErrorClass);
  });

  it('should throw UnknownError for a failure with no known errorName', async () => {
    vi.mocked(axios.get).mockRejectedValue({ response: { status: 500, data: { error: 'boom' } } });

    await expect(service.exportCalendar('cal1', 'en')).rejects.toThrow(UnknownError);
  });
});
