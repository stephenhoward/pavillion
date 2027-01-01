import { describe, it, expect } from 'vitest';
import config from 'config';
import { Calendar } from '@/common/model/calendar';
import { ActivityPubActor, quietAddressing } from '@/server/activitypub/model/base';
import CreateActivity from '@/server/activitypub/model/action/create';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import UpdateActivity from '@/server/activitypub/model/action/update';
import AnnounceActivity from '@/server/activitypub/model/action/announce';
import FollowActivity from '@/server/activitypub/model/action/follow';
import AcceptActivity from '@/server/activitypub/model/action/accept';
import IgnoreActivity from '@/server/activitypub/model/action/ignore';
import JoinActivity from '@/server/activitypub/model/action/join';
import UndoActivity from '@/server/activitypub/model/action/undo';

const PUBLIC_URI = 'https://www.w3.org/ns/activitystreams#Public';

describe('Activity Model fromObject Null Checks', () => {

  describe('CreateActivity', () => {
    it('should return null for null input', () => {
      const result = CreateActivity.fromObject(null as any);
      expect(result).toBeNull();
    });

    it('should return null for undefined input', () => {
      const result = CreateActivity.fromObject(undefined as any);
      expect(result).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(CreateActivity.fromObject('string' as any)).toBeNull();
      expect(CreateActivity.fromObject(123 as any)).toBeNull();
      expect(CreateActivity.fromObject(true as any)).toBeNull();
    });

    it('should return null when actor is missing', () => {
      const result = CreateActivity.fromObject({
        object: { id: 'https://example.com/event/123', type: 'Event' },
      });
      expect(result).toBeNull();
    });

    it('should return null when actor is not a string', () => {
      const result = CreateActivity.fromObject({
        actor: 123,
        object: { id: 'https://example.com/event/123', type: 'Event' },
      });
      expect(result).toBeNull();
    });

    it('should return null when object is missing', () => {
      const result = CreateActivity.fromObject({
        actor: 'https://example.com/users/1',
      });
      expect(result).toBeNull();
    });

    it('should create activity with valid input', () => {
      const result = CreateActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 'https://example.com/event/123', type: 'Event' },
        id: 'https://example.com/activities/create/1',
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        cc: ['https://example.com/users/1/followers'],
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Create');
      expect(result?.actor).toBe('https://example.com/users/1');
      expect(result?.id).toBe('https://example.com/activities/create/1');
      expect(result?.to).toEqual(['https://www.w3.org/ns/activitystreams#Public']);
      expect(result?.cc).toEqual(['https://example.com/users/1/followers']);
    });

    it('should create activity without optional fields', () => {
      const result = CreateActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 'https://example.com/event/123', type: 'Event' },
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Create');
      expect(result?.actor).toBe('https://example.com/users/1');
    });

    it('preserves published timestamp when present in source object', () => {
      const result = CreateActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 'https://example.com/event/123', type: 'Event' },
        published: '2026-04-30T12:34:56.000Z',
      });
      expect(result?.published).toEqual(new Date('2026-04-30T12:34:56.000Z'));
    });

    it('leaves published unset when the source value is not a real date', () => {
      const result = CreateActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 'https://example.com/event/123', type: 'Event' },
        published: '2026-13-01T00:00:00Z',
      });
      expect(result?.published).toBeNull();
    });
  });

  describe('DeleteActivity', () => {
    it('should return null for null input', () => {
      const result = DeleteActivity.fromObject(null as any);
      expect(result).toBeNull();
    });

    it('should return null for undefined input', () => {
      const result = DeleteActivity.fromObject(undefined as any);
      expect(result).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(DeleteActivity.fromObject('string' as any)).toBeNull();
      expect(DeleteActivity.fromObject(123 as any)).toBeNull();
    });

    it('should return null when actor is missing', () => {
      const result = DeleteActivity.fromObject({
        object: 'https://example.com/event/123',
      });
      expect(result).toBeNull();
    });

    it('should return null when actor is not a string', () => {
      const result = DeleteActivity.fromObject({
        actor: { id: 'https://example.com/users/1' },
        object: 'https://example.com/event/123',
      });
      expect(result).toBeNull();
    });

    it('should return null when object is missing', () => {
      const result = DeleteActivity.fromObject({
        actor: 'https://example.com/users/1',
      });
      expect(result).toBeNull();
    });

    it('should return null when object is not a string and has no id', () => {
      const result = DeleteActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { type: 'Event' }, // object with no id field
      });
      expect(result).toBeNull();
    });

    it('should create activity with valid string object', () => {
      const result = DeleteActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 'https://example.com/event/123',
        id: 'https://example.com/activities/delete/1',
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Delete');
      expect(result?.actor).toBe('https://example.com/users/1');
      expect(result?.object).toBe('https://example.com/event/123');
      expect(result?.id).toBe('https://example.com/activities/delete/1');
    });

    it('should create activity with Tombstone object (cross-instance editor delete)', () => {
      const tombstone = {
        type: 'Tombstone',
        id: 'https://example.com/event/123',
        formerType: 'Event',
        eventId: 'abc-123',
      };
      const result = DeleteActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: tombstone,
        id: 'https://example.com/activities/delete/1',
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Delete');
      expect(result?.actor).toBe('https://example.com/users/1');
      expect(result?.object).toEqual(tombstone);
      expect(result?.id).toBe('https://example.com/activities/delete/1');
    });

    it('preserves published timestamp when present in source object', () => {
      const result = DeleteActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 'https://example.com/event/123',
        id: 'https://example.com/activities/delete/1',
        published: '2026-04-30T12:34:56.000Z',
      });
      expect(result?.published).toEqual(new Date('2026-04-30T12:34:56.000Z'));
    });
  });

  describe('UpdateActivity', () => {
    it('should return null for null input', () => {
      const result = UpdateActivity.fromObject(null as any);
      expect(result).toBeNull();
    });

    it('should return null for undefined input', () => {
      const result = UpdateActivity.fromObject(undefined as any);
      expect(result).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(UpdateActivity.fromObject('string' as any)).toBeNull();
      expect(UpdateActivity.fromObject(123 as any)).toBeNull();
    });

    it('should return null when actor is missing', () => {
      const result = UpdateActivity.fromObject({
        object: { id: 'https://example.com/event/123', type: 'Event' },
      });
      expect(result).toBeNull();
    });

    it('should return null when actor is not a string', () => {
      const result = UpdateActivity.fromObject({
        actor: 123,
        object: { id: 'https://example.com/event/123', type: 'Event' },
      });
      expect(result).toBeNull();
    });

    it('should return null when object is missing', () => {
      const result = UpdateActivity.fromObject({
        actor: 'https://example.com/users/1',
      });
      expect(result).toBeNull();
    });

    it('should create activity with valid input', () => {
      const result = UpdateActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 'https://example.com/event/123', type: 'Event' },
        id: 'https://example.com/activities/update/1',
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        cc: ['https://example.com/users/1/followers'],
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Update');
      expect(result?.actor).toBe('https://example.com/users/1');
      expect(result?.id).toBe('https://example.com/activities/update/1');
      expect(result?.to).toEqual(['https://www.w3.org/ns/activitystreams#Public']);
      expect(result?.cc).toEqual(['https://example.com/users/1/followers']);
    });

    it('preserves published timestamp when present in source object', () => {
      const result = UpdateActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 'https://example.com/event/123', type: 'Event' },
        id: 'https://example.com/activities/update/1',
        published: '2026-04-30T12:34:56.000Z',
      });
      expect(result?.published).toEqual(new Date('2026-04-30T12:34:56.000Z'));
    });
  });

  describe('AnnounceActivity', () => {
    it('should return null for null input', () => {
      const result = AnnounceActivity.fromObject(null as any);
      expect(result).toBeNull();
    });

    it('should drop to and cc values that are neither a string nor an array', () => {
      const result = AnnounceActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 'https://example.com/event/123',
        to: { id: 'https://www.w3.org/ns/activitystreams#Public' },
        cc: 42,
      });

      expect(result!.to).toEqual([]);
      expect(result!.cc).toEqual([]);
    });

    it('should return null for undefined input', () => {
      const result = AnnounceActivity.fromObject(undefined as any);
      expect(result).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(AnnounceActivity.fromObject('string' as any)).toBeNull();
      expect(AnnounceActivity.fromObject(123 as any)).toBeNull();
    });

    it('should return null when actor is missing', () => {
      const result = AnnounceActivity.fromObject({
        object: 'https://example.com/event/123',
      });
      expect(result).toBeNull();
    });

    it('should return null when actor is not a string', () => {
      const result = AnnounceActivity.fromObject({
        actor: { id: 'https://example.com/users/1' },
        object: 'https://example.com/event/123',
      });
      expect(result).toBeNull();
    });

    it('should return null when object is missing', () => {
      const result = AnnounceActivity.fromObject({
        actor: 'https://example.com/users/1',
      });
      expect(result).toBeNull();
    });

    it('should return null when object is not a string', () => {
      const result = AnnounceActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 'https://example.com/event/123' },
      });
      expect(result).toBeNull();
    });

    it('should create activity with valid input', () => {
      const result = AnnounceActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 'https://example.com/event/123',
        id: 'https://example.com/activities/announce/1',
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Announce');
      expect(result?.actor).toBe('https://example.com/users/1');
      expect(result?.object).toBe('https://example.com/event/123');
      expect(result?.id).toBe('https://example.com/activities/announce/1');
    });

    // Round-tripping must preserve the envelope addressing fields, otherwise
    // an outbox-stored Announce loses its public addressing when reparsed for
    // HTTP delivery and Mastodon refuses to render the activity.
    it('preserves to/cc/published when present in source object', () => {
      const result = AnnounceActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 'https://example.com/event/123',
        id: 'https://example.com/activities/announce/1',
        to: [PUBLIC_URI],
        cc: ['https://example.com/users/1/followers'],
        published: '2026-04-30T12:34:56.000Z',
      });
      expect(result?.to).toEqual([PUBLIC_URI]);
      expect(result?.cc).toEqual(['https://example.com/users/1/followers']);
      expect(result?.published).toEqual(new Date('2026-04-30T12:34:56.000Z'));
    });
  });

  describe('FollowActivity', () => {
    it('should return null for null input', () => {
      const result = FollowActivity.fromObject(null as any);
      expect(result).toBeNull();
    });

    it('should return null for undefined input', () => {
      const result = FollowActivity.fromObject(undefined as any);
      expect(result).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(FollowActivity.fromObject('string' as any)).toBeNull();
      expect(FollowActivity.fromObject(123 as any)).toBeNull();
    });

    it('should return null when actor is missing', () => {
      const result = FollowActivity.fromObject({
        object: 'https://example.com/users/2',
      });
      expect(result).toBeNull();
    });

    it('should return null when actor is not a string', () => {
      const result = FollowActivity.fromObject({
        actor: { id: 'https://example.com/users/1' },
        object: 'https://example.com/users/2',
      });
      expect(result).toBeNull();
    });

    it('should return null when object is missing', () => {
      const result = FollowActivity.fromObject({
        actor: 'https://example.com/users/1',
      });
      expect(result).toBeNull();
    });

    it('should return null when object is not a string', () => {
      const result = FollowActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 'https://example.com/users/2' },
      });
      expect(result).toBeNull();
    });

    it('should create activity with valid input', () => {
      const result = FollowActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 'https://example.com/users/2',
        id: 'https://example.com/activities/follow/1',
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Follow');
      expect(result?.actor).toBe('https://example.com/users/1');
      expect(result?.object).toBe('https://example.com/users/2');
      expect(result?.id).toBe('https://example.com/activities/follow/1');
    });
  });

  describe('AcceptActivity', () => {
    it('should return null for null input', () => {
      const result = AcceptActivity.fromObject(null as any);
      expect(result).toBeNull();
    });

    it('should return null for undefined input', () => {
      const result = AcceptActivity.fromObject(undefined as any);
      expect(result).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(AcceptActivity.fromObject('string' as any)).toBeNull();
      expect(AcceptActivity.fromObject(123 as any)).toBeNull();
    });

    it('should return null when actor is missing', () => {
      const result = AcceptActivity.fromObject({
        object: { type: 'Follow', actor: 'https://example.com/users/2' },
      });
      expect(result).toBeNull();
    });

    it('should return null when actor is not a string', () => {
      const result = AcceptActivity.fromObject({
        actor: { id: 'https://example.com/users/1' },
        object: { type: 'Follow', actor: 'https://example.com/users/2' },
      });
      expect(result).toBeNull();
    });

    it('should return null when object is missing', () => {
      const result = AcceptActivity.fromObject({
        actor: 'https://example.com/users/1',
      });
      expect(result).toBeNull();
    });

    it('should create activity with valid input', () => {
      const result = AcceptActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { type: 'Follow', actor: 'https://example.com/users/2', object: 'https://example.com/users/1' },
        id: 'https://example.com/activities/accept/1',
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Accept');
      expect(result?.actor).toBe('https://example.com/users/1');
      expect(result?.id).toBe('https://example.com/activities/accept/1');
    });

    it('serializes the embedded Follow as a reduced reference', () => {
      // Create a FollowActivity
      const followActivity = new FollowActivity(
        'https://beta.example.com/calendars/bx_6ztiy',
        'https://alpha.example.com/calendars/ax_5eggn',
      );

      // Create an AcceptActivity with the FollowActivity as the object
      const acceptActivity = new AcceptActivity(
        'https://alpha.example.com/calendars/ax_5eggn',
        followActivity,
      );

      // Serialize to object
      const serialized = acceptActivity.toObject();

      // Verify Accept has @context declaring both AS2 and the pavillion namespace
      expect(serialized).toHaveProperty('@context');
      expect(serialized['@context']).toEqual([
        'https://www.w3.org/ns/activitystreams',
        'https://w3id.org/fep/8a8e',
        { pavillion: 'https://pavillion.social/ns/activitypub#', sc: 'http://schema.org#' },
      ]);

      // The embedded Follow is reduced to its identity reference
      expect(serialized.object).toEqual({
        id: followActivity.id,
        type: 'Follow',
        actor: 'https://beta.example.com/calendars/bx_6ztiy',
        object: 'https://alpha.example.com/calendars/ax_5eggn',
      });
      expect(serialized.object).not.toHaveProperty('@context');
      expect(serialized.object).not.toHaveProperty('context');
    });

    it('constructor given a FollowActivity instance keeps exactly id, type, actor and object', () => {
      const followActivity = new FollowActivity(
        'https://beta.example.com/calendars/bx_6ztiy',
        'https://alpha.example.com/calendars/ax_5eggn',
      );
      const accept = new AcceptActivity('https://alpha.example.com/calendars/ax_5eggn', followActivity);

      expect(Object.keys(accept.toObject().object).sort()).toEqual(['actor', 'id', 'object', 'type']);
    });

    // The persisted inbox row is the whole outcome of an inbound Accept, so
    // fromObject keeps only the fields a consumer reads — never the peer's
    // full embedded payload.
    it('reduces an embedded Follow to id, type, actor and object', () => {
      const result = AcceptActivity.fromObject({
        actor: 'https://remote.example/calendars/theirs',
        id: 'https://remote.example/calendars/theirs/accepts/1',
        object: {
          '@context': 'https://www.w3.org/ns/activitystreams',
          id: 'https://example.com/calendars/mycal/follows/1',
          type: 'Follow',
          actor: 'https://example.com/calendars/mycal',
          object: 'https://remote.example/calendars/theirs',
          to: ['https://remote.example/calendars/theirs'],
          summary: 'x'.repeat(10_000),
          nested: { deep: {} },
        },
      });
      expect(result?.object).toEqual({
        id: 'https://example.com/calendars/mycal/follows/1',
        type: 'Follow',
        actor: 'https://example.com/calendars/mycal',
        object: 'https://remote.example/calendars/theirs',
      });
    });

    it('reduces an embedded Flag to id, type and actor, dropping a non-string object', () => {
      const result = AcceptActivity.fromObject({
        actor: 'https://remote.example/calendars/theirs',
        object: {
          id: 'https://example.com/flags/1',
          type: 'Flag',
          actor: 'https://example.com/calendars/mycal',
          object: { id: 'https://remote.example/events/1', type: 'Event' },
          content: 'report text',
          tag: [{ type: 'Hashtag', name: '#spam' }],
          summary: 'summary',
        },
      });
      expect(result?.object).toEqual({
        id: 'https://example.com/flags/1',
        type: 'Flag',
        actor: 'https://example.com/calendars/mycal',
      });
    });

    it('keeps a bare URI object as-is', () => {
      const result = AcceptActivity.fromObject({
        actor: 'https://remote.example/calendars/theirs',
        object: 'https://example.com/calendars/mycal/follows/1',
      });
      expect(result?.object).toBe('https://example.com/calendars/mycal/follows/1');
    });
  });

  describe('IgnoreActivity', () => {
    it('should return null for null / undefined / non-object input', () => {
      expect(IgnoreActivity.fromObject(null as any)).toBeNull();
      expect(IgnoreActivity.fromObject(undefined as any)).toBeNull();
      expect(IgnoreActivity.fromObject('string' as any)).toBeNull();
      expect(IgnoreActivity.fromObject(123 as any)).toBeNull();
    });

    it('should return null when actor is missing or not a string', () => {
      expect(IgnoreActivity.fromObject({
        object: { type: 'Join', actor: 'https://example.com/users/2' },
      })).toBeNull();
      expect(IgnoreActivity.fromObject({
        actor: { id: 'https://example.com/users/1' },
        object: { type: 'Join', actor: 'https://example.com/users/2' },
      })).toBeNull();
    });

    it('should return null when object is missing', () => {
      expect(IgnoreActivity.fromObject({
        actor: 'https://example.com/calendars/mycal',
      })).toBeNull();
    });

    it('constructs an Ignore embedding the reduced object with a deterministic id and Ignore type', () => {
      const join = {
        id: 'https://remote.example/activities/join/1',
        type: 'Join',
        actor: 'https://remote.example/users/bob',
        object: 'https://example.com/calendars/mycal/events/e1',
        content: 'peer-supplied payload',
      };
      const ignore = new IgnoreActivity('https://example.com/calendars/mycal', join);

      expect(ignore.type).toBe('Ignore');
      expect(ignore.actor).toBe('https://example.com/calendars/mycal');
      expect(ignore.object).toEqual({
        id: 'https://remote.example/activities/join/1',
        type: 'Join',
        actor: 'https://remote.example/users/bob',
      });
      expect(ignore.id).toMatch(/^https:\/\/example\.com\/calendars\/mycal\/ignores\/[0-9a-f-]+$/);
    });

    it('is never public: does not address as:Public and preserves direct `to` through fromObject', () => {
      const result = IgnoreActivity.fromObject({
        actor: 'https://example.com/calendars/mycal',
        object: { type: 'Join', actor: 'https://remote.example/users/bob', object: 'https://example.com/calendars/mycal' },
        id: 'https://example.com/calendars/mycal/ignores/1',
        to: ['https://remote.example/users/bob'],
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Ignore');
      expect(result?.id).toBe('https://example.com/calendars/mycal/ignores/1');
      expect(result?.to).toEqual(['https://remote.example/users/bob']);
      expect(result?.to).not.toContain(PUBLIC_URI);

      const serialized = result!.toObject();
      expect(serialized.to).toEqual(['https://remote.example/users/bob']);
      expect(serialized.cc ?? []).not.toContain(PUBLIC_URI);
      expect(serialized['@context']).toEqual([
        'https://www.w3.org/ns/activitystreams',
        'https://w3id.org/fep/8a8e',
        { pavillion: 'https://pavillion.social/ns/activitypub#', sc: 'http://schema.org#' },
      ]);
    });
    // The persisted inbox row is the whole outcome of an inbound Ignore, so
    // fromObject keeps only the ignored activity's identity (plus its actor,
    // which outbox delivery reads for the reply recipient) — never the
    // peer's full embedded payload.
    it('reduces an embedded object to id, type and actor', () => {
      const result = IgnoreActivity.fromObject({
        actor: 'https://example.com/calendars/mycal',
        id: 'https://example.com/calendars/mycal/ignores/2',
        object: {
          '@context': 'https://www.w3.org/ns/activitystreams',
          id: 'https://remote.example/activities/join/1',
          type: 'Join',
          actor: 'https://remote.example/users/bob',
          object: 'https://example.com/calendars/mycal/events/e1',
          summary: 'x'.repeat(10_000),
          nested: { deep: {} },
        },
      });
      expect(result?.object).toEqual({
        id: 'https://remote.example/activities/join/1',
        type: 'Join',
        actor: 'https://remote.example/users/bob',
      });
    });

    it('keeps a bare URI object as-is', () => {
      const result = IgnoreActivity.fromObject({
        actor: 'https://example.com/calendars/mycal',
        object: 'https://remote.example/activities/join/1',
      });
      expect(result?.object).toBe('https://remote.example/activities/join/1');
    });

    it('copies a valid published timestamp and ignores an invalid one', () => {
      const valid = IgnoreActivity.fromObject({
        actor: 'https://example.com/calendars/mycal',
        object: 'https://remote.example/activities/join/1',
        published: '2026-08-01T12:00:00Z',
      });
      expect(valid?.published?.toISOString()).toBe('2026-08-01T12:00:00.000Z');

      const invalid = IgnoreActivity.fromObject({
        actor: 'https://example.com/calendars/mycal',
        object: 'https://remote.example/activities/join/1',
        published: 'not-a-date',
      });
      expect(invalid?.published).toBeNull();
    });
  });

  describe('JoinActivity', () => {
    it('should return null for null / undefined / non-object input', () => {
      expect(JoinActivity.fromObject(null as any)).toBeNull();
      expect(JoinActivity.fromObject(undefined as any)).toBeNull();
      expect(JoinActivity.fromObject('string' as any)).toBeNull();
    });

    it('should return null when actor is missing or object is missing', () => {
      expect(JoinActivity.fromObject({ object: 'https://example.com/calendars/mycal' })).toBeNull();
      expect(JoinActivity.fromObject({ actor: 'https://remote.example/users/bob' })).toBeNull();
    });

    it('creates a Join with valid input, preserving id and object', () => {
      const result = JoinActivity.fromObject({
        actor: 'https://remote.example/users/bob',
        object: 'https://example.com/calendars/mycal/events/e1',
        id: 'https://remote.example/activities/join/1',
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Join');
      expect(result?.actor).toBe('https://remote.example/users/bob');
      expect(result?.object).toBe('https://example.com/calendars/mycal/events/e1');
      expect(result?.id).toBe('https://remote.example/activities/join/1');
    });
  });

  describe('UndoActivity.targetIdOf', () => {
    it('returns a URI string unchanged', () => {
      expect(UndoActivity.targetIdOf('https://example.com/activities/follow/1'))
        .toBe('https://example.com/activities/follow/1');
    });

    it('returns the id of an embedded activity', () => {
      expect(UndoActivity.targetIdOf({ id: 'https://example.com/activities/follow/1', type: 'Follow' }))
        .toBe('https://example.com/activities/follow/1');
    });

    it('returns null when neither shape yields a string id', () => {
      expect(UndoActivity.targetIdOf(undefined)).toBeNull();
      expect(UndoActivity.targetIdOf(null)).toBeNull();
      expect(UndoActivity.targetIdOf('')).toBeNull();
      expect(UndoActivity.targetIdOf(123)).toBeNull();
      expect(UndoActivity.targetIdOf({ type: 'Follow' })).toBeNull();
      expect(UndoActivity.targetIdOf({ id: { nested: true } })).toBeNull();
      expect(UndoActivity.targetIdOf({ id: '' })).toBeNull();
    });
  });

  describe('UndoActivity', () => {
    it('should return null for null input', () => {
      const result = UndoActivity.fromObject(null as any);
      expect(result).toBeNull();
    });

    it('should return null for undefined input', () => {
      const result = UndoActivity.fromObject(undefined as any);
      expect(result).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(UndoActivity.fromObject('string' as any)).toBeNull();
      expect(UndoActivity.fromObject(123 as any)).toBeNull();
    });

    it('should return null when actor is missing', () => {
      const result = UndoActivity.fromObject({
        object: 'https://example.com/activities/follow/1',
      });
      expect(result).toBeNull();
    });

    it('should return null when actor is not a string', () => {
      const result = UndoActivity.fromObject({
        actor: { id: 'https://example.com/users/1' },
        object: 'https://example.com/activities/follow/1',
      });
      expect(result).toBeNull();
    });

    it('should return null when object is missing', () => {
      const result = UndoActivity.fromObject({
        actor: 'https://example.com/users/1',
      });
      expect(result).toBeNull();
    });

    it('should preserve an embedded activity object and derive the id from its id', () => {
      // Mastodon inlines the activity being undone rather than referencing
      // it, and our own outbound Undo(Follow) does the same. The outbox
      // rebuilds the activity through fromObject before delivery, so the
      // embedded shape must survive the round trip.
      const embedded = {
        id: 'https://example.com/activities/follow/1',
        type: 'Follow',
        actor: 'https://example.com/users/1',
        object: 'https://other.example/calendars/cal',
      };
      const result = UndoActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: embedded,
      });
      expect(result).not.toBeNull();
      expect(result?.object).toEqual(embedded);
      expect(result?.id).toBe('https://example.com/activities/follow/1/undo');
    });

    it('should accept an embedded activity in the constructor and keep the id scheme', () => {
      const embedded = {
        id: 'https://example.com/calendars/cal/follows/1',
        type: 'Follow',
        actor: 'https://example.com/calendars/cal',
        object: 'https://other.example/calendars/cal',
      };
      const activity = new UndoActivity('https://example.com/calendars/cal', embedded);
      expect(activity.object).toEqual(embedded);
      expect(activity.id).toBe('https://example.com/calendars/cal/follows/1/undo');
      expect(activity.toObject().object).toEqual(embedded);
    });

    it('should take the id {targetId}/undo for a target given by id', () => {
      // ActivityPubService.readOutbox finds an undone outbox row by probing
      // for `{id}/undo`; a different id scheme would silently re-expose
      // withdrawn reposts in the public outbox.
      const activity = new UndoActivity(
        'https://example.com/calendars/cal',
        'https://example.com/calendars/cal/shares/1',
      );
      expect(activity.id).toBe('https://example.com/calendars/cal/shares/1/undo');
    });

    it('should return null when an embedded object carries no string id', () => {
      expect(UndoActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { type: 'Follow' },
      })).toBeNull();
      expect(UndoActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: { id: 42, type: 'Follow' },
      })).toBeNull();
      expect(UndoActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 123,
      })).toBeNull();
    });

    it('should create activity with valid input', () => {
      const result = UndoActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 'https://example.com/activities/follow/1',
        id: 'https://example.com/activities/undo/1',
        to: ['https://example.com/users/2'],
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Undo');
      expect(result?.actor).toBe('https://example.com/users/1');
      expect(result?.object).toBe('https://example.com/activities/follow/1');
      expect(result?.id).toBe('https://example.com/activities/undo/1');
      expect(result?.to).toEqual(['https://example.com/users/2']);
    });

    it('should handle missing to field', () => {
      const result = UndoActivity.fromObject({
        actor: 'https://example.com/users/1',
        object: 'https://example.com/activities/follow/1',
      });
      expect(result).not.toBeNull();
      expect(result?.type).toBe('Undo');
      // The base class initializes 'to' as an empty array
      expect(result?.to).toEqual([]);
    });
  });
});

