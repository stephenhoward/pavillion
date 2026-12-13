import i18next from 'i18next';
import type { EventLocationSpace } from '@/common/model/location';
import type { TranslatedModel, TranslatedContentModel } from '@/common/model/model';
import { DEFAULT_LANGUAGE_CODE } from '@/common/i18n/languages';

/**
 * Client-side composable for resolving localized content from translated models.
 *
 * Uses `i18next.language` directly (the client app's i18n integration), with
 * fallback to the first available language on the model.
 *
 * The shared equivalent is `src/common/ui/composables/useLocalizedContent.ts`,
 * which the public site and the widget both consume. It reads the language
 * through `useLocale`, which derives the locale from a locale-prefixed route
 * (`/es/my-calendar`). The client app has no such routes, so it reads
 * `i18next.language` instead and the two stay separate. Reconciling them is
 * part of the open client-consumer question on pv-z1in.
 */
export function useLocalizedContent() {
  /**
   * Returns the Space's name in the current i18n language, falling back to the
   * first available language with content. Returns `''` when the input is
   * null/undefined or has no populated content.
   */
  function spaceDisplayName(space: EventLocationSpace | null | undefined): string {
    if (!space) return '';
    const lang = i18next.language || 'en';
    const languages = space.getLanguages();
    if (languages.length === 0) return '';
    const preferred = languages.includes(lang) ? lang : languages[0];
    return space.content(preferred).name ?? '';
  }

  /**
   * Returns the model's content in the owner's interface language.
   *
   * Resolution order, each step asking `hasContent`:
   * 1. The interface language. `resolvedLanguage` is read first so a regional
   *    tag such as `en-US` still resolves to the loaded `en` bundle.
   * 2. DEFAULT_LANGUAGE_CODE
   * 3. The first language the model has content for
   *
   * Reading is side-effect free for any model that has a content row:
   * `content(lang)` on a missing language creates an empty row, so it is only
   * called for a language already present on the model. Only a model with no
   * rows at all falls through to `content(lang)`, which materialises an empty
   * row for the interface language, the same as reading `content('en')` did.
   */
  function localizedContent<T extends TranslatedContentModel>(model: TranslatedModel<T>): T {
    const lang = i18next.resolvedLanguage || i18next.language || DEFAULT_LANGUAGE_CODE;

    if (model.hasContent(lang)) return model.content(lang);
    if (model.hasContent(DEFAULT_LANGUAGE_CODE)) return model.content(DEFAULT_LANGUAGE_CODE);

    const languages = model.getLanguages();
    const withContent = languages.find(language => model.hasContent(language));
    if (withContent) return model.content(withContent);
    if (languages.length > 0) return model.content(languages[0]);

    return model.content(lang);
  }

  return { spaceDisplayName, localizedContent };
}
