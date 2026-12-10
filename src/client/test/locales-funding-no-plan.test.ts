import { describe, it, expect } from 'vitest';

import enFunding from '@/client/locales/en/funding.json';
import esFunding from '@/client/locales/es/funding.json';
import frFunding from '@/client/locales/fr/funding.json';

/**
 * Locale guard for where the account Funding Plan page sends an owner with no
 * plan.
 *
 * A calendar's General page no longer carries a funding offer; the offer lives
 * on its Widget page. A no-plan line that still names General sends the owner
 * to a page with nothing to start, in whichever language still says so. Each
 * locale must name the page by the label the settings navigation shows for it.
 */
const LOCALES: Record<string, { resource: { no_plan_redirect: string }; widget: string; general: string }> = {
  en: { resource: enFunding, widget: 'Widget', general: 'General' },
  es: { resource: esFunding, widget: 'Widget', general: 'General' },
  fr: { resource: frFunding, widget: 'Widget', general: 'Général' },
};

describe('funding no-plan redirect locale copy', () => {
  for (const [language, { resource, widget, general }] of Object.entries(LOCALES)) {
    it(`${language}: no_plan_redirect names the Widget page, not the General page`, () => {
      const value = resource.no_plan_redirect;
      expect(value).toContain(widget);
      expect(value).not.toContain(general);
    });
  }
});
