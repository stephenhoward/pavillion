import config from 'config';
import { decode, encode } from 'he';
import { DateTime } from 'luxon';
import striptags from 'striptags';

import { Calendar } from '@/common/model/calendar';
import { CalendarEvent, CalendarEventSchedule, EventAudience, EventStatus, UrlPrompt, URL_PROMPT_VALUES, isEventAudience } from '@/common/model/events';
import { EventLocation, EventLocationSpace } from '@/common/model/location';
import { ActivityPubActor, ActivityPubObject, AS_PUBLIC, quietAddressing } from '@/server/activitypub/model/base';
import { SeriesObject } from '@/server/activitypub/model/object/series';
import { resolveEventStartTime } from '@/server/activitypub/model/object/start-time';
import { createLogger } from '@/server/common/helper/logger';
import { sanitizeExternalUrlHref } from '@/server/activitypub/helper/url-sanitizer';
import { mapEventCategoriesToFep } from '@/server/activitypub/helper/fep_category_map';
import { mappedContentLanguages } from '@/server/activitypub/helper/content-languages';
import { verifiedOriginMatchesEvent } from '@/server/activitypub/helper/event-origin';
import { instanceHostFromOrigin } from '@/server/common/helper/instance-host';

const logger = createLogger('activitypub');

/**
 * English fallback labels for URL prompt tokens. Emitted in the outbound AS
 * `attachment.name` so non-Pavillion peers (Mobilizon, Gancio) can render a
 * human-readable label. Pavillion peers round-trip the raw enum token via the
 * `pavillion:urlPrompt` extension field.
 */
const URL_PROMPT_EN_LABELS: Record<UrlPrompt, string> = {
  tickets: 'Tickets',
  rsvp: 'RSVP',
  more_info: 'More Information',
  register: 'Register',
};

/**
 * Inbound `eventStatus` values this instance acts on: the bare FEP-8a8e term
 * and the schema.org IRI it expands to, over either scheme.
 */
const INBOUND_EVENT_STATUSES: ReadonlyMap<unknown, EventStatus> = new Map<unknown, EventStatus>([
  ['EventScheduled', 'scheduled'],
  ['https://schema.org/EventScheduled', 'scheduled'],
  ['http://schema.org/EventScheduled', 'scheduled'],
  ['EventCancelled', 'cancelled'],
  ['https://schema.org/EventCancelled', 'cancelled'],
  ['http://schema.org/EventCancelled', 'cancelled'],
]);

/** Longest part of an unrecognized `eventStatus` that is logged. */
const LOGGED_EVENT_STATUS_MAX_LENGTH = 64;

/**
 * Strips HTML tags and decodes HTML entities from a string.
 */
function stripHtmlTags(html: string): string {
  return striptags(decode(html)).trim();
}

/**
 * Reads a peer's value as text: a string as sent, a finite number in its
 * string form, anything else as absent.
 */
function peerText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return Number.isFinite(value) ? String(value) : undefined;
}

/**
 * Reads a peer's language map (`nameMap` and its siblings) as text by
 * language. A value that is not a plain object is an empty map, and an entry
 * that is not text is left out.
 */
function peerTextMap(value: unknown): Record<string, string> {
  const map: Record<string, string> = Object.create(null);
  if (isRecord(value)) {
    for (const [lang, entry] of Object.entries(value)) {
      const text = peerText(entry);
      if (text !== undefined) map[lang] = text;
    }
  }
  return map;
}

/**
 * True for a language-keyed content map: a non-null, non-array object. Arrays
 * and primitives in a content position are malformed and resolve as absent.
 */
