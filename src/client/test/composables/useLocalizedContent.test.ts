import { describe, it, expect, afterEach } from 'vitest';
import i18next from 'i18next';

import { useLocalizedContent } from '@/client/composables/useLocalizedContent';
import { CalendarEvent, CalendarEventContent } from '@/common/model/events';

const eventWith = (rows: Record<string, { name: string; description?: string }>) => {
  const event = new CalendarEvent();
  for (const [language, row] of Object.entries(rows)) {
    event.addContent(CalendarEventContent.fromObject({ language, name: row.name, description: row.description ?? '' }));
  }
  return event;
};

const setLanguage = (resolvedLanguage: string | undefined, language: string = resolvedLanguage ?? 'en') => {
  (i18next as any).resolvedLanguage = resolvedLanguage;
  (i18next as any).language = language;
};

describe('useLocalizedContent (client) localizedContent', () => {
  const { localizedContent } = useLocalizedContent();

  afterEach(() => {
    setLanguage(undefined, 'en');
  });

  it('prefers the interface language', () => {
    setLanguage('es');
    const event = eventWith({ en: { name: 'Hello' }, es: { name: 'Hola' } });
    expect(localizedContent(event).name).toBe('Hola');
  });

  it('falls back to the default language when the interface language has no content', () => {
    setLanguage('fr');
    const event = eventWith({ es: { name: 'Hola' }, en: { name: 'Hello' } });
    expect(localizedContent(event).name).toBe('Hello');
  });

  it('falls back to the first language with content when neither is present', () => {
    setLanguage('fr');
    const event = eventWith({ de: { name: '' }, es: { name: 'Hola' } });
    expect(localizedContent(event).name).toBe('Hola');
  });

  it('skips a row that holds nothing to display', () => {
    setLanguage('es');
    const event = eventWith({ es: { name: '' }, en: { name: 'Hello' } });
    expect(localizedContent(event).name).toBe('Hello');
  });

  it('resolves a regional tag through resolvedLanguage', () => {
    setLanguage('es', 'es-MX');
    const event = eventWith({ es: { name: 'Hola' }, en: { name: 'Hello' } });
    expect(localizedContent(event).name).toBe('Hola');
  });

  it('does not create a row on a model that has content', () => {
    setLanguage('fr');
    const event = eventWith({ es: { name: 'Hola' } });
    localizedContent(event);
    expect(event.getLanguages()).toEqual(['es']);
  });

  it('returns empty content for a model with no content at all', () => {
    setLanguage('es');
    const event = new CalendarEvent();
    expect(localizedContent(event).name).toBe('');
  });
});
