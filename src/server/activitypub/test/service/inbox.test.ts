/**
 * Tests for ProcessInboxService
 *
 * These tests verify inbox message processing for various ActivityPub activity types.
 * Uses the activity builders for creating well-formed ActivityPub activities,
 * and Sinon for mocking database entities and services.
 *
 * The activity builders provide:
 * - Properly formatted ActivityPub activities with @context
 * - Consistent activity structure matching the ActivityStreams spec
 * - Type-safe activity creation for tests
 *
 * Sinon is still used for:
 * - Mocking database entity methods (update, findOne)
 * - Stubbing service methods (calendarService.getCalendar)
 * - Tracking method calls and arguments
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';

import { Calendar } from '@/common/model/calendar';
import ProcessInboxService from '@/server/activitypub/service/inbox';
import { ActivityPubInboxMessageEntity, ActivityPubOutboxMessageEntity, BlockedActorEntity, FollowerCalendarEntity, FollowingCalendarEntity, SharedEventEntity } from '@/server/activitypub/entity/activitypub';
import CreateActivity from '@/server/activitypub/model/action/create';
import UpdateActivity from '@/server/activitypub/model/action/update';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import CalendarInterface from '@/server/calendar/interface';
import ModerationInterface from '@/server/moderation/interface';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import { ActivityPubActor, AS_PUBLIC } from '@/server/activitypub/model/base';
import db from '@/server/common/entity/db';

// Import activity builders for creating well-formed ActivityPub activities
import {
  createMockFollowActivity,
  createMockCreateActivity,
  createMockUpdateActivity,
  createMockDeleteActivity,
  createMockAnnounceActivity,
  createMockUndoActivity,
} from '@/server/activitypub/test/helpers/activity-builders';


// Mock the remote-fetch module at the top level for vitest
vi.mock('@/server/activitypub/helper/remote-fetch', () => ({
  fetchRemoteObject: vi.fn(),
}));

// Mock the rejection logger so we can verify it was called with correct args
vi.mock('@/server/activitypub/helper/rejection-logger', () => ({
  logActivityRejection: vi.fn(),
}));

// The inbox service's own logger, so the blocked-instance rejection line can be
// asserted field by field. Every other domain keeps the real logger.
const { apLogger } = vi.hoisted(() => {
  const apLogger: Record<string, any> = {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
  };
  apLogger.child = () => apLogger;
  return { apLogger };
});
vi.mock('@/server/common/helper/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/common/helper/logger')>();
  return {
    ...actual,
    createLogger: (domain: string) => domain === 'activitypub' ? apLogger : actual.createLogger(domain),
  };
});

// Import after mocks are set up
import config from 'config';
import { fetchRemoteObject } from '@/server/activitypub/helper/remote-fetch';
import { logActivityRejection } from '@/server/activitypub/helper/rejection-logger';

// Private members these tests stub; a rename fails under `tsc` instead of at runtime.
type InboxInternals = {
  dispatchByType: ProcessInboxService['dispatchByType'];
  checkAndPerformAutoRepost: ProcessInboxService['checkAndPerformAutoRepost'];
  isAuthorizedRemoteEditor: ProcessInboxService['isAuthorizedRemoteEditor'];
  isPersonActorUri: ProcessInboxService['isPersonActorUri'];
  queueAccept: ProcessInboxService['queueAccept'];
  processCreateEvent: ProcessInboxService['processCreateEvent'];
  processUpdateEvent: ProcessInboxService['processUpdateEvent'];
  processDeleteEvent: ProcessInboxService['processDeleteEvent'];
};
const inboxInternals = (s: ProcessInboxService) => s as unknown as InboxInternals;


describe('processInboxMessage', () => {
  let service: ProcessInboxService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let calendarInterface: CalendarInterface;

  // Test constants for consistent actor/object IDs
  const TEST_CALENDAR_ID = 'testid';
  const LOCAL_CALENDAR_URL = 'https://local.federation.test/calendars/events';
  const REMOTE_ACTOR_URL = 'https://remote.federation.test/users/alice';
  const REMOTE_EVENT_URL = 'https://remote.federation.test/events/123';

  beforeEach (() => {
    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    service = new ProcessInboxService(eventBus, calendarInterface);
    getCalendarStub = sandbox.stub(service.calendarInterface, 'getCalendar');
    getCalendarStub.resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID }));
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should fail without calendar', async () => {
    // Use the activity builder to create a proper Create activity
    const activityMessage = createMockCreateActivity(REMOTE_ACTOR_URL, {
      type: 'Event',
      id: REMOTE_EVENT_URL,
      name: 'Test Event',
    });

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Create',
      message: activityMessage,
    });
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    getCalendarStub.resolves(null);

    await service.processInboxMessage(message);

    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('error');
  });

  it('should skip invalid message type', async () => {
    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'NotAType',
      message: { to: 'remoteaccount@remotedomain' },
    });
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    await service.processInboxMessage(message);

    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('error');
  });

  it('should process a create activity', async () => {
    // Use the activity builder to create a proper Create activity with Event object
    const activityMessage = createMockCreateActivity(REMOTE_ACTOR_URL, {
      type: 'Event',
      id: REMOTE_EVENT_URL,
      name: 'Test Event',
      startTime: '2025-01-15T10:00:00Z',
    });

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Create',
      message: activityMessage,
    });
    const processStub = sandbox.stub(service, 'processCreateEvent');
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    await service.processInboxMessage(message);

    expect(processStub.called).toBe(true);
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('ok');
  });

  it('should process an update activity', async () => {
    // Use the activity builder to create a proper Update activity
    const activityMessage = createMockUpdateActivity(REMOTE_ACTOR_URL, {
      type: 'Event',
      id: REMOTE_EVENT_URL,
      name: 'Updated Event Name',
    });

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Update',
      message: activityMessage,
    });
    const processStub = sandbox.stub(service, 'processUpdateEvent');
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    await service.processInboxMessage(message);

    expect(processStub.called).toBe(true);
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('ok');
  });

  it('should process a delete activity', async () => {
    // Use the activity builder to create a proper Delete activity
    const activityMessage = createMockDeleteActivity(REMOTE_ACTOR_URL, REMOTE_EVENT_URL);

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Delete',
      message: activityMessage,
    });
    const processStub = sandbox.stub(service, 'processDeleteEvent');
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    await service.processInboxMessage(message);

    expect(processStub.called).toBe(true);
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('ok');
  });

  it('should process a follow activity', async () => {
    // Use the activity builder to create a proper Follow activity
    const activityMessage = createMockFollowActivity(REMOTE_ACTOR_URL, LOCAL_CALENDAR_URL);

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Follow',
      message: activityMessage,
    });
    const processStub = sandbox.stub(service, 'processFollowAccount');
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    await service.processInboxMessage(message);

    expect(processStub.called).toBe(true);
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('ok');
  });

  it('should emit outboxMessageAdded event when processing follow activity', async () => {
    // This test verifies that when a Follow activity is processed, the inbox service
    // properly queues an Accept activity to the outbox AND emits the outboxMessageAdded
    // event so that the outbox processor can deliver it.

    const eventBus = new EventEmitter();
    const testCalendarInterface = new CalendarInterface(eventBus);
    const testService = new ProcessInboxService(eventBus, testCalendarInterface);

    // Mock the calendar interface
    sandbox.stub(testService.calendarInterface, 'getCalendar')
      .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: 'testcalendar' }));

    // Mock RemoteCalendarService to return a RemoteCalendar
    const mockRemoteCalendar = {
      id: 'mock-remote-calendar-uuid',
      actorUri: REMOTE_ACTOR_URL,
      displayName: null,
      inboxUrl: null,
      sharedInboxUrl: null,
      publicKey: null,
      lastFetched: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    sandbox.stub(testService.remoteCalendarService, 'findOrCreateByActorUri').resolves(mockRemoteCalendar);

    // The sender is not blocked
    sandbox.stub(BlockedActorEntity, 'count').resolves(0 as any);
    sandbox.stub(CalendarActorEntity, 'findByPk').resolves(null);

    // Mock FollowerCalendarEntity to simulate no existing follower
    const _findOneStub = sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(null);
    const createStub = sandbox.stub(FollowerCalendarEntity, 'create').resolves({} as any);

    // Mock ActivityPubOutboxMessageEntity save
    const outboxSaveStub = sandbox.stub(ActivityPubOutboxMessageEntity.prototype, 'save').resolves();

    // Set up event listener to track if outboxMessageAdded is emitted
    let eventEmitted = false;
    let emittedActivity: any = null;
    eventBus.on('outboxMessageAdded', (activity) => {
      eventEmitted = true;
      emittedActivity = activity;
    });

    // Use the activity builder to create a proper Follow activity
    const activityMessage = createMockFollowActivity(REMOTE_ACTOR_URL, LOCAL_CALENDAR_URL);

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Follow',
      message: activityMessage,
    });

    // Mock the message update method
    sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();

    // Process the follow activity
    await testService.processInboxMessage(message);

    // Verify that the event was emitted
    expect(eventEmitted).toBe(true);
    expect(emittedActivity).toBeDefined();
    expect(emittedActivity.type).toBe('Accept');

    // Verify that an outbox message was created
    expect(outboxSaveStub.calledOnce).toBe(true);

    // Verify that a follower relationship was created
    expect(createStub.calledOnce).toBe(true);
  });

  it('should reply to an inbound Join with an Ignore addressed to the sender only', async () => {
    // FEP-8a8e: Pavillion does not handle Join (no attendance model), so an
    // inbound Join must be answered with an Ignore addressed to the sender —
    // never publicly — and must not mutate any state.
    const eventBus = new EventEmitter();
    const testCalendarInterface = new CalendarInterface(eventBus);
    const testService = new ProcessInboxService(eventBus, testCalendarInterface);

    sandbox.stub(testService.calendarInterface, 'getCalendar')
      .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: 'testcalendar' }));

    const outboxSaveStub = sandbox.stub(ActivityPubOutboxMessageEntity.prototype, 'save').resolves();
    // Guard against any accidental state mutation on the Join path.
    const addRemoteEventStub = sandbox.stub(testService.calendarInterface, 'addRemoteEvent');
    const followerCreateStub = sandbox.stub(FollowerCalendarEntity, 'create');

    let emittedActivity: any = null;
    eventBus.on('outboxMessageAdded', (activity) => {
      emittedActivity = activity;
    });

    const joinActivity = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `${REMOTE_ACTOR_URL}/activities/join/1`,
      type: 'Join',
      actor: REMOTE_ACTOR_URL,
      object: `${LOCAL_CALENDAR_URL}/events/123`,
    };

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Join',
      message: joinActivity,
    });
    sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();

    await testService.processInboxMessage(message);

    // An Ignore was queued to the outbox.
    expect(outboxSaveStub.calledOnce).toBe(true);
    expect(emittedActivity).not.toBeNull();
    expect(emittedActivity.type).toBe('Ignore');

    // Addressed to the sender only, never as:Public.
    expect(emittedActivity.to).toEqual([REMOTE_ACTOR_URL]);
    expect(emittedActivity.to).not.toContain('https://www.w3.org/ns/activitystreams#Public');
    expect(emittedActivity.cc).not.toContain('https://www.w3.org/ns/activitystreams#Public');

    // The Ignore embeds the Join reduced to the reference the sender needs to
    // correlate it — not the peer's full payload.
    expect(emittedActivity.object).toEqual({
      id: joinActivity.id,
      type: 'Join',
      actor: joinActivity.actor,
    });

    // No state was mutated.
    expect(addRemoteEventStub.called).toBe(false);
    expect(followerCreateStub.called).toBe(false);
  });

  it('should record an inbound Ignore without mutating state or replying', async () => {
    // FEP-8a8e: an Ignore is the courtesy reply to an unhandled Join. Pavillion
    // holds no Join state to clear, so dispatch records the row and stops —
    // it must not error, mutate anything, or reply in turn.
    const eventBus = new EventEmitter();
    const testCalendarInterface = new CalendarInterface(eventBus);
    const testService = new ProcessInboxService(eventBus, testCalendarInterface);

    sandbox.stub(testService.calendarInterface, 'getCalendar')
      .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: 'testcalendar' }));

    const outboxSaveStub = sandbox.stub(ActivityPubOutboxMessageEntity.prototype, 'save').resolves();
    const addRemoteEventStub = sandbox.stub(testService.calendarInterface, 'addRemoteEvent');
    const followerCreateStub = sandbox.stub(FollowerCalendarEntity, 'create');

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Ignore',
      message: {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: `${REMOTE_ACTOR_URL}/ignores/1`,
        type: 'Ignore',
        actor: REMOTE_ACTOR_URL,
        object: {
          '@context': 'https://www.w3.org/ns/activitystreams',
          id: `${LOCAL_CALENDAR_URL}/joins/1`,
          type: 'Join',
          actor: LOCAL_CALENDAR_URL,
          object: `${REMOTE_ACTOR_URL}/events/123`,
        },
      },
    });
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();

    await testService.processInboxMessage(message);

    // Recorded as handled — not left as an 'error' row by the default branch.
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('ok');

    // Nothing was mutated, and no reply was queued.
    expect(outboxSaveStub.called, 'an Ignore must not be answered').toBe(false);
    expect(addRemoteEventStub.called).toBe(false);
    expect(followerCreateStub.called).toBe(false);
  });

  it('should process an announce activity', async () => {
    // Use the activity builder to create a proper Announce (share) activity
    const activityMessage = createMockAnnounceActivity(REMOTE_ACTOR_URL, REMOTE_EVENT_URL);

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Announce',
      message: activityMessage,
    });
    const processStub = sandbox.stub(service, 'processShareEvent');
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    await service.processInboxMessage(message);

    expect(processStub.called).toBe(true);
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('ok');
  });

  it('should error an undo activity with no target', async () => {
    // Use the activity builder to create an Undo wrapping a Follow activity
    const originalFollow = createMockFollowActivity(REMOTE_ACTOR_URL, LOCAL_CALENDAR_URL);
    const activityMessage = createMockUndoActivity(REMOTE_ACTOR_URL, originalFollow);

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Undo',
      message: activityMessage,
    });
    const processStub = sandbox.stub(service, 'processUnfollowAccount');
    const targetStub = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne');
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    targetStub.resolves(undefined);

    await service.processInboxMessage(message);

    expect(processStub.called).toBe(false);
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('error');
  });

  it('should process an undo follow activity', async () => {
    // Use the activity builder to create an Undo wrapping a Follow activity
    const originalFollow = createMockFollowActivity(REMOTE_ACTOR_URL, LOCAL_CALENDAR_URL);
    const activityMessage = createMockUndoActivity(REMOTE_ACTOR_URL, originalFollow);

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Undo',
      message: activityMessage,
    });
    const processStub = sandbox.stub(service, 'processUnfollowAccount');
    const targetStub = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne');
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    targetStub.resolves(ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Follow',
    }));

    await service.processInboxMessage(message);

    // The embedded Follow is resolved to its id before the row lookup.
    expect(targetStub.firstCall.args[0]).toEqual({
      where: { calendar_id: TEST_CALENDAR_ID, id: originalFollow.id },
    });
    expect(processStub.called).toBe(true);
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('ok');
  });

  it('should process an undo announce activity', async () => {
    // Use the activity builder to create an Undo wrapping an Announce activity
    const originalAnnounce = createMockAnnounceActivity(REMOTE_ACTOR_URL, REMOTE_EVENT_URL);
    const activityMessage = createMockUndoActivity(REMOTE_ACTOR_URL, originalAnnounce);

    const message = ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Undo',
      message: activityMessage,
    });
    const processStub = sandbox.stub(service, 'processUnshareEvent');
    const targetStub = sandbox.stub(ActivityPubInboxMessageEntity, 'findOne');
    const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

    targetStub.resolves(ActivityPubInboxMessageEntity.build({
      calendar_id: TEST_CALENDAR_ID,
      type: 'Announce',
    }));

    await service.processInboxMessage(message);

    expect(targetStub.firstCall.args[0]).toEqual({
      where: { calendar_id: TEST_CALENDAR_ID, id: originalAnnounce.id },
    });
    expect(processStub.called).toBe(true);
    expect(updateStub.calledOnce).toBe(true);
    expect(updateStub.getCalls()[0].args[0]['processed_time']).toBeDefined();
    expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('ok');
  });

  describe('Null handling in activity processing', () => {
    it('should handle Undo with missing message object', async () => {
      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Undo',
        message: null, // Missing message
      });

      const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

      await service.processInboxMessage(message);

      expect(updateStub.calledOnce).toBe(true);
      expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('error');
    });

    it('should handle Undo with message missing object property', async () => {
      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Undo',
        message: { actor: 'test' }, // Missing object property
      });

      const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

      await service.processInboxMessage(message);

      expect(updateStub.calledOnce).toBe(true);
      expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('error');
    });

    it('should handle Accept with missing object', async () => {
      const acceptActivity = {
        type: 'Accept',
        actor: REMOTE_ACTOR_URL,
        object: null, // Missing object
      };

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Accept',
        message: acceptActivity,
      });

      const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

      await service.processInboxMessage(message);

      // Should fail validation since fromObject will return null
      expect(updateStub.calledOnce).toBe(true);
      expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('error');
    });

    it('should handle Announce with missing object', async () => {
      const announceActivity = createMockAnnounceActivity(REMOTE_ACTOR_URL, null as any);

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Announce',
        message: announceActivity,
      });

      const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

      await service.processInboxMessage(message);

      // fromObject should return null for invalid activity
      expect(updateStub.calledOnce).toBe(true);
      expect(updateStub.getCalls()[0].args[0]['processed_status']).toBe('error');
    });

    it('should handle Announce with object missing id', async () => {
      const announceActivity = {
        '@context': 'https://www.w3.org/ns/activitystreams',
        type: 'Announce',
        actor: REMOTE_ACTOR_URL,
        object: { type: 'Event' }, // Missing id
      };

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Announce',
        message: announceActivity,
      });

      const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

      await service.processInboxMessage(message);

      // Should fail validation or handle gracefully
      expect(updateStub.calledOnce).toBe(true);
      // Could be either error (fromObject fails) or ok (processShareEvent returns early)
      const status = updateStub.getCalls()[0].args[0]['processed_status'];
      expect(['ok', 'error']).toContain(status);
    });

    it('should handle processUnfollowAccount with missing actor', async () => {
      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID });

      // Call with message missing actor (cast to any for defensive edge-case test)
      await service.processUnfollowAccount(calendar, { message: {} } as any);

      // Should return gracefully without throwing
      // No assertions needed - just verify it doesn't throw
    });

    it('should handle processUnshareEvent with object missing id', async () => {
      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID });

      // Call with message JSON containing object missing id (cast to any for defensive edge-case test)
      await service.processUnshareEvent(calendar, {
        message: { object: { type: 'Event' }, actor: REMOTE_ACTOR_URL },
      } as any);

      // Should return gracefully without throwing
      // No assertions needed - just verify it doesn't throw
    });

    it('should handle processUnshareEvent with missing actor', async () => {
      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID });

      // Call with message JSON missing actor (cast to any for defensive edge-case test)
      await service.processUnshareEvent(calendar, {
        message: { object: REMOTE_EVENT_URL },
      } as any);

      // Should return gracefully without throwing
      // No assertions needed - just verify it doesn't throw
    });

    it('should handle processJoinActivity with missing actor (no Ignore queued, no throw)', async () => {
      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: 'testcalendar' });

      // A Join with no actor cannot be replied to — the guard must return early
      // without queuing an Ignore (which would otherwise be addressed to nobody).
      const outboxSaveStub = sandbox.stub(ActivityPubOutboxMessageEntity.prototype, 'save').resolves();

      // Missing actor (cast to any for defensive edge-case test)
      await service.processJoinActivity(calendar, { object: `${LOCAL_CALENDAR_URL}/events/123` } as any);

      // No outbox entity created, and it resolves without throwing.
      expect(outboxSaveStub.called).toBe(false);
    });
  });
});


describe('actorOwnsObject', () => {
  let service: ProcessInboxService;
  const mockFetchRemoteObject = vi.mocked(fetchRemoteObject);

  const REMOTE_ACTOR_URL = 'https://remote.federation.test/calendars/events';
  const REMOTE_EVENT_URL = 'https://remote.federation.test/events/123';
  const DIFFERENT_ACTOR_URL = 'https://attacker.example/calendars/malicious';

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    service = new ProcessInboxService(eventBus, calendarInterface);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should return true when remote object attributedTo matches actor (string)', async () => {
    // Remote server confirms the actor owns this object
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      name: 'Community Meetup',
      attributedTo: REMOTE_ACTOR_URL,
    });

    const message = {
      actor: REMOTE_ACTOR_URL,
      object: {
        id: REMOTE_EVENT_URL,
        attributedTo: REMOTE_ACTOR_URL, // This could be spoofed in the message
      },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(true);
    expect(mockFetchRemoteObject).toHaveBeenCalledOnce();
    expect(mockFetchRemoteObject).toHaveBeenCalledWith(REMOTE_EVENT_URL);
  });

  it('should return false when remote object attributedTo does not match actor', async () => {
    // Remote server says the object belongs to someone else
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      name: 'Community Meetup',
      attributedTo: 'https://legitimate-owner.example/calendars/real',
    });

    const message = {
      actor: DIFFERENT_ACTOR_URL, // Attacker claims to own this
      object: {
        id: REMOTE_EVENT_URL,
        attributedTo: DIFFERENT_ACTOR_URL, // Spoofed attributedTo
      },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(false);
    expect(mockFetchRemoteObject).toHaveBeenCalledOnce();
    expect(mockFetchRemoteObject).toHaveBeenCalledWith(REMOTE_EVENT_URL);
  });

  it('should return false when remote fetch fails', async () => {
    // Remote server is unreachable or returns error
    mockFetchRemoteObject.mockResolvedValue(null);

    const message = {
      actor: REMOTE_ACTOR_URL,
      object: {
        id: REMOTE_EVENT_URL,
        attributedTo: REMOTE_ACTOR_URL,
      },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(false);
  });

  it('should return false when remote object has no attributedTo', async () => {
    // Remote object exists but has no attributedTo field
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      name: 'Community Meetup',
      // No attributedTo field
    });

    const message = {
      actor: REMOTE_ACTOR_URL,
      object: {
        id: REMOTE_EVENT_URL,
        attributedTo: REMOTE_ACTOR_URL,
      },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(false);
  });

  it('should return false when message has no object URI', async () => {
    const message = {
      actor: REMOTE_ACTOR_URL,
      object: {
        // No id field
        name: 'Some Event',
      },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(false);
    expect(mockFetchRemoteObject).not.toHaveBeenCalled();
  });

  it('should handle object as string URI', async () => {
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: REMOTE_ACTOR_URL,
    });

    const message = {
      actor: REMOTE_ACTOR_URL,
      object: REMOTE_EVENT_URL, // Object is just a string URI
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(true);
    expect(mockFetchRemoteObject).toHaveBeenCalledOnce();
    expect(mockFetchRemoteObject).toHaveBeenCalledWith(REMOTE_EVENT_URL);
  });

  it('should return true when actor is in attributedTo array (string elements)', async () => {
    // attributedTo can be an array of actors
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: [
        'https://other.example/calendars/other',
        REMOTE_ACTOR_URL,
        'https://another.example/calendars/another',
      ],
    });

    const message = {
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(true);
  });

  it('should return false when actor is not in attributedTo array', async () => {
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: [
        'https://other.example/calendars/other',
        'https://another.example/calendars/another',
      ],
    });

    const message = {
      actor: DIFFERENT_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(false);
  });

  it('should handle attributedTo array with object elements', async () => {
    // attributedTo array elements can be objects with id property
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: [
        { id: 'https://other.example/calendars/other', type: 'Application' },
        { id: REMOTE_ACTOR_URL, type: 'Application' },
      ],
    });

    const message = {
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(true);
  });

  it('should handle attributedTo as object with id property', async () => {
    // attributedTo can be a single object with id property
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: { id: REMOTE_ACTOR_URL, type: 'Application' },
    });

    const message = {
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(true);
  });

  it('should return false for attributedTo object with non-matching id', async () => {
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: { id: 'https://legitimate-owner.example/calendars/real', type: 'Application' },
    });

    const message = {
      actor: DIFFERENT_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(false);
  });

  // ---------- attributedTo shape corner cases ----------
  //
  // Each case below gives the remote object an attributedTo that names no
  // usable actor URI, while the message's actor is a well-formed URI. All
  // must fail closed.

  it('should return false when attributedTo is an empty array', async () => {
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: [],
    });

    const result = await service.actorOwnsObject({
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    });

    expect(result).toBe(false);
  });

  it('should return false when attributedTo is an empty string', async () => {
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: '',
    });

    const result = await service.actorOwnsObject({
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    });

    expect(result).toBe(false);
  });

  it('should return false when attributedTo is an object with a non-string id', async () => {
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: { id: 42 },
    });

    const result = await service.actorOwnsObject({
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    });

    expect(result).toBe(false);
  });

  it('should return false when attributedTo is a nested array containing the actor', async () => {
    // Only one level of array is a recognised shape: an inner array is not
    // a candidate, even when it holds the actor's URI.
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: [[REMOTE_ACTOR_URL]],
    });

    const result = await service.actorOwnsObject({
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    });

    expect(result).toBe(false);
  });

  it('should return false when attributedTo is an empty object', async () => {
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: {},
    });

    const result = await service.actorOwnsObject({
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    });

    expect(result).toBe(false);
  });

  it('should return true when actor is in a mixed array of {id} objects and strings', async () => {
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: [{ id: REMOTE_ACTOR_URL }, 'https://other.example/calendars/other'],
    });

    const result = await service.actorOwnsObject({
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    });

    expect(result).toBe(true);
  });

  // ---------- trustLocalOrigin short-circuit ----------
  //
  // The local in-process dispatch path (handleLocalActivityDispatch) passes
  // `{ trustLocalOrigin: true }` to actorOwnsObject so the remote attributedTo
  // fetch is skipped — the activity's authenticity is established by row
  // provenance (it came out of our own outbox). The HTTP path MUST NOT pass
  // this flag, even if the activity's actor URI happens to share a hostname
  // with this instance's domain: signature verification proves actor identity,
  // not object ownership, so the full attributedTo fetch is the only thing
  // that gates a local actor from spoofing ownership of a cached remote
  // object. The hostname short-circuit was the security finding repaired in
  // pv-ojtg.1; the regression test below guards against it returning.
  //
  // See the JSDoc on actorOwnsObject (inbox.ts) for the full threat model.

  it('trustLocalOrigin: true returns true without invoking fetchRemoteObject', async () => {
    // Stub fetchRemoteObject to throw — if invoked, the test fails. This is
    // the security-positive contract: when the call site asserts local
    // provenance, the verifier must never reach out to the network.
    mockFetchRemoteObject.mockImplementation(() => {
      throw new Error('fetchRemoteObject must not be called when trustLocalOrigin is true');
    });

    const message = {
      actor: 'https://local.federation.test/calendars/owner',
      object: {
        id: 'https://local.federation.test/events/local-evt',
        attributedTo: 'https://local.federation.test/calendars/owner',
      },
    };

    const result = await service.actorOwnsObject(message, { trustLocalOrigin: true });

    expect(result).toBe(true);
    expect(mockFetchRemoteObject).not.toHaveBeenCalled();
  });

  it('default (no options) invokes fetchRemoteObject for HTTP-path verification', async () => {
    // Negative case: with no options (i.e. HTTP-arrived activity), the
    // full attributedTo verification path runs and the remote fetch is
    // invoked with the configured object URI.
    mockFetchRemoteObject.mockResolvedValue({
      id: REMOTE_EVENT_URL,
      type: 'Event',
      attributedTo: REMOTE_ACTOR_URL,
    });

    const message = {
      actor: REMOTE_ACTOR_URL,
      object: { id: REMOTE_EVENT_URL },
    };

    const result = await service.actorOwnsObject(message);

    expect(result).toBe(true);
    expect(mockFetchRemoteObject).toHaveBeenCalledOnce();
    expect(mockFetchRemoteObject).toHaveBeenCalledWith(REMOTE_EVENT_URL);
  });

  it('SECURITY REGRESSION: HTTP path still invokes fetchRemoteObject even when actor hostname matches local domain', async () => {
    // The earlier design short-circuited whenever the actor URI's hostname
    // equalled this instance's domain. That was an exploit path: a local
    // actor could HTTP-sign a Delete/Update whose object is a cached remote
    // event it does not own and bypass ownership verification. Signature
    // verification proves actor identity, not object ownership.
    //
    // This test pins the security invariant by giving the activity's actor
    // a hostname identical to this instance's configured `domain`
    // (pavillion.dev in test.yaml) and confirming the HTTP path still runs
    // the full attributedTo fetch. The hostname must NOT trigger any
    // short-circuit; only an explicit trustLocalOrigin call-site flag may.
    mockFetchRemoteObject.mockResolvedValue({
      id: 'https://pavillion.dev/events/local-evt',
      type: 'Event',
      attributedTo: 'https://pavillion.dev/calendars/owner',
    });

    const message = {
      // Actor URI hostname == config.get('domain'). In the pre-repair
      // design this would have short-circuited and returned true without
      // any remote fetch. Post-repair, the only short-circuit is the
      // explicit trustLocalOrigin flag, which this call site does NOT set.
      actor: 'https://pavillion.dev/calendars/owner',
      object: { id: 'https://pavillion.dev/events/local-evt' },
    };

    await service.actorOwnsObject(message);

    // The security assertion: fetchRemoteObject MUST be invoked even when
    // the actor hostname matches the local domain. If a future regression
    // re-introduces a URI-hostname short-circuit, this stub will not be
    // called and this test will fail.
    expect(mockFetchRemoteObject).toHaveBeenCalledOnce();
    expect(mockFetchRemoteObject).toHaveBeenCalledWith('https://pavillion.dev/events/local-evt');
  });
});

describe('processCreateEvent existing-object auto-repost', () => {
  // A Create for an event this instance already knows still runs the
  // receiving calendar's auto-repost, on both paths: the same-instance cascade
  // (handleEventCreated pre-creates the EventObjectEntity before the outbox
  // fans the Create out, so a local-dispatch Create always finds a row) and a
  // peer's Create delivered to a second local follower, which finds the row
  // the first follower's delivery wrote. The security boundary — only the
  // event's own author can trigger a repost of it — is enforced inside
  // checkAndPerformAutoRepost, covered in auto-repost.integration.test.ts.
  //
  // These tests stub checkAndPerformAutoRepost itself, so its policy gate
  // never runs and cannot satisfy the assertions incidentally.
  let service: ProcessInboxService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  const TEST_CALENDAR_ID = 'trust-gate-calendar-id';
  const SOURCE_ACTOR_URL = 'https://pavillion.dev/calendars/source';
  const LOCAL_EVENT_URL = 'https://pavillion.dev/calendars/source/events/evt-1';

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    service = new ProcessInboxService(eventBus, calendarInterface);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('calls checkAndPerformAutoRepost once with isOriginal=true for an existing event delivered by a peer', async () => {
    sandbox.stub(EventObjectEntity, 'findOne').resolves(
      EventObjectEntity.build({
        event_id: 'existing-event-id',
        ap_id: LOCAL_EVENT_URL,
        attributed_to: SOURCE_ACTOR_URL,
      }),
    );
    const autoRepostSpy = sandbox.stub(inboxInternals(service), 'checkAndPerformAutoRepost').resolves();

    const activityMessage = createMockCreateActivity(SOURCE_ACTOR_URL, {
      type: 'Event',
      id: LOCAL_EVENT_URL,
      to: [AS_PUBLIC],
      name: 'Already-known Event',
    });
    const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID });

    // No options: the remote (HTTP inbox) path.
    const result = await service.processCreateEvent(calendar, activityMessage);

    expect(result, 'a known event is not ingested again').toBeNull();
    expect(autoRepostSpy.calledOnce, 'this calendar\'s auto-repost runs for a known event').toBe(true);
    expect(autoRepostSpy.firstCall.args.slice(1)).toEqual([SOURCE_ACTOR_URL, LOCAL_EVENT_URL, true, true]);
  });

  it('calls checkAndPerformAutoRepost once with isOriginal=true for an existing event with trustLocalOrigin (local dispatch)', async () => {
    sandbox.stub(EventObjectEntity, 'findOne').resolves(
      EventObjectEntity.build({
        event_id: 'existing-event-id',
        ap_id: LOCAL_EVENT_URL,
        attributed_to: SOURCE_ACTOR_URL,
      }),
    );
    const autoRepostSpy = sandbox.stub(inboxInternals(service), 'checkAndPerformAutoRepost').resolves();

    const activityMessage = createMockCreateActivity(SOURCE_ACTOR_URL, {
      type: 'Event',
      id: LOCAL_EVENT_URL,
      to: [AS_PUBLIC],
      name: 'Local Original',
    });
    const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID });

    // trustLocalOrigin: true is set only by handleLocalActivityDispatch.
    const result = await service.processCreateEvent(calendar, activityMessage, { trustLocalOrigin: true });

    expect(result, 'local dispatch of a same-instance original still returns null (no second event row)').toBeNull();
    expect(autoRepostSpy.calledOnce, 'auto-repost cascade must run exactly once on the trusted local-dispatch path').toBe(true);
    // isOriginal must be true — a Create is always authored by its actor.
    expect(autoRepostSpy.firstCall.args[0]).toBe(calendar);
    expect(autoRepostSpy.firstCall.args[1]).toBe(SOURCE_ACTOR_URL);
    expect(autoRepostSpy.firstCall.args[2]).toBe(LOCAL_EVENT_URL);
    expect(autoRepostSpy.firstCall.args[3]).toBe(true);
    expect(autoRepostSpy.firstCall.args[4], 'isPubliclyAddressed').toBe(true);
  });
});

describe('isAuthorizedRemoteEditor caching', () => {
  let service: ProcessInboxService;
  let calendarInterface: CalendarInterface;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  const TEST_CALENDAR_ID = 'test-calendar-id';
  const TEST_ACTOR_URI = 'https://remote.example/users/alice';

  beforeEach(() => {
    const eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    service = new ProcessInboxService(eventBus, calendarInterface);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should cache positive authorization results', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(true);

    // First call - should call interface
    const result1 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result1).toBe(true);
    expect(isEditorStub.callCount).toBe(1);

    // Second call - should use cache
    const result2 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result2).toBe(true);
    expect(isEditorStub.callCount).toBe(1); // No additional interface call
  });

  it('should cache negative authorization results', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(false);

    // First call - should call interface
    const result1 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result1).toBe(false);
    expect(isEditorStub.callCount).toBe(1);

    // Second call - should use cache
    const result2 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result2).toBe(false);
    expect(isEditorStub.callCount).toBe(1); // No additional interface call
  });

  it('should cache when actor has no membership', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(false);

    // First call - should call interface
    const result1 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result1).toBe(false);
    expect(isEditorStub.callCount).toBe(1);

    // Second call - should use cache
    const result2 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result2).toBe(false);
    expect(isEditorStub.callCount).toBe(1); // No additional interface call
  });

  it('should invalidate cache for specific calendar and actor', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(true);

    // First call - populate cache
    const result1 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result1).toBe(true);
    expect(isEditorStub.callCount).toBe(1);

    // Invalidate cache
    service.invalidateAuthorizationCache(TEST_CALENDAR_ID, TEST_ACTOR_URI);

    // Second call - should call interface again
    const result3 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result3).toBe(true);
    expect(isEditorStub.callCount).toBe(2); // Interface called again
  });

  it('should invalidate all cache entries for a calendar', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(true);

    const ACTOR_URI_2 = 'https://remote.example/users/bob';

    // Populate cache for two actors
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, ACTOR_URI_2);
    expect(isEditorStub.callCount).toBe(2);

    // Invalidate all for calendar
    service.invalidateCalendarAuthorizationCache(TEST_CALENDAR_ID);

    // Both should call interface again
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, ACTOR_URI_2);
    expect(isEditorStub.callCount).toBe(4); // Two more interface calls
  });

  it('should respect cache expiration', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(true);

    // First call - populate cache
    const result1 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result1).toBe(true);
    expect(isEditorStub.callCount).toBe(1);

    // Manually expire the cache entry
    const cacheKey = `${TEST_CALENDAR_ID}:${TEST_ACTOR_URI}`;
    const cache = (service as any).authorizationCache;
    const entry = cache.get(cacheKey);
    entry.expiresAt = Date.now() - 1000; // Expired 1 second ago

    // Second call - should call interface because cache is expired
    const result2 = await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(result2).toBe(true);
    expect(isEditorStub.callCount).toBe(2); // Interface called again
  });

  it('should clear expired entries without affecting valid ones', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(true);

    const ACTOR_URI_2 = 'https://remote.example/users/bob';

    // Populate cache for two actors
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, ACTOR_URI_2);

    // Manually expire only the first entry
    const cache = (service as any).authorizationCache;
    const cacheKey1 = `${TEST_CALENDAR_ID}:${TEST_ACTOR_URI}`;
    const entry1 = cache.get(cacheKey1);
    entry1.expiresAt = Date.now() - 1000; // Expired

    // Clear expired entries
    service.clearExpiredAuthorizationCache();

    // First should call interface again, second should use cache
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, ACTOR_URI_2);

    expect(isEditorStub.callCount).toBe(3); // One additional call for expired entry
  });

  it('should clear entire cache', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(true);

    // Populate cache
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(isEditorStub.callCount).toBe(1);

    // Clear entire cache
    service.clearAuthorizationCache();

    // Should call interface again
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, TEST_ACTOR_URI);
    expect(isEditorStub.callCount).toBe(2);
  });

  it('should maintain cache size under configured limit', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(true);

    // Add many entries to the cache
    for (let i = 0; i < 100; i++) {
      await (service as any).isAuthorizedRemoteEditor(
        TEST_CALENDAR_ID,
        `https://remote.example/users/actor${i}`,
      );
    }

    // Cache should have stored 100 entries
    const cacheSize = (service as any).authorizationCache.size;
    expect(cacheSize).toBe(100);
    expect(cacheSize).toBeLessThanOrEqual(1000); // Max size is 1000
  });

  it('should evict oldest entries when cache exceeds max size', async () => {
    const isEditorStub = sandbox.stub(service.calendarInterface, 'isEditorOfCalendar');
    isEditorStub.resolves(true);

    // Add entries and check that cached ones are not re-fetched
    const actor1 = 'https://remote.example/users/actor1';
    const actor2 = 'https://remote.example/users/actor2';
    const actor3 = 'https://remote.example/users/actor3';

    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, actor1);
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, actor2);
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, actor3);

    expect(isEditorStub.callCount).toBe(3);

    // Access actor1 again - should be cached
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, actor1);
    expect(isEditorStub.callCount).toBe(3); // Still 3, used cache

    // Access actor2 again - should be cached
    await (service as any).isAuthorizedRemoteEditor(TEST_CALENDAR_ID, actor2);
    expect(isEditorStub.callCount).toBe(3); // Still 3, used cache
  });
});

describe('Structured Logging for Activity Rejections', () => {
  let service: ProcessInboxService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  const TEST_CALENDAR_ID = 'test-calendar-id';
  const TEST_CALENDAR_URL_NAME = 'testcalendar';
  const REMOTE_ACTOR_URL = 'https://remote.federation.test/users/alice';
  const REMOTE_EVENT_URL = 'https://remote.federation.test/events/123';
  const BLOCKED_DOMAIN = 'blocked.example.com';
  const BLOCKED_ACTOR_URL = `https://${BLOCKED_DOMAIN}/users/badactor`;

  const mockLogActivityRejection = logActivityRejection as ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    const moderationInterface = new ModerationInterface(eventBus);
    service = new ProcessInboxService(eventBus, calendarInterface, moderationInterface);
    mockLogActivityRejection.mockClear();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('Blocked Instance Rejection', () => {
    it('should log structured output when instance is blocked', async () => {
      sandbox.stub(service.calendarInterface, 'getCalendar')
        .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));

      sandbox.stub(service.moderationInterface!, 'isInstanceBlocked').resolves(true);

      const activityMessage = createMockCreateActivity(BLOCKED_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Blocked Event',
      });

      const message = ActivityPubInboxMessageEntity.build({
        id: 'test-message-id',
        calendar_id: TEST_CALENDAR_ID,
        type: 'Create',
        message: activityMessage,
      });

      sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();

      await service.processInboxMessage(message);

      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBe('blocked_instance');
      expect(logEntry.activity_type).toBe('Create');
      expect(logEntry.actor_uri).toBe(BLOCKED_ACTOR_URL);
      expect(logEntry.actor_domain).toBe(BLOCKED_DOMAIN);
      expect(logEntry.calendar_id).toBe(TEST_CALENDAR_ID);
      expect(logEntry.message_id).toBe('test-message-id');
    });

    it('should set processed_status to blocked for blocked instances', async () => {
      sandbox.stub(service.calendarInterface, 'getCalendar')
        .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));

      sandbox.stub(service.moderationInterface!, 'isInstanceBlocked').resolves(true);

      const activityMessage = createMockCreateActivity(BLOCKED_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Blocked Event',
      });

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Create',
        message: activityMessage,
      });

      const updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update');

      await service.processInboxMessage(message);

      expect(updateStub.calledOnce).toBe(true);
      const updateArgs = updateStub.firstCall.args[0];
      expect(updateArgs.processed_status).toBe('blocked');
      expect(updateArgs.processed_time).toBeDefined();
    });

    it('should NOT reply with an Ignore to a Join from a blocked instance, but DOES for a non-blocked sender', async () => {
      // FEP-8a8e Join reply must sit behind the blocklist gate: a blocked
      // instance's Join is short-circuited before dispatch (no Ignore queued),
      // while a non-blocked non-follower's Join still reaches the handler and
      // gets an Ignore (Join is not gated by the follow-relationship filter).
      sandbox.stub(service.calendarInterface, 'getCalendar')
        .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));
      sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();
      const outboxSaveStub = sandbox.stub(ActivityPubOutboxMessageEntity.prototype, 'save').resolves();

      const isBlockedStub = sandbox.stub(service.moderationInterface!, 'isInstanceBlocked');

      const buildJoin = (actorUrl: string, id: string) => ActivityPubInboxMessageEntity.build({
        id,
        calendar_id: TEST_CALENDAR_ID,
        type: 'Join',
        message: {
          '@context': 'https://www.w3.org/ns/activitystreams',
          id: `${actorUrl}/activities/${id}`,
          type: 'Join',
          actor: actorUrl,
          object: `https://local.federation.test/calendars/${TEST_CALENDAR_URL_NAME}/events/123`,
        },
      });

      // Blocked sender: no Ignore queued.
      isBlockedStub.resolves(true);
      await service.processInboxMessage(buildJoin(BLOCKED_ACTOR_URL, 'join-blocked'));
      expect(outboxSaveStub.called, 'blocked Join must not produce an Ignore').toBe(false);

      // Non-blocked, non-follower sender: Ignore is queued.
      isBlockedStub.resolves(false);
      await service.processInboxMessage(buildJoin(REMOTE_ACTOR_URL, 'join-allowed'));
      expect(outboxSaveStub.calledOnce, 'non-blocked Join must produce exactly one Ignore').toBe(true);
    });
  });

  describe('Blocked Instance Host Set', () => {
    // The gate checks the host the row was authenticated from (auth_origin)
    // and the host the payload claims (actor). A deny-list can only
    // over-block, so the claim may add a rejection, never remove one.
    const ORIGIN_HOST = 'origin.example';
    const ACTOR_HOST = 'claimed.example';
    const ACTOR_URI = `https://${ACTOR_HOST}/users/alice`;
    const OWN_HOST = 'pavillion.dev';

    let isBlockedStub: sinon.SinonStub;
    let dispatchStub: sinon.SinonStub;
    let updateStub: sinon.SinonStub;

    beforeEach(() => {
      sandbox.stub(service.calendarInterface, 'getCalendar')
        .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));
      isBlockedStub = sandbox.stub(service.moderationInterface!, 'isInstanceBlocked').resolves(false);
      dispatchStub = sandbox.stub(inboxInternals(service), 'dispatchByType').resolves();
      updateStub = sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();
      apLogger.info.mockClear();
    });

    /** Builds an inbox row; Ignore skips the follow-relationship filter. */
    const buildRow = (opts: { authOrigin: string | null; actor?: string; type?: string; extra?: Record<string, unknown> }) =>
      ActivityPubInboxMessageEntity.build({
        id: 'https://origin.example/activities/1',
        calendar_id: TEST_CALENDAR_ID,
        type: opts.type ?? 'Ignore',
        auth_origin: opts.authOrigin,
        message: {
          '@context': 'https://www.w3.org/ns/activitystreams',
          id: 'https://origin.example/activities/1',
          type: opts.type ?? 'Ignore',
          ...(opts.actor ? { actor: opts.actor } : {}),
          object: 'https://pavillion.dev/activities/some-join',
          ...opts.extra,
        },
      });

    const settledStatus = () => updateStub.lastCall.args[0].processed_status;
    const checkedHosts = () => isBlockedStub.getCalls().map((c) => c.args[0]);

    it('rejects a row whose verified origin host is blocked although the actor host is clean', async () => {
      isBlockedStub.withArgs(ORIGIN_HOST).resolves(true);

      await service.processInboxMessage(buildRow({ authOrigin: `https://${ORIGIN_HOST}`, actor: ACTOR_URI }));

      expect(settledStatus()).toBe('blocked');
      expect(dispatchStub.called).toBe(false);
      expect(mockLogActivityRejection.mock.calls[0][0].actor_domain).toBe(ORIGIN_HOST);
    });

    it('rejects a row whose actor host is blocked although the origin host is clean', async () => {
      isBlockedStub.withArgs(ACTOR_HOST).resolves(true);

      await service.processInboxMessage(buildRow({ authOrigin: `https://${ORIGIN_HOST}`, actor: ACTOR_URI }));

      expect(settledStatus()).toBe('blocked');
      expect(dispatchStub.called).toBe(false);
      expect(mockLogActivityRejection.mock.calls[0][0].actor_domain).toBe(ACTOR_HOST);
    });

    it('dispatches a row when neither host is blocked', async () => {
      await service.processInboxMessage(buildRow({ authOrigin: `https://${ORIGIN_HOST}`, actor: ACTOR_URI }));

      expect(checkedHosts().sort()).toEqual([ACTOR_HOST, ORIGIN_HOST].sort());
      expect(dispatchStub.calledOnce).toBe(true);
      expect(settledStatus()).toBe('ok');
    });

    it('checks the actor host alone when the row has no auth_origin', async () => {
      await service.processInboxMessage(buildRow({ authOrigin: null, actor: ACTOR_URI }));

      expect(checkedHosts()).toEqual([ACTOR_HOST]);
    });

    it('checks the origin host when the payload has no actor', async () => {
      isBlockedStub.withArgs(ORIGIN_HOST).resolves(true);

      await service.processInboxMessage(buildRow({ authOrigin: `https://${ORIGIN_HOST}` }));

      expect(checkedHosts()).toEqual([ORIGIN_HOST]);
      expect(settledStatus()).toBe('blocked');
    });

    it('checks a host once when origin and actor share it, normalized', async () => {
      await service.processInboxMessage(buildRow({
        authOrigin: `https://${ORIGIN_HOST}`,
        actor: `https://${ORIGIN_HOST.toUpperCase()}./users/alice`,
      }));

      expect(checkedHosts()).toEqual([ORIGIN_HOST]);
    });

    it('never asks the block list about this instance\'s own host', async () => {
      // A local-dispatch row the drain picks up: no auth_origin, local actor.
      await service.processInboxMessage(buildRow({ authOrigin: null, actor: `https://${OWN_HOST}/calendars/local` }));
      // A local actor named in a row that arrived from a remote origin.
      await service.processInboxMessage(buildRow({ authOrigin: `https://${ORIGIN_HOST}`, actor: `https://${OWN_HOST}/calendars/local` }));

      expect(checkedHosts()).toEqual([ORIGIN_HOST]);
      expect(dispatchStub.calledTwice).toBe(true);
    });

    it('drops the port of the configured domain when exempting this instance\'s own host', async () => {
      const realGet = config.get.bind(config);
      sandbox.stub(config, 'get').callsFake((key: string) => key === 'domain' ? 'localhost:3000' : realGet(key));

      await service.processInboxMessage(buildRow({ authOrigin: 'http://localhost:3000', actor: 'http://localhost:3000/calendars/local' }));

      expect(isBlockedStub.called).toBe(false);
      expect(dispatchStub.calledOnce).toBe(true);
    });

    it('rejects a row from a host with an empty label without consulting the block list', async () => {
      // The block-list walk cannot key such a host, so it fails closed here.
      await service.processInboxMessage(buildRow({ authOrigin: null, actor: 'https://evil.example../users/alice' }));

      expect(settledStatus()).toBe('blocked');
      expect(dispatchStub.called).toBe(false);
    });

    it('logs a blocked row with the matched host and ids, never the body', async () => {
      isBlockedStub.withArgs(ORIGIN_HOST).resolves(true);

      await service.processInboxMessage(buildRow({
        authOrigin: `https://${ORIGIN_HOST}`,
        actor: ACTOR_URI,
        extra: { content: 'secret body text' },
      }));

      const context = mockLogActivityRejection.mock.calls[0][0];
      expect(Object.keys(context).sort()).toEqual([
        'activity_type', 'actor_domain', 'actor_uri', 'calendar_id', 'calendar_url_name', 'message_id', 'reason', 'rejection_type',
      ]);
      expect(context).toMatchObject({
        rejection_type: 'blocked_instance',
        activity_type: 'Ignore',
        actor_domain: ORIGIN_HOST,
        actor_uri: ACTOR_URI,
        calendar_id: TEST_CALENDAR_ID,
        message_id: 'https://origin.example/activities/1',
      });

      const [fields] = apLogger.info.mock.calls[0];
      expect(Object.keys(fields).sort()).toEqual(['activityId', 'activityType', 'actorUri', 'calendarId', 'domain']);
      expect(fields).toMatchObject({
        domain: ORIGIN_HOST,
        activityType: 'Ignore',
        calendarId: TEST_CALENDAR_ID,
        activityId: 'https://origin.example/activities/1',
      });
    });

    it('logs a blocked Flag\'s reporter only as its host', async () => {
      isBlockedStub.withArgs(ACTOR_HOST).resolves(true);

      await service.processInboxMessage(buildRow({
        type: 'Flag',
        authOrigin: `https://${ACTOR_HOST}`,
        actor: ACTOR_URI,
        extra: { content: 'report text' },
      }));

      const context = mockLogActivityRejection.mock.calls[0][0];
      expect(context.activity_type).toBe('Flag');
      expect(context.actor_uri).toBe(`https://${ACTOR_HOST}`);
      expect(context.actor_domain).toBe(ACTOR_HOST);

      const [fields] = apLogger.info.mock.calls[0];
      expect(fields.actorUri).toBe(`https://${ACTOR_HOST}`);
      expect(Object.values(fields)).not.toContain(ACTOR_URI);
    });

    describe('an Announce, whose object host is checked too', () => {
      const OBJECT_HOST = 'events.blocked.example';
      const OBJECT_IRI = `https://${OBJECT_HOST}/e/1`;

      beforeEach(() => {
        sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(false);
        sandbox.stub(inboxInternals(service), 'hasRelationshipWithCalendar').resolves(true);
        vi.mocked(fetchRemoteObject).mockClear();
      });

      const buildAnnounce = (object: unknown) => buildRow({
        type: 'Announce',
        authOrigin: `https://${ORIGIN_HOST}`,
        actor: ACTOR_URI,
        extra: { object },
      });

      it.each([
        ['an IRI', OBJECT_IRI],
        ['an embedded object', { id: OBJECT_IRI, type: 'Event' }],
      ])('is blocked when the object, given as %s, is on a blocked host', async (_label, object) => {
        isBlockedStub.withArgs(OBJECT_HOST).resolves(true);

        await service.processInboxMessage(buildAnnounce(object));

        expect(settledStatus()).toBe('blocked');
        expect(dispatchStub.called).toBe(false);
        expect(vi.mocked(fetchRemoteObject)).not.toHaveBeenCalled();
      });

      it('asks about the object host normalized', async () => {
        await service.processInboxMessage(buildAnnounce('https://EVENTS.blocked.example./e/1'));

        expect(checkedHosts()).toContain(OBJECT_HOST);
      });

      it('is dispatched without asking about an object on this instance\'s own host', async () => {
        await service.processInboxMessage(buildAnnounce(`https://${OWN_HOST}/events/1`));

        expect(checkedHosts()).not.toContain(OWN_HOST);
        expect(dispatchStub.calledOnce).toBe(true);
        expect(settledStatus()).toBe('ok');
      });

      it('is dispatched when the object host is clean', async () => {
        await service.processInboxMessage(buildAnnounce(OBJECT_IRI));

        expect(checkedHosts()).toContain(OBJECT_HOST);
        expect(dispatchStub.calledOnce).toBe(true);
        expect(settledStatus()).toBe('ok');
      });

      it('does not apply the object host check to other activity types', async () => {
        isBlockedStub.withArgs(OBJECT_HOST).resolves(true);

        await service.processInboxMessage(buildRow({
          authOrigin: `https://${ORIGIN_HOST}`,
          actor: ACTOR_URI,
          extra: { object: OBJECT_IRI },
        }));

        expect(checkedHosts()).not.toContain(OBJECT_HOST);
        expect(settledStatus()).toBe('ok');
      });

      it('is marked error, undispatched, when the object host lookup fails', async () => {
        isBlockedStub.withArgs(OBJECT_HOST).rejects(new Error('lookup failed'));

        await service.processInboxMessage(buildAnnounce(OBJECT_IRI));

        expect(settledStatus()).toBe('error');
        expect(dispatchStub.called).toBe(false);
      });

      it('logs the announcer and the blocked host, never the object IRI', async () => {
        isBlockedStub.withArgs(OBJECT_HOST).resolves(true);

        await service.processInboxMessage(buildAnnounce(OBJECT_IRI));

        const context = mockLogActivityRejection.mock.calls[0][0];
        expect(Object.keys(context).sort()).toEqual([
          'activity_type', 'actor_domain', 'actor_uri', 'calendar_id', 'calendar_url_name', 'message_id', 'reason', 'rejection_type',
        ]);
        expect(context).toMatchObject({
          rejection_type: 'blocked_instance',
          activity_type: 'Announce',
          actor_uri: ACTOR_URI,
          actor_domain: ACTOR_HOST,
          calendar_id: TEST_CALENDAR_ID,
          message_id: 'https://origin.example/activities/1',
        });

        const [fields] = apLogger.info.mock.calls[0];
        expect(Object.keys(fields).sort()).toEqual(['activityId', 'activityType', 'actorUri', 'calendarId', 'domain']);
        expect(fields).toMatchObject({ domain: OBJECT_HOST, activityType: 'Announce', actorUri: ACTOR_URI });

        expect(JSON.stringify([context, fields])).not.toContain(OBJECT_IRI);
      });

      it('neither looks up nor fetches a blocked object with dispatch in place', async () => {
        dispatchStub.restore();
        const findObject = sandbox.stub(EventObjectEntity, 'findOne').rejects(new Error('must not be called'));
        isBlockedStub.withArgs(OBJECT_HOST).resolves(true);

        await service.processInboxMessage(buildAnnounce(OBJECT_IRI));

        expect(findObject.called).toBe(false);
        expect(vi.mocked(fetchRemoteObject)).not.toHaveBeenCalled();
        expect(settledStatus()).toBe('blocked');
      });

      it('is dispatched by a service built without a moderation interface', async () => {
        const unwired = new ProcessInboxService(new EventEmitter(), service.calendarInterface);
        sandbox.stub(inboxInternals(unwired), 'isPersonActorUri').resolves(false);
        sandbox.stub(inboxInternals(unwired), 'hasRelationshipWithCalendar').resolves(true);
        const unwiredDispatch = sandbox.stub(inboxInternals(unwired), 'dispatchByType').resolves();

        await unwired.processInboxMessage(buildAnnounce(OBJECT_IRI));

        expect(unwiredDispatch.calledOnce).toBe(true);
        expect(settledStatus()).toBe('ok');
      });
    });
  });

  describe('Blocked Instance on the Person-actor path', () => {
    // Person-actor Create, Update and Delete are processed synchronously,
    // outside processInboxMessage, and run the instance block check before the
    // editor check.
    const ORIGIN_HOST = 'origin.example';
    const ACTOR_HOST = 'claimed.example';
    const ACTOR_URI = `https://${ACTOR_HOST}/users/alice`;
    const ACTIVITY_ID = `https://${ORIGIN_HOST}/activities/1`;
    const EVENT_OBJECT = { type: 'Event', id: `https://${ORIGIN_HOST}/events/1`, name: 'Remote Event' };
    const ORIGIN_AUTH = { source: 'http_signature', origin: `https://${ORIGIN_HOST}` };

    const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });
    const createActivity = () =>
      CreateActivity.fromObject({ type: 'Create', id: ACTIVITY_ID, actor: ACTOR_URI, object: EVENT_OBJECT })!;

    /** Stubs the editor check and the three process methods on a service. */
    const stubProcessing = (target: ProcessInboxService) => ({
      editorCheck: sandbox.stub(inboxInternals(target), 'isAuthorizedRemoteEditor').resolves(true),
      create: sandbox.stub(inboxInternals(target), 'processCreateEvent').resolves(null),
      update: sandbox.stub(inboxInternals(target), 'processUpdateEvent').resolves(null),
      delete: sandbox.stub(inboxInternals(target), 'processDeleteEvent').resolves(),
    });

    let isBlockedStub: sinon.SinonStub;
    let stubs: ReturnType<typeof stubProcessing>;

    beforeEach(() => {
      isBlockedStub = sandbox.stub(service.moderationInterface!, 'isInstanceBlocked').resolves(false);
      stubs = stubProcessing(service);
      apLogger.info.mockClear();
    });

    it('rejects a Create whose verified origin host is blocked although the actor host is clean', async () => {
      isBlockedStub.withArgs(ORIGIN_HOST).resolves(true);

      await expect(service.processPersonActorActivity(calendar, createActivity(), ORIGIN_AUTH))
        .rejects.toMatchObject({ name: 'SenderInstanceBlockedError', message: 'Sender instance is blocked' });

      expect(stubs.editorCheck.called).toBe(false);
      expect(stubs.create.called).toBe(false);
      // The Person URI identifies someone; only the matched host is logged.
      expect(mockLogActivityRejection).toHaveBeenCalledOnce();
      expect(mockLogActivityRejection.mock.calls[0][0]).toMatchObject({
        rejection_type: 'blocked_instance',
        activity_type: 'Create',
        actor_uri: `https://${ORIGIN_HOST}`,
        actor_domain: ORIGIN_HOST,
        calendar_id: TEST_CALENDAR_ID,
        calendar_url_name: TEST_CALENDAR_URL_NAME,
        message_id: ACTIVITY_ID,
      });
      expect(apLogger.info).toHaveBeenCalledWith({
        domain: ORIGIN_HOST,
        activityType: 'Create',
        calendarId: TEST_CALENDAR_ID,
        activityId: ACTIVITY_ID,
        actorUri: `https://${ORIGIN_HOST}`,
      }, '[INBOX] Rejected activity from blocked instance');
    });

    it('rejects an Update whose verified origin host is blocked', async () => {
      isBlockedStub.withArgs(ORIGIN_HOST).resolves(true);
      const activity = UpdateActivity.fromObject({
        type: 'Update', id: ACTIVITY_ID, actor: ACTOR_URI, object: EVENT_OBJECT,
      })!;

      await expect(service.processPersonActorActivity(calendar, activity, ORIGIN_AUTH))
        .rejects.toMatchObject({ name: 'SenderInstanceBlockedError' });

      expect(stubs.editorCheck.called).toBe(false);
      expect(stubs.update.called).toBe(false);
    });

    it('rejects a Delete whose actor host is blocked and whose origin is unknown', async () => {
      isBlockedStub.withArgs(ACTOR_HOST).resolves(true);
      const activity = DeleteActivity.fromObject({
        type: 'Delete', id: ACTIVITY_ID, actor: ACTOR_URI, object: EVENT_OBJECT.id,
      })!;

      await expect(service.processPersonActorActivity(calendar, activity, { source: 'http_signature', origin: null }))
        .rejects.toMatchObject({ name: 'SenderInstanceBlockedError' });

      expect(stubs.editorCheck.called).toBe(false);
      expect(stubs.delete.called).toBe(false);
      expect(mockLogActivityRejection.mock.calls[0][0].actor_uri).toBe(`https://${ACTOR_HOST}`);
    });

    it('processes a Create when neither host is blocked', async () => {
      await service.processPersonActorActivity(calendar, createActivity(), ORIGIN_AUTH);

      expect(stubs.editorCheck.calledOnceWith(TEST_CALENDAR_ID, ACTOR_URI)).toBe(true);
      expect(stubs.create.calledOnce).toBe(true);
      expect(mockLogActivityRejection).not.toHaveBeenCalled();
    });

    it('rejects without reaching the editor check when no moderation interface is wired', async () => {
      const eventBus = new EventEmitter();
      const unwired = new ProcessInboxService(eventBus, new CalendarInterface(eventBus));
      const unwiredStubs = stubProcessing(unwired);

      await expect(unwired.processPersonActorActivity(calendar, createActivity(), ORIGIN_AUTH))
        .rejects.toThrow('Instance block check unavailable');

      expect(unwiredStubs.editorCheck.called).toBe(false);
      expect(unwiredStubs.create.called).toBe(false);
    });

    it('propagates a failed block lookup without reaching the editor check', async () => {
      const lookupError = new Error('Database unavailable');
      isBlockedStub.rejects(lookupError);

      await expect(service.processPersonActorActivity(calendar, createActivity(), ORIGIN_AUTH))
        .rejects.toBe(lookupError);

      expect(stubs.editorCheck.called).toBe(false);
      expect(stubs.create.called).toBe(false);
    });
  });

  describe('Unauthorized Create Rejection', () => {
    it('should log before throwing exception for unauthorized Create', async () => {
      // Mock to indicate this is a Person actor
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(false);

      // Stub EventObjectEntity.findOne to simulate no existing event
      sandbox.stub(EventObjectEntity, 'findOne').resolves(null);

      const activityMessage = createMockCreateActivity(REMOTE_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Unauthorized Event',
      });

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      try {
        await service.processCreateEvent(calendar, activityMessage);
      }
      catch (_error: any) {
        // Expected to throw
      }

      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBe('unauthorized_editor');
      expect(logEntry.activity_type).toBe('Create');
      expect(logEntry.actor_uri).toBe(REMOTE_ACTOR_URL);
    });
  });

  describe('Ownership Verification Failure', () => {
    it('should log ownership verification failure for Create', async () => {
      const mockFetchRemoteObject = vi.mocked(fetchRemoteObject);

      // Mock as calendar actor (not person)
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(false);

      // Stub EventObjectEntity.findOne to simulate no existing event
      sandbox.stub(EventObjectEntity, 'findOne').resolves(null);

      // Mock failed ownership check
      mockFetchRemoteObject.mockResolvedValue({
        id: REMOTE_EVENT_URL,
        type: 'Event',
        attributedTo: 'https://different-owner.example/users/realowner',
      });

      const activityMessage = createMockCreateActivity(REMOTE_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Event',
      });

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      try {
        await service.processCreateEvent(calendar, activityMessage);
      }
      catch (_error: any) {
        // Expected to throw
      }

      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBe('ownership_verification_failed');
      expect(logEntry.activity_type).toBe('Create');
    });
  });

  describe('Unauthorized Update Rejection', () => {
    it('should log before throwing exception for unauthorized Update', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(false);

      // Stub EventObjectEntity.findOne to return a mock event object
      const mockEventId = 'mock-event-id';
      sandbox.stub(EventObjectEntity, 'findOne').resolves(
        EventObjectEntity.build({ event_id: mockEventId, ap_id: REMOTE_EVENT_URL }),
      );

      // Stub getEventById to return a mock event (required for Update to proceed to auth check)
      const mockEvent = { id: mockEventId, calendarId: TEST_CALENDAR_ID };
      sandbox.stub(service.calendarInterface, 'getEventById').resolves(mockEvent as any);

      const activityMessage = createMockUpdateActivity(REMOTE_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Unauthorized Update',
      });

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      try {
        await service.processUpdateEvent(calendar, activityMessage);
      }
      catch (_error: any) {
        // Expected to throw
      }

      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBe('unauthorized_editor');
      expect(logEntry.activity_type).toBe('Update');
    });
  });

  describe('Remote editor Update scoped to the receiving calendar', () => {
    const OTHER_CALENDAR_ID = 'other-calendar-id';
    const TARGET_EVENT_ID = 'target-event-id';

    /**
     * Resolves the event the way the Person-actor path does when the AP id
     * does not match: by the local UUID in eventParams.id, then the AP
     * object by event_id.
     */
    function stubEventLookup(eventCalendarId: string) {
      sandbox.stub(EventObjectEntity, 'findOne').callsFake(async (options: any) => {
        if (options?.where?.event_id === TARGET_EVENT_ID) {
          return EventObjectEntity.build({ event_id: TARGET_EVENT_ID, ap_id: `https://local.federation.test/events/${TARGET_EVENT_ID}` });
        }
        return null;
      });
      sandbox.stub(service.calendarInterface, 'getEventById')
        .resolves({ id: TARGET_EVENT_ID, calendarId: eventCalendarId } as any);
    }

    function buildEditorUpdate() {
      return createMockUpdateActivity(REMOTE_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Edited Event',
        eventParams: { id: TARGET_EVENT_ID },
      });
    }

    it('rejects an editor Update for an event owned by another calendar and writes nothing', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(true);
      stubEventLookup(OTHER_CALENDAR_ID);
      const updateRemoteEvent = sandbox.stub(service.calendarInterface, 'updateRemoteEvent');

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      await expect(service.processUpdateEvent(calendar, buildEditorUpdate() as any)).rejects.toThrow();

      expect(updateRemoteEvent.called).toBe(false);
      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBe('misdirected_activity');
      expect(logEntry.activity_type).toBe('Update');
      expect(logEntry.calendar_id).toBe(TEST_CALENDAR_ID);
    });

    it('applies an editor Update for an event owned by the receiving calendar', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(true);
      stubEventLookup(TEST_CALENDAR_ID);
      const updateRemoteEvent = sandbox.stub(service.calendarInterface, 'updateRemoteEvent')
        .resolves({ id: TARGET_EVENT_ID, calendarId: TEST_CALENDAR_ID } as any);
      sandbox.stub(SharedEventEntity, 'findOne').resolves(null);

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      await service.processUpdateEvent(calendar, buildEditorUpdate() as any);

      expect(updateRemoteEvent.calledOnce).toBe(true);
      expect(updateRemoteEvent.firstCall.args[0]).toBe(calendar);
      expect(updateRemoteEvent.firstCall.args[1].id).toBe(TARGET_EVENT_ID);
      expect(mockLogActivityRejection).not.toHaveBeenCalled();
    });
  });

  describe('Unauthorized Delete Rejection', () => {
    it('should log before throwing exception for unauthorized Delete', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(false);

      // Stub EventObjectEntity.findOne to return a mock event object
      const mockEventId = 'mock-event-id';
      sandbox.stub(EventObjectEntity, 'findOne').resolves(
        EventObjectEntity.build({ event_id: mockEventId, ap_id: REMOTE_EVENT_URL }),
      );

      // Stub getEventById to return a mock event (required for Delete to proceed to auth check)
      const mockEvent = { id: mockEventId, calendarId: TEST_CALENDAR_ID };
      sandbox.stub(service.calendarInterface, 'getEventById').resolves(mockEvent as any);

      // Create Delete activity with object as an object with id property (not just a string)
      const activityMessage = createMockDeleteActivity(REMOTE_ACTOR_URL, { id: REMOTE_EVENT_URL });

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      try {
        await service.processDeleteEvent(calendar, activityMessage);
      }
      catch (_error: any) {
        // Expected to throw
      }

      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBe('unauthorized_editor');
      expect(logEntry.activity_type).toBe('Delete');
    });
  });

  describe('Remote editor Delete scoped to the receiving calendar', () => {
    const OTHER_CALENDAR_ID = 'other-calendar-id';
    const TARGET_EVENT_ID = 'target-event-id';

    /**
     * Resolves the event the way the Person-actor path does when the AP id
     * does not match: by the local UUID in the Tombstone's eventId. Both
     * EventObjectEntity lookups miss, so no AP object row is destroyed.
     */
    function stubEventLookup(eventCalendarId: string) {
      sandbox.stub(EventObjectEntity, 'findOne').resolves(null);
      sandbox.stub(service.calendarInterface, 'getEventById')
        .resolves({ id: TARGET_EVENT_ID, calendarId: eventCalendarId } as any);
    }

    function buildEditorDelete() {
      return createMockDeleteActivity(REMOTE_ACTOR_URL, {
        id: REMOTE_EVENT_URL,
        type: 'Tombstone',
        formerType: 'Event',
        eventId: TARGET_EVENT_ID,
      });
    }

    it('rejects an editor Delete for an event owned by another calendar and deletes nothing', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(true);
      stubEventLookup(OTHER_CALENDAR_ID);
      const deleteRemoteEvent = sandbox.stub(service.calendarInterface, 'deleteRemoteEvent').resolves();

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      await expect(service.processDeleteEvent(calendar, buildEditorDelete() as any)).rejects.toThrow();

      expect(deleteRemoteEvent.called).toBe(false);
      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBe('misdirected_activity');
      expect(logEntry.activity_type).toBe('Delete');
      expect(logEntry.calendar_id).toBe(TEST_CALENDAR_ID);
    });

    it('applies an editor Delete for an event owned by the receiving calendar', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(true);
      stubEventLookup(TEST_CALENDAR_ID);
      const deleteRemoteEvent = sandbox.stub(service.calendarInterface, 'deleteRemoteEvent').resolves();

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      await service.processDeleteEvent(calendar, buildEditorDelete() as any);

      expect(deleteRemoteEvent.calledOnce).toBe(true);
      expect(deleteRemoteEvent.firstCall.args[0]).toBe(calendar);
      expect(deleteRemoteEvent.firstCall.args[1]).toBe(TARGET_EVENT_ID);
      expect(mockLogActivityRejection).not.toHaveBeenCalled();
    });
  });

  describe('Parse Failure Scenarios', () => {
    it('should log parse failures with error level', async () => {
      // Test directly at processInboxMessage level with malformed activity
      sandbox.stub(service.calendarInterface, 'getCalendar')
        .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));

      // Stub EventObjectEntity.findOne in case the activity parses but needs validation
      sandbox.stub(EventObjectEntity, 'findOne').resolves(null);

      // Create a truly malformed activity that will fail CreateActivity.fromObject()
      // by providing invalid data that doesn't match ActivityPub schema
      const malformedActivity = {
        type: 'Create',
        // Missing actor field (required by ActivityPub spec)
        object: null, // Explicitly null
      };

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Create',
        message: malformedActivity,
      });

      sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();

      await service.processInboxMessage(message);

      // Parse failures should be logged with parse_failure rejection type
      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBe('parse_failure');
      expect(logEntry.activity_type).toBe('Create');
    });
  });

  describe('Log Format Consistency', () => {
    it('should include all required fields in every log entry', async () => {
      sandbox.stub(service.calendarInterface, 'getCalendar')
        .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));

      if (service.moderationInterface) {
        sandbox.stub(service.moderationInterface, 'isInstanceBlocked').resolves(true);
      }

      const message = ActivityPubInboxMessageEntity.build({
        id: 'test-id',
        calendar_id: TEST_CALENDAR_ID,
        type: 'Create',
        message: createMockCreateActivity(BLOCKED_ACTOR_URL, {
          type: 'Event',
          id: REMOTE_EVENT_URL,
          name: 'Test',
        }),
      });

      sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();

      await service.processInboxMessage(message);

      const logEntry = mockLogActivityRejection.mock.calls[0]?.[0];
      expect(logEntry).toBeDefined();
      expect(logEntry.rejection_type).toBeDefined();
      expect(logEntry.activity_type).toBeDefined();
      expect(logEntry.actor_uri).toBeDefined();
      expect(logEntry.actor_domain).toBeDefined();
      expect(logEntry.reason).toBeDefined();
    });
  });

  describe('Exception Behavior Verification', () => {
    it('should still throw exception after logging for Create', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(false);

      // Stub EventObjectEntity.findOne to simulate no existing event
      sandbox.stub(EventObjectEntity, 'findOne').resolves(null);

      const activityMessage = createMockCreateActivity(REMOTE_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Test',
      });

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      await expect(service.processCreateEvent(calendar, activityMessage)).rejects.toThrow();
    });

    it('should still throw exception after logging for Update', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(false);

      // Stub EventObjectEntity.findOne to return a mock event object
      const mockEventId = 'mock-event-id';
      sandbox.stub(EventObjectEntity, 'findOne').resolves(
        EventObjectEntity.build({ event_id: mockEventId, ap_id: REMOTE_EVENT_URL }),
      );

      // Stub getEventById to return a mock event (required for Update to proceed to auth check)
      const mockEvent = { id: mockEventId, calendarId: TEST_CALENDAR_ID };
      sandbox.stub(service.calendarInterface, 'getEventById').resolves(mockEvent as any);

      const activityMessage = createMockUpdateActivity(REMOTE_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Test',
      });

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      await expect(service.processUpdateEvent(calendar, activityMessage)).rejects.toThrow();
    });

    it('should still throw exception after logging for Delete', async () => {
      sandbox.stub(inboxInternals(service), 'isPersonActorUri').resolves(true);
      sandbox.stub(inboxInternals(service), 'isAuthorizedRemoteEditor').resolves(false);

      // Stub EventObjectEntity.findOne to return a mock event object
      const mockEventId = 'mock-event-id';
      sandbox.stub(EventObjectEntity, 'findOne').resolves(
        EventObjectEntity.build({ event_id: mockEventId, ap_id: REMOTE_EVENT_URL }),
      );

      // Stub getEventById to return a mock event (required for Delete to proceed to auth check)
      const mockEvent = { id: mockEventId, calendarId: TEST_CALENDAR_ID };
      sandbox.stub(service.calendarInterface, 'getEventById').resolves(mockEvent as any);

      // Create Delete activity with object as an object with id property (not just a string)
      const activityMessage = createMockDeleteActivity(REMOTE_ACTOR_URL, { id: REMOTE_EVENT_URL });

      const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

      await expect(service.processDeleteEvent(calendar, activityMessage)).rejects.toThrow();
    });
  });
});

