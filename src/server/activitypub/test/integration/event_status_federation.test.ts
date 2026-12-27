import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import { InsufficientCalendarPermissionsError } from '@/common/exceptions/calendar';
import AccountsInterface from '@/server/accounts/interface';
import AccountService from '@/server/accounts/service/account';
import ActivityPubInterface from '@/server/activitypub/interface';
import ActivityPubEventHandlers from '@/server/activitypub/events';
import * as remoteFetch from '@/server/activitypub/helper/remote-fetch';
import AnnounceActivity from '@/server/activitypub/model/action/announce';
import CreateActivity from '@/server/activitypub/model/action/create';
import UpdateActivity from '@/server/activitypub/model/action/update';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import { EventObject } from '@/server/activitypub/model/object/event';
import { NoteObject } from '@/server/activitypub/model/object/note';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import {
  ActivityPubInboxMessageEntity,
  ActivityPubOutboxMessageEntity,
  SharedEventEntity,
} from '@/server/activitypub/entity/activitypub';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import CalendarEventHandlers from '@/server/calendar/events';
import CalendarInterface from '@/server/calendar/interface';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventRepostEntity } from '@/server/calendar/entity/event_repost';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor, waitForStableCount } from '@/server/common/test/lib/test_polling';

// Private member these tests stub; a rename fails under `tsc` instead of at runtime.
type InboxInternals = {
  isAuthorizedRemoteEditor: ProcessInboxService['isAuthorizedRemoteEditor'];
};
const inboxInternals = (s: ProcessInboxService) => s as unknown as InboxInternals;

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

/**
 * A peer's `eventStatus` reaches the stored event only from the event's own
 * verified origin. The tests start after the inbox has authenticated the
 * sender: `authOrigin` is what it verified, and the origin gate is real.
 */