describe('ActivityPubActivity.addressPublic', () => {
  it('addresses Announce activities to as:Public with followers in cc and stamps published', () => {
    const before = Date.now();
    const activity = new AnnounceActivity(
      'https://example.com/calendars/cal',
      'https://example.com/calendars/cal/events/abc',
    ).addressPublic('https://example.com/calendars/cal/followers');
    const after = Date.now();

    expect(activity.to).toEqual([PUBLIC_URI]);
    expect(activity.cc).toEqual(['https://example.com/calendars/cal/followers']);
    expect(activity.published).toBeInstanceOf(Date);
    expect(activity.published!.getTime()).toBeGreaterThanOrEqual(before);
    expect(activity.published!.getTime()).toBeLessThanOrEqual(after);
  });

  it('emits to/cc/published in the serialized activity body', () => {
    const activity = new AnnounceActivity(
      'https://example.com/calendars/cal',
      'https://example.com/calendars/cal/events/abc',
    ).addressPublic('https://example.com/calendars/cal/followers');

    const serialized = activity.toObject();
    expect(serialized.to).toEqual([PUBLIC_URI]);
    expect(serialized.cc).toEqual(['https://example.com/calendars/cal/followers']);
    expect(serialized.published).toBeInstanceOf(Date);
  });
});

