import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { createPinia, setActivePinia } from 'pinia';
import FeedService, { FollowerRelationship } from '@/client/service/feed';
import { BlockedActor } from '@/common/model/follow';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { useFeedFollowers } from '@/client/composables/useFeedFollowers';

/** A promise plus the function that resolves it, for holding a request in flight. */
function deferred<T = unknown>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('useFeedFollowers', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    setActivePinia(createPinia());
    useCalendarStore().selectedCalendarId = 'cal-a';
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('tracks the followers load and the blocked list load separately', async () => {
    const followers = deferred<FollowerRelationship[]>();
    const blocked = deferred<BlockedActor[]>();
    sandbox.stub(FeedService.prototype, 'loadFollowers').returns(followers.promise);
    sandbox.stub(FeedService.prototype, 'loadBlockedFollowers').returns(blocked.promise);
    const { isLoading, isLoadingBlocked, loadFollowers, loadBlockedFollowers } = useFeedFollowers();

    const pendingFollowers = loadFollowers();
    const pendingBlocked = loadBlockedFollowers();
    expect(isLoadingBlocked.value).toBe(true);

    blocked.resolve([]);
    await pendingBlocked;
    expect(isLoadingBlocked.value).toBe(false);
    expect(isLoading.value).toBe(true);

    followers.resolve([]);
    await pendingFollowers;
    expect(isLoading.value).toBe(false);
  });

  it('loads the blocked list of the selected calendar', async () => {
    const load = sandbox.stub(FeedService.prototype, 'loadBlockedFollowers').resolves([]);

    await useFeedFollowers().loadBlockedFollowers();

    expect(load.args).toEqual([['cal-a']]);
  });

  it('loads no blocked list when no calendar is selected', async () => {
    useCalendarStore().selectedCalendarId = null;
    const load = sandbox.stub(FeedService.prototype, 'loadBlockedFollowers').resolves([]);

    await useFeedFollowers().loadBlockedFollowers();

    expect(load.called).toBe(false);
  });

  it('rejects and clears the loading flag when the blocked list fails to load', async () => {
    const failure = new Error('failed');
    sandbox.stub(console, 'error');
    sandbox.stub(FeedService.prototype, 'loadBlockedFollowers').rejects(failure);
    const { isLoadingBlocked, loadBlockedFollowers } = useFeedFollowers();

    await expect(loadBlockedFollowers()).rejects.toBe(failure);

    expect(isLoadingBlocked.value).toBe(false);
  });

  for (const method of ['blockFollower', 'unblockFollower'] as const) {
    describe(method, () => {
      it('acts on the selected calendar', async () => {
        const call = sandbox.stub(FeedService.prototype, method).resolves();

        await useFeedFollowers()[method]('some-id');

        expect(call.args).toEqual([['cal-a', 'some-id']]);
      });

      it('rejects when the call fails', async () => {
        const failure = new Error('failed');
        sandbox.stub(FeedService.prototype, method).rejects(failure);

        await expect(useFeedFollowers()[method]('some-id')).rejects.toBe(failure);
      });

      it('sends nothing when no calendar is selected', async () => {
        useCalendarStore().selectedCalendarId = null;
        const call = sandbox.stub(FeedService.prototype, method).resolves();

        await useFeedFollowers()[method]('some-id');

        expect(call.called).toBe(false);
      });
    });
  }
});
