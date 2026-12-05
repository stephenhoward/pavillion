import { describe, it, expect } from 'vitest';

import { uiResources } from '@/common/ui/locales';
import { AVAILABLE_LANGUAGES } from '@/common/i18n/languages';

/**
 * Parity guard for the shared `ui` namespace.
 *
 * Shared components own their keys (see ../README.md), so every app that
 * mounts one renders whatever these bundles say. A key added to English but
 * not to Spanish or French does not fail anywhere else: i18next quietly falls
 * back to English and the visitor sees one untranslated label in an otherwise
 * translated view. This test fails instead.
 *
 * Bundles may nest one group per component (`share_link.*`), so both checks
 * run over dotted leaf paths, not top-level keys.
 */

const LANGUAGE_CODES = AVAILABLE_LANGUAGES.map(language => language.code);

type Bundle = { [key: string]: string | Bundle };

/** Flattens a nested bundle into `{ 'group.key': value }` over its leaves. */
function leaves(bundle: Bundle, prefix = ''): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(bundle)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') {
      Object.assign(result, leaves(value, path));
    }
    else {
      result[path] = value;
    }
  }
  return result;
}

const englishLeaves = leaves(uiResources.en.ui as Bundle);

describe('ui namespace bundles', () => {
  it('provides a bundle for every available language', () => {
    expect(Object.keys(uiResources).sort()).toEqual([...LANGUAGE_CODES].sort());
  });

  describe.each(LANGUAGE_CODES)('%s', (code) => {
    const bundle = leaves((uiResources as Record<string, { ui: Bundle }>)[code].ui);

    it('has exactly the same keys as English', () => {
      expect(Object.keys(bundle).sort()).toEqual(Object.keys(englishLeaves).sort());
    });

    it('has a non-empty string for every key', () => {
      for (const [key, value] of Object.entries(bundle)) {
        expect(typeof value, key).toBe('string');
        expect((value as string).trim(), key).not.toBe('');
      }
    });

    it('interpolates {{count}} in both plural forms of more_events', () => {
      expect(bundle.more_events_one).toContain('{{count}}');
      expect(bundle.more_events_other).toContain('{{count}}');
    });

    it('interpolates {{name}} in every named share_link string', () => {
      for (const key of ['aria_share_named', 'aria_copy_link_named', 'success_copied_named']) {
        expect(bundle[`share_link.${key}`], key).toContain('{{name}}');
      }
    });
  });
});
