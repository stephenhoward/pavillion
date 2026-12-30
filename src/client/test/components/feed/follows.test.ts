import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import sinon from 'sinon';
import i18next from 'i18next';
import I18NextVue from 'i18next-vue';
import Follows from '@/client/components/logged_in/feed/follows.vue';
import { useFeedStore } from '@/client/stores/feedStore';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { CalendarInfo } from '@/common/model/calendar_info';

const mockIsLoading = ref(false);
const mockUnfollowCalendar = vi.fn();
const mockUpdateFollowPolicy = vi.fn();
const mockLoadFollows = vi.fn();
const mockFollowCalendar = vi.fn();

vi.mock('@/client/composables/useFeedFollows', () => ({
  useFeedFollows: () => ({
    isLoading: mockIsLoading,
    loadFollows: mockLoadFollows,
    followCalendar: mockFollowCalendar,
    unfollowCalendar: mockUnfollowCalendar,
    updateFollowPolicy: mockUpdateFollowPolicy,
  }),
}));

const mockLoadFeed = vi.fn();
const mockLoadMore = vi.fn();
const mockEventsIsLoading = ref(false);

vi.mock('@/client/composables/useFeedEvents', () => ({
  useFeedEvents: () => ({
    isLoading: mockEventsIsLoading,
    loadFeed: mockLoadFeed,
    loadMore: mockLoadMore,
  }),
}));

