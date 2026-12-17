import { describe, it, expect } from 'vitest';

import { EVENT_DESCRIPTION_MAX_LENGTH, truncateDescription } from '@/server/calendar/service/description_limit';

describe('truncateDescription', () => {
  it('should cut a description over the limit to exactly the limit', () => {
    const raw = 'a'.repeat(EVENT_DESCRIPTION_MAX_LENGTH) + 'b'.repeat(100);
    expect(truncateDescription(raw)).toBe('a'.repeat(EVENT_DESCRIPTION_MAX_LENGTH));
  });

  it('should leave a description exactly at the limit unchanged', () => {
    const raw = 'a'.repeat(EVENT_DESCRIPTION_MAX_LENGTH);
    expect(truncateDescription(raw)).toBe(raw);
  });

  it('should leave a short description unchanged', () => {
    expect(truncateDescription('Bring a dish to share')).toBe('Bring a dish to share');
  });

  it('should return undefined for undefined', () => {
    expect(truncateDescription(undefined)).toBeUndefined();
  });

  it('should return null for null', () => {
    expect(truncateDescription(null)).toBeNull();
  });

  it('should return a non-string value unchanged', () => {
    const value = { en: 'not a string' };
    expect(truncateDescription(value)).toBe(value);
  });
});
