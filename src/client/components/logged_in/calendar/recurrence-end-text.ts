import type { TranslateFn } from '@/common/utils/recurrence-text';
import type { ScheduleEnd } from './recurrence-occurrences';

/**
 * How a recurrence ends, as scheduleEnd in recurrence-occurrences.ts reports
 * it. A null end is an open-ended recurrence.
 */
export type RecurrenceEnd = ScheduleEnd | null;

export interface RecurrenceEndOptions {
  /** Translator bound to the namespace that holds the end-clause keys. */
  t: TranslateFn;
  /** Key prefix the `_count` and `_until` suffixes are appended to. */
  keyPrefix: string;
  /** Interface language the until date is formatted in. */
  language: string;
  /** IANA zone the until date is shown in. */
  zone: string;
}

/**
 * Composes a recurrence's end clause around an already translated rule text:
 * "{rule}, 5 times", "{rule}, once" or "{rule} until December 2, 2026".
 * Returns the rule text unchanged when the recurrence is open-ended or its
 * until end has no last date.
 */
export function withRecurrenceEnd(
  ruleText: string,
  end: RecurrenceEnd,
  { t, keyPrefix, language, zone }: RecurrenceEndOptions,
): string {
  if (end === null) {
    return ruleText;
  }

  if (end.kind === 'count') {
    return t(`${keyPrefix}_count`, { rule: ruleText, count: end.count });
  }

  if (end.last === null) {
    return ruleText;
  }

  const date = end.last
    .setZone(zone)
    .setLocale(language)
    .toLocaleString({ year: 'numeric', month: 'long', day: 'numeric' });

  return t(`${keyPrefix}_until`, { rule: ruleText, date });
}
