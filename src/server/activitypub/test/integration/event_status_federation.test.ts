import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { InsufficientCalendarPermissionsError } from '@/common/exceptions/calendar';
import AccountsInterface from '@/server/accounts/interface';
import AccountService from '@/server/accounts/service/account';
import ActivityPubInterface from '@/server/activitypub/interface';
import ActivityPubEventHandlers from '@/server/activitypub/events';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import { EventObject } from '@/server/activitypub/model/object/event';
import { NoteObject } from '@/server/activitypub/model/object/note';
import { ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import CalendarInterface from '@/server/calendar/interface';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventRepostEntity } from '@/server/calendar/entity/event_repost';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor, waitForStableCount } from '@/server/common/test/lib/test_polling';

/**
 * A whole event's status leaves this instance as the `eventStatus` of an
 * ordinary Update(Event), written to the outbox by the ActivityPub handlers.
 */
describe('Outbound eventStatus (integration, real DB)', () => {
  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let calendarInterface: CalendarInterface;
  let owner: Account;
  let reposter: Account;
  let calendar: Calendar;
  let reposterCalendar: Calendar;
  let event: CalendarEvent;
  let updatedSpy: sinon.SinonSpy;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    const apInterface = new ActivityPubInterface(eventBus, calendarInterface, new AccountsInterface());
    calendarInterface.setActivityPubInterface(apInterface);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    owner = (await accountService._setupAccount('outbound-owner@pavillion.dev', 'testpassword')).account;
    reposter = (await accountService._setupAccount('outbound-reposter@pavillion.dev', 'testpassword')).account;
    calendar = await calendarInterface.createCalendar(owner, 'outboundowner');
    reposterCalendar = await calendarInterface.createCalendar(reposter, 'outboundreposter');

    new ActivityPubEventHandlers(apInterface, calendarInterface, { publishJob: async () => {} } as never).install(eventBus);
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(async () => {
    event = await calendarInterface.createEvent(owner, {
      calendarId: calendar.id,
      content: { en: { name: 'Street Fair', description: 'All day' } },
      schedules: [{ start: '2030-06-01T14:00:00', eventEndTime: '2030-06-01T15:00:00', timezone: 'America/New_York' }],
    });
    // The paired Creates are written and delivered before a test counts rows.
    await waitFor(async () => {
      const rows = await ActivityPubOutboxMessageEntity.findAll({ where: { type: 'Create' } });
      return rows.filter(row => objectIds(event).includes(row.message.object.id) && row.processed_time).length === 2;
    }, { label: 'paired Creates processed' });

    updatedSpy = sinon.spy();
    eventBus.on('eventUpdated', updatedSpy);
  });

  afterEach(async () => {
    eventBus.off('eventUpdated', updatedSpy);
    await settledRowCount();
  });

  function objectIds(of: CalendarEvent): string[] {
    return [EventObject.eventUrl(calendar, of), NoteObject.noteUrl(calendar, of)];
  }

  /** Every outbox row, counted once the handlers have stopped writing. */
  async function settledRowCount(): Promise<number> {
    return waitForStableCount(() => ActivityPubOutboxMessageEntity.count(), { stableForMs: 250, label: 'outbox rows' });
  }

  /**
   * The messages of the Update rows `action` writes, once rows stop appearing.
   */
  async function updatesWrittenBy(action: () => unknown): Promise<Record<string, any>[]> {
    const before = new Set((await ActivityPubOutboxMessageEntity.findAll()).map(row => row.id));
    const newRows = async () => (await ActivityPubOutboxMessageEntity.findAll()).filter(row => !before.has(row.id));

    await action();
    await waitFor(async () => (await newRows()).length >= 2, { label: 'paired Updates written' });
    await settledRowCount();

    const rows = await newRows();
    expect(rows.map(row => row.type)).toEqual(['Update', 'Update']);
    return rows.map(row => row.message as Record<string, any>);
  }

  function eventUpdate(messages: Record<string, any>[]): Record<string, any> {
    const updates = messages.filter(message => message.object.type === 'Event');
    expect(updates).toHaveLength(1);
    return updates[0];
  }

  it('sends an owner\'s cancel as one public Update(Event) reading EventCancelled, paired with an Update(Note)', async () => {
    const actor = ActivityPubActor.actorUrl(calendar);

    const messages = await updatesWrittenBy(() => calendarInterface.cancelEvent(owner, event.id));

    expect(messages.map(message => message.object.type).sort()).toEqual(['Event', 'Note']);
    expect(messages.map(message => message.actor)).toEqual([actor, actor]);
    const update = eventUpdate(messages);
    expect(update.object.id).toBe(EventObject.eventUrl(calendar, event));
    expect(update.object.eventStatus).toBe('EventCancelled');
    expect(update.to).toEqual([AS_PUBLIC]);
    expect(update.cc).toEqual([`${actor}/followers`]);
  });

  it('sends a restore as a second Update(Event) reading EventScheduled', async () => {
    const cancel = eventUpdate(await updatesWrittenBy(() => calendarInterface.cancelEvent(owner, event.id)));
    const restore = eventUpdate(await updatesWrittenBy(() => calendarInterface.restoreEvent(owner, event.id)));

    expect(restore.id).not.toBe(cancel.id);
    expect(restore.object.id).toBe(cancel.object.id);
    expect(restore.object.eventStatus).toBe('EventScheduled');
  });

  it('sends the stored status when an edit emits a copy it read before the cancel', async () => {
    const readBeforeCancel = await calendarInterface.getEventById(event.id);
    await updatesWrittenBy(() => calendarInterface.cancelEvent(owner, event.id));
    expect(readBeforeCancel.status).toBe('scheduled');

    const messages = await updatesWrittenBy(
      () => eventBus.emit('eventUpdated', { calendar, event: readBeforeCancel }),
    );

    expect(eventUpdate(messages).object.eventStatus).toBe('EventCancelled');
  });

  it('writes no row and emits nothing when a cancel or a restore is repeated', async () => {
    await updatesWrittenBy(() => calendarInterface.cancelEvent(owner, event.id));
    updatedSpy.resetHistory();
    let rows = await settledRowCount();
    await calendarInterface.cancelEvent(owner, event.id);
    expect(await settledRowCount()).toBe(rows);
    expect(updatedSpy.callCount).toBe(0);

    await updatesWrittenBy(() => calendarInterface.restoreEvent(owner, event.id));
    updatedSpy.resetHistory();
    rows = await settledRowCount();
    await calendarInterface.restoreEvent(owner, event.id);
    expect(await settledRowCount()).toBe(rows);
    expect(updatedSpy.callCount).toBe(0);
  });

  it('refuses to cancel an event the account only reposts, and writes no row', async () => {
    await EventRepostEntity.create({ event_id: event.id, calendar_id: reposterCalendar.id });
    const rows = await settledRowCount();

    await expect(calendarInterface.cancelEvent(reposter, event.id))
      .rejects.toBeInstanceOf(InsufficientCalendarPermissionsError);

    expect(await settledRowCount()).toBe(rows);
    expect(updatedSpy.callCount).toBe(0);
  });

  it('refuses to cancel a remote event, and writes no row', async () => {
    const remoteId = uuidv4();
    await EventEntity.create({
      id: remoteId,
      calendar_id: null,
      event_source_url: `https://remote.example/events/${remoteId}`,
    });
    await EventRepostEntity.create({ event_id: remoteId, calendar_id: calendar.id });
    const rows = await settledRowCount();

    await expect(calendarInterface.cancelEvent(owner, remoteId))
      .rejects.toBeInstanceOf(InsufficientCalendarPermissionsError);

    expect(await settledRowCount()).toBe(rows);
    expect(updatedSpy.callCount).toBe(0);
  });
});
