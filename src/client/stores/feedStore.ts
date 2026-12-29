import { defineStore } from 'pinia';
import { useCalendarStore } from './calendarStore';
import type { BlockedActor } from '@/common/model/follow';
import type {
  FollowRelationship,
  FollowerRelationship,
  FeedEvent,
} from '@/client/service/feed';

/**
 * State interface for the feed store
 */
interface FeedState {
  follows: FollowRelationship[];
  followers: FollowerRelationship[];
  blockedFollowers: BlockedActor[];
  events: FeedEvent[];
  eventsPage: number;
  eventsHasMore: boolean;
}

/**
 * Pinia store for feed data cache.
 * Contains only data state and simple mutation actions.
 * API calls and loading state are managed by composables and FeedService.
 *
 * Feed reads and writes target the calendar store's selection, not a route
 * param. That is sound because the route guard and feed/root.vue keep the
 * selection equal to the `:calendar` in the URL, and FeedService drops any
 * response for a calendar that is no longer selected.
 */
export const useFeedStore = defineStore('feed', {
  state: (): FeedState => {
    return {
      follows: [],
      followers: [],
      blockedFollowers: [],
      events: [],
      eventsPage: 0,
      eventsHasMore: false,
    };
  },

  getters: {
    /**
     * Get the currently selected calendar ID from the calendar store
     */
    selectedCalendarId(): string | null {
      const calendarStore = useCalendarStore();
      return calendarStore.selectedCalendarId;
    },

  },

  actions: {
    /**
     * Clear all cached feed data, resetting follows, followers, blocked
     * followers, events, and pagination state to their initial values.
     */
    clearFeedData() {
      this.follows = [];
      this.followers = [];
      this.blockedFollowers = [];
      this.events = [];
      this.eventsPage = 0;
      this.eventsHasMore = false;
    },

    /**
     * Clear cached feed data when the selected calendar changes.
     * Does not mutate the calendar store; calendar selection is
     * handled by the calendar store directly.
     *
     * @param _calendarId - The ID of the calendar being selected (unused, retained for caller compatibility)
     */
    setSelectedCalendar(_calendarId: string) {
      this.clearFeedData();
    },

    /**
     * Replace the follows list.
     */
    setFollows(follows: FollowRelationship[]) {
      this.follows = follows;
    },

    /**
     * Replace the followers list.
     */
    setFollowers(followers: FollowerRelationship[]) {
      this.followers = followers;
    },

    /**
     * Remove one follower from the list.
     */
    removeFollower(followerId: string) {
      this.followers = this.followers.filter((follower) => follower.id !== followerId);
    },

    /**
     * Replace the blocked followers list.
     */
    setBlockedFollowers(blockedFollowers: BlockedActor[]) {
      this.blockedFollowers = blockedFollowers;
    },

    /**
     * Add a block at the start of the list, which is newest first. A block
     * already in the list is not added again.
     */
    addBlockedFollower(blockedFollower: BlockedActor) {
      if (this.blockedFollowers.some((existing) => existing.id === blockedFollower.id)) {
        return;
      }
      this.blockedFollowers = [blockedFollower, ...this.blockedFollowers];
    },

    /**
     * Remove one block from the list.
     */
    removeBlockedFollower(blockId: string) {
      this.blockedFollowers = this.blockedFollowers.filter((blocked) => blocked.id !== blockId);
    },

    /**
     * Replace the events list and reset pagination to page 0.
     */
    setEvents(events: FeedEvent[]) {
      this.events = events;
      this.eventsPage = 0;
    },

    /**
     * Append the next page of events to the list.
     *
     * @param events - New events to append
     * @param page - The page number these events correspond to
     */
    appendEvents(events: FeedEvent[], page: number) {
      this.events = [...this.events, ...events];
      this.eventsPage = page;
    },

    /**
     * Set whether more events are available for pagination.
     */
    setEventsHasMore(hasMore: boolean) {
      this.eventsHasMore = hasMore;
    },
  },
});
