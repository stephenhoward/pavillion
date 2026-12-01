import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import sinon from 'sinon';
import i18next from 'i18next';
import I18NextVue from 'i18next-vue';
import AddCalendarModal from '@/client/components/logged_in/feed/add_calendar_modal.vue';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { Calendar } from '@/common/model/calendar';
import { CalendarInfo } from '@/common/model/calendar_info';
import FeedService from '@/client/service/feed';

const mockFollowCalendar = vi.fn();

vi.mock('@/client/composables/useFeedFollows', () => ({
  useFeedFollows: () => ({
    isLoading: { value: false },
    loadFollows: vi.fn(),
    followCalendar: mockFollowCalendar,
    unfollowCalendar: vi.fn(),
    updateFollowPolicy: vi.fn(),
  }),
}));

const i18nResources = {
  en: {
    feed: {
      add_calendar_modal: {
        title: 'Add a Calendar',
        mapping_step_title: 'Set up category mappings (optional)',
        mapping_step_description: 'Map categories from this calendar to your own for automatic categorization of reposted events.',
        identifier_label: 'Calendar Identifier',
        identifier_placeholder: 'calendar@domain.com',
        identifier_help: 'Enter the ActivityPub identifier of the calendar you want to follow',
        looking_up: 'Looking up calendar...',
        lookup_error: 'Could not find calendar. Please check the identifier and try again.',
        self_follow_error: 'A calendar cannot follow itself.',
        follow_error: 'Failed to follow calendar. Please try again.',
        preview_title: 'Calendar Preview',
        preview_name: 'Name',
        preview_description: 'Description',
        preview_domain: 'Domain',
        policy_title: 'Auto-Repost Settings',
        policy_description: 'Choose whether to automatically share events from this calendar',
        auto_repost_originals: 'Auto-repost original events',
        auto_repost_originals_help: 'Automatically share events posted by this calendar',
        auto_repost_reposts: 'Also auto-repost shared events',
        auto_repost_reposts_help: 'Also share events this calendar has reposted from others',
        cancel_button: 'Cancel',
        follow_button: 'Follow',
        following_button: 'Following...',
        mapping_save_button: 'Save mappings',
        mapping_saving_button: 'Saving...',
        mapping_skip_button: 'Skip for now',
      },
      errors: {
        InvalidRemoteCalendarIdentifierError: 'Invalid calendar identifier format.',
        SelfFollowError: 'A calendar cannot follow itself.',
        InsufficientCalendarPermissionsError: "You don't have permission.",
      },
    },
    calendars: {
      category_mapping: {
        no_mapping: 'No mapping',
        no_source_categories: 'Source calendar has no categories',
        dropdown_label: 'Map "{{name}}" to local category',
        group_label: 'Map source categories to local categories',
      },
    },
  },
};