function isLanguageKeyedMap(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

/**
 * True for a plain record: a non-null, non-array object. The envelope and its
 * nested objects are read only through this check.
 */
function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalized inbound event parameters produced by
 * {@link EventObject.parseInboundEvent} and consumed by
 * CalendarEvent.fromObject() via the calendar service layer.
 *
 * The key set is closed: the parser builds its result only from the keys
 * declared below, so no other wire key reaches eventParams. Local routing
 * state (`calendarId`, `mediaId`, `locationId`, `repostStatus`, ...) is never
 * taken from a peer; callers set what they need after parsing. The
 * remote-editor envelope is closed the same way, to a subset of these keys
 * (see {@link RemoteEditorParams}).
 */
export interface RemoteEventParams {
  /**
   * Per-language content entries with HTML stripped. Either absent or a
   * non-empty map whose every entry is an object carrying only allow-listed,
   * markup-stripped keys (see `EventObject._sanitizeContentObject`). Malformed
   * content normalizes to absent. Typed loosely because the Pavillion-format branch
   * emits a different key set than the standard ActivityStreams branch.
   */
  content?: Record<string, any>;
  /** Wire-provided category list, passed through unvalidated. */
  categories?: unknown;
  /** Wire-provided series reference, passed through unvalidated. */
  series?: unknown;
  /** Sanitized external link href; null unless paired with a valid urlPrompt. */
  externalUrl: string | null;
  /** Validated URL prompt token; null unless paired with a valid externalUrl. */
  urlPrompt: UrlPrompt | null;
  /**
   * Schedule entries. Wire-supplied values (`pavillion:schedules` or bare
   * `schedules`) pass through unvalidated — not even guaranteed to be an
   * array — so this stays deliberately loose; the synthesized fallback
   * produces `{ start, end? }` ISO-string entries.
   */
  schedules?: any;
  /** AP `published` mapped to the canonical publication timestamp. */
  createdAt?: Date;
  /** `yyyy-MM-dd` string derived from `startTime`; a wire `date` is ignored. */
  date?: string;
  /** EventLocation-shaped object built from `pavillion:place` or flat AS location. */
  location?: Record<string, any>;
  /** EventLocationSpace-shaped object from `pavillion:space` (only when its parent path matches the place id). */
  space?: { originUri?: string; content?: Record<string, any> };
  /**
   * The whole event's status. Present only when the caller passed a verified
   * origin that matches the event's own and the wire value was recognized.
   */
  status?: EventStatus;
  /**
   * Who the event is for, always set: `not_open` when the event is labelled so
   * or was addressed quietly. `open` means "not marked not-open", not
   * "declared open": an unlabelled followers-only event is `open` too.
   */
  audience: EventAudience;
}

/**
 * What {@link EventObject.parseRemoteEditorParams} takes from the
 * remote-editor envelope (`object.eventParams` on a Person-actor Create or
 * Update). The key set is closed and a strict subset of
 * {@link RemoteEventParams}: `content`, `schedules`, `location`, `space`,
 * `externalUrl`, `urlPrompt`. Every key is optional — only what the envelope
 * supplied and the allow-list kept is present, and the inbox overlays exactly
 * those keys onto the parseInboundEvent result.
 */
export type RemoteEditorParams = Partial<Pick<
  RemoteEventParams,
  'content' | 'schedules' | 'location' | 'space' | 'externalUrl' | 'urlPrompt'
>>;

/**
 * Keys a schedule entry in the remote-editor envelope may carry: exactly the
 * keys CalendarEventSchedule.fromObject reads.
 */
const REMOTE_EDITOR_SCHEDULE_KEYS = [
  'id', 'start', 'end', 'eventEndTime', 'timezone', 'frequency', 'interval', 'count', 'byDay', 'isException',
  'hideFromPublic',
] as const;

/** Plain-text location fields a remote-editor envelope may carry. */
const REMOTE_EDITOR_LOCATION_FIELDS = ['name', 'address', 'city', 'state', 'postalCode', 'country'] as const;

class EventObject extends ActivityPubObject {
  type: string = 'Event';
  attributedTo: string;
  date: Date;
  location: LocationObject|string;
  parentEvent: string = '';
  childEvents: string[] = [];
  categories: string[] = [];
  series: string | null = null;
  content: Record<string, APEventContent>;
  schedules: CalendarEventSchedule[];

  private readonly _calendar: Calendar;
  private readonly _event: CalendarEvent;
  private readonly _status: EventStatus;
  private readonly _audience: EventAudience;

  static eventUrl(calendar: Calendar, event: CalendarEvent|string ): string {
    let id = typeof event == 'string'
      ? event
      : event.id;

    return id.match('^https?:\/\/')
      ? id
      : 'https://'+config.get('domain')+'/calendars/'+calendar.urlName+'/events/'+id;
  }

  /**
   * @param calendar - The calendar that owns the event
   * @param event - The event to serialize
   * @param state - The event's status and audience, for a caller whose `event`
   *   may be an older copy than the stored row
   */
  constructor( calendar: Calendar, event: CalendarEvent, state: Pick<CalendarEvent, 'status' | 'audience'> = event ) {
    super();
    this._calendar = calendar;
    this._event = event;
    this._status = state.status;
    this._audience = state.audience;
    this.id = EventObject.eventUrl(calendar,event);

    // Set attributedTo to the calendar's actor URL
    const domain = config.get('domain');
    this.attributedTo = 'https://'+domain+'/calendars/'+calendar.urlName;

    this.date = event.date;
    this.content = event.toObject().content;

    if( event.parentEvent ) {
      this.parentEvent = event.parentEvent.id;
    }

    // Serialize event categories as public API URIs
    if (event.categories && event.categories.length > 0) {
      this.categories = event.categories.map(cat =>
        `https://${domain}/api/public/v1/calendar/${calendar.urlName}/categories/${cat.id}`,
      );
    }

    // Serialize series as AP series Object ID (UUID-based URL)
    if (event.series) {
      this.series = SeriesObject.seriesUrl(calendar, event.series);
    }
  }

  /**
   * Serializes this event as a standard ActivityPub object with AS properties
   * and pavillion:* prefixed extensions for federation.
   *
   * @returns {Record<string, any>} ActivityPub-compatible object
   */
  toActivityPubObject(): Record<string, any> {
    const domain = config.get('domain');
    const event = this._event;
    const calendar = this._calendar;

    // Determine primary language: prefer 'en' if event has en content with a name,
    // otherwise use the first language with a non-empty name
    const primaryLanguage = event._content['en']?.name
      ? 'en'
      : Object.keys(event._content).find(l => event._content[l]?.name) || 'en';

    // Build name from primary language content, inlining fallback search
    const primaryContent = event._content[primaryLanguage];
    let name = primaryContent?.name || 'Untitled Event';
    if (name === 'Untitled Event') {
      for (const lang of Object.keys(event._content)) {
        const c = event._content[lang];
        if (c.name && c.name.trim().length > 0) {
          name = c.name;
          break;
        }
      }
    }

    // Build startTime from the base schedule or fall back to the date field
    const startTime = resolveEventStartTime(event);

    const followersUrl = ActivityPubActor.followersUrl(calendar);
    const addressing = this._audience === 'not_open'
      ? quietAddressing(followersUrl)
      : { to: [AS_PUBLIC], cc: [followersUrl] };

    const result: Record<string, any> = {
      type: this.type,
      id: this.id,
      attributedTo: this.attributedTo,
      name,
      startTime,
      ...addressing,
      // Who the event is for, as the stored token. Always prefixed: a bare
      // `audience` is an ActivityStreams addressing field.
      'sc:audience': { type: 'sc:Audience', 'sc:audienceType': this._audience },
    };

    // published: when the event was originally created (AS 2.0 vocabulary)
    if (event.createdAt) {
      result.published = event.createdAt.toISOString();
    }

    // summary: only when primary-language description is non-empty
    const primaryDescription = primaryContent?.description || '';
    if (primaryDescription.trim().length > 0) {
      result.summary = primaryDescription;
      // content: HTML-wrapped description for interop (Mobilizon, Gancio, Friendica)
      result.content = `<p>${encode(primaryDescription)}</p>`;
    }

    // endTime: the base schedule's eventEndTime if it has one, otherwise
    // synthesize startTime + 1 hour. Only the base schedule's end is used, as
    // in instance expansion.
    const endDateTime = event.baseSchedule()?.eventEndTime;
    if (endDateTime?.isValid) {
      result.endTime = endDateTime.toISO();
    }
    else {
      // Synthesize endTime = startTime + 1 hour; setZone preserves the original offset
      const synthesizedEnd = DateTime.fromISO(startTime, { setZone: true }).plus({ hours: 1 });
      if (synthesizedEnd.isValid) {
        result.endTime = synthesizedEnd.toISO();
        // FEP-8a8e displayEndTime (bare term, see AP_CONTEXT in base.ts): the
        // endTime above is fabricated — the real end time is unknown — so signal
        // FEP-aware peers (Mobilizon, etc.) NOT to present it as fact. Emitted
        // `false` ONLY on this synthesized branch; when a real eventEndTime
        // exists we emit no displayEndTime at all (its FEP default is true).
        result.displayEndTime = false;
      }
    }

    // FEP-8a8e event extension terms (timezone / eventStatus / organizers /
    // joinMode / category), merged at this position so they serialize between
    // endTime and location. displayEndTime is not among them — it is emitted
    // above, inline with the synthesized-endTime branch it qualifies.
    Object.assign(result, this._buildFepExtensions(event));

    // location: emitted as Place with optional PostalAddress; omitted if no location.
    // When a Space is present, the flat `as:Place.name` is concatenated as
    // `Place — Space` in the primary language so non-Pavillion peers (Mobilizon,
    // Mastodon, Gancio) see a sensible flattened label. Pavillion-aware peers
    // ignore the flat surface and read the structured `pavillion:space` extension.
    const locationObj = this._buildLocation(event.location, event.space, primaryLanguage);
    if (locationObj) {
      result.location = locationObj;
    }

    // pavillion:place: Pavillion-native Place extension. Emitted whenever a
    // location is present, with per-language content map carrying name and
    // accessibilityInfo. Wire shape is forward-compatible: today
    // EventLocation.name is single-string, so every content[lang].name carries
    // the same value; when Place names later become translatable, only local
    // storage changes — the wire format does not.
    if (event.location) {
      result['pavillion:place'] = this._buildPavillionPlace(event.location, calendar);
    }

    // pavillion:space: Pavillion-native Space extension. Emitted only when
    // BOTH a location and a space are present — a Space without its parent
    // Place is meaningless on the wire and the inbound parser drops orphans.
    // The space id is anchored under the place id (parent-path prefix
    // `${placeId}/spaces/${spaceId}`) so the inbound parent-path check passes
    // round-trip.
    if (event.location && event.space) {
      result['pavillion:space'] = this._buildPavillionSpace(event.space, calendar);
    }

    // nameMap/summaryMap: only when 2+ languages have mapped content — a
    // non-empty name or description. See mappedContentLanguages for why this is
    // not `isEmpty()`: a language row holding only alt text is content, but it
    // is not content these maps carry.
    const contentLanguages = mappedContentLanguages(event._content);
    if (contentLanguages.length >= 2) {
      // Null-prototype accumulators, for the same reason as altMap below: a
      // language code is attacker-supplied and `__proto__` is a legitimate own
      // key on `_content`. These three are write-only today, so the swallowed
      // write is the only reachable half — a `__proto__` row would silently
      // drop out of the map instead of reaching the wire. Keeping them
      // null-prototype makes the entry an ordinary own property and keeps any
      // future keyed read off the prototype chain.
      const nameMap: Record<string, string> = Object.create(null);
      const summaryMap: Record<string, string> = Object.create(null);
      let hasSummaryEntries = false;

      for (const lang of contentLanguages) {
        const c = event._content[lang];
        if (c.name) {
          nameMap[lang] = c.name;
        }
        if (c.description) {
          summaryMap[lang] = c.description;
          hasSummaryEntries = true;
        }
      }

      if (Object.keys(nameMap).length > 0) {
        result.nameMap = nameMap;
      }
      if (hasSummaryEntries) {
        result.summaryMap = summaryMap;
        // contentMap: HTML-wrapped descriptions for interop (Mobilizon, Gancio, Friendica)
        const contentMap: Record<string, string> = Object.create(null);
        for (const [lang, desc] of Object.entries(summaryMap)) {
          contentMap[lang] = `<p>${encode(desc)}</p>`;
        }
        result.contentMap = contentMap;
      }
    }

    // image: event's own media takes precedence, then calendar default; omit if neither exists
    const media = event.media ?? calendar.defaultEventImage;
    if (media && media.status === 'approved') {
      const image: Record<string, any> = {
        type: 'Image',
        url: `https://${domain}/api/v1/media/${media.id}`,
        mediaType: media.mimeType,
      };

      // Alt text is read from whichever model supplied the media — the event
      // for its own image, the calendar for its default — so the description
      // always belongs to the image actually on the wire.
      //
      // The shape mirrors the event's own name/nameMap exactly: `name` is set
      // whenever ANY language has alt text, and `nameMap` is ADDED when two or
      // more do. The two keys are not alternatives. Emitting only `nameMap`
      // for a multilingual image would hand no alt text at all to a peer that
      // reads just `name` (Mastodon-class) — the wrong failure mode for an
      // accessibility feature, and inconsistent with how the event's own title
      // reaches those same peers.
      //
      // Both keys are omitted when no language has alt text. That is the
      // decorative contract carried onto the wire: an Image with no name says
      // "this image adds nothing the event text does not already say", which is
      // what a peer should render as alt="". Emitting an empty name instead
      // would be a claim that the description is missing.
      //
      // Emptiness is tested with `.trim()`, matching `localizedField` in
      // src/common/ui/composables/useLocalizedContent.ts. The decorative state is
      // derived independently on the site, in the widget and here, and the
      // three must agree; a bare `!== ''` would make a whitespace-only alt
      // decorative on the site while it carried a `name` on the wire. Both of
      // today's write paths trim, so the divergence is unreachable — this keeps
      // it unreachable for a write path that does not.
      const altContent: Record<string, { imageAlt: string }> = event.media
        ? event._content
        : calendar._content;
      const altMap: Record<string, string> = Object.create(null);
      for (const lang of Object.keys(altContent)) {
        const alt = altContent[lang]?.imageAlt;
        if (alt && alt.trim() !== '') {
          altMap[lang] = alt;
        }
      }
      const altLanguages = Object.keys(altMap);
      if (altLanguages.length > 0) {
        // Singular `name` uses the same primary-language-then-first-non-empty
        // pick as the event's own name, so the flat surface a name-only peer
        // reads stays internally consistent with the rest of the object. The
        // map holds only non-empty values, so a hit on primaryLanguage is
        // already a usable string.
        //
        // The lookup is own-property-only because a language code is attacker-
        // supplied: `_content` is a null-prototype map, so `__proto__` is a
        // legitimate own key that round-trips through the model, and
        // `primaryLanguage` can therefore be the literal string `'__proto__'`.
        // On a plain `{}` accumulator that key would be swallowed on write (the
        // `__proto__` setter ignores primitives) and resolve through the
        // prototype chain on read, putting `Object.prototype` — an object where
        // a string belongs — into `image.name` on the wire. Both halves are
        // needed: the null prototype makes the write an ordinary own property,
        // and `Object.hasOwn` keeps the read off any inherited slot.
        image.name = Object.hasOwn(altMap, primaryLanguage)
          ? altMap[primaryLanguage]
          : altMap[altLanguages[0]];
        if (altLanguages.length >= 2) {
          image.nameMap = altMap;
        }
      }

      result.image = image;
    }

    // attachment Link + pavillion:urlPrompt: emit only when BOTH fields are set.
    // Service-layer guard ensures externalUrl and urlPrompt are always set together.
    // The AS top-level `url` field is intentionally NOT overloaded — it is reserved
    // for the canonical event page (Mobilizon compatibility).
    if (event.externalUrl && event.urlPrompt) {
      result.attachment = [
        {
          type: 'Link',
          href: event.externalUrl,
          name: URL_PROMPT_EN_LABELS[event.urlPrompt],
          rel: 'external',
        },
      ];
      result['pavillion:urlPrompt'] = event.urlPrompt;
    }

    // pavillion:* extensions
    result['pavillion:content'] = event.toObject().content;
    result['pavillion:categories'] = this.categories;
    result['pavillion:series'] = this.series;
    result['pavillion:schedules'] = event.schedules.map(s => s.toObject());

    return result;
  }

  /**
   * Normalizes a raw ActivityPub event object into the internal eventParams shape
   * expected by CalendarEvent.fromObject(). Handles three formats:
   *
   * 1. New Pavillion format: pavillion:content, pavillion:categories, etc. take precedence
   * 2. Old Pavillion format: bare content, categories, schedules, series pass through
   * 3. Standard AS format: name/summary/nameMap/summaryMap mapped to content, startTime/endTime
   *    synthesized into schedules and date
   *
   * Note: This is a pure wire-parser, not a factory — it returns a
   * {@link RemoteEventParams} record (eventParams shape) rather than an
   * EventObject instance; no EventObject exists on the inbound path. The caller
   * (inbox.ts) spreads these params and then passes them to
   * CalendarEvent.fromObject() via the calendar service layer. This diverges
   * from the typical fromObject() pattern because the AP wire format does not
   * map 1:1 to the domain model constructor.
   *
   * @param apObject - Raw ActivityPub object from the wire
   * @param options - Optional parsing context. When `actorUri` is provided, it is
   *   used to origin-gate sensitive fields (currently `hideFromPublic` on schedules):
   *   only the source instance may set cancellation state, so payloads from actors
   *   whose domain differs from the event's origin domain have `hideFromPublic`
   *   stripped from every schedule entry. Omit `actorUri` for legacy callers or
   *   contexts where origin enforcement is handled elsewhere (e.g. calendar-actor
   *   Update activities that already reject on domain mismatch).
   *   `verifiedOrigin` is the peer origin verified at the ingest boundary.
   *   `eventStatus` is read only when it matches the event's own origin (see
   *   {@link verifiedOriginMatchesEvent}); without it no status is returned.
   *   `quietlyAddressed` is whether the event was addressed quietly (see
   *   isQuietlyAddressed); absent means false. It makes the event `not_open`
   *   whatever its label says.
   * @returns eventParams shape compatible with CalendarEvent.fromObject()
   */
  static parseInboundEvent(
    apObject: Record<string, any>,
    options: { actorUri?: string; verifiedOrigin?: string | null; quietlyAddressed?: boolean } = {},
  ): RemoteEventParams {
    // Either audience signal alone makes the event not open, so a doubtful
    // event is reposted less, not more.
    const notOpen = options.quietlyAddressed === true
      || EventObject._parseAudienceLabel(apObject['sc:audience']) === 'not_open';

    // Build the result from the normalized keys only — never a spread of the
    // wire object, so an unhandled wire key cannot reach eventParams.
    // externalUrl/urlPrompt are seeded null to satisfy their non-optional
    // typing; both are unconditionally re-assigned by the resolution block
    // below.
    const result: RemoteEventParams = {
      externalUrl: null,
      urlPrompt: null,
      audience: notOpen ? 'not_open' : 'open',
    };

    // --- Content resolution ---
    // Priority: pavillion:content > bare content (old format) > name/summary/nameMap/summaryMap
    // All paths sanitize text fields — even pavillion:content from trusted instances,
    // since any remote instance can include this key in its AP payload.
    // A malformed pavillion:content falls through to the standard AS branch,
    // exactly as if it were absent. Content is set only when non-empty.
    if (isLanguageKeyedMap(apObject['pavillion:content'])) {
      const content = EventObject._sanitizeContentObject(apObject['pavillion:content']);
      if (Object.keys(content).length > 0) {
        result.content = content;
      }
    }
    else if (isLanguageKeyedMap(apObject.content)) {
      // Old Pavillion format: bare content object with language keys
      const content = EventObject._sanitizeContentObject(apObject.content);
      if (Object.keys(content).length > 0) {
        result.content = content;
      }
    }
    else {
      // Standard AS format: build content from name/summary/nameMap/summaryMap
      // Falls back to content/contentMap (HTML) when summary/summaryMap are absent
      const content: Record<string, { name: string; description: string }> = {};

      // nameMap and summaryMap provide per-language content
      const nameMap = peerTextMap(apObject.nameMap);
      const summaryMap = peerTextMap(apObject.summaryMap);
      const contentMap = peerTextMap(apObject.contentMap);
      const allLanguages = new Set([...Object.keys(nameMap), ...Object.keys(summaryMap), ...Object.keys(contentMap)]);

      // Resolve description: prefer summary, fall back to content (strip HTML)
      const bareName = peerText(apObject.name);
      const summary = peerText(apObject.summary);
      const bareDescription = summary
        ? stripHtmlTags(summary)
        : (typeof apObject.content === 'string' ? stripHtmlTags(apObject.content) : '');

      // If there's a bare name/summary/content but no maps, use 'en' as default language
      if (allLanguages.size === 0 && (bareName || bareDescription)) {
        content.en = {
          name: bareName ? stripHtmlTags(bareName) : '',
          description: bareDescription,
        };
      }
      else {
        for (const lang of allLanguages) {
          content[lang] = {
            name: nameMap[lang] ? stripHtmlTags(nameMap[lang]) : '',
            description: summaryMap[lang] ? stripHtmlTags(summaryMap[lang]) : (contentMap[lang] ? stripHtmlTags(contentMap[lang]) : ''),
          };
        }
      }

      if (Object.keys(content).length > 0) {
        result.content = content;
      }
    }

    // --- Categories resolution ---
    // Priority: pavillion:categories > bare categories
    if (apObject['pavillion:categories'] !== undefined) {
      result.categories = apObject['pavillion:categories'];
    }
    else if (apObject.categories !== undefined) {
      result.categories = apObject.categories;
    }

    // --- Series resolution ---
    // Priority: pavillion:series > bare series
    if (apObject['pavillion:series'] !== undefined) {
      result.series = apObject['pavillion:series'];
    }
    else if (apObject.series !== undefined) {
      result.series = apObject.series;
    }

    // --- externalUrl + urlPrompt resolution ---
    // Security-critical: sanitize inbound attachment Link href and urlPrompt enum.
    // Cross-field invariant: both must be valid together, or both are null. A partial
    // record (only one field valid) is never persisted — it is dropped entirely.
    let rawHref: unknown = undefined;
    // Some servers send a list of one as a bare object.
    const attachments = isRecord(apObject.attachment) ? [apObject.attachment] : apObject.attachment;
    if (Array.isArray(attachments)) {
      const externalLink = attachments.find(
        (a: any) => a && a.type === 'Link' && a.rel === 'external',
      );
      if (externalLink) {
        rawHref = externalLink.href;
      }
    }
    const externalLink = EventObject._resolveExternalUrlPair(rawHref, apObject['pavillion:urlPrompt']);
    result.externalUrl = externalLink.externalUrl;
    result.urlPrompt = externalLink.urlPrompt;

    // --- Schedules resolution ---
    // Priority: pavillion:schedules > bare schedules > synthesize from startTime/endTime
    if (apObject['pavillion:schedules'] !== undefined) {
      result.schedules = apObject['pavillion:schedules'];
    }
    else if (apObject.schedules !== undefined) {
      result.schedules = apObject.schedules;
    }
    else if (apObject.startTime) {
      // Synthesize a schedule from standard AS startTime/endTime.
      //
      // FEP-8a8e timezone: when a non-Pavillion peer supplies the IANA
      // `timezone` the event's times are given in, reinterpret the AS instants
      // into that zone and record it as the schedule's `timezone`, so
      // CalendarEventSchedule.fromObject keeps the zone and it is stored with
      // the schedule (the event renders and recurs at the intended local time,
      // not a raw UTC/offset instant). The value is validated and
      // canonicalized by CalendarEventSchedule.parseZone, the same gate the
      // schedule wire key uses; a bare offset (or garbage) is ignored, the
      // instant passes through unchanged and no zone is recorded.
      // displayEndTime is a non-mapping FEP term — it is tolerated (dropped by
      // the closed key set) rather than acted on.
      const inboundZone = CalendarEventSchedule.parseZone(apObject.timezone);
      const applyZone = (iso: string): string => {
        if (!inboundZone) {
          return iso;
        }
        // `{ zone }` interprets an offset-less string as wall-clock in the zone,
        // and converts an offset-bearing instant into the zone — both preserve
        // the absolute instant while attaching the intended local zone.
        const dt = DateTime.fromISO(iso, { zone: inboundZone });
        return dt.isValid ? dt.toISO()! : iso;
      };
      const schedule: Record<string, any> = {
        start: applyZone(apObject.startTime),
      };
      if (apObject.endTime) {
        schedule.end = applyZone(apObject.endTime);
      }
      if (inboundZone) {
        schedule.timezone = inboundZone;
      }
      result.schedules = [schedule];
    }

    // --- Origin-gated schedule fields ---
    // hideFromPublic (cancellation state) is a privileged field: only the source
    // instance that owns the event may set it. When `options.actorUri` is
    // provided and does not share the event's origin domain, strip
    // `hideFromPublic` from every schedule entry. The rest of the event is
    // allowed through so standard updates (name, summary, location, ...) from
    // authorized non-origin actors (e.g. remote Person editors) continue to
    // apply, but cancellation state cannot be forged across origins.
    if (options.actorUri && Array.isArray(result.schedules)) {
      result.schedules = EventObject._gateHideFromPublic(result.schedules, apObject, options.actorUri);
    }

    // --- Origin-gated event status ---
    // Only the instance that owns the event may cancel or restore it, so the
    // wire value is not read, or logged, until the verified origin matches.
    if (options.verifiedOrigin && verifiedOriginMatchesEvent(apObject, options.verifiedOrigin)) {
      const status = EventObject._parseEventStatus(apObject.eventStatus, options.verifiedOrigin);
      if (status) {
        result.status = status;
      }
    }

    // --- published → createdAt mapping ---
    // Map the AP `published` field to `createdAt` so CalendarEvent.fromObject()
    // can populate the canonical publication timestamp. Guards against invalid dates.
    if (apObject.published && typeof apObject.published === 'string') {
      const publishedDate = new Date(apObject.published);
      if (!isNaN(publishedDate.getTime())) {
        result.createdAt = publishedDate;
      }
    }

    // --- Date extraction from startTime ---
    if (apObject.startTime) {
      const parsed = DateTime.fromISO(apObject.startTime);
      if (parsed.isValid) {
        result.date = parsed.toFormat('yyyy-MM-dd');
      }
    }

    // --- Location normalization ---
    // Priority: pavillion:place (Option B extension) > flat AS location.
    // pavillion:place carries per-language content; flat as:Place is the
    // non-aware-peer fallback (Mobilizon, Mastodon, Gancio).
    const pavPlace = apObject['pavillion:place'];
    if (pavPlace && typeof pavPlace === 'object' && !Array.isArray(pavPlace)) {
      const sanitizedPlaceContent = EventObject._sanitizeLocationContent(pavPlace.content);

      // EventLocation.name is a single-string column today. Pick the first
      // available content[lang].name; today every entry repeats the same
      // string anyway, so the choice is benign. When Place names later become
      // translatable, this pick becomes a per-language population.
      let placeName = '';
      for (const lang of Object.keys(sanitizedPlaceContent)) {
        const entry = sanitizedPlaceContent[lang];
        if (entry && typeof entry.name === 'string' && entry.name.length > 0) {
          placeName = entry.name;
          break;
        }
      }

      // Build EventLocation-shaped object. Address fields come from flat keys
      // on the extension; per-language accessibilityInfo lives in content.
      const locationOut: Record<string, any> = {
        name: placeName,
      };
      // Validate pavPlace.id before using it as an origin_uri identifier.
      // Failure here means we keep the locally-known content but do NOT stamp
      // an originUri, so the dedup-by-origin path won't see this row.
      const validatedPlaceId = EventObject._validatePavillionId(pavPlace.id, options.actorUri);
      if (validatedPlaceId !== null) {
        locationOut.originUri = validatedPlaceId;
      }
      if (typeof pavPlace.address === 'string') locationOut.address = stripHtmlTags(pavPlace.address);
      if (typeof pavPlace.city === 'string') locationOut.city = stripHtmlTags(pavPlace.city);
      if (typeof pavPlace.state === 'string') locationOut.state = stripHtmlTags(pavPlace.state);
      if (typeof pavPlace.postalCode === 'string') locationOut.postalCode = stripHtmlTags(pavPlace.postalCode);
      if (typeof pavPlace.country === 'string') locationOut.country = stripHtmlTags(pavPlace.country);

      // EventLocation.fromObject reads content[lang] = { accessibilityInfo }.
      // We strip out the per-language `name` from the content map at the
      // wire-shape boundary because the local model stores name as a single
      // top-level string, not in the content entries.
      const locationContent: Record<string, any> = {};
      for (const lang of Object.keys(sanitizedPlaceContent)) {
        const entry = sanitizedPlaceContent[lang];
        if (entry && typeof entry === 'object') {
          locationContent[lang] = {
            accessibilityInfo: typeof entry.accessibilityInfo === 'string' ? entry.accessibilityInfo : '',
          };
        }
      }
      if (Object.keys(locationContent).length > 0) {
        locationOut.content = locationContent;
      }
      result.location = locationOut;

      // pavillion:space: only consume if its id parent path matches the
      // pavillion:place.id exactly (place.id + '/spaces/'). A mismatch is
      // dropped with a structured warning carrying structural identifiers
      // only — never content (privacy/logging.md).
      //
      // The space id is validated through _validatePavillionId so the
      // origin_uri stamp only fires for ids that survived URL/length/scheme
      // (and, if actorUri is supplied, host) checks. The parent-path check
      // continues to use the raw pavPlace.id string for prefix comparison —
      // host equality between place and space is established structurally by
      // that prefix, and either (a) the parent place id failed its own
      // validation (so origin_uri on the place is already null) or (b) the
      // space id will pass its own validation against the same actor host.
      const pavSpace = apObject['pavillion:space'];
      if (pavSpace && typeof pavSpace === 'object' && !Array.isArray(pavSpace)) {
        const placeId = typeof pavPlace.id === 'string' ? pavPlace.id : '';
        const spaceId = typeof pavSpace.id === 'string' ? pavSpace.id : '';
        const expectedPrefix = placeId.length > 0 ? `${placeId}/spaces/` : '';
        const parentMatches = expectedPrefix.length > 0 && spaceId.startsWith(expectedPrefix);

        if (parentMatches) {
          const sanitizedSpaceContent = EventObject._sanitizeSpaceContent(pavSpace.content);
          const spaceOut: Record<string, any> = {};
          const validatedSpaceId = EventObject._validatePavillionId(pavSpace.id, options.actorUri);
          if (validatedSpaceId !== null) {
            spaceOut.originUri = validatedSpaceId;
          }
          if (Object.keys(sanitizedSpaceContent).length > 0) {
            spaceOut.content = sanitizedSpaceContent;
          }
          result.space = spaceOut;
        }
        else {
          logger.warn(
            {
              activityId: typeof apObject.id === 'string' ? apObject.id : null,
              senderDomain: EventObject._safeExtractDomain(apObject.attributedTo),
              placeId: placeId || null,
              spaceId: spaceId || null,
            },
            'pavillion:space dropped: parent path does not match pavillion:place.id',
          );
        }
      }
    }
    else if (apObject.location !== undefined) {
      // No pavillion:place extension: fall through to existing flat-path
      // normalization. Backward compatible with Mobilizon, Mastodon, Gancio.
      // pavillion:space without pavillion:place is dropped silently here
      // (the ingester has no parent context to anchor it to).
      result.location = EventObject._normalizeLocation(apObject.location);
    }

    return result;
  }

  /**
   * Parses the remote-editor envelope into the subset of eventParams a remote
   * editor may set.
   *
   * A Person actor that is an authorized editor of one of our calendars sends
   * Create/Update activities whose object carries `eventParams`: the editing
   * instance's own event body (CalendarEvent.toObject() shape). That envelope
   * is a fourth inbound wire format beside the three parseInboundEvent
   * handles, and it is parsed under the same rule — strip markup, close the
   * key set — rather than merged raw over the parsed result.
   *
   * Allow-list (every other envelope key is dropped):
   *   - `content` — through `_sanitizeContentObject`; absent when empty.
   *   - `schedules` — array only; each object entry keeps only the keys
   *     CalendarEventSchedule.fromObject reads, then the same `hideFromPublic`
   *     origin gate parseInboundEvent applies.
   *   - `location` — address fields markup-stripped, per-language
   *     accessibilityInfo only, `originUri` only when it passes
   *     `_validatePavillionId` against the editor's host. Its `id`, `spaces`
   *     and `calendarId` are dropped.
   *   - `space` — content via `_sanitizeSpaceContent`, kept only with an
   *     `originUri` that passes `_validatePavillionId`; the receiver resolves a
   *     space by origin alone, so its `id` and `placeId` are never emitted.
   *   - `externalUrl` + `urlPrompt` — the same sanitizer and both-or-neither
   *     rule as the AS attachment; emitted only when the envelope names either.
   *
   * Media, series, categories, ids and local routing state (`calendarId`,
   * `eventSourceUrl`, `locationId`, `repostStatus`, ...) are never taken from
   * the envelope: they name rows on this instance a remote editor has no
   * legitimate way to know. Length caps stay with the calendar domain
   * (DEC-014).
   *
   * @param raw - The envelope as it arrived (`message.object.eventParams`)
   * @param options.actorUri - The editor's actor URI; host for `originUri`
   *   validation and the `hideFromPublic` origin gate
   * @param options.apObject - The AS object the envelope rode on; its `id` /
   *   `attributedTo` give the event's origin for the `hideFromPublic` gate
   * @returns Only the keys the envelope supplied and the allow-list kept;
   *   callers overlay these onto the parseInboundEvent result
   */
  static parseRemoteEditorParams(
    raw: unknown,
    options: { actorUri?: string; apObject?: Record<string, any> } = {},
  ): RemoteEditorParams {
    const result: RemoteEditorParams = {};
    if (!isRecord(raw)) {
      return result;
    }

    if (isLanguageKeyedMap(raw.content)) {
      const content = EventObject._sanitizeContentObject(raw.content);
      if (Object.keys(content).length > 0) {
        result.content = content;
      }
    }

    if (Array.isArray(raw.schedules)) {
      let schedules: Record<string, any>[] = [];
      for (const entry of raw.schedules) {
        if (isRecord(entry)) {
          const schedule: Record<string, any> = {};
          for (const key of REMOTE_EDITOR_SCHEDULE_KEYS) {
            if (entry[key] !== undefined) {
              schedule[key] = entry[key];
            }
          }
          schedules.push(schedule);
        }
      }
      if (options.actorUri) {
        schedules = EventObject._gateHideFromPublic(schedules, options.apObject ?? {}, options.actorUri);
      }
      result.schedules = schedules;
    }

    if (isRecord(raw.location)) {
      const location: Record<string, any> = {};
      for (const key of REMOTE_EDITOR_LOCATION_FIELDS) {
        if (typeof raw.location[key] === 'string') {
          location[key] = stripHtmlTags(raw.location[key]);
        }
      }
      const originUri = EventObject._validatePavillionId(raw.location.originUri, options.actorUri);
      if (originUri !== null) {
        location.originUri = originUri;
      }
      const sanitizedContent = EventObject._sanitizeLocationContent(raw.location.content);
      const content: Record<string, { accessibilityInfo: string }> = {};
      for (const lang of Object.keys(sanitizedContent)) {
        content[lang] = { accessibilityInfo: sanitizedContent[lang].accessibilityInfo };
      }
      if (Object.keys(content).length > 0) {
        location.content = content;
      }
      result.location = location;
    }

    if (isRecord(raw.space)) {
      const originUri = EventObject._validatePavillionId(raw.space.originUri, options.actorUri);
      if (originUri !== null) {
        const space: { originUri: string; content?: Record<string, any> } = { originUri };
        const content = EventObject._sanitizeSpaceContent(raw.space.content);
        if (Object.keys(content).length > 0) {
          space.content = content;
        }
        result.space = space;
      }
    }

    if (raw.externalUrl !== undefined || raw.urlPrompt !== undefined) {
      const externalLink = EventObject._resolveExternalUrlPair(raw.externalUrl, raw.urlPrompt);
      result.externalUrl = externalLink.externalUrl;
      result.urlPrompt = externalLink.urlPrompt;
    }

    return result;
  }

  /**
   * Sanitizes an inbound external link: the href through
   * sanitizeExternalUrlHref, the prompt against URL_PROMPT_VALUES. The two are
   * one record — if either is invalid or missing, both resolve to null, so a
   * partial pair is never persisted.
   */
  private static _resolveExternalUrlPair(
    rawHref: unknown,
    rawPrompt: unknown,
  ): { externalUrl: string | null; urlPrompt: UrlPrompt | null } {
    const externalUrl = sanitizeExternalUrlHref(rawHref);
    const urlPrompt = typeof rawPrompt === 'string' && URL_PROMPT_VALUES.includes(rawPrompt as UrlPrompt)
      ? rawPrompt as UrlPrompt
      : null;
    if (!externalUrl || !urlPrompt) {
      return { externalUrl: null, urlPrompt: null };
    }
    return { externalUrl, urlPrompt };
  }

  /**
   * Maps a wire `eventStatus` to an {@link EventStatus}. An absent value is
   * undefined; so is any value this instance does not act on (postponed,
   * rescheduled, moved online, a non-string), which is also logged. Call only
   * after the origin gate has passed.
   *
   * @param raw - The wire value
   * @param verifiedOrigin - The verified origin, logged as a bare host
   */
  private static _parseEventStatus(raw: unknown, verifiedOrigin: string): EventStatus | undefined {
    if (raw === undefined) {
      return undefined;
    }
    const status = INBOUND_EVENT_STATUSES.get(raw);
    if (!status) {
      logger.warn(
        {
          senderDomain: instanceHostFromOrigin(verifiedOrigin),
          ...(typeof raw === 'string' && {
            eventStatus: raw.replace(/\p{Cc}/gu, '').slice(0, LOGGED_EVENT_STATUS_MAX_LENGTH),
          }),
        },
        'Inbound eventStatus ignored: unsupported value',
      );
    }
    return status;
  }

  /**
   * Reads the audience label (`sc:audience`). Of an array only the first
   * element is read: the rest is unbounded peer input. Anything but an object
   * whose `sc:audienceType` is exactly a known token is ignored, unlogged.
   *
   * @param raw - The wire value
   */
  private static _parseAudienceLabel(raw: unknown): EventAudience | undefined {
    const label = Array.isArray(raw) ? raw[0] : raw;
    const audienceType: unknown = isRecord(label) ? label['sc:audienceType'] : undefined;
    return isEventAudience(audienceType) ? audienceType : undefined;
  }

  /**
   * Origin gate for schedule cancellation state. `hideFromPublic` is a
   * privileged field: only the instance that owns the event may set it. When
   * the actor's domain does not match the event's origin domain (or either is
   * unknown), `hideFromPublic` is removed from every schedule entry; the rest
   * of each entry passes through unchanged.
   */
  private static _gateHideFromPublic(
    schedules: any[],
    apObject: Record<string, any>,
    actorUri: string,
  ): any[] {
    const eventOriginDomain = EventObject._extractOriginDomain(apObject);
    const actorDomain = EventObject._safeExtractDomain(actorUri);
    const originMismatch = !actorDomain || !eventOriginDomain || actorDomain !== eventOriginDomain;
    if (!originMismatch) {
      return schedules;
    }
    return schedules.map((s: Record<string, any>) => {
      if (s && typeof s === 'object' && 'hideFromPublic' in s) {
        const rest: Record<string, any> = {};
        for (const key of Object.keys(s)) {
          if (key !== 'hideFromPublic') {
            rest[key] = s[key];
          }
        }
        return rest;
      }
      return s;
    });
  }

  /**
   * Extracts the origin domain of an inbound event. Prefers the canonical AP
   * `id` field (the event's own URI), falling back to `attributedTo` (the
   * owning actor URI). Returns null when neither yields a parseable URL.
   */
  private static _extractOriginDomain(apObject: Record<string, any>): string | null {
    const candidates = [apObject.id, apObject.attributedTo];
    for (const candidate of candidates) {
      const domain = EventObject._safeExtractDomain(candidate);
      if (domain) {
        return domain;
      }
    }
    return null;
  }

  /**
   * Parses a URI string and returns its hostname, or null for any malformed
   * or non-string input. Never throws — callers use null to signal that
   * domain-equality checks cannot be performed.
   */
  private static _safeExtractDomain(uri: unknown): string | null {
    if (typeof uri !== 'string' || uri.length === 0) {
      return null;
    }
    try {
      return new URL(uri).hostname || null;
    }
    catch {
      return null;
    }
  }

  /**
   * Validates a pavillion:place / pavillion:space id from the wire. Returns
   * the id string when it passes structural checks; returns null otherwise so
   * the caller can treat the row as unstamped (locally-known attributes only,
   * no `originUri` mirror key).
   *
   * Checks performed:
   *   - Must be a non-empty string of at most 2048 characters.
   *   - Must parse as a URL (rejects malformed strings).
   *   - Scheme must be http: or https: (rejects javascript:, data:, ftp:, …).
   *   - When `actorUri` is supplied, the parsed host must equal the actor's
   *     host. The dedup-by-origin_uri path therefore only sees ids whose
   *     sender has been authenticated against that host. A mismatch logs a
   *     structured warning carrying only structural identifiers
   *     (`{senderDomain, claimedHost}`); content is never logged
   *     (privacy/logging.md).
   *
   * Never throws — null is the failure signal.
   *
   * @param id - The candidate id string from the AP payload
   * @param actorUri - Optional sender actor URI for host-equality enforcement
   */
  private static _validatePavillionId(id: unknown, actorUri?: string): string | null {
    if (typeof id !== 'string' || id.length === 0 || id.length > 2048) {
      return null;
    }
    let parsed: URL;
    try {
      parsed = new URL(id);
    }
    catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (typeof actorUri === 'string' && actorUri.length > 0) {
      const actorHost = EventObject._safeExtractDomain(actorUri);
      if (!actorHost || parsed.host !== actorHost) {
        logger.warn(
          {
            senderDomain: actorHost,
            claimedHost: parsed.host,
          },
          'pavillion id rejected: actor host does not match claimed host',
        );
        return null;
      }
    }
    return id;
  }

  /**
   * Sanitizes a pavillion:place content object (language-keyed
   * `{ name, accessibilityInfo }` entries). Strips HTML from BOTH name and
   * accessibilityInfo per language. These fields are plaintext at every
   * consumption surface (display, aria-label, federation echo) so
   * strip-on-input is the right posture (privacy/security playbook for
   * plaintext fields).
   */
  private static _sanitizeLocationContent(content: any): Record<string, { name: string; accessibilityInfo: string }> {
    const sanitized: Record<string, { name: string; accessibilityInfo: string }> = {};
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      return sanitized;
    }
    for (const lang of Object.keys(content)) {
      const entry = content[lang];
      if (entry && typeof entry === 'object') {
        sanitized[lang] = {
          name: typeof entry.name === 'string' ? stripHtmlTags(entry.name) : '',
          accessibilityInfo: typeof entry.accessibilityInfo === 'string' ? stripHtmlTags(entry.accessibilityInfo) : '',
        };
      }
    }
    return sanitized;
  }

  /**
   * Sanitizes a pavillion:space content object (language-keyed
   * `{ name, accessibilityInfo }` entries). Strips HTML from BOTH name and
   * accessibilityInfo per language. Mirrors the Place sanitizer's posture.
   */
  private static _sanitizeSpaceContent(content: any): Record<string, { name: string; accessibilityInfo: string }> {
    const sanitized: Record<string, { name: string; accessibilityInfo: string }> = {};
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      return sanitized;
    }
    for (const lang of Object.keys(content)) {
      const entry = content[lang];
      if (entry && typeof entry === 'object') {
        sanitized[lang] = {
          name: typeof entry.name === 'string' ? stripHtmlTags(entry.name) : '',
          accessibilityInfo: typeof entry.accessibilityInfo === 'string' ? stripHtmlTags(entry.accessibilityInfo) : '',
        };
      }
    }
    return sanitized;
  }

  /**
   * Sanitizes a Pavillion content object (language-keyed content entries).
   *
   * This is an **allow-list**, not a spread. Every key a content entry may
   * carry is named here and stripped of HTML; a key that is not named is
   * dropped. The earlier `...entry` spread passed unnamed keys through
   * unsanitized, which is how `imageAlt` reached the database off the wire
   * with no tag stripping and no bound, and it would have done the same for
   * the next content field added to the model. Adding a content field is now
   * a deliberate edit here.
   *
   * The names mirror what CalendarEventContent.fromObject reads: `title` is
   * its documented fallback for `name`, so it is sanitized rather than left to
   * arrive raw behind an empty `name`. `language` is deliberately absent — the
   * language of an entry is the key it is filed under, and the calendar
   * service overwrites any wire-supplied value with that key.
   *
   * A non-string value becomes undefined rather than passing through, so a
   * downstream update writes nothing for that field instead of writing a
   * non-string into a text column. A non-object entry (a raw string, null, a
   * number) is dropped, and a non-map input yields an empty result.
   *
   * Length is not bounded here. The columns belong to the calendar domain and
   * so does their cap: EventService normalizes federated content through
   * sanitizeImageAlt on the way into storage. That split — this layer strips
   * markup and closes the key set, the calendar domain owns the cap — is
   * recorded in DEC-014 (docs/decisions/dec-014-create-original-
   * announce-repost.md), which is also where the version-skew consequence of
   * closing the key set here is written down.
   */
  private static _sanitizeContentObject(content: unknown): Record<string, any> {
    const ALLOWED_CONTENT_KEYS = ['name', 'title', 'description', 'accessibilityInfo', 'imageAlt'] as const;
    const sanitized: Record<string, any> = {};
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      return sanitized;
    }
    for (const lang of Object.keys(content)) {
      const entry = (content as Record<string, any>)[lang];
      if (entry && typeof entry === 'object') {
        const allowed: Record<string, any> = {};
        for (const key of ALLOWED_CONTENT_KEYS) {
          allowed[key] = typeof entry[key] === 'string' ? stripHtmlTags(entry[key]) : undefined;
        }
        sanitized[lang] = allowed;
      }
    }
    return sanitized;
  }

  /**
   * Normalizes an AP location value into the EventLocation-compatible shape.
   * Handles Place objects with optional PostalAddress, plain strings,
   * arrays (Mobilizon hybrid events send [Place, VirtualLocation]), and a
   * bare VirtualLocation.
   * All string values are sanitized against XSS.
   */
  private static _normalizeLocation(location: any): Record<string, any> {
    if (typeof location === 'string') {
      return { name: stripHtmlTags(location) };
    }

    // Handle arrays: find first Place, optionally extract VirtualLocation URL
    if (Array.isArray(location)) {
      const place = location.find((item: any) =>
        item && typeof item === 'object' && item.type === 'Place',
      );
      const virtual = location.find((item: any) =>
        item && typeof item === 'object' && item.type === 'VirtualLocation',
      );

      // Only a string can be a web address; a number is no more usable than an object
      const virtualUrl = typeof virtual?.url === 'string' ? virtual.url : undefined;

      if (place) {
        const normalized = EventObject._normalizeSingleLocation(place);
        if (virtualUrl) {
          normalized.virtualUrl = virtualUrl;
        }
        return normalized;
      }

      if (virtualUrl) {
        return { name: stripHtmlTags(peerText(virtual.name) || virtualUrl), virtualUrl };
      }

      // Fallback: try the first non-null element
      const first = location.find((item: any) => item != null);
      if (first) {
        return EventObject._normalizeLocation(first);
      }

      return {};
    }

    if (typeof location === 'object' && location !== null) {
      // A bare VirtualLocation is a list of one. Without a string url it stays
      // here: the list branch recurses forever on an empty one.
      if (location.type === 'VirtualLocation' && typeof location.url === 'string' && location.url) {
        return EventObject._normalizeLocation([location]);
      }
      return EventObject._normalizeSingleLocation(location);
    }

    return { name: stripHtmlTags(String(location)) };
  }

  /**
   * Normalizes a single AP location object (Place or similar) into the
   * EventLocation-compatible shape. All string values are sanitized against XSS.
   */
  private static _normalizeSingleLocation(location: Record<string, any>): Record<string, any> {
    const normalized: Record<string, any> = {};

    const name = peerText(location.name);
    if (name) {
      normalized.name = stripHtmlTags(name);
    }

    // Extract PostalAddress fields if address is a sub-object
    const addr = location.address;
    if (addr && typeof addr === 'object') {
      const fields = [
        ['address', addr.streetAddress],
        ['city', addr.addressLocality],
        ['state', addr.addressRegion],
        ['postalCode', addr.postalCode],
        ['country', addr.addressCountry],
      ] as const;
      for (const [key, value] of fields) {
        const text = peerText(value);
        if (text) normalized[key] = stripHtmlTags(text);
      }
    }
    else if (typeof addr === 'string') {
      normalized.address = stripHtmlTags(addr);
    }

    return normalized;
  }

  /**
   * Builds the pavillion:place extension object from an EventLocation. Emitted
   * whenever a location is present (even with no per-language content). The id
   * URL is minted from the canonical instance domain (config.get('domain'), NEVER
   * req.host — host-header spoofing risk per security advisor LOW finding) plus
   * the calendar urlName and the location UUID.
   *
   * Wire shape — flat top-level address fields plus a content map keyed by every
   * language present in the location's translatable content. Each content entry
   * carries BOTH name and accessibilityInfo; today EventLocation.name is a single
   * string so every entry's name field carries the same value, but when Place
   * names later become translatable the wire format stays identical and only
   * local storage changes.
   */
  private _buildPavillionPlace(location: EventLocation, calendar: Calendar): Record<string, any> {
    const domain = config.get('domain');
    return {
      id: `https://${domain}/calendars/${calendar.urlName}/places/${location.id}`,
      address: location.address,
      city: location.city,
      state: location.state,
      postalCode: location.postalCode,
      country: location.country,
      content: Object.fromEntries(
        Object.entries(location._content).map(([lang, c]) => [
          lang,
          { name: location.name, accessibilityInfo: c.accessibilityInfo },
        ]),
      ),
    };
  }

  /**
   * Builds the FEP-8a8e event extension terms (https://w3id.org/fep/8a8e).
   *
   * Emitted as BARE (unprefixed) keys per the FEP-8a8e spec, which defines
   * timezone / eventStatus / organizers / joinMode / category as top-level
   * Event properties. The FEP context document IRI is declared in AP_CONTEXT
   * (base.ts) so JSON-LD peers expand them; no @context change is needed here.
   * displayEndTime is NOT built here — it is emitted by toActivityPubObject
   * inline with the synthesized-endTime branch it qualifies.
   *
   * @param event - The event being serialized
   * @returns The FEP-8a8e properties to merge onto the serialized Event
   */
  private _buildFepExtensions(event: CalendarEvent): Record<string, any> {
    const result: Record<string, any> = {};

    // timezone: the IANA identifier of the base schedule's start zone, so peers
    // can reconstruct the intended wall-clock time instead of relying on the ISO
    // offset alone. Canonicalized by CalendarEventSchedule.parseZone, the same
    // gate inbound uses, so a legacy alias ('US/Pacific') or case variant goes
    // out as its canonical name. Omitted when the zone is a fixed offset (e.g.
    // 'UTC+2') rather than a named IANA zone — a bare offset carries no more
    // than startTime already does. 'UTC' is itself a valid IANA zone and IS emitted.
    const scheduleZone = CalendarEventSchedule.parseZone(event.baseSchedule()?.startDate?.zoneName);
    if (scheduleZone) {
      result.timezone = scheduleZone;
    }

    // eventStatus: the whole event's status, in the bare FEP-8a8e short form.
    // Emitted for scheduled events too, so a restore reaches peers as an
    // explicit value. A cancelled single date is not a status; it is carried
    // in pavillion:schedules.
    result.eventStatus = this._status === 'cancelled' ? 'EventCancelled' : 'EventScheduled';

    // organizers: FEP-8a8e's only MUST beyond name/startTime/endTime. The
    // property must be present on every Event; a null value would signal
    // intentional non-disclosure of the organizer. Pavillion always discloses
    // the owning calendar actor, so we emit the Collection form mirroring
    // attributedTo (the calendar actor URI) as its single member.
    result.organizers = {
      type: 'Collection',
      totalItems: 1,
      items: [this.attributedTo],
    };

    // joinMode: 'none' states explicitly that Pavillion has no RSVP/attendance
    // model (DEC-004: no attendee tracking). 'none' is FEP-8a8e's blessed signal
    // for "this event cannot be joined", so FEP-aware peers suppress any RSVP UI
    // and never send a Join they expect us to honour.
    result.joinMode = 'none';

    // category: the bare FEP-8a8e `category` property, a shared controlled
    // vocabulary (MUSIC, SPORTS, ...) that non-Pavillion peers (Mobilizon,
    // Gancio) can interpret. Pavillion categories are instance-defined
    // TranslatedModels, so we map each category NAME onto the closest FEP enum
    // value via a keyword heuristic (fep_category_map). Emitted ALONGSIDE the
    // pavillion:categories URIs — those still carry full Pavillion↔Pavillion
    // fidelity; this bare enum is the interop surface. Emitted as an array per
    // the FEP-8a8e `xsd:string (@list)` range. Categories that do not map
    // confidently contribute nothing, and the property is omitted entirely
    // when no category maps.
    const fepCategories = mapEventCategoriesToFep(event.categories ?? []);
    if (fepCategories.length > 0) {
      result.category = fepCategories;
    }

    return result;
  }

  /**
   * Builds the pavillion:space extension object from an EventLocationSpace.
   * The id URL is minted from the canonical instance domain (config.get('domain'),
   * NEVER req.host — host-header spoofing risk per security advisor LOW finding)
   * with the parent Place's id segment included so the inbound parent-path
   * prefix check (`${placeId}/spaces/${spaceId}`) passes round-trip.
   *
   * Wire shape — content map keyed by every language present in the space's
   * translatable content. Each entry carries BOTH name and accessibilityInfo;
   * Space names are translatable today so each language entry can carry its
   * own name string.
   */
  private _buildPavillionSpace(space: EventLocationSpace, calendar: Calendar): Record<string, any> {
    const domain = config.get('domain');
    return {
      // ActivityPub identifier (NOT a route). The
      // `/calendars/.../places/.../spaces/...` form is an opaque AP id used
      // for cross-instance reference equality; there is no HTTP GET handler
      // mounted at this path. Per-Space CRUD routes were removed when nested
      // Place + Spaces save subsumed them.
      id: `https://${domain}/calendars/${calendar.urlName}/places/${space.placeId}/spaces/${space.id}`,
      content: Object.fromEntries(
        Object.entries(space._content).map(([lang, c]) => [
          lang,
          { name: c.name, accessibilityInfo: c.accessibilityInfo },
        ]),
      ),
    };
  }

  /**
   * Builds an ActivityPub Place object from an EventLocation, or null if no location.
   *
   * When a Space is present, the flat `name` field is concatenated as
   * `${Place.name} — ${Space.name}` using the supplied primary language to pick
   * the Space's translated name. This gives non-Pavillion peers (Mobilizon,
   * Mastodon, Gancio) a sensible flattened label since they cannot consume the
   * structured `pavillion:space` extension. The primary-language pick MUST match
   * the one used for event name/summary so the flat surface stays internally
   * consistent.
   *
   * @param location - The event's Place, or null if the event is location-less
   * @param space - The event's Space, if any. Suppressed when Place is absent.
   * @param primaryLanguage - The primary language code chosen for event content
   */
  private _buildLocation(
    location: EventLocation | null,
    space: EventLocationSpace | null = null,
    primaryLanguage: string = 'en',
  ): Record<string, any> | null {
    if (!location) {
      return null;
    }

    // Only emit if at least a name is present
    if (!location.name || location.name.trim().length === 0) {
      return null;
    }

    // Concatenate Place — Space in the primary language when a Space is present.
    // Mirrors the event-content primary-language pick: prefer the requested
    // language, fall back to the first language with a non-empty space name.
    let displayName = location.name;
    if (space) {
      const primarySpaceName = space._content[primaryLanguage]?.name;
      let spaceName = primarySpaceName && primarySpaceName.trim().length > 0
        ? primarySpaceName
        : '';
      if (!spaceName) {
        for (const lang of Object.keys(space._content)) {
          const c = space._content[lang];
          if (c?.name && c.name.trim().length > 0) {
            spaceName = c.name;
            break;
          }
        }
      }
      if (spaceName) {
        displayName = `${location.name} — ${spaceName}`;
      }
    }

    const place: Record<string, any> = {
      type: 'Place',
      name: displayName,
    };

    // Add PostalAddress sub-object if any address fields are present
    const hasAddress = location.address?.trim();
    const hasCity = location.city?.trim();
    const hasState = location.state?.trim();
    const hasPostalCode = location.postalCode?.trim();
    const hasCountry = location.country?.trim();

    if (hasAddress || hasCity || hasState || hasPostalCode || hasCountry) {
      const address: Record<string, any> = {
        type: 'PostalAddress',
      };

      if (hasAddress) address.streetAddress = location.address;
      if (hasCity) address.addressLocality = location.city;
      if (hasState) address.addressRegion = location.state;
      if (hasPostalCode) address.postalCode = location.postalCode;
      if (hasCountry) address.addressCountry = location.country;

      place.address = address;
    }

    return place;
  }
}

export { EventObject };
