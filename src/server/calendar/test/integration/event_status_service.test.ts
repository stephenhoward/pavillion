import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { Transaction } from 'sequelize';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { EventNotFoundError, InsufficientCalendarPermissionsError } from '@/common/exceptions/calendar';
import { ValidationError } from '@/common/exceptions/base';
import CalendarInterface from '@/server/calendar/interface';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventRepostEntity } from '@/server/calendar/entity/event_repost';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { silentLifecycleRecorder } from '@/server/calendar/test/helpers/lifecycle-recorder';

/**
 * Cancelling and restoring a whole event, against a real (in-memory) database
 * through CalendarInterface.
 */
describe('Whole-event cancel and restore (service integration, real DB)', () => {
  const ZONE = 'America/New_York';

  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let calendarInterface: CalendarInterface;
  let owner: Account;
  let stranger: Account;
  let calendar: Calendar;
  let strangerCalendar: Calendar;
  let updatedSpy: sinon.SinonSpy;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      ...silentLifecycleRecorder,
      getSharedEventIds: async () => [],
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
      getEventSourceActors: async () => new Map(),
    } as never);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    owner = (await accountService._setupAccount('status-owner@pavillion.dev', 'testpassword')).account;
    stranger = (await accountService._setupAccount('status-stranger@pavillion.dev', 'testpassword')).account;
    calendar = await calendarInterface.createCalendar(owner, 'statusowner');
    strangerCalendar = await calendarInterface.createCalendar(stranger, 'statusstranger');
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(() => {
    updatedSpy = sinon.spy();
    eventBus.on('eventUpdated', updatedSpy);
  });

  afterEach(() => {
    eventBus.off('eventUpdated', updatedSpy);
    sinon.restore();
  });

  /** The `eventUpdated` calls so far, once any emit due after a commit has fired. */
  async function updatedCallCount(): Promise<number> {
    // The emit is a setImmediate queued at commit, so it runs before this one.
    await new Promise(resolve => setImmediate(resolve));
    return updatedSpy.callCount;
  }

  /** A start `days` from now at 14:00 in a zone that is never at UTC. */
  function upcomingStart(days: number): DateTime {
    return DateTime.now().setZone(ZONE).plus({ days }).set({ hour: 14, minute: 0, second: 0, millisecond: 0 });
  }

  async function createEvent(schedule: Record<string, any> = {}): Promise<CalendarEvent> {
    const start = upcomingStart(10);
    const wallTime = (dt: DateTime) => dt.toISO({ includeOffset: false });
    return calendarInterface.createEvent(owner, {
      calendarId: calendar.id,
      content: { en: { name: 'Street Fair', description: 'All day' } },
      schedules: [{
        start: wallTime(start),
        eventEndTime: wallTime(start.plus({ hours: 1 })),
        timezone: ZONE,
        ...schedule,
      }],
    });
  }

  async function storedStatus(eventId: string): Promise<string> {
    return (await EventEntity.findByPk(eventId))!.status;
  }

  /** The event's schedule rows as stored, in a stable order. */
  async function storedSchedules(eventId: string, where: Record<string, any> = {}) {
    const rows = await EventScheduleEntity.findAll({ where: { event_id: eventId, ...where }, order: [['id', 'ASC']] });
    return rows.map(row => row.get({ plain: true }));
  }

  const storedExclusions = (eventId: string) => storedSchedules(eventId, { is_exclusion: true });

  it('cancels and restores, keeping dates, content and reposts', async () => {
    const event = await createEvent();
    const schedulesBefore = await storedSchedules(event.id);
    await EventRepostEntity.create({ event_id: event.id, calendar_id: strangerCalendar.id });

    const cancelled = await calendarInterface.cancelEvent(owner, event.id);
    expect(cancelled.id).toBe(event.id);
    expect(cancelled.status).toBe('cancelled');
    expect(await storedStatus(event.id)).toBe('cancelled');

    const restored = await calendarInterface.restoreEvent(owner, event.id);
    expect(restored.id).toBe(event.id);
    expect(restored.status).toBe('scheduled');
    expect(await storedStatus(event.id)).toBe('scheduled');

    for (const result of [cancelled, restored]) {
      expect(result.content('en').name).toBe('Street Fair');
      expect(result.content('en').description).toBe('All day');
      expect(result.schedules.map(s => s.startDate!.toMillis())).toEqual([event.schedules[0].startDate!.toMillis()]);
    }
    expect(await storedSchedules(event.id)).toEqual(schedulesBefore);
    expect(await EventRepostEntity.count({ where: { event_id: event.id } })).toBe(1);
  });

  it('emits one eventUpdated with the full event per change, and none for a repeat', async () => {
    const event = await createEvent();

    await calendarInterface.restoreEvent(owner, event.id);
    expect(await updatedCallCount()).toBe(0);

    await calendarInterface.cancelEvent(owner, event.id);
    expect(await updatedCallCount()).toBe(1);

    const repeat = await calendarInterface.cancelEvent(owner, event.id);
    expect(repeat.status).toBe('cancelled');
    expect(await updatedCallCount()).toBe(1);

    await calendarInterface.restoreEvent(owner, event.id);
    expect(await updatedCallCount()).toBe(2);

    updatedSpy.args.forEach(([payload], i) => {
      expect(Object.keys(payload).sort()).toEqual(['calendar', 'event', 'outboxIds', 'skipRebuild']);
      expect(payload.calendar.id).toBe(calendar.id);
      expect(payload.skipRebuild).toBe(true);
      expect(payload.event.status).toBe(['cancelled', 'scheduled'][i]);
      expect(payload.event.content('en').name).toBe('Street Fair');
      expect(payload.event.schedules).toHaveLength(1);
    });
  });

  describe('refusals', () => {
    /** Both methods refuse, from the status each would change, silently. */
    async function expectRefused(account: Account, eventId: string, error: new (...args: any[]) => Error) {
      await EventEntity.update({ status: 'scheduled' }, { where: { id: eventId } });
      await expect(calendarInterface.cancelEvent(account, eventId)).rejects.toBeInstanceOf(error);
      expect(await storedStatus(eventId)).toBe('scheduled');

      await EventEntity.update({ status: 'cancelled' }, { where: { id: eventId } });
      await expect(calendarInterface.restoreEvent(account, eventId)).rejects.toBeInstanceOf(error);
      expect(await storedStatus(eventId)).toBe('cancelled');

      expect(await updatedCallCount()).toBe(0);
    }

    it('refuses an account that cannot edit the calendar', async () => {
      const event = await createEvent();
      await expectRefused(stranger, event.id, InsufficientCalendarPermissionsError);
    });

    it('refuses an editor of a calendar that only reposts the event', async () => {
      const event = await createEvent();
      await EventRepostEntity.create({ event_id: event.id, calendar_id: strangerCalendar.id });
      await expectRefused(stranger, event.id, InsufficientCalendarPermissionsError);
    });

    it('refuses a remote event, even one the account reposts', async () => {
      const remoteId = uuidv4();
      await EventEntity.create({
        id: remoteId,
        calendar_id: null,
        event_source_url: `https://remote.example/events/${remoteId}`,
      });
      await EventRepostEntity.create({ event_id: remoteId, calendar_id: calendar.id });
      await expectRefused(owner, remoteId, InsufficientCalendarPermissionsError);
    });

    it('refuses an unknown or malformed id', async () => {
      await expect(calendarInterface.cancelEvent(owner, uuidv4())).rejects.toBeInstanceOf(EventNotFoundError);
      await expect(calendarInterface.restoreEvent(owner, uuidv4())).rejects.toBeInstanceOf(EventNotFoundError);
      await expect(calendarInterface.cancelEvent(owner, 'not-a-uuid')).rejects.toBeInstanceOf(ValidationError);
      expect(await updatedCallCount()).toBe(0);
    });
  });

  describe('date cancellations', () => {
    it('removes the shown date cancellation of a one-off event', async () => {
      const event = await createEvent();
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, event.schedules[0].startDate!, false);
      // The two rows hold one instant as different digits.
      const [exclusion] = await storedExclusions(event.id);
      const positive = (await storedSchedules(event.id)).find(row => !row.is_exclusion)!;
      expect(exclusion.start_date).not.toEqual(positive.start_date);

      const cancelled = await calendarInterface.cancelEvent(owner, event.id);

      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.schedules.filter(s => s.isExclusion)).toEqual([]);
      expect(await storedExclusions(event.id)).toEqual([]);
      expect(await storedSchedules(event.id)).toEqual([positive]);
      expect(await updatedCallCount()).toBe(1);
      expect(updatedSpy.firstCall.args[0].event.schedules).toHaveLength(1);
    });

    it('locks the schedule rows it reads to find the date cancellation', async () => {
      const event = await createEvent();
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, event.schedules[0].startDate!, false);
      const findAll = sinon.spy(EventScheduleEntity, 'findAll');

      await calendarInterface.cancelEvent(owner, event.id);

      // SQLite takes no row locks, so the request for one is what can be checked.
      const locking = findAll.getCalls().filter(call => call.args[0]?.lock === Transaction.LOCK.UPDATE);
      expect(locking).toHaveLength(1);
      expect(locking[0].args[0]!.where).toEqual({ event_id: event.id });
      expect(locking[0].args[0]!.transaction).toBeDefined();
    });

    it('keeps a shown cancellation at another instant than the one-off date', async () => {
      const event = await createEvent();
      const other = event.schedules[0].startDate!.plus({ days: 1 });
      await EventScheduleEntity.create({
        id: uuidv4(),
        event_id: event.id,
        timezone: 'UTC',
        start_date: other.toUTC().toJSDate(),
        is_exclusion: true,
        hide_from_public: false,
      });
      const before = await storedExclusions(event.id);
      expect(before).toHaveLength(1);

      await calendarInterface.cancelEvent(owner, event.id);

      expect(await storedStatus(event.id)).toBe('cancelled');
      expect(await storedExclusions(event.id)).toEqual(before);
    });

    it('changes nothing when removing the date cancellation fails', async () => {
      const event = await createEvent();
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, event.schedules[0].startDate!, false);
      const before = await storedSchedules(event.id);
      const destroy = sinon.stub(EventScheduleEntity.prototype, 'destroy').rejects(new Error('write failed'));

      await expect(calendarInterface.cancelEvent(owner, event.id)).rejects.toThrow('write failed');

      expect(destroy.callCount).toBe(1);
      expect(await storedStatus(event.id)).toBe('scheduled');
      expect(await storedSchedules(event.id)).toEqual(before);
      expect(await updatedCallCount()).toBe(0);
    });

    it('keeps the hidden date cancellation of a one-off event', async () => {
      const event = await createEvent();
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, event.schedules[0].startDate!, true);
      const before = await storedExclusions(event.id);
      expect(before).toHaveLength(1);

      await calendarInterface.cancelEvent(owner, event.id);
      expect(await storedExclusions(event.id)).toEqual(before);

      await calendarInterface.restoreEvent(owner, event.id);
      expect(await storedExclusions(event.id)).toEqual(before);
    });

    it('keeps every date cancellation of a recurring event', async () => {
      const event = await createEvent({ frequency: 'daily', interval: 1, count: 5 });
      const first = event.schedules[0].startDate!;
      // The first date is the schedule's own start, the one a one-off would lose.
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, first, false);
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, first.plus({ days: 1 }), true);
      const before = await storedExclusions(event.id);
      expect(before).toHaveLength(2);

      await calendarInterface.cancelEvent(owner, event.id);
      expect(await storedExclusions(event.id)).toEqual(before);

      await calendarInterface.restoreEvent(owner, event.id);
      expect(await storedExclusions(event.id)).toEqual(before);
    });

    it('keeps the date cancellations of an event with several one-off dates', async () => {
      const event = await createEvent();
      const first = event.schedules[0].startDate!;
      const second = EventScheduleEntity.build({
        ...(await storedSchedules(event.id))[0],
        id: uuidv4(),
        start_date: EventScheduleEntity.toStorageDate(first.plus({ days: 1 })),
        event_end_time: null,
      });
      await second.save();
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, first, false);
      const before = await storedExclusions(event.id);
      expect(before).toHaveLength(1);

      await calendarInterface.cancelEvent(owner, event.id);

      expect(await storedExclusions(event.id)).toEqual(before);
    });
  });
});
