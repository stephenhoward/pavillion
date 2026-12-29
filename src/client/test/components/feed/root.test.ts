import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';
import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia, Pinia } from 'pinia';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { mountComponent } from '@/client/test/lib/vue';
import Root from '@/client/components/logged_in/feed/root.vue';
import FollowersView from '@/client/components/logged_in/feed/followers.vue';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { useFeedStore } from '@/client/stores/feedStore';
import { Calendar } from '@/common/model/calendar';
import { CalendarInfo } from '@/common/model/calendar_info';
import CalendarService from '@/client/service/calendar';
import FeedService from '@/client/service/feed';
import { CURRENT_CALENDAR_STORAGE_KEY } from '@/client/service/current-calendar-storage';

const mockToastError = vi.fn();

vi.mock('@/client/composables/useToast', () => ({
  useToast: () => ({
    error: mockToastError,
    success: vi.fn(),
  }),
}));

/** A promise plus the functions that settle it, for holding a request in flight. */
function deferred<T = unknown>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const Stub = { template: '<div />' };
const viewStubs = { FollowsView: true, FollowersView: true, FollowedEventsView: true, AddCalendarModal: true };

describe('Feed Root', () => {
  let sandbox: sinon.SinonSandbox;
  let pinia: Pinia;
  let router: Router;
  let getFeed: sinon.SinonStub;
  let getFollows: sinon.SinonStub;
  let getFollowers: sinon.SinonStub;
  let loadBlockedFollowers: sinon.SinonStub;

  /** Every FeedService request, flattened to the calendar ID it was made for. */
  const requestedCalendarIds = () => [getFeed, getFollows, getFollowers, loadBlockedFollowers]
    .flatMap((stub) => stub.getCalls().map((call) => call.args[0]));

  beforeEach(async () => {
    localStorage.removeItem(CURRENT_CALENDAR_STORAGE_KEY);
    mockToastError.mockReset();
    sandbox = sinon.createSandbox();
    pinia = createPinia();
    setActivePinia(pinia);

    const infos = [
      new CalendarInfo(new Calendar('o1', 'first'), 'owner'),
      new CalendarInfo(new Calendar('o2', 'second'), 'owner'),
    ];
    useCalendarStore().setCalendarInfos(infos);
    sandbox.stub(CalendarService.prototype, 'ensureCalendarsLoaded').resolves(infos);

    getFeed = sandbox.stub(FeedService.prototype, 'getFeed').resolves({ events: [], hasMore: false });
    getFollows = sandbox.stub(FeedService.prototype, 'getFollows').resolves([]);
    getFollowers = sandbox.stub(FeedService.prototype, 'getFollowers').resolves([]);
    loadBlockedFollowers = sandbox.stub(FeedService.prototype, 'loadBlockedFollowers').resolves([]);

    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/feed/:calendar', component: Stub, name: 'feed' },
        { path: '/calendar', component: Stub, name: 'calendars' },
      ],
    });
  });

  afterEach(() => {
    sandbox.restore();
    localStorage.removeItem(CURRENT_CALENDAR_STORAGE_KEY);
  });

  const mountAt = async (path: string) => {
    await router.push(path);
    const wrapper = mountComponent(Root, router, { pinia, stubs: viewStubs });
    await flushPromises();
    return wrapper;
  };

  it('keeps the feed-root class', async () => {
    const wrapper = await mountAt('/feed/first');
    expect(wrapper.find('.feed-root').exists()).toBe(true);
  });

  it('shows the switcher in the header with the route calendar', async () => {
    const wrapper = await mountAt('/feed/first');
    const trigger = wrapper.find('header h1 button[aria-haspopup="dialog"]');
    expect(trigger.text()).toContain('first');
    expect(trigger.attributes('aria-label')).toBeUndefined();
  });

  it('loads the feed for the route calendar', async () => {
    await mountAt('/feed/first');
    expect(getFeed.calledWith('o1')).toBe(true);
    expect(getFollows.calledWith('o1')).toBe(true);
    expect(getFollowers.calledWith('o1')).toBe(true);
    expect(loadBlockedFollowers.calledWith('o1')).toBe(true);
    expect(useCalendarStore().selectedCalendarId).toBe('o1');
  });

  it('clears feed data and reloads when the calendar param changes', async () => {
    const wrapper = await mountAt('/feed/first');
    const clear = sandbox.spy(useFeedStore(), 'clearFeedData');

    await router.push('/feed/second');
    await flushPromises();

    sinon.assert.called(clear);
    expect(getFeed.lastCall.args[0]).toBe('o2');
    expect(getFollows.lastCall.args[0]).toBe('o2');
    expect(getFollowers.lastCall.args[0]).toBe('o2');
    expect(useCalendarStore().selectedCalendarId).toBe('o2');
    expect(wrapper.find('h1 button[aria-haspopup="dialog"]').text()).toContain('second');
  });

  it('never sends a stale persisted ID to the feed service', async () => {
    useCalendarStore().selectedCalendarId = 'stale-id';

    await mountAt('/feed/first');

    expect(requestedCalendarIds().length).toBeGreaterThan(0);
    expect(requestedCalendarIds().every((id) => id === 'o1')).toBe(true);
  });

  it('unknown :calendar triggers no FeedService call', async () => {
    // A previously selected calendar must not be used as a fallback.
    useCalendarStore().selectedCalendarId = 'o1';

    const wrapper = await mountAt('/feed/not-mine');

    expect(requestedCalendarIds()).toEqual([]);
    expect(wrapper.find('[role="alert"]').text()).toContain('not-mine');
    expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
  });

  it('stops requesting when the page moves from a valid calendar to an unknown one', async () => {
    const wrapper = await mountAt('/feed/first');
    const callsBefore = requestedCalendarIds().length;

    await router.push('/feed/not-mine');
    await flushPromises();

    expect(requestedCalendarIds().length).toBe(callsBefore);
    expect(wrapper.find('[role="alert"]').text()).toContain('not-mine');
    expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
  });

  it('drops a slow response for the calendar switched away from', async () => {
    let resolveFirstFeed: (value: unknown) => void = () => {};
    let resolveFirstFollows: (value: unknown) => void = () => {};
    getFeed.withArgs('o1').returns(new Promise((resolve) => { resolveFirstFeed = resolve; }));
    getFollows.withArgs('o1').returns(new Promise((resolve) => { resolveFirstFollows = resolve; }));
    getFeed.withArgs('o2').resolves({ events: [{ id: 'second-event' }], hasMore: false });
    getFollows.withArgs('o2').resolves([{ id: 'second-follow' }]);

    await mountAt('/feed/first');
    await router.push('/feed/second');
    await flushPromises();

    resolveFirstFeed({ events: [{ id: 'first-event' }], hasMore: true });
    resolveFirstFollows([{ id: 'first-follow' }]);
    await flushPromises();

    const feedStore = useFeedStore();
    expect(feedStore.events.map((event) => event.id)).toEqual(['second-event']);
    expect(feedStore.eventsHasMore).toBe(false);
    expect(feedStore.follows.map((follow) => follow.id)).toEqual(['second-follow']);
  });

  it('shows no failure toast for a load that fails after the calendar was switched away from', async () => {
    const firstFeed = deferred();
    getFeed.withArgs('o1').returns(firstFeed.promise);

    await mountAt('/feed/first');
    await router.push('/feed/second');
    await flushPromises();

    firstFeed.reject(new Error('network'));
    await flushPromises();

    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('still shows the failure toast when the current calendar fails to load', async () => {
    getFeed.rejects(new Error('network'));

    await mountAt('/feed/first');

    expect(mockToastError).toHaveBeenCalledOnce();
  });

  it('reports a failed removed-followers load with its own message only', async () => {
    loadBlockedFollowers.rejects(new Error('network'));

    await mountAt('/feed/first');

    expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Could not load removed followers');
  });

  it('tells the followers view that the removed list failed, until the next load', async () => {
    loadBlockedFollowers.withArgs('o1').rejects(new Error('network'));

    const wrapper = await mountAt('/feed/first');
    expect(wrapper.findComponent(FollowersView).props('removedLoadFailed')).toBe(true);

    await router.push('/feed/second');
    await flushPromises();
    expect(wrapper.findComponent(FollowersView).props('removedLoadFailed')).toBe(false);
  });

  it('tells the followers view that the lists are loading until the removed list has loaded', async () => {
    const blocked = deferred<[]>();
    loadBlockedFollowers.returns(blocked.promise);

    const wrapper = await mountAt('/feed/first');
    expect(wrapper.findComponent(FollowersView).props('listsLoading')).toBe(true);

    blocked.resolve([]);
    await flushPromises();
    expect(wrapper.findComponent(FollowersView).props('listsLoading')).toBe(false);
  });

  it('keeps the loading indicator until the second calendar loads when switched during the first load', async () => {
    const firstFeed = deferred();
    const secondFeed = deferred();
    getFeed.withArgs('o1').returns(firstFeed.promise);
    getFeed.withArgs('o2').returns(secondFeed.promise);

    const wrapper = await mountAt('/feed/first');
    await router.push('/feed/second');
    await flushPromises();

    firstFeed.resolve({ events: [], hasMore: false });
    await flushPromises();
    expect(wrapper.find('.loading-state').exists()).toBe(true);

    secondFeed.resolve({ events: [], hasMore: false });
    await flushPromises();
    expect(wrapper.find('.loading-state').exists()).toBe(false);
  });

  it('closes the follow dialog when the calendar changes', async () => {
    const wrapper = await mountAt('/feed/first');
    await wrapper.vm.handleFollowCalendarRequest();
    expect(wrapper.vm.showAddCalendarModal).toBe(true);

    await router.push('/feed/second');
    await flushPromises();

    expect(wrapper.vm.showAddCalendarModal).toBe(false);
  });

  it('requests nothing and claims no not-found when the calendars fail to load', async () => {
    useCalendarStore().resetCalendars();
    (CalendarService.prototype.ensureCalendarsLoaded as sinon.SinonStub).rejects(new Error('network'));

    const wrapper = await mountAt('/feed/first');

    expect(requestedCalendarIds()).toEqual([]);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('has no calendar dropdown or select prompt', async () => {
    const wrapper = await mountAt('/feed/first');
    expect(wrapper.find('select').exists()).toBe(false);
    expect(wrapper.find('.no-calendar-selected').exists()).toBe(false);
  });

  it('labels the tab list from the feed translations', async () => {
    const wrapper = await mountAt('/feed/first');
    expect(wrapper.find('[role="tablist"]').attributes('aria-label')).toBe('Feed sections');
  });

  it('switches tabs', async () => {
    const wrapper = await mountAt('/feed/first');
    expect(wrapper.vm.state.activeTab).toBe('events');

    await wrapper.findAll('button[role="tab"]')[2].trigger('click');

    expect(wrapper.vm.state.activeTab).toBe('followers');
    expect(wrapper.find('#followers-panel').attributes('hidden')).toBeUndefined();
  });

  it('opens and closes the add calendar modal without switching tabs', async () => {
    const wrapper = await mountAt('/feed/first');

    await wrapper.vm.handleFollowCalendarRequest();
    expect(wrapper.vm.state.activeTab).toBe('events');
    expect(wrapper.vm.showAddCalendarModal).toBe(true);

    await wrapper.vm.handleCloseAddCalendarModal();
    expect(wrapper.vm.showAddCalendarModal).toBe(false);
  });
});
