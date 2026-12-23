import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import request from 'supertest';
import express from 'express';
import { EventEmitter } from 'events';

import { InvalidExternalUrlError } from '@/common/exceptions/calendar';
import { testApp, addRequestUser } from '@/server/common/test/lib/express';
import EventRoutes from '@/server/calendar/api/v1/events';
import CalendarInterface from '@/server/calendar/interface';

describe('Event API external link rejection', () => {
  let routes: EventRoutes;
  let router: express.Router;
  let calendarInterface: CalendarInterface;
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    calendarInterface = new CalendarInterface(new EventEmitter());
    routes = new EventRoutes(calendarInterface);
    router = express.Router();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('answers POST /events with 400 and a field error for the link', async () => {
    sandbox.stub(calendarInterface, 'createEvent')
      .rejects(new InvalidExternalUrlError('only http and https allowed'));
    router.post('/handler', addRequestUser, (req, res) => { routes.createEvent(req, res); });

    const response = await request(testApp(router))
      .post('/handler')
      .send({ calendarId: 'cal-1', externalUrl: 'ftp://example.com' });

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('InvalidExternalUrlError');
    expect(response.body.fields).toEqual({ externalUrl: ['invalid'] });
  });

  it('answers PUT /events/:id with 400 and a field error for the link', async () => {
    sandbox.stub(calendarInterface, 'updateEvent')
      .rejects(new InvalidExternalUrlError('only http and https allowed'));
    router.put('/handler/:id', addRequestUser, (req, res) => { routes.updateEvent(req, res); });

    const response = await request(testApp(router))
      .put('/handler/33333333-3333-4333-8333-333333333333')
      .send({ externalUrl: 'ftp://example.com' });

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('InvalidExternalUrlError');
    expect(response.body.fields).toEqual({ externalUrl: ['invalid'] });
  });
});
