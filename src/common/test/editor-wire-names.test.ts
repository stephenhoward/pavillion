import { describe, it, expect } from 'vitest';
import { CalendarEditorPermissionError, EditorAlreadyExistsError, EditorNotFoundError } from '@/common/exceptions/editor';
import { CalendarNotFoundError } from '@/common/exceptions/calendar';
import { RateLimitError } from '@/common/exceptions/report';
import {
  ValidationError,
  AccountInviteAlreadyExistsError,
  AccountInvitationPermissionError,
} from '@/common/exceptions/base';

// The editors routes send `errorName` and the client rebuilds the exception by
// looking that string up in a map keyed by class identifier. These pins keep a
// class's `name` equal to its identifier so the two sides cannot drift apart.
describe('editor error wire names', () => {
  it.each([
    ['CalendarEditorPermissionError', () => new CalendarEditorPermissionError(), CalendarEditorPermissionError],
    ['EditorAlreadyExistsError', () => new EditorAlreadyExistsError(), EditorAlreadyExistsError],
    ['EditorNotFoundError', () => new EditorNotFoundError(), EditorNotFoundError],
    ['CalendarNotFoundError', () => new CalendarNotFoundError(), CalendarNotFoundError],
    ['RateLimitError', () => new RateLimitError(), RateLimitError],
    ['ValidationError', () => new ValidationError('invalid'), ValidationError],
    ['AccountInviteAlreadyExistsError', () => new AccountInviteAlreadyExistsError(), AccountInviteAlreadyExistsError],
    ['AccountInvitationPermissionError', () => new AccountInvitationPermissionError(), AccountInvitationPermissionError],
  ])('%s instances carry the class name', (_label, make, cls) => {
    expect(make().name).toBe(cls.name);
  });
});
