import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from 'events';

// Mocked so the refusal cases can assert which check refused the Update, not
// only that nothing changed.
vi.mock('@/server/activitypub/helper/rejection-logger', () => ({
  logActivityRejection: vi.fn(),
}));

import { Calendar } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import CalendarInterface from '@/server/calendar/interface';
import CalendarEventHandlers from '@/server/calendar/events';
import { EventInstanceEntity } from '@/server/calendar/entity/event_instance';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { logActivityRejection } from '@/server/activitypub/helper/rejection-logger';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import UpdateActivity from '@/server/activitypub/model/action/update';
import { EventObject } from '@/server/activitypub/model/object/event';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

// Private member these tests stub; a rename fails under `tsc` instead of at runtime.
type InboxInternals = {
  isAuthorizedRemoteEditor: ProcessInboxService['isAuthorizedRemoteEditor'];
};
const inboxInternals = (s: ProcessInboxService) => s as unknown as InboxInternals;

/**
 * An Update(Event) for a follower's remote copy, from the inbox to the
 * event_instance rows.
 *
 * Every case sends the origin's serialized reschedule, so the origin case is
 * the positive control for the refusals: the payload they refuse is one that
 * applies when the origin sends it. The refusals differ in the sender, and one
 * also in how the object names the copy.
 *
 * The tests call processUpdateEvent directly, so they start after the sender's
 * HTTP signature has been verified: `actor` is taken as authenticated here.
 */
