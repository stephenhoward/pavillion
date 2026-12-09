import { describe, it, expect } from 'vitest';
import { MAX_INVITATION_MESSAGE_LENGTH, isValidInvitationMessage } from '@/common/validation/invitationMessage';

describe('isValidInvitationMessage', () => {
  it('accepts a message of exactly the maximum length', () => {
    expect(isValidInvitationMessage('a'.repeat(MAX_INVITATION_MESSAGE_LENGTH))).toBe(true);
  });

  it('accepts an empty string', () => {
    expect(isValidInvitationMessage('')).toBe(true);
  });

  it('rejects a message one character over the maximum', () => {
    expect(isValidInvitationMessage('a'.repeat(MAX_INVITATION_MESSAGE_LENGTH + 1))).toBe(false);
  });

  it('rejects non-string values', () => {
    for (const value of [123, null, undefined, {}, ['a'], true]) {
      expect(isValidInvitationMessage(value)).toBe(false);
    }
  });

  it('caps at 1000 characters', () => {
    expect(MAX_INVITATION_MESSAGE_LENGTH).toBe(1000);
  });
});