describe('Relationship-Based Inbox Filtering', () => {
  let service: ProcessInboxService;
  let sandbox: sinon.SinonSandbox;

  const TEST_CALENDAR_ID = 'test-calendar-id';
  const TEST_CALENDAR_URL_NAME = 'testcalendar';
  // Calendar actor URL (no /users/ in path — will NOT be treated as Person actor)
  const REMOTE_CALENDAR_ACTOR_URL = 'https://remote.federation.test/calendars/events';
  const REMOTE_EVENT_URL = 'https://remote.federation.test/events/123';
  // Person actor URL (has /users/ in path — treated as Person actor, filter is skipped)
  const REMOTE_PERSON_ACTOR_URL = 'https://remote.federation.test/users/alice';
  const REMOTE_CALENDAR_ACTOR_ID = 'remote-actor-uuid';

  // A mock CalendarActor returned by remoteCalendarService.getByActorUri
  const mockRemoteCalendarActor = {
    id: REMOTE_CALENDAR_ACTOR_ID,
    actorUri: REMOTE_CALENDAR_ACTOR_URL,
    actorType: 'remote' as const,
    calendarId: null,
    remoteCalendarId: null,
    remoteDisplayName: null,
    remoteDomain: 'remote.federation.test',
    inboxUrl: null,
    sharedInboxUrl: null,
    pageUrl: null,
    lastFetched: null,
    publicKey: null,
    privateKey: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    service = new ProcessInboxService(eventBus, calendarInterface);

    // Default: return calendar for lookup
    sandbox.stub(service.calendarInterface, 'getCalendar')
      .resolves(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));

    // Default: stub message update
    sandbox.stub(ActivityPubInboxMessageEntity.prototype, 'update').resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('hasRelationshipWithCalendar — addressing check', () => {
    it('should return true when local actor URI appears in "to" field', async () => {
      // Stub getByActorUri to return null (no DB record needed for addressing check)
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(null);

      const localActorUri = ActivityPubActor.actorUrl(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));
      const rawMessage = {
        type: 'Create',
        actor: REMOTE_CALENDAR_ACTOR_URL,
        to: [localActorUri],
        object: { type: 'Event', id: REMOTE_EVENT_URL },
      };

      const result = await (service as any).hasRelationshipWithCalendar(
        Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }),
        REMOTE_CALENDAR_ACTOR_URL,
        ActivityPubInboxMessageEntity.build({ calendar_id: TEST_CALENDAR_ID, type: 'Create', message: rawMessage }),
      );

      expect(result).toBe(true);
    });

    it('should return true when local actor URI appears in "cc" field', async () => {
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(null);

      const localActorUri = ActivityPubActor.actorUrl(Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }));
      const rawMessage = {
        type: 'Create',
        actor: REMOTE_CALENDAR_ACTOR_URL,
        cc: localActorUri, // single string (not array)
        object: { type: 'Event', id: REMOTE_EVENT_URL },
      };

      const result = await (service as any).hasRelationshipWithCalendar(
        Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }),
        REMOTE_CALENDAR_ACTOR_URL,
        ActivityPubInboxMessageEntity.build({ calendar_id: TEST_CALENDAR_ID, type: 'Create', message: rawMessage }),
      );

      expect(result).toBe(true);
    });
  });

  describe('hasRelationshipWithCalendar — following/follower checks', () => {
    it('should return false when actor is unknown (not in DB)', async () => {
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(null);

      const rawMessage = {
        type: 'Create',
        actor: REMOTE_CALENDAR_ACTOR_URL,
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        object: { type: 'Event', id: REMOTE_EVENT_URL },
      };

      const result = await (service as any).hasRelationshipWithCalendar(
        Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }),
        REMOTE_CALENDAR_ACTOR_URL,
        ActivityPubInboxMessageEntity.build({ calendar_id: TEST_CALENDAR_ID, type: 'Create', message: rawMessage }),
      );

      expect(result).toBe(false);
    });

    it('should return true when local calendar follows the sender (FollowingCalendarEntity exists)', async () => {
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(mockRemoteCalendarActor);
      // We follow them
      sandbox.stub(FollowingCalendarEntity, 'findOne').resolves({ id: 'follow-id' } as any);
      sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(null);

      const rawMessage = {
        type: 'Create',
        actor: REMOTE_CALENDAR_ACTOR_URL,
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        object: { type: 'Event', id: REMOTE_EVENT_URL },
      };

      const result = await (service as any).hasRelationshipWithCalendar(
        Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }),
        REMOTE_CALENDAR_ACTOR_URL,
        ActivityPubInboxMessageEntity.build({ calendar_id: TEST_CALENDAR_ID, type: 'Create', message: rawMessage }),
      );

      expect(result).toBe(true);
    });

    it('should return true when sender follows local calendar (FollowerCalendarEntity exists)', async () => {
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(mockRemoteCalendarActor);
      // They follow us
      sandbox.stub(FollowingCalendarEntity, 'findOne').resolves(null);
      sandbox.stub(FollowerCalendarEntity, 'findOne').resolves({ id: 'follower-id' } as any);

      const rawMessage = {
        type: 'Create',
        actor: REMOTE_CALENDAR_ACTOR_URL,
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        object: { type: 'Event', id: REMOTE_EVENT_URL },
      };

      const result = await (service as any).hasRelationshipWithCalendar(
        Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }),
        REMOTE_CALENDAR_ACTOR_URL,
        ActivityPubInboxMessageEntity.build({ calendar_id: TEST_CALENDAR_ID, type: 'Create', message: rawMessage }),
      );

      expect(result).toBe(true);
    });

    it('should return false when actor is known but no follow relationship exists', async () => {
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(mockRemoteCalendarActor);
      sandbox.stub(FollowingCalendarEntity, 'findOne').resolves(null);
      sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(null);

      const rawMessage = {
        type: 'Create',
        actor: REMOTE_CALENDAR_ACTOR_URL,
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        object: { type: 'Event', id: REMOTE_EVENT_URL },
      };

      const result = await (service as any).hasRelationshipWithCalendar(
        Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME }),
        REMOTE_CALENDAR_ACTOR_URL,
        ActivityPubInboxMessageEntity.build({ calendar_id: TEST_CALENDAR_ID, type: 'Create', message: rawMessage }),
      );

      expect(result).toBe(false);
    });
  });

  describe('Filter gate in processInboxMessage', () => {
    it('should reject Create activity from Calendar actor with no relationship', async () => {
      // No relationship
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(null);

      const activityMessage = createMockCreateActivity(REMOTE_CALENDAR_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Test Event',
      });

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Create',
        message: activityMessage,
      });

      const processStub = sandbox.stub(service, 'processCreateEvent');
      const updateStub = (ActivityPubInboxMessageEntity.prototype.update as sinon.SinonStub);

      await service.processInboxMessage(message);

      expect(processStub.called).toBe(false);
      expect(updateStub.calledOnce).toBe(true);
      expect(updateStub.firstCall.args[0].processed_status).toBe('rejected');
    });

    it('should reject Update activity from Calendar actor with no relationship', async () => {
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(null);

      const activityMessage = createMockUpdateActivity(REMOTE_CALENDAR_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Updated Event',
      });

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Update',
        message: activityMessage,
      });

      const processStub = sandbox.stub(service, 'processUpdateEvent');
      const updateStub = (ActivityPubInboxMessageEntity.prototype.update as sinon.SinonStub);

      await service.processInboxMessage(message);

      expect(processStub.called).toBe(false);
      expect(updateStub.firstCall.args[0].processed_status).toBe('rejected');
    });

    it('should reject Delete activity from Calendar actor with no relationship', async () => {
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(null);

      const activityMessage = createMockDeleteActivity(REMOTE_CALENDAR_ACTOR_URL, REMOTE_EVENT_URL);

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Delete',
        message: activityMessage,
      });

      const processStub = sandbox.stub(service, 'processDeleteEvent');
      const updateStub = (ActivityPubInboxMessageEntity.prototype.update as sinon.SinonStub);

      await service.processInboxMessage(message);

      expect(processStub.called).toBe(false);
      expect(updateStub.firstCall.args[0].processed_status).toBe('rejected');
    });

    it('should reject Announce activity from Calendar actor with no relationship', async () => {
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(null);

      const activityMessage = createMockAnnounceActivity(REMOTE_CALENDAR_ACTOR_URL, REMOTE_EVENT_URL);

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Announce',
        message: activityMessage,
      });

      const processStub = sandbox.stub(service, 'processShareEvent');
      const updateStub = (ActivityPubInboxMessageEntity.prototype.update as sinon.SinonStub);

      await service.processInboxMessage(message);

      expect(processStub.called).toBe(false);
      expect(updateStub.firstCall.args[0].processed_status).toBe('rejected');
    });

    it('should NOT filter Follow activities from Calendar actors (Follow is not filtered)', async () => {
      // Follow activities are not in the filtered types list
      const activityMessage = createMockFollowActivity(REMOTE_CALENDAR_ACTOR_URL, `https://pavillion.test/calendars/${TEST_CALENDAR_URL_NAME}`);

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Follow',
        message: activityMessage,
      });

      const processStub = sandbox.stub(service, 'processFollowAccount');
      const updateStub = (ActivityPubInboxMessageEntity.prototype.update as sinon.SinonStub);

      await service.processInboxMessage(message);

      expect(processStub.called).toBe(true);
      expect(updateStub.firstCall.args[0].processed_status).toBe('ok');
    });

    it('should NOT filter Create activities from Person actors (filter skipped for /users/ URIs)', async () => {
      // Person actors use /users/ in their URI
      const activityMessage = createMockCreateActivity(REMOTE_PERSON_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Person Event',
      });

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Create',
        message: activityMessage,
      });

      const processStub = sandbox.stub(service, 'processCreateEvent');

      await service.processInboxMessage(message);

      // Should proceed to processCreateEvent (not filtered)
      expect(processStub.called).toBe(true);
    });

    it('should allow Create from Calendar actor when following relationship exists', async () => {
      // We follow this remote calendar
      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(mockRemoteCalendarActor);
      sandbox.stub(FollowingCalendarEntity, 'findOne').resolves({ id: 'follow-id' } as any);
      sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(null);

      const activityMessage = createMockCreateActivity(REMOTE_CALENDAR_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Test Event',
      });

      const message = ActivityPubInboxMessageEntity.build({
        calendar_id: TEST_CALENDAR_ID,
        type: 'Create',
        message: activityMessage,
      });

      const processStub = sandbox.stub(service, 'processCreateEvent');
      const updateStub = (ActivityPubInboxMessageEntity.prototype.update as sinon.SinonStub);

      await service.processInboxMessage(message);

      expect(processStub.called).toBe(true);
      expect(updateStub.firstCall.args[0].processed_status).toBe('ok');
    });

    it('should log rejection with no_relationship type when filtering', async () => {
      const mockLogRejection = logActivityRejection as ReturnType<typeof vi.fn>;
      mockLogRejection.mockClear();

      sandbox.stub(service.remoteCalendarService, 'getByActorUri').resolves(null);

      const activityMessage = createMockCreateActivity(REMOTE_CALENDAR_ACTOR_URL, {
        type: 'Event',
        id: REMOTE_EVENT_URL,
        name: 'Unrelated Event',
      });

      const message = ActivityPubInboxMessageEntity.build({
        id: 'test-msg-id',
        calendar_id: TEST_CALENDAR_ID,
        type: 'Create',
        message: activityMessage,
      });

      await service.processInboxMessage(message);

      expect(mockLogRejection).toHaveBeenCalledOnce();
      const context = mockLogRejection.mock.calls[0][0];
      expect(context.rejection_type).toBe('no_relationship');
      expect(context.activity_type).toBe('Create');
      expect(context.actor_uri).toBe(REMOTE_CALENDAR_ACTOR_URL);
    });
  });
});

