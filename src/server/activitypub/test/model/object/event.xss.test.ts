import { describe, it, expect } from 'vitest';

import { CalendarEventContent } from '@/common/model/events';
import { EventObject } from '@/server/activitypub/model/object/event';

/**
 * XSS regression suite for the FEDERATED-CONTENT strip path (pv-dzy3).
 *
 * Config under test: the module-private `stripHtmlTags` in
 * `src/server/activitypub/model/object/event.ts` —
 *   `striptags(he.decode(html)).trim()`
 * This is the ONLY sanitizer on inbound federated text fields. It is NOT
 * DOMPurify: there is no allowlist and no DOM parse. striptags is a
 * state-machine stripper that removes everything between `<` and `>`; he.decode
 * runs first so HTML entity references re-materialize into live tag tokens that
 * striptags then removes.
 *
 * Audit notes anchored here (full audit on the bead):
 *   - he.decode runs ONLY on text fields routed through stripHtmlTags. URL
 *     fields (attachment href, pavillion id) bypass decode entirely and go raw
 *     to sanitizeExternalUrlHref / _validatePavillionId — out of scope here.
 *   - Double-encoded entities are EXPECTED to survive as inert entity text
 *     (one he.decode pass un-nests one level), never as live markup. See the
 *     double-encode block below for the asserted direction.
 *
 * stripHtmlTags is module-private by design (event.test.ts drives it through
 * public entry points rather than exporting it); these tests follow the same
 * convention via `EventObject.parseInboundEvent`. The assertions confirm
 * every text-field ingestion branch yields plain text: no `<tag` token, no
 * `on*=` handler, no `javascript:`/`data:` attribute scheme.
 *
 * SECURITY BOUNDARY these "inert" assertions rely on:
 *   Federated event text fields are stored as PLAIN TEXT and are NEVER bound
 *   via `v-html`. The only `v-html` sink in the app is admin-authored policy
 *   markdown in instance-policy.vue (guarded by the DOMPurify pipeline tested
 *   in render-markdown.test.ts). Because federated text reaches the DOM only
 *   through text interpolation, token-absence (no `<tag`, no `on*=`, no live
 *   scheme) is a sufficient inertness check here.
 *   IF a future feature ever binds a federated event field to `v-html`, this
 *   boundary collapses: these token-absence assertions would NO LONGER be
 *   sufficient, and that field would need a DOMPurify-grade allowlist sanitizer
 *   instead of the striptags strip path.
 */

