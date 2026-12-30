import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useFeedStore } from '@/client/stores/feedStore';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { Calendar } from '@/common/model/calendar';
import { CalendarInfo } from '@/common/model/calendar_info';
import { BlockedActor } from '@/common/model/follow';

const blockedActor = (id: string): BlockedActor => new BlockedActor(
  id,
  `https://remote.example/calendars/${id}`,
  `${id}@remote.example`,
  'cal-1',
  new Date('2026-12-01T12:00:00Z'),
);

describe('FeedStore', () => {
  let feedStore: ReturnType<typeof useFeedStore>;
  let calendarStore: ReturnType<typeof useCalendarStore>;

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    feedStore = useFeedStore();
    calendarStore = useCalendarStore();

    // Setup calendars in calendar store
    const calendar1 = new Calendar('cal-1', 'calendar-one');
    calendar1.addContent({ language: 'en', title: 'Calendar One' });
    const calendar2 = new Calendar('cal-2', 'calendar-two');
    calendar2.addContent({ language: 'en', title: 'Calendar Two' });

    calendarStore.setCalendarInfos([new CalendarInfo(calendar1, 'owner'), new CalendarInfo(calendar2, 'owner')]);
  });

  describe('selectedCalendarId selection and persistence', () => {
    it('should delegate selectedCalendarId to calendarStore', () => {
      expect(feedStore.selectedCalendarId).toBeNull();

      calendarStore.setSelectedCalendar('cal-1');

      expect(feedStore.selectedCalendarId).toBe('cal-1');
    });

    it('should not call calendarStore.setSelectedCalendar', () => {
      const spy = vi.spyOn(calendarStore, 'setSelectedCalendar');

      feedStore.setSelectedCalendar('cal-1');

      expect(spy).not.toHaveBeenCalled();
    });

    it('should call clearFeedData when setSelectedCalendar is called', () => {
      const spy = vi.spyOn(feedStore, 'clearFeedData');

      feedStore.setSelectedCalendar('cal-2');

      expect(spy).toHaveBeenCalled();
    });

    it('should clear cached data when setSelectedCalendar is called', () => {
      feedStore.follows = [
        { id: 'follow-1', calendarActorId: 'remote@example.com', calendarActorUuid: '', calendarId: 'cal-1', autoRepostOriginals: false, autoRepostReposts: false, autoRepostNotOpen: false },
      ];
      feedStore.events = [
        { id: 'event-1', title: 'Test Event', repostStatus: 'none' },
      ];
      feedStore.eventsPage = 2;

      feedStore.setSelectedCalendar('cal-2');

      expect(feedStore.follows).toEqual([]);
      expect(feedStore.events).toEqual([]);
      expect(feedStore.eventsPage).toBe(0);
    });
  });

  describe('clearFeedData action', () => {
    it('should clear all feed state when data is populated', () => {
      feedStore.follows = [
        { id: 'follow-1', calendarActorId: 'remote@example.com', calendarActorUuid: '', calendarId: 'cal-1', autoRepostOriginals: true, autoRepostReposts: false, autoRepostNotOpen: false },
        { id: 'follow-2', calendarActorId: 'remote2@example.com', calendarActorUuid: '', calendarId: 'cal-1', autoRepostOriginals: false, autoRepostReposts: true, autoRepostNotOpen: false },
      ];
      feedStore.followers = [
        { id: 'follower-1', calendarActorId: 'follower1@example.com' },
        { id: 'follower-2', calendarActorId: 'follower2@example.com' },
      ];
      feedStore.blockedFollowers = [blockedActor('block-1')];
      feedStore.events = [
        { id: 'event-1', title: 'Event 1', repostStatus: 'none' },
        { id: 'event-2', title: 'Event 2', repostStatus: 'manual' },
      ];
      feedStore.eventsPage = 3;
      feedStore.eventsHasMore = true;

      feedStore.clearFeedData();

      expect(feedStore.follows).toEqual([]);
      expect(feedStore.followers).toEqual([]);
      expect(feedStore.blockedFollowers).toEqual([]);
      expect(feedStore.events).toEqual([]);
      expect(feedStore.eventsPage).toBe(0);
      expect(feedStore.eventsHasMore).toBe(false);
    });

    it('should be idempotent when state is already empty', () => {
      expect(feedStore.follows).toEqual([]);
      expect(feedStore.followers).toEqual([]);
      expect(feedStore.events).toEqual([]);
      expect(feedStore.eventsPage).toBe(0);
      expect(feedStore.eventsHasMore).toBe(false);

      feedStore.clearFeedData();

      expect(feedStore.follows).toEqual([]);
      expect(feedStore.followers).toEqual([]);
      expect(feedStore.events).toEqual([]);
      expect(feedStore.eventsPage).toBe(0);
      expect(feedStore.eventsHasMore).toBe(false);
    });
  });

  describe('mutation actions', () => {
    it('should set follows via setFollows', () => {
      const follows = [
        { id: 'follow-1', calendarActorId: 'remote1@example.com', calendarActorUuid: 'uuid-1', calendarId: 'cal-1', autoRepostOriginals: false, autoRepostReposts: false, autoRepostNotOpen: false },
        { id: 'follow-2', calendarActorId: 'remote2@example.com', calendarActorUuid: 'uuid-2', calendarId: 'cal-1', autoRepostOriginals: true, autoRepostReposts: true, autoRepostNotOpen: false },
      ];

      feedStore.setFollows(follows);

      expect(feedStore.follows).toEqual(follows);
      expect(feedStore.follows).toHaveLength(2);
    });

    it('should set followers via setFollowers', () => {
      const followers = [
        { id: 'follower-1', calendarActorId: 'follower1@example.com', calendarId: 'cal-1' },
        { id: 'follower-2', calendarActorId: 'follower2@example.com', calendarId: 'cal-1' },
      ];

      feedStore.setFollowers(followers);

      expect(feedStore.followers).toEqual(followers);
      expect(feedStore.followers).toHaveLength(2);
    });

    it('should remove only the named follower via removeFollower', () => {
      feedStore.setFollowers([
        { id: 'follower-1', calendarActorId: 'follower1@example.com', calendarId: 'cal-1' },
        { id: 'follower-2', calendarActorId: 'follower2@example.com', calendarId: 'cal-1' },
      ]);

      feedStore.removeFollower('follower-1');

      expect(feedStore.followers.map((f) => f.id)).toEqual(['follower-2']);
    });

    it('should put a new block first via addBlockedFollower', () => {
      feedStore.setBlockedFollowers([blockedActor('block-1')]);

      feedStore.addBlockedFollower(blockedActor('block-2'));

      expect(feedStore.blockedFollowers.map((b) => b.id)).toEqual(['block-2', 'block-1']);
    });

    it('should not duplicate a block already listed via addBlockedFollower', () => {
      feedStore.setBlockedFollowers([blockedActor('block-1'), blockedActor('block-2')]);

      feedStore.addBlockedFollower(blockedActor('block-2'));

      expect(feedStore.blockedFollowers.map((b) => b.id)).toEqual(['block-1', 'block-2']);
    });

    it('should remove only the named block via removeBlockedFollower', () => {
      feedStore.setBlockedFollowers([blockedActor('block-1'), blockedActor('block-2')]);

      feedStore.removeBlockedFollower('block-1');

      expect(feedStore.blockedFollowers.map((b) => b.id)).toEqual(['block-2']);
    });

    it('should set events via setEvents and reset page to 0', () => {
      feedStore.eventsPage = 3;
      const events = [
        { id: 'event-1', title: 'Event 1', repostStatus: 'none' },
        { id: 'event-2', title: 'Event 2', repostStatus: 'auto' },
      ];

      feedStore.setEvents(events);

      expect(feedStore.events).toEqual(events);
      expect(feedStore.events).toHaveLength(2);
      expect(feedStore.eventsPage).toBe(0);
    });

    it('should append events via appendEvents and update page', () => {
      feedStore.events = [{ id: 'event-1', title: 'Event 1', repostStatus: 'none' }];
      feedStore.eventsPage = 0;

      const newEvents = [
        { id: 'event-2', title: 'Event 2', repostStatus: 'none' },
        { id: 'event-3', title: 'Event 3', repostStatus: 'manual' },
      ];

      feedStore.appendEvents(newEvents, 1);

      expect(feedStore.events).toHaveLength(3);
      expect(feedStore.events[0].id).toBe('event-1');
      expect(feedStore.events[1].id).toBe('event-2');
      expect(feedStore.events[2].id).toBe('event-3');
      expect(feedStore.eventsPage).toBe(1);
    });

    it('should set eventsHasMore via setEventsHasMore', () => {
      expect(feedStore.eventsHasMore).toBe(false);

      feedStore.setEventsHasMore(true);

      expect(feedStore.eventsHasMore).toBe(true);

      feedStore.setEventsHasMore(false);

      expect(feedStore.eventsHasMore).toBe(false);
    });
  });
});