describe('AddCalendarModal — mapping step', () => {
  let pinia: ReturnType<typeof createPinia>;
  let sandbox: sinon.SinonSandbox;
  let getCategoryMappings: sinon.SinonStub;

  beforeEach(async () => {
    pinia = createPinia();
    setActivePinia(pinia);
    sandbox = sinon.createSandbox();
    // A first follow has no saved mappings.
    getCategoryMappings = sandbox.stub(FeedService.prototype, 'getCategoryMappings').resolves([]);

    // Reset mocks
    mockFollowCalendar.mockReset();

    const calendarStore = useCalendarStore();
    const calendar = new Calendar('cal-123', 'test-calendar');
    calendar.addContent({ language: 'en', title: 'Test Calendar' });
    calendarStore.setCalendarInfos([new CalendarInfo(calendar, 'owner')]);
    calendarStore.setSelectedCalendar('cal-123');

    await i18next.init({
      lng: 'en',
      fallbackLng: 'en',
      resources: i18nResources,
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  function mountModal() {
    return mount(AddCalendarModal, {
      global: {
        plugins: [pinia, [I18NextVue, { i18next }]],
        stubs: {
          Modal: {
            template: '<div class="modal"><div class="modal-title">{{ title }}</div><slot /></div>',
            props: ['title'],
          },
          ToggleSwitch: true,
        },
      },
    });
  }

  it('does not show the mapping step initially', () => {
    const wrapper = mountModal();
    expect(wrapper.find('.mapping-step').exists()).toBe(false);
  });

  it('skips mapping step and closes dialog when source calendar has no categories', async () => {
    mockFollowCalendar.mockResolvedValue('actor@remote.com');

    sandbox.stub(FeedService.prototype, 'getSourceCategories').resolves([]);
    sandbox.stub(FeedService.prototype, 'getCalendarCategories').resolves([]);

    const wrapper = mountModal();

    wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
    await wrapper.vm.$nextTick();
    await wrapper.vm.handleFollow();
    await wrapper.vm.$nextTick();

    expect(wrapper.find('.mapping-step').exists()).toBe(false);
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('shows mapping step when source calendar has categories', async () => {
    mockFollowCalendar.mockResolvedValue('actor@remote.com');

    sandbox.stub(FeedService.prototype, 'getSourceCategories').resolves([
      { id: 'src-1', name: 'Music' },
      { id: 'src-2', name: 'Sports' },
    ]);
    sandbox.stub(FeedService.prototype, 'getCalendarCategories').resolves([
      { id: 'loc-1', name: 'Arts' },
    ]);

    const wrapper = mountModal();
    wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
    await wrapper.vm.$nextTick();
    await wrapper.vm.handleFollow();
    await wrapper.vm.$nextTick();

    expect(wrapper.find('.mapping-step').exists()).toBe(true);
    // The modal title should switch to the mapping step title
    expect(wrapper.find('.modal-title').text()).toBe('Set up category mappings (optional)');
  });

  it('shows skip and save buttons during mapping step', async () => {
    mockFollowCalendar.mockResolvedValue('actor@remote.com');

    sandbox.stub(FeedService.prototype, 'getSourceCategories').resolves([
      { id: 'src-1', name: 'Music' },
    ]);
    sandbox.stub(FeedService.prototype, 'getCalendarCategories').resolves([]);

    const wrapper = mountModal();
    wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
    await wrapper.vm.$nextTick();
    await wrapper.vm.handleFollow();
    await wrapper.vm.$nextTick();

    const buttons = wrapper.findAll('button');
    const buttonTexts = buttons.map((b) => b.text());
    expect(buttonTexts).toContain('Skip for now');
    expect(buttonTexts).toContain('Save mappings');
  });

  it('closes dialog when skip button is clicked without calling setCategoryMappings', async () => {
    mockFollowCalendar.mockResolvedValue('actor@remote.com');

    sandbox.stub(FeedService.prototype, 'getSourceCategories').resolves([
      { id: 'src-1', name: 'Music' },
    ]);
    sandbox.stub(FeedService.prototype, 'getCalendarCategories').resolves([]);

    const setCategoryMappingsSpy = sandbox.stub(FeedService.prototype, 'setCategoryMappings').resolves([]);

    const wrapper = mountModal();
    wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
    await wrapper.vm.$nextTick();
    await wrapper.vm.handleFollow();
    await wrapper.vm.$nextTick();

    // Find and click the skip button
    const buttons = wrapper.findAll('button');
    const skipButton = buttons.find((b) => b.text() === 'Skip for now');
    expect(skipButton).toBeTruthy();
    await skipButton!.trigger('click');
    await wrapper.vm.$nextTick();

    expect(setCategoryMappingsSpy.called).toBe(false);
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('saves mappings and closes dialog when save button is clicked', async () => {
    mockFollowCalendar.mockResolvedValue('actor@remote.com');

    sandbox.stub(FeedService.prototype, 'getSourceCategories').resolves([
      { id: 'src-1', name: 'Music' },
    ]);
    sandbox.stub(FeedService.prototype, 'getCalendarCategories').resolves([
      { id: 'loc-1', name: 'Arts' },
    ]);

    const setCategoryMappingsSpy = sandbox.stub(FeedService.prototype, 'setCategoryMappings').resolves([]);

    const wrapper = mountModal();
    wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
    await wrapper.vm.$nextTick();
    await wrapper.vm.handleFollow();
    await wrapper.vm.$nextTick();

    // Find and click the save button
    const buttons = wrapper.findAll('button');
    const saveButton = buttons.find((b) => b.text() === 'Save mappings');
    expect(saveButton).toBeTruthy();
    await saveButton!.trigger('click');
    await wrapper.vm.$nextTick();

    expect(setCategoryMappingsSpy.calledOnce).toBe(true);
    expect(setCategoryMappingsSpy.firstCall.args[0]).toBe('cal-123');
    expect(setCategoryMappingsSpy.firstCall.args[1]).toBe('actor@remote.com');
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  describe('refollowing a calendar with saved mappings', () => {
    const savedMappings = [
      { sourceCategoryId: 'src-1', sourceCategoryName: 'Music', localCategoryId: 'loc-1' },
    ];

    async function followIntoMappingStep() {
      mockFollowCalendar.mockResolvedValue('actor@remote.com');
      sandbox.stub(FeedService.prototype, 'getSourceCategories').resolves([
        { id: 'src-1', name: 'Music' },
        { id: 'src-2', name: 'Sports' },
      ]);
      sandbox.stub(FeedService.prototype, 'getCalendarCategories').resolves([
        { id: 'loc-1', name: 'Arts' },
      ]);
      getCategoryMappings.resolves(savedMappings);

      const wrapper = mountModal();
      wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
      await wrapper.vm.$nextTick();
      await wrapper.vm.handleFollow();
      await wrapper.vm.$nextTick();
      return wrapper;
    }

    it('opens the mapping step with the saved mappings selected', async () => {
      const wrapper = await followIntoMappingStep();

      expect(getCategoryMappings.calledOnceWith('cal-123', 'actor@remote.com')).toBe(true);
      const [musicSelect, sportsSelect] = wrapper.findAll('.mapping-step select');
      expect((musicSelect.element as HTMLSelectElement).value).toBe('loc-1');
      expect((sportsSelect.element as HTMLSelectElement).value).toBe('');
    });

    it('leaves the saved mappings unchanged when the step is saved as shown', async () => {
      const setCategoryMappings = sandbox.stub(FeedService.prototype, 'setCategoryMappings').resolves(savedMappings);
      const wrapper = await followIntoMappingStep();

      const saveButton = wrapper.findAll('button').find((b) => b.text() === 'Save mappings');
      await saveButton!.trigger('click');
      await flushPromises();

      expect(setCategoryMappings.calledOnce).toBe(true);
      expect(setCategoryMappings.firstCall.args[2]).toEqual(savedMappings);
    });
  });

  it('closes dialog when follow returns no calendarActorId', async () => {
    mockFollowCalendar.mockResolvedValue(null);

    const wrapper = mountModal();
    wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
    await wrapper.vm.$nextTick();
    await wrapper.vm.handleFollow();
    await wrapper.vm.$nextTick();

    expect(wrapper.find('.mapping-step').exists()).toBe(false);
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('emits follow-success after successful follow regardless of mapping step', async () => {
    mockFollowCalendar.mockResolvedValue('actor@remote.com');
    sandbox.stub(FeedService.prototype, 'getSourceCategories').resolves([]);
    sandbox.stub(FeedService.prototype, 'getCalendarCategories').resolves([]);

    const wrapper = mountModal();
    wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
    await wrapper.vm.$nextTick();
    await wrapper.vm.handleFollow();
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('follow-success')).toBeTruthy();
  });

  it('falls back to close when getSourceCategories throws an error', async () => {
    mockFollowCalendar.mockResolvedValue('actor@remote.com');
    sandbox.stub(FeedService.prototype, 'getSourceCategories').rejects(new Error('Network error'));
    sandbox.stub(FeedService.prototype, 'getCalendarCategories').resolves([]);

    const wrapper = mountModal();
    wrapper.vm.preview = { name: 'Test', domain: 'remote.com', actorUrl: 'https://remote.com/u/test' };
    await wrapper.vm.$nextTick();
    await wrapper.vm.handleFollow();
    await wrapper.vm.$nextTick();

    expect(wrapper.find('.mapping-step').exists()).toBe(false);
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  describe('identifier validation', () => {
    const cases: [string, boolean, string][] = [
      ['user@example.com', true, 'qualified identifier'],
      ['mycal', true, 'bare urlName'],
      ['MyCAL', true, 'mixed-case bare urlName (server lowercases)'],
      ['my_cal_', true, 'bare urlName with trailing underscore'],
      // Deliberately shape-only: following looks up a calendar that already
      // exists, and one issued before route segments were reserved may
      // legitimately be named `admin`. Mirrors the server's
      // ActivityPubService.normalizeIdentifier; fails if either end is
      // tightened to isClaimableCalendarUrlName.
      ['admin', true, 'bare urlName that is a reserved route segment'],
      ['discover', true, 'another reserved route segment'],
      ['', false, 'empty string'],
      ['ab', false, 'bare urlName too short'],
      ['_leadunderscore', false, 'bare urlName with leading underscore'],
      ['has spaces', false, 'bare urlName with spaces'],
      ['user@domain@extra', false, 'identifier with multiple @'],
    ];

    for (const [input, expected, description] of cases) {
      it(`${expected ? 'accepts' : 'rejects'} ${description}`, async () => {
        const wrapper = mountModal();
        wrapper.vm.identifier = input;
        await wrapper.vm.$nextTick();
        expect(wrapper.vm.isValidIdentifier).toBe(expected);
      });
    }
  });

  describe('Follow waits for the lookup of the identifier on screen', () => {
    type Preview = { name: string; domain: string; actorUrl: string };

    // A lookup on a slow connection: resolves only when the test says so.
    function pendingLookups() {
      const pending = new Map<string, { resolve: (p: Preview) => void; reject: (e: Error) => void }>();
      sandbox.stub(FeedService.prototype, 'lookupRemoteCalendar').callsFake((id: string) =>
        new Promise((resolve, reject) => pending.set(id, { resolve, reject })));
      return pending;
    }

    function previewFor(name: string): Preview {
      return { name, domain: 'remote.com', actorUrl: `https://remote.com/calendars/${name}` };
    }

    async function typeIdentifier(wrapper: ReturnType<typeof mountModal>, value: string) {
      await wrapper.find('input#calendar-identifier').setValue(value);
      vi.advanceTimersByTime(500);
      await flushPromises();
    }

    function followButton(wrapper: ReturnType<typeof mountModal>) {
      return wrapper.findAll('button').find((b) => b.text() === 'Follow')!;
    }

    beforeEach(() => {
      vi.useFakeTimers();
      mockFollowCalendar.mockResolvedValue(null);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps Follow disabled until the lookup returns, then shows the auto-repost switches', async () => {
      const pending = pendingLookups();
      const wrapper = mountModal();

      await typeIdentifier(wrapper, 'river@remote.com');
      expect(followButton(wrapper).attributes('disabled')).toBeDefined();
      await followButton(wrapper).trigger('click');
      expect(mockFollowCalendar).not.toHaveBeenCalled();

      pending.get('river@remote.com')!.resolve(previewFor('river'));
      await flushPromises();

      expect(wrapper.find('#auto-repost-originals').exists()).toBe(true);
      expect(followButton(wrapper).attributes('disabled')).toBeUndefined();
    });

    it('ignores a lookup that returns after the identifier was changed', async () => {
      const pending = pendingLookups();
      const wrapper = mountModal();

      await typeIdentifier(wrapper, 'river@remote.com');
      await typeIdentifier(wrapper, 'river-seed@remote.com');

      // The first identifier's lookup comes back while the second is still running.
      pending.get('river@remote.com')!.resolve(previewFor('river'));
      await flushPromises();

      expect(wrapper.find('.preview-section').exists()).toBe(false);
      expect(wrapper.find('.loading-state').exists()).toBe(true);
      expect(followButton(wrapper).attributes('disabled')).toBeDefined();
      await followButton(wrapper).trigger('click');
      expect(mockFollowCalendar).not.toHaveBeenCalled();

      pending.get('river-seed@remote.com')!.resolve(previewFor('river-seed'));
      await flushPromises();

      expect(wrapper.find('.preview-section').text()).toContain('river-seed');
      await followButton(wrapper).trigger('click');
      expect(mockFollowCalendar).toHaveBeenCalledWith('river-seed@remote.com', false, false);
    });

    it('keeps Follow disabled and shows the error when the lookup fails', async () => {
      const pending = pendingLookups();
      const wrapper = mountModal();

      await typeIdentifier(wrapper, 'river@remote.com');
      pending.get('river@remote.com')!.reject(new Error('Network error'));
      await flushPromises();

      const error = wrapper.find('.error-state');
      expect(error.text()).toBe('Could not find calendar. Please check the identifier and try again.');
      expect(followButton(wrapper).attributes('disabled')).toBeDefined();
      expect(error.attributes('id')).toBeTruthy();
      expect(followButton(wrapper).attributes('aria-describedby')).toBe(error.attributes('id'));
    });

    it('describes the disabled Follow button with the lookup status while the lookup runs', async () => {
      pendingLookups();
      const wrapper = mountModal();

      await typeIdentifier(wrapper, 'river@remote.com');

      const status = wrapper.find('.loading-state');
      expect(status.attributes('role')).toBe('status');
      expect(status.text()).toBe('Looking up calendar...');
      expect(status.attributes('id')).toBeTruthy();
      expect(followButton(wrapper).attributes('aria-describedby')).toBe(status.attributes('id'));
    });
  });
});
