import type { Ref } from 'vue';
import FeedService from '@/client/service/feed';
import { useFeedStore } from '@/client/stores/feedStore';
import { useLatestRequest } from '@/client/composables/useLatestRequest';

/**
 * Return type for the useFeedFollowers composable
 */
export interface UseFeedFollowersReturn {
  /** Whether the followers list is loading. */
  isLoading: Ref<boolean>;
  /** Whether the blocked followers list is loading. */
  isLoadingBlocked: Ref<boolean>;
  loadFollowers: () => Promise<void>;
  loadBlockedFollowers: () => Promise<void>;
  blockFollower: (followerId: string) => Promise<void>;
  unblockFollower: (blockId: string) => Promise<void>;
}

/**
 * Composable for loading, blocking and unblocking followers.
 *
 * @returns Loading state for each list, and the follower methods
 */
export function useFeedFollowers(): UseFeedFollowersReturn {
  const feedService = new FeedService();
  const feedStore = useFeedStore();
  const { isLoading, startRequest, finishRequest } = useLatestRequest();
  // Tracked apart from the followers load: the two run together, and one
  // finishing must not clear the other's loading flag.
  const blockedRequest = useLatestRequest();

  /**
   * Load the list of calendars following the user.
   */
  const loadFollowers = async () => {
    const calendarId = feedStore.selectedCalendarId;
    if (!calendarId) {
      return;
    }

    const request = startRequest(calendarId);
    try {
      await feedService.loadFollowers(calendarId);
    }
    catch (error) {
      console.error('Error loading followers:', error);
      throw error;
    }
    finally {
      finishRequest(request);
    }
  };

  /**
   * Load the followers the calendar has blocked.
   */
  const loadBlockedFollowers = async () => {
    const calendarId = feedStore.selectedCalendarId;
    if (!calendarId) {
      return;
    }

    const request = blockedRequest.startRequest(calendarId);
    try {
      await feedService.loadBlockedFollowers(calendarId);
    }
    catch (error) {
      console.error('Error loading blocked followers:', error);
      throw error;
    }
    finally {
      blockedRequest.finishRequest(request);
    }
  };

  /**
   * Remove a follower and refuse its later follows.
   *
   * @param followerId - The follower relationship ID
   */
  const blockFollower = async (followerId: string) => {
    const calendarId = feedStore.selectedCalendarId;
    if (!calendarId) {
      return;
    }

    await feedService.blockFollower(calendarId, followerId);
  };

  /**
   * Lift a block, so the actor may follow again.
   *
   * @param blockId - The block ID
   */
  const unblockFollower = async (blockId: string) => {
    const calendarId = feedStore.selectedCalendarId;
    if (!calendarId) {
      return;
    }

    await feedService.unblockFollower(calendarId, blockId);
  };

  return {
    isLoading,
    isLoadingBlocked: blockedRequest.isLoading,
    loadFollowers,
    loadBlockedFollowers,
    blockFollower,
    unblockFollower,
  };
}
