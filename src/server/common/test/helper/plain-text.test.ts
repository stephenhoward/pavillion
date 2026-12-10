import { describe, it, expect } from 'vitest';

import { toPlainText, toSingleLine, quoteLines } from '@/server/common/helper/plain-text';

describe('toPlainText', () => {
  // ---------------------------------------------------------------------------
  // Nullish and non-string inputs
  // ---------------------------------------------------------------------------

  it('should return empty string for null input', () => {
    expect(toPlainText(null)).toBe('');
  });

  it('should return empty string for undefined input', () => {
    expect(toPlainText(undefined)).toBe('');
  });

  it('should return empty string for a non-string input', () => {
    expect(toPlainText({ alt: 'text' })).toBe('');
    expect(toPlainText(42)).toBe('');
  });

  it('should handle an empty string', () => {
    expect(toPlainText('')).toBe('');
  });

  // ---------------------------------------------------------------------------
  // HTML stripping and entity decoding
  // ---------------------------------------------------------------------------

  it('should strip HTML tags', () => {
    expect(toPlainText('<b>x</b>')).toBe('x');
  });

  it('should decode HTML entities before stripping tags', () => {
    expect(toPlainText('&lt;script&gt;alert(1)&lt;/script&gt;')).toBe('alert(1)');
  });

  it('should preserve benign decoded entities', () => {
    expect(toPlainText('Alice &amp; Bob')).toBe('Alice & Bob');
  });

  // ---------------------------------------------------------------------------
  // Unicode control classes
  // ---------------------------------------------------------------------------

  it('should remove bidi control characters', () => {
    expect(toPlainText('Alice\u202EBob')).toBe('AliceBob');
    expect(toPlainText('Alice\u061C\u200E\u200F\u2066\u2069Bob')).toBe('AliceBob');
  });

  it('should remove zero-width characters', () => {
    expect(toPlainText('Alice\u200BBob')).toBe('AliceBob');
    expect(toPlainText('Alice\u200C\u200D\u2060\uFEFFBob')).toBe('AliceBob');
  });

  it('should remove C0 control characters other than tab and newline', () => {
    expect(toPlainText('Alice\u0007Bob')).toBe('AliceBob');
    expect(toPlainText('Alice\u0000\u001FBob')).toBe('AliceBob');
  });

  it('should remove DEL and C1 control characters', () => {
    expect(toPlainText('Alice\u007FBob')).toBe('AliceBob');
    expect(toPlainText('Alice\u0085\u009FBob')).toBe('AliceBob');
  });

  // ---------------------------------------------------------------------------
  // Whitespace collapsing
  // ---------------------------------------------------------------------------

  it('should collapse a newline to a single space', () => {
    expect(toPlainText('Alice\nBob')).toBe('Alice Bob');
  });

  it('should collapse a run of newlines and tabs to a single space', () => {
    expect(toPlainText('Alice\n\n\t\nBob')).toBe('Alice Bob');
  });

  it('should collapse a CRLF to a single space', () => {
    // CR is a C0 control and is removed, leaving the newline behind to collapse.
    expect(toPlainText('Alice\r\nBob')).toBe('Alice Bob');
  });

  it('should collapse a U+2028 line separator to a single space', () => {
    expect(toPlainText('Alice\u2028Bob')).toBe('Alice Bob');
  });

  it('should collapse a U+2029 paragraph separator to a single space', () => {
    expect(toPlainText('Alice\u2029Bob')).toBe('Alice Bob');
  });

  it('should collapse a mixed run of line breaks, separators and tabs to one space', () => {
    expect(toPlainText('Alice\n\u2028\t\u2029\r\nBob')).toBe('Alice Bob');
  });

  it('should leave no U+2028 or U+2029 in the output', () => {
    expect(toPlainText('\u2028<b>a</b>\u2029&#x2028;b')).not.toMatch(/[\u2028\u2029]/);
  });

  // ---------------------------------------------------------------------------
  // Ordinary text is left alone
  // ---------------------------------------------------------------------------

  it('should keep ordinary Unicode text unchanged', () => {
    expect(toPlainText('Café Ünicode — 日本語 🎉'))
      .toBe('Café Ünicode — 日本語 🎉');
  });

  it('should keep ordinary interior spaces unchanged', () => {
    expect(toPlainText('  a  b  ')).toBe('  a  b  ');
  });

  // ---------------------------------------------------------------------------
  // The output is plain text, NOT HTML-escaped
  // ---------------------------------------------------------------------------
  //
  // These pin the caller contract: stripping tags is not escaping. Callers
  // rendering into an attribute or any other HTML context must escape at the
  // sink. A change that makes these fail is a change to the contract, not a
  // broken test.

  it('should leave double quotes unescaped', () => {
    expect(toPlainText('A "quoted" dog')).toBe('A "quoted" dog');
  });

  it('should leave single quotes unescaped', () => {
    expect(toPlainText("A dog's beach")).toBe("A dog's beach");
  });

  it('should leave a bare less-than or greater-than unescaped', () => {
    expect(toPlainText('a < b and c > d')).toBe('a < b and c > d');
  });

  it('should leave an attribute-breaking payload intact', () => {
    // Not exploitable at today's sinks (Vue :alt, Handlebars {{ }}), but this
    // is what reaches them — the helper does no escaping of its own.
    expect(toPlainText('" onmouseover="alert(1)')).toBe('" onmouseover="alert(1)');
  });

  // ---------------------------------------------------------------------------
  // Call-exactly-once contract.
  //
  // This helper is deliberately NOT idempotent, and these tests exist so that
  // property is a recorded decision rather than a surprise. It decodes once and
  // strips once, so each pass peels one layer off a double-encoded payload.
  // Running it twice is a double-decode — the entity-smuggling vector that
  // single-decode exists to close — and it also makes the stored value depend
  // on how many times a write path happened to normalize.
  //
  // If someone "fixes" this to be idempotent, that is a security change and
  // needs to be reasoned about, not a cleanup. These tests should fail loudly.
  // ---------------------------------------------------------------------------
  describe('is deliberately not idempotent', () => {
    it('peels exactly one layer off a double-encoded payload per call', () => {
      const doubleEncoded = '&amp;lt;b&amp;gt;bold&amp;lt;/b&amp;gt;';

      const once = toPlainText(doubleEncoded);
      expect(once).toBe('&lt;b&gt;bold&lt;/b&gt;');

      // The second call decodes what the first left encoded and then strips the
      // tag it just revealed. This is why callers must normalize exactly once.
      expect(toPlainText(once)).toBe('bold');
      expect(toPlainText(once)).not.toBe(once);
    });

    it('turns a double-encoded script tag into a live-looking one on a second pass', () => {
      const once = toPlainText('&amp;lt;script&amp;gt;x&amp;lt;/script&amp;gt;');
      expect(once).toBe('&lt;script&gt;x&lt;/script&gt;');
      expect(toPlainText(once)).toBe('x');
    });

    it('is stable for input that was never encoded', () => {
      // The hazard is specific to encoded input; ordinary text is unaffected,
      // which is why a stray second call is easy to miss in review.
      for (const value of ['plain text', 'a dog on a beach', '&lt;b&gt;once&lt;/b&gt;']) {
        expect(toPlainText(toPlainText(value))).toBe(toPlainText(value));
      }
    });
  });
});

