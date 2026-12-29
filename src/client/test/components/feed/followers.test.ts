import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises, mount, VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import sinon from 'sinon';
import i18next from 'i18next';
import I18NextVue from 'i18next-vue';
import Followers from '@/client/components/logged_in/feed/followers.vue';
import enFeed from '@/client/locales/en/feed.json';
import { RateLimitError } from '@/common/exceptions/report';
import { BlockedActor } from '@/common/model/follow';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { useFeedStore } from '@/client/stores/feedStore';
import type { FollowerRelationship } from '@/client/service/feed';

const mockIsLoading = ref(false);
const mockLoadFollowers = vi.fn();
const mockBlockFollower = vi.fn();
const mockUnblockFollower = vi.fn();
const mockToastError = vi.fn();

vi.mock('@/client/composables/useToast', () => ({
  useToast: () => ({ error: mockToastError }),
}));

vi.mock('@/client/composables/useFeedFollowers', () => ({
  useFeedFollowers: () => ({
    isLoading: mockIsLoading,
    loadFollowers: mockLoadFollowers,
    blockFollower: mockBlockFollower,
    unblockFollower: mockUnblockFollower,
  }),
}));

describe('Followers Tab', () => {
  let pinia: ReturnType<typeof createPinia>;
  let sandbox: sinon.SinonSandbox;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    sandbox = sinon.createSandbox();

    // Initialize i18next for testing
    await i18next.init({
      lng: 'en',
      fallbackLng: 'en',
      interpolation: { escapeValue: false },
      resources: {
        en: {
          feed: enFeed,
        },
      },
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should show empty state when there are no followers', () => {
    const feedStore = useFeedStore();
    feedStore.followers = [];
    mockIsLoading.value = false;

    const wrapper = mount(Followers, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          EmptyLayout: {
            template: '<div class="empty-state"><div>{{ title }}</div><slot /></div>',
            props: ['title'],
          },
        },
      },
    });

    // Should show empty state message
    expect(wrapper.text()).toContain('You have no followers');

    // Should NOT have an action button (unlike Following tab)
    const buttons = wrapper.findAll('button');
    expect(buttons.length).toBe(0);
  });

  it('should display list of followers with remote identifiers', async () => {
    const feedStore = useFeedStore();

    // Mock followers data
    const mockFollowers: FollowerRelationship[] = [
      {
        id: 'follower-1',
        calendarActorId: 'test-actor-1',
        calendarId: 'calendar-1',
      },
      {
        id: 'follower-2',
        calendarActorId: 'test-actor-2',
        calendarId: 'calendar-2',
      },
    ];

    feedStore.followers = mockFollowers;
    mockIsLoading.value = false;

    const wrapper = mount(Followers, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
      },
    });

    await wrapper.vm.$nextTick();

    // Should display both follower identifiers
    expect(wrapper.text()).toContain('test-actor-1');
    expect(wrapper.text()).toContain('test-actor-2');
  });

  it('should show loading state while fetching followers', () => {
    const feedStore = useFeedStore();
    mockIsLoading.value = true;
    feedStore.followers = [];

    const wrapper = mount(Followers, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
      },
    });

    // Should show loading message
    expect(wrapper.text()).toContain('Loading followers');
  });

  describe('removing, blocking and undoing', () => {
    let wrapper: VueWrapper;

    const follower = (id: string): FollowerRelationship => ({
      id,
      calendarActorId: `https://remote.example/${id}`,
      calendarId: 'calendar-1',
    });
    const block = (id: string) => BlockedActor.fromObject({
      id,
      actorUri: `https://remote.example/${id}`,
      actorIdentifier: `${id}@remote.example`,
      calendarId: 'calendar-1',
      createdAt: '2026-12-01T12:00:00.000Z',
    });

    const mountLists = async (followerIds: string[], blockIds: string[], props = {}) => {
      const feedStore = useFeedStore();
      feedStore.setFollowers(followerIds.map(follower));
      feedStore.setBlockedFollowers(blockIds.map(block));
      wrapper = mount(Followers, {
        props,
        attachTo: document.body,
        global: { plugins: [pinia, [I18NextVue, { i18next }]] },
      });
      await flushPromises();
    };

    const removeButton = (id: string) => wrapper.find(`button[aria-label="Remove and block https://remote.example/${id}"]`);
    const undoButton = (id: string) => wrapper.find(`button[aria-label="Undo removing ${id}@remote.example"]`);
    const heading = () => wrapper.find('#removed-followers-heading');
    const dialogButton = (text: string) => wrapper.findAll('dialog button').find((button) => button.text() === text)!;
    const confirm = async (id: string) => {
      await removeButton(id).trigger('click');
      await dialogButton('Remove and block').trigger('click');
      await flushPromises();
    };
    const undo = async (id: string) => {
      await undoButton(id).trigger('click');
      await flushPromises();
    };

    beforeEach(() => {
      // The DOM implementation lacks showModal()/close(); this is enough for
      // the real modal's focus handling to run.
      HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
      HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };

      mockIsLoading.value = false;
      useCalendarStore().selectedCalendarId = 'calendar-1';
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mockToastError.mockReset();
      mockLoadFollowers.mockReset().mockResolvedValue(undefined);
      mockBlockFollower.mockReset().mockImplementation(async (id: string) => {
        useFeedStore().removeFollower(id);
        useFeedStore().addBlockedFollower(block(id));
      });
      mockUnblockFollower.mockReset().mockImplementation(async (id: string) => {
        useFeedStore().removeBlockedFollower(id);
      });
    });

    afterEach(() => {
      wrapper.unmount();
      vi.restoreAllMocks();
    });

    it('asks for confirmation, naming the follower, before blocking', async () => {
      await mountLists(['one', 'two'], []);

      await removeButton('one').trigger('click');

      expect(wrapper.find('dialog').text()).toContain('https://remote.example/one will be told');
      expect(mockBlockFollower).not.toHaveBeenCalled();
    });

    it('moves a confirmed follower to the removed list and reloads the followers', async () => {
      await mountLists(['one', 'two'], []);

      await confirm('one');

      expect(mockBlockFollower).toHaveBeenCalledExactlyOnceWith('one');
      expect(mockLoadFollowers).toHaveBeenCalledOnce();
      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(removeButton('one').exists()).toBe(false);
      expect(undoButton('one').exists()).toBe(true);
    });

    it('changes nothing on cancel and returns focus to the triggering button', async () => {
      await mountLists(['one', 'two'], []);

      await removeButton('two').trigger('click');
      await dialogButton('Cancel').trigger('click');
      await flushPromises();

      expect(mockBlockFollower).not.toHaveBeenCalled();
      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(document.activeElement).toBe(removeButton('two').element);
    });

    it('focuses the next follower after confirm', async () => {
      await mountLists(['one', 'two', 'three'], []);
      await confirm('two');
      expect(document.activeElement).toBe(removeButton('three').element);
    });

    it('focuses a remaining follower when the last row is removed', async () => {
      await mountLists(['one', 'two'], []);
      await confirm('two');
      expect(document.activeElement).toBe(removeButton('one').element);
    });

    it('skips a duplicate row that the reload drops when choosing the focus target', async () => {
      await mountLists(['one', 'one-again', 'two'], []);
      mockLoadFollowers.mockImplementation(async () => useFeedStore().setFollowers([follower('two')]));

      await confirm('one');

      expect(document.activeElement).toBe(removeButton('two').element);
    });

    it('focuses the removed list heading when no follower is left', async () => {
      await mountLists(['one'], []);
      await confirm('one');
      expect(document.activeElement).toBe(heading().element);
    });

    it('undoes a block without adding a follower, and focuses the next Undo', async () => {
      await mountLists(['one'], ['gone-1', 'gone-2']);

      await undo('gone-1');

      expect(mockUnblockFollower).toHaveBeenCalledExactlyOnceWith('gone-1');
      expect(undoButton('gone-1').exists()).toBe(false);
      expect(useFeedStore().followers.map(({ id }) => id)).toEqual(['one']);
      expect(document.activeElement).toBe(undoButton('gone-2').element);
    });

    it('focuses the removed list heading after the last Undo', async () => {
      await mountLists([], ['gone-1']);
      await undo('gone-1');
      expect(document.activeElement).toBe(heading().element);
    });

    it('shows the removed list when there are no followers', async () => {
      await mountLists([], ['gone-1']);
      expect(wrapper.text()).toContain('You have no followers');
      expect(wrapper.text()).toContain('gone-1@remote.example');
      expect(wrapper.text()).toMatch(/Removed on (Nov 30|Dec 1|Dec 2), 2026/);
    });

    it('shows the removed list\'s own empty text when nothing is blocked', async () => {
      await mountLists([], []);
      expect(heading().text()).toBe('Removed followers');
      expect(wrapper.text()).toContain('You have not removed any followers');
    });

    it.each([
      ['a failure', new Error('nope'), 'Could not remove and block this follower'],
      ['a rate limit', new RateLimitError(), 'Too many requests. Please try again later.'],
    ])('reports %s to block, keeping the row and its focus', async (_name, error, message) => {
      await mountLists(['one'], []);
      mockBlockFollower.mockRejectedValue(error);

      await confirm('one');

      expect(mockToastError).toHaveBeenCalledExactlyOnceWith(message);
      expect(mockLoadFollowers).not.toHaveBeenCalled();
      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(document.activeElement).toBe(removeButton('one').element);
    });

    it.each([
      ['a failure', new Error('nope'), 'Could not undo this removal'],
      ['a rate limit', new RateLimitError(), 'Too many requests. Please try again later.'],
    ])('reports %s to undo, keeping the row', async (_name, error, message) => {
      await mountLists([], ['gone-1']);
      mockUnblockFollower.mockRejectedValue(error);

      await undo('gone-1');

      expect(mockToastError).toHaveBeenCalledExactlyOnceWith(message);
      expect(undoButton('gone-1').attributes('disabled')).toBeUndefined();
    });

    it('reports a failed reload as a load failure, not as a failed block', async () => {
      await mountLists(['one'], []);
      mockLoadFollowers.mockRejectedValue(new Error('nope'));

      await confirm('one');

      expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Failed to load feed data');
      expect(undoButton('one').exists()).toBe(true);
    });

    it('disables confirm and Undo while a request runs', async () => {
      await mountLists(['one'], ['gone-1']);
      let finish = () => {};
      mockBlockFollower.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));

      await confirm('one');

      expect(dialogButton('Remove and block').attributes('disabled')).toBeDefined();
      expect(undoButton('gone-1').attributes('disabled')).toBeDefined();
      finish();
      await flushPromises();
      expect(undoButton('gone-1').attributes('disabled')).toBeUndefined();
    });

    it('disables block and Undo while the page loads the lists', async () => {
      await mountLists(['one'], ['gone-1'], { listsLoading: true });
      expect(removeButton('one').attributes('disabled')).toBeDefined();
      expect(undoButton('gone-1').attributes('disabled')).toBeDefined();
    });

    it('closes the confirmation when the calendar changes', async () => {
      await mountLists(['one'], []);
      await removeButton('one').trigger('click');

      useCalendarStore().selectedCalendarId = 'calendar-2';
      await flushPromises();

      expect(wrapper.find('dialog').exists()).toBe(false);
    });
  });
});