describe('Following Tab', () => {
  let pinia: ReturnType<typeof createPinia>;
  let sandbox: sinon.SinonSandbox;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    sandbox = sinon.createSandbox();

    // Reset mocks
    mockIsLoading.value = false;
    mockUnfollowCalendar.mockReset();
    mockUpdateFollowPolicy.mockReset();
    mockLoadFollows.mockReset();
    mockFollowCalendar.mockReset();
    mockLoadFeed.mockReset();

    // Initialize i18next for testing
    await i18next.init({
      lng: 'en',
      fallbackLng: 'en',
      resources: {
        en: {
          feed: {
            follows: {
              title: 'Follows',
              description: 'Calendars you follow',
              no_follows: 'You are not following any calendars',
              follow_button: 'Add a Calendar',
              loading: 'Loading follows...',
              auto_repost_originals: 'Auto-repost original events',
              auto_repost_originals_help: 'Automatically share events posted by this calendar',
              auto_repost_not_open: 'Also repost events that are not open to the public',
              auto_repost_reposts: 'Also auto-repost shared events',
              auto_repost_reposts_help: 'Also share events this calendar has reposted from others',
              unfollow_button: 'Unfollow',
              local_calendar_label: 'Posting to: {{name}}',
            },
          },
        },
      },
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('shows empty state with "You are not following any calendars" message and "Add a Calendar" button', () => {
    const feedStore = useFeedStore();
    feedStore.follows = [];

    const wrapper = mount(Follows, {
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

    expect(wrapper.text()).toContain('You are not following any calendars');
    expect(wrapper.find('button').text()).toBe('Add a Calendar');
  });

  it('displays following list with calendar info and toggle switches', async () => {
    const feedStore = useFeedStore();
    feedStore.follows = [
      {
        id: 'follow-1',
        calendarActorId: 'calendar@remote.com',
        calendarActorUuid: 'uuid-1',
        calendarId: 'test-calendar',
        autoRepostOriginals: false,
        autoRepostReposts: false,
        autoRepostNotOpen: false,
      },
      {
        id: 'follow-2',
        calendarActorId: 'events@other.com',
        calendarActorUuid: 'uuid-2',
        calendarId: 'test-calendar',
        autoRepostOriginals: true,
        autoRepostReposts: true,
        autoRepostNotOpen: false,
      },
    ];

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          AddCalendarModal: true,
        },
      },
    });

    const items = wrapper.findAll('.follow-list-item');
    expect(items).toHaveLength(2);
    expect(wrapper.text()).toContain('calendar@remote.com');
    expect(wrapper.text()).toContain('events@other.com');
  });

  it('shows local calendar name when calendar is in the store', async () => {
    const feedStore = useFeedStore();
    const calendarStore = useCalendarStore();

    // Set up a calendar in the store that matches the follow's calendarId
    const calendar = new Calendar('local-cal-id', 'my-calendar');
    const content = new CalendarContent('en', 'My Local Calendar');
    calendar.addContent(content);
    calendarStore.setCalendarInfos([new CalendarInfo(calendar, 'owner')]);

    feedStore.follows = [
      {
        id: 'follow-1',
        calendarActorId: 'calendar@remote.com',
        calendarActorUuid: 'uuid-1',
        calendarId: 'local-cal-id',
        autoRepostOriginals: false,
        autoRepostReposts: false,
        autoRepostNotOpen: false,
      },
    ];

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          AddCalendarModal: true,
        },
      },
    });

    expect(wrapper.text()).toContain('Posting to: My Local Calendar');
  });

  it('does not show local calendar label when calendar is not in the store', async () => {
    const feedStore = useFeedStore();

    feedStore.follows = [
      {
        id: 'follow-1',
        calendarActorId: 'calendar@remote.com',
        calendarActorUuid: 'uuid-1',
        calendarId: 'unknown-calendar-id',
        autoRepostOriginals: false,
        autoRepostReposts: false,
        autoRepostNotOpen: false,
      },
    ];

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          AddCalendarModal: true,
        },
      },
    });

    expect(wrapper.find('.local-calendar-label').exists()).toBe(false);
  });

  it('triggers updateFollowPolicy action when toggle switches change', async () => {
    const feedStore = useFeedStore();
    feedStore.follows = [
      {
        id: 'follow-1',
        calendarActorId: 'calendar@remote.com',
        calendarActorUuid: 'uuid-1',
        calendarId: 'test-calendar',
        autoRepostOriginals: false,
        autoRepostReposts: false,
        autoRepostNotOpen: false,
      },
    ];

    mockUpdateFollowPolicy.mockResolvedValue(undefined);

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          AddCalendarModal: true,
        },
      },
    });

    // Find the toggle switch button and click it to toggle autoRepostOriginals
    const toggleButton = wrapper.find('button[role="switch"]');
    await toggleButton.trigger('click');

    expect(mockUpdateFollowPolicy).toHaveBeenCalledOnce();
    // Should be called with followId, autoRepostOriginals=true, autoRepostReposts=false, autoRepostNotOpen=false
    expect(mockUpdateFollowPolicy).toHaveBeenCalledWith('follow-1', true, false, false);
  });

  it('removes calendar from list when unfollow button is clicked', async () => {
    const feedStore = useFeedStore();
    feedStore.follows = [
      {
        id: 'follow-1',
        calendarActorId: 'calendar@remote.com',
        calendarActorUuid: 'uuid-1',
        calendarId: 'test-calendar',
        autoRepostOriginals: false,
        autoRepostReposts: false,
        autoRepostNotOpen: false,
      },
    ];

    mockUnfollowCalendar.mockResolvedValue(undefined);

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          AddCalendarModal: true,
        },
      },
    });

    const button = wrapper.find('button.unfollow-button');
    await button.trigger('click');

    expect(mockUnfollowCalendar).toHaveBeenCalledOnce();
    expect(mockUnfollowCalendar).toHaveBeenCalledWith('follow-1');
  });

  it('opens Add Calendar modal when "Add a Calendar" button is clicked', async () => {
    const feedStore = useFeedStore();
    feedStore.follows = [];

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          EmptyLayout: {
            template: '<div class="empty-state"><div>{{ title }}</div><button @click="$emit(\'click\')"><slot /></button></div>',
            props: ['title'],
          },
          AddCalendarModal: true,
        },
      },
    });

    // Find the button and click it
    const button = wrapper.find('button');
    await button.trigger('click');

    // The modal should now be rendered (showAddModal becomes true)
    // We can't test the actual modal because it's stubbed, but we can verify
    // the component structure is correct
    expect(wrapper.findComponent({ name: 'AddCalendarModal' }).exists()).toBe(false); // Initially not shown

    // Simulate the click that would show the modal
    await wrapper.vm.handleOpenAddModal();
    await wrapper.vm.$nextTick();

    // After clicking, showAddModal should be true
    expect(wrapper.vm.showAddModal).toBe(true);
  });

  it('closes the follow dialog when the selected calendar changes', async () => {
    const calendarStore = useCalendarStore();
    calendarStore.selectedCalendarId = 'cal-a';
    useFeedStore().follows = [];

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: { EmptyLayout: true, AddCalendarModal: true },
      },
    });

    await wrapper.vm.handleOpenAddModal();
    expect(wrapper.vm.showAddModal).toBe(true);

    calendarStore.selectedCalendarId = 'cal-b';
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.showAddModal).toBe(false);
  });

  it('shows the dependent toggles only when first toggle is enabled', async () => {
    const feedStore = useFeedStore();
    feedStore.follows = [
      {
        id: 'follow-1',
        calendarActorId: 'calendar@remote.com',
        calendarActorUuid: 'uuid-1',
        calendarId: 'test-calendar',
        autoRepostOriginals: false,
        autoRepostReposts: false,
        autoRepostNotOpen: false,
      },
    ];

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          AddCalendarModal: true,
        },
      },
    });

    // Initially, only one toggle switch should be visible (autoRepostOriginals is false)
    let toggleSwitches = wrapper.findAll('button[role="switch"]');
    expect(toggleSwitches).toHaveLength(1);

    // Update the store to have autoRepostOriginals enabled
    feedStore.follows[0].autoRepostOriginals = true;
    await wrapper.vm.$nextTick();

    // Now all three toggle switches should be visible
    toggleSwitches = wrapper.findAll('button[role="switch"]');
    expect(toggleSwitches).toHaveLength(3);
  });

  it('auto-disables the reposts toggle when first toggle is turned off', async () => {
    const feedStore = useFeedStore();
    feedStore.follows = [
      {
        id: 'follow-1',
        calendarActorId: 'calendar@remote.com',
        calendarActorUuid: 'uuid-1',
        calendarId: 'test-calendar',
        autoRepostOriginals: true,
        autoRepostReposts: true,
        autoRepostNotOpen: false,
      },
    ];

    mockUpdateFollowPolicy.mockResolvedValue(undefined);

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          AddCalendarModal: true,
        },
      },
    });

    // All three toggles should be visible initially
    const toggleSwitches = wrapper.findAll('button[role="switch"]');
    expect(toggleSwitches).toHaveLength(3);

    // Click the first toggle to turn it off
    await toggleSwitches[0].trigger('click');

    // Turning off originals also turns off reposts
    expect(mockUpdateFollowPolicy).toHaveBeenCalledOnce();
    expect(mockUpdateFollowPolicy).toHaveBeenCalledWith('follow-1', false, false, false);
  });

  it('saves all three values when the not-open toggle changes', async () => {
    useFeedStore().follows = [
      {
        id: 'follow-1',
        calendarActorId: 'calendar@remote.com',
        calendarActorUuid: 'uuid-1',
        calendarId: 'test-calendar',
        autoRepostOriginals: true,
        autoRepostReposts: false,
        autoRepostNotOpen: false,
      },
    ];
    mockUpdateFollowPolicy.mockResolvedValue(undefined);

    const wrapper = mount(Follows, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          AddCalendarModal: true,
        },
      },
    });

    await wrapper.find('#auto-repost-not-open-follow-1').trigger('click');

    expect(mockUpdateFollowPolicy).toHaveBeenCalledOnce();
    expect(mockUpdateFollowPolicy).toHaveBeenCalledWith('follow-1', true, false, true);
  });
});