describe('Inbound eventStatus (integration, real DB)', () => {
  const ORIGIN = 'https://origin.example';
  const OWNER_ACTOR = `${ORIGIN}/calendars/owner`;
  const SIBLING_ACTOR = `${ORIGIN}/calendars/other`;
  const OTHER_ORIGIN = 'https://other.example';
  const EDITOR_ORIGIN = 'https://editor.example';
  const EDITOR_ACTOR = `${EDITOR_ORIGIN}/users/alice`;

  // Inside the instance generation horizon, so the occurrence is listed.
  const start = DateTime.utc().plus({ days: 30 }).startOf('hour');

  const sandbox = sinon.createSandbox();

  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let calendarInterface: CalendarInterface;
  let inboxService: ProcessInboxService;
  let calendar: Calendar;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface(
      new ActivityPubInterface(eventBus, calendarInterface, new AccountsInterface()),
    );
    // Builds the instances the reposting calendar lists.
    new CalendarEventHandlers(calendarInterface).install(eventBus);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const { account } = await accountService._setupAccount('inbound-status@pavillion.dev', 'testpassword');
    calendar = await calendarInterface.createCalendar(account, 'inboundstatus');

    inboxService = new ProcessInboxService(eventBus, calendarInterface);
  });

  afterEach(() => {
    sandbox.restore();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    eventBus?.removeAllListeners();
    await env.cleanup();
  });

  function wireEvent(apId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: 'Event',
      id: apId,
      attributedTo: OWNER_ACTOR,
      name: 'Street Fair',
      startTime: start.toISO(),
      endTime: start.plus({ hours: 1 }).toISO(),
      ...overrides,
    };
  }

  /** The event stored for `apId`, or null when none is. */
  async function storedEvent(apId: string): Promise<CalendarEvent | null> {
    const row = await EventObjectEntity.findOne({ where: { ap_id: apId } });
    return row ? calendarInterface.getEventById(row.event_id) : null;
  }

  async function storedStatus(apId: string): Promise<string | undefined> {
    return (await storedEvent(apId))?.status;
  }

  function sendCreate(object: Record<string, unknown>, authOrigin: string | null, actor = OWNER_ACTOR) {
    return inboxService.processCreateEvent(
      calendar, CreateActivity.fromObject({ type: 'Create', actor, object })!, { authOrigin },
    );
  }

  function sendUpdate(object: Record<string, unknown>, authOrigin: string | null, actor = OWNER_ACTOR) {
    return inboxService.processUpdateEvent(
      calendar, UpdateActivity.fromObject({ type: 'Update', actor, object })!, { authOrigin },
    );
  }

  /** Stores an activity from the origin's calendar as an authenticated inbox row. */
  async function receiveRow(type: 'Create' | 'Update', object: Record<string, unknown>, time: string): Promise<void> {
    const id = `${ORIGIN}/activities/${uuidv4()}`;
    await ActivityPubInboxMessageEntity.create({
      id,
      type,
      calendar_id: calendar.id,
      message_time: new Date(time),
      auth_source: 'http_signature',
      auth_origin: ORIGIN,
      message: { id, type, actor: OWNER_ACTOR, to: [ActivityPubActor.actorUrl(calendar)], object },
    });
  }

  /** `isCancelled` of each occurrence of the event the calendar lists. */
  async function listedCancellations(eventId: string): Promise<boolean[]> {
    const instances = await calendarInterface.listEventInstancesWithFilters(calendar);
    return instances.filter(instance => instance.event.id === eventId).map(instance => instance.isCancelled);
  }

  /** Stores the origin's event here, reposted by the local calendar. */
  async function repostedEvent(eventStatus = 'EventScheduled'): Promise<string> {
    const apId = `${OWNER_ACTOR}/events/${uuidv4()}`;
    sandbox.stub(inboxService, 'actorOwnsObject').resolves(true);
    const event = await sendCreate(wireEvent(apId, { eventStatus }), ORIGIN);
    await SharedEventEntity.create({ id: `${apId}/share`, event_id: event!.id, calendar_id: calendar.id });
    await waitFor(async () => (await listedCancellations(event!.id)).length === 1, { label: 'instance listed' });
    return apId;
  }

  describe('Update(Event)', () => {
    it.each(['EventCancelled', 'https://schema.org/EventCancelled'])(
      'cancels a reposted event when its origin sends %s, and restores it on EventScheduled',
      async (eventStatus) => {
        const apId = await repostedEvent();
        const eventId = (await storedEvent(apId))!.id;
        expect(await listedCancellations(eventId)).toEqual([false]);

        const returned = await sendUpdate(wireEvent(apId, { eventStatus }), ORIGIN);

        expect(returned!.status).toBe('cancelled');
        expect(await storedStatus(apId)).toBe('cancelled');
        // The update's instance rebuild may still be replacing the row.
        await waitFor(async () => {
          const cancelled = await listedCancellations(eventId);
          return cancelled.length === 1 && cancelled[0];
        }, { label: 'occurrence listed as cancelled' });

        await sendUpdate(wireEvent(apId, { eventStatus: 'EventScheduled' }), ORIGIN);
        expect(await storedStatus(apId)).toBe('scheduled');
      },
    );

    it.each([
      ['another verified origin', OTHER_ORIGIN],
      ['no verified origin', null],
    ])('applies the content but not the status given %s', async (_label, authOrigin) => {
      const apId = await repostedEvent();

      await sendUpdate(wireEvent(apId, { name: 'Renamed', eventStatus: 'EventCancelled' }), authOrigin);

      const stored = await storedEvent(apId);
      expect(stored!.content('en').name).toBe('Renamed');
      expect(stored!.status).toBe('scheduled');
    });

    it('refuses a second calendar on the origin instance', async () => {
      const apId = await repostedEvent();

      const returned = await sendUpdate(
        wireEvent(apId, { eventStatus: 'EventCancelled', attributedTo: SIBLING_ACTOR }), ORIGIN, SIBLING_ACTOR,
      );

      expect(returned).toBeNull();
      expect(await storedStatus(apId)).toBe('scheduled');
    });

    it.each([
      ['no eventStatus', {}],
      ['an unsupported eventStatus', { eventStatus: 'EventPostponed' }],
    ])('leaves a cancelled event cancelled given %s', async (_label, overrides) => {
      const apId = await repostedEvent('EventCancelled');

      await sendUpdate(wireEvent(apId, { name: 'Renamed', ...overrides }), ORIGIN);

      const stored = await storedEvent(apId);
      expect(stored!.content('en').name).toBe('Renamed');
      expect(stored!.status).toBe('cancelled');
    });
  });

  describe('Create', () => {
    it.each([
      ['cancelled', 'the event\'s own origin', ORIGIN],
      ['scheduled', 'another verified origin', OTHER_ORIGIN],
    ])('stores the event %s given %s', async (status, _label, authOrigin) => {
      const apId = `${OWNER_ACTOR}/events/${uuidv4()}`;
      sandbox.stub(inboxService, 'actorOwnsObject').resolves(true);

      await sendCreate(wireEvent(apId, { eventStatus: 'EventCancelled' }), authOrigin);

      expect(await storedStatus(apId)).toBe(status);
    });
  });

  describe('remote editor', () => {
    /**
     * An editor's object names the editor's own instance in id and
     * attributedTo, so it would pass the origin gate if it reached it.
     */
    function editorObject(apId: string, name: string, eventParams: Record<string, unknown> = {}) {
      return wireEvent(apId, {
        attributedTo: EDITOR_ACTOR,
        eventStatus: 'EventCancelled',
        eventParams: { status: 'cancelled', content: { en: { name } }, ...eventParams },
      });
    }

    it('cannot set the status by Create or by Update, while its content applies', async () => {
      sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);
      const apId = `${EDITOR_ORIGIN}/events/${uuidv4()}`;

      const created = await sendCreate(editorObject(apId, 'By editor'), EDITOR_ORIGIN, EDITOR_ACTOR);
      const afterCreate = await calendarInterface.getEventById(created!.id);
      expect(afterCreate.content('en').name).toBe('By editor');
      expect(afterCreate.status).toBe('scheduled');

      await sendUpdate(editorObject(apId, 'Edited', { id: created!.id }), EDITOR_ORIGIN, EDITOR_ACTOR);
      const afterUpdate = await calendarInterface.getEventById(created!.id);
      expect(afterUpdate.content('en').name).toBe('Edited');
      expect(afterUpdate.status).toBe('scheduled');
    });

    it('cannot cancel an owner\'s event it names by local id', async () => {
      sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);
      const eventId = uuidv4();
      await calendarInterface.addRemoteEvent(calendar, {
        id: eventId, calendarId: calendar.id, content: { en: { name: 'Owned here' } },
      });
      await EventObjectEntity.create({
        event_id: eventId,
        ap_id: `${ActivityPubActor.actorUrl(calendar)}/events/${eventId}`,
        attributed_to: ActivityPubActor.actorUrl(calendar),
      });

      await sendUpdate(
        editorObject(`${EDITOR_ORIGIN}/events/${eventId}`, 'Edited', { id: eventId }), EDITOR_ORIGIN, EDITOR_ACTOR,
      );

      const stored = await calendarInterface.getEventById(eventId);
      expect(stored.content('en').name).toBe('Edited');
      expect(stored.status).toBe('scheduled');
    });
  });

  describe('Announce of an unknown event', () => {
    async function announce(attributedTo: unknown): Promise<string> {
      const apId = `${OWNER_ACTOR}/events/${uuidv4()}`;
      vi.spyOn(remoteFetch, 'fetchRemoteObject')
        .mockResolvedValue(wireEvent(apId, { attributedTo, eventStatus: 'EventCancelled' }));
      await inboxService.processShareEvent(calendar, AnnounceActivity.fromObject({
        type: 'Announce', id: `${OTHER_ORIGIN}/shares/${uuidv4()}`, actor: `${OTHER_ORIGIN}/calendars/sharer`, object: apId,
      })!);
      return apId;
    }

    it('stores the origin\'s status when the fetched object is attributed to the host that served it', async () => {
      expect(await storedStatus(await announce(OWNER_ACTOR))).toBe('cancelled');
    });

    it('stores the event scheduled when its attributedTo is a list, even one naming the origin', async () => {
      const apId = await announce([OWNER_ACTOR, `${OTHER_ORIGIN}/calendars/sharer`]);
      expect(await storedStatus(apId)).toBe('scheduled');
    });

    it('stores nothing when its attributedTo names only another host', async () => {
      const apId = await announce(`${OTHER_ORIGIN}/calendars/sharer`);
      expect(await storedEvent(apId)).toBeNull();
    });
  });

  it('stores a Create as cancelled using its inbox row\'s verified origin', async () => {
    const apId = `${OWNER_ACTOR}/events/${uuidv4()}`;
    sandbox.stub(inboxService, 'actorOwnsObject').resolves(true);
    await receiveRow('Create', wireEvent(apId, { eventStatus: 'EventCancelled' }), '2026-01-01T00:00:00Z');

    await inboxService.processInboxMessages();

    expect(await storedStatus(apId)).toBe('cancelled');
  });

  it('drains a cancel and then a restore in message_time order, using each row\'s verified origin', async () => {
    const apId = await repostedEvent();
    const statuses: string[] = [];
    const recordStatus = (payload: { event: CalendarEvent }) => statuses.push(payload.event.status);
    eventBus.on('eventUpdated', recordStatus);

    // The restore is written first, so insertion order would end cancelled.
    await receiveRow('Update', wireEvent(apId, { eventStatus: 'EventScheduled' }), '2026-01-02T00:00:00Z');
    await receiveRow('Update', wireEvent(apId, { eventStatus: 'EventCancelled' }), '2026-01-01T00:00:00Z');

    await inboxService.processInboxMessages();
    eventBus.off('eventUpdated', recordStatus);

    expect(statuses).toEqual(['cancelled', 'scheduled']);
    expect(await storedStatus(apId)).toBe('scheduled');
  });
});
