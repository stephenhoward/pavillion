import { describe, it, expect } from 'vitest';

import { verifiedOriginMatchesEvent } from '@/server/activitypub/helper/event-origin';

const ORIGIN = 'https://a.example';
const ID = 'https://a.example/calendars/cal/events/1';
const ATTRIBUTED_TO = 'https://a.example/calendars/cal';

describe('verifiedOriginMatchesEvent', () => {
  it('accepts an event whose id and attributedTo are on the verified host', () => {
    expect(verifiedOriginMatchesEvent({ id: ID, attributedTo: ATTRIBUTED_TO }, ORIGIN)).toBe(true);
  });

  it('accepts a matching id when attributedTo is absent', () => {
    expect(verifiedOriginMatchesEvent({ id: ID }, ORIGIN)).toBe(true);
  });

  it('compares normalized hosts, ignoring case, a trailing dot and the port', () => {
    expect(verifiedOriginMatchesEvent({ id: 'https://A.Example.:8443/events/1' }, ORIGIN)).toBe(true);
  });

  it.each([
    ['another host', 'https://b.example/events/1'],
    ['a subdomain of the verified host', 'https://sub.a.example/events/1'],
  ])('rejects an id on %s', (_label, id) => {
    expect(verifiedOriginMatchesEvent({ id, attributedTo: ATTRIBUTED_TO }, ORIGIN)).toBe(false);
  });

  it('rejects an attributedTo on another host', () => {
    expect(verifiedOriginMatchesEvent({ id: ID, attributedTo: 'https://b.example/calendars/cal' }, ORIGIN)).toBe(false);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty', ''],
    ['unparseable', 'not a url'],
  ])('rejects an %s verified origin', (_label, origin) => {
    expect(verifiedOriginMatchesEvent({ id: ID }, origin)).toBe(false);
  });

  it.each([
    ['absent', undefined],
    ['unparseable', 'not a url'],
    ['non-string', [ID]],
  ])('rejects an %s id, even with a matching attributedTo', (_label, id) => {
    expect(verifiedOriginMatchesEvent({ id, attributedTo: ATTRIBUTED_TO }, ORIGIN)).toBe(false);
  });

  it.each([
    ['null', null],
    ['unparseable', 'not a url'],
    ['array', [ATTRIBUTED_TO]],
    ['object', { id: ATTRIBUTED_TO }],
  ])('rejects a present but %s attributedTo', (_label, attributedTo) => {
    expect(verifiedOriginMatchesEvent({ id: ID, attributedTo }, ORIGIN)).toBe(false);
  });

  it('rejects when both sides are unparseable, rather than comparing two empty hosts', () => {
    expect(verifiedOriginMatchesEvent({ id: 'not a url', attributedTo: 'nor this' }, 'not a url')).toBe(false);
  });
});
