<script setup lang="ts">
import { reactive, onBeforeMount, ref, computed } from 'vue';
import { useTranslation } from 'i18next-vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowLeft } from 'lucide-vue-next';
import type { DateTime } from 'luxon';

import CalendarService from '../service/calendar';
import { useLocalizedContent } from '../composables/useLocalizedContent';
import NotFound from './not-found.vue';
import ReportEvent from './report-event.vue';
import EventDetailBody from '@/site/components/EventDetailBody.vue';
import { useLocale } from '@/site/composables/useLocale';
import { useViewerEditsCalendar } from '@/site/composables/useViewerEditsCalendar';
import { formatInstanceSlug, parseInstanceSlug } from '@/common/utils/instance-slug';
import { calendarPath, eventPath, seriesPath } from '@/common/routing/public-paths';
import type { EventCategory } from '@/common/model/event_category';

const { t } = useTranslation('system');
const route = useRoute();
const router = useRouter();
const { localizedPath } = useLocale();
const calendarId = route.params.calendar;
const eventId = route.params.event as string;
const startTimeSlug = route.params.startTime as string;
const showReportModal = ref(false);
const { localizedContent } = useLocalizedContent();
const state = reactive({
  err: '',
  notFound: false,
  calendar: null,
  instance: null,
  isLoading: false,
});
const calendarService = new CalendarService();
const viewerEditsCalendar = useViewerEditsCalendar(() => state.calendar?.urlName);

/**
 * The link the share control offers: the event's undated page, even though
 * this page is dated, so the link survives a change to the event's time. Built
 * from the calendar and event rather than read from the location, so no query
 * or fragment the visitor arrived with is passed on.
 */
const shareUrl = computed(() => {
  if (!state.calendar || !state.instance) return undefined;
  return window.location.origin + localizedPath(eventPath(state.calendar.urlName, state.instance.event.id));
});

/**
 * Opens the report event modal dialog.
 */
function openReportModal() {
  showReportModal.value = true;
}

/**
 * Closes the report event modal dialog.
 */
function closeReportModal() {
  showReportModal.value = false;
}

/**
 * Builds a site-specific category filter href that links to the calendar
 * view filtered by category id. Locale-aware via `localizedPath`.
 */
function categoryHrefBuilder(category: EventCategory): string {
  return localizedPath(calendarPath(state.calendar.urlName)) + '?categories=' + category.id;
}

/**
 * Opens a dated link whose occurrence no longer exists, typically because the
 * owner changed the event's time after the link was shared.
 *
 * The event is loaded with the link's calendar, so an event that calendar
 * does not show stays Not Found (DEC-020). When the event names the
 * occurrence the link now means (its only date, or its only occurrence that
 * day), that occurrence is loaded here and the URL replaced with its
 * address. The site's router view is not keyed, so this page stays mounted
 * across that replace and must hold the new occurrence itself. Otherwise
 * the URL is replaced with the event's undated page, which explains the
 * missing date.
 *
 * Never replaces to the slug it was asked for: if the named occurrence is the
 * linked one, it exists but failed to load, and only the undated page is
 * left.
 *
 * Transient one-shot notices travel in router state, durable view state in
 * the query: the linked start rides in `history.state.missingOccurrence`,
 * which event.vue reads, so no query key is added to the public page.
 */
async function openMovedOccurrence(linkedStart: DateTime): Promise<void> {
  const urlName = state.calendar.urlName;
  const found = await calendarService.loadEventForMissingOccurrence(eventId, linkedStart, urlName);
  if (!found) {
    state.notFound = true;
    return;
  }
  const { event, occurrenceStart } = found;

  if (occurrenceStart && formatInstanceSlug(occurrenceStart) !== formatInstanceSlug(linkedStart)) {
    const moved = await calendarService.loadEventInstance(event.id, occurrenceStart, urlName);
    if (moved) {
      state.instance = moved;
      await router.replace(localizedPath(eventPath(urlName, event.id, formatInstanceSlug(occurrenceStart))));
      return;
    }
  }

  await router.replace({
    path: localizedPath(eventPath(urlName, event.id)),
    state: { missingOccurrence: formatInstanceSlug(linkedStart) },
  });
}

onBeforeMount(async () => {
  try {
    state.isLoading = true;

    // Validate the start-time slug before making any network calls.
    // A semantically-invalid slug (malformed, out-of-bounds, or impossible
    // date) short-circuits to the not-found state so we don't hit the API
    // with garbage input.
    const parsedStartTime = parseInstanceSlug(startTimeSlug);
    if (!parsedStartTime) {
      state.notFound = true;
      return;
    }

    // Load calendar by URL name
    state.calendar = await calendarService.getCalendarByUrlName(calendarId);

    if (!state.calendar) {
      state.notFound = true;
      return;
    }

    state.instance = await calendarService.loadEventInstance(eventId, parsedStartTime, state.calendar.urlName);
    if (!state.instance) {
      await openMovedOccurrence(parsedStartTime);
      if (!state.instance) {
        return;
      }
    }

    // Set page title to event name
    const eventName = localizedContent(state.instance.event).name;
    document.title = `${eventName} | Pavillion`;

  }
  catch (error) {
    console.error('Error loading event data:', error);
    state.err = t('error_load_event');
  }
  finally {
    state.isLoading = false;
  }
});

