<script setup lang="ts">
import { computed } from 'vue';
import { useTranslation } from 'i18next-vue';
import i18next from 'i18next';
import { type FollowRelationship } from '@/client/service/feed';
import { useCalendarStore } from '@/client/stores/calendarStore';
import ToggleSwitch from '@/client/components/common/toggle_switch.vue';

const { t } = useTranslation('feed', {
  keyPrefix: 'follows',
});

const tMappings = useTranslation('calendars', {
  keyPrefix: 'category_mapping',
});

const props = defineProps<{
  follow: FollowRelationship;
}>();

const emit = defineEmits<{
  (
    e: 'policy-change',
    followId: string,
    autoRepostOriginals: boolean,
    autoRepostReposts: boolean,
    autoRepostNotOpen: boolean,
  ): void;
  (e: 'unfollow', followId: string): void;
}>();

const calendarStore = useCalendarStore();

/**
 * Resolved display name for the local calendar that receives this follow's events.
 * Uses the translated content name if available, falling back to the URL name.
 */
const localCalendarName = computed(() => {
  const calendar = calendarStore.getCalendarById(props.follow.calendarId);
  if (!calendar) {
    return null;
  }
  const lang = i18next.resolvedLanguage ?? 'en';
  const name = calendar.content(lang).name || calendar.content('en').name || calendar.urlName;
  return name || null;
});

/** URL name of the local calendar that receives this follow's events, or null when unknown. */
const localCalendarUrlName = computed(() => calendarStore.getCalendarById(props.follow.calendarId)?.urlName ?? null);

const handleOriginalsToggle = (value: boolean) => {
  // Turning off originals also turns off reposts. The not-open choice is kept,
  // so it is restored when originals is turned back on.
  const newReposts = value ? props.follow.autoRepostReposts : false;
  emit('policy-change', props.follow.id, value, newReposts, props.follow.autoRepostNotOpen);
};

const handleNotOpenToggle = (value: boolean) => {
  emit('policy-change', props.follow.id, props.follow.autoRepostOriginals, props.follow.autoRepostReposts, value);
};

const handleRepostsToggle = (value: boolean) => {
  emit('policy-change', props.follow.id, props.follow.autoRepostOriginals, value, props.follow.autoRepostNotOpen);
};

const handleUnfollow = () => {
  emit('unfollow', props.follow.id);
};
</script>

<template>
  <div class="follow-list-item">
    <div class="follow-info">
      <div class="remote-identifier">
        {{ follow.calendarActorId }}
      </div>
      <div
        v-if="localCalendarName"
        class="local-calendar-label"
      >
        {{ t('local_calendar_label', { name: localCalendarName }) }}
      </div>
    </div>

    <div class="follow-actions">
      <div class="policy-toggles">
        <ToggleSwitch
          :id="`auto-repost-originals-${follow.id}`"
          :model-value="follow.autoRepostOriginals"
          :label="t('auto_repost_originals')"
          :help-text="t('auto_repost_originals_help')"
          @update:model-value="handleOriginalsToggle"
        />

        <ToggleSwitch
          v-if="follow.autoRepostOriginals"
          :id="`auto-repost-not-open-${follow.id}`"
          :model-value="follow.autoRepostNotOpen"
          :label="t('auto_repost_not_open')"
          @update:model-value="handleNotOpenToggle"
        />

        <ToggleSwitch
          v-if="follow.autoRepostOriginals"
          :id="`auto-repost-reposts-${follow.id}`"
          :model-value="follow.autoRepostReposts"
          :label="t('auto_repost_reposts')"
          :help-text="t('auto_repost_reposts_help')"
          @update:model-value="handleRepostsToggle"
        />
      </div>

      <div class="item-links">
        <router-link
          v-if="localCalendarUrlName"
          :to="{
            name: 'calendar_category_mappings',
            params: { calendar: localCalendarUrlName, actorId: follow.calendarActorUuid },
          }"
          class="mappings-link"
          :aria-label="tMappings.t('category_mappings_link_for', { calendar: follow.calendarActorId })"
        >
          {{ tMappings.t('category_mappings_link') }}
        </router-link>

        <button
          type="button"
          class="unfollow-button"
          @click="handleUnfollow"
        >
          {{ t('unfollow_button') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/client/assets/style/mixins' as *;

div.follow-list-item {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-3);
  padding: var(--pav-space-4);
  background: var(--pav-color-surface-primary);
  border-radius: var(--pav-border-radius-pill);
  border: 1px solid rgba(0, 0, 0, 0.1);

  @media (prefers-color-scheme: dark) {
    border-color: rgba(255, 255, 255, 0.1);
  }

  @media (min-width: 768px) {
    flex-direction: row;
    align-items: flex-start;
    justify-content: space-between;
  }

  div.follow-info {
    flex: 1;

    div.remote-identifier {
      font-size: 1rem;
      font-weight: var(--pav-font-weight-medium);
      color: var(--pav-color-text-primary);
    }

    div.local-calendar-label {
      font-size: 0.8125rem;
      color: var(--pav-color-text-secondary);
      margin-top: var(--pav-space-1);
    }
  }

  div.follow-actions {
    display: flex;
    flex-direction: column;
    gap: var(--pav-space-3);
    align-items: stretch;

    @media (min-width: 768px) {
      flex-direction: column;
      align-items: flex-end;
      gap: var(--pav-space-3);
    }

    div.policy-toggles {
      display: flex;
      flex-direction: column;
      gap: var(--pav-space-3);
      min-width: 240px;
    }

    div.item-links {
      display: flex;
      align-items: center;
      gap: var(--pav-space-3);
      flex-wrap: wrap;

      @media (min-width: 768px) {
        justify-content: flex-end;
      }
    }

    a.mappings-link {
      @include compact-target;
      display: inline-flex;
      align-items: center;
      font-size: 0.875rem;
      font-weight: var(--pav-font-weight-medium);
      color: var(--pav-color-interactive-primary);
      text-decoration: none;
      white-space: nowrap;

      &:hover {
        text-decoration: underline;
      }

      &:focus {
        outline: 2px solid var(--pav-color-interactive-primary);
        outline-offset: 2px;
        border-radius: 2px;
      }
    }

    button.unfollow-button {
      padding: var(--pav-space-2) var(--pav-space-3);
      border: 1px solid rgba(0, 0, 0, 0.2);
      border-radius: var(--pav-border-radius-pill);
      background: var(--pav-color-surface-primary);
      color: var(--pav-color-text-primary);
      font-size: 0.875rem;
      font-weight: var(--pav-font-weight-medium);
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 0.2s ease;
      align-self: flex-start;

      @media (min-width: 768px) {
        align-self: flex-end;
      }

      @media (prefers-color-scheme: dark) {
        background: var(--pav-color-surface-primary);
        border-color: rgba(255, 255, 255, 0.2);
      }

      &:hover {
        background: rgba(0, 0, 0, 0.05);

        @media (prefers-color-scheme: dark) {
          background: rgba(255, 255, 255, 0.1);
        }
      }

      &:focus {
        outline: 2px solid var(--pav-color-interactive-primary);
        outline-offset: 2px;
      }
    }
  }
}
</style>
