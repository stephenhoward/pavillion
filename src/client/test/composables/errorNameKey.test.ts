import { describe, it, expect } from 'vitest';
import { errorNameKey } from '@/client/composables/errorNameKey';

const KEYS = { RateLimitError: 'rate_limited', OtherError: 'other' };

const withName = (errorName: unknown) => ({ response: { data: { errorName } } });

describe('errorNameKey', () => {
  it('returns the mapped key for a known errorName', () => {
    expect(errorNameKey(withName('RateLimitError'), KEYS)).toBe('rate_limited');
  });

  it('falls back for an unmapped errorName', () => {
    expect(errorNameKey(withName('Nope'), KEYS)).toBe('unknown_error');
  });

  it.each(['constructor', 'toString', '__proto__'])('does not resolve inherited property %s', (name) => {
    expect(errorNameKey(withName(name), KEYS)).toBe('unknown_error');
  });

  it.each([42, null, undefined, {}, ['RateLimitError']])('falls back for non-string errorName %j', (name) => {
    expect(errorNameKey(withName(name), KEYS)).toBe('unknown_error');
  });

  it('falls back with no response', () => {
    expect(errorNameKey({ message: 'RateLimitError' }, KEYS)).toBe('unknown_error');
  });

  it('falls back when response has no data', () => {
    expect(errorNameKey({ response: { status: 500 } }, KEYS)).toBe('unknown_error');
  });

  it('never reads data.error', () => {
    expect(errorNameKey({ response: { data: { error: 'RateLimitError' } } }, KEYS)).toBe('unknown_error');
  });

  it.each([null, undefined, 'RateLimitError', new Error('RateLimitError')])('falls back for %j', (err) => {
    expect(errorNameKey(err, KEYS)).toBe('unknown_error');
  });

  it('uses a custom fallback', () => {
    expect(errorNameKey(null, KEYS, 'error_unknown')).toBe('error_unknown');
  });
});
