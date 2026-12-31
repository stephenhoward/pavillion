import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises, mount, VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import sinon from 'sinon';
import i18next from 'i18next';
import I18NextVue from 'i18next-vue';
import Followers from '@/client/components/logged_in/feed/followers.vue';
import enFeed from '@/client/locales/en/feed.json';
import frFeed from '@/client/locales/fr/feed.json';
import { FollowRelationshipNotFoundError } from '@/common/exceptions/activitypub';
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
        fr: {
          feed: frFeed,
        },
      },
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('shows the empty state when there are no followers', () => {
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

  it('lists the followers with remote identifiers', async () => {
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

  it('shows the loading state while fetching followers', () => {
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
    const { showModal, close } = HTMLDialogElement.prototype;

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
    const status = () => wrapper.find('[role="status"]');
    /** Makes a mocked request hang; the returned functions settle it. */
    const hold = (mock: typeof mockBlockFollower) => {
      let resolve = () => {};
      let reject: (error: Error) => void = () => {};
      mock.mockReturnValue(new Promise<void>((res, rej) => { resolve = res; reject = rej; }));
      return { resolve, reject };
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
      HTMLDialogElement.prototype.showModal = showModal;
      HTMLDialogElement.prototype.close = close;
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

    it('explains Undo only while the removed list has entries', async () => {
      const help = 'Undo lifts the block. It does not add the follower back.';
      await mountLists([], ['gone-1']);
      expect(wrapper.text()).toContain(help);

      await undo('gone-1');
      expect(wrapper.text()).not.toContain(help);
    });

    it('shows the removed list\'s own empty text when nothing is blocked', async () => {
      await mountLists([], []);
      expect(heading().text()).toBe('Removed followers');
      expect(wrapper.text()).toContain('No removed followers');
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

    describe('blocking a follower that is already gone', () => {
      beforeEach(() => {
        mockBlockFollower.mockRejectedValue(new FollowRelationshipNotFoundError());
      });

      it('reloads the followers, drops the row and moves focus on', async () => {
        await mountLists(['one', 'two'], []);
        mockLoadFollowers.mockImplementation(async () => useFeedStore().setFollowers([follower('two')]));

        await confirm('one');

        expect(mockLoadFollowers).toHaveBeenCalledOnce();
        expect(removeButton('one').exists()).toBe(false);
        expect(wrapper.find('dialog').exists()).toBe(false);
        expect(document.activeElement).toBe(removeButton('two').element);
        expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Could not remove and block this follower');
        expect(status().text()).toBe('');
      });

      it('focuses the removed list heading when no follower is left', async () => {
        await mountLists(['one'], []);
        mockLoadFollowers.mockImplementation(async () => useFeedStore().setFollowers([]));

        await confirm('one');

        expect(document.activeElement).toBe(heading().element);
      });

      it('keeps the row and its focus when the reload fails', async () => {
        await mountLists(['one', 'two'], []);
        mockLoadFollowers.mockRejectedValue(new Error('nope'));

        await confirm('one');

        expect(mockToastError.mock.calls).toEqual([
          ['Failed to load feed data'],
          ['Could not remove and block this follower'],
        ]);
        expect(document.activeElement).toBe(removeButton('one').element);
      });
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

    it('keeps focus on Confirm while the block saves, and ignores a second press', async () => {
      await mountLists(['one'], ['gone-1']);
      const request = hold(mockBlockFollower);
      await removeButton('one').trigger('click');
      const confirmButton = dialogButton('Remove and block');
      (confirmButton.element as HTMLElement).focus();

      await confirmButton.trigger('click');
      await confirmButton.trigger('click');

      expect(mockBlockFollower).toHaveBeenCalledOnce();
      expect(confirmButton.attributes('aria-disabled')).toBe('true');
      expect(confirmButton.attributes('disabled')).toBeUndefined();
      expect(document.activeElement).toBe(confirmButton.element);
      expect(undoButton('gone-1').attributes('disabled')).toBeDefined();

      request.resolve();
      await flushPromises();
      expect(undoButton('gone-1').attributes('disabled')).toBeUndefined();
    });

    it('runs one request while an Undo saves, and keeps focus on its button', async () => {
      await mountLists(['one'], ['gone-1', 'gone-2']);
      const request = hold(mockUnblockFollower);

      await undoButton('gone-1').trigger('click');
      await undoButton('gone-1').trigger('click');
      await undoButton('gone-2').trigger('click');
      await removeButton('one').trigger('click');

      expect(mockUnblockFollower).toHaveBeenCalledExactlyOnceWith('gone-1');
      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(undoButton('gone-1').attributes('aria-disabled')).toBe('true');
      expect(undoButton('gone-1').attributes('disabled')).toBeUndefined();
      expect(undoButton('gone-2').attributes('disabled')).toBeDefined();
      expect(removeButton('one').attributes('disabled')).toBeDefined();
      expect(document.activeElement).toBe(undoButton('gone-1').element);

      request.resolve();
      await flushPromises();
      expect(undoButton('gone-2').attributes('disabled')).toBeUndefined();
    });

    describe('closing the dialog while the block saves', () => {
      const closeMidRequest = async () => {
        const request = hold(mockBlockFollower);
        await confirm('one');
        await wrapper.find('dialog').trigger('keydown', { key: 'Escape' });
        await flushPromises();
        return request;
      };

      it('returns focus to the row, which cannot reopen the dialog', async () => {
        await mountLists(['one', 'two'], []);
        const request = await closeMidRequest();

        expect(wrapper.find('dialog').exists()).toBe(false);
        expect(removeButton('one').attributes('disabled')).toBeUndefined();
        expect(document.activeElement).toBe(removeButton('one').element);

        await removeButton('one').trigger('click');
        expect(wrapper.find('dialog').exists()).toBe(false);

        request.resolve();
        await flushPromises();
      });

      it('still completes the block, and moves focus on', async () => {
        await mountLists(['one', 'two'], []);
        const request = await closeMidRequest();

        useFeedStore().removeFollower('one');
        useFeedStore().addBlockedFollower(block('one'));
        request.resolve();
        await flushPromises();

        expect(mockLoadFollowers).toHaveBeenCalledOnce();
        expect(removeButton('one').exists()).toBe(false);
        expect(undoButton('one').attributes('disabled')).toBeUndefined();
        expect(document.activeElement).toBe(removeButton('two').element);
        expect(status().text()).toContain('https://remote.example/one');
      });

      it('still reports a failure, with focus on the row', async () => {
        await mountLists(['one', 'two'], []);
        const request = await closeMidRequest();

        request.reject(new Error('nope'));
        await flushPromises();

        expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Could not remove and block this follower');
        expect(document.activeElement).toBe(removeButton('one').element);
        expect(removeButton('one').attributes('aria-disabled')).toBeUndefined();
      });
    });

    it('announces a block and an Undo in a status region that is already mounted', async () => {
      await mountLists(['one'], []);
      const region = status().element;
      expect(status().text()).toBe('');

      await confirm('one');
      expect(status().text()).toBe('https://remote.example/one was removed and blocked.');

      await undo('one');
      expect(status().text()).toBe('Your calendar no longer blocks one@remote.example.');
      expect(status().element).toBe(region);
    });

    it('announces nothing when a block fails', async () => {
      await mountLists(['one'], []);
      mockBlockFollower.mockRejectedValue(new Error('nope'));
      await confirm('one');
      expect(status().text()).toBe('');
    });

    it.each([
      ['block', mockBlockFollower, () => confirm('one')],
      ['undo', mockUnblockFollower, () => undo('gone-1')],
    ])('ignores a failed %s once the calendar was switched', async (_name, mock, act) => {
      await mountLists(['one'], ['gone-1']);
      const request = hold(mock);
      await act();

      useCalendarStore().selectedCalendarId = 'calendar-2';
      useFeedStore().setFollowers([follower('other')]);
      useFeedStore().setBlockedFollowers([block('other-gone')]);
      await flushPromises();
      request.reject(new Error('nope'));
      await flushPromises();

      expect(mockToastError).not.toHaveBeenCalled();
      expect(mockLoadFollowers).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body);
      expect(removeButton('other').attributes('disabled')).toBeUndefined();
    });

    it('reports no failed reload once the calendar was switched', async () => {
      await mountLists(['one'], []);
      const reload = hold(mockLoadFollowers);
      await confirm('one');

      useCalendarStore().selectedCalendarId = 'calendar-2';
      reload.reject(new Error('nope'));
      await flushPromises();

      expect(mockToastError).not.toHaveBeenCalled();
      expect(status().text()).toBe('');
    });

    it('leaves focus alone when the user moved it during the request', async () => {
      await mountLists(['one'], ['gone-1', 'gone-2']);
      const request = hold(mockUnblockFollower);
      await undo('gone-1');
      (heading().element as HTMLElement).focus();

      useFeedStore().removeBlockedFollower('gone-1');
      request.resolve();
      await flushPromises();

      expect(undoButton('gone-2').exists()).toBe(true);
      expect(document.activeElement).toBe(heading().element);
    });

    it('keeps the rows on screen while the followers reload', async () => {
      await mountLists(['one'], []);
      mockIsLoading.value = true;
      await nextTick();
      expect(removeButton('one').exists()).toBe(true);
      expect(wrapper.text()).not.toContain('Loading followers');
    });

    it('hides the empty text while the page loads the lists', async () => {
      await mountLists([], [], { listsLoading: true });
      expect(wrapper.text()).not.toContain('No removed followers');
    });

    it('shows the load error, not the empty text, when the removed list failed to load', async () => {
      await mountLists([], [], { removedLoadFailed: true });
      expect(wrapper.text()).toContain('Could not load removed followers');
      expect(wrapper.text()).not.toContain('No removed followers');
    });

    it('renders both lists as lists', async () => {
      await mountLists(['one', 'two'], ['gone-1']);
      const lists = wrapper.findAll('ul[role="list"]');
      expect(lists.map((list) => list.findAll(':scope > li').length)).toEqual([2, 1]);
    });

    it('follows a language change in the removal date', async () => {
      await mountLists([], ['gone-1']);
      await i18next.changeLanguage('fr');
      await flushPromises();
      expect(wrapper.text()).toMatch(/Retiré le (30 nov\.|[12] déc\.) 2026/);
    });

    it('renders markup in a remote name as text', async () => {
      const name = '<img src=x onerror=alert(1)>';
      await mountLists([], []);
      useFeedStore().setFollowers([{ ...follower('one'), calendarActorId: name }]);
      const blocked = block('gone-1');
      blocked.actorIdentifier = name;
      useFeedStore().setBlockedFollowers([blocked]);
      await flushPromises();

      const [remove, undoControl] = wrapper.findAll('li button');
      await remove.trigger('click');

      expect(wrapper.findAll('li bdi').map((bdi) => bdi.text())).toEqual([name, name]);
      expect(remove.attributes('aria-label')).toBe(`Remove and block ${name}`);
      expect(undoControl.attributes('aria-label')).toBe(`Undo removing ${name}`);
      expect(wrapper.find('dialog bdi').text()).toBe(name);
      expect(wrapper.find('img').exists()).toBe(false);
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
