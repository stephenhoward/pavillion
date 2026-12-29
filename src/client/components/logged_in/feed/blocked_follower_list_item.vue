<script setup lang="ts">
import { computed, ref } from 'vue';
import { useTranslation } from 'i18next-vue';
import { DateTime } from 'luxon';
import type { BlockedActor } from '@/common/model/follow';

const props = defineProps<{
  blockedFollower: BlockedActor;
  disabled?: boolean;
  /** Whether this row's own request is running: the button keeps focus, inert. */
  busy?: boolean;
}>();

const emit = defineEmits<{
  undo: [];
}>();

const { t, i18next } = useTranslation('feed', {
  keyPrefix: 'followers',
});

const actionButton = ref<HTMLButtonElement | null>(null);

const blockedDate = computed(() => DateTime
  .fromJSDate(props.blockedFollower.createdAt)
  .setLocale(i18next.language)
  .toLocaleString(DateTime.DATE_MED));

defineExpose({ focus: () => actionButton.value?.focus() });
</script>

<template>
  <div class="blocked-follower-list-item">
    <div class="blocked-follower-info">
      <div class="blocked-follower-info__name"><bdi>{{ blockedFollower.actorIdentifier }}</bdi></div>
      <div class="blocked-follower-info__meta">{{ t('blocked_on', { date: blockedDate }) }}</div>
    </div>
    <div class="blocked-follower-actions">
      <button
        ref="actionButton"
        type="button"
        class="btn btn--sm btn--secondary"
        :disabled="disabled"
        :aria-disabled="busy ? 'true' : undefined"
        :aria-label="t('aria_undo', { follower: blockedFollower.actorIdentifier })"
        @click="emit('undo')"
      >
        {{ t('undo_button') }}
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../../assets/style/components/calendar-admin' as *;

.blocked-follower-list-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--pav-space-3);
  padding: var(--pav-space-4);
  background: var(--pav-surface-primary);
  border: var(--pav-border-width-1) solid var(--pav-border-primary);
  border-radius: var(--pav-border-radius-card);
}

.blocked-follower-info {
  @include admin-item-info;

  // A basis, so the actions wrap below instead of squeezing the identifier.
  flex-basis: 12rem;
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

.blocked-follower-actions {
  @include admin-item-actions;

  [aria-disabled="true"] {
    opacity: 0.6;
    cursor: not-allowed;
  }
}
</style>
