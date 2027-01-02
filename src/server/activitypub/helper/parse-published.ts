/**
 * Reads the `published` time of an inbound activity. Returns null, so that no
 * time is stored, for a missing or unparseable value and for a date PostgreSQL
 * cannot store.
 *
 * PostgreSQL has no year zero, so the date must fall in year 1 (UTC) or later.
 * No upper bound is needed: `timestamptz` reaches past the four-digit years
 * the inbox schema admits.
 */
export function parsePublished(value: string | Date | null | undefined): Date | null {
  if (!value) {
    return null;
  }

  const published = new Date(value);
  // An Invalid Date has a NaN year, which fails this comparison too.
  return published.getUTCFullYear() >= 1 ? published : null;
}
