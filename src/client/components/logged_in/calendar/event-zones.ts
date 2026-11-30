/**
 * Time zone options for the event editor's single per-event zone select.
 */

/**
 * Offered when the engine has no Intl.supportedValuesOf.
 */
const FALLBACK_TIMEZONES = [
  'Africa/Cairo',
  'Africa/Johannesburg',
  'Africa/Lagos',
  'Africa/Nairobi',
  'America/Anchorage',
  'America/Argentina/Buenos_Aires',
  'America/Bogota',
  'America/Chicago',
  'America/Denver',
  'America/Halifax',
  'America/Lima',
  'America/Los_Angeles',
  'America/Mexico_City',
  'America/New_York',
  'America/Santiago',
  'America/Sao_Paulo',
  'America/St_Johns',
  'America/Toronto',
  'America/Vancouver',
  'Asia/Bangkok',
  'Asia/Colombo',
  'Asia/Dhaka',
  'Asia/Dubai',
  'Asia/Hong_Kong',
  'Asia/Jakarta',
  'Asia/Karachi',
  'Asia/Kolkata',
  'Asia/Manila',
  'Asia/Seoul',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Asia/Taipei',
  'Asia/Tehran',
  'Asia/Tokyo',
  'Atlantic/Reykjavik',
  'Australia/Adelaide',
  'Australia/Brisbane',
  'Australia/Melbourne',
  'Australia/Perth',
  'Australia/Sydney',
  'Europe/Amsterdam',
  'Europe/Athens',
  'Europe/Berlin',
  'Europe/Brussels',
  'Europe/Dublin',
  'Europe/Helsinki',
  'Europe/Istanbul',
  'Europe/Lisbon',
  'Europe/London',
  'Europe/Madrid',
  'Europe/Moscow',
  'Europe/Oslo',
  'Europe/Paris',
  'Europe/Prague',
  'Europe/Rome',
  'Europe/Stockholm',
  'Europe/Vienna',
  'Europe/Warsaw',
  'Europe/Zurich',
  'Pacific/Auckland',
  'Pacific/Fiji',
  'Pacific/Honolulu',
  'UTC',
];

/**
 * The IANA zones the browser supports, or a representative set when the
 * engine cannot list them.
 */
export const supportedTimezones = (): string[] => {
  if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
    return Intl.supportedValuesOf('timeZone');
  }
  return [...FALLBACK_TIMEZONES];
};

/**
 * The browser's own zone, or 'UTC' when it cannot be read.
 */
export const browserTimezone = (): string => {
  try {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (local) {
      return local;
    }
  }
  catch {
    // Fall through to default
  }
  return 'UTC';
};

/**
 * The zones the select offers: the browser's list, with the zone the event
 * was loaded in placed first when the list lacks it (current engines omit
 * 'UTC', which pre-existing events carry). Offering the stored zone keeps an
 * edit from silently moving the event to another zone.
 */
export const timezoneOptions = (loadedZone: string | null): string[] => {
  const zones = supportedTimezones();
  if (loadedZone && !zones.includes(loadedZone)) {
    return [loadedZone, ...zones];
  }
  return zones;
};

/**
 * Formats an IANA zone for display by replacing underscores with spaces
 * (e.g. "America/New_York" becomes "America/New York").
 */
export const formatTimezone = (tz: string): string => tz.replace(/_/g, ' ');