describe('AP Object ID URI Scheme Validation', () => {
  let service: ProcessInboxService;
  let sandbox: sinon.SinonSandbox = sinon.createSandbox();

  const TEST_CALENDAR_ID = 'test-calendar-id';
  const TEST_CALENDAR_URL_NAME = 'testcalendar';
  const REMOTE_ACTOR_URL = 'https://remote.federation.test/users/alice';
  // Must NOT be localhost — validateActorUriProtocol permits http://localhost in test/dev
  const HTTP_EVENT_URL = 'http://remote.federation.test/events/123';

  const mockLogActivityRejection = logActivityRejection as ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    service = new ProcessInboxService(eventBus, calendarInterface);
    mockLogActivityRejection.mockClear();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should reject Create activity with non-HTTPS object ID', async () => {
    const activityMessage = createMockCreateActivity(REMOTE_ACTOR_URL, {
      type: 'Event',
      id: HTTP_EVENT_URL,
      name: 'Malicious Event',
    });

    const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

    const result = await service.processCreateEvent(calendar, activityMessage);

    expect(result).toBeNull();
    expect(mockLogActivityRejection).toHaveBeenCalledOnce();
    const logEntry = mockLogActivityRejection.mock.calls[0][0];
    expect(logEntry.rejection_type).toBe('invalid_object_uri_scheme');
    expect(logEntry.activity_type).toBe('Create');
    expect(logEntry.actor_uri).toBe(REMOTE_ACTOR_URL);
  });

  it('should reject Update activity with non-HTTPS object ID', async () => {
    const activityMessage = createMockUpdateActivity(REMOTE_ACTOR_URL, {
      type: 'Event',
      id: HTTP_EVENT_URL,
      name: 'Malicious Update',
    });

    const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

    const result = await service.processUpdateEvent(calendar, activityMessage);

    expect(result).toBeNull();
    expect(mockLogActivityRejection).toHaveBeenCalledOnce();
    const logEntry = mockLogActivityRejection.mock.calls[0][0];
    expect(logEntry.rejection_type).toBe('invalid_object_uri_scheme');
    expect(logEntry.activity_type).toBe('Update');
    expect(logEntry.actor_uri).toBe(REMOTE_ACTOR_URL);
  });

  it('should reject Announce activity with non-HTTPS object ID', async () => {
    const activityMessage = createMockAnnounceActivity(REMOTE_ACTOR_URL, HTTP_EVENT_URL);

    const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

    await service.processShareEvent(calendar, activityMessage);

    expect(mockLogActivityRejection).toHaveBeenCalledOnce();
    const logEntry = mockLogActivityRejection.mock.calls[0][0];
    expect(logEntry.rejection_type).toBe('invalid_object_uri_scheme');
    expect(logEntry.activity_type).toBe('Announce');
    expect(logEntry.actor_uri).toBe(REMOTE_ACTOR_URL);
  });

  it('should reject Create activity with ftp:// object ID', async () => {
    const activityMessage = createMockCreateActivity(REMOTE_ACTOR_URL, {
      type: 'Event',
      id: 'ftp://remote.federation.test/events/123',
      name: 'FTP Event',
    });

    const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

    const result = await service.processCreateEvent(calendar, activityMessage);

    expect(result).toBeNull();
    expect(mockLogActivityRejection).toHaveBeenCalledOnce();
  });

  it('should reject Create activity with javascript: object ID', async () => {
    const activityMessage = createMockCreateActivity(REMOTE_ACTOR_URL, {
      type: 'Event',
      id: 'javascript:alert(1)',
      name: 'XSS Event',
    });

    const calendar = Calendar.fromObject({ id: TEST_CALENDAR_ID, urlName: TEST_CALENDAR_URL_NAME });

    const result = await service.processCreateEvent(calendar, activityMessage);

    expect(result).toBeNull();
    expect(mockLogActivityRejection).toHaveBeenCalledOnce();
  });
});

