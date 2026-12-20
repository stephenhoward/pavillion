/**
 * Tests for event_recurrence.vue initialization from existing schedule data.
 *
 * Regression for: Recurrence rule not copied to duplicate event.
 * When duplicating a recurring event, the summary + "Edit recurrence"
 * trigger must reflect the existing frequency rather than showing the
 * "Add recurrence" trigger (as it would if the schedule were empty).
 *
 * Audit notes (pv-j1pi.4):
 *   - Form-behavior tests (endType init, weekday checkboxes) were MIGRATED to
 *     `recurrence-editor-sheet.test.ts` because they exercise recurrence form
 *     internals that now live on `RecurrenceEditorSheet.vue`.
 *   - The remaining tests stay here because they exercise `event_recurrence.vue`-
 *     level behavior (trigger rendering / form visibility toggle) or composable
 *     logic (`useEventDuplication`) that is independent of the sheet refactor.
 *     Each retained block is annotated below.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { CalendarEvent, CalendarEventSchedule, EventFrequency } from '@/common/model/events';
import { DateTime, Settings } from 'luxon';
import I18NextVue from 'i18next-vue';
import i18next from 'i18next';
import { initI18Next } from '@/client/service/locale';
import EventRecurrence from '@/client/components/logged_in/calendar/event_recurrence.vue';
import { useEventDuplication } from '@/client/composables/useEventDuplication';

// Suppress lucide-vue-next import issues in test environment
vi.mock('lucide-vue-next', () => ({
  Trash2: {
    name: 'Trash2',
    template: '<span />',
  },
  CalendarSync: {
    name: 'CalendarSync',
    template: '<span />',
  },
}));

const mountRecurrence = (schedule: CalendarEventSchedule, timezone = 'America/New_York', language = 'en') => {
  initI18Next();
  // Resources are bundled, so the switch completes synchronously.
  i18next.changeLanguage(language);
  return mount(EventRecurrence, {
    global: {
      plugins: [[I18NextVue, { i18next }]],
      stubs: {
        Trash2: true,
        // Stub the sheet so these tests stay focused on wrapper-level
        // trigger rendering without mounting the full sheet + its dialog.
        RecurrenceEditorSheet: true,
      },
    },
    props: {
      schedule,
      timezone,
      canRemove: false,
    },
  });
};

/**
 * Finds the single recurrence trigger button (Add/Edit recurrence) rendered
 * on event_recurrence.vue. Since pv-j1pi.5 the trigger is a native
 * `<button class="btn btn--secondary">` inside `.recurrence-summary`.
 */
const findRecurrenceTrigger = (wrapper: ReturnType<typeof mountRecurrence>) => {
  return wrapper.find('.recurrence-summary button.btn--secondary');
};

