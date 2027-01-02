import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import request from 'supertest';
import express from 'express';
import { EventEmitter } from 'events';

import { Account } from '@/common/model/account';
import AccountInvitation from '@/common/model/invitation';
import { CalendarEvent } from '@/common/model/events';
import { Calendar } from '@/common/model/calendar';
import { CalendarEditor } from '@/common/model/calendar_editor';
import { CalendarEditorPermissionError, EditorAlreadyExistsError, EditorNotFoundError } from '@/common/exceptions/editor';
import { EventNotFoundError, InsufficientCalendarPermissionsError, CalendarNotFoundError, MixedCalendarEventsError } from '@/common/exceptions/calendar';
import { noAccountExistsError } from '@/server/accounts/exceptions';
import { testApp, countRoutes, addRequestUser } from '@/server/common/test/lib/express';
import CalendarAPI from '@/server/calendar/api/v1';
import EventRoutes from '@/server/calendar/api/v1/events';
import EditorRoutes from '@/server/calendar/api/v1/editors';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';

describe('API v1', () => {

  it('should load routes properly', () => {
    let app = express();
    let calendarInterface = new CalendarInterface(new EventEmitter());
    expect(countRoutes(app)).toBe(0);
    CalendarAPI.install(app, calendarInterface);
    expect(countRoutes(app)).toBeGreaterThan(0);
  });
});

