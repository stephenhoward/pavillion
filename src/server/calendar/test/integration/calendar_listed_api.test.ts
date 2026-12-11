import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import AccountService from '@/server/accounts/service/account';
import AccountsInterface from '@/server/accounts/interface';
import CalendarInterface from '@/server/calendar/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { CalendarContentEntity, CalendarEntity } from '@/server/calendar/entity/calendar';
import { MediaEntity } from '@/server/media/entity/media';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * The owner's control over whether a calendar appears on the instance's public
 * calendar list (/discover), driven through the real settings route.
 *
 * Unlisting takes the calendar off that one list. Its own public page stays
 * reachable without login, which these tests check alongside the list.
 *
 * The same route saves the rest of the calendar's settings; the last group
 * covers what a partial and a full save each leave behind.
 */
describe('Calendar listed setting — HTTP API (integration)', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let eventBus: EventEmitter;
  let owner: Account;
  let calendar: Calendar;
  let ownerKey: string;
  let editorKey: string;
  let adminKey: string;

  const password = 'testpassword';

  const patchSettings = (authKey: string | null, body: Record<string, unknown>) => {
    const req = request(env.app).patch(`/api/v1/calendars/${calendar.id}/settings`);
    if (authKey) {
      req.set('Authorization', 'Bearer ' + authKey);
    }
    return req.send(body);
  };

  const storedListed = async (): Promise<boolean> => {
    const entity = await CalendarEntity.findByPk(calendar.id);
    return entity!.listed;
  };

  const publicListUrlNames = async (): Promise<string[]> => {
    const response = await request(env.app).get('/api/public/v1/calendars');
    expect(response.status).toBe(200);
    return response.body.map((row: { urlName: string }) => row.urlName);
  };

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const accountsInterface = new AccountsInterface(eventBus, configurationInterface, setupInterface);
    calendarInterface = new CalendarInterface(eventBus, accountsInterface, configurationInterface);
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    owner = (await accountService._setupAccount('listed-owner@pavillion.dev', password)).account;
    await accountService._setupAccount('listed-editor@pavillion.dev', password);
    await env.createAdminAccount('listed-admin@pavillion.dev', password);

    calendar = await calendarInterface.createCalendar(owner, 'listedcalendar');
    await calendarInterface.grantEditAccessByEmail(owner, calendar.id, 'listed-editor@pavillion.dev');

    ownerKey = await env.login('listed-owner@pavillion.dev', password);
    editorKey = await env.login('listed-editor@pavillion.dev', password);
    adminKey = await env.login('listed-admin@pavillion.dev', password);
  });

  afterAll(async () => {
    eventBus?.removeAllListeners();
    await env.cleanup();
  });

  it('lists a new calendar by default', async () => {
    expect(calendar.listed).toBe(true);
    expect(await publicListUrlNames()).toContain('listedcalendar');
  });

  it('lets the owner unlist the calendar, which leaves the list but keeps its public page', async () => {
    const response = await patchSettings(ownerKey, { listed: false });
    expect(response.status).toBe(200);
    expect(response.body.listed).toBe(false);

    // Survives a reload: the owner's calendar list reads it back.
    const mine = await env.authGet(ownerKey, '/api/v1/calendars');
    expect(mine.body.find((c: { id: string }) => c.id === calendar.id).listed).toBe(false);

    expect(await publicListUrlNames()).not.toContain('listedcalendar');

    const page = await request(env.app).get('/api/public/v1/calendar/listedcalendar');
    expect(page.status).toBe(200);
  });

  it('lets the owner list it again', async () => {
    const response = await patchSettings(ownerKey, { listed: true });
    expect(response.status).toBe(200);
    expect(await storedListed()).toBe(true);
    expect(await publicListUrlNames()).toContain('listedcalendar');
  });

  it('lets an admin change it on a calendar they do not own', async () => {
    const response = await patchSettings(adminKey, { listed: false });
    expect(response.status).toBe(200);
    expect(await storedListed()).toBe(false);

    await patchSettings(adminKey, { listed: true });
    expect(await storedListed()).toBe(true);
  });

  it('refuses an editor who is not the owner with 403 and leaves the value alone', async () => {
    const response = await patchSettings(editorKey, { listed: false });
    expect(response.status).toBe(403);
    expect(response.body.errorName).toBe('CalendarEditorPermissionError');
    expect(await storedListed()).toBe(true);
  });

  it('refuses an anonymous request with 401', async () => {
    const response = await patchSettings(null, { listed: false });
    expect(response.status).toBe(401);
    expect(await storedListed()).toBe(true);
  });

  it('rejects a listed value that is not a boolean with 400', async () => {
    // "false" is truthy; coercing it would keep listing a calendar the owner
    // asked to take off the list.
    const response = await patchSettings(ownerKey, { listed: 'false' });
    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('ValidationError');
    expect(await storedListed()).toBe(true);
  });

  describe('partial and full settings saves', () => {
    let imageId: string;

    // Already approved, so attaching it does not start the upload safety scan.
    const createImage = async (): Promise<string> => {
      const media = await MediaEntity.create({
        id: uuidv4(),
        calendar_id: calendar.id,
        sha256: uuidv4(),
        original_filename: 'default.jpg',
        mime_type: 'image/jpeg',
        file_size: 1024,
        status: 'approved',
      });
      return media.id;
    };

    const storedSettings = async () => {
      const entity = await CalendarEntity.findByPk(calendar.id, { include: [CalendarContentEntity] });
      return {
        defaultDateRange: entity!.default_date_range,
        listed: entity!.listed,
        defaultEventImageId: entity!.default_event_image_id,
        content: Object.fromEntries(entity!.contentEntities.map((row) => [
          row.language,
          { name: row.name, description: row.description, imageAlt: row.image_alt },
        ])),
      };
    };

    const publicCalendar = async () => {
      const response = await request(env.app).get('/api/public/v1/calendar/listedcalendar');
      expect(response.status).toBe(200);
      return response.body;
    };

    // Every setting starts away from its default, so a save that resets one
    // cannot pass for a save that left it alone.
    const english = { name: 'Town Hall', description: 'Local events', imageAlt: 'The town hall' };
    const spanish = { name: 'Ayuntamiento', description: 'Eventos locales', imageAlt: 'El ayuntamiento' };

    beforeEach(async () => {
      imageId = await createImage();
      await CalendarEntity.update(
        { default_date_range: '2weeks', listed: false, default_event_image_id: imageId },
        { where: { id: calendar.id } },
      );
      await CalendarContentEntity.destroy({ where: { calendar_id: calendar.id } });
      for (const [language, { name, description, imageAlt }] of Object.entries({ en: english, es: spanish })) {
        await CalendarContentEntity.create({
          id: uuidv4(),
          calendar_id: calendar.id,
          language,
          name,
          description,
          image_alt: imageAlt,
        });
      }
    });

    it('leaves listed, the default image, title and description alone when a save carries only the date range', async () => {
      const response = await patchSettings(ownerKey, { defaultDateRange: '1month' });

      expect(response.status).toBe(200);
      expect(await storedSettings()).toEqual({
        defaultDateRange: '1month',
        listed: false,
        defaultEventImageId: imageId,
        content: { en: english, es: spanish },
      });
    });

    it('applies the date range, listed, default image and content from one save', async () => {
      const newImageId = await createImage();
      const newEnglish = { name: 'City Hall', description: 'City events', imageAlt: 'The city hall' };

      const response = await patchSettings(ownerKey, {
        defaultDateRange: '3months',
        listed: true,
        defaultEventImageId: newImageId,
        content: { en: newEnglish },
      });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        defaultDateRange: '3months',
        listed: true,
        defaultEventImageId: newImageId,
        content: { en: newEnglish },
      });
      expect(await storedSettings()).toEqual({
        defaultDateRange: '3months',
        listed: true,
        defaultEventImageId: newImageId,
        content: { en: newEnglish, es: spanish },
      });
    });

    it('detaches the default image and clears its description in every language', async () => {
      expect((await publicCalendar()).defaultEventImage).toEqual({ id: imageId, mimeType: 'image/jpeg' });

      const response = await patchSettings(ownerKey, {
        defaultEventImageId: null,
        content: { en: { imageAlt: '' }, es: { imageAlt: '' } },
      });

      expect(response.status).toBe(200);
      expect(await storedSettings()).toEqual({
        defaultDateRange: '2weeks',
        listed: false,
        defaultEventImageId: null,
        content: { en: { ...english, imageAlt: '' }, es: { ...spanish, imageAlt: '' } },
      });
      expect((await publicCalendar()).defaultEventImage).toBeNull();
    });

    it('removes a language mapped to null and leaves the other one alone', async () => {
      expect(Object.keys((await publicCalendar()).content).sort()).toEqual(['en', 'es']);

      const response = await patchSettings(ownerKey, { content: { es: null } });

      expect(response.status).toBe(200);
      expect((await storedSettings()).content).toEqual({ en: english });
      expect((await publicCalendar()).content).toEqual({ en: { language: 'en', ...english } });
    });
  });
});
