import { describe, it, expect } from 'vitest';
import { activityPubGetHeaders } from '@/server/common/helper/federation-headers';

describe('activityPubGetHeaders', () => {
  it('returns exactly the Accept and User-Agent headers', () => {
    expect(activityPubGetHeaders()).toStrictEqual({
      'Accept': 'application/activity+json',
      'User-Agent': 'Pavillion ActivityPub Server',
    });
  });

  it('returns a fresh object on each call', () => {
    const first = activityPubGetHeaders();
    first.Signature = 'added by a caller';

    expect(activityPubGetHeaders()).not.toBe(first);
    expect(activityPubGetHeaders()).not.toHaveProperty('Signature');
  });
});
