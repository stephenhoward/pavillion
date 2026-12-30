import { EventEmitter } from 'events';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import type { Transaction } from 'sequelize';

const { warnMock } = vi.hoisted(() => ({ warnMock: vi.fn() }));

// The publisher's logger is created at module scope and not exported, so its
// warnings are observed by wrapping the 'activitypub' child logger.
vi.mock('@/server/common/helper/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/common/helper/logger')>();
  return {
    ...actual,
    createLogger: (domain: string) => {
      const real = actual.createLogger(domain);
      if (domain !== 'activitypub') {
        return real;
      }
      const wrapped = Object.create(real);
      wrapped.warn = warnMock;
      return wrapped;
    },
  };
});

import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import { EventObject } from '@/server/activitypub/model/object/event';
import { NoteObject } from '@/server/activitypub/model/object/note';
import EventLifecyclePublisherService from '@/server/activitypub/service/event_lifecycle_publisher';

const METHODS = ['recordEventCreated', 'recordEventUpdated', 'recordEventDeleted'] as const;

describe('EventLifecyclePublisherService', () => {
  const tx = { id: 'the-transaction-given' } as unknown as Transaction;
  let sandbox: sinon.SinonSandbox;
  let eventBus: EventEmitter;
  let publisher: EventLifecyclePublisherService;
  let findOrCreate: sinon.SinonStub;
  let save: sinon.SinonStub;
  let calendar: Calendar;
  let event: CalendarEvent;
  let actorUrl: string;

  /** The outbox rows saved, in write order. */
  const rows = (): ActivityPubOutboxMessageEntity[] => save.getCalls().map(call => call.thisValue);

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    warnMock.mockClear();
    eventBus = new EventEmitter();
    publisher = new EventLifecyclePublisherService(eventBus);
    calendar = Calendar.fromObject({ id: uuidv4(), urlName: 'my_calendar' });
    event = CalendarEvent.fromObject({ id: uuidv4(), calendarId: calendar.id });
    actorUrl = ActivityPubActor.actorUrl(calendar);
    findOrCreate = sandbox.stub(EventObjectEntity, 'findOrCreate').resolves([{ attributed_to: actorUrl } as any, true]);
    save = sandbox.stub(ActivityPubOutboxMessageEntity.prototype, 'save').resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe.each(METHODS)('%s', (method) => {
    it.each([
      ['an event of another calendar', uuidv4()],
      ['a remote event', null],
    ])('logs the ids, writes nothing and returns [] for %s', async (_name, eventCalendarId) => {
      event.calendarId = eventCalendarId;

      expect(await publisher[method](calendar, event, tx)).toEqual([]);

      expect(findOrCreate.called).toBe(false);
      expect(save.called).toBe(false);
      expect(warnMock).toHaveBeenCalledTimes(1);
      expect(warnMock.mock.calls[0][0]).toEqual({ eventId: event.id, calendarId: calendar.id, eventCalendarId });
    });

    it('takes the actor from the calendar, whatever the event carries', async () => {
      event.eventSourceUrl = 'https://spoof.example/events/1';
      event.sourceCalendar = { urlName: 'spoof', host: 'spoof.example', url: 'https://spoof.example/calendars/spoof' };

      await publisher[method](calendar, event, tx);

      expect(rows().map(row => (row.message as any).actor)).toEqual([actorUrl, actorUrl]);
      expect(rows().map(row => row.calendar_id)).toEqual([calendar.id, calendar.id]);
    });

    it('returns the ids of the rows written, in order, and emits nothing', async () => {
      const emitted = sandbox.spy(eventBus, 'emit');

      const ids = await publisher[method](calendar, event, tx);

      expect(ids).toHaveLength(2);
      expect(ids).toEqual(rows().map(row => row.id));
      expect(emitted.called).toBe(false);
    });

    it('without a transaction, emits outboxMessageAdded once per row, after saving it', async () => {
      const emitted: Array<{ id: string; saved: number }> = [];
      eventBus.on('outboxMessageAdded', ({ id }) => emitted.push({ id, saved: save.callCount }));

      const ids = await publisher[method](calendar, event, null);

      expect(emitted).toEqual([{ id: ids[0], saved: 1 }, { id: ids[1], saved: 2 }]);
      expect(save.getCalls().map(call => call.args[0].transaction)).toEqual([undefined, undefined]);
    });

    it('passes the transaction it was given to every write', async () => {
      await publisher[method](calendar, event, tx);

      expect(save.getCalls().map(call => call.args[0].transaction === tx)).toEqual([true, true]);
      expect(findOrCreate.getCalls().every(call => call.args[0].transaction === tx)).toBe(true);
      expect(findOrCreate.callCount).toBe(method === 'recordEventCreated' ? 1 : 0);
    });

    it('rejects when an outbox write fails', async () => {
      const failure = new Error('outbox write failed');
      save.onSecondCall().rejects(failure);

      await expect(publisher[method](calendar, event, tx)).rejects.toBe(failure);
    });

    it('without a transaction, rejects when the second write fails, having emitted only the first row', async () => {
      const failure = new Error('outbox write failed');
      save.onSecondCall().rejects(failure);
      const emittedIds: string[] = [];
      eventBus.on('outboxMessageAdded', ({ id }) => emittedIds.push(id));

      await expect(publisher[method](calendar, event, null)).rejects.toBe(failure);

      expect(emittedIds).toEqual([rows()[0].id]);
    });

    it('addresses both activities to the public with followers in cc', async () => {
      await publisher[method](calendar, event, tx);

      for (const row of rows()) {
        const message = row.message as any;
        expect(message.to).toEqual([AS_PUBLIC]);
        expect(message.cc).toEqual([`${actorUrl}/followers`]);
        expect(message.published).toBeInstanceOf(Date);
      }
    });

    it('addresses both activities quietly for a not-open event', async () => {
      event.audience = 'not_open';

      await publisher[method](calendar, event, tx);

      for (const row of rows()) {
        const message = row.message as any;
        expect(message.to).toEqual([`${actorUrl}/followers`]);
        expect(message.cc).toEqual([AS_PUBLIC]);
      }
    });
  });

  describe.each(['recordEventCreated', 'recordEventUpdated'] as const)('%s embedded objects', (method) => {
    it('carry the status and audience of the event given', async () => {
      event.status = 'cancelled';
      event.audience = 'not_open';

      await publisher[method](calendar, event, tx);

      const [sentEvent, sentNote] = rows().map(row => (row.message as any).object);
      expect(sentEvent.eventStatus).toBe('EventCancelled');
      expect(sentEvent['sc:audience']['sc:audienceType']).toBe('not_open');
      for (const sent of [sentEvent, sentNote]) {
        expect(sent.to).toEqual([`${actorUrl}/followers`]);
        expect(sent.cc).toEqual([AS_PUBLIC]);
      }
    });
  });

  describe('recordEventCreated', () => {
    it('writes the EventObjectEntity before the paired Create(Event) and Create(Note)', async () => {
      const eventUrl = EventObject.eventUrl(calendar, event);

      await publisher.recordEventCreated(calendar, event, tx);

      // The auto-repost cascade that delivery triggers reads attributed_to.
      expect(findOrCreate.calledOnce).toBe(true);
      expect(findOrCreate.calledBefore(save)).toBe(true);
      expect(findOrCreate.firstCall.args[0].where).toEqual({ event_id: event.id });
      expect(findOrCreate.firstCall.args[0].defaults).toEqual({
        event_id: event.id,
        ap_id: eventUrl,
        attributed_to: actorUrl,
      });

      // Announce is repost-only, so an original is a Create of each object.
      expect(rows().map(row => [row.type, (row.message as any).object.type])).toEqual([
        ['Create', 'Event'],
        ['Create', 'Note'],
      ]);
      expect(rows()[0].id).toBe(`${eventUrl}/create`);
    });

    it('sends no internal identifier in the embedded Event', async () => {
      await publisher.recordEventCreated(calendar, event, tx);

      const embedded = (rows()[0].message as any).object;
      expect(embedded).not.toHaveProperty('calendarId');
      expect(embedded).not.toHaveProperty('accountId');
      expect(embedded.attributedTo).toBe(actorUrl);
    });

    it('logs ids and the two actors, and continues, when an existing row names another actor', async () => {
      const found = 'https://spoof.example/actors/attacker';
      const existing = { attributed_to: found };
      findOrCreate.resolves([existing as any, false]);

      const ids = await publisher.recordEventCreated(calendar, event, tx);

      expect(warnMock).toHaveBeenCalledTimes(1);
      expect(warnMock.mock.calls[0][0]).toEqual({
        calendarId: calendar.id,
        eventId: event.id,
        expected: actorUrl,
        found,
      });
      expect(existing.attributed_to, 'the row is not overwritten').toBe(found);
      expect(ids, 'the event still federates').toHaveLength(2);
    });

    it('logs nothing when an existing row names this calendar', async () => {
      findOrCreate.resolves([{ attributed_to: actorUrl } as any, false]);

      await publisher.recordEventCreated(calendar, event, tx);

      expect(warnMock).not.toHaveBeenCalled();
    });

    it('rejects without writing an outbox row when the identity write fails', async () => {
      const failure = new Error('identity write failed');
      findOrCreate.rejects(failure);

      await expect(publisher.recordEventCreated(calendar, event, tx)).rejects.toBe(failure);

      expect(save.called).toBe(false);
    });
  });

  it('recordEventUpdated writes Update(Event) then Update(Note)', async () => {
    await publisher.recordEventUpdated(calendar, event, tx);

    expect(rows().map(row => [row.type, (row.message as any).object.type])).toEqual([
      ['Update', 'Event'],
      ['Update', 'Note'],
    ]);
  });

  it('recordEventDeleted writes a Delete of the Event IRI then of the Note IRI', async () => {
    await publisher.recordEventDeleted(calendar, event, tx);

    expect(rows().map(row => [row.type, (row.message as any).object])).toEqual([
      ['Delete', EventObject.eventUrl(calendar, event)],
      ['Delete', NoteObject.noteUrl(calendar, event)],
    ]);
  });
});