describe('quietAddressing', () => {
  it('puts the followers collection in to and as:Public in cc', () => {
    expect(quietAddressing('https://example.com/calendars/cal/followers')).toEqual({
      to: ['https://example.com/calendars/cal/followers'],
      cc: [PUBLIC_URI],
    });
  });
});

describe('ActivityPubActivity.addressForAudience', () => {
  const followersUrl = 'https://example.com/calendars/cal/followers';

  it.each([
    { audience: 'open' as const, to: [PUBLIC_URI], cc: [followersUrl] },
    { audience: 'not_open' as const, to: [followersUrl], cc: [PUBLIC_URI] },
  ])('addresses an activity for a $audience event and stamps published', ({ audience, to, cc }) => {
    const activity = new DeleteActivity(
      'https://example.com/calendars/cal',
      'https://example.com/calendars/cal/events/abc',
    );

    expect(activity.addressForAudience(followersUrl, audience)).toBe(activity);

    expect(activity.to).toEqual(to);
    expect(activity.cc).toEqual(cc);
    expect(activity.published).toBeInstanceOf(Date);
  });
});

describe('ActivityPubActor.followersUrl', () => {
  it('returns the followers collection under the calendar\'s actor URL', () => {
    const calendar = Calendar.fromObject({ id: 'cal-id', urlName: 'events' });

    expect(ActivityPubActor.followersUrl(calendar))
      .toBe(`https://${config.get<string>('domain')}/calendars/events/followers`);
  });
});
