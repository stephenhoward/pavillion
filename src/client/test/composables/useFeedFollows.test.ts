import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { createPinia, setActivePinia } from 'pinia';
import FeedService, { FollowRelationship } from '@/client/service/feed';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { useFeedStore } from '@/client/stores/feedStore';
import { useFeedFollows } from '@/client/composables/useFeedFollows';

const follow = (id: string, calendarActorUuid: string): FollowRelationship => ({
  id,
  calendarActorId: `${id}@remote.example`,
  calendarActorUuid,
  calendarId: 'cal-a',
  autoRepostOriginals: false,
  autoRepostReposts: false,
  autoRepostNotOpen: false,
});

/** A promise plus the function that resolves it, for holding a request in flight. */
function deferred<T = unknown>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('useFeedFollows', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    setActivePinia(createPinia());
    useCalendarStore().selectedCalendarId = 'cal-a';
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('followCalendar', () => {
    it('follows and reloads for the calendar selected when it was called, even after a switch', async () => {
      useFeedStore().setFollows([follow('existing', 'uuid-existing')]);
      const post = sandbox.stub(FeedService.prototype, 'followCalendar').callsFake(async () => {
        // The user switches calendars while the follow request is in flight.
        useCalendarStore().selectedCalendarId = 'cal-b';
      });
      const getFollows = sandbox.stub(FeedService.prototype, 'getFollows')
        .resolves([follow('existing', 'uuid-existing'), follow('new', 'uuid-new')]);

      const { followCalendar } = useFeedFollows();
      const result = await followCalendar('cal@remote.example');

      expect(post.firstCall.args[0]).toBe('cal-a');
      expect(getFollows.firstCall.args[0]).toBe('cal-a');
      // The store write is dropped for the switched-away calendar, so the new
      // follow is found in the reloaded list rather than in the store.
      expect(useFeedStore().follows).toEqual([follow('existing', 'uuid-existing')]);
      expect(result).toBe('uuid-new');
    });
  });

  describe('updateFollowPolicy', () => {
    /** A follow holding the given policy, in the order the composable takes it. */
    const followWith = (originals: boolean, reposts: boolean, notOpen: boolean): FollowRelationship => ({
      ...follow('follow-1', 'uuid-1'),
      autoRepostOriginals: originals,
      autoRepostReposts: reposts,
      autoRepostNotOpen: notOpen,
    });

    it.each([
      { originals: true, reposts: false, notOpen: true },
      { originals: true, reposts: true, notOpen: false },
    ])('shows the new values at once and sends all three ($originals, $reposts, $notOpen)', async ({ originals, reposts, notOpen }) => {
      const pending = deferred<FollowRelationship>();
      const update = sandbox.stub(FeedService.prototype, 'updateFollowPolicy').returns(pending.promise);
      useFeedStore().setFollows([followWith(false, false, false)]);

      const saving = useFeedFollows().updateFollowPolicy('follow-1', originals, reposts, notOpen);

      // The response has not arrived, so this is the optimistic row
      expect(useFeedStore().follows[0]).toEqual(followWith(originals, reposts, notOpen));
      expect(update.firstCall.args).toEqual(['follow-1', originals, reposts, notOpen, 'cal-a']);

      // A response that differs from the optimistic row replaces it
      const saved = { ...followWith(originals, reposts, notOpen), calendarActorId: 'renamed@remote.example' };
      pending.resolve(saved);
      await saving;
      expect(useFeedStore().follows[0]).toEqual(saved);
    });

    it.each([
      { before: [false, true, false], attempted: [true, false, true] },
      { before: [true, true, false], attempted: [false, false, true] },
    ] as { before: [boolean, boolean, boolean]; attempted: [boolean, boolean, boolean] }[],
    )('puts all three values back when the save fails (from $before)', async ({ before, attempted }) => {
      const failure = new Error('save failed');
      sandbox.stub(FeedService.prototype, 'updateFollowPolicy').rejects(failure);
      useFeedStore().setFollows([followWith(...before)]);

      await expect(useFeedFollows().updateFollowPolicy('follow-1', ...attempted)).rejects.toBe(failure);

      expect(useFeedStore().follows[0]).toEqual(followWith(...before));
    });
  });

  describe('loadFollows', () => {
    it('keeps isLoading set when an older request finishes before the newer one', async () => {
      const first = deferred<FollowRelationship[]>();
      const second = deferred<FollowRelationship[]>();
      const load = sandbox.stub(FeedService.prototype, 'loadFollows');
      load.withArgs('cal-a').returns(first.promise);
      load.withArgs('cal-b').returns(second.promise);
      const { isLoading, loadFollows } = useFeedFollows();

      const pendingFirst = loadFollows();
      useCalendarStore().selectedCalendarId = 'cal-b';
      const pendingSecond = loadFollows();

      first.resolve([]);
      await pendingFirst;
      expect(isLoading.value).toBe(true);

      second.resolve([]);
      await pendingSecond;
      expect(isLoading.value).toBe(false);
    });
  });
});
