<script setup lang="ts">
import { computed } from 'vue';
import { useTranslation } from 'i18next-vue';
import { useRouter } from 'vue-router';
import { DateTime } from 'luxon';
import { CalendarX, MapPin, Repeat } from 'lucide-vue-next';
import EventImage from './event-image.vue';
import EventAudienceBadge from '@/common/ui/components/EventAudienceBadge.vue';
import { useLocalizedContent } from '@/site/composables/useLocalizedContent';
import { useLocale } from '@/site/composables/useLocale';
import { formatInstanceSlug } from '@/common/utils/instance-slug';
import { eventPath } from '@/common/routing/public-paths';
import type CalendarEventInstance from '@/common/model/event_instance';
import type { Calendar } from '@/common/model/calendar';
import type { Media } from '@/common/model/media';

const props = defineProps<{
  instance: CalendarEventInstance;
  calendarUrlName: string;
  /**
   * The calendar this card is being shown on. Supplied so the alt text for the
   * calendar's default image can be resolved in the visitor's locale; it must
   * be the same calendar `defaultImage` came from, or the card would describe
   * one image with another's words.
   */
  calendar?: Calendar | null;
  defaultImage?: Media | null;
  detailHref?: string;
}>();

const { t } = useTranslation('system');
const { localizedContent, resolveImageAlt, spaceDisplayName } = useLocalizedContent();
const { localizedPath } = useLocale();
const router = useRouter();

/**
 * Returns the localized event title.
 */
const title = computed(() => {
  return localizedContent(props.instance.event).name;
});

/**
 * Returns the formatted time range string (e.g., "7:00 PM – 10:00 PM").
 * Uses Luxon DateTime.TIME_SIMPLE format.
 */
const timeRange = computed(() => {
  const start = props.instance.start;
  const end = props.instance.end;

  const startStr = start.toLocal().toLocaleString(DateTime.TIME_SIMPLE);

  if (!end) {
    return startStr;
  }

  const endStr = end.toLocal().toLocaleString(DateTime.TIME_SIMPLE);
  return `${startStr} – ${endStr}`;
});

/**
 * Returns the event location or null if none is set.
 */
const location = computed(() => {
  return props.instance.event.location ?? null;
});

/**
 * Display label for the card location line. Renders "Place — Space" via the
 * shared i18n format key when a Space is present; otherwise the Place name alone.
 */
const locationDisplayName = computed(() => {
  const placeName = location.value?.name ?? '';
  const space = spaceDisplayName(props.instance?.event?.space);
  if (space) {
    return t('place.format.with_space', { place: placeName, space });
  }
  return placeName;
});

/**
 * Returns the event description from localized content.
 */
const description = computed(() => {
  return localizedContent(props.instance.event).description ?? '';
});

/**
 * Returns the list of categories assigned to the event.
 */
const categories = computed(() => {
  return props.instance.event.categories ?? [];
});

/**
 * Returns true when the event is recurring (isRecurring set on the API response).
 */
const isRecurring = computed(() => {
  return (props.instance.event as any).isRecurring === true;
});

/**
 * Returns true when this occurrence is cancelled: the calendar owner cancelled
 * this date alone, or the whole event it belongs to.
 * The server-side filter hides cancellations that the owner has marked hideFromPublic,
 * so any isCancelled=true instance reaching this component should render the badge.
 */
const isCancelled = computed(() => {
  return props.instance.isCancelled === true;
});

/**
 * Returns the effective media for the event card.
 * Fallback logic: event.media ?? (reposted ? null : defaultImage) ?? null
 * Reposted events (any repostStatus other than 'none') do NOT get the
 * local calendar's default image.
 */
const media = computed(() => {
  return props.instance.event.media
    ?? (props.instance.event.repostStatus !== 'none' ? null : props.defaultImage)
    ?? null;
});

/**
 * True when the image on screen is the calendar's default rather than the
 * event's own. Read off `media` rather than recomputed, so the repost rule
 * above cannot drift from the rule that chose the picture: the only way to
 * be showing something without event media is the default-image branch.
 */
const usesCalendarDefault = computed(() => {
  return !props.instance.event.media && media.value !== null;
});

/**
 * Alt text describing the image this card is actually showing — the event's
 * own alt for the event's media, the calendar's for the calendar default, and
 * '' when the image is decorative or absent.
 */
