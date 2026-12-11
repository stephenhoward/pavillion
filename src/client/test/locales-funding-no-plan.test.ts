import { describe, it, expect } from 'vitest';

import enFunding from '@/client/locales/en/funding.json';
import esFunding from '@/client/locales/es/funding.json';
import frFunding from '@/client/locales/fr/funding.json';

/**
 * Locale guard for where the account Funding Plan page sends an owner to
 * start a plan.
 *
 * A calendar's General page no longer carries a funding offer; the offer lives
 * on its Widget page. A line that still names General sends the owner to a
 * page with nothing to start, in whichever language still says so. Each locale
 * must name the page by the label the settings navigation shows for it.
 *
 * Two lines point there: the no-plan line, and the refusal shown when an
 * ended plan can no longer be resumed.
 */
type FundingStrings = { no_plan_redirect: string; resume_not_possible: string };

const LOCALES: Record<string, { resource: FundingStrings; widget: string; general: string }> = {
  en: { resource: enFunding, widget: 'Widget', general: 'General' },
  es: { resource: esFunding, widget: 'Widget', general: 'General' },
  fr: { resource: frFunding, widget: 'Widget', general: 'Général' },
};

const START_A_PLAN_KEYS: (keyof FundingStrings)[] = ['no_plan_redirect', 'resume_not_possible'];

describe('funding start-a-plan locale copy', () => {
  for (const [language, { resource, widget, general }] of Object.entries(LOCALES)) {
    for (const key of START_A_PLAN_KEYS) {
      it(`${language}: ${key} names the Widget page, not the General page`, () => {
        const value = resource[key];
        expect(value).toContain(widget);
        expect(value).not.toContain(general);
      });
    }
  }
});
