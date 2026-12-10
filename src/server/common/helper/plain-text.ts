import striptags from 'striptags';
import { decode } from 'he';

/**
 * Bidi control characters. These can be used to spoof displayed text direction
 * (Trojan Source class).
 *
 * Covered:
 * - U+061C ALM (Arabic Letter Mark)
 * - U+200E LRM (Left-to-Right Mark)
 * - U+200F RLM (Right-to-Left Mark)
 * - U+202A LRE (Left-to-Right Embedding)
 * - U+202B RLE (Right-to-Left Embedding)
 * - U+202C PDF (Pop Directional Formatting)
 * - U+202D LRO (Left-to-Right Override)
 * - U+202E RLO (Right-to-Left Override)
 * - U+2066 LRI (Left-to-Right Isolate)
 * - U+2067 RLI (Right-to-Left Isolate)
 * - U+2068 FSI (First Strong Isolate)
 * - U+2069 PDI (Pop Directional Isolate)
 */
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * Zero-width characters. They render as nothing, so they let otherwise
 * identical strings differ, and let text hide content from a reader while
 * still carrying it.
 *
 * Covered: U+200B ZWSP, U+200C ZWNJ, U+200D ZWJ, U+2060 word joiner,
 * U+FEFF BOM / zero-width no-break space.
 */
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;

/**
 * C0 controls (U+0000-U+001F) except tab and newline, plus DEL (U+007F) and
 * the C1 controls (U+0080-U+009F). Carriage return is removed here; any
 * newline beside it survives to be collapsed below.
 */
// Matching control codepoints is this table's entire purpose, so the rule is
// disabled for this one line rather than weakened for the whole repository.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/**
 * A run of the tab/newline characters kept by {@link CONTROL_RE}, plus
 * U+2028 (LINE SEPARATOR) and U+2029 (PARAGRAPH SEPARATOR), which clients
 * that honour them render as line breaks.
 */
const LINE_BREAK_RUN_RE = /[\t\n\u2028\u2029]+/g;

/**
 * Reduces arbitrary, possibly hostile text to plain text: no markup, no
 * invisible characters, no control characters.
 *
 * The result is NOT HTML-escaped. Stripping tags is not escaping: `"`, `'`,
 * and any bare `<` or `>` that did not form a well-formed tag survive
 * unchanged, so a value such as `" onmouseover="alert(1)` passes through this
 * helper intact. Every caller must escape at its own sink — an HTML attribute
 * (`alt="..."`, `<meta content="...">`), a text node, or a URL. Vue's `:alt`
 * binding and Handlebars' `{{ }}` do that escaping; raw string concatenation
 * into markup does not, and `v-html` or `{{{ }}}` must never receive this
 * output.
 *
 * Steps:
 * 1. Return '' for null/undefined or non-string input (trust-boundary guard)
 * 2. Decode HTML entities (e.g. `&lt;script&gt;` -> `<script>`)
 * 3. Strip HTML tags using a well-tested library
 * 4. Remove bidi controls, zero-width characters, and C0/C1 controls other
 *    than tab and newline
 * 5. Collapse runs of tabs, newlines, U+2028 and U+2029 to a single space
 *
 * Ordinary spaces are left as they are: this normalizes away what cannot be
 * seen, not the author's spacing. Callers decide about trimming and length.
 *
 * **Call this exactly once on any given value — it is deliberately not
 * idempotent, and a second pass is a security regression, not a no-op.**
 * Step 2 decodes once and step 3 strips once, so a double-encoded payload
 * gives up one layer per pass: `&amp;lt;b&amp;gt;bold&amp;lt;/b&amp;gt;`
 * becomes `&lt;b&gt;bold&lt;/b&gt;` after one call and `bold` after two.
 * Running it twice is therefore a double-decode, which is the entity-smuggling
 * vector single-decode exists to close, and it also makes the stored value
 * depend on how many times the write path happened to normalize. Every write
 * path today calls it exactly once, via `validateImageAlt`/`sanitizeImageAlt`
 * or `sanitize`; a caller that already holds normalized text must not
 * re-normalize it "to be safe".
 *
 * **One sanctioned exception: federated text.** The ActivityPub parser runs
 * its own `striptags(he.decode(...))` over inbound values as it normalizes the
 * wire object, and the calendar domain then runs `sanitizeImageAlt` (and so
 * this helper) over the same value on the way into storage, so those two
 * passes compose into a double-decode. That is the arrangement DEC-014
 * records, and it is deliberate: neither layer may be load-bearing for the
 * other's guarantee, because `sanitizeImageAlt` is also the door a
 * non-federated caller comes through and must hold on its own. The
 * composition is tolerable because this helper decodes and *then* strips: the
 * second decode's output is handed straight to `striptags`, so a layer of
 * entity encoding that survives the first pass is unwrapped into markup and
 * removed rather than stored as markup. What the double pass can change is the
 * surviving *text* of a deliberately double-encoded payload, which is a
 * fidelity cost on hostile input, not an escape. Nothing else may claim this
 * exception — it is written down here because the passes are in two different
 * domains and neither can see the other.
 *
 * This is defense-in-depth, never the only defense: escaping at the sink is
 * still the caller's obligation.
 *
 * @param {unknown} text - Raw user-supplied or federated text
 * @returns {string} Plain-text form of the input
 */