describe('toSingleLine', () => {
  it('turns CRLF, CR, LF, tab, U+2028 and U+2029 into one space each', () => {
    expect(toSingleLine('a\r\nb')).toBe('a b');
    expect(toSingleLine('a\rb')).toBe('a b');
    expect(toSingleLine('a\nb')).toBe('a b');
    expect(toSingleLine('a\tb')).toBe('a b');
    expect(toSingleLine('a\u2028b\u2029c')).toBe('a b c');
  });

  it('removes bidi, zero-width and control characters', () => {
    expect(toSingleLine('a\u202Eb')).toBe('ab');
    expect(toSingleLine('a\u200Bb')).toBe('ab');
    expect(toSingleLine('a\u0000b\u007Fc\u0085d')).toBe('abcd');
  });

  it('does not decode entities or strip tags', () => {
    expect(toSingleLine('&lt;b&gt; <i>x</i>')).toBe('&lt;b&gt; <i>x</i>');
  });

  it('is idempotent', () => {
    const value = 'a\r\n\u202Eb\u200B\tc&amp;lt;';
    expect(toSingleLine(toSingleLine(value))).toBe(toSingleLine(value));
  });

  it('returns an empty string for non-strings', () => {
    expect(toSingleLine(undefined as unknown as string)).toBe('');
  });
});

describe('quoteLines', () => {
  it('prefixes every line, using a bare > for blank lines', () => {
    expect(quoteLines('one\n\nReview here: https://evil.example'))
      .toBe('> one\n>\n> Review here: https://evil.example');
  });

  it('normalizes CRLF, CR, U+2028 and U+2029 to line breaks', () => {
    expect(quoteLines('a\r\nb\rc\u2028d\u2029e')).toBe('> a\n> b\n> c\n> d\n> e');
  });

  it('returns an empty string for empty or whitespace-only input', () => {
    expect(quoteLines('')).toBe('');
    expect(quoteLines(' \n\r\n ')).toBe('');
  });

  it('removes bidi, zero-width and control characters', () => {
    expect(quoteLines('a\u202Eb\u200Bc\u0000d')).toBe('> abcd');
  });

  it('does not decode entities', () => {
    expect(quoteLines('&lt;script&gt;')).toBe('> &lt;script&gt;');
  });

  it('cannot start a line without the prefix', () => {
    for (const line of quoteLines('x\r\n\u202E\u2028y\n\n\nz').split('\n')) {
      expect(line).toMatch(/^>( |$)/);
    }
  });
});
