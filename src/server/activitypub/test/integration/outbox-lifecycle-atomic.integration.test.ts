/**
 * A change to a local event and the outbox rows that announce it commit
 * together or not at all, so a restart at any moment loses neither.
 *
 * No lifecycle listener is installed on the bus, which stands in for a process
 * that stops right after the commit: what a call leaves in the database when it
 * returns is all that a restart would find. For the same reason nothing here
 * waits on background work, except for the one setImmediate that separates a
 * commit from its emit.
 *
 * Cancelling or restoring a single date still records after the commit, in its
 * listener; occurrence-cancel-update.integration.test.ts covers that it sends
 * its Update.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import axios from 'axios';
import request from 'supertest';
import express from 'express';
import { EventEmitter } from 'events';
import { DatabaseError, Transaction, type SaveOptions } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';

const { logLines } = vi.hoisted(() => ({ logLines: [] as string[] }));

// The real logger is silent under test. This one has the same serializers and
// keeps what it would have printed.
vi.mock('@/server/common/helper/logger', async () => {
  const { default: pino } = await import('pino');
  const { logSerializers } = await import('@/server/common/helper/log-serializers');
  const root = pino({ level: 'trace', serializers: logSerializers }, { write: (line: string) => { logLines.push(line); } });
  return { default: root, createLogger: (domain: string) => root.child({ domain }) };
});

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { AVAILABLE_LANGUAGES } from '@/common/i18n/languages';
import AccountsInterface from '@/server/accounts/interface';
import AccountService from '@/server/accounts/service/account';
import ActivityPubInterface from '@/server/activitypub/interface';
import CreateActivity from '@/server/activitypub/model/action/create';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import UpdateActivity from '@/server/activitypub/model/action/update';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import { EventObject } from '@/server/activitypub/model/object/event';
import { NoteObject } from '@/server/activitypub/model/object/note';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import {
  ActivityPubInboxMessageEntity,
  ActivityPubOutboxMessageEntity,
  FollowerCalendarEntity,
} from '@/server/activitypub/entity/activitypub';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import EventRoutes from '@/server/calendar/api/v1/events';
import CalendarInterface from '@/server/calendar/interface';
import { EventContentEntity, EventEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventCategoryAssignmentEntity } from '@/server/calendar/entity/event_category_assignment';
import { EventCategoryEntity } from '@/server/calendar/entity/event_category';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import { MediaEntity } from '@/server/media/entity/media';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

const LIFECYCLE_EVENTS = ['eventCreated', 'eventUpdated', 'eventDeleted'];

type Message = Record<string, any>;

describe('A local event change and its outbox rows are written together', () => {
  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let calendarInterface: CalendarInterface;
  let apInterface: ActivityPubInterface;
  let account: Account;
  let calendar: Calendar;
  let follower: Calendar;
  let sandbox: sinon.SinonSandbox;
  let emitted: { name: string; payload: any }[];

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    apInterface = new ActivityPubInterface(eventBus, calendarInterface, new AccountsInterface());
    calendarInterface.setActivityPubInterface(apInterface);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    account = (await accountService._setupAccount('atomic-owner@pavillion.dev', 'testpassword')).account;
    const followerAccount = (await accountService._setupAccount('atomic-follower@pavillion.dev', 'testpassword')).account;
    calendar = await calendarInterface.createCalendar(account, 'atomicowner');
    follower = await calendarInterface.createCalendar(followerAccount, 'atomicfollower');

    const [, followerActor] = await Promise.all([calendar, follower].map(local => CalendarActorEntity.create({
      id: uuidv4(),
      actor_type: 'local',
      calendar_id: local.id,
      actor_uri: ActivityPubActor.actorUrl(local),
    })));
    await FollowerCalendarEntity.create({ id: uuidv4(), calendar_actor_id: followerActor.id, calendar_id: calendar.id });

    for (const name of LIFECYCLE_EVENTS) {
      eventBus.on(name, payload => { emitted.push({ name, payload }); });
    }
  });

  afterAll(async () => {
    eventBus.removeAllListeners();
    await env.cleanup();
  });

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    sandbox.stub(axios, 'get').rejects(new Error('Stubbed: no network in test'));
    sandbox.stub(axios, 'post').rejects(new Error('Stubbed: no network in test'));
    await reset();
  });

  afterEach(() => {
    sandbox.restore();
  });

  /** Forgets everything recorded, delivered, emitted and logged so far. */
  async function reset(): Promise<void> {
    await afterCommitEmits();
    await ActivityPubOutboxMessageEntity.destroy({ where: {} });
    await ActivityPubInboxMessageEntity.destroy({ where: {} });
    emitted = [];
    logLines.length = 0;
  }

  /** Resolves once an emit queued at an earlier commit has fired. */
  function afterCommitEmits(): Promise<void> {
    return new Promise(resolve => { setImmediate(resolve); });
  }

  function createEvent(params: Record<string, any> = {}): Promise<CalendarEvent> {
    return calendarInterface.createEvent(account, {
      calendarId: calendar.id,
      content: { en: { name: 'Street Fair', description: 'All day' } },
      schedules: [{ start: '2030-06-01T14:00:00', eventEndTime: '2030-06-01T15:00:00', timezone: 'America/New_York' }],
      ...params,
    });
  }

  /** An event that already exists when the test begins. */
  async function existingEvent(params: Record<string, any> = {}): Promise<CalendarEvent> {
    const event = await createEvent(params);
    await reset();
    return event;
  }

  /** An existing event that is already cancelled. */
  async function cancelledEvent(): Promise<CalendarEvent> {
    const event = await createEvent();
    await calendarInterface.cancelEvent(account, event.id);
    await reset();
    return event;
  }

  /**
   * Gives an event one instance and one category. No listener builds instances
   * here, so without this a rollback check would compare empty lists.
   */
  async function addInstanceAndCategory(event: CalendarEvent): Promise<void> {
    await EventInstanceEntity.create({
      id: uuidv4(),
      event_id: event.id,
      calendar_id: calendar.id,
      start_time: new Date('2030-06-01T18:00:00Z'),
      end_time: new Date('2030-06-01T19:00:00Z'),
    });
    const category = await EventCategoryEntity.create({ id: uuidv4(), calendar_id: calendar.id });
    await EventCategoryAssignmentEntity.create({ id: uuidv4(), event_id: event.id, category_id: category.id });
  }

  const objectId = (message: Message): string => typeof message.object === 'string' ? message.object : message.object.id;

  /** The messages stored in the outbox about an event, its Event activity before its Note. */
  async function messagesAbout(event: CalendarEvent): Promise<Message[]> {
    const rows = await ActivityPubOutboxMessageEntity.findAll();
    return [EventObject.eventUrl(calendar, event), NoteObject.noteUrl(calendar, event)]
      .flatMap(id => rows.map(row => row.message as Message).filter(message => objectId(message) === id));
  }

  /** Everything stored about an event, to compare before and after. */
  async function snapshot(eventId: string): Promise<unknown> {
    const plain = (rows: { get(options: { plain: true }): unknown }[]) => rows.map(row => row.get({ plain: true }));
    const where = { event_id: eventId };
    return {
      event: plain(await EventEntity.findAll({ where: { id: eventId } })),
      content: plain(await EventContentEntity.findAll({ where, order: [['id', 'ASC']] })),
      schedules: plain(await EventScheduleEntity.findAll({ where, order: [['id', 'ASC']] })),
      instances: plain(await EventInstanceEntity.findAll({ where, order: [['id', 'ASC']] })),
      categories: plain(await EventCategoryAssignmentEntity.findAll({ where, order: [['id', 'ASC']] })),
      objects: plain(await EventObjectEntity.findAll({ where })),
    };
  }

  /**
   * Makes the `nth` new outbox row fail to insert, as the database reports it:
   * the error carries the statement and the activity it was writing.
   */
  function failOutboxInsert(nth: number): void {
    const realSave = ActivityPubOutboxMessageEntity.prototype.save;
    let inserts = 0;
    sandbox.stub(ActivityPubOutboxMessageEntity.prototype, 'save').callsFake(
      async function (this: ActivityPubOutboxMessageEntity, options?: SaveOptions) {
        if (this.isNewRecord && ++inserts === nth) {
          const bound = JSON.stringify(this.message);
          throw new DatabaseError(Object.assign(
            new Error(`simulated insert failure: ${bound}`),
            { sql: `INSERT INTO ap_outbox VALUES (${bound})`, parameters: [bound] },
          ));
        }
        return realSave.call(this, options);
      },
    );
  }

  const edit = (event: CalendarEvent, params: Record<string, any> = { content: { en: { name: 'Night Market' } } }) =>
    calendarInterface.updateEvent(account, event.id, params);

  // Each change, with how to prepare the event it is made to.
  const CHANGES = [
    { change: 'edit', type: 'Update', prepare: () => existingEvent(), make: (event: CalendarEvent) => edit(event) },
    {
      change: 'delete', type: 'Delete', prepare: () => existingEvent(),
      make: (event: CalendarEvent) => calendarInterface.deleteEvent(account, event.id),
    },
    {
      change: 'cancel', type: 'Update', prepare: () => existingEvent(),
      make: (event: CalendarEvent) => calendarInterface.cancelEvent(account, event.id),
    },
    {
      change: 'restore', type: 'Update', prepare: () => cancelledEvent(),
      make: (event: CalendarEvent) => calendarInterface.restoreEvent(account, event.id),
    },
  ];

  describe('with no lifecycle listener', () => {
    it.each([
      { change: 'create', type: 'Create', prepare: async () => null, make: () => createEvent() },
      ...CHANGES,
    ])('$change: both rows exist once the call returns, and a drain delivers them to a local follower', async ({ type, prepare, make }) => {
      const existing = await prepare();
      const event = existing ?? await make(null as never) as CalendarEvent;
      if (existing) {
        await make(existing);
      }

      const messages = await messagesAbout(event);
      expect(messages.map(message => [message.type, objectId(message)])).toEqual([
        [type, EventObject.eventUrl(calendar, event)],
        [type, NoteObject.noteUrl(calendar, event)],
      ]);

      await apInterface.processOutboxMessages();

      const delivered = await ActivityPubInboxMessageEntity.findAll({ where: { calendar_id: follower.id } });
      expect(delivered.map(row => row.id).sort()).toEqual(messages.map(message => message.id).sort());
    });

    it('an edit\'s rows carry the new content', async () => {
      const event = await existingEvent();

      await edit(event);

      const messages = await messagesAbout(event);
      expect(messages.map(message => message.object.name)).toEqual(['Night Market', 'Night Market']);
    });

    it('a cancel\'s and a restore\'s rows carry the new status and the whole event', async () => {
      const event = await existingEvent();

      await calendarInterface.cancelEvent(account, event.id);
      const [cancel] = await messagesAbout(event);
      expect(cancel.object).toMatchObject({ eventStatus: 'EventCancelled', name: 'Street Fair' });
      expect(cancel.object['pavillion:schedules']).toHaveLength(1);

      await reset();
      await calendarInterface.restoreEvent(account, event.id);
      const [restore] = await messagesAbout(event);
      expect(restore.object).toMatchObject({ eventStatus: 'EventScheduled', name: 'Street Fair' });
    });

    it('a cancel or a restore that changes nothing records nothing', async () => {
      const scheduled = await existingEvent();
      const cancelled = await cancelledEvent();

      await calendarInterface.restoreEvent(account, scheduled.id);
      await calendarInterface.cancelEvent(account, cancelled.id);

      expect(await ActivityPubOutboxMessageEntity.count()).toBe(0);
    });

    it('a delete of an event with every language and an image records its rows', async () => {
      const event = await existingEvent({
        content: Object.fromEntries(AVAILABLE_LANGUAGES.map(({ code }) => [
          code, { name: `Fair ${code}`, description: 'd'.repeat(5000), imageAlt: `Alt ${code}` },
        ])),
      });
      const media = await MediaEntity.create({
        id: uuidv4(),
        calendar_id: calendar.id,
        sha256: 'a'.repeat(64),
        original_filename: 'fair.jpg',
        mime_type: 'image/jpeg',
        file_size: 1024,
        status: 'approved',
        uploaded_at: new Date(),
      });
      await EventEntity.update({ media_id: media.id }, { where: { id: event.id } });
      expect(await EventContentEntity.count({ where: { event_id: event.id } })).toBe(AVAILABLE_LANGUAGES.length);

      await calendarInterface.deleteEvent(account, event.id);

      expect(await EventEntity.findByPk(event.id)).toBeNull();
      expect((await messagesAbout(event)).map(message => message.type)).toEqual(['Delete', 'Delete']);
    });
  });

  it('emits each change once, after the commit, with the ids of its rows in the order written', async () => {
    const event = await createEvent();
    await edit(event);
    await calendarInterface.cancelEvent(account, event.id);
    await calendarInterface.deleteEvent(account, event.id);
    await afterCommitEmits();

    expect(emitted.map(({ name }) => name)).toEqual(['eventCreated', 'eventUpdated', 'eventUpdated', 'eventDeleted']);
    for (const { name, payload } of emitted) {
      const rows = await Promise.all(payload.outboxIds.map((id: string) => ActivityPubOutboxMessageEntity.findByPk(id)));
      expect(rows.map(row => objectId(row.message)), name).toEqual([
        EventObject.eventUrl(calendar, event), NoteObject.noteUrl(calendar, event),
      ]);
    }
  });

  describe('when the second outbox row cannot be written', () => {
    it('a create leaves no event, no ActivityPub identity, no row and no emit', async () => {
      const before = [await EventEntity.count(), await EventContentEntity.count(), await EventScheduleEntity.count(), await EventObjectEntity.count()];
      failOutboxInsert(2);

      await expect(createEvent()).rejects.toBeInstanceOf(DatabaseError);

      await afterCommitEmits();
      expect([await EventEntity.count(), await EventContentEntity.count(), await EventScheduleEntity.count(), await EventObjectEntity.count()])
        .toEqual(before);
      expect(await ActivityPubOutboxMessageEntity.count()).toBe(0);
      expect(emitted).toEqual([]);
    });

    it.each(CHANGES)('$change: the event stays as it was, with no row and no emit', async ({ prepare, make }) => {
      const event = await prepare();
      await addInstanceAndCategory(event);
      const before = await snapshot(event.id);
      failOutboxInsert(2);

      await expect(make(event)).rejects.toBeInstanceOf(DatabaseError);

      await afterCommitEmits();
      expect(await snapshot(event.id)).toEqual(before);
      expect(await ActivityPubOutboxMessageEntity.count()).toBe(0);
      expect(emitted).toEqual([]);
    });

    // One transaction covers a whole import, so the first event goes too.
    it('an import of two events leaves neither', async () => {
      const vevent = (uid: string) => [
        'BEGIN:VEVENT', `UID:${uid}@example.test`, 'DTSTAMP:20300422T100000Z',
        'DTSTART:20300422T100000Z', 'DTEND:20300422T110000Z', `SUMMARY:Imported ${uid}`, 'END:VEVENT',
      ];
      const file = Buffer.from([
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//pavillion//test//EN', ...vevent('a'), ...vevent('b'), 'END:VCALENDAR', '',
      ].join('\r\n'));
      const before = [await EventEntity.count(), await EventObjectEntity.count(), await ImportSourceEntity.count()];
      // The second event's Note, after both of the first event's rows.
      failOutboxInsert(4);

      await expect(calendarInterface.createImportSourceFromFile(account, calendar.id, file, 'two.ics')).rejects.toThrow();

      await afterCommitEmits();
      expect([await EventEntity.count(), await EventObjectEntity.count(), await ImportSourceEntity.count()]).toEqual(before);
      expect(await ActivityPubOutboxMessageEntity.count()).toBe(0);
      expect(emitted).toEqual([]);
    });

    it('the delete route answers a generic 500, and neither it nor the log carries the activity or the content', async () => {
      const event = await existingEvent({ content: { en: { name: 'Unlisted Supper', description: 'Behind the bakery' } } });
      await addInstanceAndCategory(event);
      const before = await snapshot(event.id);
      failOutboxInsert(2);
      const app = express();
      app.use((req, _res, next) => { req.user = account; next(); });
      const routes = new EventRoutes(calendarInterface);
      app.delete('/events/:id', (req, res) => routes.deleteEvent(req, res));

      const response = await request(app).delete(`/events/${event.id}`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'An error occurred while deleting the event' });
      expect(await snapshot(event.id)).toEqual(before);

      const recordingFailures = logLines.map(line => JSON.parse(line)).filter(line => line.eventId === event.id);
      expect(recordingFailures).toHaveLength(1);
      expect(recordingFailures[0]).toMatchObject({ domain: 'calendar', calendarId: calendar.id });
      const logged = logLines.join('');
      for (const secret of [
        'Unlisted Supper', 'Behind the bakery', 'INSERT INTO', 'simulated insert failure',
        EventObject.eventUrl(calendar, event), NoteObject.noteUrl(calendar, event), AS_PUBLIC,
      ]) {
        expect(logged).not.toContain(secret);
      }
    });
  });

  describe('when the event changes between an edit or delete reading it and writing it', () => {
    /**
     * Commits `change` to the event row straight after the first read of it,
     * and returns the spy on every read.
     */
    function commitAfterFirstRead(event: CalendarEvent, change: { status?: string; audience?: string }): sinon.SinonStub {
      const realFind = EventEntity.findByPk.bind(EventEntity) as (...args: any[]) => Promise<EventEntity | null>;
      let reads = 0;
      return sandbox.stub(EventEntity, 'findByPk').callsFake((async (...args: any[]) => {
        const row = await realFind(...args);
        if (++reads === 1) {
          await EventEntity.update(change, { where: { id: event.id } });
        }
        return row;
      }) as never);
    }

    const followersUrl = () => ActivityPubActor.followersUrl(calendar);

    it('an edit federates the cancel, under a lock taken before it writes', async () => {
      const event = await existingEvent();
      const reads = commitAfterFirstRead(event, { status: 'cancelled' });
      const contentReads = sandbox.spy(EventContentEntity, 'findOne');

      const returned = await edit(event);

      expect(returned.status).toBe('cancelled');
      const [update] = await messagesAbout(event);
      expect(update.object).toMatchObject({ eventStatus: 'EventCancelled', name: 'Night Market' });
      expect((await EventEntity.findByPk(event.id))!.status).toBe('cancelled');

      // SQLite takes no row locks, so the request for one is what can be checked.
      expect(reads.secondCall.args[1]).toMatchObject({ lock: Transaction.LOCK.NO_KEY_UPDATE });
      expect(reads.secondCall.args[1].transaction).toBeInstanceOf(Transaction);
      expect(reads.secondCall.calledBefore(contentReads.firstCall)).toBe(true);
    });

    it('an edit that leaves the audience alone goes out to the new audience', async () => {
      const event = await existingEvent();
      commitAfterFirstRead(event, { audience: 'not_open' });

      await edit(event);

      const messages = await messagesAbout(event);
      expect(messages).toHaveLength(2);
      for (const message of messages) {
        expect(message.to).toEqual([followersUrl()]);
      }
      expect((await EventEntity.findByPk(event.id))!.audience).toBe('not_open');
    });

    it('an audience the edit sets wins, even when it is the one the edit first read', async () => {
      const event = await existingEvent();
      commitAfterFirstRead(event, { audience: 'not_open' });

      await edit(event, { audience: 'open' });

      const messages = await messagesAbout(event);
      expect(messages).toHaveLength(2);
      for (const message of messages) {
        expect(message.to).toEqual([AS_PUBLIC]);
      }
      expect((await EventEntity.findByPk(event.id))!.audience).toBe('open');
    });

    it('a delete goes out to the new audience', async () => {
      const event = await existingEvent();
      commitAfterFirstRead(event, { audience: 'not_open' });

      await calendarInterface.deleteEvent(account, event.id);

      const messages = await messagesAbout(event);
      expect(messages).toHaveLength(2);
      for (const message of messages) {
        expect(message.to).toEqual([followersUrl()]);
      }
    });
  });

  describe('events from another server', () => {
    const ORIGIN = 'https://origin.example';
    const ACTOR = `${ORIGIN}/calendars/owner`;

    it('addRemoteEvent and updateRemoteEvent record nothing', async () => {
      const id = uuidv4();
      const params = { id, event_source_url: `${ACTOR}/events/${id}`, content: { en: { name: 'Elsewhere' } } };

      await calendarInterface.addRemoteEvent(calendar, params);
      await calendarInterface.updateRemoteEvent(calendar, { ...params, content: { en: { name: 'Elsewhere, later' } } });

      expect((await calendarInterface.getEventById(id)).content('en').name).toBe('Elsewhere, later');
      expect(await ActivityPubOutboxMessageEntity.count()).toBe(0);
    });

    it('an inbound Create, Update and Delete record nothing', async () => {
      const inbox = new ProcessInboxService(eventBus, calendarInterface);
      sandbox.stub(inbox, 'actorOwnsObject').resolves(true);
      const apId = `${ACTOR}/events/${uuidv4()}`;
      const object = (name: string) => ({
        type: 'Event', id: apId, attributedTo: ACTOR, name,
        startTime: '2030-06-01T14:00:00Z', endTime: '2030-06-01T15:00:00Z',
      });

      await inbox.processCreateEvent(
        calendar, CreateActivity.fromObject({ type: 'Create', actor: ACTOR, object: object('Elsewhere') })!, { authOrigin: ORIGIN },
      );
      const { event_id: eventId } = (await EventObjectEntity.findOne({ where: { ap_id: apId } }))!;
      await inbox.processUpdateEvent(
        calendar, UpdateActivity.fromObject({ type: 'Update', actor: ACTOR, object: object('Later') })!, { authOrigin: ORIGIN },
      );
      expect((await calendarInterface.getEventById(eventId)).content('en').name).toBe('Later');
      await inbox.processDeleteEvent(calendar, DeleteActivity.fromObject({ type: 'Delete', actor: ACTOR, object: apId })!);

      expect(await EventEntity.findByPk(eventId)).toBeNull();
      expect(await ActivityPubOutboxMessageEntity.count()).toBe(0);
      await afterCommitEmits();
      expect(emitted.map(({ name }) => name)).toContain('eventCreated');
      expect(emitted.filter(({ payload }) => payload.calendar !== null || payload.outboxIds !== undefined)).toEqual([]);
    });
  });
});
