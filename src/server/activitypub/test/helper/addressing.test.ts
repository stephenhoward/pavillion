import { describe, it, expect } from 'vitest';

import { isPublicAddress, isPubliclyAddressed } from '@/server/activitypub/helper/addressing';
import { AS_PUBLIC } from '@/server/activitypub/model/base';

const FOLLOWERS = 'https://peer.example/calendars/source/followers';

const publicTo = { to: [AS_PUBLIC], cc: [FOLLOWERS] };
const publicCc = { to: [FOLLOWERS], cc: [AS_PUBLIC] };
const followersOnly = { to: [FOLLOWERS] };
const emptyAddressing = { to: [], cc: [] };

describe('isPublicAddress', () => {
  it.each([AS_PUBLIC, 'as:Public', 'Public'])('accepts %s', (uri) => {
    expect(isPublicAddress(uri)).toBe(true);
  });

  it.each([FOLLOWERS, '', 'public', `${AS_PUBLIC}/x`])('rejects "%s"', (uri) => {
    expect(isPublicAddress(uri)).toBe(false);
  });
});

describe('isPubliclyAddressed', () => {
  const cases: Array<{ name: string; activity: unknown; object?: unknown; expected: boolean }> = [
    { name: 'treats as:Public in to on both copies as public', activity: publicTo, object: publicTo, expected: true },
    { name: 'treats as:Public in cc on both copies as public', activity: publicCc, object: publicCc, expected: true },
    { name: 'treats the as:Public form as public', activity: { to: ['as:Public'] }, object: { cc: ['as:Public'] }, expected: true },
    { name: 'treats the Public form as public', activity: { to: ['Public'] }, object: { cc: ['Public'] }, expected: true },
    { name: 'reads a string-valued to', activity: { to: AS_PUBLIC }, object: { to: AS_PUBLIC }, expected: true },
    { name: 'treats a followers-only object in a public envelope as not public', activity: publicTo, object: followersOnly, expected: false },
    { name: 'treats a public object in a followers-only envelope as not public', activity: followersOnly, object: publicTo, expected: false },
    { name: 'lets a public object decide when the envelope has empty addressing', activity: emptyAddressing, object: publicTo, expected: true },
    { name: 'lets a followers-only object decide when the envelope has empty addressing', activity: emptyAddressing, object: followersOnly, expected: false },
    { name: 'lets a public envelope decide when the object is unaddressed', activity: publicTo, object: { type: 'Event' }, expected: true },
    { name: 'lets a public envelope decide when the object is a string', activity: publicTo, object: 'https://peer.example/events/1', expected: true },
    { name: 'lets a non-public envelope decide when the object is a string', activity: followersOnly, object: 'https://peer.example/events/1', expected: false },
    { name: 'treats no addressing on either copy as not public', activity: { type: 'Create' }, object: { type: 'Event' }, expected: false },
    { name: 'reads a public activity alone', activity: publicCc, expected: true },
    { name: 'reads a non-public activity alone', activity: followersOnly, expected: false },
    { name: 'ignores as:Public in bto and bcc', activity: { bto: [AS_PUBLIC], bcc: [AS_PUBLIC] }, expected: false },
    { name: 'ignores entries that are not strings', activity: { to: [{ id: AS_PUBLIC }, null, 7], cc: { id: AS_PUBLIC } }, expected: false },
    { name: 'reads the string entries beside malformed ones', activity: { to: [null, 7, AS_PUBLIC] }, expected: true },
    { name: 'counts a copy holding only malformed entries as unaddressed', activity: publicTo, object: { to: [{ id: FOLLOWERS }, null] }, expected: true },
    { name: 'treats a null activity and object as not public', activity: null, object: null, expected: false },
    { name: 'treats an undefined activity and object as not public', activity: undefined, object: undefined, expected: false },
    { name: 'treats a non-object activity and object as not public', activity: 7, object: true, expected: false },
    { name: 'lets the activity decide when the object is null', activity: publicTo, object: null, expected: true },
  ];

  it.each(cases)('$name', ({ activity, object, expected }) => {
    expect(isPubliclyAddressed(activity, object)).toBe(expected);
  });
});
