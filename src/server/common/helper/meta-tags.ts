/**
 * Meta-tags helper: URL parser and OG/Twitter Card data builder.
 *
 * NOTE: This is intentionally the only helper in server/common that depends on
 * a domain-level interface (PublicCalendarInterface). The dependency is injected
 * at runtime via the PublicInterfaceHolder pattern so that the helper remains
 * testable and the coupling is explicit. This design was chosen because meta-tag
 * generation requires cross-domain data (calendar + event + configuration) and
 * the alternative -- duplicating the logic inside a domain -- would scatter
 * presentation concerns across domain boundaries.
 */

import { DateTime } from 'luxon';

import PublicCalendarInterface from '@/server/public/interface/index';
import { CalendarEvent, CalendarEventSchedule } from '@/common/model/events';
import { TranslatedModel, TranslatedContentModel } from '@/common/model/model';
import { DEFAULT_LANGUAGE_CODE, getDefaultEnabledLanguageCodes } from '@/common/i18n/languages';
import { stripLocalePrefix } from '@/common/i18n/locale-url';
import { isReservedRouteSegment } from '@/common/routing/reserved-segments';
import { INSTANCE_SLUG_PATTERN, parseInstanceSlug } from '@/common/utils/instance-slug';
import { createLogger } from '@/server/common/helper/logger';
import { looksLikeUuid } from '@/server/common/helper/uuid';

const logger = createLogger('meta-tags');

/**
 * Mutable holder for the public calendar interface reference.
 * Set once during app bootstrap; consumed by buildEventMetaTags.
 */
export type PublicInterfaceHolder = { current: PublicCalendarInterface | null };

/**
 * Data structure returned by buildEventMetaTags for rendering OG/Twitter meta tags.
 */
export interface MetaTagData {
  title: string;
  description: string;
  image: string | null;
  /**
   * Alt text for `image`. Absent, never '', when the image is decorative or
   * there is no image -- an empty og:image:alt would claim an empty
   * description, where omitting the tag is the honest signal (as the AS2
   * emitter does, see DEC-014).
   */
  imageAlt?: string;
  url: string;
  type: string;
  siteName: string;
}

/**
 * Parsed parameters from a public event page URL.
 */
export interface EventPageParams {
  calendarUrlName: string;
  eventId: string;
  /**
   * The UTC yyyymmdd-hhmm instance slug when the path addresses a specific
   * occurrence. See @/common/utils/instance-slug for format details.
   */
  instanceStartTime?: string;
}

/**
 * Regex for public event page paths, applied after any locale prefix is removed.
 *
 * Per DEC-018 a calendar occupies a root segment, so the pattern anchors on the
 * calendar name itself rather than on a namespace prefix. It is deliberately
 * locale-free: `/:calendar/events/:id` and `/:lang/:calendar/events/:id` are the
 * same shape with an optional leading segment, and no regex can tell a locale
 * from a two-letter calendar name. parseEventPageParams resolves that with
 * stripLocalePrefix, which validates the code against the supported languages.
 *
 * Segment length caps defend against pathological URLs reaching the lookup
 * layer: calendarUrlName capped at 64 chars (matches calendar.url_name column
 * limit), eventId capped at 36 chars (UUID length, with the shape itself checked
 * in parseEventPageParams). The instance segment, when present, must match
 * INSTANCE_SLUG_PATTERN exactly, so the SSR parser and the site router agree on
 * which paths carry an occurrence.
 *
 * A single trailing slash is accepted. The site SPA's router is not in strict
 * mode, so `/cal/events/:id/` renders the event page; rejecting it here would
 * serve that page with no meta tags at all -- silent degradation on a link shape
 * that copy-paste and link builders produce routinely. The canonical URL built
 * downstream is always the slash-free form, so the two spellings converge.
 */
const EVENT_PAGE_RE = new RegExp(`^/([^/]{1,64})/events/([^/]{1,36})(?:/(${INSTANCE_SLUG_PATTERN}))?/?$`, 'i');