/** A parsed field is inert when it carries no tag token, handler, or live scheme. */
function expectInert(value: unknown): void {
  expect(typeof value).toBe('string');
  const s = value as string;
  // No opening tag token survives (striptags removes < … >).
  expect(s).not.toMatch(/<[a-z!/]/i);
  // No inline event-handler attribute survives.
  expect(s).not.toMatch(/\son\w+\s*=/i);
  // No dangerous URI scheme wired into an attribute survives.
  expect(s).not.toMatch(/=\s*["']?\s*(?:javascript|data|vbscript):/i);
}

describe('EventObject.parseInboundEvent — federated XSS strip path', () => {

  // ---------------------------------------------------------------------------
  // Positive controls: one per ingestion branch. Benign HTML must strip to the
  // expected NON-EMPTY plain text. These run first so the negative assertions
  // below are trustworthy — they prove the harness actually reaches each branch
  // and that stripping happens (rather than the field being dropped/empty).
  // ---------------------------------------------------------------------------
  describe('positive controls (harness wiring per ingestion branch)', () => {
    it('bare name/summary strips benign HTML to plain text', () => {
      const r = EventObject.parseInboundEvent({
        name: '<p>Hello <strong>world</strong></p>',
        summary: '<em>Friendly</em> description',
      });
      expect(r.content.en.name).toBe('Hello world');
      expect(r.content.en.description).toBe('Friendly description');
    });

    it('bare content string fallback strips benign HTML to plain text', () => {
      const r = EventObject.parseInboundEvent({
        name: 'Title',
        content: '<p>Body <b>text</b></p>',
      });
      expect(r.content.en.description).toBe('Body text');
    });

    it('nameMap/summaryMap strip benign HTML per language', () => {
      const r = EventObject.parseInboundEvent({
        nameMap: { en: '<b>Bold</b> Title', es: '<i>Evento</i>' },
        summaryMap: { en: '<u>Desc</u>', es: 'Normal' },
      });
      expect(r.content.en.name).toBe('Bold Title');
      expect(r.content.es.name).toBe('Evento');
      expect(r.content.en.description).toBe('Desc');
    });

    it('contentMap fallback (no summaryMap) strips benign HTML to plain text', () => {
      const r = EventObject.parseInboundEvent({
        nameMap: { en: 'Title' },
        contentMap: { en: '<p>Html <strong>Body</strong></p>' },
      });
      expect(r.content.en.description).toBe('Html Body');
    });

    it('pavillion:content strips benign HTML in name, description, accessibilityInfo', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:content': {
          en: {
            name: '<b>Festival</b>',
            description: '<p>A <em>fun</em> time</p>',
            accessibilityInfo: '<i>Ramp access</i>',
          },
        },
      });
      expect(r.content.en.name).toBe('Festival');
      expect(r.content.en.description).toBe('A fun time');
      expect(r.content.en.accessibilityInfo).toBe('Ramp access');
    });

    it('pavillion:place strips benign HTML in name, address, accessibilityInfo', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:place': {
          id: 'https://peer.example/p/1',
          address: '<b>123</b> Main St',
          content: { en: { name: '<i>City Park</i>', accessibilityInfo: '<u>Step-free</u>' } },
        },
      });
      expect(r.location.name).toBe('City Park');
      expect(r.location.address).toBe('123 Main St');
      expect(r.location.content.en.accessibilityInfo).toBe('Step-free');
    });

    it('pavillion:space (parent-path matched) strips benign HTML in content', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:place': {
          id: 'https://peer.example/p/1',
          content: { en: { name: 'Parent Place' } },
        },
        'pavillion:space': {
          id: 'https://peer.example/p/1/spaces/9',
          content: { en: { name: '<b>Main Hall</b>', accessibilityInfo: '<i>Wide doors</i>' } },
        },
      });
      expect(r.space.content.en.name).toBe('Main Hall');
      expect(r.space.content.en.accessibilityInfo).toBe('Wide doors');
    });

    it('flat as:location string strips benign HTML to plain text', () => {
      const r = EventObject.parseInboundEvent({ location: '<b>Downtown</b> Plaza' });
      expect(r.location.name).toBe('Downtown Plaza');
    });

    it('flat as:Place object strips benign HTML in name and address fields', () => {
      const r = EventObject.parseInboundEvent({
        location: {
          type: 'Place',
          name: '<b>Hall</b>',
          address: {
            type: 'PostalAddress',
            streetAddress: '<i>5</i> Ave',
            addressLocality: '<em>Springfield</em>',
          },
        },
      });
      expect(r.location.name).toBe('Hall');
      expect(r.location.address).toBe('5 Ave');
      expect(r.location.city).toBe('Springfield');
    });
  });

  // ---------------------------------------------------------------------------
  // Raw-markup vectors: literal tags reaching the strip path. striptags removes
  // the tag tokens; only inert text content may remain.
  // ---------------------------------------------------------------------------
  describe('raw-markup vectors strip to inert text', () => {
    const rawVectors: Array<{ name: string; input: string }> = [
      { name: 'raw <script>', input: '<script>alert(1)</script>Title' },
      { name: '<img> onerror handler', input: '<img src=x onerror=alert(1)>Title' },
      { name: '<svg><script>', input: '<svg><script>alert(1)</script></svg>Title' },
      { name: '<a> javascript: href', input: '<a href="javascript:alert(1)">Title</a>' },
      { name: '<iframe> srcdoc', input: '<iframe srcdoc="<script>alert(1)</script>">Title</iframe>' },
    ];
    for (const { name, input } of rawVectors) {
      it(`bare name: ${name}`, () => {
        const r = EventObject.parseInboundEvent({ name: input });
        expectInert(r.content.en.name);
        expect(r.content.en.name).not.toContain('script>');
      });
    }

    it('pavillion:content name + description strip raw markup inertly', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:content': {
          en: {
            name: '<script>alert("xss")</script>Event',
            description: '<img src=x onerror=alert(1)>Desc',
          },
        },
      });
      expectInert(r.content.en.name);
      expectInert(r.content.en.description);
    });

    it('flat as:Place name strips raw markup inertly', () => {
      const r = EventObject.parseInboundEvent({
        location: { type: 'Place', name: '<script>alert(1)</script>Park' },
      });
      expectInert(r.location.name);
    });
  });

  // ---------------------------------------------------------------------------
  // Single-encoded entities: the REAL decode-then-strip probe. he.decode turns
  // &lt;script&gt; back into a live <script> token BEFORE striptags runs, so a
  // sanitizer that stripped first and decoded second would leak markup. This
  // confirms ordering: decode → strip → inert.
  // ---------------------------------------------------------------------------
  describe('single-encoded entity vectors (decode-then-strip)', () => {
    const encVectors: Array<{ name: string; input: string }> = [
      { name: '&lt;script&gt; entity', input: '&lt;script&gt;alert(1)&lt;/script&gt;Title' },
      { name: '&lt;img onerror&gt; entity', input: '&lt;img src=x onerror=alert(1)&gt;Title' },
    ];
    for (const { name, input } of encVectors) {
      it(`bare name: ${name}`, () => {
        const r = EventObject.parseInboundEvent({ name: input });
        expectInert(r.content.en.name);
      });
    }

    it('summary field decodes-then-strips single-encoded markup', () => {
      const r = EventObject.parseInboundEvent({
        summary: '&lt;script&gt;steal(cookies)&lt;/script&gt;Safe description',
      });
      expectInert(r.content.en.description);
    });

    it('nameMap value decodes-then-strips single-encoded markup', () => {
      const r = EventObject.parseInboundEvent({
        nameMap: { en: '&lt;img src=x onerror=alert(1)&gt;Evento' },
        summaryMap: { en: 'Desc' },
      });
      expectInert(r.content.en.name);
    });
  });

  // ---------------------------------------------------------------------------
  // Double-encoded entities: CONTRACT test. he.decode runs exactly once, so
  // `&amp;lt;script&amp;gt;` un-nests one level to the inert TEXT `<script>`
  // (entity-decoded but NOT re-parsed as markup). The assertion direction:
  // the result is plain text containing the literal characters `<script>`, and
  // it is inert — there is no live tag token because striptags sees a `<`
  // followed by text, not a parser-recognized element with attributes, and the
  // value is never re-decoded. This documents that a single decode pass cannot
  // be chained by an attacker into live markup.
  // ---------------------------------------------------------------------------
  describe('double-encoded entity vectors (contract: inert text, not markup)', () => {
    it('double-encoded script un-nests one level to inert entity text', () => {
      const r = EventObject.parseInboundEvent({ name: '&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;' });
      // One he.decode pass: &amp; -> & leaves the literal text "<script>…".
      // striptags then removes the angle-bracketed run, leaving inert text.
      // The field is plain text with no live handler/scheme and is never
      // decoded a second time, so no execution context exists.
      expectInert(r.content.en.name);
      // Positive direction: the (now inert) decoded content is present as text,
      // confirming we tested the real un-nest behavior rather than a drop.
      expect(r.content.en.name).toContain('alert(1)');
    });
  });

  // ---------------------------------------------------------------------------
  // striptags parser-edge cases: striptags is a state machine, not a DOM
  // parser. These probe its tokenizer boundaries — no-whitespace attribute
  // separators, null bytes in tag position, and unterminated/broken close
  // sequences. Each must still yield inert output.
  // ---------------------------------------------------------------------------
  describe('striptags parser-edge vectors', () => {
    it('no-whitespace attribute separator (<img/onerror=...>)', () => {
      const r = EventObject.parseInboundEvent({ name: '<img/onerror=alert(1)>Title' });
      expectInert(r.content.en.name);
    });

    it('null byte inside a tag-name run', () => {
      // A NUL embedded in the opening tag-name. striptags treats `<`…`>` as a
      // tag regardless of interior bytes, so the whole run is removed.
      const input = 'pre <scr' + String.fromCharCode(0) + 'ipt>alert(1)</script> post';
      const r = EventObject.parseInboundEvent({ name: input });
      expectInert(r.content.en.name);
      expect(r.content.en.name).not.toContain('script');
    });

    it('unterminated/broken close-tag sequence', () => {
      const r = EventObject.parseInboundEvent({ name: '<img src=x onerror=alert(1)//Trailing' });
      expectInert(r.content.en.name);
    });

    it('mixed live + entity-encoded markup in one field', () => {
      const r = EventObject.parseInboundEvent({ name: 'Hi <b>there</b> &lt;script&gt;x&lt;/script&gt;' });
      expectInert(r.content.en.name);
    });
  });

  // ---------------------------------------------------------------------------
  // Content allow-list. `_sanitizeContentObject` used to spread unhandled entry
  // keys straight through, so a content field the sanitizer had not been taught
  // about (imageAlt was the first) reached storage with no tag stripping at
  // all. The sanitizer now names every key it will emit; anything else is
  // dropped. These assertions are what fails if the allow-list is widened back
  // into a spread.
  // ---------------------------------------------------------------------------
  describe('pavillion:content allow-list', () => {
    it('strips markup in imageAlt, like every other content field', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:content': {
          en: { name: 'Festival', imageAlt: '<img src=x onerror=alert(1)>A crowd at dusk' },
        },
      });
      expectInert(r.content.en.imageAlt);
      expect(r.content.en.imageAlt).toBe('A crowd at dusk');
    });

    it('strips markup in title, the documented fallback for name', () => {
      // fromObject reads `obj.name || obj.title`, so an empty name hands the
      // stored value to title — which the old spread passed through raw.
      const r = EventObject.parseInboundEvent({
        'pavillion:content': { en: { name: '', title: '<b>Festival</b>' } },
      });
      expectInert(r.content.en.title);
      expect(r.content.en.title).toBe('Festival');
    });

    it('drops a content key the sanitizer does not name', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:content': {
          en: {
            name: 'Festival',
            // A field a future model might gain, or one a peer invented.
            imageCaption: '<script>alert(1)</script>',
            mediaId: 'not-yours',
          },
        },
      });
      expect(r.content.en.imageCaption).toBeUndefined();
      expect(r.content.en.mediaId).toBeUndefined();
      expect(Object.keys(r.content.en).sort()).toEqual(
        ['accessibilityInfo', 'description', 'imageAlt', 'name', 'title'],
      );
    });

    it('drops a wire-supplied language, which the entry key already decides', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:content': { en: { name: 'Festival', language: 'fr' } },
      });
      expect(r.content.en.language).toBeUndefined();
    });

    it('drops a non-string content value instead of passing it through', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:content': {
          en: { name: 42, description: { nested: 'object' }, imageAlt: ['an', 'array'] },
        },
      });
      expect(r.content.en.name).toBeUndefined();
      expect(r.content.en.description).toBeUndefined();
      expect(r.content.en.imageAlt).toBeUndefined();
    });

    it('applies the allow-list to the old bare-content format too', () => {
      const r = EventObject.parseInboundEvent({
        content: { en: { name: 'Festival', imageAlt: '<b>A crowd</b>', evil: '<script>x</script>' } },
      });
      expect(r.content.en.imageAlt).toBe('A crowd');
      expect(r.content.en.evil).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Top-level allow-list. The parser builds its result only from the keys it
  // normalizes; no other wire key reaches eventParams. A peer-supplied
  // `calendarId`, `mediaId`, `locationId` or `repostStatus` would otherwise be
  // read by CalendarEvent.fromObject and stored as local state.
  // ---------------------------------------------------------------------------
  describe('top-level allow-list', () => {
    it('drops wire keys the parser does not normalize', () => {
      const r = EventObject.parseInboundEvent({
        name: 'X',
        calendarId: 'some-uuid',
        mediaId: 'm',
        locationId: 'l',
        repostStatus: 'auto',
        evil: 'raw',
      });
      for (const key of ['calendarId', 'mediaId', 'locationId', 'repostStatus', 'evil', 'name']) {
        expect(r).not.toHaveProperty(key);
      }
    });

    it('emits exactly the normalized key set for a full-shape Pavillion object', () => {
      const placeId = 'https://remote.example/places/p1';
      const r = EventObject.parseInboundEvent({
        id: 'https://remote.example/events/e1',
        type: 'Event',
        'pavillion:content': { en: { name: 'Festival' } },
        'pavillion:categories': ['https://remote.example/categories/c1'],
        'pavillion:series': 'https://remote.example/series/s1',
        'pavillion:schedules': [{ start: '2030-01-01T10:00:00Z' }],
        'pavillion:place': { id: placeId, content: { en: { name: 'Hall' } } },
        'pavillion:space': { id: `${placeId}/spaces/s1`, content: { en: { name: 'Room' } } },
        attachment: [{ type: 'Link', rel: 'external', href: 'https://tickets.example/e1' }],
        'pavillion:urlPrompt': 'tickets',
        published: '2029-12-01T00:00:00Z',
        startTime: '2030-01-01T10:00:00Z',
      });
      expect(Object.keys(r).sort()).toEqual([
        'audience',
        'categories',
        'content',
        'createdAt',
        'date',
        'externalUrl',
        'location',
        'schedules',
        'series',
        'space',
        'urlPrompt',
      ]);
    });

    it('does not pass a wire-supplied top-level date through', () => {
      expect(EventObject.parseInboundEvent({ date: '2030-01-01' }).date).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Content shape guard. The allow-list above only protects content that
  // reaches it. A `content` value the resolution chain does not handle (an
  // array, a raw string) must not survive verbatim — unsanitized names stored
  // under language '0'. Malformed content normalizes to absent; it never throws.
  // ---------------------------------------------------------------------------
  describe('content shape guard', () => {
    it('drops an array content instead of passing it through raw', () => {
      const r = EventObject.parseInboundEvent({
        content: [{ name: '<script>alert(1)</script>', evil: 'raw' }],
      });
      expect(r.content).toBeUndefined();
      expect(Object.keys(r)).not.toContain('0');
    });

    it('falls back to the standard AS fields when pavillion:content is an array', () => {
      const r = EventObject.parseInboundEvent({
        name: 'Fallback',
        'pavillion:content': [{ name: '<script>x</script>' }],
      });
      expect(Object.keys(r.content)).toEqual(['en']);
      expect(r.content.en.name).toBe('Fallback');
    });

    it('drops a raw string content that strips to nothing', () => {
      const r = EventObject.parseInboundEvent({
        content: '<img src=x onerror=alert(1)>',
      });
      expect(r.content).toBeUndefined();
    });

    it('drops non-object language entries and keeps the object ones', () => {
      const r = EventObject.parseInboundEvent({
        'pavillion:content': { en: 'a raw string', fr: null, de: 7, es: { name: 'Fiesta' } },
      });
      expect(Object.keys(r.content)).toEqual(['es']);
      expect(r.content.es.name).toBe('Fiesta');
    });

    it('leaves content absent when no language entry survives', () => {
      expect(EventObject.parseInboundEvent({ content: { en: 'raw string' } }).content).toBeUndefined();
      expect(EventObject.parseInboundEvent({ 'pavillion:content': {} }).content).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Structural tripwire for the allow-list.
  //
  // The allow-list is a silent, direction-asymmetric coupling: adding a field
  // to CalendarEventContent (in `src/common`) requires a deliberate edit in the
  // ActivityPub domain, and forgetting that edit fails INVISIBLY — the new
  // field simply never arrives from a peer, with no error anywhere. That is not
  // hypothetical; it is exactly what happened to `imageAlt`, which was added to
  // the model in an earlier bead and reached the wire unhandled.
  //
  // The assertions above catch the allow-list being widened back into a spread.
  // This one catches the opposite direction: a new content field on the model
  // that nobody added to the allow-list.
  // ---------------------------------------------------------------------------
  describe('content allow-list tracks the CalendarEventContent model', () => {
    it('names every key CalendarEventContent.toObject emits, except language', () => {
      // ALLOWED_CONTENT_KEYS is module-private, so read it the way a peer
      // experiences it: the key set the sanitizer emits for a content entry.
      const allowList = Object.keys(
        EventObject.parseInboundEvent({
          'pavillion:content': { en: { name: 'Festival' } },
        }).content.en,
      ).sort();

      // `language` is the one deliberate exclusion: an entry's language is the
      // key it is filed under, and the calendar service overwrites any
      // wire-supplied value with that key.
      const emittedContentKeys = Object.keys(new CalendarEventContent('en').toObject())
        .filter((key) => key !== 'language')
        .sort();

      // `title` needs no exception here, and is not excused into one. It is not
      // a declared CalendarEventContent field, but toObject() emits it
      // alongside `name` as the wire alias that fromObject reads back
      // (`obj.name || obj.title`). It is genuinely part of the emitted key set,
      // so it belongs in the allow-list on its own terms and the comparison
      // below is exact rather than fudged.
      expect(emittedContentKeys).toContain('title');

      expect(
        allowList,
        'CalendarEventContent.toObject() emits a key the inbound federation '
        + 'sanitizer does not name. Add the key to ALLOWED_CONTENT_KEYS in '
        + 'src/server/activitypub/model/object/event.ts, or a peer can never '
        + 'send this field.',
      ).toEqual(emittedContentKeys);
    });
  });
});

/**
 * The remote-editor envelope (`object.eventParams` on a Person-actor Create or
 * Update) is a fourth inbound wire format. It is parsed under the same rule as
 * the other three — strip markup, close the key set — and anything it names
 * outside the allow-list (media, series, ids, routing state) is never taken
 * from a peer. See DEC-014, "Inbound content is allow-listed by the receiver".
 */
describe('EventObject.parseRemoteEditorParams — remote-editor envelope', () => {
  const editorUri = 'https://editor.example/users/alice';
  const editorObject = { id: 'https://editor.example/events/e1', attributedTo: editorUri };

  describe('content', () => {
    it('strips markup from name, description and accessibilityInfo', () => {
      const r = EventObject.parseRemoteEditorParams({
        content: {
          en: {
            name: '<b>Festival</b><script>alert(1)</script>',
            description: '<p>A <img src=x onerror=alert(1)>fun time</p>',
            accessibilityInfo: '<a href="javascript:alert(1)">Ramp</a>',
          },
        },
      }, { actorUri: editorUri, apObject: editorObject });

      expectInert(r.content!.en.name);
      expectInert(r.content!.en.description);
      expectInert(r.content!.en.accessibilityInfo);
      expect(r.content!.en.description).toBe('A fun time');
      expect(r.content!.en.accessibilityInfo).toBe('Ramp');
    });

    it('closes the content key set and drops non-string values', () => {
      const r = EventObject.parseRemoteEditorParams({
        content: {
          en: { name: 42, description: { nested: 'object' }, imageAlt: ['x'], evil: '<script>x</script>', language: 'fr' },
          fr: 'a raw string',
        },
      }, { actorUri: editorUri, apObject: editorObject });

      expect(Object.keys(r.content!)).toEqual(['en']);
      expect(Object.keys(r.content!.en).sort()).toEqual(
        ['accessibilityInfo', 'description', 'imageAlt', 'name', 'title'],
      );
      expect(r.content!.en.name).toBeUndefined();
      expect(r.content!.en.description).toBeUndefined();
      expect(r.content!.en.imageAlt).toBeUndefined();
    });

    it('leaves content absent when no language entry survives', () => {
      const r = EventObject.parseRemoteEditorParams({ content: { en: null } }, { actorUri: editorUri });
      expect(r).not.toHaveProperty('content');
    });
  });

  describe('top-level allow-list', () => {
    it('drops every envelope key outside the allow-list', () => {
      const dropped = {
        id: 'some-local-uuid',
        calendarId: 'other-calendar',
        eventSourceUrl: 'javascript:alert(1)',
        media: { id: 'local-media' },
        mediaId: 'local-media',
        mediaFocalPointX: 99,
        mediaFocalPointY: -5,
        mediaZoom: 1000,
        series: { id: 'local-series' },
        categories: [{ id: 'local-category' }],
        locationId: 'local-location',
        spaceId: 'local-space',
        repostStatus: 'auto',
        sourceCalendar: { id: 'x' },
        date: '2030-01-01',
        createdAt: '2000-01-01T00:00:00Z',
        isRecurring: true,
        recurrenceSummary: 'every day',
      };
      const r = EventObject.parseRemoteEditorParams(
        { ...dropped, content: { en: { name: 'Festival' } } },
        { actorUri: editorUri, apObject: editorObject },
      );

      for (const key of Object.keys(dropped)) {
        expect(r).not.toHaveProperty(key);
      }
      expect(r.content!.en.name).toBe('Festival');
    });

    it('returns an empty result for a non-object envelope', () => {
      for (const raw of [null, undefined, 'string', 42, ['array']]) {
        expect(EventObject.parseRemoteEditorParams(raw, { actorUri: editorUri })).toEqual({});
      }
    });

    it('takes no own __proto__ or constructor key and leaves Object.prototype untouched', () => {
      const raw = JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}, "content": {"en": {"name": "Festival"}}}');
      const r = EventObject.parseRemoteEditorParams(raw, { actorUri: editorUri });

      expect(Object.prototype.hasOwnProperty.call(r, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(r, 'constructor')).toBe(false);
      expect(({} as any).polluted).toBeUndefined();
      expect((r as any).polluted).toBeUndefined();
    });
  });

  describe('externalUrl + urlPrompt', () => {
    it('keeps a valid pair', () => {
      const r = EventObject.parseRemoteEditorParams(
        { externalUrl: 'https://tickets.example/e1', urlPrompt: 'tickets' },
        { actorUri: editorUri },
      );
      expect(r.externalUrl).toBe('https://tickets.example/e1');
      expect(r.urlPrompt).toBe('tickets');
    });

    it('nulls both when the href is not http(s)', () => {
      const r = EventObject.parseRemoteEditorParams(
        { externalUrl: 'javascript:alert(1)', urlPrompt: 'tickets' },
        { actorUri: editorUri },
      );
      expect(r.externalUrl).toBeNull();
      expect(r.urlPrompt).toBeNull();
    });

    it('nulls both when the prompt is not a known token', () => {
      const r = EventObject.parseRemoteEditorParams(
        { externalUrl: 'https://tickets.example/e1', urlPrompt: 'click-me' },
        { actorUri: editorUri },
      );
      expect(r.externalUrl).toBeNull();
      expect(r.urlPrompt).toBeNull();
    });

    it('emits neither key when the envelope names neither', () => {
      const r = EventObject.parseRemoteEditorParams({ content: { en: { name: 'x' } } }, { actorUri: editorUri });
      expect(r).not.toHaveProperty('externalUrl');
      expect(r).not.toHaveProperty('urlPrompt');
    });
  });

  describe('schedules', () => {
    it('passes only the keys a schedule is read from', () => {
      const r = EventObject.parseRemoteEditorParams({
        schedules: [{
          id: 's1',
          start: '2030-01-01T10:00:00Z',
          end: '2030-01-01T11:00:00Z',
          eventEndTime: '2030-01-01T11:00:00Z',
          frequency: 'weekly',
          interval: 1,
          count: 3,
          byDay: ['MO'],
          isException: false,
          timezone: 'America/Los_Angeles',
          eventId: 'someone-elses-event',
          evil: 'raw',
        }],
      }, { actorUri: editorUri, apObject: editorObject });

      expect(Object.keys(r.schedules[0]).sort()).toEqual([
        'byDay', 'count', 'end', 'eventEndTime', 'frequency', 'id', 'interval', 'isException', 'start', 'timezone',
      ]);
      expect(r.schedules[0].timezone).toBe('America/Los_Angeles');
    });

    it('drops a non-array schedules value and non-object entries', () => {
      expect(EventObject.parseRemoteEditorParams({ schedules: 'raw' }, { actorUri: editorUri }))
        .not.toHaveProperty('schedules');
      const r = EventObject.parseRemoteEditorParams(
        { schedules: [null, 'raw', { start: '2030-01-01T10:00:00Z' }] },
        { actorUri: editorUri, apObject: editorObject },
      );
      expect(r.schedules).toEqual([{ start: '2030-01-01T10:00:00Z' }]);
    });

    it('keeps hideFromPublic when the editor shares the event origin', () => {
      const r = EventObject.parseRemoteEditorParams(
        { schedules: [{ start: '2030-01-01T10:00:00Z', isException: true, hideFromPublic: false }] },
        { actorUri: editorUri, apObject: editorObject },
      );
      expect(r.schedules[0].hideFromPublic).toBe(false);
    });

    it('strips hideFromPublic when the editor is not on the event origin', () => {
      const r = EventObject.parseRemoteEditorParams(
        { schedules: [{ start: '2030-01-01T10:00:00Z', isException: true, hideFromPublic: false }] },
        { actorUri: editorUri, apObject: { id: 'https://origin.example/calendars/owner/events/e1' } },
      );
      expect(r.schedules[0]).not.toHaveProperty('hideFromPublic');
      expect(r.schedules[0].isException).toBe(true);
    });

    it('strips hideFromPublic when the event origin is unknown', () => {
      const r = EventObject.parseRemoteEditorParams(
        { schedules: [{ start: '2030-01-01T10:00:00Z', hideFromPublic: false }] },
        { actorUri: editorUri },
      );
      expect(r.schedules[0]).not.toHaveProperty('hideFromPublic');
    });
  });

  describe('location and space', () => {
    it('strips markup from location fields and drops id, spaces and calendarId', () => {
      const r = EventObject.parseRemoteEditorParams({
        location: {
          id: 'someone-elses-location',
          calendarId: 'other-calendar',
          name: '<b>Hall</b>',
          address: '<script>x</script>123 Main St',
          city: '<i>Town</i>',
          state: 'ST',
          postalCode: '<u>12345</u>',
          country: 'US',
          content: { en: { language: 'en', accessibilityInfo: '<b>Ramp</b>', evil: 'raw' } },
          spaces: [{ id: 'someone-elses-space' }],
        },
      }, { actorUri: editorUri });

      expect(r.location).toEqual({
        name: 'Hall',
        address: 'x123 Main St',
        city: 'Town',
        state: 'ST',
        postalCode: '12345',
        country: 'US',
        content: { en: { accessibilityInfo: 'Ramp' } },
      });
    });

    it('keeps a location originUri on the editor host and drops one on any other host', () => {
      const own = EventObject.parseRemoteEditorParams(
        { location: { name: 'Hall', originUri: 'https://editor.example/calendars/c/places/p1' } },
        { actorUri: editorUri },
      );
      expect(own.location!.originUri).toBe('https://editor.example/calendars/c/places/p1');

      const foreign = EventObject.parseRemoteEditorParams(
        { location: { name: 'Hall', originUri: 'https://victim.example/calendars/c/places/p1' } },
        { actorUri: editorUri },
      );
      expect(foreign.location!.name).toBe('Hall');
      expect(foreign.location).not.toHaveProperty('originUri');
    });

    it('keeps a space only by a validated originUri and never emits its id', () => {
      const r = EventObject.parseRemoteEditorParams({
        location: { name: 'Hall', originUri: 'https://editor.example/places/p1' },
        space: {
          id: 'someone-elses-space',
          placeId: 'someone-elses-location',
          originUri: 'https://editor.example/places/p1/spaces/s1',
          content: { en: { name: '<b>Room</b>', accessibilityInfo: 'Lift' } },
        },
      }, { actorUri: editorUri });

      expect(r.space).toEqual({
        originUri: 'https://editor.example/places/p1/spaces/s1',
        content: { en: { name: 'Room', accessibilityInfo: 'Lift' } },
      });
    });

    it('drops a space whose originUri is missing or on another host', () => {
      for (const space of [
        { id: 'someone-elses-space' },
        { id: 'someone-elses-space', originUri: 'https://victim.example/places/p1/spaces/s1' },
      ]) {
        const r = EventObject.parseRemoteEditorParams(
          { location: { name: 'Hall' }, space },
          { actorUri: editorUri },
        );
        expect(r).not.toHaveProperty('space');
      }
    });

    it('drops a non-object location or space', () => {
      const r = EventObject.parseRemoteEditorParams(
        { location: 'raw', space: ['raw'] },
        { actorUri: editorUri },
      );
      expect(r).not.toHaveProperty('location');
      expect(r).not.toHaveProperty('space');
    });
  });

  // Structural tripwire: the envelope parser may only ever emit keys the AS
  // parser also emits, so a remote editor can never set a field a peer's
  // calendar actor could not.
  it('emits a subset of the parseInboundEvent key set', () => {
    const editorKeys = Object.keys(EventObject.parseRemoteEditorParams({
      content: { en: { name: 'Festival' } },
      schedules: [{ start: '2030-01-01T10:00:00Z' }],
      location: { name: 'Hall', originUri: 'https://editor.example/places/p1' },
      space: { originUri: 'https://editor.example/places/p1/spaces/s1', content: { en: { name: 'Room' } } },
      externalUrl: 'https://tickets.example/e1',
      urlPrompt: 'tickets',
    }, { actorUri: editorUri, apObject: editorObject }));

    const inboundKeys = Object.keys(EventObject.parseInboundEvent({
      id: 'https://remote.example/events/e1',
      'pavillion:content': { en: { name: 'Festival' } },
      'pavillion:categories': ['https://remote.example/categories/c1'],
      'pavillion:series': 'https://remote.example/series/s1',
      'pavillion:schedules': [{ start: '2030-01-01T10:00:00Z' }],
      'pavillion:place': { id: 'https://remote.example/places/p1', content: { en: { name: 'Hall' } } },
      'pavillion:space': { id: 'https://remote.example/places/p1/spaces/s1', content: { en: { name: 'Room' } } },
      attachment: [{ type: 'Link', rel: 'external', href: 'https://tickets.example/e1' }],
      'pavillion:urlPrompt': 'tickets',
      published: '2029-12-01T00:00:00Z',
      startTime: '2030-01-01T10:00:00Z',
    }));

    expect(editorKeys.sort()).toEqual(['content', 'externalUrl', 'location', 'schedules', 'space', 'urlPrompt']);
    for (const key of editorKeys) {
      expect(inboundKeys).toContain(key);
    }
  });
});
