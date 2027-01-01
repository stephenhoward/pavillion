import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import express, { Express, RequestHandler } from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';

import { CalendarEvent } from '@/common/model/events';
import CalendarRoutes from '@/server/public/api/v1/calendar';
import PublicCalendarInterface from '@/server/public/interface';
import CalendarInterface from '@/server/calendar/interface';

const MAX = 2;

// The test configuration turns rate limiting off, so stand in a real limiter
// with a small cap for the configured one.
vi.mock('@/server/common/middleware/rate-limiters', async () => {
  const { createIpRateLimiter } = await import('@/server/common/middleware/rate-limit-by-ip');
  const pass: RequestHandler = (_req, _res, next) => next();
  return {
    limitPublicEventInstanceByIp: createIpRateLimiter(2, 60000, 'public-event-instance'),
    limitPublicCalendarListByIp: pass,
  };
});

const EVENT_UUID = '11111111-1111-4111-8111-111111111111';
const EVENT_PATH = `/events/${EVENT_UUID}`;
const SLUG = '20261115-0000';

describe('public event route rate limiting', () => {
  let app: Express;
  let sandbox: sinon.SinonSandbox;
  let lookup: sinon.SinonStub;
  let clientCount = 0;
  let clientIp: string;

  const get = (path: string) => request(app).get(path).set('X-Forwarded-For', clientIp);

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    const publicInterface = new PublicCalendarInterface(
      new EventEmitter(),
      sinon.createStubInstance(CalendarInterface),
    );
    const event = new CalendarEvent(EVENT_UUID, 'cal-id');
    event.schedules = [];
    sandbox.stub(publicInterface, 'getEventById').resolves(event);
    sandbox.stub(publicInterface, 'findOrMaterializeInstanceWithDetails').resolves(null);
    lookup = sandbox.stub(publicInterface, 'findSameDayOccurrence').resolves(null);

    app = express();
    app.set('query parser', 'extended');
    app.set('trust proxy', true);
    new CalendarRoutes(publicInterface).installHandlers(app, '/');

    // The limiter's counter outlives a test, so each test is its own client.
    clientIp = `192.0.2.${++clientCount}`;
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('refuses a sameDayAs request over the limit without running the lookup', async () => {
    for (let i = 0; i < MAX; i++) {
      expect((await get(`${EVENT_PATH}?sameDayAs=${SLUG}`)).status).toBe(200);
    }

    const response = await get(`${EVENT_PATH}?sameDayAs=${SLUG}`);

    expect(response.status).toBe(429);
    expect(response.body.errorName).toBe('RateLimitError');
    expect(lookup.callCount).toBe(MAX);
  });

  it.each([
    ['empty', 'sameDayAs='],
    ['malformed', 'sameDayAs=not-a-slug'],
    ['repeated', `sameDayAs=${SLUG}&sameDayAs=${SLUG}`],
  ])('counts a request whose sameDayAs is %s', async (_shape, query) => {
    for (let i = 0; i < MAX; i++) {
      await get(`${EVENT_PATH}?${query}`);
    }

    expect((await get(`${EVENT_PATH}?${query}`)).status).toBe(429);
  });

  it('neither counts nor refuses a request without sameDayAs', async () => {
    for (let i = 0; i <= MAX; i++) {
      const response = await get(EVENT_PATH);
      expect(response.status).toBe(200);
      expect(response.headers['ratelimit-limit']).toBeUndefined();
    }

    for (let i = 0; i < MAX; i++) {
      expect((await get(`${EVENT_PATH}?sameDayAs=${SLUG}`)).status).toBe(200);
    }
    expect((await get(`${EVENT_PATH}?sameDayAs=${SLUG}`)).status).toBe(429);
    expect((await get(EVENT_PATH)).status).toBe(200);
  });

  it('shares one counter with the instance route', async () => {
    for (let i = 0; i < MAX; i++) {
      await get(`${EVENT_PATH}/instances/${SLUG}`);
    }

    expect((await get(`${EVENT_PATH}?sameDayAs=${SLUG}`)).status).toBe(429);
  });
});