/**
 * Parses a public event page URL path into its component parts.
 *
 * Supports paths with or without a locale prefix and with or without
 * a timestamp-slug instance segment:
 *   /:calendar/events/:eventId
 *   /:calendar/events/:eventId/:yyyymmdd-hhmm
 *   /fr/:calendar/events/:eventId
 *   /fr/:calendar/events/:eventId/:yyyymmdd-hhmm
 *
 * The retired /view/ shape (DEC-018) does not match; the server redirects those
 * paths before a page is ever rendered for them.
 *
 * Two ordering rules matter here:
 *
 * 1. The locale prefix is stripped *before* the reservation check, because
 *    isReservedRouteSegment answers true for locale codes as well as for the
 *    literal reserved segments -- checking first would reject every /fr/... path.
 * 2. The reservation check is a routing disposition, not name validation. It
 *    keeps /api/events/x and /admin/events/x from resolving as event pages, and
 *    mirrors the server route table's exclusions so SSR meta tags agree with
 *    whatever the router would have served. The router's counterpart is
 *    RESERVED_FIRST_SEGMENT_PATTERN (with LOCALE_SEGMENT_PATTERN) in
 *    src/server/app_routes.ts, built from getSupportedLanguageCodes -- the set
 *    isValidLanguageCode answers from -- so both decide "is this a locale?"
 *    from one source. It is not the DEC-018 rule-4
 *    lookup gate: calendar resolution still happens in getCalendarByName on the
 *    shape rule alone.
 *
 * At most one locale prefix is removed, so the caller must pass a path that has
 * not already been stripped -- `req.path`, not a pre-stripped remainder. Two
 * strips over `/fr/es/cal/events/:id` would yield `cal`'s event page, and a
 * once-stripped path is indistinguishable here from a legitimate `/es/cal/...`,
 * so the contract cannot be enforced from inside this function.
 *
 * Percent-encoding is deliberately not decoded, matching Express, which matches
 * routes on the raw pathname. `/%61dmin/events/:id` therefore parses -- the
 * reservation check does not fire on the encoded spelling and this function
 * returns `calendarUrlName: '%61dmin'` verbatim. What makes that harmless is one
 * layer up, not here: buildEventMetaTags hands the name to getCalendarByName,
 * which gates on isResolvableCalendarUrlName and returns null before issuing a
 * query, so the request emits no meta tags and reaches no row. That gate in
 * src/server/calendar/service/calendar.ts is load-bearing for this argument;
 * both halves are pinned by tests.
 *
 * @param path - The URL path to parse; pass req.path, not a locale-stripped path
 * @returns Parsed parameters or null if the path does not match
 */
export function parseEventPageParams(path: string): EventPageParams | null {
  const { path: unprefixedPath } = stripLocalePrefix(path);

  const match = unprefixedPath.match(EVENT_PAGE_RE);
  if (!match) {
    return null;
  }

  const calendarUrlName = match[1];
  if (isReservedRouteSegment(calendarUrlName)) {
    return null;
  }

  // The event id addresses a uuid column. Without a shape check a junk id
  // reaches Postgres as `where: { id: 'zzzz' }`, which raises and unwinds to the
  // warn-and-degrade handler in buildEventMetaTags -- one DB error and one log
  // line per request, on a route with no rate limiter. looksLikeUuid rather than
  // isValidUuidV4: this guards a column, and an id minted by a federated peer
  // need not carry v4 bits.
  const eventId = match[2];
  if (!looksLikeUuid(eventId)) {
    return null;
  }

  const result: EventPageParams = {
    calendarUrlName,
    eventId,
  };

  if (match[3]) {
    result.instanceStartTime = match[3];
  }

  return result;
}

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&#x2F;': '/',
  '&nbsp;': ' ',
};

/**
 * Decodes common HTML entities to their character equivalents.
 */
