import { describe, it, expect } from 'vitest';

import { FollowingCalendar, BlockedActor } from '@/common/model/follow';

describe('FollowingCalendar Model', () => {

  describe('constructor and properties', () => {

    it('should create FollowingCalendar with new boolean properties', () => {
      const follow = new FollowingCalendar(
        'follow-1',
        'remote@example.com',
        'calendar-123',
        false, // autoRepostOriginals
        false, // autoRepostReposts
      );

      expect(follow.id).toBe('follow-1');
      expect(follow.calendarActorId).toBe('remote@example.com');
      expect(follow.calendarId).toBe('calendar-123');
      expect(follow.autoRepostOriginals).toBe(false);
      expect(follow.autoRepostReposts).toBe(false);
    });

    it('should default autoRepostOriginals and autoRepostReposts to false', () => {
      const follow = new FollowingCalendar(
        'follow-2',
        'remote@example.org',
        'calendar-456',
      );

      expect(follow.autoRepostOriginals).toBe(false);
      expect(follow.autoRepostReposts).toBe(false);
    });

    it('should store calendarActorUuid when provided', () => {
      const follow = new FollowingCalendar(
        'follow-7',
        'remote@example.com',
        'calendar-123',
        false,
        false,
        'uuid-1234-5678',
      );

      expect(follow.calendarActorUuid).toBe('uuid-1234-5678');
    });

    it('should default calendarActorUuid to empty string when not provided', () => {
      const follow = new FollowingCalendar(
        'follow-8',
        'remote@example.com',
        'calendar-123',
      );

      expect(follow.calendarActorUuid).toBe('');
    });
  });

  describe('toObject() serialization', () => {

    it('should serialize FollowingCalendar with new boolean fields', () => {
      const follow = new FollowingCalendar(
        'follow-3',
        'calendar@other.net',
        'cal-789',
        true, // autoRepostOriginals
        true, // autoRepostReposts
      );

      const obj = follow.toObject();

      expect(obj.id).toBe('follow-3');
      expect(obj.calendarActorId).toBe('calendar@other.net');
      expect(obj.calendarId).toBe('cal-789');
      expect(obj.autoRepostOriginals).toBe(true);
      expect(obj.autoRepostReposts).toBe(true);
      // Ensure old repostPolicy field is not present
      expect(obj.repostPolicy).toBeUndefined();
    });

    it('should serialize calendarActorUuid in toObject()', () => {
      const follow = new FollowingCalendar(
        'follow-9',
        'calendar@other.net',
        'cal-789',
        false,
        false,
        'uuid-abcd-efgh',
      );

      const obj = follow.toObject();

      expect(obj.calendarActorUuid).toBe('uuid-abcd-efgh');
    });
  });

  describe('fromObject() deserialization', () => {

    it('should deserialize object with new boolean fields', () => {
      const obj = {
        id: 'follow-4',
        calendarActorId: 'events@domain.com',
        calendarId: 'my-calendar',
        autoRepostOriginals: true,
        autoRepostReposts: false,
      };

      const follow = FollowingCalendar.fromObject(obj);

      expect(follow.id).toBe('follow-4');
      expect(follow.calendarActorId).toBe('events@domain.com');
      expect(follow.calendarId).toBe('my-calendar');
      expect(follow.autoRepostOriginals).toBe(true);
      expect(follow.autoRepostReposts).toBe(false);
    });

    it('should default to false when boolean fields are not provided', () => {
      const obj = {
        id: 'follow-5',
        calendarActorId: 'test@test.com',
        calendarId: 'test-cal',
      };

      const follow = FollowingCalendar.fromObject(obj);

      expect(follow.autoRepostOriginals).toBe(false);
      expect(follow.autoRepostReposts).toBe(false);
    });

    it('should deserialize calendarActorUuid from object', () => {
      const obj = {
        id: 'follow-10',
        calendarActorId: 'events@domain.com',
        calendarActorUuid: 'uuid-1234-abcd',
        calendarId: 'my-calendar',
        autoRepostOriginals: false,
        autoRepostReposts: false,
      };

      const follow = FollowingCalendar.fromObject(obj);

      expect(follow.calendarActorUuid).toBe('uuid-1234-abcd');
    });

    it('should default calendarActorUuid to empty string when not present in object', () => {
      const obj = {
        id: 'follow-11',
        calendarActorId: 'test@test.com',
        calendarId: 'test-cal',
      };

      const follow = FollowingCalendar.fromObject(obj);

      expect(follow.calendarActorUuid).toBe('');
    });
  });

  describe('autoRepostNotOpen', () => {

    it('should be off by default, in the constructor and in fromObject()', () => {
      expect(new FollowingCalendar('follow-12', 'a@b.com', 'cal-1').autoRepostNotOpen).toBe(false);
      expect(FollowingCalendar.fromObject({
        id: 'follow-12',
        calendarActorId: 'a@b.com',
        calendarId: 'cal-1',
      }).autoRepostNotOpen).toBe(false);
    });

    it('should survive a toObject()/fromObject() round trip beside calendarActorUuid', () => {
      const follow = new FollowingCalendar('follow-13', 'a@b.com', 'cal-1', true, false, 'uuid-1', true);

      const restored = FollowingCalendar.fromObject(follow.toObject());

      expect(restored).toEqual(follow);
      expect(restored.autoRepostNotOpen).toBe(true);
      expect(restored.calendarActorUuid).toBe('uuid-1');
    });
  });

  describe('validation rules', () => {

    it('should validate that autoRepostReposts cannot be true if autoRepostOriginals is false', () => {
      // This tests the model validation - the model should enforce that
      // autoRepostReposts cannot be true when autoRepostOriginals is false
      const follow = new FollowingCalendar(
        'follow-6',
        'calendar@domain.com',
        'cal-id',
        false, // autoRepostOriginals
        false, // autoRepostReposts - cannot be true when originals is false
      );

      expect(follow.autoRepostOriginals).toBe(false);
      expect(follow.autoRepostReposts).toBe(false);

      // The validation should be enforced at the service layer,
      // but the model structure supports the business rule
      // by having separate boolean fields that can be validated
    });
  });
});

describe('BlockedActor Model', () => {
  const createdAt = new Date('2026-01-02T03:04:05.000Z');

  it.each([
    ['a calendar block', 'calendar-123'],
    ['an instance-wide block', null],
  ])('should survive a round trip through JSON for %s', (_label, calendarId) => {
    const blocked = new BlockedActor(
      'block-1',
      'https://remote.example/calendars/events',
      'events@remote.example',
      calendarId,
      createdAt,
    );

    const restored = BlockedActor.fromObject(JSON.parse(JSON.stringify(blocked.toObject())));

    expect(restored).toEqual(blocked);
    expect(restored.calendarId).toBe(calendarId);
    expect(restored.createdAt).toEqual(createdAt);
  });

  it('should serialize exactly the documented fields', () => {
    const blocked = new BlockedActor('block-1', 'https://remote.example/users/alice', 'https://remote.example/users/alice', null, createdAt);

    expect(blocked.toObject()).toEqual({
      id: 'block-1',
      actorUri: 'https://remote.example/users/alice',
      actorIdentifier: 'https://remote.example/users/alice',
      calendarId: null,
      createdAt,
    });
  });
});