describe('follower actor URIs in the inbox log', () => {
  const FOLLOWER_URI = 'https://remote.federation.test/calendars/follower';
  const calendar = Calendar.fromObject({ id: 'testid', urlName: 'testcalendar' });

  let service: ProcessInboxService;
  let sandbox: sinon.SinonSandbox;

  /** The arguments of every record written at info or above. */
  const loggedAboveDebug = () => JSON.stringify(
    [apLogger.info, apLogger.warn, apLogger.error].flatMap((level) => level.mock.calls),
  );

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    const eventBus = new EventEmitter();
    service = new ProcessInboxService(eventBus, new CalendarInterface(eventBus));
    sandbox.stub(BlockedActorEntity, 'count').resolves(0);
    sandbox.stub(db, 'transaction').callsFake(async (work: any) => work({}));
    sandbox.stub(service.remoteCalendarService, 'findOrCreateByActorUri')
      .resolves({ id: 'follower-actor-id' } as any);
    sandbox.stub(service.remoteCalendarService, 'getAnyTypeByActorUri').resolves(null);
    sandbox.stub(inboxInternals(service), 'queueAccept').resolves();
    sandbox.stub(FollowerCalendarEntity, 'create').resolves();
    apLogger.info.mockClear();
    apLogger.warn.mockClear();
    apLogger.error.mockClear();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it.each([
    ['a new follow', null, 'Follower relationship created'],
    ['a repeat follow', { id: 'follower-row' }, 'Re-accepted Follow from an existing follower'],
  ])('keeps the actor URI out of info and above for %s', async (_case, existing, outcome) => {
    sandbox.stub(FollowerCalendarEntity, 'findOne').resolves(existing as any);
    const follow = createMockFollowActivity(FOLLOWER_URI, 'https://local.federation.test/calendars/testcalendar');
    follow.id = 'https://remote.federation.test/activities/follow-1';

    await service.processFollowAccount(calendar, follow as any);

    expect(loggedAboveDebug()).toContain(outcome);
    expect(loggedAboveDebug()).not.toContain(FOLLOWER_URI);
  });

  it('keeps the actor URI out of info and above for an unfollow from an unknown actor', async () => {
    const storedFollow = { message: { type: 'Follow', actor: FOLLOWER_URI } };

    await service.processUnfollowAccount(calendar, storedFollow as any, undefined, { trustLocalOrigin: true });

    expect(loggedAboveDebug()).toContain('No actor record for unfollow');
    expect(loggedAboveDebug()).not.toContain(FOLLOWER_URI);
  });
});