function decodeHtmlEntities(text: string): string {
  // One pass, so a decoded '&' is never re-read as the start of another entity.
  return text.replace(/&(?:amp|lt|gt|quot|#39|#x27|#x2F|nbsp);/g, (entity) => HTML_ENTITIES[entity]);
}

/**
 * Strips all HTML tags from a string.
 *
 * A single linear pass. The equivalent regex, /<[^>]*>/g, is quadratic on
 * input with many '<' and no '>', and this runs synchronously on the web
 * event loop for every anonymous view. A '<' with no later '>' is kept as
 * literal text, along with everything after it, as the regex would.
 */
function stripHtmlTags(text: string): string {
  let result = '';
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf('<', pos);
    if (open === -1) {
      break;
    }
    const close = text.indexOf('>', open + 1);
    if (close === -1) {
      break;
    }
    result += text.slice(pos, open);
    pos = close + 1;
  }
  return result + text.slice(pos);
}

/** Character budget for the whole description, date prefix included. */
const DESCRIPTION_BUDGET = 200;
const ELLIPSIS = '…';
const DATE_SEPARATOR = ' · ';
const DATE_PREFIX_FORMAT: Intl.DateTimeFormatOptions = {
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
};

/**
 * Reduces a raw description to plain text: strip tags, decode entities,
 * collapse whitespace, trim. The result is unescaped -- the template escapes
 * it at output -- so later truncation can never split an entity.
 *
 * @param raw - The raw description string (may contain HTML)
 * @returns Plain-text description
 */
function toPlainText(raw: string): string {
  // Strip first: an escaped '&lt;' is author text, not markup, and must
  // survive. The template escapes the description on output.
  const stripped = stripHtmlTags(raw);
  const decoded = decodeHtmlEntities(stripped);
  return decoded.replace(/\s+/g, ' ').trim();
}

/**
 * Cuts plain text to `budget` characters at a word boundary, ending in an
 * ellipsis that counts toward the budget. A token that cannot fit whole (a
 * bare long URL, say) is dropped rather than split, so the result may be ''.
 *
 * Expects whitespace already collapsed to single spaces by toPlainText.
 */
function truncateAtWord(text: string, budget: number): string {
  if (text.length <= budget) {
    return text;
  }
  const room = budget - ELLIPSIS.length;
  if (room <= 0) {
    return '';
  }
  // Look one character past the room: a space there means the last word
  // ends exactly at the limit and is kept whole.
  const lastSpace = text.slice(0, room + 1).lastIndexOf(' ');
  if (lastSpace <= 0) {
    return '';
  }
  return text.slice(0, lastSpace) + ELLIPSIS;
}

/**
 * Composes the description from an optional date prefix and plain text,
 * within DESCRIPTION_BUDGET. The prefix is never cut; only the text is.
 */
function composeDescription(datePrefix: string | null, text: string): string {
  if (!datePrefix) {
    return truncateAtWord(text, DESCRIPTION_BUDGET);
  }
  const head = datePrefix + DATE_SEPARATOR;
  const body = truncateAtWord(text, DESCRIPTION_BUDGET - head.length);
  return body ? head + body : datePrefix;
}

/**
 * Formats an instant in the given zone and language, labelled with the zone's
 * short name. Returns null rather than "Invalid DateTime" when the zone or the
 * instant does not yield a valid date.
 */
function formatDatePrefix(start: DateTime, zone: string, language: string): string | null {
  const localized = start.setZone(zone).setLocale(language);
  if (!localized.isValid) {
    return null;
  }
  return localized.toLocaleString(DATE_PREFIX_FORMAT);
}

/**
 * Picks the instant a link preview states for an event.
 *
 * - An occurrence page states its own occurrence.
 * - An undated event that recurs or has several dates states its next stored
 *   occurrence that is not cancelled. Hidden and shown cancellations are
 *   skipped without trace, and with no such occurrence stored it states
 *   nothing, so a preview never reveals a hidden date (DEC-023). A failed
 *   lookup is caught here so the rest of the meta tags survive it.
 * - An undated one-off (a single date, no recurrence) states its start, unless a cancellation row (hidden or
 *   shown) sits on that start or any cancellation repeats. A repeating one
 *   could cover the start, and its rule is not expanded here to find out.
 */
async function resolvePreviewStart(
  iface: PublicCalendarInterface,
  event: CalendarEvent,
  base: CalendarEventSchedule,
  instanceStart: DateTime | null,
): Promise<DateTime | null> {
  if (instanceStart) {
    return instanceStart;
  }

  // Derived from schedules: CalendarEvent.isRecurring is filled only by the
  // public API projection, never by getEventById.
  const schedules = event.schedules ?? [];
  const dates = schedules.filter(s => !s.isExclusion);
  const isOneOff = dates.length === 1 && !dates[0].frequency;
  if (!isOneOff) {
    try {
      return await iface.findNextStoredOccurrence(event, DateTime.utc());
    }
    catch (err) {
      logger.warn({ err, eventId: event.id }, 'Failed to look up the next occurrence for meta tags');
      return null;
    }
  }

  const baseStart = base.startDate!;
  const cancelled = schedules.some(s =>
    s.isExclusion && (s.frequency || s.startDate?.toMillis() === baseStart.toMillis()),
  );
  return cancelled ? null : baseStart;
}

/**
 * Builds the date prefix for a link preview: the previewed instant in the
 * base schedule's zone (a crawler has no viewer zone, so DEC-023's
 * viewer-zone rule cannot apply, and the process zone is never used), in the
 * resolved supported language. Null when there is no date to state, no valid
 * zone, or no valid formatted date.
 */
async function buildDatePrefix(
  iface: PublicCalendarInterface,
  event: CalendarEvent,
  instanceStart: DateTime | null,
  resolvedLocale: string | null,
): Promise<string | null> {
  const base = event.baseSchedule();
  const zone = base?.startDate?.zoneName;
  if (!base || !zone) {
    return null;
  }

  const start = await resolvePreviewStart(iface, event, base, instanceStart);
  if (!start) {
    return null;
  }

  const language = resolvedLocale && getDefaultEnabledLanguageCodes().includes(resolvedLocale)
    ? resolvedLocale
    : DEFAULT_LANGUAGE_CODE;
  return formatDatePrefix(start, zone, language);
}

/**
 * Resolves the best available content locale for a translated model.
 *
 * Validates the requested locale against enabled language codes, falling back
 * to the default language code. If the model has no content for the resolved
 * locale, falls back to the first available language that has content.
 *
 * This is a row selector: the caller reads the name and description off the
 * row for the locale returned here. `hasContentFn` is therefore always the
 * model's `hasContent`, which selects on the fields a row consumer renders
 * rather than on "does this row hold anything at all" — a language whose row
 * carries only alt text is skipped rather than resolved to and rendered as an
 * empty title. See `TranslatedContentModel.hasDisplayContent`.
 *
 * @param hasContentFn - Function to check if content exists for a locale
 * @param getLanguagesFn - Function to get all available content languages
 * @param requestedLocale - The locale requested by the client
 * @returns The best available locale string, or null if no content exists
 */
function resolveContentLocale(
  hasContentFn: (lang: string) => boolean,
  getLanguagesFn: () => string[],
  requestedLocale: string,
): string | null {
  const enabledCodes = getDefaultEnabledLanguageCodes();

  // Validate requested locale; fall back to default
  const locale = enabledCodes.includes(requestedLocale)
    ? requestedLocale
    : DEFAULT_LANGUAGE_CODE;

  if (hasContentFn(locale)) {
    return locale;
  }

  // Fall back to the first available language that carries display content.
  // `getLanguagesFn` lists every stored row, including ones holding only alt
  // text, so the same `hasContentFn` check the requested locale went through is
  // applied here too — otherwise the fallback reintroduces exactly the blank
  // title and description that check exists to avoid.
  const available = getLanguagesFn();
  const usable = available.find(lang => hasContentFn(lang));
  if (usable) {
    return usable;
  }

  return null;
}

/**
 * Resolves a single translated field per field rather than off a selected row.
 *
 * Server twin of the site's `localizedField`: the requested locale's non-empty
 * value, else English, else the first language with one, else ''. Whitespace
 * counts as empty; the chosen value is returned as stored. Kept in step with
 * that composable so the card and the page agree on whether an image is
 * described and by which language's text.
 */
function resolveField<T extends TranslatedContentModel>(
  model: TranslatedModel<T> | null | undefined,
  field: keyof T & string,
  requestedLocale: string,
): string {
  if (!model) return '';

  const languages = model.getLanguages();
  const valueFor = (language: string): string => {
    if (!languages.includes(language)) return '';
    const value = model.content(language)[field];
    return typeof value === 'string' && value.trim() !== '' ? value : '';
  };

  return valueFor(requestedLocale)
    || valueFor(DEFAULT_LANGUAGE_CODE)
    || languages.map(valueFor).find(value => value !== '')
    || '';
}

/**
 * Builds OpenGraph/Twitter Card meta tag data for a public event page.
 *
 * Fetches the calendar and event (or event instance) via the public interface,
 * resolves the best locale for content, builds the description (the event's
 * date and zone label, then its plain text, cut at a word within 200
 * characters), resolves the image URL, and constructs the canonical URL.
 *
 * Wrapped in a 2-second timeout and try/catch -- returns null on any failure
 * so that pages degrade gracefully to no meta tags rather than erroring. The
 * timeout bounds asynchronous waits only: its timer cannot preempt synchronous
 * work. An undated page expands no recurrence: the date of an event that recurs
 * or has several dates is read from its stored occurrences. A lookup that throws
 * only drops the date, not the meta tags.
 *
 * @param publicInterface - Holder containing the public calendar interface
 * @param params - Parsed event page parameters from parseEventPageParams
 * @param locale - Requested locale for content resolution
 * @param baseUrl - Base URL of the instance (e.g. https://example.com)
 * @returns MetaTagData object or null on failure/timeout
 */
export async function buildEventMetaTags(
  publicInterface: PublicInterfaceHolder,
  params: EventPageParams,
  locale: string,
  baseUrl: string,
): Promise<MetaTagData | null> {
  const TIMEOUT_MS = 2000;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), TIMEOUT_MS);
  });

  try {
    return await Promise.race([
      buildMetaTagsInternal(publicInterface, params, locale, baseUrl),
      timeoutPromise,
    ]);
  }
  catch (err) {
    logger.warn({ err, params }, 'Failed to build event meta tags');
    return null;
  }
  finally {
    clearTimeout(timer);
  }
}