const imageAlt = computed(() => {
  return resolveImageAlt(props.instance.event, props.calendar, usesCalendarDefault.value);
});

/**
 * Returns the href for the event detail link.
 *
 * When `detailHref` is provided (e.g. by the widget host), it is returned
 * directly and the `localizedPath`-based site URL is NOT computed. When the
 * prop is omitted, the site computes its standard public event-occurrence path
 * (`eventPath`) with a minute-precision UTC timestamp slug (`yyyymmdd-hhmm`)
 * derived from the instance's start time.
 */
const detailPath = computed(() => {
  if (props.detailHref !== undefined) {
    return props.detailHref;
  }
  const eventId = props.instance.event.id;
  const slug = formatInstanceSlug(props.instance.start);
  return localizedPath(
    eventPath(props.calendarUrlName, eventId, slug),
  );
});

/**
 * Routes a plain left-click on the title link through vue-router rather than
 * letting the browser navigate the document.
 *
 * `useRouter()` resolves to whichever router hosts this card — the widget's
 * inside the widget iframe, the site's on the public site — so one handler
 * serves both. Inside the widget a document navigation reloads the whole
 * iframe and drops its store state; on the site it needlessly re-boots the SPA.
 *
 * Modified clicks (ctrl/cmd/shift/alt), non-primary buttons, and clicks some
 * other handler already cancelled fall through to the native anchor, the same
 * guard `<RouterLink>` applies, so open-in-new-tab keeps working. The anchor
 * keeps its `href` for the same reason.
 *
 * @param event - The click on the title link
 */
function navigateToDetail(event: MouseEvent): void {
  if (
    event.defaultPrevented
    || event.button !== 0
    || event.metaKey
    || event.ctrlKey
    || event.shiftKey
    || event.altKey
  ) {
    return;
  }

  event.preventDefault();
  router.push(detailPath.value);
}
</script>

<template>
  <article
    class="event-card"
    :class="{ 'is-cancelled': isCancelled }"
  >
    <div class="card-image">
      <EventImage
        :media="media"
        context="card"
        :alt="imageAlt"
        :focal-point-x="props.instance.event.mediaFocalPointX"
        :focal-point-y="props.instance.event.mediaFocalPointY"
        :zoom="props.instance.event.mediaZoom"
      />
      <div
        v-if="!media"
        class="no-image-fallback"
        aria-hidden="true"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          class="fallback-icon"
          aria-hidden="true"
        >
          <rect
            x="3"
            y="4"
            width="18"
            height="18"
            rx="2"
            ry="2"
          />
          <line
            x1="16"
            y1="2"
            x2="16"
            y2="6"
          />
          <line
            x1="8"
            y1="2"
            x2="8"
            y2="6"
          />
          <line
            x1="3"
            y1="10"
            x2="21"
            y2="10"
          />
        </svg>
      </div>
      <span
        v-if="isRecurring"
        class="recurrence-badge"
      >
        <Repeat
          :size="14"
          aria-hidden="true"
        />
        {{ t('event_recurring') }}
      </span>
      <span
        v-if="isCancelled"
        class="cancelled-badge"
        data-testid="cancelled-badge"
      >
        <CalendarX
          :size="14"
          aria-hidden="true"
        />
        {{ t('event_cancelled') }}
      </span>
    </div>

    <div class="card-content">
      <p class="event-time">{{ timeRange }}</p>
      <h3>
        <a
          :href="detailPath"
          class="event-title-link"
          @click="navigateToDetail"
        >{{ title }}</a>
      </h3>
      <EventAudienceBadge class="audience-badge" :audience="props.instance.event.audience" />
      <p
        v-if="location"
        class="event-location"
      >
        <MapPin
          :size="16"
          aria-hidden="true"
        />
        {{ locationDisplayName }}
      </p>
      <p
        v-if="description"
        class="event-description"
      >{{ description }}</p>
      <div
        v-if="categories.length > 0"
        class="event-categories"
      >
        <span
          v-for="cat in categories"
          :key="cat.id"
          class="category-badge"
        >{{ localizedContent(cat).name }}</span>
      </div>
    </div>
  </article>
</template>

<style scoped lang="scss">
@use '@/common/ui/assets/mixins' as *;

