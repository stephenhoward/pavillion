import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import request from 'supertest';

import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import CalendarInterface from '@/server/calendar/interface';

/**
 * POST /api/v1/calendars against a real database: the title and description
 * sent with a new calendar are stored on it and returned.
 */
describe('Create calendar route — content (integration)', () => {
  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let calendarInterface: CalendarInterface;
  let ownerToken: string;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);

    const configurationInterface = new ConfigurationInterface();
    const accountService = new AccountService(
      eventBus,
      configurationInterface,
      new SetupInterface(configurationInterface),
    );
    await accountService._setupAccount('create-content-owner@pavillion.dev', 'testpassword');
    ownerToken = await env.login('create-content-owner@pavillion.dev', 'testpassword');
  });

  afterAll(async () => {
    eventBus?.removeAllListeners();
    await env.cleanup();
  });

  it('should store and return the description sent with a new calendar', async () => {
    const response = await request(env.app)
      .post('/api/v1/calendars')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        urlName: 'createdwithdescription',
        content: { en: { name: 'Park Events', description: 'Concerts and markets in the park.' } },
      });

    expect(response.status).toBe(200);
    expect(response.body.content.en.name).toBe('Park Events');
    expect(response.body.content.en.description).toBe('Concerts and markets in the park.');

    const stored = await calendarInterface.getCalendar(response.body.id);
    expect(stored?.content('en').name).toBe('Park Events');
    expect(stored?.content('en').description).toBe('Concerts and markets in the park.');
  });
});