describe('event_recurrence.vue — initialization from existing schedule data', () => {
  describe('recurrence trigger state', () => {
    // Retained: exercises event_recurrence.vue-level trigger rendering (the
    // "Add recurrence" button) — not form internals. After pv-j1pi.5 this
    // continues to guard the summary/trigger rendering on the wrapper
    // component. Assertion migrated from `.add-recurrence-btn` / `form.repeats`
    // to the new `.btn.btn--secondary` trigger + absence of mounted sheet.
    it('shows "Add recurrence" trigger when schedule has no frequency', () => {
      const schedule = new CalendarEventSchedule();
      const wrapper = mountRecurrence(schedule);

      const trigger = findRecurrenceTrigger(wrapper);
      expect(trigger.exists()).toBe(true);
      expect(trigger.text()).toContain('Add recurrence');
      // No summary text should render when frequency is unset
      expect(wrapper.find('.recurrence-summary .summary-text').exists()).toBe(false);
      // Sheet is not mounted until the trigger is clicked
      expect(wrapper.findComponent({ name: 'RecurrenceEditorSheet' }).exists()).toBe(false);
    });

    // Retained: exercises event_recurrence.vue's summary/trigger rendering
    // when a frequency is already set. Assertion migrated to check for the
    // "Edit recurrence" trigger + summary text rather than the inline form.
    // Also asserts rendered summary content + schedule header to catch
    // i18n key-routing regressions (e.g. accidental prefixed `t` on the
    // utility call would surface here as a raw key string).
    it('shows "Edit recurrence" trigger and summary when schedule already has a frequency set', () => {
      const schedule = new CalendarEventSchedule('schedule-id');
      schedule.frequency = EventFrequency.WEEKLY;
      schedule.interval = 1;

      const wrapper = mountRecurrence(schedule);

      const trigger = findRecurrenceTrigger(wrapper);
      expect(trigger.exists()).toBe(true);
      expect(trigger.text()).toContain('Edit recurrence');
      expect(wrapper.find('.recurrence-summary .summary-text').text()).toBe('Every week');
      expect(wrapper.find('.schedule-header span').text()).toBe('Schedule 1');
    });

    // Retained: same as above for daily.
    it('shows summary + edit trigger for daily frequency', () => {
      const schedule = new CalendarEventSchedule();
      schedule.frequency = EventFrequency.DAILY;
      schedule.interval = 2;

      const wrapper = mountRecurrence(schedule);

      expect(wrapper.find('.recurrence-summary .summary-text').text()).toBe('Every 2 days');
      expect(findRecurrenceTrigger(wrapper).text()).toContain('Edit recurrence');
    });

    // Retained: same as above for monthly.
    it('shows summary + edit trigger for monthly frequency', () => {
      const schedule = new CalendarEventSchedule();
      schedule.frequency = EventFrequency.MONTHLY;
      schedule.interval = 1;

      const wrapper = mountRecurrence(schedule);

      expect(wrapper.find('.recurrence-summary .summary-text').text()).toBe('Monthly');
      expect(findRecurrenceTrigger(wrapper).text()).toContain('Edit recurrence');
    });

    // Retained: same as above for yearly.
    it('shows summary + edit trigger for yearly frequency', () => {
      const schedule = new CalendarEventSchedule();
      schedule.frequency = EventFrequency.YEARLY;
      schedule.interval = 1;

      const wrapper = mountRecurrence(schedule);

      expect(wrapper.find('.recurrence-summary .summary-text').text()).toBe('Yearly');
      expect(findRecurrenceTrigger(wrapper).text()).toContain('Edit recurrence');
    });

    // Added in pv-j1pi.5: clicking the trigger must mount the sheet.
    it('mounts RecurrenceEditorSheet when the trigger is clicked', async () => {
      const schedule = new CalendarEventSchedule();
      const wrapper = mountRecurrence(schedule);

      expect(wrapper.findComponent({ name: 'RecurrenceEditorSheet' }).exists()).toBe(false);

      await findRecurrenceTrigger(wrapper).trigger('click');

      expect(wrapper.findComponent({ name: 'RecurrenceEditorSheet' }).exists()).toBe(true);
    });
  });

  // The zone select moved to the event editor (edit-event-zone.test.ts),
  // which owns the event's one zone and passes it down as the timezone prop.
  describe('timezone prop', () => {
    const findTimeFields = (wrapper: ReturnType<typeof mountRecurrence>) => ({
      date: wrapper.find('input[type="date"]').element as HTMLInputElement,
      time: wrapper.find('input[type="time"]').element as HTMLInputElement,
    });

    it('renders no zone select of its own', () => {
      const wrapper = mountRecurrence(new CalendarEventSchedule());

      expect(wrapper.find('select').exists()).toBe(false);
    });

    it('shows a UTC schedule\'s UTC digits when the event zone is UTC', () => {
      const start = DateTime.fromISO('2026-10-27T17:15:00Z', { zone: 'UTC' });
      const schedule = new CalendarEventSchedule('sched-utc', start);

      const fields = findTimeFields(mountRecurrence(schedule, 'UTC'));

      expect(fields.date.value).toBe('2026-10-27');
      expect(fields.time.value).toBe('17:15');
    });

    it('shows a schedule stored in another zone at its own instant in the event zone', () => {
      const start = DateTime.fromISO('2026-10-27T10:15', { zone: 'America/Los_Angeles' });
      const schedule = new CalendarEventSchedule('sched-la', start);

      const fields = findTimeFields(mountRecurrence(schedule, 'America/New_York'));

      expect(fields.time.value).toBe('13:15');
    });

    it('keeps the instant when the schedule is rebuilt without edits to the time', async () => {
      const start = DateTime.fromISO('2026-10-27T10:15', { zone: 'America/Los_Angeles' });
      const schedule = new CalendarEventSchedule('sched-la', start);
      const wrapper = mountRecurrence(schedule, 'America/Los_Angeles');

      // Any edit runs syncScheduleFromDateTime, which rebuilds startDate from
      // the displayed digits in the event zone.
      await wrapper.find('input[type="time"]').trigger('input');

      expect(schedule.startDate?.zoneName).toBe('America/Los_Angeles');
      expect(schedule.startDate?.toMillis()).toBe(start.toMillis());
    });

    it('re-zones on a zone change: digits kept, instant moved', async () => {
      const start = DateTime.fromISO('2026-10-27T10:15', { zone: 'America/Los_Angeles' });
      const schedule = new CalendarEventSchedule('sched-la', start);
      const wrapper = mountRecurrence(schedule, 'America/Los_Angeles');

      await wrapper.setProps({ timezone: 'Europe/Berlin' });

      expect(findTimeFields(wrapper).time.value).toBe('10:15');
      expect(schedule.startDate?.zoneName).toBe('Europe/Berlin');
      expect(schedule.startDate?.toISO()).toBe('2026-10-27T10:15:00.000+01:00');
    });
  });

  // The summary composes the end clause around the rule text: the date is the
  // rule's last actual occurrence, in the interface language and the event's
  // zone (the timezone prop), never the process zone.
  describe('recurrence summary end clause', () => {
    const summaryText = (wrapper: ReturnType<typeof mountRecurrence>) =>
      wrapper.find('.recurrence-summary .summary-text').text();

    const weeklyOnWednesdays = (time: string, zone: string) => {
      const schedule = new CalendarEventSchedule(
        'sched-wed',
        DateTime.fromISO(`2026-11-04T${time}`, { zone }),
        // After the December 2 occurrence, so that occurrence is the last.
        DateTime.fromISO('2026-12-03T00:00', { zone }),
      );
      schedule.frequency = EventFrequency.WEEKLY;
      schedule.interval = 1;
      schedule.byDay = ['WE'];
      return schedule;
    };

    const originalZone = Settings.defaultZone;

    beforeEach(() => {
      Settings.defaultZone = 'UTC';
    });

    afterEach(() => {
      Settings.defaultZone = originalZone;
    });

    it('the summary states when a weekly rule ends', () => {
      const wrapper = mountRecurrence(weeklyOnWednesdays('10:00', 'America/New_York'));

      expect(summaryText(wrapper)).toBe('Every Wednesday until December 2, 2026');
    });

    it('shows the last occurrence\'s date in the event zone, not the process zone', () => {
      // 22:00 in New York on December 2 is already December 3 in UTC.
      const wrapper = mountRecurrence(weeklyOnWednesdays('22:00', 'America/New_York'), 'America/New_York');

      expect(summaryText(wrapper)).toBe('Every Wednesday until December 2, 2026');
    });

    it('formats the until date in the interface language', () => {
      const wrapper = mountRecurrence(weeklyOnWednesdays('10:00', 'America/New_York'), 'America/New_York', 'fr');

      expect(summaryText(wrapper)).toMatch(/ jusqu'au 2 décembre 2026$/);
    });

    it('states the count of a count-bound rule', () => {
      const schedule = new CalendarEventSchedule(
        'sched-count',
        DateTime.fromISO('2026-11-04T10:00', { zone: 'America/New_York' }),
      );
      schedule.frequency = EventFrequency.WEEKLY;
      schedule.interval = 1;
      schedule.count = 5;

      expect(summaryText(mountRecurrence(schedule))).toBe('Every week, 5 times');
    });

    it('leaves an open-ended rule\'s summary unchanged', () => {
      const schedule = new CalendarEventSchedule(
        'sched-open',
        DateTime.fromISO('2026-11-04T10:00', { zone: 'America/New_York' }),
      );
      schedule.frequency = EventFrequency.WEEKLY;
      schedule.interval = 1;
      schedule.byDay = ['WE'];

      expect(summaryText(mountRecurrence(schedule))).toBe('Every Wednesday');
    });
  });

  // endType initialization tests MIGRATED to recurrence-editor-sheet.test.ts
  // (pv-j1pi.4). These three tests exercised form-internal radio state that
  // now lives on RecurrenceEditorSheet.vue. The inline form still contains
  // the same controls (until pv-j1pi.5), but canonical coverage has moved
  // to the sheet test file to avoid duplicate assertions.

  // weekday checkbox initialization tests MIGRATED to
  // recurrence-editor-sheet.test.ts (pv-j1pi.4). Same rationale as above.

  describe('useEventDuplication — schedule recurrence preservation', () => {
    const { stripEventForDuplication } = useEventDuplication();

    it('preserves frequency in duplicated schedule', () => {
      const sourceEvent = new CalendarEvent('eventId', 'calendarId');
      const schedule = new CalendarEventSchedule('sched-id', DateTime.now(), DateTime.now().plus({ hours: 1 }));
      schedule.frequency = EventFrequency.WEEKLY;
      schedule.interval = 2;
      schedule.byDay = ['MO', 'WE'];
      schedule.count = 0;
      sourceEvent.schedules = [schedule];

      const duplicatedEvent = stripEventForDuplication(sourceEvent);

      expect(duplicatedEvent.schedules).toHaveLength(1);
      const dupSchedule = duplicatedEvent.schedules[0];
      expect(dupSchedule.id).toBe(''); // ID cleared
      expect(dupSchedule.frequency).toBe(EventFrequency.WEEKLY); // frequency preserved
      expect(dupSchedule.interval).toBe(2); // interval preserved
      expect(dupSchedule.byDay).toEqual(['MO', 'WE']); // byDay preserved
    });

    it('preserves count in duplicated schedule', () => {
      const sourceEvent = new CalendarEvent('eventId', 'calendarId');
      const schedule = new CalendarEventSchedule('sched-id', DateTime.now());
      schedule.frequency = EventFrequency.DAILY;
      schedule.interval = 1;
      schedule.count = 10;
      sourceEvent.schedules = [schedule];

      const duplicatedEvent = stripEventForDuplication(sourceEvent);

      expect(duplicatedEvent.schedules[0].count).toBe(10);
    });
  });
});
