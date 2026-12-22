import { describe, it, expect } from 'vitest';
import { redactPathSecrets } from '@/server/common/helpers/redact-path';

describe('redactPathSecrets', () => {
  const cases: Array<[string, string]> = [
    ['/api/v1/invitations/CODE123', '/api/v1/invitations/[redacted]'],
    ['/api/v1/invitations/ID/resend', '/api/v1/invitations/[redacted]/resend'],
    ['/api/v1/applications/confirm/TOKEN', '/api/v1/applications/confirm/[redacted]'],
    ['/api/auth/v1/reset-password/CODE', '/api/auth/v1/reset-password/[redacted]'],
    ['/api/auth/v1/email/confirm/TOKEN', '/api/auth/v1/email/confirm/[redacted]'],
    ['/api/v1/calendars/c1/invitations/INV', '/api/v1/calendars/c1/invitations/[redacted]'],
    ['/api/public/v1/reports/verify/TOKEN', '/api/public/v1/reports/verify/[redacted]'],
    ['/auth/apply/confirm/TOKEN', '/auth/apply/confirm/[redacted]'],
    ['/api/v1/events/abc', '/api/v1/events/abc'],
  ];
  for (const [input, expected] of cases) {
    it(`${input} -> ${expected}`, () => {
      expect(redactPathSecrets(input)).toBe(expected);
    });
  }
});
