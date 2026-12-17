/**
 * Maps a failed request to one of a page's fixed translation keys.
 *
 * Only the response's `errorName` is read, and only through the page's own
 * map, so server or exception text never becomes a translation key.
 */
export function errorNameKey(
  error: unknown,
  keys: Record<string, string>,
  fallback = 'unknown_error',
): string {
  const errorName = (error as any)?.response?.data?.errorName;
  if ( typeof errorName === 'string' && Object.hasOwn(keys, errorName) ) {
    return keys[errorName];
  }
  return fallback;
}
