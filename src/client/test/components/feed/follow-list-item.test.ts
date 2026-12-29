import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia, Pinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { mountComponent } from '@/client/test/lib/vue';
import FollowListItem from '@/client/components/logged_in/feed/follow_list_item.vue';
import ToggleSwitch from '@/client/components/common/toggle_switch.vue';
import { type FollowRelationship } from '@/client/service/feed';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { Calendar } from '@/common/model/calendar';
import { CalendarInfo } from '@/common/model/calendar_info';

const follow = {
  id: 'follow-1',
  calendarActorId: 'events@remote.example',
  calendarActorUuid: 'actor-uuid-1',
  calendarId: 'cal-123',
  autoRepostOriginals: false,
  autoRepostReposts: false,
  autoRepostNotOpen: false,
};

describe('FollowListItem category-mappings link', () => {
  let pinia: Pinia;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  function mountItem() {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: {} },
        { path: '/feed/:calendar/following/:actorId/category-mappings', component: {}, name: 'calendar_category_mappings' },
      ],
    });
    return mountComponent(FollowListItem, router, { pinia, props: { follow } });
  }

  it('links to the mappings page under the receiving calendar\'s feed', () => {
    useCalendarStore().setCalendarInfos([new CalendarInfo(new Calendar('cal-123', 'cal-name'), 'owner')]);

    const link = mountItem().find('a.mappings-link');

    expect(link.attributes('href')).toBe('/feed/cal-name/following/actor-uuid-1/category-mappings');
  });

  it('omits the link when the receiving calendar is not in the store', () => {
    const link = mountItem().find('a.mappings-link');

    expect(link.exists()).toBe(false);
  });
});

describe('FollowListItem policy switches', () => {
  let pinia: Pinia;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  function mountWith(policy: Partial<FollowRelationship>) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: {} }],
    });
    return mountComponent(FollowListItem, router, { pinia, props: { follow: { ...follow, ...policy } } });
  }

  it('places the not-open switch between the originals and reposts switches', () => {
    const switches = mountWith({ autoRepostOriginals: true }).findAll('button[role="switch"]');

    expect(switches.map((s) => s.attributes('id'))).toEqual([
      'auto-repost-originals-follow-1',
      'auto-repost-not-open-follow-1',
      'auto-repost-reposts-follow-1',
    ]);
  });

  it('labels the not-open switch and gives it no help text', () => {
    const toggle = mountWith({ autoRepostOriginals: true })
      .findAllComponents(ToggleSwitch)
      .find((c) => c.props('id') === 'auto-repost-not-open-follow-1');

    expect(toggle?.props('label')).toBe('Also repost events that are not open to the public');
    expect(toggle?.props('helpText')).toBeFalsy();
  });

  it.each([true, false])('shows the stored not-open value (%s)', (stored) => {
    const toggle = mountWith({ autoRepostOriginals: true, autoRepostNotOpen: stored })
      .find('#auto-repost-not-open-follow-1');

    expect(toggle.attributes('aria-checked')).toBe(String(stored));
  });

  it('hides the not-open switch while originals is off, whatever is stored', () => {
    const wrapper = mountWith({ autoRepostOriginals: false, autoRepostNotOpen: true });

    expect(wrapper.find('#auto-repost-not-open-follow-1').exists()).toBe(false);
  });

  // Emitted values: follow id, originals, reposts, not open
  it.each([
    {
      name: 'the not-open switch changes only its own value',
      policy: { autoRepostOriginals: true, autoRepostReposts: true, autoRepostNotOpen: false },
      click: 'auto-repost-not-open',
      expected: ['follow-1', true, true, true],
    },
    {
      name: 'the reposts switch keeps the not-open value',
      policy: { autoRepostOriginals: true, autoRepostReposts: false, autoRepostNotOpen: true },
      click: 'auto-repost-reposts',
      expected: ['follow-1', true, true, true],
    },
    {
      name: 'turning the not-open switch off changes only its own value',
      policy: { autoRepostOriginals: true, autoRepostReposts: false, autoRepostNotOpen: true },
      click: 'auto-repost-not-open',
      expected: ['follow-1', true, false, false],
    },
    {
      name: 'turning reposts on leaves the not-open switch off',
      policy: { autoRepostOriginals: true, autoRepostReposts: false, autoRepostNotOpen: false },
      click: 'auto-repost-reposts',
      expected: ['follow-1', true, true, false],
    },
    {
      name: 'turning originals off keeps the not-open value',
      policy: { autoRepostOriginals: true, autoRepostReposts: true, autoRepostNotOpen: true },
      click: 'auto-repost-originals',
      expected: ['follow-1', false, false, true],
    },
    {
      name: 'turning originals on keeps the not-open value',
      policy: { autoRepostOriginals: false, autoRepostReposts: false, autoRepostNotOpen: true },
      click: 'auto-repost-originals',
      expected: ['follow-1', true, false, true],
    },
  ])('$name', async ({ policy, click, expected }) => {
    const wrapper = mountWith(policy);

    await wrapper.find(`#${click}-follow-1`).trigger('click');

    expect(wrapper.findComponent(FollowListItem).emitted('policy-change')).toEqual([expected]);
  });
});