export function toPlainText(text: unknown): string {
  // Step 1: Nullish/type guard — this helper sits at a trust boundary and may
  // receive nullable or untyped values; `he.decode` throws on non-strings.
  if (text == null || typeof text !== 'string') return '';

  // Step 2: Decode HTML entities so that encoded tags become real tags
  // before we strip them (e.g. &lt;script&gt; -> <script>)
  const decoded = decode(text);

  // Step 3: Strip any remaining HTML tags
  const stripped = striptags(decoded);

  // Steps 4 and 5
  return stripped
    .replace(BIDI_CONTROL_RE, '')
    .replace(ZERO_WIDTH_RE, '')
    .replace(CONTROL_RE, '')
    .replace(LINE_BREAK_RUN_RE, ' ');
}

/** Line terminators other than LF, normalized to LF before line handling. */
const LINE_TERMINATOR_RE = /\r\n|\r|\u2028|\u2029/g;

/** Every character that can end a line or move to a tab stop. */
const SINGLE_LINE_BREAK_RE = /\r\n|[\r\n\t\u2028\u2029]/g;

/** Removes the invisible and control characters shared by both helpers. */
function stripInvisible(value: string): string {
  return value
    .replace(BIDI_CONTROL_RE, '')
    .replace(ZERO_WIDTH_RE, '')
    .replace(CONTROL_RE, '');
}

/**
 * Reduces a value to one line for a plain-text email body or subject.
 *
 * Line breaks (CR, LF, CRLF, U+2028, U+2029) and tabs become a single space;
 * bidi controls, zero-width characters and C0/C1 controls are removed. Unlike
 * {@link toPlainText} it neither decodes entities nor strips tags, so it is
 * idempotent and safe to run on a value that already went through
 * `toPlainText` on the write path.
 *
 * @param value - Text to flatten; non-strings yield ''
 * @returns The value on a single line
 */
export function toSingleLine(value: string): string {
  if (typeof value !== 'string') return '';
  return stripInvisible(value.replace(SINGLE_LINE_BREAK_RE, ' '));
}

/**
 * Fences multi-line user text for a plain-text email body.
 *
 * Keeps the author's line breaks but prefixes every line with "> " (a bare ">"
 * for blank lines), so the text cannot pass as the email's own copy. Bidi,
 * zero-width and control characters are removed. Does not decode entities or
 * strip tags. Returns '' for empty input so `{{#if value}}` still works.
 *
 * @param value - Text to quote; non-strings yield ''
 * @returns The quoted text
 */
export function quoteLines(value: string): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripInvisible(
    value.replace(LINE_TERMINATOR_RE, '\n').replace(/\t/g, ' '),
  ).trim();
  if (cleaned === '') return '';
  return cleaned
    .split('\n')
    .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n');
}
