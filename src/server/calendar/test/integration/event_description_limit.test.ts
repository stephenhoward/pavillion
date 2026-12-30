import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import CalendarInterface from '@/server/calendar/interface';
import EventService from '@/server/calendar/service/events';
import { silentLifecycleRecorder } from '@/server/calendar/test/helpers/lifecycle-recorder';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { EVENT_DESCRIPTION_MAX_LENGTH } from '@/server/calendar/service/description_limit';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * Integration tests for the stored length of an event description that did
 * not come from an author.
 *
 * Exercises the interface/service -> entity -> SQLite stack without mocks on
 * the two untrusted write paths:
 *
 *   - Inbound federation (addRemoteEvent / updateRemoteEvent).
 *   - ICS import (createEvent / updateEvent with `source: 'import'`).
 *
 * Both cut an over-long description to EVENT_DESCRIPTION_MAX_LENGTH and keep
 * the rest of the event. An author's own create is bounded by the request size
 * limit instead and is not cut here.
 */
describe('Event description length — untrusted write paths (integration)', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let eventService: EventService;
  let testAccount: Account;
  let testCalendar: Calendar;
  let eventBus: EventEmitter;

  const overLong = 'x'.repeat(EVENT_DESCRIPTION_MAX_LENGTH + 10_000);
  const cut = overLong.slice(0, EVENT_DESCRIPTION_MAX_LENGTH);

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);

    const apStub = {
      ...silentLifecycleRecorder,
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
    } as any;
    calendarInterface.setActivityPubInterface(apStub);

    eventService = new EventService(eventBus);
    eventService.setActivityPubInterface(apStub);

    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    const info = await accountService._setupAccount('desclimit@pavillion.dev', 'testpassword');
    testAccount = info.account;
    testCalendar = await calendarInterface.createCalendar(testAccount, 'desclimitcalendar');
  });

  afterAll(async () => {
    if (eventBus) {
      eventBus.removeAllListeners();
    }
    await env.cleanup();
  });

  describe('inbound federation writes', () => {
    const remoteEventId = (n: number) => `https://peer.example/calendars/theirs/events/${n.toString(16).padStart(8, '0')}-2222-4222-8222-222222222222`;

    it('stores an over-long peer description cut to the limit on create', async () => {
      const event = await calendarInterface.addRemoteEvent(testCalendar, {
        id: remoteEventId(1),
        content: { en: { name: 'Remote Long Event', description: overLong } },
      });

      const fetched = await calendarInterface.getEventById(event.id);
      expect(fetched.content('en').name).toBe('Remote Long Event');
      expect(fetched.content('en').description).toBe(cut);
    });

    it('stores a peer description at the limit unchanged', async () => {
      const atLimit = 'y'.repeat(EVENT_DESCRIPTION_MAX_LENGTH);
      const event = await calendarInterface.addRemoteEvent(testCalendar, {
        id: remoteEventId(2),
        content: { en: { name: 'Remote At Limit', description: atLimit } },
      });

      const fetched = await calendarInterface.getEventById(event.id);
      expect(fetched.content('en').description).toBe(atLimit);
    });

    it('cuts an over-long description on a peer update of an existing language', async () => {
      const event = await calendarInterface.addRemoteEvent(testCalendar, {
        id: remoteEventId(3),
        content: { en: { name: 'Remote Event', description: 'Short' } },
      });

      await calendarInterface.updateRemoteEvent(testCalendar, {
        id: event.id,
        content: { en: { name: 'Remote Event Renamed', description: overLong } },
      });

      const fetched = await calendarInterface.getEventById(event.id);
      expect(fetched.content('en').name).toBe('Remote Event Renamed');
      expect(fetched.content('en').description).toBe(cut);
    });

    it('cuts an over-long description on a language the peer update adds', async () => {
      const event = await calendarInterface.addRemoteEvent(testCalendar, {
        id: remoteEventId(4),
        content: { en: { name: 'Remote Event', description: 'Short' } },
      });

      await calendarInterface.updateRemoteEvent(testCalendar, {
        id: event.id,
        content: {
          en: { name: 'Remote Event', description: 'Short' },
          fr: { name: 'Événement distant', description: overLong },
        },
      });

      const fetched = await calendarInterface.getEventById(event.id);
      expect(fetched.content('fr').description).toBe(cut);
      expect(fetched.content('en').description).toBe('Short');
    });
  });

  describe('author-facing writes', () => {
    it('stores an over-limit description whole on an author create and update', async () => {
      // Author input is bounded by the request body size limit instead, so the
      // trusted branch must not cut it.
      const created = await calendarInterface.createEvent(testAccount, {
        calendarId: testCalendar.id,
        content: { en: { name: 'Author Long Event', description: overLong } },
        start_date: '2026-08-03',
      });

      let fetched = await calendarInterface.getEventById(created.id);
      expect(fetched.content('en').description).toBe(overLong);

      const updatedLong = 'z'.repeat(EVENT_DESCRIPTION_MAX_LENGTH + 5_000);
      await calendarInterface.updateEvent(testAccount, created.id, {
        content: { en: { name: 'Author Long Event', description: updatedLong } },
      });

      fetched = await calendarInterface.getEventById(created.id);
      expect(fetched.content('en').description).toBe(updatedLong);
    });
  });

  describe('ICS import writes', () => {
    it('cuts an over-long description on an import create', async () => {
      const event = await eventService.createEvent(testAccount, {
        calendarId: testCalendar.id,
        content: { en: { name: 'Imported Long Event', description: overLong } },
        start_date: '2026-08-01',
      }, { source: 'import' });

      const fetched = await calendarInterface.getEventById(event.id);
      expect(fetched.content('en').name).toBe('Imported Long Event');
      expect(fetched.content('en').description).toBe(cut);
    });

    it('cuts an over-long description on an import update', async () => {
      const event = await eventService.createEvent(testAccount, {
        calendarId: testCalendar.id,
        content: { en: { name: 'Imported Event', description: 'Short' } },
        start_date: '2026-08-02',
      }, { source: 'import' });

      await eventService.updateEvent(testAccount, event.id, {
        content: { en: { name: 'Imported Event', description: overLong } },
      }, { source: 'import' });

      const fetched = await calendarInterface.getEventById(event.id);
      expect(fetched.content('en').description).toBe(cut);
    });
  });
});
