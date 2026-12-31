import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';
import sinon from 'sinon';
import i18next from 'i18next';
import { createPinia, setActivePinia } from 'pinia';
import FeedService, { FeedEvent, FollowRelationship } from '@/client/service/feed';
import { FollowRelationshipNotFoundError, RemoteCalendarNotFoundError } from '@/common/exceptions/activitypub';
import { InsufficientCalendarPermissionsError } from '@/common/exceptions/calendar';
import { RateLimitError } from '@/common/exceptions/report';
import { BlockedActor, FollowerCalendar } from '@/common/model/follow';
import { useCalendarStore } from '@/client/stores/calendarStore';
import { useFeedStore } from '@/client/stores/feedStore';

vi.mock('i18next', () => ({
  default: {
    resolvedLanguage: 'en',
  },
}));

describe('FeedService', () => {
  let sandbox: sinon.SinonSandbox;
  let service: FeedService;
  let axiosGetStub: sinon.SinonStub;
  let axiosPatchStub: sinon.SinonStub;
  let axiosPostStub: sinon.SinonStub;
  let axiosDeleteStub: sinon.SinonStub;

  const testCalendarId = 'test-calendar-id';

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new FeedService();

    axiosGetStub = sandbox.stub(axios, 'get');
    axiosPostStub = sandbox.stub(axios, 'post');
    axiosPatchStub = sandbox.stub(axios, 'patch');
    axiosDeleteStub = sandbox.stub(axios, 'delete');
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('getFollows', () => {
    it('should fetch follows for a calendar with boolean fields', async () => {
      const mockFollows = [
        {
          id: 'follow-1',
          calendarActorId: 'remote@example.com',
          calendarId: testCalendarId,
          autoRepostOriginals: false,
          autoRepostReposts: false,
        },
        {
          id: 'follow-2',
          calendarActorId: 'another@example.org',
          calendarId: testCalendarId,
          autoRepostOriginals: true,
          autoRepostReposts: true,
          autoRepostNotOpen: true,
        },
      ];

      axiosGetStub.resolves({ data: mockFollows });

      const result = await service.getFollows(testCalendarId);

      expect(axiosGetStub.calledOnce).toBe(true);
      expect(axiosGetStub.firstCall.args[0]).toBe(`/api/v1/social/follows?calendarId=${testCalendarId}`);

      // Result should be FollowRelationship objects with boolean fields
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('follow-1');
      expect(result[0].calendarActorId).toBe('remote@example.com');
      expect(result[0].autoRepostOriginals).toBe(false);
      expect(result[0].autoRepostReposts).toBe(false);
      // Absent from the response, so it reads as off
      expect(result[0].autoRepostNotOpen).toBe(false);
      expect(result[1].id).toBe('follow-2');
      expect(result[1].autoRepostOriginals).toBe(true);
      expect(result[1].autoRepostReposts).toBe(true);
      expect(result[1].autoRepostNotOpen).toBe(true);
    });
  });

  describe('getFollowers', () => {
    it('should fetch followers for a calendar', async () => {
      const mockFollowers = [
        {
          id: 'follower-1',
          calendarActorId: 'follower@example.com',
          calendarId: testCalendarId,
        },
        {
          id: 'follower-2',
          calendarActorId: 'another-follower@example.org',
          calendarId: testCalendarId,
        },
      ];

      axiosGetStub.resolves({ data: mockFollowers });

      const result = await service.getFollowers(testCalendarId);

      expect(axiosGetStub.calledOnce).toBe(true);
      expect(axiosGetStub.firstCall.args[0]).toBe(`/api/v1/social/followers?calendarId=${testCalendarId}`);

      // Result should be FollowerCalendar model instances
      expect(result).toHaveLength(2);
      expect(result[0]).toBeInstanceOf(FollowerCalendar);
      expect(result[0].id).toBe('follower-1');
      expect(result[0].calendarActorId).toBe('follower@example.com');
      expect(result[1]).toBeInstanceOf(FollowerCalendar);
      expect(result[1].id).toBe('follower-2');
    });
  });

  describe('getFeed', () => {
    it('should fetch feed events with pagination', async () => {
      const mockResponse = {
        events: [
          {
            id: 'event-1',
            calendarId: testCalendarId,
            content: {
              en: {
                language: 'en',
                name: 'Test Event 1',
                description: 'Test description',
              },
            },
            repostStatus: 'none',
          },
          {
            id: 'event-2',
            calendarId: testCalendarId,
            content: {
              en: {
                language: 'en',
                name: 'Test Event 2',
                description: 'Test description 2',
              },
            },
            repostStatus: 'manual',
            audience: 'not_open',
          },
        ],
        hasMore: true,
      };

      axiosGetStub.resolves({ data: mockResponse });

      const result = await service.getFeed(testCalendarId, 0, 20);

      expect(axiosGetStub.calledOnce).toBe(true);
      expect(axiosGetStub.firstCall.args[0]).toBe(`/api/v1/social/feed?calendarId=${testCalendarId}&page=0&pageSize=20`);
      expect(result.events).toHaveLength(2);
      expect(result.events[0].id).toBe('event-1');
      expect(result.events[0].repostStatus).toBe('none');
      expect(result.events[1].id).toBe('event-2');
      expect(result.events[1].repostStatus).toBe('manual');
      expect(result.events[1].audience).toBe('not_open');
      expect(result.hasMore).toBe(true);
    });
  });

  describe('dropping a response after the selection changed', () => {
    beforeEach(() => {
      setActivePinia(createPinia());
      useCalendarStore().selectedCalendarId = testCalendarId;
    });

    it('loadFollowers leaves the store untouched', async () => {
      const feedStore = useFeedStore();
      sandbox.stub(service, 'getFollowers').callsFake(async () => {
        useCalendarStore().selectedCalendarId = 'other-calendar';
        return [new FollowerCalendar('follower-1', 'follower@example.com', testCalendarId)];
      });

      const result = await service.loadFollowers(testCalendarId);

      expect(result).toHaveLength(1);
      expect(feedStore.followers).toEqual([]);
    });

    it('loadMoreFeed appends nothing and keeps the page cursor', async () => {
      const feedStore = useFeedStore();
      feedStore.setEvents([{ id: 'kept-event' } as FeedEvent]);
      feedStore.setEventsHasMore(true);
      sandbox.stub(service, 'getFeed').callsFake(async () => {
        useCalendarStore().selectedCalendarId = 'other-calendar';
        return { events: [{ id: 'stale-event' } as FeedEvent], hasMore: false };
      });

      await service.loadMoreFeed(testCalendarId, 1);

      expect(feedStore.events.map((event) => event.id)).toEqual(['kept-event']);
      expect(feedStore.eventsPage).toBe(0);
      expect(feedStore.eventsHasMore).toBe(true);
    });
  });

  describe('blocking followers', () => {
    const wireBlock = (id: string) => ({
      id,
      actorUri: `https://remote.example/calendars/${id}`,
      actorIdentifier: `${id}@remote.example`,
      calendarId: testCalendarId,
      createdAt: '2026-12-01T12:00:00.000Z',
    });
    const apiError = (errorName: string) => ({ response: { data: { errorName } } });
    const switchCalendar = () => {
      useCalendarStore().selectedCalendarId = 'other-calendar';
    };
    const followerIds = () => useFeedStore().followers.map((follower) => follower.id);
    const blockIds = () => useFeedStore().blockedFollowers.map((block) => block.id);

    beforeEach(() => {
      setActivePinia(createPinia());
      useCalendarStore().selectedCalendarId = testCalendarId;
      useFeedStore().setFollowers([
        new FollowerCalendar('follower-1', 'one@remote.example', testCalendarId),
        new FollowerCalendar('follower-2', 'two@remote.example', testCalendarId),
      ]);
      useFeedStore().setBlockedFollowers([BlockedActor.fromObject(wireBlock('block-1'))]);
      sandbox.stub(console, 'error');
    });

    describe('blockFollower', () => {
      it('should move the follower from followers to blockedFollowers', async () => {
        axiosPostStub.resolves({ status: 201, data: wireBlock('block-2') });

        const result = await service.blockFollower(testCalendarId, 'follower-1');

        expect(axiosPostStub.firstCall.args).toEqual([
          '/api/v1/social/followers/follower-1/block',
          { calendarId: testCalendarId },
        ]);
        expect(result).toBeInstanceOf(BlockedActor);
        expect(result.createdAt).toEqual(new Date('2026-12-01T12:00:00.000Z'));
        expect(followerIds()).toEqual(['follower-2']);
        expect(blockIds()).toEqual(['block-2', 'block-1']);
      });

      it('should add no duplicate when the server answers with an existing block', async () => {
        axiosPostStub.resolves({ status: 200, data: wireBlock('block-1') });

        await service.blockFollower(testCalendarId, 'follower-1');

        expect(followerIds()).toEqual(['follower-2']);
        expect(blockIds()).toEqual(['block-1']);
      });

      it('should reject and leave the store unchanged when the call fails', async () => {
        axiosPostStub.rejects(apiError('FollowRelationshipNotFoundError'));

        await expect(service.blockFollower(testCalendarId, 'follower-1'))
          .rejects.toBeInstanceOf(FollowRelationshipNotFoundError);

        expect(followerIds()).toEqual(['follower-1', 'follower-2']);
        expect(blockIds()).toEqual(['block-1']);
      });

      it('should leave the store unchanged when the selection changed in flight', async () => {
        axiosPostStub.callsFake(async () => {
          switchCalendar();
          return { status: 201, data: wireBlock('block-2') };
        });

        await service.blockFollower(testCalendarId, 'follower-1');

        expect(followerIds()).toEqual(['follower-1', 'follower-2']);
        expect(blockIds()).toEqual(['block-1']);
      });
    });

    it('should report a rate-limited block and undo as RateLimitError', async () => {
      axiosPostStub.rejects(apiError('RateLimitError'));
      axiosDeleteStub.rejects(apiError('RateLimitError'));

      await expect(service.blockFollower(testCalendarId, 'follower-1')).rejects.toBeInstanceOf(RateLimitError);
      await expect(service.unblockFollower(testCalendarId, 'block-1')).rejects.toBeInstanceOf(RateLimitError);
    });

    describe('unblockFollower', () => {
      it('should remove the block and leave followers unchanged', async () => {
        axiosDeleteStub.resolves({ status: 204, data: '' });

        await service.unblockFollower(testCalendarId, 'block-1');

        expect(axiosDeleteStub.firstCall.args[0])
          .toBe(`/api/v1/social/blocked-followers/block-1?calendarId=${testCalendarId}`);
        expect(blockIds()).toEqual([]);
        expect(followerIds()).toEqual(['follower-1', 'follower-2']);
      });

      it('should remove a block that is already gone, as for a successful undo', async () => {
        axiosDeleteStub.rejects(apiError('BlockedActorNotFoundError'));

        await service.unblockFollower(testCalendarId, 'block-1');

        expect(blockIds()).toEqual([]);
      });

      it('should reject and leave the store unchanged when the call fails', async () => {
        axiosDeleteStub.rejects(apiError('InsufficientCalendarPermissionsError'));

        await expect(service.unblockFollower(testCalendarId, 'block-1'))
          .rejects.toBeInstanceOf(InsufficientCalendarPermissionsError);

        expect(blockIds()).toEqual(['block-1']);
      });

      it('should leave the store unchanged when the selection changed in flight', async () => {
        axiosDeleteStub.callsFake(async () => {
          switchCalendar();
          return { status: 204, data: '' };
        });

        await service.unblockFollower(testCalendarId, 'block-1');

        expect(blockIds()).toEqual(['block-1']);
      });
    });

    describe('loadBlockedFollowers', () => {
      const wirePage = (id: string, currentPage: number, totalPages: number) => ({
        data: {
          blockedActors: [wireBlock(id)],
          pagination: { currentPage, totalPages, totalCount: totalPages, limit: 100 },
        },
      });

      it('should load every page before setting the store', async () => {
        axiosGetStub.onCall(0).resolves(wirePage('block-3', 1, 3));
        axiosGetStub.onCall(1).resolves(wirePage('block-2', 2, 3));
        axiosGetStub.onCall(2).resolves(wirePage('block-1', 3, 3));

        const result = await service.loadBlockedFollowers(testCalendarId);

        const url = `/api/v1/social/blocked-followers?calendarId=${testCalendarId}&pageSize=100`;
        expect(axiosGetStub.args.map((args) => args[0])).toEqual([url, `${url}&page=2`, `${url}&page=3`]);
        expect(result.every((block) => block instanceof BlockedActor)).toBe(true);
        expect(blockIds()).toEqual(['block-3', 'block-2', 'block-1']);
      });

      it('should reject and leave the store unchanged when a later page fails', async () => {
        axiosGetStub.onCall(0).resolves(wirePage('block-2', 1, 2));
        axiosGetStub.onCall(1).rejects(apiError('InsufficientCalendarPermissionsError'));

        await expect(service.loadBlockedFollowers(testCalendarId))
          .rejects.toBeInstanceOf(InsufficientCalendarPermissionsError);

        expect(blockIds()).toEqual(['block-1']);
      });

      it('should leave the store unchanged when the selection changed between pages', async () => {
        axiosGetStub.onCall(0).resolves(wirePage('block-3', 1, 2));
        axiosGetStub.onCall(1).callsFake(async () => {
          switchCalendar();
          return wirePage('block-2', 2, 2);
        });

        await service.loadBlockedFollowers(testCalendarId);

        expect(blockIds()).toEqual(['block-1']);
      });
    });
  });

  describe('updateFollowPolicy', () => {
    it('should update follow policy with boolean fields', async () => {
      const followId = 'follow-1';
      const mockUpdated: FollowRelationship = {
        id: followId,
        calendarActorId: 'remote@example.com',
        calendarId: testCalendarId,
        autoRepostOriginals: true,
        autoRepostReposts: false,
        autoRepostNotOpen: true,
      };

      axiosPatchStub.resolves({ data: mockUpdated });

      const result = await service.updateFollowPolicy(followId, true, false, true, testCalendarId);

      expect(axiosPatchStub.calledOnce).toBe(true);
      expect(axiosPatchStub.firstCall.args[0]).toBe(`/api/v1/social/follows/${followId}`);
      expect(axiosPatchStub.firstCall.args[1]).toEqual({
        calendarId: testCalendarId,
        autoRepostOriginals: true,
        autoRepostReposts: false,
        autoRepostNotOpen: true,
      });

      // Result should be a FollowRelationship object
      expect(result.id).toBe(followId);
      expect(result.calendarActorId).toBe('remote@example.com');
      expect(result.autoRepostOriginals).toBe(true);
      expect(result.autoRepostReposts).toBe(false);
      expect(result.autoRepostNotOpen).toBe(true);
    });

    it.each([
      { originals: true, reposts: false, notOpen: true },
      { originals: true, reposts: true, notOpen: false },
    ])('should send each value under its own name ($originals, $reposts, $notOpen)', async ({ originals, reposts, notOpen }) => {
      axiosPatchStub.resolves({ data: {} });

      await service.updateFollowPolicy('follow-1', originals, reposts, notOpen, testCalendarId);

      expect(axiosPatchStub.firstCall.args[1]).toEqual({
        calendarId: testCalendarId,
        autoRepostOriginals: originals,
        autoRepostReposts: reposts,
        autoRepostNotOpen: notOpen,
      });
    });

    it('should map InsufficientPermissionsError to the calendar permissions error', async () => {
      sandbox.stub(console, 'error');
      axiosPatchStub.rejects({ response: { data: { errorName: 'InsufficientPermissionsError' } } });

      await expect(service.updateFollowPolicy('follow-1', true, true, false, testCalendarId))
        .rejects.toBeInstanceOf(InsufficientCalendarPermissionsError);
    });
  });

  describe('lookupRemoteCalendar', () => {
    it('should lookup remote calendar via backend API', async () => {
      const identifier = 'calendar@remote-instance.com';
      const mockResponse = {
        name: 'Test Calendar',
        description: 'A test calendar',
        domain: 'remote-instance.com',
        actorUrl: 'https://remote-instance.com/u/calendar',
      };

      // Mock backend API call
      axiosGetStub.resolves({ data: mockResponse });

      const result = await service.lookupRemoteCalendar(identifier);

      expect(axiosGetStub.calledOnce).toBe(true);
      expect(axiosGetStub.firstCall.args[0]).toBe(`/api/v1/social/lookup?identifier=${encodeURIComponent(identifier)}`);
      expect(result.domain).toBe('remote-instance.com');
      expect(result.actorUrl).toBe('https://remote-instance.com/u/calendar');
      expect(result.name).toBe('Test Calendar');
    });

    it('should report a 404 as a calendar that was not found', async () => {
      sandbox.stub(console, 'error');
      axiosGetStub.rejects({
        isAxiosError: true,
        response: { status: 404, data: { errorName: 'RemoteCalendarNotFoundError' } },
      });

      await expect(service.lookupRemoteCalendar('nobody@remote-instance.com'))
        .rejects.toBeInstanceOf(RemoteCalendarNotFoundError);
    });
  });

  describe('getCalendarCategories', () => {
    it('should return category name in the resolved language (English)', async () => {
      (i18next as any).resolvedLanguage = 'en';
      axiosGetStub.resolves({
        data: [{ id: 'cat-1', content: { en: { language: 'en', name: 'Music' }, es: { language: 'es', name: 'Música' } } }],
      });

      const result = await service.getCalendarCategories(testCalendarId);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('cat-1');
      expect(result[0].name).toBe('Music');
    });

    it('should return category name in Spanish when UI language is Spanish', async () => {
      (i18next as any).resolvedLanguage = 'es';
      axiosGetStub.resolves({
        data: [{ id: 'cat-2', content: { en: { language: 'en', name: 'Sports' }, es: { language: 'es', name: 'Deportes' } } }],
      });

      const result = await service.getCalendarCategories(testCalendarId);

      expect(result[0].name).toBe('Deportes');
    });

    it('should fall back to English when resolved language has no content', async () => {
      (i18next as any).resolvedLanguage = 'fr';
      axiosGetStub.resolves({
        data: [{ id: 'cat-3', content: { en: { language: 'en', name: 'Culture' }, es: { language: 'es', name: 'Cultura' } } }],
      });

      const result = await service.getCalendarCategories(testCalendarId);

      expect(result[0].name).toBe('Culture');
    });

    it('should fall back to first available entry when English content is also missing', async () => {
      (i18next as any).resolvedLanguage = 'fr';
      axiosGetStub.resolves({
        data: [{ id: 'cat-4', content: { de: { language: 'de', name: 'Unterhaltung' } } }],
      });

      const result = await service.getCalendarCategories(testCalendarId);

      expect(result[0].name).toBe('Unterhaltung');
    });

    it('should return empty name when content is null', async () => {
      axiosGetStub.resolves({
        data: [{ id: 'cat-5', content: null }],
      });

      const result = await service.getCalendarCategories(testCalendarId);

      expect(result[0].name).toBe('');
    });
  });
});
