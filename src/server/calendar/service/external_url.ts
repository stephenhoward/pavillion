import { InvalidExternalUrlError } from '@/common/exceptions/calendar';

/**
 * Normalizes an optional external URL attached to an event.
 *
 * - null/undefined → null
 * - empty/whitespace → null
 * - > 2048 chars → InvalidExternalUrlError
 * - missing scheme → prepend https:// before parse
 * - non-http(s) scheme (javascript:, data:, ftp:, …) → InvalidExternalUrlError
 * - unparseable → InvalidExternalUrlError
 * - otherwise → `URL.toString()` (canonicalized form)
 */
export function normalizeExternalUrl(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.length > 2048) {
    throw new InvalidExternalUrlError('url too long');
  }
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  }
  catch {
    throw new InvalidExternalUrlError('invalid url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvalidExternalUrlError('only http and https allowed');
  }
  return parsed.toString();
}