</script>

<template>
  <div v-if="state.notFound">
    <NotFound />
  </div>
  <div
    v-else-if="state.isLoading"
    role="status"
    class="loading"
  >
    {{ t('loading_events') }}
  </div>
  <div v-else-if="state.instance">
    <!-- Back link header -->
    <header v-if="state.calendar" class="instance-back-header">
      <p class="breadcrumb">
        <a :href="localizedPath(calendarPath(state.calendar.urlName))"
           class="back-link"
        >
          <ArrowLeft :size="16" class="back-arrow" aria-hidden="true" />
          {{ t('back_to_calendar', { name: localizedContent(state.calendar).name || state.calendar.urlName }) }}
        </a>
      </p>
    </header>

    <main class="instance-main" :aria-busy="state.isLoading">
      <div v-if="state.err" role="alert" class="error">{{ state.err }}</div>

      <EventDetailBody
        :instance="state.instance"
        :category-href-builder="categoryHrefBuilder"
        :share-url="shareUrl"
      />
    </main>

    <!-- Footer: series link + report button -->
    <footer class="instance-footer">
      <div
        v-if="state.instance.event.series"
        class="series-link-wrapper"
      >
        <span class="series-label">{{ t('series.label') }}</span>
        <a
          :href="localizedPath(seriesPath(state.calendar.urlName, state.instance.event.series.urlName))"
          class="event-series-link"
          :aria-label="t('series.part_of', { name: localizedContent(state.instance.event.series).name })"
        >{{ localizedContent(state.instance.event.series).name }}</a>
      </div>
      <button
        v-if="!(viewerEditsCalendar && state.instance.event.repostStatus === 'none')"
        type="button"
        class="report-link"
        @click="openReportModal"
      >{{ t('report.link_text') }}</button>
    </footer>

    <ReportEvent
      v-if="showReportModal"
      :event-id="eventId"
      @close="closeReportModal"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/common/ui/assets/mixins' as *;

// ================================================================
// EVENT INSTANCE PAGE — SHELL
// ================================================================
// Thin shell that composes <EventDetailBody> inside a <main> element.
// Owns the breadcrumb back-link header, the page-level <main> wrapper,
// and the footer (series link + report button). Body content styles
// live in EventDetailBody.vue.
// ================================================================

// ================================================================
// BACK HEADER
// ================================================================

.instance-back-header {
  padding: $public-space-md $public-space-lg;
  border-bottom: 1px solid var(--pav-border-subtle);
  margin-bottom: $public-space-2xl;

  .breadcrumb {
    margin: 0;
    font-size: $public-font-size-base;
  }

  .back-link {
    display: inline-flex;
    align-items: center;
    gap: $public-space-sm;
    color: var(--pav-text-secondary);
    text-decoration: none;
    font-weight: $public-font-weight-medium;
    transition: $public-transition-fast;

    &:hover {
      color: var(--pav-accent);

      .back-arrow {
        transform: translateX(-3px);
      }
    }

    &:focus-visible {
      @include public-focus-visible;
    }
  }

  .back-arrow {
    display: inline-block;
    transition: $public-transition-fast;
    flex-shrink: 0;
  }
}

// ================================================================
// MAIN CONTENT WRAPPER
// ================================================================

.instance-main {
  max-width: 72rem;
  margin: 0 auto;
  padding: 0 $public-space-lg;

  @include public-tablet-up {
    padding: 0 $public-space-xl;
  }

  @include public-desktop-up {
    padding: 0 $public-space-2xl;
  }
}

// ================================================================
// FOOTER: SERIES LINK + REPORT BUTTON
// ================================================================

.instance-footer {
  max-width: 72rem;
  margin: $public-space-xl auto 0 auto;
  padding: $public-space-lg $public-space-lg 0 $public-space-lg;
  border-top: 1px solid var(--pav-border-subtle);

  @include public-tablet-up {
    padding: $public-space-lg $public-space-xl 0 $public-space-xl;
  }

  @include public-desktop-up {
    padding: $public-space-lg $public-space-2xl 0 $public-space-2xl;
  }

  .series-link-wrapper {
    display: flex;
    align-items: center;
    gap: $public-space-sm;
    margin-bottom: $public-space-md;
    font-size: $public-font-size-sm;

    .series-label {
      color: var(--pav-text-secondary);
      font-weight: $public-font-weight-medium;
    }
  }
}

.event-series-link {
  color: var(--pav-accent);
  text-decoration: none;
  font-weight: $public-font-weight-medium;
  transition: $public-transition-fast;

  &:hover {
    text-decoration: underline;
  }

  &:focus-visible {
    @include public-focus-visible;
  }
}

.loading {
  @include public-loading-state;
}

.error {
  @include public-error-state;
  margin-bottom: $public-space-lg;
}

.report-link {
  background: none;
  border: none;
  padding: $public-space-sm $public-space-md;
  min-height: 44px;
  font-family: $public-font-family;
  font-size: $public-font-size-sm;
  color: var(--pav-text-secondary);
  cursor: pointer;
  transition: $public-transition-fast;
  text-decoration: underline;
  text-underline-offset: 2px;

  &:hover {
    color: var(--pav-text-primary);
  }

  &:focus-visible {
    @include public-focus-visible;
  }
}
</style>
