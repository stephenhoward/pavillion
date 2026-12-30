import type { EventLifecycleRecorder } from '@/server/activitypub/interface';

/**
 * A lifecycle recorder that records nothing, for tests that change local events
 * but are not about federation. Without a recorder, EventService refuses to
 * create, edit, delete, cancel or restore a local event; single-date changes
 * do not need one.
 *
 * Pass it to `setEventLifecycleRecorder`, or spread it into the partial object
 * a test gives `setActivityPubInterface`, which also sets the recorder. A test
 * that asserts on what is recorded builds its own stub.
 */
export const silentLifecycleRecorder: EventLifecycleRecorder = {
  recordEventCreated: async () => [],
  recordEventUpdated: async () => [],
  recordEventDeleted: async () => [],
};