.event-card {
  @include public-event-card-stacked;

  position: relative;
  background: var(--pav-surface-primary);
  border-radius: $public-radius-md;
  box-shadow: var(--pav-shadow-sm);
  overflow: hidden;
  text-decoration: none;
}

// ================================================================
// IMAGE AREA
// ================================================================

.card-image {
  position: relative;
  flex-shrink: 0;
  overflow: hidden;
  background: var(--pav-surface-tertiary);

  // Reduce image height on narrow mobile to free up vertical space for content
  @include public-mobile-only {
    height: 9rem;
  }
}

.no-image-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, var(--pav-surface-secondary) 0%, var(--pav-surface-tertiary) 100%);
}

.fallback-icon {
  width: 2.5rem;
  height: 2.5rem;
  color: var(--pav-text-muted);
}

// ================================================================
// RECURRENCE BADGE
// ================================================================

.recurrence-badge {
  position: absolute;
  top: 0.75rem;
  left: 0.75rem;
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.25rem 0.625rem;
  border-radius: $public-radius-full;
  font-size: $public-font-size-xs;
  font-weight: $public-font-weight-medium;
  background: var(--pav-recurrence-badge-bg);
  color: var(--pav-text-primary);
  backdrop-filter: blur(4px);
  white-space: nowrap;
}

// ================================================================
// CANCELLED BADGE + DE-EMPHASIS
// ================================================================

.cancelled-badge {
  @include public-cancelled-badge;
  position: absolute;
  top: 0.75rem;
  right: 0.75rem;
  gap: 0.25rem;
  padding: 0.25rem 0.625rem;
  font-size: $public-font-size-xs;
  white-space: nowrap;
}

// De-emphasis: desaturate content but keep the cancelled badge prominent.
// Also strike-through the title so the cancelled state is not
// communicated by color alone (accessibility).
.event-card.is-cancelled {
  .card-image :deep(.event-image),
  .no-image-fallback {
    opacity: 0.55;
    filter: grayscale(0.6);
  }

  // The text recedes by ink, not opacity: a dimmed secondary ink falls below
  // the 4.5:1 contrast minimum.
  .event-time,
  .event-title-link:not(:hover) {
    color: var(--pav-text-secondary);
  }

  .event-title-link {
    text-decoration: line-through;
    text-decoration-thickness: 2px;
  }
}

// ================================================================
// CONTENT AREA
// ================================================================

.card-content {
  flex: 1;
  padding: $public-space-lg;
  display: flex;
  flex-direction: column;
  gap: $public-space-sm;
  min-width: 0;

  // Use tighter padding on narrow mobile to maximise text space
  @include public-mobile-only {
    padding: $public-space-md;
  }
}

// Reads the runtime accent so a widget owner's configured accent reaches it.
.event-time {
  font-size: $public-font-size-sm;
  font-weight: $public-font-weight-medium;
  color: var(--pav-accent);
  margin: 0;
}

h3 {
  margin: 0;
  font-size: $public-font-size-md;
  font-weight: $public-font-weight-semibold;
  line-height: $public-line-height-tight;

  // Slightly smaller title on narrow mobile to improve readability
  @include public-mobile-only {
    font-size: $public-font-size-base;
  }
}

.event-title-link {
  color: var(--pav-text-primary);
  text-decoration: none;
  transition: color $public-duration-fast $public-ease-out;

  &:hover {
    color: var(--pav-accent);
  }

  &:focus-visible {
    @include public-focus-visible;
  }
}

.event-location {
  display: flex;
  align-items: center;
  gap: $public-space-1;
  font-size: $public-font-size-sm;
  color: var(--pav-text-secondary);
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.event-description {
  font-size: $public-font-size-base;
  color: var(--pav-text-secondary);
  margin: 0;
  line-height: $public-line-height-normal;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  white-space: pre-wrap;
}

// ================================================================
// AUDIENCE BADGE
// ================================================================

// Keeps the pill at its text's width in the content column.
.audience-badge {
  align-self: flex-start;
}

// ================================================================
// CATEGORY BADGES
// ================================================================

.event-categories {
  display: flex;
  flex-wrap: wrap;
  gap: $public-space-sm;
}

.category-badge {
  @include public-category-badge;
}
</style>
