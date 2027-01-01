import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import CalendarInterface from '@/server/calendar/interface';
import EventService from '@/server/calendar/service/events';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { EventContentEntity, EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';

/**
 * How updateRemoteEvent writes the schedules of an inbound Update: a remote
 * copy (no calendar_id) has its rows replaced by the ones sent, while an event
 * this instance owns has them matched by id.
 *
 * Entries are built with CalendarEventSchedule.toObject(), the shape a peer
 * sends. Wire parsing and filtering are covered by
 * activitypub/test/integration/inbound_schedule_filter.test.ts.
 */
describe('EventService.updateRemoteEvent — schedules (integration)', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let account: Account;
  let calendar: Calendar;
  const sandbox = sinon.createSandbox();

  const day = DateTime.utc().plus({ days: 10 }).startOf('day');
  const at = (hour: number, minute = 0, plusDays = 0) => day.plus({ days: plusDays }).set({ hour, minute });

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
      getEventSourceActors: async () => new Map(),
    } as never);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const info = await accountService._setupAccount('remoteschedules@pavillion.dev', 'testpassword');
    account = info.account;
    calendar = await calendarInterface.createCalendar(account, 'remoteschedules');
  });

  afterEach(() => {
    sandbox.restore();
  });

  afterAll(async () => {
    await env.cleanup();
  });

  /** A one-off as a peer sends it: its end is in eventEndTime, with no `end` key. */
  function oneOff(start: DateTime, eventEndTime: DateTime, id: string = uuidv4()): Record<string, any> {
    const schedule = new CalendarEventSchedule(id, start);
    schedule.eventEndTime = eventEndTime;
    const wire = schedule.toObject();
    delete wire.end;
    return wire;
  }

  function daily(start: DateTime, count: number): Record<string, any> {
    const schedule = new CalendarEventSchedule(uuidv4(), start);
    schedule.eventEndTime = start.plus({ hours: 1 });
    schedule.frequency = EventFrequency.DAILY;
    schedule.interval = 1;
    schedule.count = count;
    return schedule.toObject();
  }

  function cancellation(start: DateTime, hideFromPublic: boolean): Record<string, any> {
    const schedule = new CalendarEventSchedule(uuidv4(), start);
    schedule.isExclusion = true;
    schedule.hideFromPublic = hideFromPublic;
    return schedule.toObject();
  }

  async function seedRemoteCopy(schedules: Record<string, any>[]): Promise<string> {
    const id = uuidv4();
    await calendarInterface.addRemoteEvent(calendar, {
      id,
      content: { en: { name: 'Garden Party', description: '' } },
      schedules,
    });
    return id;
  }

  async function seedOwned(): Promise<string> {
    const event = await calendarInterface.createEvent(account, {
      calendarId: calendar.id,
      content: { en: { name: 'Owned Party', description: '' } },
      schedules: [{ start: at(9).toISO(), eventEndTime: at(11).toISO(), timezone: 'UTC' }],
    });
    return event.id;
  }

  async function update(id: string, params: Record<string, any>): Promise<void> {
    await calendarInterface.updateRemoteEvent(calendar, { id, ...params });
  }

  /** The event's stored rows as plain values, in start order. */
  async function rowsOf(eventId: string): Promise<Record<string, any>[]> {
    const rows = await EventScheduleEntity.findAll({ where: { event_id: eventId }, order: [['start_date', 'ASC']] });
    return rows.map(row => row.get({ plain: true }));
  }

  /** Everything updateRemoteEvent writes for the event, as plain values. */
  async function storedState(eventId: string) {
    const event = await EventEntity.findByPk(eventId);
    const content = await EventContentEntity.findAll({ where: { event_id: eventId }, order: [['language', 'ASC']] });
    return {
      event: event?.get({ plain: true }),
      content: content.map(row => row.get({ plain: true })),
      schedules: await rowsOf(eventId),
    };
  }

  /** Start times of the event's instances after a rebuild; no bus handlers are installed here. */
  async function rebuiltInstanceStarts(eventId: string): Promise<string[]> {
    await calendarInterface.buildEventInstances(await calendarInterface.getEventById(eventId));
    const instances = await EventInstanceEntity.findAll({ where: { event_id: eventId }, order: [['start_time', 'ASC']] });
    return instances.map(i => i.start_time.toISOString());
  }

  describe('on a remote copy', () => {
    it('replaces the stored schedule with the sender\'s, whose id it has never stored', async () => {
      const id = await seedRemoteCopy([oneOff(at(9), at(11))]);
      const [seeded] = await rowsOf(id);
      const sent = oneOff(at(10, 30), at(12, 30));

      await update(id, { schedules: [sent] });

      const rows = await rowsOf(id);
      expect(rows).toHaveLength(1);
      expect([seeded.id, sent.id]).not.toContain(rows[0].id);
      expect(rows[0].start_date).toEqual(at(10, 30).toJSDate());
      expect(rows[0].event_end_time).toEqual(at(12, 30).toJSDate());
      // A one-off sent without an end takes its new end time, not the old end.
      expect(rows[0].end_date).toEqual(at(12, 30).toJSDate());
    });

    it('stores cancellations as sent, and restores a date the next Update no longer cancels', async () => {
      const id = await seedRemoteCopy([daily(at(9), 3)]);

      await update(id, {
        schedules: [daily(at(9), 3), cancellation(at(9, 0, 1), true), cancellation(at(9, 0, 2), false)],
      });

      const exclusions = (await rowsOf(id)).filter(row => row.is_exclusion);
      expect(exclusions.map(row => [row.start_date, row.timezone, row.hide_from_public])).toEqual([
        [at(9, 0, 1).toJSDate(), 'UTC', true],
        [at(9, 0, 2).toJSDate(), 'UTC', false],
      ]);
      expect(await rebuiltInstanceStarts(id)).not.toContain(at(9, 0, 1).toJSDate().toISOString());

      await update(id, { schedules: [daily(at(9), 3), cancellation(at(9, 0, 2), false)] });

      const remaining = (await rowsOf(id)).filter(row => row.is_exclusion);
      expect(remaining.map(row => row.start_date)).toEqual([at(9, 0, 2).toJSDate()]);
      expect(await rebuiltInstanceStarts(id)).toContain(at(9, 0, 1).toJSDate().toISOString());
    });

    it('has no instance left when an Update moves its only date and hides the new one', async () => {
      const id = await seedRemoteCopy([oneOff(at(9), at(11))]);
      expect(await rebuiltInstanceStarts(id)).toEqual([at(9).toJSDate().toISOString()]);
      const oldRow = await EventInstanceEntity.findOne({ where: { event_id: id } });

      await update(id, { schedules: [oneOff(at(10, 30), at(12, 30)), cancellation(at(10, 30), true)] });

      expect(await rebuiltInstanceStarts(id)).toEqual([]);
      expect(await calendarInterface.getEventInstanceWithDetails(oldRow!.id)).toBeNull();
    });

    it('leaves another event\'s rows alone when a payload id names them', async () => {
      const id = await seedRemoteCopy([oneOff(at(9), at(11))]);
      const otherId = await seedRemoteCopy([oneOff(at(14), at(15))]);
      const otherBefore = await rowsOf(otherId);

      await update(id, { schedules: [oneOff(at(10, 30), at(12, 30), otherBefore[0].id)] });

      expect(await rowsOf(otherId)).toEqual(otherBefore);
      const rows = await rowsOf(id);
      expect(rows.map(row => row.start_date)).toEqual([at(10, 30).toJSDate()]);
      expect(rows[0].id).not.toBe(otherBefore[0].id);
    });

    it('leaves schedules alone when the Update carries none', async () => {
      const id = await seedRemoteCopy([daily(at(9), 3), cancellation(at(9, 0, 1), true)]);
      const before = await rowsOf(id);
      expect(before).toHaveLength(2);

      await update(id, { content: { en: { name: 'Harvest Supper', description: '' } } });

      expect(await rowsOf(id)).toEqual(before);
      expect((await calendarInterface.getEventById(id)).content('en').name).toBe('Harvest Supper');
    });

    it.each([
      ['an empty list', () => []],
      ['only a cancellation', () => [cancellation(at(9), true)]],
    ])('has no positive schedule and no instances when the origin sends %s', async (_label, schedules) => {
      const id = await seedRemoteCopy([oneOff(at(9), at(11))]);
      expect(await rebuiltInstanceStarts(id)).toHaveLength(1);
      const sent = schedules();

      await update(id, { schedules: sent });

      const rows = await rowsOf(id);
      expect(rows).toHaveLength(sent.length);
      expect(rows.filter(row => !row.is_exclusion)).toHaveLength(0);
      expect(await rebuiltInstanceStarts(id)).toEqual([]);
    });

    /** A remote copy with a place and two languages, so every kind of write has a row to change. */
    async function seedFullRemoteCopy(): Promise<string> {
      const id = uuidv4();
      await calendarInterface.addRemoteEvent(calendar, {
        id,
        content: { en: { name: 'Garden Party', description: '' }, fr: { name: 'Fête au jardin', description: '' } },
        location: { name: 'Old Hall' },
        schedules: [oneOff(at(9), at(11))],
      });
      return id;
    }

    /** Changes all of it: content by an update, a delete and a create. */
    function fullUpdate(): Record<string, any> {
      return {
        content: {
          en: { name: 'Harvest Supper', description: '' },
          fr: null,
          es: { name: 'Cena de la cosecha', description: '' },
        },
        location: { name: 'New Hall' },
        schedules: [oneOff(at(10, 30), at(12, 30)), oneOff(at(14), at(15))],
      };
    }

    it('rolls back content, schedule and event-row writes when the schedule writes fail', async () => {
      const id = await seedFullRemoteCopy();
      const before = await storedState(id);
      expect(before.event?.location_id).toBeTruthy();
      expect(before.content).toHaveLength(2);
      expect(before.schedules).toHaveLength(1);

      const { eventService } = calendarInterface as unknown as { eventService: EventService };
      const createSchedules = sandbox.stub(eventService, 'createEventSchedules');
      // After the rows are written, so the content writes and the new schedules have run.
      createSchedules.callsFake(async (...args) => {
        await createSchedules.wrappedMethod.apply(eventService, args);
        throw new Error('simulated schedule write failure');
      });

      await expect(update(id, fullUpdate())).rejects.toThrow('simulated schedule write failure');

      expect(createSchedules.callCount).toBe(1);
      expect(await storedState(id)).toEqual(before);
    });

    it('rolls back content and schedule writes when the event-row save fails', async () => {
      const id = await seedFullRemoteCopy();
      const before = await storedState(id);
      const save = sandbox.stub(EventEntity.prototype, 'save').rejects(new Error('simulated event save failure'));

      await expect(update(id, fullUpdate())).rejects.toThrow('simulated event save failure');

      expect(save.callCount).toBe(1);
      expect(await storedState(id)).toEqual(before);
    });
  });

  describe('on an event this instance owns', () => {
    it('updates the row a held schedule id names in place', async () => {
      const id = await seedOwned();
      const [held] = await rowsOf(id);

      await update(id, { schedules: [oneOff(at(10, 30), at(12, 30), held.id)] });

      const rows = await rowsOf(id);
      expect(rows.map(row => [row.id, row.start_date])).toEqual([[held.id, at(10, 30).toJSDate()]]);
    });

    it('refuses a schedule id no event holds', async () => {
      const id = await seedOwned();
      const before = await rowsOf(id);

      await expect(update(id, { schedules: [oneOff(at(10, 30), at(12, 30))] }))
        .rejects.toThrow('Schedule not found for event');

      expect(await rowsOf(id)).toEqual(before);
    });

    it('refuses a schedule id another event holds and leaves that event\'s row alone', async () => {
      const id = await seedOwned();
      const otherId = await seedOwned();
      const before = await rowsOf(id);
      const otherBefore = await rowsOf(otherId);

      await expect(update(id, { schedules: [oneOff(at(10, 30), at(12, 30), otherBefore[0].id)] }))
        .rejects.toThrow('Schedule not found for event');

      expect(await rowsOf(id)).toEqual(before);
      expect(await rowsOf(otherId)).toEqual(otherBefore);
    });

    /** Adds rows on successive days, straight to the table. */
    async function addRows(eventId: string, count: number, isExclusion: boolean): Promise<string[]> {
      const rows = Array.from({ length: count }, (_, i) => ({
        id: uuidv4(), event_id: eventId, timezone: 'UTC', start_date: at(9, 0, i).toJSDate(), is_exclusion: isExclusion,
      }));
      await EventScheduleEntity.bulkCreate(rows);
      return rows.map(row => row.id);
    }

    async function kindsOf(eventId: string): Promise<{ schedules: number; cancellations: number }> {
      const rows = await rowsOf(eventId);
      const cancellations = rows.filter(row => row.is_exclusion).length;
      return { schedules: rows.length - cancellations, cancellations };
    }

    it('counts entries that name a cancellation as cancellations when they leave out the flag', async () => {
      const id = await seedOwned();
      const [held] = await rowsOf(id);
      const cancelled = await addRows(id, 120, true);

      // As schedules, these would use up the limit and cost the new one its place.
      const added = { ...daily(at(9), 5), id: undefined };
      await update(id, { schedules: [{ id: held.id }, ...cancelled.map(cid => ({ id: cid })), added] });

      expect(await kindsOf(id)).toEqual({ schedules: 2, cancellations: 120 });
    });

    it('holds new cancellations to the limit whatever the entries that name stored ones say', async () => {
      const id = await seedOwned();
      const [held] = await rowsOf(id);
      const cancelled = await addRows(id, 1000, true);
      const added = { ...cancellation(at(9, 0, 1), true), id: undefined };

      await update(id, { schedules: [{ id: held.id }, ...cancelled.map(cid => ({ id: cid, isException: false })), added] });

      expect(await kindsOf(id)).toEqual({ schedules: 1, cancellations: 1000 });
      expect((await rowsOf(id)).map(row => row.id).sort()).toEqual([held.id, ...cancelled].sort());
    });

    it.each([
      ['a cancellation into a schedule', true, false],
      ['a schedule into a cancellation', false, true],
    ])('does not turn %s', async (_label, isExclusion, isException) => {
      const id = await seedOwned();
      const [held] = await rowsOf(id);
      const [row] = await addRows(id, 1, isExclusion);

      await update(id, { schedules: [{ id: held.id }, { id: row, isException }] });

      const stored = (await rowsOf(id)).find(r => r.id === row);
      expect(stored?.is_exclusion).toBe(isExclusion);
    });

    it('drops a cancellation the update leaves out', async () => {
      const id = await seedOwned();
      const [held] = await rowsOf(id);
      await addRows(id, 1, true);

      await update(id, { schedules: [{ id: held.id }] });

      expect(await kindsOf(id)).toEqual({ schedules: 1, cancellations: 0 });
    });

    describe.each([
      ['no start', {}],
      ['a start that cannot be read', { start: 'someday', timezone: 'Asia/Tokyo' }],
    ])('sent a repeating schedule with %s', (_label, fields) => {
      it('keeps the stored row it names, and that row\'s start', async () => {
        const id = await seedOwned();
        const [held] = await rowsOf(id);

        await update(id, { schedules: [{ id: held.id, frequency: 'weekly', interval: 2, ...fields }] });

        const stored = (await calendarInterface.getEventById(id)).schedules;
        expect(stored.map(s => [s.id, s.startDate?.toMillis(), s.frequency, s.interval]))
          .toEqual([[held.id, at(9).toMillis(), 'weekly', 2]]);
      });

      it('keeps a stored row that has no start either, with no dates', async () => {
        const id = await seedOwned();
        const [held] = await rowsOf(id);
        const row = uuidv4();
        await EventScheduleEntity.create({ id: row, event_id: id, timezone: 'UTC', frequency: 'weekly', interval: 1, is_exclusion: false });

        await update(id, { schedules: [{ id: held.id }, { id: row, frequency: 'weekly', interval: 1, ...fields }] });

        const stored = await rowsOf(id);
        expect(stored.map(r => r.id).sort()).toEqual([held.id, row].sort());
        expect(stored.find(r => r.id === row)?.start_date).toBeNull();
        expect(await rebuiltInstanceStarts(id)).toEqual([at(9).toISO()]);
      });

      it('does not store it as a new one', async () => {
        const id = await seedOwned();
        const [held] = await rowsOf(id);

        await update(id, { schedules: [{ id: held.id }, { frequency: 'weekly', interval: 1, ...fields }] });

        expect((await rowsOf(id)).map(row => [row.id, row.start_date])).toEqual([[held.id, held.start_date]]);
      });
    });

    it('writes a row once, from the last entry that names it', async () => {
      const id = await seedOwned();
      const [held] = await rowsOf(id);
      const writes = sandbox.spy(EventScheduleEntity.prototype, 'update');
      const entries = Array.from({ length: 300 }, (_, i) => oneOff(at(9, 0, i), at(11, 0, i), held.id));

      const event = await calendarInterface.updateRemoteEvent(calendar, { id, schedules: entries });

      expect(writes.callCount).toBe(1);
      expect(event.schedules).toHaveLength(1);
      expect((await rowsOf(id)).map(row => row.start_date)).toEqual([at(9, 0, 299).toJSDate()]);
    });

    it('refuses an unknown id before writing a new schedule, even past the limit', async () => {
      const id = await seedOwned();
      const before = await rowsOf(id);
      const bulkCreate = sandbox.spy(EventScheduleEntity, 'bulkCreate');
      const added = Array.from({ length: 150 }, (_, i) => ({ ...oneOff(at(9, 0, i), at(11, 0, i)), id: undefined }));

      await expect(update(id, { schedules: [...added, oneOff(at(9, 0, 900), at(11, 0, 900))] }))
        .rejects.toThrow('Schedule not found for event');

      expect(bulkCreate.called).toBe(false);
      expect(await rowsOf(id)).toEqual(before);
    });

    it.each([0, '', 'false'])('stores new entries flagged %j as the cancellations they are counted as', async (flag) => {
      const id = await seedOwned();
      const [held] = await rowsOf(id);
      const flagged = Array.from({ length: 1001 }, (_, i) => ({ start: at(9, 0, i).toISO(), timezone: 'UTC', isException: flag }));

      await update(id, { schedules: [{ id: held.id }, ...flagged] });
      expect(await kindsOf(id)).toEqual({ schedules: 1, cancellations: 1000 });

      const copy = await seedRemoteCopy([oneOff(at(9), at(11)), ...flagged]);
      expect(await kindsOf(copy)).toEqual({ schedules: 1, cancellations: 1000 });
    });
  });

  describe.each<[string, unknown]>([
    ['a string', 'daily'],
    ['an object with a length', { length: 2, 0: {}, 1: {} }],
    ['a number', 7],
  ])('when the schedules value is %s', (_label, value) => {
    const notAList = value as Record<string, any>[];

    it.each([
      ['a remote copy', () => seedRemoteCopy([daily(at(9), 3), cancellation(at(9, 0, 1), true)])],
      ['an event this instance owns', () => seedOwned()],
    ])('an Update leaves the stored rows of %s as they are', async (_kind, seed) => {
      const id = await seed();
      const before = await rowsOf(id);

      const event = await calendarInterface.updateRemoteEvent(calendar, {
        id, content: { en: { name: 'Harvest Supper', description: '' } }, schedules: notAList,
      });

      expect(event.schedules).toEqual([]);
      expect(event.content('en').name).toBe('Harvest Supper');
      expect(await rowsOf(id)).toEqual(before);
    });

    it('a Create stores the event without schedules', async () => {
      const id = await seedRemoteCopy(notAList);

      expect(await rowsOf(id)).toEqual([]);
      expect((await calendarInterface.getEventById(id)).content('en').name).toBe('Garden Party');
    });
  });

  describe.each<[string, unknown]>([
    ['null', null],
    ['a string', 'daily'],
    ['a number', 7],
    ['a boolean', true],
    ['a nested list', [{ start: '2030-04-01T13:00:00Z' }]],
  ])('when an entry of the schedules list is %s', (_label, value) => {
    const unreadable = value as Record<string, any>;
    const good = () => ({ ...oneOff(at(10, 30), at(12, 30)), id: undefined });

    /** An event this instance owns, as a Create from a remote editor stores it. */
    async function seedOwnedByEditor(schedules: Record<string, any>[]): Promise<string> {
      const id = uuidv4();
      await calendarInterface.addRemoteEvent(calendar, {
        id,
        calendarId: calendar.id,
        content: { en: { name: 'Garden Party', description: '' } },
        schedules,
      });
      return id;
    }

    it.each([
      ['a remote copy', seedRemoteCopy],
      ['an event this instance owns', seedOwnedByEditor],
    ])('a Create of %s stores the other entry', async (_kind, seed) => {
      const id = await seed([unreadable, good()]);

      expect((await rowsOf(id)).map(row => row.start_date)).toEqual([at(10, 30).toJSDate()]);
    });

    it.each([
      ['a remote copy', () => seedRemoteCopy([daily(at(9), 3)])],
      ['an event this instance owns', () => seedOwned()],
    ])('an Update of %s stores the other entry', async (_kind, seed) => {
      const id = await seed();

      await update(id, { schedules: [unreadable, good()] });

      expect((await rowsOf(id)).map(row => row.start_date)).toEqual([at(10, 30).toJSDate()]);
    });

    it('an Update keeps the row of an owned event that the other entry names', async () => {
      const id = await seedOwned();
      const [held] = await rowsOf(id);

      await update(id, { schedules: [unreadable, oneOff(at(10, 30), at(12, 30), held.id)] });

      const rows = await rowsOf(id);
      expect(rows.map(row => [row.id, row.start_date])).toEqual([[held.id, at(10, 30).toJSDate()]]);
    });

    it.each([
      ['a remote copy', () => seedRemoteCopy([daily(at(9), 3), cancellation(at(9, 0, 1), true)])],
      ['an event this instance owns', () => seedOwned()],
    ])('an Update with nothing else leaves the stored rows of %s as they are', async (_kind, seed) => {
      const id = await seed();
      const before = await rowsOf(id);

      await update(id, { content: { en: { name: 'Harvest Supper', description: '' } }, schedules: [unreadable] });

      expect(await rowsOf(id)).toEqual(before);
      expect((await calendarInterface.getEventById(id)).content('en').name).toBe('Harvest Supper');
    });

    it('a Create with nothing else stores the event without schedules', async () => {
      const id = await seedRemoteCopy([unreadable]);

      expect(await rowsOf(id)).toEqual([]);
      expect((await calendarInterface.getEventById(id)).content('en').name).toBe('Garden Party');
    });
  });

  it('stores a copy whose schedules share a start and carry ids that are not strings', async () => {
    const odd = Array.from({ length: 101 }, () => ({ ...oneOff(at(9), at(11)), id: { toString: 1 } }));
    const id = await seedRemoteCopy(odd);
    expect(await rowsOf(id)).toHaveLength(100);

    await update(id, { schedules: odd });
    expect(await rowsOf(id)).toHaveLength(100);
  });
});
