/**
 * Maximum length of a stored event description, in characters, when the
 * description did not come from an author — an ICS feed or an inbound
 * federation payload. An author's own description is already bounded by the
 * request body size limit. The ceiling is far above any real event
 * description; it exists so a feed or peer cannot store an unbounded value
 * that every listing and federation read then carries.
 */
export const EVENT_DESCRIPTION_MAX_LENGTH = 50_000;

/**
 * Cuts a description that arrived from an ICS feed or a peer to
 * {@link EVENT_DESCRIPTION_MAX_LENGTH}. Callers apply it on untrusted writes
 * only; author writes skip it, so the limit is not an invariant of every
 * stored description.
 *
 * Unlike `sanitizeImageAlt`, which drops an over-long alt text, a description
 * is cut: the leading text of a long description is still useful, while an
 * empty one loses everything the feed or peer sent.
 *
 * @param {T} raw - Description from an untrusted source
 * @returns {T} A string longer than the limit cut to the limit; any other
 *   value (shorter string, null, undefined, non-string) unchanged
 */
export function truncateDescription<T>(raw: T): T {
  if (typeof raw === 'string' && raw.length > EVENT_DESCRIPTION_MAX_LENGTH) {
    return raw.slice(0, EVENT_DESCRIPTION_MAX_LENGTH) as T;
  }
  return raw;
}