describe('Inbox Update(Event) of a remote copy\'s schedule (integration)', () => {
  const ORIGIN_ACTOR = 'https://origin.example/calendars/owner';
  const ORIGIN_SIBLING_ACTOR = 'https://origin.example/calendars/other';
  const THIRD_INSTANCE_ACTOR = 'https://third.example/calendars/x';
  const REMOTE_EDITOR_ACTOR = 'https://editor.example/users/alice';

  const oldStart = DateTime.utc().plus({ days: 30 }).startOf('hour');
  const newStart = oldStart.plus({ days: 3, hours: 4 });

  const sandbox = sinon.createSandbox();

  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let calendarInterface: CalendarInterface;
  let inboxService: ProcessInboxService;
  let receivingCalendar: Calendar;

  let copyId: string;
  let apObjectId: string;
  let emitted: { calendar: Calendar | null; event: CalendarEvent }[];
  const recordEmit = (payload: { calendar: Calendar | null; event: CalendarEvent }) => {
    emitted.push(payload);
  };

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      getSharedEventStatusMap: async () => new Map(),
      findCalendarActorByCalendarId: async () => null,
    } as any);
    new CalendarEventHandlers(calendarInterface).install(eventBus);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const { account } = await accountService._setupAccount('inbox-update-schedules@pavillion.dev', 'testpassword');
    receivingCalendar = await calendarInterface.createCalendar(account, 'inboxupdateschedules');

    inboxService = new ProcessInboxService(eventBus, calendarInterface);
  });

  beforeEach(async () => {
    vi.mocked(logActivityRejection).mockClear();

    copyId = uuidv4();
    apObjectId = `${ORIGIN_ACTOR}/events/${uuidv4()}`;
    await calendarInterface.addRemoteEvent(receivingCalendar, {
      id: copyId,
      eventSourceUrl: apObjectId,
      content: { en: { name: 'Original name', description: '' } },
      schedules: [{
        start: oldStart.toISO(),
        eventEndTime: oldStart.plus({ hours: 1 }).toISO(),
        timezone: 'UTC',
      }],
    });
    await EventObjectEntity.create({
      event_id: copyId,
      ap_id: apObjectId,
      attributed_to: ORIGIN_ACTOR,
    });
    // The eventCreated handler builds the row that the reschedule moves.
    await waitForOnlyInstanceAt(oldStart);

    emitted = [];
    eventBus.on('eventUpdated', recordEmit);
  });

  afterEach(() => {
    sandbox.restore();
    eventBus.off('eventUpdated', recordEmit);
  });

  afterAll(async () => {
    eventBus?.removeAllListeners();
    await env.cleanup();
  });

  async function instanceStarts(): Promise<string[]> {
    const rows = await EventInstanceEntity.findAll({ where: { event_id: copyId } });
    return rows.map(row => row.start_time.toISOString());
  }

  async function waitForOnlyInstanceAt(start: DateTime): Promise<void> {
    // Exactly this start: a rebuild inserts the new row before deleting the old.
    const expected = start.toJSDate().toISOString();
    await waitFor(async () => {
      const starts = await instanceStarts();
      return starts.length === 1 && starts[0] === expected;
    });
  }

  /** The stored state an Update could change, in comparable form. */
  async function readCopy() {
    const stored = await calendarInterface.getEventById(copyId);
    return {
      content: stored.content('en').toObject(),
      schedules: stored.schedules.map(s => ({
        id: s.id,
        start: s.startDate!.toUTC().toISO(),
        eventEndTime: s.eventEndTime!.toUTC().toISO(),
      })),
      instances: await instanceStarts(),
    };
  }

  /**
   * The origin's renamed and rescheduled event as `actor` would deliver it:
   * the real serializer's output, with the origin's own schedule id.
   */
  function rescheduleFrom(actor: string): UpdateActivity {
    const originEvent = CalendarEvent.fromObject({
      id: apObjectId,
      content: { en: { language: 'en', name: 'Rescheduled name', description: '' } },
      schedules: [{
        id: uuidv4(),
        start: newStart.toISO(),
        eventEndTime: newStart.plus({ hours: 1 }).toISO(),
        timezone: 'UTC',
      }],
    });
    const eventObject = new EventObject(new Calendar(uuidv4(), 'owner'), originEvent);
    // The serializer names this instance's domain; the sender is the origin.
    eventObject.attributedTo = ORIGIN_ACTOR;

    const wire = JSON.parse(JSON.stringify(new UpdateActivity(actor, eventObject).toObject()));
    return UpdateActivity.fromObject(wire)!;
  }

  async function expectNoEmit() {
    // Bounded absence window: nothing arrives, so there is no signal to poll.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(emitted).toHaveLength(0);
  }

  function expectRejectedOnceAs(rejectionType: string, actorUri: string) {
    expect(logActivityRejection).toHaveBeenCalledTimes(1);
    expect(logActivityRejection).toHaveBeenCalledWith(expect.objectContaining({
      rejection_type: rejectionType,
      activity_type: 'Update',
      actor_uri: actorUri,
      calendar_id: receivingCalendar.id,
    }));
  }

  it('moves the event\'s instances when the origin reschedules', async () => {
    const before = await readCopy();
    const activity = rescheduleFrom(ORIGIN_ACTOR);
    const sentSchedules = (activity.object as Record<string, any>)['pavillion:schedules'];
    // The precondition that makes this the federated case: the origin's
    // schedule id names no row the follower holds.
    expect(sentSchedules).toHaveLength(1);
    expect(sentSchedules[0].id).toBeTruthy();
    expect(before.schedules.map(s => s.id)).not.toContain(sentSchedules[0].id);

    await inboxService.processUpdateEvent(receivingCalendar, activity);

    expect(logActivityRejection).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(1);
    expect(emitted[0].calendar).toBeNull();
    expect(emitted[0].event.id).toBe(copyId);

    await waitForOnlyInstanceAt(newStart);
    const after = await readCopy();
    expect(after.instances).toEqual([newStart.toJSDate().toISOString()]);
    expect(after.schedules.map(s => s.start)).toEqual([newStart.toISO()]);
    expect(after.content.name).toBe('Rescheduled name');
  });

  // The refusals pin three existing inbox checks, each named by its rejection
  // type:
  //  - host check (domain_mismatch): a calendar actor's host must be the host of
  //    the object id it sends;
  //  - stored-attribution check (ownership_verification_failed): a calendar
  //    actor must be the one recorded as attributed_to when the copy was first
  //    received;
  //  - calendar-ownership check (misdirected_activity): a remote editor may only
  //    update an event the receiving calendar owns, and no calendar here owns a
  //    remote copy.

  it('ignores an Update from a third instance', async () => {
    const before = await readCopy();

    const result = await inboxService.processUpdateEvent(receivingCalendar, rescheduleFrom(THIRD_INSTANCE_ACTOR));

    expect(result).toBeNull();
    expectRejectedOnceAs('domain_mismatch', THIRD_INSTANCE_ACTOR);
    await expectNoEmit();
    expect(await readCopy()).toEqual(before);
  });

  it('ignores an Update from another calendar on the origin\'s host', async () => {
    const before = await readCopy();

    const result = await inboxService.processUpdateEvent(receivingCalendar, rescheduleFrom(ORIGIN_SIBLING_ACTOR));

    expect(result).toBeNull();
    expectRejectedOnceAs('ownership_verification_failed', ORIGIN_SIBLING_ACTOR);
    await expectNoEmit();
    expect(await readCopy()).toEqual(before);
  });

  it('ignores a third instance\'s Update that names the copy by its local id', async () => {
    const before = await readCopy();
    const activity = rescheduleFrom(THIRD_INSTANCE_ACTOR);
    // An object id on the sender's own host passes the host check; the copy is
    // then found through eventParams.id.
    Object.assign(activity.object, {
      id: `${THIRD_INSTANCE_ACTOR}/events/${uuidv4()}`,
      eventParams: { id: copyId },
    });

    const result = await inboxService.processUpdateEvent(receivingCalendar, activity);

    expect(result).toBeNull();
    expectRejectedOnceAs('ownership_verification_failed', THIRD_INSTANCE_ACTOR);
    await expectNoEmit();
    expect(await readCopy()).toEqual(before);
  });

  it('refuses a remote editor\'s Update to a remote copy', async () => {
    // Authorized on the receiving calendar, which does not own the copy.
    sandbox.stub(inboxInternals(inboxService), 'isAuthorizedRemoteEditor').resolves(true);
    const before = await readCopy();

    await expect(
      inboxService.processUpdateEvent(receivingCalendar, rescheduleFrom(REMOTE_EDITOR_ACTOR)),
    ).rejects.toThrow('Event does not belong to this calendar');

    expectRejectedOnceAs('misdirected_activity', REMOTE_EDITOR_ACTOR);
    await expectNoEmit();
    expect(await readCopy()).toEqual(before);
  });
});
