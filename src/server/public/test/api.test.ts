import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import request from 'supertest';
import express from 'express';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';

import { Calendar } from '@/common/model/calendar';
import { EventCategory } from '@/common/model/event_category';
import { CalendarEvent } from '@/common/model/events';
import CalendarEventInstance from '@/common/model/event_instance';
import { testApp, countRoutes } from '@/server/common/test/lib/express';
import CalendarRoutes from '@/server/public/api/v1/calendar';
import PublicCalendarInterface from '@/server/public/interface';
import CalendarInterface from '@/server/calendar/interface';

describe('Public API v1', () => {
  it('should load routes properly', () => {
    let app = express();
    let calendarInterface = new CalendarInterface(new EventEmitter());
    let publicInterface = new PublicCalendarInterface(new EventEmitter(), calendarInterface);
    expect(countRoutes(app)).toBe(0);

    let routes = new CalendarRoutes(publicInterface);
    routes.installHandlers(app, '/api/public/v1');
    expect(countRoutes(app)).toBeGreaterThan(0);
  });
});

describe('Public Calendar API', () => {
  let routes: CalendarRoutes;
  let router: express.Router;
  let publicInterface: PublicCalendarInterface;
  let calendarInterface: CalendarInterface;
  let apiSandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    calendarInterface = new CalendarInterface(new EventEmitter());
    publicInterface = new PublicCalendarInterface(new EventEmitter(), calendarInterface);
    routes = new CalendarRoutes(publicInterface);
    router = express.Router();
  });

  afterEach(() => {
    apiSandbox.restore();
  });

  describe('GET /calendar/:urlName/categories', () => {
    it('should return 404 for non-existent calendar', async () => {
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      calendarStub.resolves(null);
      router.get('/handler', (req, res) => {
        req.params.urlName = 'nonexistent';
        routes.listCategories(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(404);
      expect(response.body.error).toBe('calendar not found');
      expect(calendarStub.called).toBe(true);
    });

    it('should return categories array for existing calendar', async () => {
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let categoriesStub = apiSandbox.stub(publicInterface, 'listCategoriesForCalendar');

      const calendar = new Calendar('cal-id', 'test-calendar');
      const category1 = new EventCategory('cat-1', 'cal-id');
      const category2 = new EventCategory('cat-2', 'cal-id');

      calendarStub.resolves(calendar);
      categoriesStub.resolves([
        { category: category1, eventCount: 5 },
        { category: category2, eventCount: 3 },
      ]);

      router.get('/handler', (req, res) => {
        req.params.urlName = 'test-calendar';
        routes.listCategories(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(2);
      expect(response.body[0].eventCount).toBe(5);
      expect(response.body[1].eventCount).toBe(3);
      expect(calendarStub.called).toBe(true);
      expect(categoriesStub.called).toBe(true);
    });

    it('should return empty array for calendar with no categories', async () => {
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let categoriesStub = apiSandbox.stub(publicInterface, 'listCategoriesForCalendar');

      const calendar = new Calendar('cal-id', 'test-calendar');
      calendarStub.resolves(calendar);
      categoriesStub.resolves([]);

      router.get('/handler', (req, res) => {
        req.params.urlName = 'test-calendar';
        routes.listCategories(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([]);
      expect(calendarStub.called).toBe(true);
      expect(categoriesStub.called).toBe(true);
    });

    it('should forward startDate and endDate options to the service', async () => {
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let categoriesStub = apiSandbox.stub(publicInterface, 'listCategoriesForCalendar');

      const calendar = new Calendar('cal-id', 'test-calendar');
      const category1 = new EventCategory('cat-1', 'cal-id');
      calendarStub.resolves(calendar);
      categoriesStub.resolves([{ category: category1, eventCount: 2 }]);

      router.get('/handler', (req, res) => {
        req.params.urlName = 'test-calendar';
        routes.listCategories(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler')
        .query({ startDate: '2026-01-01', endDate: '2026-12-31' });

      expect(response.status).toBe(200);
      expect(response.body[0].eventCount).toBe(2);
      expect(categoriesStub.calledWith(
        calendar,
        sinon.match({ startDate: '2026-01-01', endDate: '2026-12-31' }),
      )).toBe(true);
    });

    it('should forward search option to the service', async () => {
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let categoriesStub = apiSandbox.stub(publicInterface, 'listCategoriesForCalendar');

      const calendar = new Calendar('cal-id', 'test-calendar');
      const category1 = new EventCategory('cat-1', 'cal-id');
      calendarStub.resolves(calendar);
      categoriesStub.resolves([{ category: category1, eventCount: 1 }]);

      router.get('/handler', (req, res) => {
        req.params.urlName = 'test-calendar';
        routes.listCategories(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler')
        .query({ search: 'workshop' });

      expect(response.status).toBe(200);
      expect(response.body[0].eventCount).toBe(1);
      expect(categoriesStub.calledWith(
        calendar,
        sinon.match({ search: 'workshop' }),
      )).toBe(true);
    });

    it('should return 400 for invalid date format', async () => {
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let categoriesStub = apiSandbox.stub(publicInterface, 'listCategoriesForCalendar');

      const calendar = new Calendar('cal-id', 'test-calendar');
      calendarStub.resolves(calendar);
      categoriesStub.throws(new Error('Invalid date format'));

      router.get('/handler', (req, res) => {
        req.params.urlName = 'test-calendar';
        routes.listCategories(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler')
        .query({ startDate: 'not-a-date' });

      expect(response.status).toBe(400);
      expect(response.body.errorName).toBe('ValidationError');
    });
  });

  describe('GET /calendar/:calendar/events with category filtering', () => {
    it('should filter events by single category', async () => {
      // Setup stubs for this specific test
      const calendar = new Calendar('cal-id', 'test-calendar');
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let instancesStub = apiSandbox.stub(publicInterface, 'listEventInstancesWithFilters');

      const event1 = new CalendarEvent('event-1', 'cal-id');
      const instance1 = new CalendarEventInstance('inst-1', event1, DateTime.now(), null);

      calendarStub.resolves(calendar);
      instancesStub.resolves([instance1]);

      router.get('/handler', (req, res) => {
        req.params.calendar = 'test-calendar';
        routes.listInstances(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler')
        .query({ categories: CATEGORY_1 });

      if (response.status !== 200) {
        console.log('Response body:', response.body);
      }
      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(1);
      expect(instancesStub.calledWith(
        calendar,
        sinon.match({ categories: [CATEGORY_1] }),
      )).toBe(true);
    });

    it('should filter events by multiple categories', async () => {
      // Setup stubs for this specific test
      const calendar = new Calendar('cal-id', 'test-calendar');
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let instancesStub = apiSandbox.stub(publicInterface, 'listEventInstancesWithFilters');

      const event1 = new CalendarEvent('event-1', 'cal-id');
      const event2 = new CalendarEvent('event-2', 'cal-id');
      const instance1 = new CalendarEventInstance('inst-1', event1, DateTime.now(), null);
      const instance2 = new CalendarEventInstance('inst-2', event2, DateTime.now(), null);

      calendarStub.resolves(calendar);
      instancesStub.resolves([instance1, instance2]);

      router.get('/handler', (req, res) => {
        req.params.calendar = 'test-calendar';
        routes.listInstances(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler')
        .query({ categories: [CATEGORY_1, CATEGORY_3, CATEGORY_5] });

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(2);
      expect(instancesStub.calledWith(
        calendar,
        sinon.match({ categories: [CATEGORY_1, CATEGORY_3, CATEGORY_5] }),
      )).toBe(true);
    });

    it('should return 400 when the service rejects the category ids', async () => {
      // Setup stubs for this specific test
      const calendar = new Calendar('cal-id', 'test-calendar');
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let instancesStub = apiSandbox.stub(publicInterface, 'listEventInstancesWithFilters');

      calendarStub.resolves(calendar);
      instancesStub.throws(new Error('Invalid category IDs provided'));

      router.get('/handler', (req, res) => {
        req.params.calendar = 'test-calendar';
        routes.listInstances(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler')
        .query({ categories: [CATEGORY_1, CATEGORY_3] });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Invalid category IDs provided');
    });

    it('should work without category filtering (existing functionality)', async () => {
      // Setup stubs for this specific test
      const calendar = new Calendar('cal-id', 'test-calendar');
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      let instancesStub = apiSandbox.stub(publicInterface, 'listEventInstances');

      const event1 = new CalendarEvent('event-1', 'cal-id');
      const instance1 = new CalendarEventInstance('inst-1', event1, DateTime.now(), null);

      calendarStub.resolves(calendar);
      instancesStub.resolves([instance1]);

      router.get('/handler', (req, res) => {
        req.params.calendar = 'test-calendar';
        // No categories query parameter
        routes.listInstances(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(1);
      expect(instancesStub.called).toBe(true);
    });
  });
});

import { Media } from '@/common/model/media';

const CATEGORY_1 = '11111111-1111-4111-8111-111111111111';
const CATEGORY_3 = '33333333-3333-4333-8333-333333333333';
const CATEGORY_5 = '55555555-5555-4555-8555-555555555555';

describe('Public Calendar API - Default Event Image Field Stripping', () => {
  let routes: CalendarRoutes;
  let router: express.Router;
  let publicInterface: PublicCalendarInterface;
  let calendarInterface: CalendarInterface;
  let apiSandbox: sinon.SinonSandbox = sinon.createSandbox();

  beforeEach(() => {
    calendarInterface = new CalendarInterface(new EventEmitter());
    publicInterface = new PublicCalendarInterface(new EventEmitter(), calendarInterface);
    routes = new CalendarRoutes(publicInterface);
    router = express.Router();
  });

  afterEach(() => {
    apiSandbox.restore();
  });

  describe('GET /calendar/:urlName', () => {
    it('should strip sensitive fields from defaultEventImage', async () => {
      const calendar = new Calendar('cal-id', 'test-calendar');
      const media = new Media('media-id', 'cal-id', 'abc123hash', 'photo.jpg', 'image/jpeg', 12345, 'approved');
      calendar.defaultEventImageId = 'media-id';
      calendar.defaultEventImage = media;

      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      calendarStub.resolves(calendar);

      router.get('/handler', (req, res) => {
        req.params.urlName = 'test-calendar';
        routes.getCalendar(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(200);
      expect(response.body.defaultEventImage).toBeDefined();
      // Only id and mimeType should be present
      expect(response.body.defaultEventImage.id).toBe('media-id');
      expect(response.body.defaultEventImage.mimeType).toBe('image/jpeg');
      // Sensitive fields should be stripped
      expect(response.body.defaultEventImage.originalFilename).toBeUndefined();
      expect(response.body.defaultEventImage.fileSize).toBeUndefined();
      expect(response.body.defaultEventImage.status).toBeUndefined();
      expect(response.body.defaultEventImage.sha256).toBeUndefined();
      expect(response.body.defaultEventImage.calendarId).toBeUndefined();
    });

    it('should handle null defaultEventImage gracefully', async () => {
      const calendar = new Calendar('cal-id', 'test-calendar');
      calendar.defaultEventImageId = null;
      calendar.defaultEventImage = null;

      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      calendarStub.resolves(calendar);

      router.get('/handler', (req, res) => {
        req.params.urlName = 'test-calendar';
        routes.getCalendar(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(200);
      expect(response.body.defaultEventImage).toBeNull();
    });

    it('should return 404 for non-existent calendar', async () => {
      let calendarStub = apiSandbox.stub(publicInterface, 'getCalendarByName');
      calendarStub.resolves(null);

      router.get('/handler', (req, res) => {
        req.params.urlName = 'nonexistent';
        routes.getCalendar(req, res);
      });

      const response = await request(testApp(router))
        .get('/handler');

      expect(response.status).toBe(404);
      expect(response.body.errorName).toBe('CalendarNotFoundError');
    });
  });
});
