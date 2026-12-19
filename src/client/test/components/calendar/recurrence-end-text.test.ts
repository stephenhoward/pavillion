import { describe, it, expect, beforeAll } from 'vitest';
import i18next from 'i18next';
import { DateTime, Settings } from 'luxon';
import { initI18Next } from '@/client/service/locale';
import { withRecurrenceEnd } from '@/client/components/logged_in/calendar/recurrence-end-text';

/**
 * withRecurrenceEnd reads the real locale bundles: each case resolves the
 * end-clause keys through i18next.getFixedT for the language under test, so
 * the strings asserted here are the shipped translations.
 */

const UNTIL = DateTime.fromISO('2026-12-02T18:00:00Z');

function editorT(language: string) {
  return i18next.getFixedT(language, 'event_editor');
}

function eventListT(language: string) {
  return i18next.getFixedT(language, 'calendars', 'calendar');
}

describe('withRecurrenceEnd', () => {
  beforeAll(() => {
    initI18Next('en');
  });

  describe('event editor keys (recurrence.summary)', () => {
    const cases = [
      {
        language: 'en',
        rule: 'Weekly on Monday',
        five: 'Weekly on Monday, 5 times',
        once: 'Weekly on Monday, once',
        until: 'Weekly on Monday until December 2, 2026',
      },
      {
        language: 'es',
        rule: 'Semanalmente el lunes',
        five: 'Semanalmente el lunes, 5 veces',
        once: 'Semanalmente el lunes, una vez',
        until: 'Semanalmente el lunes hasta el 2 de diciembre de 2026',
      },
      {
        language: 'fr',
        rule: 'Le 1er lundi de chaque mois',
        five: 'Le 1er lundi de chaque mois, 5 fois',
        once: 'Le 1er lundi de chaque mois, une fois',
        until: 'Le 1er lundi de chaque mois jusqu\'au 2 décembre 2026',
      },
    ];

    for (const c of cases) {
      const options = () => ({
        t: editorT(c.language),
        keyPrefix: 'recurrence.summary',
        language: c.language,
        zone: 'UTC',
      });

      it(`appends a count of 5 in ${c.language}`, () => {
        expect(withRecurrenceEnd(c.rule, { kind: 'count', count: 5 }, options())).toBe(c.five);
      });

      it(`uses the singular form for a count of 1 in ${c.language}`, () => {
        expect(withRecurrenceEnd(c.rule, { kind: 'count', count: 1 }, options())).toBe(c.once);
      });

      it(`appends an until date in ${c.language}`, () => {
        expect(withRecurrenceEnd(c.rule, { kind: 'until', last: UNTIL }, options())).toBe(c.until);
      });
    }
  });

  describe('event list keys (calendar.recurrence_summary)', () => {
    const cases = [
      {
        language: 'en',
        rule: 'Repeats weekly',
        five: 'Repeats weekly, 5 times',
        once: 'Repeats weekly, once',
        until: 'Repeats weekly until December 2, 2026',
      },
      {
        language: 'es',
        rule: 'Se repite cada semana',
        five: 'Se repite cada semana, 5 veces',
        once: 'Se repite cada semana, una vez',
        until: 'Se repite cada semana hasta el 2 de diciembre de 2026',
      },
      {
        language: 'fr',
        rule: 'Se répète chaque semaine',
        five: 'Se répète chaque semaine, 5 fois',
        once: 'Se répète chaque semaine, une fois',
        until: 'Se répète chaque semaine jusqu\'au 2 décembre 2026',
      },
    ];

    for (const c of cases) {
      const options = () => ({
        t: eventListT(c.language),
        keyPrefix: 'recurrence_summary',
        language: c.language,
        zone: 'UTC',
      });

      it(`appends a count of 5 in ${c.language}`, () => {
        expect(withRecurrenceEnd(c.rule, { kind: 'count', count: 5 }, options())).toBe(c.five);
      });

      it(`uses the singular form for a count of 1 in ${c.language}`, () => {
        expect(withRecurrenceEnd(c.rule, { kind: 'count', count: 1 }, options())).toBe(c.once);
      });

      it(`appends an until date in ${c.language}`, () => {
        expect(withRecurrenceEnd(c.rule, { kind: 'until', last: UNTIL }, options())).toBe(c.until);
      });
    }
  });

  it('passes a rule text containing an apostrophe through unescaped', () => {
    const rule = 'Le 1er lundi d\'avril';
    const text = withRecurrenceEnd(rule, { kind: 'count', count: 3 }, {
      t: editorT('fr'),
      keyPrefix: 'recurrence.summary',
      language: 'fr',
      zone: 'UTC',
    });
    expect(text).toBe('Le 1er lundi d\'avril, 3 fois');
  });

  it('formats the date in the language passed, not the process or i18next locale', async () => {
    const processLocale = Settings.defaultLocale;
    Settings.defaultLocale = 'de';
    await i18next.changeLanguage('fr');
    try {
      // Created under the German default, so the DateTime itself carries 'de'.
      const last = DateTime.fromISO('2026-12-02T18:00:00Z');
      const text = withRecurrenceEnd('Weekly', { kind: 'until', last }, {
        t: editorT('en'),
        keyPrefix: 'recurrence.summary',
        language: 'en',
        zone: 'UTC',
      });
      expect(text).toBe('Weekly until December 2, 2026');
    }
    finally {
      Settings.defaultLocale = processLocale;
      await i18next.changeLanguage('en');
    }
  });

  it('formats one instant on the date it falls on in the zone passed', () => {
    const instant = DateTime.fromISO('2026-12-03T03:00:00Z');
    const options = (zone: string) => ({
      t: editorT('en'),
      keyPrefix: 'recurrence.summary',
      language: 'en',
      zone,
    });

    expect(withRecurrenceEnd('Weekly', { kind: 'until', last: instant }, options('America/Los_Angeles')))
      .toBe('Weekly until December 2, 2026');
    expect(withRecurrenceEnd('Weekly', { kind: 'until', last: instant }, options('Europe/Paris')))
      .toBe('Weekly until December 3, 2026');
  });

  it('returns the rule text unchanged for an until end with no last date', () => {
    const text = withRecurrenceEnd('Weekly', { kind: 'until', last: null }, {
      t: editorT('en'),
      keyPrefix: 'recurrence.summary',
      language: 'en',
      zone: 'UTC',
    });
    expect(text).toBe('Weekly');
  });

  it('returns the rule text unchanged for an open-ended recurrence', () => {
    const text = withRecurrenceEnd('Weekly', null, {
      t: editorT('en'),
      keyPrefix: 'recurrence.summary',
      language: 'en',
      zone: 'UTC',
    });
    expect(text).toBe('Weekly');
  });
});
