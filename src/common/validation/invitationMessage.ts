/** Longest personal message that may accompany an invitation or editor notification. */
export const MAX_INVITATION_MESSAGE_LENGTH = 1000;

/**
 * True only for a string of at most MAX_INVITATION_MESSAGE_LENGTH characters.
 */
export function isValidInvitationMessage(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_INVITATION_MESSAGE_LENGTH;
}
