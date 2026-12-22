const SECRET_PREFIXES = /(invitations\/|reset-password\/|applications\/confirm\/|email\/confirm\/|reports\/verify\/|auth\/apply\/confirm\/)[^/]+/g;

/**
 * Redacts the path segment that carries a single-use code or token (invitation,
 * password reset, application and email-change confirmation, report
 * verification) so it never reaches the log.
 *
 * @example
 * redactPathSecrets('/api/v1/invitations/abc123') // '/api/v1/invitations/[redacted]'
 */
export function redactPathSecrets(path: string): string {
  return path.replace(SECRET_PREFIXES, '$1[redacted]');
}