describe('Event API', () => {
  let routes: EventRoutes;
  let router: express.Router;
  let calendarInterface: CalendarInterface;
  let eventSandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    calendarInterface = new CalendarInterface(new EventEmitter());
    routes = new EventRoutes(calendarInterface);
    router = express.Router();
  });

  afterEach(() => {
    eventSandbox.restore();
  });

  it('listEvents: should fail without calendar', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'listEvents');
    router.get('/handler', addRequestUser, (req, res) => { routes.listEvents(req,res); });
    eventStub.resolves([]);

    const response = await request(testApp(router))
      .get('/handler');

    expect(response.status).toBe(400);
    expect(eventStub.called).toBe(false);
  });

  it('listEvents: should succeed', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'listEvents');
    let calendarStub = eventSandbox.stub(calendarInterface, 'getCalendarByName');
    calendarStub.resolves(new Calendar('id', 'test'));
    eventSandbox.stub(calendarInterface, 'userCanModifyCalendar').resolves(true);
    router.get('/handler', addRequestUser, (req, res) => {
      req.params.calendar = 'test';
      routes.listEvents(req,res);
    });
    eventStub.resolves([]);

    const response = await request(testApp(router))
      .get('/handler');

    expect(response.status).toBe(200);
    expect(eventStub.called).toBe(true);
  });

  it('listEvents: should fail without edit permissions', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'listEvents');
    let calendarStub = eventSandbox.stub(calendarInterface, 'getCalendarByName');
    let permissionStub = eventSandbox.stub(calendarInterface, 'userCanModifyCalendar');
    const calendar = new Calendar('id', 'test');
    calendarStub.resolves(calendar);
    permissionStub.resolves(false);
    router.get('/handler', addRequestUser, (req, res) => {
      req.params.calendar = 'test';
      routes.listEvents(req,res);
    });
    eventStub.resolves([]);

    const response = await request(testApp(router))
      .get('/handler');

    expect(response.status).toBe(403);
    expect(response.body.errorName).toBe('InsufficientCalendarPermissionsError');
    expect(permissionStub.calledOnce).toBe(true);
    expect(permissionStub.firstCall.args[1]).toBe(calendar);
    expect(eventStub.called).toBe(false);
  });

  it('listEvents: should fail with an unknown calendar', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'listEvents');
    let calendarStub = eventSandbox.stub(calendarInterface, 'getCalendarByName');
    let permissionStub = eventSandbox.stub(calendarInterface, 'userCanModifyCalendar');
    calendarStub.resolves(null);
    permissionStub.resolves(false);
    router.get('/handler', addRequestUser, (req, res) => {
      req.params.calendar = 'unknown';
      routes.listEvents(req,res);
    });

    const response = await request(testApp(router))
      .get('/handler');

    expect(response.status).toBe(404);
    expect(response.body.errorName).toBe('CalendarNotFoundError');
    expect(permissionStub.called).toBe(false);
    expect(eventStub.called).toBe(false);
  });

  it('createEvent: should fail without account', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'createEvent');
    router.post('/handler', (req,res) => { routes.createEvent(req,res); });

    const response = await request(testApp(router))
      .post('/handler');

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
    expect(eventStub.called).toBe(false);
  });

  it('createEvent: should fail without calendar', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'createEvent');
    eventStub.throws(new CalendarNotFoundError('Calendar not found'));

    router.post('/handler', addRequestUser, (req,res) => {
      routes.createEvent(req,res);
    });

    const response = await request(testApp(router))
      .post('/handler');

    expect(response.status).toBe(404);
    expect(response.body.error).toBeDefined();
    expect(eventStub.called).toBe(true);
  });

  it('createEvent: should succeed', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'createEvent');
    let calendarStub = eventSandbox.stub(calendarInterface, 'getCalendarByName');

    const calendar = new Calendar('id', 'testme');
    calendarStub.resolves(calendar);

    router.post('/handler', addRequestUser, (req,res) => {
      req.params.calendar = 'testme';
      routes.createEvent(req,res);
    });
    eventStub.resolves(new CalendarEvent('id', 'testme'));

    const response = await request(testApp(router))
      .post('/handler');

    expect(response.status).toBe(201);
    expect(response.body.error).toBeUndefined();
    expect(eventStub.called).toBe(true);
  });

  it('createEvent: should fail without edit permissions', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'createEvent');
    let calendarStub = eventSandbox.stub(calendarInterface, 'getCalendarByName');

    const calendar = new Calendar('id', 'testme');
    calendarStub.resolves(calendar);
    eventStub.throws(new InsufficientCalendarPermissionsError('Insufficient permissions to create events in this calendar'));

    router.post('/handler', addRequestUser, (req,res) => {
      req.params.calendar = 'testme';
      routes.createEvent(req,res);
    });

    const response = await request(testApp(router))
      .post('/handler');

    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Insufficient permissions to create events in this calendar");
    expect(response.body.errorName).toBe("InsufficientCalendarPermissionsError");
    expect(eventStub.called).toBe(true);
  });

  it('updateEvent: should fail without account', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'updateEvent');
    router.put('/handler', (req,res) => { routes.updateEvent(req,res); });

    const response = await request(testApp(router))
      .put('/handler');

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
    expect(eventStub.called).toBe(false);
  });

  it('updateEvent: should fail without event ID', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'updateEvent');
    router.put('/handler', addRequestUser, (req,res) => {
      // No event ID in params
      routes.updateEvent(req,res);
    });

    const response = await request(testApp(router))
      .put('/handler');

    expect(response.status).toBe(400);
    expect(response.body.error).toBe("missing event ID");
    expect(eventStub.called).toBe(false);
  });

  it('updateEvent: should fail when event not found', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'updateEvent');
    const eventId = '550e8400-e29b-41d4-a716-446655440000';

    eventStub.throws(new EventNotFoundError('Event not found'));

    router.put('/handler', addRequestUser, (req,res) => {
      req.params.id = eventId;
      routes.updateEvent(req,res);
    });

    const response = await request(testApp(router))
      .put('/handler');

    expect(response.status).toBe(404);
    expect(response.body.error).toBe("Event not found");
    expect(response.body.errorName).toBe("EventNotFoundError");
    expect(eventStub.called).toBe(true);
  });

  it('updateEvent: should fail when calendar for event not found', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'updateEvent');
    const eventId = '550e8400-e29b-41d4-a716-446655440000';

    eventStub.throws(new CalendarNotFoundError('Calendar for event does not exist'));

    router.put('/handler', addRequestUser, (req,res) => {
      req.params.id = eventId;
      routes.updateEvent(req,res);
    });

    const response = await request(testApp(router))
      .put('/handler');

    expect(response.status).toBe(404);
    expect(response.body.error).toBe("Calendar for event does not exist");
    expect(response.body.errorName).toBe("CalendarNotFoundError");
    expect(eventStub.called).toBe(true);
  });

  it('updateEvent: should fail without edit permissions', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'updateEvent');
    const eventId = '550e8400-e29b-41d4-a716-446655440000';

    eventStub.throws(new InsufficientCalendarPermissionsError('Insufficient permissions to modify events in this calendar'));

    router.put('/handler', addRequestUser, (req,res) => {
      req.params.id = eventId;
      routes.updateEvent(req,res);
    });

    const response = await request(testApp(router))
      .put('/handler');

    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Insufficient permissions to modify events in this calendar");
    expect(response.body.errorName).toBe("InsufficientCalendarPermissionsError");
    expect(eventStub.called).toBe(true);
  });

  it('updateEvent: should succeed', async () => {
    let eventStub = eventSandbox.stub(calendarInterface, 'updateEvent');
    const eventId = '550e8400-e29b-41d4-a716-446655440000';
    const calendarId = '550e8400-e29b-41d4-a716-446655440010';

    const updatedEvent = new CalendarEvent(eventId, calendarId);
    eventStub.resolves(updatedEvent);

    router.put('/handler', addRequestUser, (req,res) => {
      req.params.id = eventId;
      routes.updateEvent(req,res);
    });

    const response = await request(testApp(router))
      .put('/handler');

    expect(response.status).toBe(200);
    expect(response.body.error).toBeUndefined();
    expect(eventStub.called).toBe(true);
  });

  it('bulkAssignCategories: should fail without account', async () => {
    router.post('/handler', (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['event1', 'event2'],
        categoryIds: ['cat1'],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('missing account for bulk category assignment. Not logged in?');
  });

  it('bulkAssignCategories: should fail with empty eventIds', async () => {
    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: [],
        categoryIds: ['cat1'],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('eventIds must be a non-empty array');
  });

  it('bulkAssignCategories: should fail with empty categoryIds', async () => {
    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['event1'],
        categoryIds: [],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('categoryIds must be a non-empty array');
  });

  it('bulkAssignCategories: should fail with non-string calendarId', async () => {
    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['event1'],
        categoryIds: ['cat1'],
        calendarId: 123,
      });

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('ValidationError');
  });

  it('bulkAssignCategories: should fail with non-string eventIds', async () => {
    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['event1', 123],
        categoryIds: ['cat1'],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('all eventIds must be strings');
  });

  it('bulkAssignCategories: should fail with non-string categoryIds', async () => {
    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['event1'],
        categoryIds: ['cat1', 456],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('all categoryIds must be strings');
  });

  it('bulkAssignCategories: should fail with invalid UUID in eventIds', async () => {
    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['not-a-uuid', '12345'],
        categoryIds: ['550e8400-e29b-41d4-a716-446655440000'],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid UUID format in eventIds');
    expect(response.body.fields.invalidIds).toEqual(['not-a-uuid', '12345']);
  });

  it('bulkAssignCategories: should fail with invalid UUID in categoryIds', async () => {
    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['550e8400-e29b-41d4-a716-446655440000'],
        categoryIds: ['invalid-uuid', 'also-bad'],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid UUID format in categoryIds');
    expect(response.body.fields.invalidIds).toEqual(['invalid-uuid', 'also-bad']);
  });

  it('bulkAssignCategories: should fail with mixed valid and invalid UUIDs', async () => {
    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['550e8400-e29b-41d4-a716-446655440000', 'bad-uuid'],
        categoryIds: ['550e8400-e29b-41d4-a716-446655440001'],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid UUID format in eventIds');
    expect(response.body.fields.invalidIds).toEqual(['bad-uuid']);
  });

  it('bulkAssignCategories: should succeed with valid request', async () => {
    let bulkAssignStub = eventSandbox.stub(calendarInterface, 'bulkAssignCategories');
    const event1Id = '550e8400-e29b-41d4-a716-446655440000';
    const event2Id = '550e8400-e29b-41d4-a716-446655440001';
    const mockEvent1 = new CalendarEvent(event1Id, '550e8400-e29b-41d4-a716-446655440010');
    const mockEvent2 = new CalendarEvent(event2Id, '550e8400-e29b-41d4-a716-446655440010');
    bulkAssignStub.resolves([mockEvent1, mockEvent2]);

    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: [event1Id, event2Id],
        categoryIds: ['550e8400-e29b-41d4-a716-446655440020', '550e8400-e29b-41d4-a716-446655440021'],
      });

    expect(response.status).toBe(200);
    expect(Array.isArray(response.body)).toBe(true);
    expect(response.body).toHaveLength(2);
    expect(response.body[0].id).toBe(event1Id);
    expect(response.body[1].id).toBe(event2Id);
    expect(bulkAssignStub.called).toBe(true);
  });

  it('bulkAssignCategories: should handle insufficient permissions error', async () => {
    let bulkAssignStub = eventSandbox.stub(calendarInterface, 'bulkAssignCategories');
    bulkAssignStub.throws(new InsufficientCalendarPermissionsError('Insufficient permissions to modify some events'));

    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['550e8400-e29b-41d4-a716-446655440000'],
        categoryIds: ['550e8400-e29b-41d4-a716-446655440020'],
      });

    expect(response.status).toBe(403);
    expect(response.body.error).toBe('Insufficient permissions to modify some events');
    expect(response.body.errorName).toBe('InsufficientCalendarPermissionsError');
  });

  it('bulkAssignCategories: should handle validation errors', async () => {
    let bulkAssignStub = eventSandbox.stub(calendarInterface, 'bulkAssignCategories');
    bulkAssignStub.throws(new MixedCalendarEventsError('All events must belong to the same calendar'));

    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['550e8400-e29b-41d4-a716-446655440000', '550e8400-e29b-41d4-a716-446655440001'],
        categoryIds: ['550e8400-e29b-41d4-a716-446655440020'],
      });

    expect(response.status).toBe(422);
    expect(response.body.error).toBe('All events must belong to the same calendar');
    expect(response.body.errorName).toBe('MixedCalendarEventsError');
  });

  it('bulkAssignCategories: should handle unexpected errors', async () => {
    let bulkAssignStub = eventSandbox.stub(calendarInterface, 'bulkAssignCategories');
    bulkAssignStub.throws(new Error('Database connection failed'));

    router.post('/handler', addRequestUser, (req, res) => { routes.bulkAssignCategories(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({
        eventIds: ['550e8400-e29b-41d4-a716-446655440000'],
        categoryIds: ['550e8400-e29b-41d4-a716-446655440020'],
      });

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('An error occurred while assigning categories');
  });

});

describe('Editor API', () => {
  let routes: EditorRoutes;
  let router: express.Router;
  let calendarInterface: CalendarInterface;
  let accountsInterface: AccountsInterface;
  let editorSandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    calendarInterface = new CalendarInterface(new EventEmitter());
    accountsInterface = new AccountsInterface(new EventEmitter(), {} as any);
    routes = new EditorRoutes(calendarInterface);
    router = express.Router();
  });

  afterEach(() => {
    editorSandbox.restore();
  });

  describe('listEditors', () => {
    it('should fail without authentication', async () => {
      router.get('/handler', (req, res) => { routes.listEditors(req, res); });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(401);
      expect(response.body.error).toBe('Authentication required');
    });

    it('should fail with calendar not found', async () => {
      let editorStub = editorSandbox.stub(calendarInterface, 'listCalendarEditorsWithInvitations');
      editorStub.rejects(new CalendarNotFoundError('Calendar not found'));
      router.get('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'nonexistent';
        routes.listEditors(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('CalendarNotFoundError');
      expect(response.body.error).toBe('Calendar not found');
    });

    it('should fail without permission', async () => {
      let editorStub = editorSandbox.stub(calendarInterface, 'listCalendarEditorsWithInvitations');
      editorStub.rejects(new CalendarEditorPermissionError('Permission denied: only calendar owner can view editors'));
      router.get('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.listEditors(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(403);
      expect(response.body.errorName).toBe('CalendarEditorPermissionError');
      expect(response.body.error).toBe('Permission denied: only calendar owner can view editors');
    });

    it('should succeed and return editors list', async () => {
      let editorStub = editorSandbox.stub(calendarInterface, 'listCalendarEditorsWithInvitations');
      const editor = new CalendarEditor('editor-id', 'cal-id', 'user@example.com');
      editorStub.resolves({
        activeEditors: [editor],
        pendingInvitations: [],
      });
      router.get('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.listEditors(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        activeEditors: [editor.toObject()],
        pendingInvitations: [],
      });
    });

    it('should return displayName and username in editors list when present', async () => {
      let editorStub = editorSandbox.stub(calendarInterface, 'listCalendarEditorsWithInvitations');
      const editor = new CalendarEditor('editor-id', 'cal-id', 'fresh@example.com', null, 'FreshUser');
      editorStub.resolves({
        activeEditors: [editor],
        pendingInvitations: [],
      });
      router.get('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.listEditors(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(200);
      const returnedEditor = response.body.activeEditors[0];
      expect(returnedEditor.email).toBe('fresh@example.com');
      expect(returnedEditor.username).toBe('FreshUser');
      expect(returnedEditor.displayName).toBeNull();
    });

    it('should return displayName when set on editor', async () => {
      let editorStub = editorSandbox.stub(calendarInterface, 'listCalendarEditorsWithInvitations');
      const editor = new CalendarEditor('editor-id', 'cal-id', 'fresh@example.com', 'Fresh User', 'FreshUser');
      editorStub.resolves({
        activeEditors: [editor],
        pendingInvitations: [],
      });
      router.get('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.listEditors(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(200);
      const returnedEditor = response.body.activeEditors[0];
      expect(returnedEditor.email).toBe('fresh@example.com');
      expect(returnedEditor.username).toBe('FreshUser');
      expect(returnedEditor.displayName).toBe('Fresh User');
    });
  });

  describe('grantEditAccessByEmail', () => {
    it('should fail without authentication', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      router.post('/handler', (req, res) => { routes.grantEditAccess(req, res); });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev' });

      expect(response.status).toBe(401);
      expect(response.body.error).toBe('Authentication required');
      expect(grantStub.called).toBe(false);
    });

    it('should fail without email', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      let accountStub = editorSandbox.stub(accountsInterface, 'getAccountById');
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({});

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Missing email in request body');
      expect(grantStub.called).toBe(false);
      expect(accountStub.called).toBe(false);
    });

    it('should fail with calendar not found', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      grantStub.rejects(new CalendarNotFoundError('Calendar not found'));
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'nonexistent';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev' });

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('CalendarNotFoundError');
      expect(response.body.error).toBe('Calendar not found');
    });

    it('should fail with account not found', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      grantStub.rejects(new noAccountExistsError());
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev' });

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('NotFoundError');
      expect(response.body.error).toBe('Account does not exist');
    });

    it('should fail with permission denied error', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      grantStub.rejects(new CalendarEditorPermissionError('Only calendar owner can grant editor access'));
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev' });

      expect(response.status).toBe(403);
      expect(response.body.errorName).toBe('CalendarEditorPermissionError');
      expect(response.body.error).toBe('Permission denied: cannot grant edit access');
    });

    it.each([
      ['an array', ['email@pavillion.dev']],
      ['an object', { address: 'email@pavillion.dev' }],
      ['a number', 42],
    ])('should fail with an email that is %s', async (_label, email) => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      expect(grantStub.called).toBe(false);
    });

    it('should fail with editor already exists error', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      grantStub.rejects(new EditorAlreadyExistsError('Editor relationship already exists'));
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev' });

      expect(response.status).toBe(409);
      expect(response.body.errorName).toBe('EditorAlreadyExistsError');
      expect(response.body.error).toBe('Editor relationship already exists');
    });

    it('should still answer 500 for an unknown error', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      grantStub.rejects(new Error('Database connection failed'));
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev' });

      expect(response.status).toBe(500);
      expect(response.body.error).toBe('An error occurred while granting edit access');
    });

    it('should fail with a message longer than 1000 characters', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev', message: 'a'.repeat(1001) });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      expect(grantStub.called).toBe(false);
    });

    it('should fail with a message that is not a string', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev', message: { text: 'hello' } });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      expect(grantStub.called).toBe(false);
    });

    it('should succeed and return editor relationship', async () => {
      let grantStub = editorSandbox.stub(calendarInterface, 'grantEditAccessByEmail');
      const editor = new CalendarEditor('editor-id', 'cal-id', 'user-id');
      grantStub.resolves({ type: 'editor', data: editor });
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.grantEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({ email: 'email@pavillion.dev' });

      expect(response.status).toBe(201);
      expect(response.body).toEqual({
        type: 'editor',
        data: editor.toObject(),
      });
    });
  });

  describe('removeEditAccess', () => {
    it('should fail without authentication', async () => {
      let removeStub = editorSandbox.stub(calendarInterface, 'removeEditAccess');
      router.delete('/handler', (req, res) => { routes.removeEditAccess(req, res); });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(401);
      expect(response.body.error).toBe('Authentication required');
      expect(removeStub.called).toBe(false);
    });

    it('should fail with calendar not found', async () => {
      let removeStub = editorSandbox.stub(calendarInterface, 'removeEditAccess');
      removeStub.rejects(new CalendarNotFoundError('Calendar not found'));
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'nonexistent';
        req.params.editorId = 'user-id';
        routes.removeEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('CalendarNotFoundError');
      expect(response.body.error).toBe('Calendar not found');
    });

    it('should fail with account not found', async () => {
      let removeStub = editorSandbox.stub(calendarInterface, 'removeEditAccess');
      removeStub.rejects(new noAccountExistsError());
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.editorId = 'nonexistent-user';
        routes.removeEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('NotFoundError');
      expect(response.body.error).toBe('Account does not exist');
    });

    it('should fail with permission denied error', async () => {
      let removeStub = editorSandbox.stub(calendarInterface, 'removeEditAccess');
      removeStub.rejects(new CalendarEditorPermissionError('Permission denied: cannot revoke edit access'));
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.editorId = 'user-id';
        routes.removeEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(403);
      expect(response.body.errorName).toBe('CalendarEditorPermissionError');
      expect(response.body.error).toBe('Permission denied: cannot revoke edit access');
      expect(removeStub.called).toBe(true);
    });

    it('should succeed and return 204 when editor was removed', async () => {
      let removeStub = editorSandbox.stub(calendarInterface, 'removeEditAccess');
      removeStub.resolves(true);
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.editorId = 'user-id';
        routes.removeEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(204);
      expect(removeStub.called).toBe(true);
    });

    it('should return 404 when editor relationship not found', async () => {
      let removeStub = editorSandbox.stub(calendarInterface, 'removeEditAccess');
      removeStub.rejects(new EditorNotFoundError('Editor relationship not found'));
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.editorId = 'user-id';
        routes.removeEditAccess(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('EditorNotFoundError');
      expect(response.body.error).toBe('Editor relationship not found');
      expect(removeStub.called).toBe(true);
    });
  });

  describe('cancelInvitation', () => {
    it('should fail without authentication', async () => {
      router.delete('/handler', (req, res) => { routes.cancelInvitation(req, res); });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(401);
      expect(response.body.error).toBe('Authentication required');
    });

    it('should fail with calendar not found', async () => {
      let cancelStub = editorSandbox.stub(calendarInterface, 'cancelCalendarInvitation');
      cancelStub.rejects(new CalendarNotFoundError('Calendar not found'));
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'nonexistent';
        req.params.invitationId = 'invitation-id';
        routes.cancelInvitation(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('CalendarNotFoundError');
      expect(response.body.error).toBe('Calendar not found');
    });

    it('should fail without permission', async () => {
      let cancelStub = editorSandbox.stub(calendarInterface, 'cancelCalendarInvitation');
      cancelStub.rejects(new CalendarEditorPermissionError('Only calendar owners can cancel invitations'));
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.invitationId = 'invitation-id';
        routes.cancelInvitation(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(403);
      expect(response.body.errorName).toBe('CalendarEditorPermissionError');
      expect(response.body.error).toBe('Only calendar owners can cancel invitations');
    });

    it('should fail with invitation not found', async () => {
      let cancelStub = editorSandbox.stub(calendarInterface, 'cancelCalendarInvitation');
      cancelStub.rejects(new Error('Invitation not found or not associated with this calendar'));
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.invitationId = 'nonexistent-invitation';
        routes.cancelInvitation(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('NotFoundError');
      expect(response.body.error).toBe('Invitation not found');
    });

    it('should succeed and return 204 when invitation is canceled', async () => {
      let cancelStub = editorSandbox.stub(calendarInterface, 'cancelCalendarInvitation');
      cancelStub.resolves(true);
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.invitationId = 'invitation-id';
        routes.cancelInvitation(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(204);
    });

    it('should handle service returning false', async () => {
      let cancelStub = editorSandbox.stub(calendarInterface, 'cancelCalendarInvitation');
      cancelStub.resolves(false);
      router.delete('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.invitationId = 'invitation-id';
        routes.cancelInvitation(req, res);
      });

      const response = await request(testApp(router))
        .delete('/handler');

      expect(response.status).toBe(500);
      expect(response.body.error).toBe('Failed to cancel invitation');
    });
  });

  describe('resendInvitation', () => {
    it('should fail without authentication', async () => {
      router.post('/handler', (req, res) => { routes.resendInvitation(req, res); });

      const response = await request(testApp(router))
        .post('/handler');

      expect(response.status).toBe(401);
      expect(response.body.error).toBe('Authentication required');
    });

    it('should fail with calendar not found', async () => {
      let resendStub = editorSandbox.stub(calendarInterface, 'resendCalendarInvitation');
      resendStub.rejects(new CalendarNotFoundError('Calendar not found'));
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'nonexistent';
        req.params.invitationId = 'invitation-id';
        routes.resendInvitation(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('CalendarNotFoundError');
      expect(response.body.error).toBe('Calendar not found');
    });

    it('should fail without permission', async () => {
      let resendStub = editorSandbox.stub(calendarInterface, 'resendCalendarInvitation');
      resendStub.rejects(new CalendarEditorPermissionError('Only calendar owners can resend invitations'));
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.invitationId = 'invitation-id';
        routes.resendInvitation(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler');

      expect(response.status).toBe(403);
      expect(response.body.errorName).toBe('CalendarEditorPermissionError');
      expect(response.body.error).toBe('Only calendar owners can resend invitations');
    });

    it('should fail with invitation not found', async () => {
      let resendStub = editorSandbox.stub(calendarInterface, 'resendCalendarInvitation');
      resendStub.rejects(new Error('Invitation not found or not associated with this calendar'));
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.invitationId = 'nonexistent-invitation';
        routes.resendInvitation(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('NotFoundError');
      expect(response.body.error).toBe('Invitation not found');
    });

    it('should succeed and return invitation details when resent', async () => {
      const invitation = new AccountInvitation(
        'invitation-id',
        'test@example.com',
        new Account('inviter-id'),
        undefined,
        new Date('2025-10-01T00:00:00Z'),
        'cal-id',
      );
      let resendStub = editorSandbox.stub(calendarInterface, 'resendCalendarInvitation');
      resendStub.resolves(invitation);
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.invitationId = 'invitation-id';
        routes.resendInvitation(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        message: 'Invitation resent successfully',
        invitation: {
          id: 'invitation-id',
          email: 'test@example.com',
          expiresAt: '2025-10-01T00:00:00.000Z',
        },
      });
    });

    it('should handle service returning undefined', async () => {
      let resendStub = editorSandbox.stub(calendarInterface, 'resendCalendarInvitation');
      resendStub.resolves(undefined);
      router.post('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        req.params.invitationId = 'invitation-id';
        routes.resendInvitation(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler');

      expect(response.status).toBe(500);
      expect(response.body.error).toBe('Failed to resend invitation');
    });
  });
});

// Import CalendarRoutes for settings API tests
import CalendarRoutes from '@/server/calendar/api/v1/calendar';
import { Media } from '@/common/model/media';
import { IMAGE_ALT_MAX_LENGTH } from '@/server/calendar/service/image_alt';

describe('Calendar Settings API', () => {
  let routes: CalendarRoutes;
  let router: express.Router;
  let calendarInterface: CalendarInterface;
  let settingsSandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    calendarInterface = new CalendarInterface(new EventEmitter());
    routes = new CalendarRoutes(calendarInterface);
    router = express.Router();
  });

  afterEach(() => {
    settingsSandbox.restore();
  });

  describe('PATCH /calendars/:calendarId/settings', () => {
    it('should fail without account', async () => {
      router.patch('/handler', (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({ defaultEventImageId: 'media-id' });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('AuthenticationError');
    });

    it('should pass defaultEventImageId to service', async () => {
      const calendar = new Calendar('cal-id', 'test-calendar');
      const mediaId = '550e8400-e29b-41d4-a716-446655440099';
      let updateStub = settingsSandbox.stub(calendarInterface, 'updateCalendarSettings');
      updateStub.resolves(calendar);

      router.patch('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({ defaultEventImageId: mediaId });

      expect(response.status).toBe(200);
      expect(updateStub.called).toBe(true);
      const settingsArg = updateStub.firstCall.args[2];
      expect(settingsArg.defaultEventImageId).toBe(mediaId);
    });

    it('should pass null defaultEventImageId to clear the image', async () => {
      const calendar = new Calendar('cal-id', 'test-calendar');
      let updateStub = settingsSandbox.stub(calendarInterface, 'updateCalendarSettings');
      updateStub.resolves(calendar);

      router.patch('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({ defaultEventImageId: null });

      expect(response.status).toBe(200);
      expect(updateStub.called).toBe(true);
      const settingsArg = updateStub.firstCall.args[2];
      expect(settingsArg.defaultEventImageId).toBeNull();
    });

    it('should pass defaultEventImageId alongside other settings', async () => {
      const calendar = new Calendar('cal-id', 'test-calendar');
      const mediaId = '550e8400-e29b-41d4-a716-446655440099';
      let updateStub = settingsSandbox.stub(calendarInterface, 'updateCalendarSettings');
      updateStub.resolves(calendar);

      router.patch('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({
          defaultEventImageId: mediaId,
          defaultDateRange: 'week',
          content: { en: { name: 'Test' } },
        });

      expect(response.status).toBe(200);
      const settingsArg = updateStub.firstCall.args[2];
      expect(settingsArg.defaultEventImageId).toBe(mediaId);
      expect(settingsArg.defaultDateRange).toBe('week');
      expect(settingsArg.content).toEqual({ en: { name: 'Test' } });
    });

    it('should pass listed to service', async () => {
      const calendar = new Calendar('cal-id', 'test-calendar');
      calendar.listed = false;
      let updateStub = settingsSandbox.stub(calendarInterface, 'updateCalendarSettings');
      updateStub.resolves(calendar);

      router.patch('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({ listed: false });

      expect(response.status).toBe(200);
      expect(updateStub.firstCall.args[2].listed).toBe(false);
      expect(response.body.listed).toBe(false);
    });

    it('should pass defaultEventAudience to service', async () => {
      const calendar = new Calendar('cal-id', 'test-calendar');
      calendar.defaultEventAudience = 'not_open';
      const updateStub = settingsSandbox.stub(calendarInterface, 'updateCalendarSettings');
      updateStub.resolves(calendar);

      router.patch('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({ defaultEventAudience: 'not_open' });

      expect(response.status).toBe(200);
      expect(updateStub.firstCall.args[2].defaultEventAudience).toBe('not_open');
    });

    it('should return 404 when calendar not found', async () => {
      let updateStub = settingsSandbox.stub(calendarInterface, 'updateCalendarSettings');
      updateStub.rejects(new CalendarNotFoundError('Calendar not found'));

      router.patch('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'nonexistent';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({ defaultEventImageId: 'media-id' });

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('CalendarNotFoundError');
    });

    it('should return 403 when user lacks permission', async () => {
      let updateStub = settingsSandbox.stub(calendarInterface, 'updateCalendarSettings');
      updateStub.rejects(new CalendarEditorPermissionError('Permission denied'));

      router.patch('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({ defaultEventImageId: 'media-id' });

      expect(response.status).toBe(403);
      expect(response.body.errorName).toBe('CalendarEditorPermissionError');
    });

    it('should return calendar with defaultEventImage in response', async () => {
      const calendar = new Calendar('cal-id', 'test-calendar');
      const media = new Media('media-id', 'cal-id', 'abc123', 'photo.jpg', 'image/jpeg', 12345, 'approved');
      calendar.defaultEventImageId = 'media-id';
      calendar.defaultEventImage = media;

      let updateStub = settingsSandbox.stub(calendarInterface, 'updateCalendarSettings');
      updateStub.resolves(calendar);

      router.patch('/handler', addRequestUser, (req, res) => {
        req.params.calendarId = 'cal-id';
        routes.updateCalendarSettings(req, res);
      });

      const response = await request(testApp(router))
        .patch('/handler')
        .send({ defaultEventImageId: 'media-id' });

      expect(response.status).toBe(200);
      expect(response.body.defaultEventImageId).toBe('media-id');
      expect(response.body.defaultEventImage).toBeDefined();
      expect(response.body.defaultEventImage.id).toBe('media-id');
      expect(response.body.defaultEventImage.mimeType).toBe('image/jpeg');
      // Authenticated responses include all fields
      expect(response.body.defaultEventImage.originalFilename).toBe('photo.jpg');
      expect(response.body.defaultEventImage.fileSize).toBe(12345);
    });
  });
});

describe('Calendar can-edit API', () => {
  let routes: CalendarRoutes;
  let router: express.Router;
  let calendarInterface: CalendarInterface;
  let canEditSandbox: sinon.SinonSandbox = sinon.createSandbox();

  const stubRoles = (...entries: [string, 'owner' | 'editor'][]) =>
    canEditSandbox.stub(calendarInterface, 'editableCalendarsWithRoleForUser').resolves(
      entries.map(([urlName, role]) => ({ calendar: new Calendar(`id-${urlName}`, urlName), role })) as any,
    );

  beforeEach(() => {
    calendarInterface = new CalendarInterface(new EventEmitter());
    routes = new CalendarRoutes(calendarInterface);
    router = express.Router();
    router.get('/calendars/:urlName/can-edit', addRequestUser, (req, res) => { routes.canEditCalendar(req, res); });
  });

  afterEach(() => {
    canEditSandbox.restore();
  });

  it('answers true for an owner', async () => {
    stubRoles(['mine', 'owner']);
    const response = await request(testApp(router)).get('/calendars/mine/can-edit');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ canEdit: true });
  });

  it('answers true for an editor', async () => {
    stubRoles(['shared', 'editor']);
    const response = await request(testApp(router)).get('/calendars/shared/can-edit');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ canEdit: true });
  });

  it('answers false for a signed-in non-member', async () => {
    stubRoles(['mine', 'owner']);
    const response = await request(testApp(router)).get('/calendars/someone_else/can-edit');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ canEdit: false });
  });

  it('answers false with 200 for an unknown calendar', async () => {
    stubRoles();
    const response = await request(testApp(router)).get('/calendars/no_such_calendar/can-edit');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ canEdit: false });
  });

  it('refuses a request with no account and never consults the service', async () => {
    const listStub = stubRoles(['mine', 'owner']);
    const bare = express.Router();
    bare.get('/calendars/:urlName/can-edit', (req, res) => { routes.canEditCalendar(req, res); });
    const response = await request(testApp(bare)).get('/calendars/mine/can-edit');
    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('AuthenticationError');
    expect(response.body.canEdit).toBeUndefined();
    expect(listStub.called).toBe(false);
  });
});

describe('Calendar Creation API', () => {
  let routes: CalendarRoutes;
  let router: express.Router;
  let calendarInterface: CalendarInterface;
  let createSandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    calendarInterface = new CalendarInterface(new EventEmitter());
    routes = new CalendarRoutes(calendarInterface);
    router = express.Router();
  });

  afterEach(() => {
    createSandbox.restore();
  });

  describe('POST /calendars', () => {
    it('should reject an invalid imageAlt before the calendar is created', async () => {
      // Creating a calendar with content is two service calls and only the
      // second validates imageAlt. Rejecting after createCalendar would leave
      // the calendar row, its owner membership and its ActivityPub actor in
      // place with the urlName consumed, so the author's retry with the same
      // name would 409. createCalendar must not be reached at all.
      const createStub = createSandbox.stub(calendarInterface, 'createCalendar');
      const settingsStub = createSandbox.stub(calendarInterface, 'updateCalendarSettings');

      router.post('/handler', addRequestUser, (req, res) => {
        routes.createCalendar(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({
          urlName: 'new-calendar',
          content: { en: { name: 'New Calendar', imageAlt: 'a'.repeat(IMAGE_ALT_MAX_LENGTH + 1) } },
        });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
      expect(response.body.fields.imageAlt).toBeDefined();
      expect(createStub.called).toBe(false);
      expect(settingsStub.called).toBe(false);
    });

    it('should create the calendar when the content is acceptable', async () => {
      const calendar = new Calendar('cal-id', 'new-calendar');
      const createStub = createSandbox.stub(calendarInterface, 'createCalendar');
      const settingsStub = createSandbox.stub(calendarInterface, 'updateCalendarSettings');
      const getStub = createSandbox.stub(calendarInterface, 'getCalendar');

      createStub.resolves(calendar);
      settingsStub.resolves(calendar);
      getStub.resolves(calendar);

      router.post('/handler', addRequestUser, (req, res) => {
        routes.createCalendar(req, res);
      });

      const response = await request(testApp(router))
        .post('/handler')
        .send({
          urlName: 'new-calendar',
          content: { en: { name: 'New Calendar', imageAlt: 'A banner of paper lanterns' } },
        });

      expect(response.status).toBe(200);
      expect(createStub.called).toBe(true);
      expect(settingsStub.called).toBe(true);
    });
  });
});