/**
 * Internal implementation of meta tag building (without timeout wrapper).
 */
async function buildMetaTagsInternal(
  publicInterface: PublicInterfaceHolder,
  params: EventPageParams,
  locale: string,
  baseUrl: string,
): Promise<MetaTagData | null> {
  if (!publicInterface.current) {
    logger.warn('Public interface not initialized');
    return null;
  }

  const iface = publicInterface.current;

  // Fetch calendar
  const calendar = await iface.getCalendarByName(params.calendarUrlName);
  if (!calendar) {
    return null;
  }

  // Fetch event or instance
  let event: CalendarEvent;
  let instanceStart: DateTime | null = null;
  if (params.instanceStartTime) {
    const startTime = parseInstanceSlug(params.instanceStartTime);
    if (!startTime) {
      return null;
    }
    const instance = await iface.findOrMaterializeInstanceWithDetails(
      params.eventId,
      startTime,
    );
    if (!instance) {
      return null;
    }
    event = instance.event;
    instanceStart = instance.start;
  }
  else {
    const found = await iface.getEventById(params.eventId);
    if (!found) {
      return null;
    }
    event = found;
  }

  // Resolve content locale
  const resolvedLocale = resolveContentLocale(
    (lang) => event.hasContent(lang),
    () => event.getLanguages(),
    locale,
  );

  // Build title and description
  let title = '';
  let description = '';

  if (resolvedLocale) {
    const eventContent = event.content(resolvedLocale);
    title = eventContent.name || '';
    description = eventContent.description || '';
  }

  // Compose the description: the date prefix, then the plain text, cut to
  // the budget. The template escapes the result at output.
  const datePrefix = await buildDatePrefix(iface, event, instanceStart, resolvedLocale);
  const composedDescription = composeDescription(datePrefix, toPlainText(description));

  // Resolve site name from calendar content
  let siteName = '';
  const calendarLocale = resolveContentLocale(
    (lang) => calendar.hasContent(lang),
    () => calendar.getLanguages(),
    locale,
  );
  if (calendarLocale) {
    siteName = calendar.content(calendarLocale).name || '';
  }

  // Resolve image URL: event media -> calendar default image -> null. The alt
  // follows whichever image was chosen (the site's resolveImageAlt rule): the
  // calendar's alt describes the calendar default, never the event's own.
  let image: string | null = null;
  let imageAlt = '';
  if (event.media?.id) {
    image = `${baseUrl}/api/v1/media/${event.media.id}`;
    imageAlt = resolveField(event, 'imageAlt', locale);
  }
  else if (calendar.defaultEventImage?.id) {
    image = `${baseUrl}/api/v1/media/${calendar.defaultEventImage.id}`;
    imageAlt = resolveField(calendar, 'imageAlt', locale);
  }

  // Build canonical URL. DEC-018 addresses a calendar at the domain root, and
  // the canonical form carries no locale prefix regardless of the requested one.
  // Spelled by hand rather than via eventPath (the segments are pre-decode; see
  // public-paths.ts); public-url-contract.test.ts pins that the two shapes agree.
  const canonicalPath = params.instanceStartTime
    ? `/${params.calendarUrlName}/events/${params.eventId}/${params.instanceStartTime}`
    : `/${params.calendarUrlName}/events/${params.eventId}`;
  const url = `${baseUrl}${canonicalPath}`;

  return {
    title,
    description: composedDescription,
    image,
    ...(imageAlt ? { imageAlt } : {}),
    url,
    type: 'article',
    siteName,
  };
}
